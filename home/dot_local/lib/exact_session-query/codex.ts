import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

import {
	OUTPUT_LIMIT,
	attachPaseoMetadata,
	cleanUserText,
	clip,
	collectSkillRefs,
	inTimeWindow,
	parseIsoTimestamp,
} from "./clean.ts";
import type {
	HarnessLoadOptions,
	HarnessLoadResult,
	SessionPaths,
	SessionRecord,
} from "./types.ts";

const SKILL_INVOKE_RE = /^\s*<skill>\s*<name>([\s\S]*?)<\/name>\s*<path>([\s\S]*?)<\/path>/;

interface CodexSession extends SessionRecord {
	harness: "codex";
	agentPath: string;
	forkedFrom: string;
	forkedOrdinal: number | null;
	metaSeen: boolean;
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

function normalizedStem(filePath: string): string {
	let name = path.basename(filePath);
	if (name.endsWith(".zst")) {
		name = name.slice(0, -4);
	}
	if (name.endsWith(".jsonl")) {
		name = name.slice(0, -6);
	}
	return name;
}

function readCodexLines(filePath: string): string[] {
	if (filePath.endsWith(".zst")) {
		try {
			const raw = zstdDecompressSync(fs.readFileSync(filePath));
			return raw.toString("utf8").split(/\r?\n/);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new Error(`Failed to decompress ${filePath}: ${msg}`);
		}
	}
	return fs.readFileSync(filePath, "utf8").split(/\r?\n/);
}

function walkMatchingFiles(rootDir: string, matcher: (name: string) => boolean): string[] {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(rootDir);
	} catch (err) {
		if (getErrnoCode(err) === "ENOENT") {
			return [];
		}
		throw err;
	}
	if (!stat.isDirectory()) {
		throw new Error(`Codex path is not a directory: ${rootDir}`);
	}

	const results: string[] = [];
	const stack: string[] = [rootDir];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) {
			continue;
		}
		const entries = fs.readdirSync(current, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile() && matcher(entry.name)) {
				results.push(full);
			}
		}
	}
	return results;
}

function handleCodexItem(
	session: CodexSession,
	it: unknown,
	timestamp: Date | null,
	line: number,
	filePath: string,
	paths: SessionPaths,
): void {
	if (!isRecord(it)) {
		return;
	}
	const itemType = it.type;
	if (itemType === "UserMessage") {
		const contentArr = Array.isArray(it.content) ? it.content : [];
		const rawText = contentArr
			.filter((c): c is Record<string, unknown> => isRecord(c) && c.type === "text")
			.map((c) => String(c.text ?? ""))
			.join("\n");
		const { paseoKind, historyOmitted, omOmitted, body: current } = cleanUserText(rawText);

		let speaker: string;
		let isHuman: boolean;
		if (paseoKind !== null && paseoKind !== "user-message") {
			speaker = `Paseo ${paseoKind}`;
			isHuman = false;
		} else {
			speaker = session.parent ? "Parent prompt" : "User";
			isHuman = !session.parent;
		}

		// Only extract skill references from the current turn, never from omitted history fragments.
		if (isHuman || session.parent) {
			collectSkillRefs(current, session.skills, paths);
		}

		if (isHuman) {
			session.userMessages += 1;
			if (!session.firstUser && current) {
				session.firstUser = clip(current.replace(/\n/g, " "), 120);
			}
		} else if (!session.firstFallback && current) {
			const prefix = paseoKind ? `[${speaker}] ` : "";
			session.firstFallback = clip(`${prefix}${current}`.replace(/\n/g, " "), 120);
		}

		session.events.push({
			type: "user",
			line,
			sourceLine: line,
			source: filePath,
			timestamp,
			speaker,
			isHuman,
			paseoKind,
			body: current,
			rawContent: rawText,
			historyOmitted,
			omOmitted,
		});
	} else if (itemType === "AgentMessage") {
		const contentArr = Array.isArray(it.content) ? it.content : [];
		const text = contentArr
			.map((c) => (isRecord(c) ? String(c.text ?? "") : ""))
			.join("");
		session.events.push({
			type: "agent",
			line,
			sourceLine: line,
			source: filePath,
			timestamp,
			phase: String(it.phase || ""),
			text,
		});
	} else if (itemType === "CommandExecution") {
		const rawCmd = it.command;
		const cmd =
			Array.isArray(rawCmd) && rawCmd.length > 0
				? String(rawCmd[rawCmd.length - 1])
				: String(rawCmd ?? "");
		collectSkillRefs(cmd, session.skills, paths);
		session.toolCounts.CommandExecution = (session.toolCounts.CommandExecution ?? 0) + 1;

		const rawCode = it.exit_code;
		const code = typeof rawCode === "number" ? rawCode : null;
		const output = String(it.aggregated_output ?? "");
		if (code !== 0 && code !== null) {
			session.failures += 1;
			session.events.push({
				type: "command_failure",
				line,
				sourceLine: line,
				source: filePath,
				timestamp,
				command: cmd,
				exitCode: code,
				output,
			});
		} else {
			session.events.push({
				type: "command",
				line,
				sourceLine: line,
				source: filePath,
				timestamp,
				command: cmd,
				exitCode: code ?? 0,
				output,
			});
		}
	} else if (itemType === "FileChange") {
		const changes = isRecord(it.changes) ? it.changes : {};
		for (const [changedPath, change] of Object.entries(changes)) {
			collectSkillRefs(changedPath, session.skills, paths);
			session.toolCounts.FileChange = (session.toolCounts.FileChange ?? 0) + 1;
			const changeType = isRecord(change) && change.type ? String(change.type) : "change";
			session.events.push({
				type: "file_change",
				line,
				sourceLine: line,
				source: filePath,
				timestamp,
				changeType,
				path: changedPath,
			});
		}
	} else if (itemType === "McpToolCall") {
		const server = String(it.server ?? "");
		const tool = String(it.tool ?? "");
		const key = `mcp:${server}.${tool}`;
		session.toolCounts[key] = (session.toolCounts[key] ?? 0) + 1;
		const resultObj = isRecord(it.result) ? it.result : null;
		const failed = Boolean(resultObj?.isError || it.error);
		if (failed) {
			session.failures += 1;
		}
		session.events.push({
			type: failed ? "mcp_failure" : "mcp_call",
			line,
			sourceLine: line,
			source: filePath,
			timestamp,
			server,
			tool,
			failed,
			error: it.error ?? null,
			result: it.result ?? null,
		});
	} else if (itemType === "Extension") {
		const extKind = String(it.kind ?? "");
		session.toolCounts[extKind || "Extension"] =
			(session.toolCounts[extKind || "Extension"] ?? 0) + 1;
		session.events.push({
			type: "extension",
			line,
			sourceLine: line,
			source: filePath,
			timestamp,
			extKind,
			query: String(it.query ?? ""),
		});
	} else if (itemType === "SubAgentActivity" && it.kind === "started") {
		session.events.push({
			type: "subagent_started",
			line,
			sourceLine: line,
			source: filePath,
			timestamp,
			agentPath: String(it.agent_path ?? ""),
			agentThreadId: String(it.agent_thread_id ?? ""),
		});
	} else if (itemType === "ContextCompaction") {
		session.events.push({
			type: "context_compaction",
			line,
			sourceLine: line,
			source: filePath,
			timestamp,
		});
	}
}

/**
 * Parse one Codex .jsonl or .jsonl.zst rollout segment.
 */
function parseCodexSegment(filePath: string, paths: SessionPaths): CodexSession {
	const session: CodexSession = {
		harness: "codex",
		id: path.basename(filePath),
		path: filePath,
		sources: [filePath],
		paseoId: "",
		paseoIds: [],
		paseoArchived: false,
		paseoTitle: "",
		labels: {},
		cwd: "",
		project: "",
		parent: "",
		agentPath: "",
		forkedFrom: "",
		forkedOrdinal: null,
		kind: "root",
		kindShort: "root",
		isBackground: false,
		first: null,
		last: null,
		events: [],
		skills: new Set(),
		userMessages: 0,
		interrupts: 0,
		failures: 0,
		firstUser: "",
		firstFallback: "",
		toolCounts: {},
		metaSeen: false,
		lineCount: 0,
	};

	const lines = readCodexLines(filePath);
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
		const timestamp = parseIsoTimestamp(o.timestamp);
		if (timestamp) {
			if (!session.first || timestamp < session.first) {
				session.first = timestamp;
			}
			if (!session.last || timestamp > session.last) {
				session.last = timestamp;
			}
		}

		const p = o.payload;
		if (!isRecord(p)) {
			continue;
		}
		const kind = o.type;
		const sub = p.type;

		if (kind === "session_meta" && (!session.metaSeen || !session.cwd)) {
			session.metaSeen = true;
			session.id = p.id ? String(p.id) : session.id;
			session.cwd = session.cwd || String(p.cwd || "");
			session.parent = session.parent || String(p.parent_thread_id || "");
			session.agentPath = session.agentPath || String(p.agent_path || "");
			const hb = isRecord(p.history_base) ? p.history_base : {};
			session.forkedFrom = session.forkedFrom || String(p.forked_from_id || hb.thread_id || "");
			if (session.forkedOrdinal === null) {
				const ordinal =
					p.forked_from_ordinal_exclusive !== undefined && p.forked_from_ordinal_exclusive !== null
						? p.forked_from_ordinal_exclusive
						: hb.end_ordinal_exclusive;
				if (ordinal !== undefined && ordinal !== null) {
					session.forkedOrdinal = Number(ordinal);
				}
			}
		} else if (kind === "response_item" && p.role === "user") {
			const contentArr = Array.isArray(p.content) ? p.content : [];
			const text = contentArr
				.map((c) => (isRecord(c) ? String(c.text ?? "") : ""))
				.join("");
			const m = SKILL_INVOKE_RE.exec(text);
			if (m) {
				const skillName = m[1];
				const skillPath = m[2];
				collectSkillRefs(skillPath, session.skills, paths);
				session.events.push({
					type: "skill_invoked",
					line,
					sourceLine: line,
					source: filePath,
					timestamp,
					name: skillName,
					path: skillPath,
				});
			}
		} else if (kind === "event_msg" && sub === "turn_aborted") {
			session.interrupts += 1;
			session.events.push({
				type: "interrupt",
				line,
				sourceLine: line,
				source: filePath,
				timestamp,
				text: "turn aborted by user",
			});
		} else if (kind === "event_msg" && sub === "task_complete" && p.error) {
			session.interrupts += 1;
			const errMsg = isRecord(p.error) ? String(p.error.message || "") : String(p.error);
			session.events.push({
				type: "interrupt",
				line,
				sourceLine: line,
				source: filePath,
				timestamp,
				text: `turn failed: ${clip(errMsg, OUTPUT_LIMIT)}`,
			});
		} else if (kind === "event_msg" && sub === "item_completed") {
			handleCodexItem(session, p.item, timestamp, line, filePath, paths);
		}
	}

	session.kind = session.parent ? "subagent" : "root";
	session.kindShort = session.parent ? "sub" : "root";
	return session;
}

function compareSegmentFreshness(a: CodexSession, b: CodexSession): number {
	const aLast = a.last ? a.last.getTime() : -Infinity;
	const bLast = b.last ? b.last.getTime() : -Infinity;
	if (aLast !== bLast) {
		return aLast - bLast;
	}
	if (a.events.length !== b.events.length) {
		return a.events.length - b.events.length;
	}
	// Prefer uncompressed live copy on exact tie.
	const aLive = a.path.endsWith(".zst") ? 0 : 1;
	const bLive = b.path.endsWith(".zst") ? 0 : 1;
	return aLive - bLive;
}

/**
 * Merge complementary rollout files sharing a session ID, deduplicating archive copies
 * by normalized filename stem and assigning monotonic 1-based virtual line numbers
 * across merged segments (preserving per-file sourceLine).
 */
function mergeCodexSegments(segments: CodexSession[]): CodexSession {
	const byStem = new Map<string, CodexSession>();
	for (const seg of segments) {
		const stem = normalizedStem(seg.path);
		const prev = byStem.get(stem);
		if (!prev || compareSegmentFreshness(seg, prev) > 0) {
			byStem.set(stem, seg);
		}
	}

	const ordered = [...byStem.values()].sort((a, b) => {
		const aFirst = a.first ? a.first.getTime() : -Infinity;
		const bFirst = b.first ? b.first.getTime() : -Infinity;
		if (aFirst !== bFirst) {
			return aFirst - bFirst;
		}
		return path.basename(a.path).localeCompare(path.basename(b.path));
	});

	if (ordered.length === 1) {
		const single = ordered[0];
		single.kind = single.parent ? "subagent" : "root";
		single.kindShort = single.parent ? "sub" : "root";
		return single;
	}

	const firstSeg = ordered[0];
	const merged: CodexSession = {
		...firstSeg,
		sources: ordered.map((seg) => seg.path),
		cwd: "",
		parent: "",
		agentPath: "",
		forkedFrom: "",
		forkedOrdinal: null,
		first: null,
		last: null,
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

	let lineOffset = 0;
	for (let i = 0; i < ordered.length; i += 1) {
		const seg = ordered[i];
		merged.cwd = merged.cwd || seg.cwd;
		merged.parent = merged.parent || seg.parent;
		merged.agentPath = merged.agentPath || seg.agentPath;
		merged.forkedFrom = merged.forkedFrom || seg.forkedFrom;
		if (merged.forkedOrdinal === null && seg.forkedOrdinal !== null) {
			merged.forkedOrdinal = seg.forkedOrdinal;
		}
		if (seg.first && (!merged.first || seg.first < merged.first)) {
			merged.first = seg.first;
		}
		if (seg.last && (!merged.last || seg.last > merged.last)) {
			merged.last = seg.last;
		}
		for (const sk of seg.skills) {
			merged.skills.add(sk);
		}
		merged.userMessages += seg.userMessages;
		merged.interrupts += seg.interrupts;
		merged.failures += seg.failures;
		merged.firstUser = merged.firstUser || seg.firstUser;
		merged.firstFallback = merged.firstFallback || seg.firstFallback;
		for (const [toolName, count] of Object.entries(seg.toolCounts)) {
			merged.toolCounts[toolName] = (merged.toolCounts[toolName] ?? 0) + count;
		}
		if (i > 0) {
			merged.events.push({
				type: "segment_boundary",
				filename: path.basename(seg.path),
				source: seg.path,
				timestamp: seg.first,
			});
		}

		let maxSegLine = seg.lineCount || 0;
		for (const ev of seg.events) {
			const origLine = typeof ev.sourceLine === "number" ? ev.sourceLine : ev.line;
			if (typeof origLine === "number") {
				if (origLine > maxSegLine) {
					maxSegLine = origLine;
				}
				merged.events.push({
					...ev,
					sourceLine: origLine,
					line: lineOffset + origLine,
				});
			} else {
				merged.events.push({ ...ev });
			}
		}
		lineOffset += maxSegLine;
	}

	merged.lineCount = lineOffset;
	merged.kind = merged.parent ? "subagent" : "root";
	merged.kindShort = merged.parent ? "sub" : "root";
	return merged;
}

/**
 * Discover and load Codex sessions from both sessions/ and archived_sessions/.
 */
export function loadCodexSessions({
	paths,
	since = null,
	until = null,
	includeBackground = false,
	paseoMetadata = null,
}: HarnessLoadOptions): HarnessLoadResult {
	const codexDir = paths.codexDir;
	let rootStat: fs.Stats;
	try {
		rootStat = fs.statSync(codexDir);
	} catch (err) {
		if (getErrnoCode(err) === "ENOENT") {
			return { sessions: [], skippedBackground: 0 };
		}
		throw err;
	}
	if (!rootStat.isDirectory()) {
		throw new Error(`Codex path is not a directory: ${codexDir}`);
	}

	const livePaths = walkMatchingFiles(path.join(codexDir, "sessions"), (name) =>
		name.endsWith(".jsonl"),
	);
	const archivedPaths = walkMatchingFiles(
		path.join(codexDir, "archived_sessions"),
		(name) => name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"),
	);
	const allPaths = [...livePaths, ...archivedPaths];

	const grouped = new Map<string, CodexSession[]>();
	for (const filePath of allPaths) {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(filePath);
		} catch {
			continue;
		}
		if (since && stat.mtimeMs < since.getTime()) {
			continue;
		}
		const seg = parseCodexSegment(filePath, paths);
		if (since || until) {
			if (!inTimeWindow(seg.first, seg.last, since, until)) {
				continue;
			}
		} else if (!seg.first || !seg.last) {
			const fallbackTime = new Date(stat.mtimeMs);
			seg.first = seg.first ?? fallbackTime;
			seg.last = seg.last ?? fallbackTime;
		}
		const existing = grouped.get(seg.id);
		if (existing) {
			existing.push(seg);
		} else {
			grouped.set(seg.id, [seg]);
		}
	}

	const sessions: SessionRecord[] = [];
	let skippedBackground = 0;
	for (const segs of grouped.values()) {
		const merged = mergeCodexSegments(segs);
		const paseoMeta = paseoMetadata?.byProviderSession.get(`codex:${merged.id}`);
		attachPaseoMetadata(merged, paseoMeta);
		if (merged.isBackground && !includeBackground) {
			skippedBackground += 1;
			continue;
		}
		sessions.push(merged);
	}

	return { sessions, skippedBackground };
}
