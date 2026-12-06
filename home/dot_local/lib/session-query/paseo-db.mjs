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
} from "./clean.mjs";
import {
	loadPaseoMetadataSafe,
	parseCliFlags,
	parseOutputFormat,
	parsePositiveInt,
} from "./runtime.mjs";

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

function openPaseoDbReadOnly(dbPath) {
	let stat;
	try {
		stat = fs.statSync(dbPath);
	} catch (err) {
		if (err && err.code === "ENOENT") {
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

	let db = null;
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

function formatCandidateLine(agentId, scopeCount, meta) {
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

function throwAmbiguous(query, agentIds, scopeCountByAgent, byPaseoId) {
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
 * with case-insensitive fallback matching inspect.mjs) against distinct agent_ids
 * present in timeline_scopes.
 */
function resolveDbAgentId(query, agentSummaries, paseoMetadata) {
	const byPaseoId = paseoMetadata?.byPaseoId ?? new Map();
	const scopeCountByAgent = new Map(
		agentSummaries.map((a) => [a.agent_id, Number(a.scope_count ?? 0)]),
	);
	const allAgentIds = [...scopeCountByAgent.keys()];

	const checkMatches = (matches) => {
		if (matches.length === 1) return matches[0];
		if (matches.length > 1) {
			throwAmbiguous(query, matches, scopeCountByAgent, byPaseoId);
		}
		return null;
	};

	const linkedSessionId = (id) => {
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

function timestampMs(ts) {
	const parsed = parseIsoTimestamp(ts);
	return parsed ? parsed.getTime() : -1;
}

/**
 * Rank scopes so the latest active primary scope (subagent_id IS NULL) sorts first.
 */
function compareScopesForDefault(a, b) {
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

function selectTimelineScope(scopes, requestedScopeId, agentId) {
	if (!scopes.length) {
		throw new SessionQueryError("SESSION_NOT_FOUND", `No timeline scopes found for agent "${agentId}".`, {
			exitCode: 1,
		});
	}

	let selected;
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

function serializeScope(s) {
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

function formatScopeTag(s) {
	const isPrimary = s.subagent_id === null || s.subagent_id === undefined;
	const label = isPrimary ? `primary,epoch=${s.epoch}` : `subagent=${s.subagent_id}`;
	return `${s.id} (${label}, active=${Number(s.live_row_count ?? s.active_count ?? 0)})`;
}

function decodeJsonText(raw, emptyValue = "") {
	if (typeof raw !== "string" || raw.length === 0) {
		return emptyValue;
	}
	try {
		const parsed = JSON.parse(raw);
		if (typeof parsed === "string") {
			return parsed;
		}
		if (parsed && typeof parsed === "object" && typeof parsed.text === "string") {
			return parsed.text;
		}
		return JSON.stringify(parsed);
	} catch {
		return raw;
	}
}

function parseRowEnvelope(raw) {
	if (typeof raw !== "string" || !raw.trim()) {
		return { toolName: null, toolStatus: null };
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") {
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

function normalizeTimelineRow(rawRow, joinedText, agentId, { clipForJson = true } = {}) {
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

function formatTimelineRowLine(row) {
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

export async function handleDb(argv, { paths, stdout }) {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--scope": null,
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
			.all();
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
			.all(agentId);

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
			.all(serializedScope.id, includeRetired ? 1 : 0, limit);

		const textBySeqStart = new Map();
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
				.all(serializedScope.id, minSeqStart, maxSeqStart);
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
			const basePayload = {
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
			const fallbackPayloads = [];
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
				const metaParts = [];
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
