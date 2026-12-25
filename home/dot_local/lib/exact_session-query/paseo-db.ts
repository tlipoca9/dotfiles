import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
	DEFAULT_MAX_BYTES,
	SessionQueryError,
	clip,
	collapseWs,
	formatJsonWithinBudget,
	formatTextWithinBudget,
	parseIsoTimestamp,
} from "./clean.ts";
import {
	loadPaseoMetadataSafe,
	parseCliFlags,
	parseOutputFormat,
	parsePositiveInt,
} from "./runtime.ts";
import type { CommandContext, PaseoMetadataIndex, PaseoMetadataRecord } from "./types.ts";

const DEFAULT_DB_LIMIT = 30;
const MAX_AMBIGUOUS_CANDIDATES = 10;
const MAX_HEADER_OTHER_SCOPES = 10;
const JSON_TEXT_PREVIEW_LIMIT = 300;
const JSON_INLINE_PREVIEW_LIMIT = 240;
const TEXT_SUMMARY_LIMIT = 80;
const TEXT_BODY_PREVIEW_LIMIT = 140;
const TEXT_INLINE_PREVIEW_LIMIT = 120;

const DB_USAGE = `Usage:
  session-query db <agent-id> [options]

Arguments:
  <agent-id>             Paseo agent ID, session ID, or unique prefix

Options:
  --scope <id>           Query a specific timeline_scopes.id (default: latest active primary scope)
  --limit <n>            Maximum timeline rows to return (default: ${DEFAULT_DB_LIMIT})
  --include-retired      Include retired rows (retired_by IS NOT NULL)
  --format <text|json>   Output format (default: text)
  --max-bytes <n>        Maximum UTF-8 output bytes (default: ${DEFAULT_MAX_BYTES})
  -h, --help             Show this help
`;

interface AgentSummaryRow {
	agent_id: string;
	scope_count: number;
}

interface ScopeRow {
	id: number;
	agent_id: string;
	subagent_id: string | null;
	epoch: string;
	next_seq: number;
	min_seq: number;
	active_count: number;
	active_max_seq_end: number;
	retirement_count: number;
	child_retired: number;
	active_segment_start_seq: number;
	latest_active_ts: string | null;
	latest_any_ts: string | null;
	live_row_count: number;
	retired_row_count: number;
}

interface RawTimelineRow {
	seq_start: number;
	seq_end: number;
	retired_by: number | null;
	turn_id: string | null;
	item_type: string;
	row: string | null;
	timestamp: string | null;
	summary: string | null;
	payload_raw_bytes: number;
	payload_blob_hash: string | null;
	inline_payload: string | null;
}

interface TextChunkRow {
	seq_start: number;
	seq: number;
	text_json: string | null;
}

interface SerializedScope {
	id: number;
	agent_id: string;
	subagent_id: string | null;
	is_primary: boolean;
	epoch: string;
	min_seq: number;
	next_seq: number;
	active_count: number;
	active_max_seq_end: number;
	retirement_count: number;
	child_retired: boolean;
	active_segment_start_seq: number;
	live_rows: number;
	retired_rows: number;
	latest_timestamp: string | null;
}

interface NormalizedTimelineRow {
	seq_start: number;
	seq_end: number;
	retired_by: number | null;
	turn_id: string | null;
	item_type: string;
	timestamp: string | null;
	summary: string | null;
	tool_name: string | null;
	tool_status: string | null;
	text: string | null;
	inline_payload: string | null;
	payload_raw_bytes: number;
	payload_blob_hash: string | null;
	plaintext_hint: string | null;
}

function getErrnoCode(err: unknown): string | undefined {
	if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
		return err.code;
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toNumber(value: unknown, fallback = 0): number {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	if (value === null || value === undefined) return fallback;
	const n = Number(value);
	return Number.isNaN(n) ? fallback : n;
}

function toNullableNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	return toNumber(value);
}

function toNullableString(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	return String(value);
}

function openPaseoDbReadOnly(dbPath: string): DatabaseSync {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(dbPath);
	} catch (err) {
		if (getErrnoCode(err) === "ENOENT") {
			throw new SessionQueryError("DB_NOT_FOUND", `Paseo database not found: ${dbPath}`, {
				exitCode: 1,
			});
		}
		throw new SessionQueryError(
			"DB_ERROR",
			`Unable to access Paseo database (${dbPath}): ${err instanceof Error ? err.message : String(err)}`,
			{ exitCode: 1 },
		);
	}
	if (!stat.isFile()) {
		throw new SessionQueryError("DB_ERROR", `Paseo database path is not a file: ${dbPath}`, {
			exitCode: 1,
		});
	}

	let db: DatabaseSync | null = null;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		// Verify SQLite header and required schema up front in read-only mode.
		db.prepare("SELECT 1 FROM timeline_scopes LIMIT 1").all();
		return db;
	} catch (err) {
		if (db) {
			try {
				db.close();
			} catch {
				// ignore close error
			}
		}
		throw new SessionQueryError(
			"DB_ERROR",
			`Failed to open Paseo database (${dbPath}): ${err instanceof Error ? err.message : String(err)}`,
			{ exitCode: 1 },
		);
	}
}

function formatCandidateLine(
	agentId: string,
	scopeCount: number,
	meta: PaseoMetadataRecord | null,
): string {
	const parts = [`  - ${agentId}`, `scopes=${scopeCount}`];
	if (meta?.provider) {
		parts.push(`provider=${meta.provider}`);
	}
	if (meta?.sessionId) {
		parts.push(`session=${meta.sessionId}`);
	}
	if (meta?.cwd) {
		parts.push(`cwd=${meta.cwd}`);
	}
	if (meta?.title) {
		parts.push(`"${clip(collapseWs(meta.title), 60)}"`);
	}
	return parts.join(" | ");
}

function throwAmbiguous(
	query: string,
	agentIds: string[],
	scopeCountByAgent: Map<string, number>,
	byPaseoId: Map<string, PaseoMetadataRecord>,
): never {
	const shown = agentIds.slice(0, MAX_AMBIGUOUS_CANDIDATES);
	const lines = shown.map((id) =>
		formatCandidateLine(id, scopeCountByAgent.get(id) ?? 0, byPaseoId.get(id) ?? null),
	);
	if (agentIds.length > shown.length) {
		lines.push(`  ... (+${agentIds.length - shown.length} more)`);
	}
	throw new SessionQueryError(
		"AMBIGUOUS_SESSION_ID",
		`Ambiguous session ID prefix "${query}" matched ${agentIds.length} Paseo agents:\n${lines.join("\n")}`,
		{ exitCode: 1 },
	);
}

/**
 * Resolve user query (full or unique prefix of Paseo agentId or linked sessionId,
 * with case-insensitive fallback matching inspect.ts) against distinct agent_ids
 * present in timeline_scopes.
 */
function resolveDbAgentId(
	query: string,
	agentSummaries: AgentSummaryRow[],
	paseoMetadata: PaseoMetadataIndex | null,
): string {
	const byPaseoId = paseoMetadata?.byPaseoId ?? new Map<string, PaseoMetadataRecord>();
	const scopeCountByAgent = new Map(
		agentSummaries.map((a) => [a.agent_id, Number(a.scope_count ?? 0)]),
	);
	const allAgentIds = [...scopeCountByAgent.keys()];

	const checkMatches = (matches: string[]): string | null => {
		if (matches.length === 1) return matches[0];
		if (matches.length > 1) {
			throwAmbiguous(query, matches, scopeCountByAgent, byPaseoId);
		}
		return null;
	};

	const linkedSessionId = (id: string): string => {
		const sid = byPaseoId.get(id)?.sessionId;
		return typeof sid === "string" && sid.length > 0 ? sid : "";
	};

	// 1. Exact case-sensitive agent_id match.
	if (scopeCountByAgent.has(query)) {
		return query;
	}

	// 2. Exact case-sensitive linked sessionId match via Paseo metadata.
	const exactSession = checkMatches(allAgentIds.filter((id) => linkedSessionId(id) === query));
	if (exactSession) return exactSession;

	// 3. Prefix case-sensitive match across agent_id and linked sessionId.
	const prefixCs = checkMatches(
		allAgentIds.filter((id) => {
			if (id.startsWith(query)) return true;
			const sid = linkedSessionId(id);
			return Boolean(sid && sid.startsWith(query));
		}),
	);
	if (prefixCs) return prefixCs;

	// 4. Case-insensitive fallback (exact, then prefix — e.g. uppercase UUID copy-paste).
	const qLower = query.toLowerCase();
	const exactCi = checkMatches(
		allAgentIds.filter((id) => {
			if (id.toLowerCase() === qLower) return true;
			const sid = linkedSessionId(id);
			return Boolean(sid && sid.toLowerCase() === qLower);
		}),
	);
	if (exactCi) return exactCi;

	const prefixCi = checkMatches(
		allAgentIds.filter((id) => {
			if (id.toLowerCase().startsWith(qLower)) return true;
			const sid = linkedSessionId(id);
			return Boolean(sid && sid.toLowerCase().startsWith(qLower));
		}),
	);
	if (prefixCi) return prefixCi;

	throw new SessionQueryError("SESSION_NOT_FOUND", `No Paseo timeline session matching "${query}".`, {
		exitCode: 1,
	});
}

function timestampMs(ts: string | null): number {
	const parsed = parseIsoTimestamp(ts);
	return parsed ? parsed.getTime() : -1;
}

/**
 * Rank scopes so the latest active primary scope (subagent_id IS NULL) sorts first.
 */
function compareScopesForDefault(a: ScopeRow, b: ScopeRow): number {
	const aPrimary = a.subagent_id === null || a.subagent_id === undefined ? 0 : 1;
	const bPrimary = b.subagent_id === null || b.subagent_id === undefined ? 0 : 1;
	if (aPrimary !== bPrimary) return aPrimary - bPrimary;

	const aChildRetired = a.child_retired ? 1 : 0;
	const bChildRetired = b.child_retired ? 1 : 0;
	if (aChildRetired !== bChildRetired) return aChildRetired - bChildRetired;

	const aHasLive = Number(a.live_row_count ?? 0) > 0 ? 0 : 1;
	const bHasLive = Number(b.live_row_count ?? 0) > 0 ? 0 : 1;
	if (aHasLive !== bHasLive) return aHasLive - bHasLive;

	const aHasActive = Number(a.active_count ?? 0) > 0 ? 0 : 1;
	const bHasActive = Number(b.active_count ?? 0) > 0 ? 0 : 1;
	if (aHasActive !== bHasActive) return aHasActive - bHasActive;

	const aTs = timestampMs(a.latest_active_ts ?? a.latest_any_ts);
	const bTs = timestampMs(b.latest_active_ts ?? b.latest_any_ts);
	if (aTs !== bTs) return bTs - aTs;

	if (a.id !== b.id) return Number(b.id) - Number(a.id);

	return Number(b.active_max_seq_end ?? 0) - Number(a.active_max_seq_end ?? 0);
}

function selectTimelineScope(
	scopes: ScopeRow[],
	requestedScopeId: number | null,
	agentId: string,
): { selected: ScopeRow; otherScopes: ScopeRow[] } {
	if (!scopes.length) {
		throw new SessionQueryError("SESSION_NOT_FOUND", `No timeline scopes found for agent "${agentId}".`, {
			exitCode: 1,
		});
	}

	let selected: ScopeRow | undefined;
	if (requestedScopeId !== null) {
		selected = scopes.find((s) => Number(s.id) === requestedScopeId);
		if (!selected) {
			const available = scopes.map((s) => s.id).join(", ");
			throw new SessionQueryError(
				"SCOPE_NOT_FOUND",
				`Scope ${requestedScopeId} not found for agent "${agentId}". Available scopes: ${available}`,
				{ exitCode: 1 },
			);
		}
	} else {
		const ranked = [...scopes].sort(compareScopesForDefault);
		selected = ranked[0];
	}

	const otherScopes = scopes.filter((s) => Number(s.id) !== Number(selected.id));
	return { selected, otherScopes };
}

function serializeScope(s: ScopeRow): SerializedScope {
	const isPrimary = s.subagent_id === null || s.subagent_id === undefined;
	return {
		id: Number(s.id),
		agent_id: s.agent_id,
		subagent_id: isPrimary ? null : String(s.subagent_id),
		is_primary: isPrimary,
		epoch: s.epoch ?? "",
		min_seq: Number(s.min_seq ?? 0),
		next_seq: Number(s.next_seq ?? 0),
		active_count: Number(s.active_count ?? 0),
		active_max_seq_end: Number(s.active_max_seq_end ?? 0),
		retirement_count: Number(s.retirement_count ?? 0),
		child_retired: Boolean(s.child_retired),
		active_segment_start_seq: Number(s.active_segment_start_seq ?? 0),
		live_rows: Number(s.live_row_count ?? 0),
		retired_rows: Number(s.retired_row_count ?? 0),
		latest_timestamp: s.latest_active_ts ?? s.latest_any_ts ?? null,
	};
}

function formatScopeTag(s: ScopeRow): string {
	const isPrimary = s.subagent_id === null || s.subagent_id === undefined;
	const label = isPrimary ? `primary,epoch=${s.epoch}` : `subagent=${s.subagent_id}`;
	return `${s.id} (${label}, active=${Number(s.live_row_count ?? s.active_count ?? 0)})`;
}

function decodeJsonText<TEmpty extends string | null>(raw: string | null, emptyValue: TEmpty): string | TEmpty {
	if (typeof raw !== "string" || raw.length === 0) {
		return emptyValue;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "string") {
			return parsed;
		}
		if (isRecord(parsed) && typeof parsed.text === "string") {
			return parsed.text;
		}
		return JSON.stringify(parsed);
	} catch {
		return raw;
	}
}

function parseRowEnvelope(raw: string | null): { toolName: string | null; toolStatus: string | null } {
	if (typeof raw !== "string" || !raw.trim()) {
		return { toolName: null, toolStatus: null };
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) {
			return { toolName: null, toolStatus: null };
		}
		return {
			toolName: typeof parsed.n === "string" && parsed.n ? parsed.n : null,
			toolStatus: typeof parsed.s === "string" && parsed.s ? parsed.s : null,
		};
	} catch {
		return { toolName: null, toolStatus: null };
	}
}

function normalizeTimelineRow(
	rawRow: RawTimelineRow,
	joinedText: string | null,
	agentId: string,
	{ clipForJson = true }: { clipForJson?: boolean } = {},
): NormalizedTimelineRow {
	const { toolName, toolStatus } = parseRowEnvelope(rawRow.row);
	const blobHash =
		typeof rawRow.payload_blob_hash === "string" && rawRow.payload_blob_hash.length > 0
			? rawRow.payload_blob_hash
			: null;
	const inlineDecoded = decodeJsonText(rawRow.inline_payload, null);
	const hasText = typeof joinedText === "string" && joinedText.trim().length > 0;
	const hasInline = typeof inlineDecoded === "string" && inlineDecoded.trim().length > 0;
	const textPreview = hasText
		? clipForJson
			? clip(joinedText, JSON_TEXT_PREVIEW_LIMIT)
			: joinedText
		: null;
	const inlinePreview = hasInline
		? clipForJson
			? clip(inlineDecoded, JSON_INLINE_PREVIEW_LIMIT)
			: inlineDecoded
		: null;

	return {
		seq_start: Number(rawRow.seq_start),
		seq_end: Number(rawRow.seq_end ?? rawRow.seq_start),
		retired_by:
			rawRow.retired_by === null || rawRow.retired_by === undefined
				? null
				: Number(rawRow.retired_by),
		turn_id: rawRow.turn_id ? String(rawRow.turn_id) : null,
		item_type: String(rawRow.item_type ?? ""),
		timestamp: rawRow.timestamp ? String(rawRow.timestamp) : null,
		summary: rawRow.summary ? String(rawRow.summary) : null,
		tool_name: toolName,
		tool_status: toolStatus,
		text: textPreview,
		inline_payload: inlinePreview,
		payload_raw_bytes: Number(rawRow.payload_raw_bytes ?? 0),
		payload_blob_hash: blobHash,
		plaintext_hint: blobHash ? `session-query turns ${agentId}` : null,
	};
}

function formatTimelineRowLine(row: NormalizedTimelineRow): string {
	const seqLabel =
		row.seq_end !== row.seq_start ? `seq=${row.seq_start}..${row.seq_end}` : `seq=${row.seq_start}`;
	const typeLabel = row.tool_name ? `${row.item_type} (${row.tool_name})` : row.item_type;
	const parts = [seqLabel, typeLabel, row.timestamp || "-"];
	if (row.retired_by !== null) {
		parts.push(`retired_by=${row.retired_by}`);
	}
	if (row.turn_id) {
		parts.push(`turn=${row.turn_id}`);
	}
	if (row.summary) {
		parts.push(`summary="${clip(collapseWs(row.summary), TEXT_SUMMARY_LIMIT)}"`);
	}
	if (row.text) {
		parts.push(`text="${clip(collapseWs(row.text), TEXT_BODY_PREVIEW_LIMIT)}"`);
	}
	if (row.inline_payload) {
		parts.push(`inline="${clip(collapseWs(row.inline_payload), TEXT_INLINE_PREVIEW_LIMIT)}"`);
	}
	if (row.payload_blob_hash) {
		parts.push(`blob=${row.payload_raw_bytes}B hash=${row.payload_blob_hash}`);
	}
	return parts.join(" | ");
}

function mapAgentSummaryRow(row: Record<string, unknown>): AgentSummaryRow {
	return {
		agent_id: String(row.agent_id ?? ""),
		scope_count: toNumber(row.scope_count),
	};
}

function mapScopeRow(row: Record<string, unknown>): ScopeRow {
	return {
		id: toNumber(row.id),
		agent_id: String(row.agent_id ?? ""),
		subagent_id: toNullableString(row.subagent_id),
		epoch: String(row.epoch ?? ""),
		next_seq: toNumber(row.next_seq),
		min_seq: toNumber(row.min_seq),
		active_count: toNumber(row.active_count),
		active_max_seq_end: toNumber(row.active_max_seq_end),
		retirement_count: toNumber(row.retirement_count),
		child_retired: toNumber(row.child_retired),
		active_segment_start_seq: toNumber(row.active_segment_start_seq),
		latest_active_ts: toNullableString(row.latest_active_ts),
		latest_any_ts: toNullableString(row.latest_any_ts),
		live_row_count: toNumber(row.live_row_count),
		retired_row_count: toNumber(row.retired_row_count),
	};
}

function mapTimelineRow(row: Record<string, unknown>): RawTimelineRow {
	return {
		seq_start: toNumber(row.seq_start),
		seq_end: toNumber(row.seq_end, toNumber(row.seq_start)),
		retired_by: toNullableNumber(row.retired_by),
		turn_id: toNullableString(row.turn_id),
		item_type: String(row.item_type ?? ""),
		row: toNullableString(row.row),
		timestamp: toNullableString(row.timestamp),
		summary: toNullableString(row.summary),
		payload_raw_bytes: toNumber(row.payload_raw_bytes),
		payload_blob_hash: toNullableString(row.payload_blob_hash),
		inline_payload: toNullableString(row.inline_payload),
	};
}

function mapTextChunkRow(row: Record<string, unknown>): TextChunkRow {
	return {
		seq_start: toNumber(row.seq_start),
		seq: toNumber(row.seq),
		text_json: toNullableString(row.text_json),
	};
}

export async function handleDb(argv: string[], { paths, stdout }: CommandContext): Promise<number> {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--scope": null as string | null,
			"--limit": String(DEFAULT_DB_LIMIT),
			"--include-retired": false,
			"--format": "text",
			"--max-bytes": String(DEFAULT_MAX_BYTES),
			help: false,
		},
		booleans: ["--include-retired"],
		values: ["--scope", "--limit", "--format", "--max-bytes"],
	});

	if (opts.help) {
		stdout.write(DB_USAGE);
		return 0;
	}
	if (positionals.length === 0) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			'Missing required <agent-id>. Run "session-query db --help".',
			{ exitCode: 2 },
		);
	}
	if (positionals.length > 1) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Unexpected positional argument(s) for db: ${positionals.slice(1).join(" ")}`,
			{ exitCode: 2 },
		);
	}

	const format = parseOutputFormat(opts["--format"]);
	const scopeId = opts["--scope"] !== null ? parsePositiveInt("--scope", opts["--scope"]) : null;
	const limit = parsePositiveInt("--limit", opts["--limit"]);
	const maxBytes = parsePositiveInt("--max-bytes", opts["--max-bytes"]);
	const includeRetired = Boolean(opts["--include-retired"]);
	const query = positionals[0].trim();
	if (!query) {
		throw new SessionQueryError("INVALID_ARGUMENT", "<agent-id> must not be empty.", {
			exitCode: 2,
		});
	}

	const db = openPaseoDbReadOnly(paths.paseoDbPath);
	try {
		const agentSummaries = db
			.prepare(
				`SELECT agent_id, COUNT(*) AS scope_count
				 FROM timeline_scopes
				 GROUP BY agent_id
				 ORDER BY agent_id ASC`,
			)
			.all()
			.map((r) => mapAgentSummaryRow(r as Record<string, unknown>));
		const paseoMetadata = loadPaseoMetadataSafe(paths);
		const agentId = resolveDbAgentId(query, agentSummaries, paseoMetadata);
		const meta = paseoMetadata.byPaseoId.get(agentId) ?? null;

		const scopes = db
			.prepare(
				`SELECT
					s.id,
					s.agent_id,
					s.subagent_id,
					s.epoch,
					s.next_seq,
					s.min_seq,
					s.active_count,
					s.active_max_seq_end,
					s.retirement_count,
					s.rewind,
					s.descriptor,
					s.child_retired,
					s.provider_switch,
					s.active_segment_start_seq,
					(SELECT MAX(r.timestamp) FROM timeline_rows r WHERE r.scope_id = s.id AND r.retired_by IS NULL) AS latest_active_ts,
					(SELECT MAX(r.timestamp) FROM timeline_rows r WHERE r.scope_id = s.id) AS latest_any_ts,
					(SELECT COUNT(*) FROM timeline_rows r WHERE r.scope_id = s.id AND r.retired_by IS NULL) AS live_row_count,
					(SELECT COUNT(*) FROM timeline_rows r WHERE r.scope_id = s.id AND r.retired_by IS NOT NULL) AS retired_row_count
				 FROM timeline_scopes s
				 WHERE s.agent_id = ?
				 ORDER BY s.id ASC`,
			)
			.all(agentId)
			.map((r) => mapScopeRow(r as Record<string, unknown>));

		const { selected, otherScopes } = selectTimelineScope(scopes, scopeId, agentId);
		const serializedScope = serializeScope(selected);
		const serializedOthers = otherScopes.map(serializeScope);

		const liveRows = serializedScope.live_rows;
		const retiredRows = serializedScope.retired_rows;
		const totalRows = includeRetired ? liveRows + retiredRows : liveRows;

		const rawRowsDesc = db
			.prepare(
				`SELECT
					scope_id, seq_start, seq_end, retired_by, span_start, identity,
					identity_live, turn_id, turn_trigger, item_type, client_message_id,
					row, timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload
				 FROM timeline_rows
				 WHERE scope_id = ?
				   AND (? = 1 OR retired_by IS NULL)
				 ORDER BY seq_start DESC
				 LIMIT ?`,
			)
			.all(serializedScope.id, includeRetired ? 1 : 0, limit)
			.map((r) => mapTimelineRow(r as Record<string, unknown>));

		const textBySeqStart = new Map<number, string>();
		if (rawRowsDesc.length > 0) {
			const minSeqStart = Number(rawRowsDesc[rawRowsDesc.length - 1].seq_start);
			const maxSeqStart = Number(rawRowsDesc[0].seq_start);
			const wantedSeqStarts = new Set(rawRowsDesc.map((r) => Number(r.seq_start)));
			const textChunks = db
				.prepare(
					`SELECT seq_start, seq, text_json
					 FROM timeline_text
					 WHERE scope_id = ? AND seq_start >= ? AND seq_start <= ?
					 ORDER BY seq_start ASC, seq ASC`,
				)
				.all(serializedScope.id, minSeqStart, maxSeqStart)
				.map((r) => mapTextChunkRow(r as Record<string, unknown>));
			for (const chunk of textChunks) {
				const seqStart = Number(chunk.seq_start);
				if (!wantedSeqStarts.has(seqStart)) {
					continue;
				}
				const decoded = decodeJsonText(chunk.text_json, "");
				textBySeqStart.set(seqStart, (textBySeqStart.get(seqStart) ?? "") + decoded);
			}
		}

		const rowsDesc = rawRowsDesc.map((raw) =>
			normalizeTimelineRow(raw, textBySeqStart.get(Number(raw.seq_start)) ?? null, agentId, {
				clipForJson: format === "json",
			}),
		);
		const limitOmitted = Math.max(0, totalRows - rowsDesc.length);
		const blobRows = rowsDesc.filter((r) => r.payload_blob_hash !== null).length;
		const hint =
			blobRows > 0
				? `Some rows store Paseo private zstd-dict blobs; inspect plaintext logs with: session-query turns ${agentId}`
				: null;

		if (format === "json") {
			const basePayload: Record<string, unknown> = {
				agent_id: agentId,
				session_id: meta?.sessionId || null,
				provider: meta?.provider || null,
				cwd: meta?.cwd || null,
				scope: serializedScope,
				other_scopes: serializedOthers,
				include_retired: includeRetired,
				total_rows: totalRows,
				retired_rows: retiredRows,
				blob_rows: blobRows,
				hint,
			};
			const fallbackPayloads: Record<string, unknown>[] = [];
			if (serializedOthers.length > 0) {
				fallbackPayloads.push({
					...basePayload,
					other_scopes: [],
					other_scopes_omitted: serializedOthers.length,
				});
			}
			const { text } = formatJsonWithinBudget(basePayload, "rows", maxBytes, {
				items: rowsDesc,
				extraOmitted: limitOmitted,
				reverseOrder: true,
				fallbackPayloads,
			});
			stdout.write(text);
		} else {
			const scopeKind = serializedScope.is_primary
				? "primary"
				: `subagent=${serializedScope.subagent_id}`;
			const retiredState = includeRetired ? "included" : "hidden";
			const headerParts = [
				"Paseo DB",
				`agent=${agentId}`,
				`scope=${serializedScope.id} (${scopeKind})`,
				`epoch=${serializedScope.epoch}`,
				`seq=${serializedScope.min_seq}..${serializedScope.active_max_seq_end}`,
				`rows=${totalRows} (retired=${retiredRows} ${retiredState})`,
			];
			const headerLines = [headerParts.join(" | ")];
			if (meta?.sessionId || meta?.cwd) {
				const metaParts: string[] = [];
				if (meta.provider || meta.sessionId) {
					metaParts.push(
						`session=${meta.provider ? `${meta.provider}:` : ""}${meta.sessionId || "-"}`,
					);
				}
				if (meta.cwd) {
					metaParts.push(`cwd=${meta.cwd}`);
				}
				headerLines.push(metaParts.join(" | "));
			}
			if (otherScopes.length > 0) {
				const shownOthers = otherScopes.slice(0, MAX_HEADER_OTHER_SCOPES).map(formatScopeTag);
				if (otherScopes.length > MAX_HEADER_OTHER_SCOPES) {
					shownOthers.push(`(+${otherScopes.length - MAX_HEADER_OTHER_SCOPES} more)`);
				}
				headerLines.push(`Other scopes (--scope <id>): ${shownOthers.join(", ")}`);
			}
			if (hint) {
				headerLines.push(
					`Note: ${blobRows} row(s) store Paseo private-dict blobs; inspect plaintext via: session-query turns ${agentId}`,
				);
			}

			const rowLinesDesc = rowsDesc.map(formatTimelineRowLine);
			const { text } = formatTextWithinBudget(
				headerLines,
				rowLinesDesc,
				maxBytes,
				({ omitted }) =>
					omitted > 0 ? `... (+${omitted} older rows omitted; use --limit or --max-bytes)` : "",
				{
					extraOmitted: limitOmitted,
					reverseOrder: true,
					emptyPlaceholder: "(no timeline rows)",
				},
			);
			stdout.write(text);
		}
		return 0;
	} finally {
		db.close();
	}
}
