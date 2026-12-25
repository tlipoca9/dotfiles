import fs from "node:fs";
import path from "node:path";

import {
	CMD_LIMIT,
	cleanUserText,
	clip,
	collectSkillRefs,
	inTimeWindow,
	isTruthyLabel,
	parseIsoTimestamp,
} from "./clean.ts";
import type {
	HarnessLoadOptions,
	HarnessLoadResult,
	PaseoMetadataIndex,
	PaseoMetadataRecord,
	SessionPaths,
	SessionRecord,
} from "./types.ts";

const UUID_RE = /^[0-9a-f-]{36}$/i;
const EXIT_CODE_RE =
	/^(?:Created At:[^\n]*\nCompleted At:[^\n]*\n)+Command exited with code (\d+)\./m;
const SUBAGENT_CID_RE = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/gi;
const WORKSPACE_URI_RE = /Active Workspaces:\s*\n\s*-\s*([^\s"',;)\]`]+)/;
const CWD_FALLBACK_RE = /(?:^|\s)(?:cwd|Source directory):\s*(\/[^\s"',;)\]`]+)/;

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
 * Extract the underlying harness session ID from a Paseo agent JSON record.
 * Supports pluginProviderPersistence, `plugin:<json>` payloads, and direct
 * persistence/runtimeInfo session IDs across all Paseo providers.
 */
function extractPaseoSessionId(agent: Record<string, unknown>, provider: string): string {
	const persistence = isRecord(agent.persistence) ? agent.persistence : {};
	const meta = isRecord(persistence.metadata) ? persistence.metadata : {};
	const pluginPersist = isRecord(meta.pluginProviderPersistence)
		? meta.pluginProviderPersistence
		: {};
	const pluginData = isRecord(pluginPersist.data) ? pluginPersist.data : {};
	if (pluginData.sessionId) {
		return String(pluginData.sessionId).trim();
	}

	const containers: Record<string, unknown>[] = [
		persistence,
		isRecord(agent.runtimeInfo) ? agent.runtimeInfo : {},
	];
	for (const container of containers) {
		const raw = container.sessionId;
		if (typeof raw !== "string") {
			continue;
		}
		const trimmed = raw.trim();
		if (!trimmed) {
			continue;
		}
		if (trimmed.startsWith("plugin:")) {
			try {
				const parsed: unknown = JSON.parse(trimmed.slice("plugin:".length));
				const sid = isRecord(parsed) && isRecord(parsed.data) ? parsed.data.sessionId : null;
				if (sid) {
					return String(sid).trim();
				}
			} catch {
				// Ignore malformed plugin payload.
			}
		} else if (provider !== "antigravity" || UUID_RE.test(trimmed)) {
			return trimmed;
		}
	}
	return "";
}

function aggregatePaseoMetas(metas: PaseoMetadataRecord[]): PaseoMetadataRecord {
	const sorted = [...metas].sort((a, b) => {
		const archDiff = (a.archived ? 1 : 0) - (b.archived ? 1 : 0);
		if (archDiff !== 0) return archDiff;
		return a.paseoId.localeCompare(b.paseoId);
	});
	const primary = sorted[0];
	const paseoIds: string[] = [];
	const labels: Record<string, unknown> = {};
	let cwd = "";
	let title = "";

	// Apply lowest-priority records first so the primary active agent wins on conflicts.
	for (let i = sorted.length - 1; i >= 0; i -= 1) {
		const m = sorted[i];
		Object.assign(labels, m.labels);
		if (m.cwd) cwd = m.cwd;
		if (m.title) title = m.title;
	}
	for (const m of sorted) {
		if (m.paseoId && !paseoIds.includes(m.paseoId)) {
			paseoIds.push(m.paseoId);
		}
	}
	return {
		paseoId: primary.paseoId,
		paseoIds,
		provider: primary.provider,
		sessionId: primary.sessionId,
		cwd,
		title,
		labels,
		archived: primary.archived,
		path: primary.path,
	};
}

/**
 * Load Paseo agent JSON metadata under <paseoDir>/agents/*\/*.json, preserving
 * all Paseo agent IDs when multiple Paseo agents wrap the same session.
 */
export function loadPaseoMetadata(paths: SessionPaths): PaseoMetadataIndex {
	const agGroups = new Map<string, PaseoMetadataRecord[]>();
	const providerGroups = new Map<string, PaseoMetadataRecord[]>();
	const byPaseoId = new Map<string, PaseoMetadataRecord>();
	const paseoToAgSession = new Map<string, string>();

	const agentsDir = paths.paseoAgentsDir;
	let dirStat: fs.Stats;
	try {
		dirStat = fs.statSync(agentsDir);
	} catch (err) {
		if (getErrnoCode(err) === "ENOENT") {
			return {
				byAgSession: new Map(),
				byProviderSession: new Map(),
				byPaseoId,
				paseoToAgSession,
			};
		}
		throw err;
	}
	if (!dirStat.isDirectory()) {
		throw new Error(`Paseo agents path is not a directory: ${agentsDir}`);
	}

	const buckets = fs
		.readdirSync(agentsDir, { withFileTypes: true })
		.filter((b) => b.isDirectory())
		.sort((a, b) => a.name.localeCompare(b.name));

	for (const bucket of buckets) {
		const bucketPath = path.join(agentsDir, bucket.name);
		let entries: fs.Dirent[];
		try {
			entries = fs
				.readdirSync(bucketPath, { withFileTypes: true })
				.filter((e) => e.isFile() && e.name.endsWith(".json"))
				.sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			continue;
		}
		for (const entry of entries) {
			const filePath = path.join(bucketPath, entry.name);
			let data: unknown;
			try {
				data = JSON.parse(fs.readFileSync(filePath, "utf8"));
			} catch {
				continue;
			}
			if (!isRecord(data)) {
				continue;
			}
			const provider = String(data.provider || "");
			const paseoId = String(data.id || "");
			const labels = isRecord(data.labels) ? data.labels : {};
			const sessionId = extractPaseoSessionId(data, provider);

			const meta: PaseoMetadataRecord = {
				paseoId,
				paseoIds: paseoId ? [paseoId] : [],
				provider,
				sessionId,
				cwd: String(data.cwd || ""),
				title: String(data.title || ""),
				labels,
				archived: Boolean(data.archivedAt),
				path: filePath,
			};

			if (paseoId) {
				byPaseoId.set(paseoId, meta);
			}
			if (provider === "antigravity" && sessionId) {
				const existing = agGroups.get(sessionId);
				if (existing) {
					existing.push(meta);
				} else {
					agGroups.set(sessionId, [meta]);
				}
				if (paseoId) {
					paseoToAgSession.set(paseoId, sessionId);
				}
			}
			if (provider && sessionId) {
				const key = `${provider}:${sessionId}`;
				const existing = providerGroups.get(key);
				if (existing) {
					existing.push(meta);
				} else {
					providerGroups.set(key, [meta]);
				}
			}
		}
	}

	const byAgSession = new Map<string, PaseoMetadataRecord>();
	for (const [sid, group] of agGroups.entries()) {
		byAgSession.set(sid, aggregatePaseoMetas(group));
	}
	const byProviderSession = new Map<string, PaseoMetadataRecord>();
	for (const [key, group] of providerGroups.entries()) {
		byProviderSession.set(key, aggregatePaseoMetas(group));
	}

	return { byAgSession, byProviderSession, byPaseoId, paseoToAgSession };
}

function unquoteArg(val: unknown): string {
	const s = String(val ?? "");
	if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
		try {
			const decoded: unknown = JSON.parse(s);
			if (typeof decoded === "string") {
				return decoded;
			}
		} catch {
			// Keep original string.
		}
	}
	return s;
}

export interface FormattedAntigravityTool {
	name: string;
	args: Record<string, unknown>;
	summaryLine: string;
}

export function formatAntigravityToolLine(
	tc: Record<string, unknown>,
	skills: Set<string>,
	paths: SessionPaths,
): FormattedAntigravityTool {
	const name = String(tc.name || tc.tool_name || "?");
	let rawArgs: unknown = tc.arguments ?? tc.args ?? {};
	if (typeof rawArgs === "string") {
		try {
			rawArgs = JSON.parse(rawArgs);
		} catch {
			rawArgs = { raw: rawArgs };
		}
	}
	const args: Record<string, unknown> = isRecord(rawArgs) ? rawArgs : { raw: String(rawArgs) };

	for (const key of ["Path", "CommandLine", "ScriptPath", "Script", "Prompt"]) {
		const val = args[key];
		if (typeof val === "string") {
			collectSkillRefs(unquoteArg(val), skills, paths);
		}
	}

	let summaryLine: string;
	if (name === "run_command") {
		const cmd = unquoteArg(args.CommandLine).replace(/\n/g, " ");
		summaryLine = `- \`$ ${clip(cmd, CMD_LIMIT)}\``;
	} else if (name === "call_mcp_tool") {
		const target = `${unquoteArg(args.ServerName || "?")}.${unquoteArg(args.ToolName || "?")}`;
		summaryLine = `- mcp ${target}`;
	} else {
		const rawTarget =
			args.Path ||
			args.url ||
			args.query ||
			args.Role ||
			args.toolSummary ||
			args.Description ||
			args.agentId ||
			args.Action ||
			"";
		const target = unquoteArg(rawTarget).replace(/\n/g, " ");
		summaryLine = `- ${clip(`${name}: ${target}`, CMD_LIMIT)}`;
	}

	return { name, args, summaryLine };
}

function normalizeTruncatedFields(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.map((item) => String(item));
	}
	if (isRecord(value)) {
		return Object.keys(value);
	}
	return [];
}

interface AntigravitySession extends SessionRecord {
	harness: "antigravity";
	fullPath: string;
	isOmWorker: boolean;
	isBtw: boolean;
	isSchedule: boolean;
	btwMainPaseo: string;
	paseoParentAgent: string;
	hasUserInput: boolean;
	startsWithSystem: boolean;
	spawnedSubagents: string[];
	hasTruncatedFields: boolean;
}

/**
 * Parse a single Antigravity transcript.jsonl into a normalized session model.
 */
function parseAntigravityTranscript(
	cid: string,
	transcriptPath: string,
	paseoMeta: PaseoMetadataRecord | null,
	paths: SessionPaths,
): AntigravitySession {
	const labels = paseoMeta?.labels ?? {};
	const paseoIds = Array.isArray(paseoMeta?.paseoIds)
		? [...paseoMeta.paseoIds]
		: paseoMeta?.paseoId
			? [paseoMeta.paseoId]
			: [];
	const session: AntigravitySession = {
		harness: "antigravity",
		id: cid,
		path: transcriptPath,
		fullPath: path.join(path.dirname(transcriptPath), "transcript_full.jsonl"),
		sources: [transcriptPath],
		paseoId: paseoMeta?.paseoId ?? "",
		paseoIds,
		paseoArchived: Boolean(paseoMeta?.archived),
		paseoTitle: paseoMeta?.title ?? "",
		labels,
		cwd: paseoMeta?.cwd ?? "",
		project: "",
		parent: "",
		kind: "root",
		kindShort: "root",
		isBackground: false,
		isOmWorker: isTruthyLabel(labels["observational-memory.worker"]),
		isBtw: isTruthyLabel(labels.lumenBtw),
		isSchedule:
			isTruthyLabel(labels["paseo.schedule-run"]) || isTruthyLabel(labels["paseo.schedule-id"]),
		btwMainPaseo: String(labels.lumenMainAgent || ""),
		paseoParentAgent: String(labels["paseo.parent-agent-id"] || ""),
		hasUserInput: false,
		startsWithSystem: false,
		first: null,
		last: null,
		events: [],
		skills: new Set(),
		userMessages: 0,
		interrupts: 0,
		failures: 0,
		firstUser: "",
		firstFallback: "",
		spawnedSubagents: [],
		toolCounts: {},
		hasTruncatedFields: false,
		lineCount: 0,
	};

	const rawText = fs.readFileSync(transcriptPath, "utf8");
	const lines = rawText.split(/\r?\n/);
	session.lineCount =
		lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;

	let firstRecord = true;
	let pendingSubagentCall = false;

	for (let idx = 0; idx < lines.length; idx += 1) {
		const rawLine = lines[idx];
		if (!rawLine.trim()) {
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawLine);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) {
			continue;
		}

		const line = idx + 1;
		const timestamp = parseIsoTimestamp(parsed.created_at);
		if (timestamp) {
			if (!session.first || timestamp < session.first) {
				session.first = timestamp;
			}
			if (!session.last || timestamp > session.last) {
				session.last = timestamp;
			}
		}

		const rtype = String(parsed.type || "");
		const status = String(parsed.status || "");
		const content = String(parsed.content ?? "");
		const truncatedFields = normalizeTruncatedFields(parsed.truncated_fields);
		if (truncatedFields.length > 0) {
			session.hasTruncatedFields = true;
		}

		if (firstRecord) {
			firstRecord = false;
			if (rtype === "SYSTEM_MESSAGE") {
				session.startsWithSystem = true;
			}
		}

		if (!session.cwd && content && (rtype === "SYSTEM_MESSAGE" || rtype === "USER_INPUT")) {
			const wsMatch = WORKSPACE_URI_RE.exec(content);
			if (wsMatch) {
				session.cwd = wsMatch[1];
			} else {
				const cwdMatch = CWD_FALLBACK_RE.exec(content);
				if (cwdMatch) {
					session.cwd = cwdMatch[1];
				}
			}
		}

		if (rtype === "USER_INPUT") {
			session.hasUserInput = true;
			const cleaned = cleanUserText(content);
			const { historyOmitted, btwOmitted, omOmitted, paseoKind, body } = cleaned;
			let speaker: string;
			let isHuman: boolean;
			if (paseoKind !== null && paseoKind !== "user-message") {
				speaker = `Paseo ${paseoKind}`;
				isHuman = false;
			} else {
				speaker = session.isBtw ? "User (btw)" : "User";
				isHuman = true;
			}

			if (isHuman) {
				collectSkillRefs(body, session.skills, paths);
				session.userMessages += 1;
				if (!session.firstUser && body) {
					session.firstUser = clip(body.replace(/\n/g, " "), 120);
				}
			} else if (!session.firstFallback && body) {
				const prefix = paseoKind ? `[${speaker}] ` : "";
				session.firstFallback = clip(`${prefix}${body}`.replace(/\n/g, " "), 120);
			}

			session.events.push({
				type: "user",
				line,
				source: transcriptPath,
				timestamp,
				speaker,
				isHuman,
				paseoKind,
				body,
				rawContent: content,
				historyOmitted,
				btwOmitted,
				omOmitted,
				truncatedFields,
			});
		} else if (rtype === "PLANNER_RESPONSE") {
			const tcs = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
			pendingSubagentCall = false;
			for (const tc of tcs) {
				if (!isRecord(tc)) {
					continue;
				}
				const formatted = formatAntigravityToolLine(tc, session.skills, paths);
				if (formatted.name === "invoke_subagent") {
					pendingSubagentCall = true;
				}
				session.toolCounts[formatted.name] = (session.toolCounts[formatted.name] ?? 0) + 1;
				session.events.push({
					type: "tool_call",
					line,
					source: transcriptPath,
					timestamp,
					name: formatted.name,
					args: formatted.args,
					summaryLine: formatted.summaryLine,
					truncatedFields,
				});
			}

			const text = content.trim();
			if (
				status === "ERROR" ||
				text.includes("Prohibited Use policy") ||
				text.includes("The prompt could not be submitted")
			) {
				session.interrupts += 1;
				session.events.push({
					type: "interrupt",
					line,
					source: transcriptPath,
					timestamp,
					text: text || `planner error (${status})`,
					truncatedFields,
				});
			} else if (text) {
				session.events.push({
					type: "agent",
					line,
					source: transcriptPath,
					timestamp,
					text,
					truncatedFields,
				});
			}
		} else if (rtype === "GENERIC") {
			let recordedSpecific = false;
			if (pendingSubagentCall) {
				SUBAGENT_CID_RE.lastIndex = 0;
				let m: RegExpExecArray | null;
				while ((m = SUBAGENT_CID_RE.exec(content)) !== null) {
					const childCid = m[1];
					if (childCid !== cid) {
						session.spawnedSubagents.push(childCid);
						session.events.push({
							type: "subagent_started",
							line,
							source: transcriptPath,
							timestamp,
							childId: childCid,
							truncatedFields,
						});
					}
				}
			}

			if (status === "ERROR") {
				recordedSpecific = true;
				session.failures += 1;
				session.events.push({
					type: "failure",
					line,
					source: transcriptPath,
					timestamp,
					failureKind: "tool_error",
					text: content,
					truncatedFields,
				});
			} else {
				const exitMatch = EXIT_CODE_RE.exec(content);
				if (exitMatch) {
					const code = Number.parseInt(exitMatch[1], 10);
					if (code !== 0) {
						recordedSpecific = true;
						session.failures += 1;
						session.events.push({
							type: "failure",
							line,
							source: transcriptPath,
							timestamp,
							failureKind: "command_exit",
							exitCode: code,
							text: content,
							truncatedFields,
						});
					}
				}
			}

			if (!recordedSpecific && content.trim()) {
				session.events.push({
					type: "tool_result",
					line,
					source: transcriptPath,
					timestamp,
					status,
					text: content,
					truncatedFields,
				});
			}
		} else if (rtype === "SYSTEM_MESSAGE") {
			if (
				content.includes("user force cancellation") ||
				content.toLowerCase().includes("turn aborted")
			) {
				session.interrupts += 1;
				session.events.push({
					type: "interrupt",
					line,
					source: transcriptPath,
					timestamp,
					text: "cancelled by user",
					truncatedFields,
				});
			} else {
				if (session.startsWithSystem && !session.firstFallback) {
					const cleaned = content.replace(/<\/?SYSTEM_MESSAGE>/g, "").trim();
					const firstLine = cleaned
						.split(/\r?\n/)
						.map((ln) => ln.trim())
						.find((ln) => ln && !ln.startsWith("The following is a"));
					if (firstLine) {
						session.firstFallback = clip(firstLine, 120);
					}
				}
				if (content.trim()) {
					session.events.push({
						type: "system",
						line,
						source: transcriptPath,
						timestamp,
						text: content,
						truncatedFields,
					});
				}
			}
		}
	}

	return session;
}

function classifyAndLinkAntigravity(
	sessions: AntigravitySession[],
	paseoMetadata: PaseoMetadataIndex,
): void {
	const byId = new Map(sessions.map((s) => [s.id, s]));
	const parentByChild = new Map<string, string>();
	for (const s of sessions) {
		for (const childCid of s.spawnedSubagents) {
			parentByChild.set(childCid, s.id);
		}
	}

	const { byAgSession, byPaseoId, paseoToAgSession } = paseoMetadata;

	// First pass: resolve parent links, kind classification, and subagent prompt attribution.
	for (const s of sessions) {
		const parentFromSpawn = parentByChild.get(s.id);
		if (parentFromSpawn) {
			s.parent = parentFromSpawn;
		} else if (s.isBtw && s.btwMainPaseo) {
			s.parent = paseoToAgSession.get(s.btwMainPaseo) ?? s.btwMainPaseo;
		} else if (s.paseoParentAgent) {
			s.parent = paseoToAgSession.get(s.paseoParentAgent) ?? s.paseoParentAgent;
		}

		if (s.isOmWorker) {
			s.kind = "om_worker";
			s.kindShort = "om_worker";
			s.isBackground = true;
		} else if (s.isBtw) {
			s.kind = "btw";
			s.kindShort = "btw";
			s.isBackground = false;
		} else if (s.isSchedule) {
			s.kind = "schedule";
			s.kindShort = "schedule";
			s.isBackground = false;
		} else if (s.parent || (s.startsWithSystem && !s.hasUserInput)) {
			s.kind = "subagent";
			s.kindShort = "sub";
			s.isBackground = false;
		} else {
			s.kind = "root";
			s.kindShort = "root";
			s.isBackground = false;
		}

		// Parity with Codex/Cursor & session-audit: a subagent's initial unwrapped USER_INPUT is
		// its parent task (Parent prompt, isHuman=false), while follow-up unwrapped human messages
		// or explicit user-message turns stay User (isHuman=true) so human corrections surface.
		if (s.kind === "subagent") {
			let humanCount = 0;
			let firstUser = "";
			let firstFallback = "";
			let seenParentPrompt = false;
			for (const ev of s.events) {
				if (ev.type !== "user") {
					continue;
				}
				if (ev.paseoKind === null && !seenParentPrompt) {
					seenParentPrompt = true;
					ev.speaker = "Parent prompt";
					ev.isHuman = false;
				}
				if (ev.isHuman) {
					humanCount += 1;
					if (!firstUser && ev.body) {
						firstUser = clip(ev.body.replace(/\n/g, " "), 120);
					}
				} else if (!firstFallback && ev.body) {
					const prefix =
						ev.paseoKind && ev.paseoKind !== "user-message" ? `[${ev.speaker}] ` : "";
					firstFallback = clip(`${prefix}${ev.body}`.replace(/\n/g, " "), 120);
				}
			}
			s.userMessages = humanCount;
			s.firstUser = firstUser;
			if (firstFallback) {
				s.firstFallback = firstFallback;
			}
		}
	}

	// Second pass: inherit cwd from parent session or parent Paseo metadata.
	for (const s of sessions) {
		if (s.cwd) {
			continue;
		}
		const parentSession = s.parent ? byId.get(s.parent) : undefined;
		if (parentSession?.cwd) {
			s.cwd = parentSession.cwd;
			continue;
		}
		const parentAgMeta = s.parent ? byAgSession.get(s.parent) : undefined;
		if (parentAgMeta?.cwd) {
			s.cwd = parentAgMeta.cwd;
			continue;
		}
		const parentPaseoId = s.btwMainPaseo || s.paseoParentAgent;
		const parentPaseoMeta = parentPaseoId ? byPaseoId.get(parentPaseoId) : undefined;
		if (parentPaseoMeta?.cwd) {
			s.cwd = parentPaseoMeta.cwd;
		}
	}
}

/**
 * Discover and load Antigravity sessions with Paseo metadata linkage.
 */
export function loadAntigravitySessions({
	paths,
	since = null,
	until = null,
	includeBackground = false,
	paseoMetadata = null,
}: HarnessLoadOptions): HarnessLoadResult {
	const meta = paseoMetadata ?? loadPaseoMetadata(paths);
	const brainDir = paths.agBrainDir;

	let brainStat: fs.Stats;
	try {
		brainStat = fs.statSync(brainDir);
	} catch (err) {
		if (getErrnoCode(err) === "ENOENT") {
			return { sessions: [], skippedBackground: 0, paseoMetadata: meta };
		}
		throw err;
	}
	if (!brainStat.isDirectory()) {
		throw new Error(`Antigravity brain path is not a directory: ${brainDir}`);
	}

	const allLoaded: AntigravitySession[] = [];
	const dirEntries = fs.readdirSync(brainDir, { withFileTypes: true });
	for (const entry of dirEntries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const cid = entry.name;
		const transcriptPath = path.join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl");
		let stat: fs.Stats;
		try {
			stat = fs.statSync(transcriptPath);
		} catch {
			continue;
		}
		if (!stat.isFile()) {
			continue;
		}
		if (since && stat.mtimeMs < since.getTime()) {
			continue;
		}

		const s = parseAntigravityTranscript(cid, transcriptPath, meta.byAgSession.get(cid) ?? null, paths);
		if (since || until) {
			if (!inTimeWindow(s.first, s.last, since, until)) {
				continue;
			}
		} else if (!s.first || !s.last) {
			const fallbackTime = new Date(stat.mtimeMs);
			s.first = s.first ?? fallbackTime;
			s.last = s.last ?? fallbackTime;
		}
		allLoaded.push(s);
	}

	classifyAndLinkAntigravity(allLoaded, meta);

	let skippedBackground = 0;
	const sessions: SessionRecord[] = [];
	for (const s of allLoaded) {
		if (s.isBackground && !includeBackground) {
			skippedBackground += 1;
			continue;
		}
		sessions.push(s);
	}

	return { sessions, skippedBackground, paseoMetadata: meta };
}
