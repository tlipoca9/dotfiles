import fs from "node:fs";

import { formatAntigravityToolLine } from "./antigravity.ts";
import {
	type BudgetPackResult,
	DEFAULT_MAX_BYTES,
	SessionQueryError,
	byteLength,
	cleanDisplayText,
	cleanUserText,
	clip,
	collapseWs,
	formatDateTime,
	formatJsonWithinBudget,
	formatShortTime,
	formatTextWithinBudget,
	parseTime,
	truncateUtf8,
} from "./clean.ts";
import { ALL_HARNESSES } from "./env.ts";
import {
	filterAndSortSessions,
	loadAllHarnesses,
	parseCliFlags,
	parseHarnesses,
	parseOutputFormat,
	parsePositiveInt,
	sortSessionsNewestFirst,
	writeHarnessErrors,
} from "./runtime.ts";
import type {
	CommandContext,
	HarnessError,
	HarnessName,
	OutputFormat,
	SessionEvent,
	SessionPaths,
	SessionRecord,
	UserEvent,
	WritableOutput,
} from "./types.ts";

const SHOW_USAGE = `Usage:
  session-query show <id> [options]

Arguments:
  <id>                   Full or unique prefix of Paseo agentId, Antigravity, Codex, or Cursor session ID

Options:
  --id <id>              Session ID or prefix (alternative to positional <id>)
  --harness <name>       all | antigravity | codex | cursor (default: all)
  --format <text|json>   Output format (default: text)
  --max-bytes <n>        Maximum UTF-8 output bytes (default: 4096)
  -h, --help             Show this help
`;

const SEARCH_USAGE = `Usage:
  session-query search <query> [options]

Arguments:
  <query>                Literal text (case-insensitive) or regex pattern (with --regex)

Options:
  --id <id>              Restrict search to one session (full ID or unique prefix)
  --regex                Treat <query> as a regular expression
  --case-sensitive       Perform case-sensitive matching (default: case-insensitive)
  --role <role>          user | agent | tool | all (default: all)
  --since <time>         Start of window for cross-session search (default: 7d)
  --until <time>         End of window for cross-session search (default: now)
  --harness <name>       all | antigravity | codex | cursor (default: all)
  --cwd <substring>      Filter candidate sessions by cwd or Cursor project substring
  --include-background   Include background sessions (e.g. om_worker) in cross-session search
  --limit <n>            Maximum hits to display (default: 50)
  --format <text|json>   Output format (default: text)
  --max-bytes <n>        Maximum UTF-8 output bytes (default: 4096)
  -h, --help             Show this help
`;

type RoleFilter = "user" | "agent" | "tool" | "all";
type EventRole = "user" | "agent" | "tool" | "system";

const VALID_ROLES: readonly RoleFilter[] = Object.freeze(["user", "agent", "tool", "all"]);

const TURNS_USAGE = `Usage:
  session-query turns <id> [options]

Arguments:
  <id>                   Full or unique prefix of Paseo agentId, Antigravity, Codex, or Cursor session ID

Options:
  --id <id>              Session ID or prefix (alternative to positional <id>)
  --range <start:end>    1-based turn range (e.g. 1:5, 3:, :5, or 3; default: 1:<total>)
  --lines <start:end>    1-based JSONL line range (e.g. 10:25, 10:, :20, or 10)
  --harness <name>       all | antigravity | codex | cursor (default: all)
  --raw                  Keep original unstripped user wrappers
  --format <text|json>   Output format (default: text)
  --max-bytes <n>        Maximum UTF-8 output bytes (default: 4096)
  -h, --help             Show this help
`;

interface SessionTurn {
	index: number;
	timestamp: Date | null;
	speaker: string;
	userText: string;
	agentText: string;
	lineStart: number | null;
	lineEnd: number | null;
	toolCalls: number;
	tools: Record<string, number>;
	failures: number;
	interrupts: number;
	events: SessionEvent[];
}

interface SearchMatch {
	index: number;
	length: number;
}

interface SearchHit {
	harness: HarnessName;
	session_id: string;
	paseo_id: string | null;
	timestamp: string | null;
	turn: number | null;
	line: number | null;
	role: EventRole;
	event_type: SessionEvent["type"];
	tool: string | null;
	snippet: string;
	hydrated: boolean;
	full_unavailable: boolean;
}

interface BoundedRange {
	start: number;
	end: number;
	effectiveEnd: number;
	outOfBounds: boolean;
	requested: string;
}

interface SerializedTurnEvent {
	type: SessionEvent["type"];
	role: EventRole;
	line: number | null;
	timestamp: string | null;
	source_line?: number;
	hydrated?: boolean;
	full_unavailable?: boolean;
	speaker?: string;
	text?: string;
	status?: string;
	failure_kind?: string;
	exit_code?: number;
	name?: string;
	args?: Record<string, unknown>;
	command?: string;
	output?: string;
	change_type?: string;
	path?: string;
	server?: string;
	tool?: string;
	failed?: boolean;
	error?: unknown;
	result?: unknown;
	ext_kind?: string;
	query?: string;
	child_id?: string | null;
	agent_path?: string;
	filename?: string;
}

interface PagedItem {
	events: SerializedTurnEvent[];
	events_omitted?: number;
}

interface GroupedLineEntry extends PagedItem {
	line: number;
	turn: number | null;
	timestamp: string | null;
	hydrated: boolean;
	full_unavailable: boolean;
}

interface SerializedTurnEntry extends PagedItem {
	turn: number;
	timestamp: string | null;
	speaker: string;
	line_start: number | null;
	line_end: number | null;
	hydrated: boolean;
	full_unavailable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isRoleFilter(value: string): value is RoleFilter {
	return (VALID_ROLES as readonly string[]).includes(value);
}

function sessionLookupIds(s: SessionRecord): string[] {
	const ids = [s.id];
	if (Array.isArray(s.paseoIds) && s.paseoIds.length > 0) {
		ids.push(...s.paseoIds);
	} else if (s.paseoId) {
		ids.push(s.paseoId);
	}
	return ids;
}

function formatCandidateSummary(s: SessionRecord): string {
	const parts = [`[${s.harness}]`, s.id];
	if (s.paseoId) {
		parts.push(`paseo=${s.paseoId}`);
	}
	parts.push(`kind=${s.kind}`);
	parts.push(`${formatDateTime(s.first)}..${formatDateTime(s.last)}`);
	parts.push(`cwd=${s.cwd || s.project || "-"}`);
	const preview = clip(collapseWs(s.firstUser || s.firstFallback || ""), 70);
	if (preview) {
		parts.push(`"${preview}"`);
	}
	return parts.join(" | ");
}

function dedupeSessions(sessions: readonly SessionRecord[]): SessionRecord[] {
	const seen = new Set<string>();
	const out: SessionRecord[] = [];
	for (const s of sessions) {
		const key = `${s.harness}:${s.id}`;
		if (!seen.has(key)) {
			seen.add(key);
			out.push(s);
		}
	}
	return out;
}

/**
 * Resolve a single session by full or unique prefix of Paseo agentId, Antigravity cid,
 * Codex ID, or Cursor ID. Throws SESSION_NOT_FOUND or AMBIGUOUS_SESSION_ID.
 */
function resolveSessionById(
	query: unknown,
	{
		paths,
		harnesses = ALL_HARNESSES,
		stderr = null,
	}: {
		paths: SessionPaths;
		harnesses?: readonly HarnessName[];
		stderr?: WritableOutput | null;
	},
): { session: SessionRecord; errors: HarnessError[] } {
	const q = String(query ?? "").trim();
	if (!q) {
		throw new SessionQueryError("INVALID_ARGUMENT", "Missing session ID or prefix.", {
			exitCode: 2,
		});
	}

	const loaded = loadAllHarnesses({
		paths,
		harnesses,
		since: null,
		until: null,
		includeBackground: true,
	});
	writeHarnessErrors(stderr, loaded.errors);

	const all = loaded.sessions;
	const findMatches = (predicate: (s: SessionRecord) => boolean): SessionRecord[] =>
		dedupeSessions(all.filter(predicate));

	// 1. Exact case-sensitive match
	let matches = findMatches((s) => sessionLookupIds(s).some((id) => id === q));

	// 2. Prefix case-sensitive match
	if (matches.length === 0) {
		matches = findMatches((s) => sessionLookupIds(s).some((id) => id.startsWith(q)));
	}

	// 3. Case-insensitive fallback (e.g. uppercase UUID copy-paste)
	if (matches.length === 0) {
		const qLower = q.toLowerCase();
		matches = findMatches((s) => sessionLookupIds(s).some((id) => id.toLowerCase() === qLower));
		if (matches.length === 0) {
			matches = findMatches((s) =>
				sessionLookupIds(s).some((id) => id.toLowerCase().startsWith(qLower)),
			);
		}
	}

	if (matches.length === 0) {
		throw new SessionQueryError("SESSION_NOT_FOUND", `Session not found for ID or prefix "${q}".`, {
			exitCode: 1,
		});
	}

	if (matches.length > 1) {
		const ordered = sortSessionsNewestFirst(matches);
		const maxShown = 20;
		const lines = ordered.slice(0, maxShown).map((s) => `  - ${formatCandidateSummary(s)}`);
		if (ordered.length > maxShown) {
			lines.push(`  ... (+${ordered.length - maxShown} more candidates)`);
		}
		throw new SessionQueryError(
			"AMBIGUOUS_SESSION_ID",
			`Ambiguous session ID prefix "${q}" matches ${ordered.length} sessions:\n${lines.join("\n")}`,
			{
				exitCode: 1,
				details: {
					query: q,
					candidates: ordered.map((s) => ({
						harness: s.harness,
						id: s.id,
						paseo_id: s.paseoId || null,
						kind: s.kind,
						cwd: s.cwd || null,
						project: s.project || null,
					})),
				},
			},
		);
	}

	return { session: matches[0], errors: loaded.errors };
}

function getToolNameForEvent(ev: SessionEvent): string | null {
	if (ev.type === "tool_call") return ev.name || "?";
	if (ev.type === "command" || ev.type === "command_failure") return "CommandExecution";
	if (ev.type === "file_change") return "FileChange";
	if (ev.type === "mcp_call" || ev.type === "mcp_failure") return `mcp:${ev.server}.${ev.tool}`;
	if (ev.type === "extension") return ev.extKind || "Extension";
	return null;
}

function getEventUserText(
	ev: UserEvent,
	harness: HarnessName,
	{ raw = false }: { raw?: boolean } = {},
): string {
	const src =
		ev.rawContent !== undefined && ev.rawContent !== null ? ev.rawContent : ev.body || "";
	if (raw) {
		return String(src);
	}
	return cleanDisplayText(src, {
		stripTimestamp: harness === "cursor",
		extractCursorQuery: harness === "cursor",
	});
}

function formatLineSpan(lineStart: number | null | undefined, lineEnd: number | null | undefined): string {
	if (lineStart === null || lineStart === undefined) {
		return "";
	}
	return lineStart === lineEnd ? ` [L${lineStart}]` : ` [L${lineStart}-L${lineEnd}]`;
}

function isPreambleEvent(ev: SessionEvent): boolean {
	return (
		ev.type === "system" ||
		ev.type === "skill_invoked" ||
		ev.type === "skill_attached" ||
		ev.type === "segment_boundary"
	);
}

/**
 * Group normalized session events into 1-based turns, tagging each event clone with
 * `turn` and (for tool_call events) `toolCallIndex` within its source JSONL line.
 */
function groupEventsIntoTurns(session: SessionRecord): SessionTurn[] {
	const rawEvents = Array.isArray(session.events) ? session.events : [];
	const toolIdxByLine = new Map<string, number>();
	const annotated: SessionEvent[] = rawEvents.map((ev) => {
		const copy: SessionEvent = { ...ev };
		if (copy.type === "tool_call" && typeof copy.line === "number") {
			const key = `${copy.source || ""}:${copy.line}`;
			const idx = toolIdxByLine.get(key) ?? 0;
			copy.toolCallIndex = idx;
			toolIdxByLine.set(key, idx + 1);
		}
		return copy;
	});

	const turns: SessionTurn[] = [];
	let current: SessionEvent[] | null = null;
	let preamble: SessionEvent[] = [];

	const finalizeTurn = (turnEvents: SessionEvent[]): void => {
		const index = turns.length + 1;
		let timestamp: Date | null = null;
		let speaker = "System";
		let userText = "";
		let agentText = "";
		let lineStart: number | null = null;
		let lineEnd: number | null = null;
		let failures = 0;
		let interrupts = 0;
		const tools: Record<string, number> = {};
		let toolCalls = 0;

		for (const ev of turnEvents) {
			ev.turn = index;
			if (typeof ev.line === "number") {
				if (lineStart === null || ev.line < lineStart) lineStart = ev.line;
				if (lineEnd === null || ev.line > lineEnd) lineEnd = ev.line;
			}
			if (!timestamp && ev.timestamp) {
				timestamp = ev.timestamp;
			}
			if (ev.type === "user") {
				if (ev.timestamp) {
					timestamp = ev.timestamp;
				}
				speaker = ev.speaker || "User";
				const cleaned = getEventUserText(ev, session.harness);
				if (!userText) {
					userText = cleaned;
				}
			} else if (ev.type === "system" && !userText) {
				const cleaned = cleanDisplayText(ev.text || "");
				if (cleaned) {
					userText = cleaned;
				}
			} else if (ev.type === "agent") {
				const txt = String(ev.text ?? "").trim();
				if (txt) {
					agentText = txt;
				}
			} else if (ev.type === "interrupt") {
				interrupts += 1;
			} else if (
				ev.type === "failure" ||
				ev.type === "command_failure" ||
				ev.type === "mcp_failure"
			) {
				failures += 1;
			}

			const tname = getToolNameForEvent(ev);
			if (tname) {
				tools[tname] = (tools[tname] ?? 0) + 1;
				toolCalls += 1;
			}
		}

		turns.push({
			index,
			timestamp,
			speaker,
			userText,
			agentText,
			lineStart,
			lineEnd,
			toolCalls,
			tools,
			failures,
			interrupts,
			events: turnEvents,
		});
	};

	for (const ev of annotated) {
		if (ev.type === "user") {
			if (current) {
				finalizeTurn(current);
			}
			current = [...preamble, ev];
			preamble = [];
		} else if (current) {
			current.push(ev);
		} else if (isPreambleEvent(ev)) {
			preamble.push(ev);
		} else {
			current = [...preamble, ev];
			preamble = [];
		}
	}

	if (current) {
		finalizeTurn(current);
	} else if (preamble.length > 0) {
		finalizeTurn(preamble);
	}

	return turns;
}

function sortedToolStats(toolCounts: Record<string, number> | null | undefined): {
	stats: Record<string, number>;
	entries: [string, number][];
	total: number;
} {
	const entries = Object.entries(toolCounts ?? {}).sort((a, b) => {
		if (b[1] !== a[1]) return b[1] - a[1];
		return a[0].localeCompare(b[0]);
	});
	const obj: Record<string, number> = {};
	let total = 0;
	for (const [k, v] of entries) {
		obj[k] = v;
		total += v;
	}
	return { stats: obj, entries, total };
}

function serializeShowSessionMeta(s: SessionRecord, turnsTotal: number) {
	return {
		harness: s.harness,
		id: s.id,
		paseo_id: s.paseoId || null,
		kind: s.kind,
		parent: s.parent || null,
		cwd: s.cwd || null,
		project: s.project || null,
		start: s.first ? s.first.toISOString() : null,
		end: s.last ? s.last.toISOString() : null,
		user_messages: s.userMessages ?? 0,
		turns_total: turnsTotal,
		failures: s.failures ?? 0,
		interrupts: s.interrupts ?? 0,
		skills: [...(s.skills ?? [])].sort(),
		forked_from: s.forkedFrom || null,
		forked_ordinal: s.forkedOrdinal ?? null,
		sources_count: Array.isArray(s.sources) ? s.sources.length : 1,
		has_truncated_fields: Boolean(s.hasTruncatedFields),
	};
}

function formatShowTurnLine(turn: SessionTurn): string {
	const timePart = turn.timestamp ? ` ${formatShortTime(turn.timestamp)}` : "";
	const linePart = formatLineSpan(turn.lineStart, turn.lineEnd);
	const userPreview = clip(collapseWs(turn.userText || "(empty)"), 180);
	const parts = [`#${turn.index}${timePart}${linePart} ${turn.speaker}: ${userPreview}`];

	if (turn.toolCalls > 0 || turn.failures > 0 || turn.interrupts > 0) {
		const { entries } = sortedToolStats(turn.tools);
		const toolStr = entries
			.slice(0, 6)
			.map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
			.join(", ");
		const extraTools = entries.length > 6 ? `, +${entries.length - 6} more` : "";
		const meta: string[] = [];
		if (toolStr) meta.push(`tools(${turn.toolCalls}): ${toolStr}${extraTools}`);
		if (turn.failures > 0) meta.push(`fail=${turn.failures}`);
		if (turn.interrupts > 0) meta.push(`int=${turn.interrupts}`);
		parts.push(`  ${meta.join(" | ")}`);
	}

	if (turn.agentText) {
		const agentPreview = clip(collapseWs(turn.agentText), 180);
		parts.push(`  -> ${agentPreview}`);
	}

	return parts.join("\n");
}

function extractSingleSessionId(
	opts: Record<string, string | boolean | null>,
	positionals: string[],
	commandName: string,
): string {
	const flagId = String(opts["--id"] ?? "").trim();
	if (positionals.length > 1) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Unexpected positional arguments for ${commandName}: ${positionals.slice(1).join(" ")}`,
			{ exitCode: 2 },
		);
	}
	const posId = positionals[0] ? String(positionals[0]).trim() : "";
	if (flagId && posId && flagId !== posId) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			"Conflicting session IDs provided via positional argument and --id.",
			{ exitCode: 2 },
		);
	}
	const id = posId || flagId;
	if (!id) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Missing session ID for ${commandName}. Usage: session-query ${commandName} <id>`,
			{ exitCode: 2 },
		);
	}
	return id;
}

export async function handleShow(
	argv: string[],
	{ paths, stdout, stderr }: CommandContext,
): Promise<number> {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--id": "",
			"--harness": "all",
			"--format": "text",
			"--max-bytes": String(DEFAULT_MAX_BYTES),
			help: false,
		},
		booleans: [],
		values: ["--id", "--harness", "--format", "--max-bytes"],
	});

	if (opts.help) {
		stdout.write(SHOW_USAGE);
		return 0;
	}

	const queryId = extractSingleSessionId(opts, positionals, "show");
	const harnesses = parseHarnesses(opts["--harness"]);
	const format = parseOutputFormat(opts["--format"]);
	const maxBytes = parsePositiveInt("--max-bytes", opts["--max-bytes"]);

	const { session, errors } = resolveSessionById(queryId, { paths, harnesses, stderr });
	const turns = groupEventsIntoTurns(session);
	const { stats: toolStats, entries: toolEntries, total: totalToolCalls } = sortedToolStats(
		session.toolCounts,
	);

	if (format === "json") {
		const sessionMeta = serializeShowSessionMeta(session, turns.length);
		const serializedTurns = turns.map((t) => ({
			turn: t.index,
			timestamp: t.timestamp ? t.timestamp.toISOString() : null,
			speaker: t.speaker,
			line_start: t.lineStart,
			line_end: t.lineEnd,
			user: clip(collapseWs(t.userText || ""), 240),
			agent: clip(collapseWs(t.agentText || ""), 240),
			tool_calls: t.toolCalls,
			tools: sortedToolStats(t.tools).stats,
			failures: t.failures,
			interrupts: t.interrupts,
		}));
		const payload: Record<string, unknown> = {
			session: sessionMeta,
			tool_stats: toolStats,
			total_tool_calls: totalToolCalls,
			total_turns: turns.length,
			shown: serializedTurns.length,
			truncated: false,
			errors,
			turns: serializedTurns,
		};

		// Progressive envelope fallbacks preserve essential session identity metadata
		// when session + tool_stats exceed maxBytes instead of dropping all metadata.
		const fallbackPayloads: Record<string, unknown>[] = [];
		if (toolEntries.length > 12) {
			const topStats = Object.fromEntries(toolEntries.slice(0, 12));
			fallbackPayloads.push({
				...payload,
				tool_stats: topStats,
				tool_stats_omitted: toolEntries.length - 12,
				truncated: true,
			});
		}
		if (toolEntries.length > 0) {
			fallbackPayloads.push({
				...payload,
				tool_stats: {},
				tool_stats_omitted: toolEntries.length,
				truncated: true,
			});
		}
		const compactSession = {
			harness: sessionMeta.harness,
			id: sessionMeta.id,
			paseo_id: sessionMeta.paseo_id,
			kind: sessionMeta.kind,
			cwd: sessionMeta.cwd,
			project: sessionMeta.project,
			start: sessionMeta.start,
			end: sessionMeta.end,
			turns_total: sessionMeta.turns_total,
		};
		fallbackPayloads.push({
			session: compactSession,
			tool_stats: {},
			...(toolEntries.length > 0 ? { tool_stats_omitted: toolEntries.length } : {}),
			total_tool_calls: totalToolCalls,
			total_turns: turns.length,
			truncated: true,
			errors: [],
		});
		fallbackPayloads.push({
			session: {
				harness: sessionMeta.harness,
				id: sessionMeta.id,
				paseo_id: sessionMeta.paseo_id,
				kind: sessionMeta.kind,
			},
			total_turns: turns.length,
			truncated: true,
		});

		const { text } = formatJsonWithinBudget(payload, "turns", maxBytes, {
			items: serializedTurns,
			fallbackPayloads,
		});
		stdout.write(text);
	} else {
		const headerLines: string[] = [];
		const idLine = [`[${session.harness}]`, session.id];
		if (session.paseoId) idLine.push(`paseo=${session.paseoId}`);
		idLine.push(`kind=${session.kind}`);
		if (session.parent) idLine.push(`parent=${session.parent}`);
		headerLines.push(idLine.join(" | "));

		const metaParts = [
			`time=${formatDateTime(session.first)}..${formatDateTime(session.last)}`,
			`cwd=${session.cwd || session.project || "-"}`,
			`turns=${turns.length}`,
			`msgs=${session.userMessages ?? 0}`,
			`fail=${session.failures ?? 0}`,
			`int=${session.interrupts ?? 0}`,
		];
		if (session.forkedFrom) {
			const ord =
				session.forkedOrdinal !== null && session.forkedOrdinal !== undefined
					? `@${session.forkedOrdinal}`
					: "";
			metaParts.push(`forked_from=${session.forkedFrom}${ord}`);
		}
		headerLines.push(metaParts.join(" | "));

		const skills = [...(session.skills ?? [])].sort();
		if (skills.length > 0) {
			headerLines.push(`skills: ${skills.join(", ")}`);
		}

		if (toolEntries.length > 0) {
			const renderedTools = toolEntries
				.slice(0, 12)
				.map(([name, count]) => `${name}=${count}`)
				.join(", ");
			const moreTools = toolEntries.length > 12 ? `, +${toolEntries.length - 12} more` : "";
			headerLines.push(`tools (${totalToolCalls}): ${renderedTools}${moreTools}`);
		} else {
			headerLines.push("tools: none");
		}
		headerLines.push("---");

		const turnLines = turns.map(formatShowTurnLine);
		const { text } = formatTextWithinBudget(
			headerLines,
			turnLines,
			maxBytes,
			({ omitted }) => {
				if (omitted <= 0) return "";
				const nextTurn = Math.max(1, turns.length - omitted + 1);
				return `... (+${omitted} more turns omitted; continue with: session-query turns ${session.id} --range ${nextTurn}:${turns.length})`;
			},
		);
		stdout.write(text);
	}

	return errors.length > 0 ? 1 : 0;
}

/**
 * Targeted streaming line-index reader for Antigravity transcript_full.jsonl.
 * Reads only the requested 1-based line numbers and stops immediately past maxLine.
 */
function readFullTranscriptLines(
	fullPath: string | undefined,
	lineSet: Set<number>,
): { records: Map<number, Record<string, unknown>>; fullUnavailable: boolean } {
	if (!lineSet || lineSet.size === 0) {
		return { records: new Map(), fullUnavailable: false };
	}
	if (!fullPath) {
		return { records: new Map(), fullUnavailable: true };
	}

	let maxLine = 0;
	for (const ln of lineSet) {
		if (ln > maxLine) maxLine = ln;
	}

	let fd: number;
	try {
		const st = fs.statSync(fullPath);
		if (!st.isFile()) {
			return { records: new Map(), fullUnavailable: true };
		}
		fd = fs.openSync(fullPath, "r");
	} catch {
		return { records: new Map(), fullUnavailable: true };
	}

	const records = new Map<number, Record<string, unknown>>();
	const chunkBuf = Buffer.allocUnsafe(65536);
	let currentLine = 1;
	let lineChunks: Buffer[] = [];
	let lineHasData = false;

	const finishLine = (): void => {
		if (lineSet.has(currentLine) && lineHasData) {
			let buf = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks);
			if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
				buf = buf.subarray(0, buf.length - 1);
			}
			const raw = buf.toString("utf8").trim();
			if (raw) {
				try {
					const parsed: unknown = JSON.parse(raw);
					if (isRecord(parsed)) {
						records.set(currentLine, parsed);
					}
				} catch {
					// Invalid JSON on target line counts as unavailable.
				}
			}
		}
		lineChunks = [];
		lineHasData = false;
		currentLine += 1;
	};

	try {
		while (currentLine <= maxLine) {
			const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
			if (bytesRead <= 0) {
				break;
			}
			const slice = chunkBuf.subarray(0, bytesRead);
			let start = 0;
			while (start < bytesRead && currentLine <= maxLine) {
				const nlIdx = slice.indexOf(0x0a, start);
				if (nlIdx === -1) {
					if (lineSet.has(currentLine)) {
						lineChunks.push(Buffer.from(slice.subarray(start, bytesRead)));
						lineHasData = true;
					}
					break;
				}
				if (lineSet.has(currentLine) && nlIdx > start) {
					lineChunks.push(Buffer.from(slice.subarray(start, nlIdx)));
					lineHasData = true;
				}
				finishLine();
				start = nlIdx + 1;
			}
		}
		if (currentLine <= maxLine && lineHasData) {
			finishLine();
		}
	} catch {
		// Read error leaves missing records, marked below.
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore
		}
	}

	let fullUnavailable = false;
	for (const ln of lineSet) {
		if (!records.has(ln)) {
			fullUnavailable = true;
			break;
		}
	}

	return { records, fullUnavailable };
}

function applyFullRecordToEvent(
	ev: SessionEvent,
	fullRec: Record<string, unknown> | undefined,
	paths: SessionPaths,
): SessionEvent {
	if (!fullRec || !isRecord(fullRec)) {
		return { ...ev, hydrated: false, fullUnavailable: true };
	}
	const rtype = String(fullRec.type || "");
	const content = String(fullRec.content ?? "");

	if (ev.type === "user" && rtype === "USER_INPUT") {
		const cleaned = cleanUserText(content);
		return {
			...ev,
			rawContent: content,
			body: cleaned.body,
			historyOmitted: cleaned.historyOmitted,
			btwOmitted: cleaned.btwOmitted,
			omOmitted: cleaned.omOmitted,
			paseoKind: cleaned.paseoKind,
			hydrated: true,
			fullUnavailable: false,
		};
	}
	if (ev.type === "tool_call" && rtype === "PLANNER_RESPONSE") {
		const tcs = Array.isArray(fullRec.tool_calls) ? fullRec.tool_calls : [];
		const idx = typeof ev.toolCallIndex === "number" ? ev.toolCallIndex : 0;
		const tc: unknown = tcs[idx];
		if (isRecord(tc)) {
			const formatted = formatAntigravityToolLine(tc, new Set(), paths);
			return {
				...ev,
				name: formatted.name,
				args: formatted.args,
				summaryLine: formatted.summaryLine,
				hydrated: true,
				fullUnavailable: false,
			};
		}
		return { ...ev, hydrated: false, fullUnavailable: true };
	}
	if ((ev.type === "agent" || ev.type === "interrupt") && rtype === "PLANNER_RESPONSE") {
		return {
			...ev,
			text: content.trim() || ev.text,
			hydrated: true,
			fullUnavailable: false,
		};
	}
	if ((ev.type === "tool_result" || ev.type === "failure") && rtype === "GENERIC") {
		return {
			...ev,
			text: content,
			hydrated: true,
			fullUnavailable: false,
		};
	}
	if ((ev.type === "system" || ev.type === "interrupt") && rtype === "SYSTEM_MESSAGE") {
		return {
			...ev,
			text: content,
			hydrated: true,
			fullUnavailable: false,
		};
	}
	if (content && "text" in ev) {
		return {
			...ev,
			text: content,
			hydrated: true,
			fullUnavailable: false,
		};
	}
	return { ...ev, hydrated: false, fullUnavailable: true };
}

/**
 * Hydrate only the Antigravity events with non-empty truncatedFields from transcript_full.jsonl.
 */
function hydrateAntigravityEvents(
	session: SessionRecord,
	events: SessionEvent[],
	paths: SessionPaths,
): { events: SessionEvent[]; fullUnavailable: boolean } {
	if (session.harness !== "antigravity") {
		return { events, fullUnavailable: false };
	}
	const targetLines = new Set<number>();
	for (const ev of events) {
		if (
			Array.isArray(ev.truncatedFields) &&
			ev.truncatedFields.length > 0 &&
			typeof ev.line === "number"
		) {
			targetLines.add(ev.line);
		}
	}
	if (targetLines.size === 0) {
		return { events, fullUnavailable: false };
	}

	const { records, fullUnavailable: readerUnavailable } = readFullTranscriptLines(
		session.fullPath,
		targetLines,
	);
	let anyUnavailable = readerUnavailable;
	const hydratedEvents = events.map((ev) => {
		if (
			Array.isArray(ev.truncatedFields) &&
			ev.truncatedFields.length > 0 &&
			typeof ev.line === "number"
		) {
			const next = applyFullRecordToEvent(ev, records.get(ev.line), paths);
			if (next.fullUnavailable) {
				anyUnavailable = true;
			}
			return next;
		}
		return ev;
	});

	return { events: hydratedEvents, fullUnavailable: anyUnavailable };
}

function eventRole(ev: SessionEvent): EventRole {
	if (ev.type === "user") return "user";
	if (ev.type === "agent" || ev.type === "interrupt") return "agent";
	if (
		ev.type === "tool_call" ||
		ev.type === "tool_result" ||
		ev.type === "failure" ||
		ev.type === "command" ||
		ev.type === "command_failure" ||
		ev.type === "file_change" ||
		ev.type === "mcp_call" ||
		ev.type === "mcp_failure" ||
		ev.type === "extension" ||
		ev.type === "subagent_started"
	) {
		return "tool";
	}
	return "system";
}

function matchesRoleFilter(role: EventRole, filter: RoleFilter): boolean {
	return filter === "all" || role === filter;
}

function eventSearchableText(ev: SessionEvent, harness: HarnessName): string {
	if (ev.type === "user") {
		return getEventUserText(ev, harness);
	}
	if (
		ev.type === "agent" ||
		ev.type === "interrupt" ||
		ev.type === "tool_result" ||
		ev.type === "failure"
	) {
		return String(ev.text ?? "");
	}
	if (ev.type === "system") {
		return cleanDisplayText(ev.text ?? "");
	}
	if (ev.type === "tool_call") {
		const argsStr = typeof ev.args === "string" ? ev.args : JSON.stringify(ev.args ?? {});
		return `${ev.name || "?"} ${argsStr}`;
	}
	if (ev.type === "command" || ev.type === "command_failure") {
		const cmd = String(ev.command ?? "");
		const out = String(ev.output ?? "");
		return out ? `${cmd}\n${out}` : cmd;
	}
	if (ev.type === "file_change") {
		return `${ev.changeType || "change"} ${ev.path || ""}`.trim();
	}
	if (ev.type === "mcp_call" || ev.type === "mcp_failure") {
		const parts = [`${ev.server || ""}.${ev.tool || ""}`];
		if (ev.error) {
			parts.push(typeof ev.error === "string" ? ev.error : JSON.stringify(ev.error));
		}
		if (ev.result) {
			parts.push(typeof ev.result === "string" ? ev.result : JSON.stringify(ev.result));
		}
		return parts.join(" ");
	}
	if (ev.type === "extension") {
		return `${ev.extKind || ""} ${ev.query || ""}`.trim();
	}
	if (ev.type === "subagent_started") {
		return `subagent ${ev.childId || ev.agentThreadId || ""} ${ev.agentPath || ""}`.trim();
	}
	if (ev.type === "skill_invoked" || ev.type === "skill_attached") {
		return `${ev.name || ""} ${ev.path || ""}`.trim();
	}
	return "";
}

function buildMatcher(
	query: string,
	{ isRegex, caseSensitive }: { isRegex: boolean; caseSensitive: boolean },
): (text: string) => SearchMatch | null {
	if (isRegex) {
		let re: RegExp;
		try {
			re = new RegExp(query, caseSensitive ? "" : "i");
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new SessionQueryError("INVALID_REGEX", `Invalid regular expression "${query}": ${msg}`, {
				exitCode: 2,
			});
		}
		return (text: string): SearchMatch | null => {
			const m = re.exec(text);
			if (!m) return null;
			return { index: m.index, length: m[0].length };
		};
	}

	const needle = caseSensitive ? query : query.toLowerCase();
	return (text: string): SearchMatch | null => {
		const hay = caseSensitive ? text : text.toLowerCase();
		const idx = hay.indexOf(needle);
		if (idx === -1) return null;
		return { index: idx, length: query.length };
	};
}

function extractSnippet(
	text: unknown,
	matchIndex: number,
	matchLength: number,
	maxChars: number,
): string {
	const input = String(text ?? "");
	if (input.length <= maxChars) {
		return collapseWs(input);
	}
	const before = Math.min(80, Math.floor(maxChars * 0.25));
	let start = Math.max(0, matchIndex - before);
	let end = Math.min(input.length, Math.max(start + maxChars, matchIndex + matchLength + 40));
	if (end - start > maxChars) {
		end = start + maxChars;
	}
	if (end - start < maxChars && start > 0) {
		start = Math.max(0, end - maxChars);
	}
	const core = collapseWs(input.slice(start, end));
	const prefix = start > 0 ? "…" : "";
	const suffix = end < input.length ? "…" : "";
	return `${prefix}${core}${suffix}`;
}

function formatSearchHitText(hit: SearchHit): string {
	const roleTag = hit.tool ? `${hit.role}(${hit.tool})` : hit.role;
	const badges: string[] = [];
	if (hit.hydrated) badges.push("[full]");
	if (hit.full_unavailable) badges.push("[full_unavailable]");
	const badgeStr = badges.length > 0 ? ` ${badges.join(" ")}` : "";
	const timeStr = hit.timestamp ? formatDateTime(new Date(hit.timestamp)) : "?";
	const meta = `[${hit.harness}] ${hit.session_id} | turn=${hit.turn ?? "?"} line=${hit.line ?? "?"} | ${roleTag} | ${timeStr}${badgeStr}`;
	return `${meta}\n  ${hit.snippet}`;
}

export async function handleSearch(
	argv: string[],
	{ paths, stdout, stderr }: CommandContext,
): Promise<number> {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--id": "",
			"--regex": false,
			"--case-sensitive": false,
			"--role": "all",
			"--since": "7d",
			"--until": "now",
			"--harness": "all",
			"--cwd": "",
			"--include-background": false,
			"--limit": "50",
			"--format": "text",
			"--max-bytes": String(DEFAULT_MAX_BYTES),
			help: false,
		},
		booleans: ["--regex", "--case-sensitive", "--include-background"],
		values: [
			"--id",
			"--role",
			"--since",
			"--until",
			"--harness",
			"--cwd",
			"--limit",
			"--format",
			"--max-bytes",
		],
	});

	if (opts.help) {
		stdout.write(SEARCH_USAGE);
		return 0;
	}

	if (positionals.length === 0 || !String(positionals[0]).length) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			"Missing search query. Usage: session-query search <query> [options]",
			{ exitCode: 2 },
		);
	}
	if (positionals.length > 1) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Unexpected positional argument(s) for search: ${positionals.slice(1).join(" ")}`,
			{ exitCode: 2 },
		);
	}

	const query = String(positionals[0]);
	const isRegex = Boolean(opts["--regex"]);
	const caseSensitive = Boolean(opts["--case-sensitive"]);
	const roleRaw = String(opts["--role"] ?? "all").toLowerCase();
	if (!isRoleFilter(roleRaw)) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Invalid --role "${String(opts["--role"])}". Expected one of: ${VALID_ROLES.join(", ")}`,
			{ exitCode: 2 },
		);
	}
	const roleFilter: RoleFilter = roleRaw;

	const format = parseOutputFormat(opts["--format"]);
	const harnesses = parseHarnesses(opts["--harness"]);
	const limit = parsePositiveInt("--limit", opts["--limit"]);
	const maxBytes = parsePositiveInt("--max-bytes", opts["--max-bytes"]);
	const cwdFilter = String(opts["--cwd"] ?? "");
	const includeBackground = Boolean(opts["--include-background"]);
	const targetId = String(opts["--id"] ?? "").trim();

	const matcher = buildMatcher(query, { isRegex, caseSensitive });
	const snippetBudget = Math.min(500, Math.max(80, Math.floor(maxBytes / 2)));

	let sessions: SessionRecord[] = [];
	let errors: HarnessError[] = [];
	let windowMeta: { since: Date; until: Date } | null = null;

	if (targetId) {
		const resolved = resolveSessionById(targetId, { paths, harnesses, stderr });
		sessions = [resolved.session];
		errors = resolved.errors;
	} else {
		const now = new Date();
		const since = parseTime(opts["--since"], now);
		const until = parseTime(opts["--until"], now);
		windowMeta = { since, until };
		const loaded = loadAllHarnesses({
			paths,
			harnesses,
			since,
			until,
			includeBackground,
		});
		errors = loaded.errors;
		writeHarnessErrors(stderr, errors);
		sessions = filterAndSortSessions(loaded.sessions, { cwdFilter });
	}

	const hits: SearchHit[] = [];
	let anyCandidateHydrationUnavailable = false;

	const makeHit = (
		session: SessionRecord,
		turnTimestamp: Date | null | undefined,
		ev: SessionEvent,
		text: string,
		match: SearchMatch,
	): SearchHit => {
		const ts = ev.timestamp ?? turnTimestamp ?? session.first ?? null;
		return {
			harness: session.harness,
			session_id: session.id,
			paseo_id: session.paseoId || null,
			timestamp: ts ? ts.toISOString() : null,
			turn: ev.turn ?? null,
			line: ev.line ?? null,
			role: eventRole(ev),
			event_type: ev.type,
			tool: getToolNameForEvent(ev),
			snippet: extractSnippet(text, match.index, match.length, snippetBudget),
			hydrated: Boolean(ev.hydrated),
			full_unavailable: Boolean(ev.fullUnavailable),
		};
	};

	for (const session of sessions) {
		const turns = groupEventsIntoTurns(session);
		const turnTimestampByIndex = new Map<number, Date | null>(
			turns.map((t) => [t.index, t.timestamp]),
		);
		const roleEvents: SessionEvent[] = [];
		for (const turn of turns) {
			for (const ev of turn.events) {
				if (matchesRoleFilter(eventRole(ev), roleFilter)) {
					roleEvents.push(ev);
				}
			}
		}

		if (targetId) {
			// Single-session search: hydrate truncated lines of this targeted session so needles
			// inside the clipped middle of transcript_full.jsonl are also searchable.
			const hydrated = hydrateAntigravityEvents(session, roleEvents, paths);
			if (hydrated.fullUnavailable) {
				anyCandidateHydrationUnavailable = true;
			}
			for (const ev of hydrated.events) {
				const text = eventSearchableText(ev, session.harness);
				if (!text) continue;
				const match = matcher(text);
				if (!match) continue;
				const turnTs = typeof ev.turn === "number" ? turnTimestampByIndex.get(ev.turn) : null;
				hits.push(makeHit(session, turnTs, ev, text, match));
			}
		} else {
			// Cross-session search: scan compact events first and hydrate ONLY matched truncated records.
			const pending: Array<{ ev: SessionEvent; text: string; match: SearchMatch }> = [];
			for (const ev of roleEvents) {
				const text = eventSearchableText(ev, session.harness);
				if (!text) continue;
				const match = matcher(text);
				if (!match) continue;
				pending.push({ ev, text, match });
			}
			if (pending.length === 0) {
				continue;
			}
			const hydrated = hydrateAntigravityEvents(
				session,
				pending.map((p) => p.ev),
				paths,
			);
			for (let i = 0; i < pending.length; i += 1) {
				const ev = hydrated.events[i];
				const text = ev.hydrated ? eventSearchableText(ev, session.harness) : pending[i].text;
				const match = ev.hydrated ? (matcher(text) ?? { index: 0, length: 0 }) : pending[i].match;
				const turnTs = typeof ev.turn === "number" ? turnTimestampByIndex.get(ev.turn) : null;
				hits.push(makeHit(session, turnTs, ev, text, match));
			}
		}
	}

	const matched = hits.length;
	const limited = hits.slice(0, limit);
	const limitOmitted = matched - limited.length;

	// Report full_unavailable: true only when a returned match actually lacked
	// transcript_full.jsonl, or when single-session search returned zero hits while
	// truncated candidates could not be hydrated.
	const fullUnavailable =
		limited.some((h) => h.full_unavailable) || (matched === 0 && anyCandidateHydrationUnavailable);

	if (format === "json") {
		const payload: Record<string, unknown> = {
			query,
			regex: isRegex,
			role: roleFilter,
			scope: targetId ? "session" : "window",
			...(targetId ? { session_id: sessions[0].id } : {}),
			...(windowMeta
				? {
						window: {
							since: windowMeta.since.toISOString(),
							until: windowMeta.until.toISOString(),
						},
					}
				: {}),
			matched,
			shown: limited.length,
			truncated: limitOmitted > 0,
			full_unavailable: fullUnavailable,
			errors,
			hits: limited,
		};
		const { text } = formatJsonWithinBudget(payload, "hits", maxBytes);
		stdout.write(text);
	} else {
		const scopeLabel = targetId
			? `session=${sessions[0].id}`
			: `${formatDateTime(windowMeta?.since)} – ${formatDateTime(windowMeta?.until)}`;
		const headerParts = [
			`Search "${query}"`,
			scopeLabel,
			`role=${roleFilter}`,
			`matched: ${matched}`,
		];
		if (fullUnavailable) {
			headerParts.push("full_unavailable: true");
		}
		const itemLines = limited.map(formatSearchHitText);
		const { text } = formatTextWithinBudget(
			[headerParts.join(" | ")],
			itemLines,
			maxBytes,
			({ omitted }) =>
				omitted > 0 ? `... (+${omitted} more hits omitted; use --limit or --max-bytes)` : "",
			{ extraOmitted: limitOmitted },
		);
		stdout.write(text);
	}

	return errors.length > 0 ? 1 : 0;
}

function parseRangeSpec(
	flag: string,
	raw: unknown,
	defaultEnd: number,
): { start: number; end: number; explicitEnd: boolean } {
	const value = String(raw ?? "").trim();
	if (!value) {
		throw new SessionQueryError("INVALID_ARGUMENT", `${flag} expects <start:end> or <n>.`, {
			exitCode: 2,
		});
	}
	if (/^\d+$/.test(value)) {
		const n = Number.parseInt(value, 10);
		if (n <= 0) {
			throw new SessionQueryError(
				"INVALID_ARGUMENT",
				`${flag} values must be >= 1, got: ${String(raw)}`,
				{ exitCode: 2 },
			);
		}
		return { start: n, end: n, explicitEnd: true };
	}
	const m = /^(\d*):(\d*)$/.exec(value);
	if (!m || (!m[1] && !m[2])) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`${flag} expects <start:end>, <start:>, <:end>, or <n>, got: ${String(raw)}`,
			{ exitCode: 2 },
		);
	}
	const start = m[1] ? Number.parseInt(m[1], 10) : 1;
	const explicitEnd = Boolean(m[2]);
	const end = explicitEnd ? Number.parseInt(m[2], 10) : defaultEnd;
	if (start <= 0 || (explicitEnd && end <= 0) || (explicitEnd && start > end)) {
		throw new SessionQueryError("INVALID_ARGUMENT", `Invalid ${flag} range: ${String(raw)}`, {
			exitCode: 2,
		});
	}
	return { start, end, explicitEnd };
}

function resolveBoundedRange(flag: string, rawSpec: string, total: number): BoundedRange {
	if (!rawSpec) {
		if (total === 0) {
			return { start: 1, end: 0, effectiveEnd: 0, outOfBounds: true, requested: "0:0" };
		}
		return { start: 1, end: total, effectiveEnd: total, outOfBounds: false, requested: `1:${total}` };
	}
	const { start, end, explicitEnd } = parseRangeSpec(flag, rawSpec, total);
	if (total === 0 || start > total) {
		const requested = explicitEnd ? `${start}:${end}` : `${start}:`;
		return { start, end, effectiveEnd: 0, outOfBounds: true, requested };
	}
	const effectiveEnd = Math.min(end, total);
	return { start, end, effectiveEnd, outOfBounds: false, requested: `${start}:${effectiveEnd}` };
}

function serializeTurnEvent(
	ev: SessionEvent,
	{ harness, raw }: { harness: HarnessName; raw: boolean },
): SerializedTurnEvent {
	const out: SerializedTurnEvent = {
		type: ev.type,
		role: eventRole(ev),
		line: ev.line ?? null,
		timestamp: ev.timestamp ? ev.timestamp.toISOString() : null,
	};
	if (typeof ev.sourceLine === "number" && ev.sourceLine !== ev.line) {
		out.source_line = ev.sourceLine;
	}
	if (ev.hydrated) out.hydrated = true;
	if (ev.fullUnavailable) out.full_unavailable = true;

	if (ev.type === "user") {
		out.speaker = ev.speaker || "User";
		out.text = getEventUserText(ev, harness, { raw });
	} else if (ev.type === "agent" || ev.type === "interrupt") {
		out.text = String(ev.text ?? "");
	} else if (ev.type === "tool_result") {
		out.text = String(ev.text ?? "");
		if (ev.status) out.status = ev.status;
	} else if (ev.type === "failure") {
		out.text = String(ev.text ?? "");
		if (ev.failureKind) out.failure_kind = ev.failureKind;
		if (ev.exitCode !== undefined) out.exit_code = ev.exitCode;
	} else if (ev.type === "system") {
		out.text = raw ? String(ev.text ?? "") : cleanDisplayText(ev.text ?? "");
	} else if (ev.type === "tool_call") {
		out.name = ev.name || "?";
		out.args = ev.args ?? {};
	} else if (ev.type === "command" || ev.type === "command_failure") {
		out.command = String(ev.command ?? "");
		out.exit_code = ev.exitCode ?? 0;
		out.output = String(ev.output ?? "");
	} else if (ev.type === "file_change") {
		out.change_type = ev.changeType || "change";
		out.path = ev.path || "";
	} else if (ev.type === "mcp_call" || ev.type === "mcp_failure") {
		out.server = ev.server || "";
		out.tool = ev.tool || "";
		out.failed = Boolean(ev.failed);
		if (ev.error !== undefined && ev.error !== null) out.error = ev.error;
		if (ev.result !== undefined && ev.result !== null) out.result = ev.result;
	} else if (ev.type === "extension") {
		out.ext_kind = ev.extKind || "";
		out.query = ev.query || "";
	} else if (ev.type === "subagent_started") {
		out.child_id = ev.childId || ev.agentThreadId || null;
		if (ev.agentPath) out.agent_path = ev.agentPath;
	} else if (ev.type === "skill_invoked" || ev.type === "skill_attached") {
		out.name = ev.name || "";
		out.path = ev.path || "";
	} else if (ev.type === "segment_boundary") {
		out.filename = ev.filename || "";
	}
	return out;
}

function formatTurnEventText(evObj: SerializedTurnEvent): string {
	const badges: string[] = [];
	if (evObj.line !== null && evObj.line !== undefined) badges.push(`L${evObj.line}`);
	if (evObj.hydrated) badges.push("full");
	if (evObj.full_unavailable) badges.push("full_unavailable");
	const prefix = badges.length > 0 ? `[${badges.join(" ")}] ` : "";

	if (evObj.type === "user") {
		return `${prefix}${evObj.speaker || "User"}:\n${evObj.text || "(empty)"}`;
	}
	if (evObj.type === "agent") {
		return `${prefix}Agent:\n${evObj.text ?? ""}`;
	}
	if (evObj.type === "tool_call") {
		return `${prefix}Tool ${evObj.name ?? "?"}: ${JSON.stringify(evObj.args ?? {})}`;
	}
	if (evObj.type === "tool_result") {
		return `${prefix}Tool result:\n${evObj.text ?? ""}`;
	}
	if (evObj.type === "failure") {
		const exitPart = evObj.exit_code !== undefined ? ` (exit ${evObj.exit_code})` : "";
		return `${prefix}Failure${exitPart}:\n${evObj.text ?? ""}`;
	}
	if (evObj.type === "command" || evObj.type === "command_failure") {
		const outPart = evObj.output ? `\n${evObj.output}` : "";
		return `${prefix}Command (exit ${evObj.exit_code ?? 0}): ${evObj.command ?? ""}${outPart}`;
	}
	if (evObj.type === "file_change") {
		return `${prefix}File ${evObj.change_type ?? "change"}: ${evObj.path ?? ""}`;
	}
	if (evObj.type === "mcp_call" || evObj.type === "mcp_failure") {
		const errPart = evObj.error !== undefined ? ` error=${JSON.stringify(evObj.error)}` : "";
		const resPart = evObj.result !== undefined ? `\n${JSON.stringify(evObj.result)}` : "";
		return `${prefix}MCP ${evObj.server ?? ""}.${evObj.tool ?? ""}${evObj.failed ? " [ERROR]" : ""}${errPart}${resPart}`;
	}
	if (evObj.type === "interrupt") {
		return `${prefix}Interrupt: ${evObj.text ?? ""}`;
	}
	if (evObj.type === "system") {
		return `${prefix}System:\n${evObj.text ?? ""}`;
	}
	if (evObj.type === "subagent_started") {
		return `${prefix}Subagent started: ${evObj.child_id || ""}`;
	}
	if (evObj.type === "extension") {
		return `${prefix}Extension ${evObj.ext_kind ?? ""}: ${evObj.query ?? ""}`;
	}
	if (evObj.type === "skill_invoked" || evObj.type === "skill_attached") {
		return `${prefix}Skill ${evObj.name ?? ""}: ${evObj.path ?? ""}`;
	}
	if (evObj.type === "segment_boundary") {
		return `--- [segment: ${evObj.filename ?? ""}] ---`;
	}
	if (evObj.type === "context_compaction") {
		return `${prefix}[context compaction]`;
	}
	return `${prefix}${evObj.type}`;
}

function shrinkSerializedEventStrings(
	evObj: SerializedTurnEvent,
	maxFieldBytes: number,
): SerializedTurnEvent {
	const copy: SerializedTurnEvent = { ...evObj };
	const trimStr = (val: string): string => {
		if (byteLength(val) <= maxFieldBytes) {
			return val;
		}
		return `${truncateUtf8(val, maxFieldBytes)} …[truncated]`;
	};
	if (typeof copy.text === "string") copy.text = trimStr(copy.text);
	if (typeof copy.output === "string") copy.output = trimStr(copy.output);
	if (typeof copy.command === "string") copy.command = trimStr(copy.command);
	if (copy.args !== undefined && byteLength(JSON.stringify(copy.args)) > maxFieldBytes) {
		copy.args = { _truncated: trimStr(JSON.stringify(copy.args)) };
	}
	if (copy.result !== undefined && byteLength(JSON.stringify(copy.result)) > maxFieldBytes) {
		copy.result = trimStr(JSON.stringify(copy.result));
	}
	if (copy.error !== undefined && byteLength(JSON.stringify(copy.error)) > maxFieldBytes) {
		copy.error = trimStr(JSON.stringify(copy.error));
	}
	return copy;
}

function shrinkOversizedItem<TItem extends PagedItem>(item: TItem, maxFieldBytes: number): TItem {
	return {
		...item,
		events: Array.isArray(item.events)
			? item.events.map((ev) => shrinkSerializedEventStrings(ev, maxFieldBytes))
			: [],
	};
}

/**
 * Fit an oversized first turn/line item within maxBytes so JSON pagination makes forward
 * progress (`shown: 1`) instead of falling back to `shown: 0` with a looping cursor.
 */
function fitOversizedTurnOrLine<TItem extends PagedItem>(
	item: TItem,
	maxBytes: number,
	tryFit: (candidateItem: TItem) => BudgetPackResult | null,
): BudgetPackResult | null {
	const events = Array.isArray(item.events) ? item.events : [];

	// 1. Keep all events while binary-searching the string cap.
	let capLo = 0;
	let capHi = maxBytes;
	let bestAll: BudgetPackResult | null = null;
	while (capLo <= capHi) {
		const capMid = Math.floor((capLo + capHi) / 2);
		const fitted = tryFit(shrinkOversizedItem(item, capMid));
		if (fitted) {
			bestAll = fitted;
			capLo = capMid + 1;
		} else {
			capHi = capMid - 1;
		}
	}
	if (bestAll) {
		return bestAll;
	}

	if (events.length === 0) {
		return null;
	}

	// 2. Too many events to fit even with clipped strings: keep the largest leading prefix
	//    of full events and record events_omitted.
	let evLo = 1;
	let evHi = events.length - 1;
	let bestPrefix: BudgetPackResult | null = null;
	while (evLo <= evHi) {
		const evMid = Math.floor((evLo + evHi) / 2);
		const fitted = tryFit({
			...item,
			events: events.slice(0, evMid),
			events_omitted: events.length - evMid,
		});
		if (fitted) {
			bestPrefix = fitted;
			evLo = evMid + 1;
		} else {
			evHi = evMid - 1;
		}
	}
	if (bestPrefix) {
		return bestPrefix;
	}

	// 3. Even 1 unclipped event overflows: keep event[0] with binary-searched string cap.
	capLo = 0;
	capHi = maxBytes;
	let bestSingle: BudgetPackResult | null = null;
	while (capLo <= capHi) {
		const capMid = Math.floor((capLo + capHi) / 2);
		const fitted = tryFit({
			...item,
			events: [shrinkSerializedEventStrings(events[0], capMid)],
			events_omitted: events.length - 1,
		});
		if (fitted) {
			bestSingle = fitted;
			capLo = capMid + 1;
		} else {
			capHi = capMid - 1;
		}
	}
	if (bestSingle) {
		return bestSingle;
	}

	// 4. Keep the turn/line header with 0 events so shown=1 and pagination still advances.
	return tryFit({
		...item,
		events: [],
		events_omitted: events.length,
	});
}

function createRangeCursor<TItem>({
	flagName,
	nextKey,
	items,
	getItemNumber,
	total,
	effectiveEnd,
	outOfBounds,
}: {
	flagName: string;
	nextKey: string;
	items: readonly TItem[];
	getItemNumber: (item: TItem) => number;
	total: number;
	effectiveEnd: number;
	outOfBounds: boolean;
}): (shownCount: number, truncated: boolean) => { [key: string]: number | string | null; next_cursor: string | null } {
	return (shownCount, truncated) => {
		if (outOfBounds || (truncated && shownCount === 0)) {
			return { [nextKey]: null, next_cursor: null };
		}
		if (truncated && shownCount < items.length) {
			const nextNum = getItemNumber(items[shownCount]);
			return {
				[nextKey]: nextNum,
				next_cursor: `${flagName} ${nextNum}:${effectiveEnd}`,
			};
		}
		if (truncated && shownCount > 0) {
			const lastNum = getItemNumber(items[shownCount - 1]);
			if (lastNum < total) {
				return {
					[nextKey]: lastNum + 1,
					next_cursor: `${flagName} ${lastNum + 1}:${total}`,
				};
			}
			return { [nextKey]: null, next_cursor: null };
		}
		if (effectiveEnd < total) {
			const nextNum = effectiveEnd + 1;
			return {
				[nextKey]: nextNum,
				next_cursor: `${flagName} ${nextNum}:${total}`,
			};
		}
		return { [nextKey]: null, next_cursor: null };
	};
}

function renderPagedTurnsOutput<TItem extends PagedItem>({
	mode,
	itemsKey,
	totalKey,
	unitSingular,
	unitPlural,
	flagName,
	nextKey,
	session,
	range,
	total,
	items,
	getItemNumber,
	formatBlock,
	fullUnavailable,
	errors,
	format,
	maxBytes,
	stdout,
}: {
	mode: "turns" | "lines";
	itemsKey: string;
	totalKey: string;
	unitSingular: string;
	unitPlural: string;
	flagName: string;
	nextKey: string;
	session: SessionRecord;
	range: BoundedRange;
	total: number;
	items: TItem[];
	getItemNumber: (item: TItem) => number;
	formatBlock: (item: TItem) => string;
	fullUnavailable: boolean;
	errors: HarnessError[];
	format: OutputFormat;
	maxBytes: number;
	stdout: WritableOutput;
}): void {
	const computeCursor = createRangeCursor({
		flagName,
		nextKey,
		items,
		getItemNumber,
		total,
		effectiveEnd: range.effectiveEnd,
		outOfBounds: range.outOfBounds,
	});

	if (format === "json") {
		const basePayload: Record<string, unknown> = {
			mode,
			session_id: session.id,
			harness: session.harness,
			paseo_id: session.paseoId || null,
			requested: range.requested,
			[totalKey]: total,
			full_unavailable: fullUnavailable,
			errors,
		};
		const { text } = formatJsonWithinBudget(basePayload, itemsKey, maxBytes, {
			items,
			buildPayload: (base, slice, truncated) => ({
				...base,
				shown: slice.length,
				truncated,
				...computeCursor(slice.length, truncated),
				[itemsKey]: slice,
			}),
			fitOversizedFirst: (item, tryFit) => fitOversizedTurnOrLine(item, maxBytes, tryFit),
		});
		stdout.write(text);
		return;
	}

	const headerParts = [
		`[${session.harness}] ${session.id}`,
		`${unitPlural} ${range.requested} of ${total}`,
	];
	if (fullUnavailable) {
		headerParts.push("full_unavailable: true");
	}
	const blocks = items.map(formatBlock);
	const { text } = formatTextWithinBudget(
		[headerParts.join(" | "), "---"],
		blocks,
		maxBytes,
		({ shown, truncated }) => {
			const { next_cursor: nextCursor } = computeCursor(shown, truncated);
			if (truncated && nextCursor) {
				return `... (truncated at ${maxBytes} bytes; continue with: session-query turns ${session.id} ${nextCursor})`;
			}
			if (truncated) {
				return `... (truncated at ${maxBytes} bytes; pass a larger --max-bytes to read the full ${unitSingular})`;
			}
			if (nextCursor) {
				return `... (more ${unitPlural} available; continue with: session-query turns ${session.id} ${nextCursor})`;
			}
			return "";
		},
		{
			clipOversizedFirst: true,
			emptyPlaceholder: `(no ${unitPlural} in range)`,
		},
	);
	stdout.write(text);
}

export async function handleTurns(
	argv: string[],
	{ paths, stdout, stderr }: CommandContext,
): Promise<number> {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--id": "",
			"--range": "",
			"--lines": "",
			"--harness": "all",
			"--raw": false,
			"--format": "text",
			"--max-bytes": String(DEFAULT_MAX_BYTES),
			help: false,
		},
		booleans: ["--raw"],
		values: ["--id", "--range", "--lines", "--harness", "--format", "--max-bytes"],
	});

	if (opts.help) {
		stdout.write(TURNS_USAGE);
		return 0;
	}

	const queryId = extractSingleSessionId(opts, positionals, "turns");
	const rangeOpt = String(opts["--range"] ?? "").trim();
	const linesOpt = String(opts["--lines"] ?? "").trim();
	if (rangeOpt && linesOpt) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			"Cannot specify both --range and --lines in the same invocation.",
			{ exitCode: 2 },
		);
	}

	const harnesses = parseHarnesses(opts["--harness"]);
	const format = parseOutputFormat(opts["--format"]);
	const maxBytes = parsePositiveInt("--max-bytes", opts["--max-bytes"]);
	const rawMode = Boolean(opts["--raw"]);

	const { session, errors } = resolveSessionById(queryId, { paths, harnesses, stderr });
	const turns = groupEventsIntoTurns(session);

	if (linesOpt) {
		const allEvents = turns.flatMap((t) => t.events);
		let maxLine = session.lineCount || 0;
		for (const ev of allEvents) {
			if (typeof ev.line === "number" && ev.line > maxLine) {
				maxLine = ev.line;
			}
		}
		const range = resolveBoundedRange("--lines", linesOpt, maxLine);
		const selectedEvents = range.outOfBounds
			? []
			: allEvents.filter(
					(ev) => typeof ev.line === "number" && ev.line >= range.start && ev.line <= range.effectiveEnd,
				);
		const { events: hydratedEvents, fullUnavailable } = hydrateAntigravityEvents(
			session,
			selectedEvents,
			paths,
		);

		const groupedLines: GroupedLineEntry[] = [];
		const byLine = new Map<number, GroupedLineEntry>();
		for (const ev of hydratedEvents) {
			if (typeof ev.line !== "number") {
				continue;
			}
			let entry = byLine.get(ev.line);
			if (!entry) {
				entry = {
					line: ev.line,
					turn: ev.turn ?? null,
					timestamp: ev.timestamp ? ev.timestamp.toISOString() : null,
					hydrated: false,
					full_unavailable: false,
					events: [],
				};
				byLine.set(ev.line, entry);
				groupedLines.push(entry);
			}
			if (ev.hydrated) entry.hydrated = true;
			if (ev.fullUnavailable) entry.full_unavailable = true;
			entry.events.push(serializeTurnEvent(ev, { harness: session.harness, raw: rawMode }));
		}

		renderPagedTurnsOutput({
			mode: "lines",
			itemsKey: "lines",
			totalKey: "total_lines",
			unitSingular: "line",
			unitPlural: "lines",
			flagName: "--lines",
			nextKey: "next_line",
			session,
			range,
			total: maxLine,
			items: groupedLines,
			getItemNumber: (entry) => entry.line,
			formatBlock: (entry) => entry.events.map(formatTurnEventText).join("\n"),
			fullUnavailable,
			errors,
			format,
			maxBytes,
			stdout,
		});
		return errors.length > 0 ? 1 : 0;
	}

	const totalTurns = turns.length;
	const range = resolveBoundedRange("--range", rangeOpt, totalTurns);
	const selectedTurns = range.outOfBounds
		? []
		: turns.filter((t) => t.index >= range.start && t.index <= range.effectiveEnd);

	const flatEvents = selectedTurns.flatMap((t) => t.events);
	const { events: hydratedFlat, fullUnavailable } = hydrateAntigravityEvents(
		session,
		flatEvents,
		paths,
	);
	let offset = 0;
	const serializedTurns: SerializedTurnEntry[] = selectedTurns.map((t) => {
		const slice = hydratedFlat.slice(offset, offset + t.events.length);
		offset += t.events.length;
		return {
			turn: t.index,
			timestamp: t.timestamp ? t.timestamp.toISOString() : null,
			speaker: t.speaker,
			line_start: t.lineStart,
			line_end: t.lineEnd,
			hydrated: slice.some((ev) => ev.hydrated),
			full_unavailable: slice.some((ev) => ev.fullUnavailable),
			events: slice.map((ev) => serializeTurnEvent(ev, { harness: session.harness, raw: rawMode })),
		};
	});

	renderPagedTurnsOutput({
		mode: "turns",
		itemsKey: "turns",
		totalKey: "total_turns",
		unitSingular: "turn",
		unitPlural: "turns",
		flagName: "--range",
		nextKey: "next_turn",
		session,
		range,
		total: totalTurns,
		items: serializedTurns,
		getItemNumber: (t) => t.turn,
		formatBlock: (t) => {
			const timeStr = t.timestamp ? ` ${formatShortTime(new Date(t.timestamp))}` : "";
			const lineStr = formatLineSpan(t.line_start, t.line_end);
			const heading = `=== Turn #${t.turn}${timeStr}${lineStr} ===`;
			return `${heading}\n${t.events.map(formatTurnEventText).join("\n")}`;
		},
		fullUnavailable,
		errors,
		format,
		maxBytes,
		stdout,
	});
	return errors.length > 0 ? 1 : 0;
}
