import fs from "node:fs";
import path from "node:path";

import {
	CMD_LIMIT,
	attachPaseoMetadata,
	clip,
	collectSkillRefs,
	inTimeWindow,
} from "./clean.ts";
import type {
	HarnessLoadOptions,
	HarnessLoadResult,
	SessionPaths,
	SessionRecord,
} from "./types.ts";

const TIMESTAMP_TAG_RE = /<timestamp>(.*?)\s*\(UTC([+-]\d+)(?::(\d+))?\)<\/timestamp>/;
const CURSOR_DATE_RE =
	/^(?:[A-Za-z]+,\s+)?([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4}),\s+(\d{1,2}):(\d{2})\s+(AM|PM)$/i;
const ATTACHED_SKILL_RE = /Skill Name: (.+)\nPath: (.+)/g;
const USER_QUERY_RE = /<user_query>([\s\S]*?)<\/user_query>/;
const PROJECT_INSTRUCTIONS_RE =
	/<project_instructions\b[^>]*>[\s\S]*?<\/project_instructions>/gi;
const PI_SYSTEM_PREAMBLE_RE =
	/System instructions from pi:[\s\S]*?(?=\n\n## (?:New )?Conversation\b|\nUser:\s|$)/i;
const PI_CURSOR_BRIDGE_RE = /^Cursor SDK tool boundary:/;

const MONTHS: Readonly<Record<string, number>> = Object.freeze({
	jan: 0,
	feb: 1,
	mar: 2,
	apr: 3,
	may: 4,
	jun: 5,
	jul: 6,
	aug: 7,
	sep: 8,
	oct: 9,
	nov: 10,
	dec: 11,
});

interface CursorSession extends SessionRecord {
	harness: "cursor";
	dated: boolean;
}

interface CursorFileInfo {
	path: string;
	project: string;
	mtimeMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function getErrnoCode(err: unknown): string | undefined {
	if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
		return err.code;
	}
	return undefined;
}

/**
 * Parse Cursor <timestamp>Day, Mon DD, YYYY, H:MM AM/PM (UTC±HH[:MM])</timestamp>.
 */
function parseCursorTimestamp(text: unknown): Date | null {
	const m = TIMESTAMP_TAG_RE.exec(String(text ?? ""));
	if (!m) {
		return null;
	}
	const dm = CURSOR_DATE_RE.exec(m[1].trim());
	if (!dm) {
		return null;
	}
	const month = MONTHS[dm[1].toLowerCase()];
	if (month === undefined) {
		return null;
	}
	const day = Number.parseInt(dm[2], 10);
	const year = Number.parseInt(dm[3], 10);
	let hour = Number.parseInt(dm[4], 10);
	const minute = Number.parseInt(dm[5], 10);
	const meridiem = dm[6].toUpperCase();

	if (hour < 1 || hour > 12 || minute > 59 || day < 1 || day > 31) {
		return null;
	}
	if (meridiem === "AM") {
		if (hour === 12) hour = 0;
	} else if (hour !== 12) {
		hour += 12;
	}

	const sign = m[2].startsWith("-") ? -1 : 1;
	const offsetHours = Math.abs(Number.parseInt(m[2], 10));
	const offsetMinutes = Number.parseInt(m[3] || "0", 10);
	const totalOffsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;

	const utcMs = Date.UTC(year, month, day, hour, minute, 0, 0) - totalOffsetMs;
	const date = new Date(utcMs);
	return Number.isNaN(date.getTime()) ? null : date;
}

function formatCursorToolLine(name: string, args: Record<string, unknown>): string {
	let target: unknown =
		args.command ||
		args.path ||
		args.target_file ||
		args.pattern ||
		args.glob_pattern ||
		args.query ||
		args.search_term ||
		args.url ||
		args.description ||
		args.input ||
		"";
	if (name === "CallDynamicTool") {
		target = `${String(args.namespace ?? "")}.${String(args.toolName ?? "")}`;
	}
	return clip(`${name}: ${String(target)}`.replace(/\n/g, " "), CMD_LIMIT);
}

function handleCursorUserText(
	session: CursorSession,
	text: string,
	line: number,
	filePath: string,
	paths: SessionPaths,
): void {
	const when = parseCursorTimestamp(text);
	if (!session.dated && when) {
		session.first = when;
		session.dated = true;
	}

	ATTACHED_SKILL_RE.lastIndex = 0;
	let am: RegExpExecArray | null;
	while ((am = ATTACHED_SKILL_RE.exec(text)) !== null) {
		const skillName = am[1].trim();
		const skillPath = am[2].trim();
		collectSkillRefs(skillPath, session.skills, paths);
		session.events.push({
			type: "skill_attached",
			line,
			source: filePath,
			timestamp: when,
			name: skillName,
			path: skillPath,
		});
	}

	const qm = USER_QUERY_RE.exec(text);
	const body = qm ? qm[1] : text;
	const trimmedBody = body.trim();
	const isPiBridgePrompt = PI_CURSOR_BRIDGE_RE.test(trimmedBody);
	let skillScanBody = body.replace(PROJECT_INSTRUCTIONS_RE, "");
	if (isPiBridgePrompt) {
		skillScanBody = skillScanBody.replace(PI_SYSTEM_PREAMBLE_RE, "");
	}
	collectSkillRefs(skillScanBody, session.skills, paths);

	if (
		!session.parent &&
		session.kind === "root" &&
		session.events.every((ev) => ev.type !== "user") &&
		isPiBridgePrompt
	) {
		session.kind = "pi_bridge";
		session.kindShort = "pi_bridge";
	}

	const speaker = session.parent ? "Parent prompt" : "User";
	const isHuman = !session.parent;
	if (isHuman) {
		session.userMessages += 1;
		if (!session.firstUser && trimmedBody) {
			session.firstUser = clip(trimmedBody.replace(/\n/g, " "), 120);
		}
	} else if (!session.firstFallback && trimmedBody) {
		session.firstFallback = clip(trimmedBody.replace(/\n/g, " "), 120);
	}

	session.events.push({
		type: "user",
		line,
		source: filePath,
		timestamp: when,
		speaker,
		isHuman,
		body: trimmedBody,
		rawContent: text,
	});
}

/**
 * Parse a Cursor JSONL transcript file into the unified normalized session model.
 */
function parseCursorTranscript(
	filePath: string,
	project: string,
	parent: string,
	paths: SessionPaths,
): CursorSession {
	const stat = fs.statSync(filePath);
	const id = path.basename(filePath, ".jsonl");
	const birthMs =
		typeof stat.birthtimeMs === "number" && stat.birthtimeMs > 0
			? Math.min(stat.birthtimeMs, stat.mtimeMs)
			: stat.mtimeMs;

	const session: CursorSession = {
		harness: "cursor",
		id,
		path: filePath,
		sources: [filePath],
		paseoId: "",
		paseoIds: [],
		paseoArchived: false,
		paseoTitle: "",
		labels: {},
		cwd: "",
		project,
		parent: parent || "",
		kind: parent ? "subagent" : "root",
		kindShort: parent ? "sub" : "root",
		isBackground: false,
		first: new Date(birthMs),
		last: new Date(stat.mtimeMs),
		dated: false,
		events: [],
		skills: new Set(),
		userMessages: 0,
		interrupts: 0,
		failures: 0,
		firstUser: "",
		firstFallback: "",
		toolCounts: {},
		lineCount: 0,
	};

	const rawText = fs.readFileSync(filePath, "utf8");
	const lines = rawText.split(/\r?\n/);
	session.lineCount =
		lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;

	for (let idx = 0; idx < lines.length; idx += 1) {
		const rawLine = lines[idx];
		if (!rawLine.trim()) {
			continue;
		}
		let o: unknown;
		try {
			o = JSON.parse(rawLine);
		} catch {
			continue;
		}
		if (!isRecord(o)) {
			continue;
		}

		const line = idx + 1;
		if (o.type === "turn_ended" && o.status !== "success") {
			session.interrupts += 1;
			session.events.push({
				type: "interrupt",
				line,
				source: filePath,
				timestamp: null,
				text: `turn ${String(o.status ?? "")}: ${clip(o.error || "", 300)}`,
			});
		} else if (o.type === "error") {
			session.interrupts += 1;
			session.events.push({
				type: "interrupt",
				line,
				source: filePath,
				timestamp: null,
				text: `error: ${clip(o.error || "", 300)}`,
			});
		}

		const role = o.role;
		const messageObj = isRecord(o.message) ? o.message : null;
		const content = Array.isArray(messageObj?.content) ? messageObj.content : [];
		for (const block of content) {
			if (!isRecord(block)) {
				continue;
			}
			if (role === "user" && block.type === "text") {
				handleCursorUserText(session, String(block.text ?? ""), line, filePath, paths);
			} else if (role === "assistant" && block.type === "text") {
				const text = String(block.text ?? "").replaceAll("[REDACTED]", "").trim();
				if (text) {
					session.events.push({
						type: "agent",
						line,
						source: filePath,
						timestamp: null,
						text,
					});
				}
			} else if (role === "assistant" && block.type === "tool_use") {
				const name = String(block.name || "?");
				const rawArgs = block.input;
				const args: Record<string, unknown> = isRecord(rawArgs)
					? rawArgs
					: { input: String(rawArgs ?? "") };
				collectSkillRefs(JSON.stringify(args), session.skills, paths);
				session.toolCounts[name] = (session.toolCounts[name] ?? 0) + 1;
				session.events.push({
					type: "tool_call",
					line,
					source: filePath,
					timestamp: null,
					name,
					args,
					summaryLine: formatCursorToolLine(name, args),
				});
			}
		}
	}

	return session;
}

/**
 * Discover and load Cursor transcripts, including BOTH regular <id>/<id>.jsonl
 * sessions and orphan <parentId>/subagents/<subId>.jsonl transcripts.
 */
export function loadCursorSessions({
	paths,
	since = null,
	until = null,
	includeBackground = false,
	paseoMetadata = null,
}: HarnessLoadOptions): HarnessLoadResult {
	const projectsDir = paths.cursorProjectsDir;
	let rootStat: fs.Stats;
	try {
		rootStat = fs.statSync(projectsDir);
	} catch (err) {
		if (getErrnoCode(err) === "ENOENT") {
			return { sessions: [], skippedBackground: 0 };
		}
		throw err;
	}
	if (!rootStat.isDirectory()) {
		throw new Error(`Cursor projects path is not a directory: ${projectsDir}`);
	}

	const latest = new Map<string, CursorFileInfo>();
	const parents = new Map<string, string>();

	function keep(filePath: string, project: string): void {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(filePath);
		} catch {
			return;
		}
		if (!stat.isFile()) {
			return;
		}
		const sid = path.basename(filePath, ".jsonl");
		const prev = latest.get(sid);
		if (!prev || stat.mtimeMs > prev.mtimeMs) {
			latest.set(sid, { path: filePath, project, mtimeMs: stat.mtimeMs });
		}
	}

	const projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
	for (const projEntry of projectEntries) {
		if (!projEntry.isDirectory()) {
			continue;
		}
		const project = projEntry.name;
		const transcriptsDir = path.join(projectsDir, project, "agent-transcripts");
		let tdStat: fs.Stats;
		try {
			tdStat = fs.statSync(transcriptsDir);
		} catch {
			continue;
		}
		if (!tdStat.isDirectory()) {
			continue;
		}

		const sessionDirs = fs.readdirSync(transcriptsDir, { withFileTypes: true });
		for (const sessDir of sessionDirs) {
			if (!sessDir.isDirectory()) {
				continue;
			}
			const sessDirPath = path.join(transcriptsDir, sessDir.name);
			let innerEntries: fs.Dirent[];
			try {
				innerEntries = fs.readdirSync(sessDirPath, { withFileTypes: true });
			} catch {
				continue;
			}

			for (const inner of innerEntries) {
				if (inner.isFile() && inner.name.endsWith(".jsonl")) {
					keep(path.join(sessDirPath, inner.name), project);
				} else if (inner.isDirectory() && inner.name === "subagents") {
					const subDir = path.join(sessDirPath, "subagents");
					let subEntries: fs.Dirent[];
					try {
						subEntries = fs.readdirSync(subDir, { withFileTypes: true });
					} catch {
						continue;
					}
					for (const sub of subEntries) {
						if (sub.isFile() && sub.name.endsWith(".jsonl")) {
							const subPath = path.join(subDir, sub.name);
							const subId = path.basename(sub.name, ".jsonl");
							parents.set(subId, sessDir.name);
							keep(subPath, project);
						}
					}
				}
			}
		}
	}

	const sessions: SessionRecord[] = [];
	let skippedBackground = 0;
	for (const [sid, info] of latest.entries()) {
		if (since && info.mtimeMs < since.getTime()) {
			continue;
		}
		const s = parseCursorTranscript(info.path, info.project, parents.get(sid) ?? "", paths);
		if (!inTimeWindow(s.first, s.last, since, until)) {
			continue;
		}
		const paseoMeta = paseoMetadata?.byProviderSession.get(`cursor:${s.id}`);
		attachPaseoMetadata(s, paseoMeta);
		if (s.isBackground && !includeBackground) {
			skippedBackground += 1;
			continue;
		}
		sessions.push(s);
	}

	return { sessions, skippedBackground };
}
