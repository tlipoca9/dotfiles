import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

import {
	AgsQueryError,
	avoidDanglingSurrogate,
	fitMarkdownWithFooter,
	redactSecrets,
} from "./shared.mjs";

const SPILL_THRESHOLD_BYTES = 8192;
const OUTPUT_BUDGET_BYTES = 4096;
const MAX_SPILL_FILES = 50;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CIRCUIT_THRESHOLD = 2;

const AGS_ALLOWLIST = Object.freeze(
	new Set([
		// DB & partitions (6)
		"list_data_sources",
		"search_tables",
		"describe_table",
		"list_table_partitions",
		"execute_sql",
		"execute_sql_multi_region",
		// Unified logs (5)
		"list_log_sources",
		"describe_log_source",
		"search_logs",
		"query_log_histogram",
		"get_log_context",
		// CLS compat (4)
		"describe_cls_log_source",
		"search_cls_logs",
		"query_cls_log_histogram",
		"get_cls_log_context",
		// Barad metrics (5)
		"describe_monitor_metrics",
		"query_app_resource_metrics",
		"query_app_status_metrics",
		"query_app_tool_metrics",
		"query_sandbox_resource_metrics",
		// Cube knowledge & code (2)
		"query_cube_context",
		"query_cube_code",
	]),
);

const ZHIYAN_ALLOWLIST = Object.freeze(
	new Set([
		// Search & aggregation (5)
		"SearchLog",
		"ExtractAndAggregate",
		"QueryClickhouse",
		"LogClassify",
		"EtlOperatorsParse",
		// Metadata & status (10)
		"GetProject",
		"GetApplicationList",
		"GetDataflowListByProjectId",
		"GetDataflowByProjectOrApp",
		"GetEsFields",
		"GetClickhouseFields",
		"QueryLogConfigInfo",
		"GetCurrentTimestamp",
		"GetGrafanaDatasource",
		"GetLogDiagnosisResult",
	]),
);

const ALLOWLIST_BY_SOURCE = Object.freeze({
	ags: AGS_ALLOWLIST,
	zhiyan: ZHIYAN_ALLOWLIST,
});

function getAllowlist(source) {
	return ALLOWLIST_BY_SOURCE[source] ?? null;
}

function isToolAllowed(source, toolName) {
	const set = getAllowlist(source);
	return Boolean(set && typeof toolName === "string" && set.has(toolName));
}

export function assertToolAllowed(source, toolName) {
	if (!getAllowlist(source)) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Unknown upstream source: ${String(source)}. Expected "ags" or "zhiyan".`,
			{ tripCircuit: false },
		);
	}
	if (!isToolAllowed(source, toolName)) {
		throw new AgsQueryError(
			"TOOL_NOT_ALLOWED",
			`Tool "${String(toolName)}" is not on the read-only allowlist for upstream "${source}".`,
			{
				details: { source, tool: String(toolName) },
				tripCircuit: false,
			},
		);
	}
}

export function filterAllowedTools(
	source,
	rawTools,
	{ filter = "", includeSchema = false } = {},
) {
	const allowlist = getAllowlist(source);
	if (!allowlist || !Array.isArray(rawTools)) return [];
	const needle = typeof filter === "string" ? filter.trim().toLowerCase() : "";

	const out = [];
	for (const tool of rawTools) {
		if (!tool || typeof tool.name !== "string" || !allowlist.has(tool.name)) {
			continue;
		}
		const description =
			typeof tool.description === "string" ? tool.description : "";
		if (needle) {
			const hay = `${tool.name} ${description}`.toLowerCase();
			if (!hay.includes(needle)) continue;
		}
		const entry = {
			source,
			name: tool.name,
			description,
		};
		if (includeSchema && tool.inputSchema !== undefined) {
			entry.inputSchema = tool.inputSchema;
		}
		out.push(entry);
	}
	return out;
}

function writeSpillFileInternal({
	spillDir,
	prefix = "output",
	content,
	secrets = [],
	maxFiles = MAX_SPILL_FILES,
	spillSeq = 0,
}) {
	mkdirSync(spillDir, { recursive: true, mode: 0o700 });
	chmodSync(spillDir, 0o700);

	const safePrefix =
		String(prefix)
			.replace(/[^a-zA-Z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "output";
	const stamp = String(Date.now()).padStart(14, "0");
	const seq = String(spillSeq).padStart(6, "0");
	const rand = randomBytes(3).toString("hex");
	const filename = `${stamp}-${seq}-${rand}-${safePrefix}.json`;
	const filePath = path.join(spillDir, filename);

	const rawString =
		typeof content === "string" ? content : JSON.stringify(content, null, 2);
	const safeContent = redactSecrets(rawString, secrets);

	writeFileSync(filePath, safeContent, { encoding: "utf8", mode: 0o600 });
	chmodSync(filePath, 0o600);

	// Auto-prune keeping at most maxFiles newest files.
	const files = readdirSync(spillDir, { withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name)
		.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

	for (const oldName of files.slice(maxFiles)) {
		try {
			unlinkSync(path.join(spillDir, oldName));
		} catch {
			// Ignore concurrent removal.
		}
	}

	return filePath;
}

function compactCallToolResultInternal({
	source,
	tool,
	rawText,
	parsed,
	cached = false,
	spillDir,
	secrets = [],
	thresholdBytes = SPILL_THRESHOLD_BYTES,
	budgetBytes = OUTPUT_BUDGET_BYTES,
	nextSpillSeq = () => 0,
}) {
	const safeRawText = redactSecrets(rawText, secrets);
	const rawBytes = Buffer.byteLength(safeRawText, "utf8");

	if (rawBytes <= thresholdBytes) {
		return {
			source,
			tool,
			cached,
			result: parsed,
		};
	}

	const spillPath = writeSpillFileInternal({
		spillDir,
		prefix: `${source}-${tool}`,
		content: safeRawText,
		secrets,
		spillSeq: nextSpillSeq(),
	});

	const buildEnvelope = (preview) => ({
		source,
		tool,
		cached,
		truncated: true,
		original_bytes: rawBytes,
		preview,
		spill_path: spillPath,
	});

	// Binary search max preview length such that serialized JSON <= budgetBytes UTF-8 bytes.
	let lo = 0;
	let hi = safeRawText.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const safeMid = avoidDanglingSurrogate(safeRawText, mid);
		if (safeMid === lo) break;
		const candidate = `${safeRawText.slice(0, safeMid)}...`;
		const serialized = JSON.stringify(buildEnvelope(candidate));
		if (Buffer.byteLength(serialized, "utf8") <= budgetBytes) {
			lo = safeMid;
		} else {
			hi = mid - 1;
		}
	}

	const finalPreview =
		lo > 0
			? `${safeRawText.slice(0, avoidDanglingSurrogate(safeRawText, lo))}...`
			: "";
	return buildEnvelope(finalPreview);
}

function compactMarkdownWithSpillInternal({
	markdown,
	rawContent,
	prefix = "output",
	spillDir,
	secrets = [],
	budgetBytes = OUTPUT_BUDGET_BYTES,
	nextSpillSeq = () => 0,
}) {
	const spillPath = writeSpillFileInternal({
		spillDir,
		prefix,
		content: rawContent,
		secrets,
		spillSeq: nextSpillSeq(),
	});
	const text = fitMarkdownWithFooter({
		markdown,
		spillPath,
		secrets,
		budgetBytes,
	});
	return { text, spillPath };
}

function canonicalizeValue(value) {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeValue(item));
	}
	const sorted = {};
	for (const key of Object.keys(value).sort()) {
		const v = value[key];
		if (v === undefined) continue;
		sorted[key] = canonicalizeValue(v);
	}
	return sorted;
}

function createBoundedFifoMap(maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
	const map = new Map();
	return {
		get(key) {
			return map.get(key);
		},
		has(key) {
			return map.has(key);
		},
		set(key, value) {
			if (!map.has(key) && map.size >= maxEntries) {
				const oldestKey = map.keys().next().value;
				if (oldestKey !== undefined) {
					map.delete(oldestKey);
				}
			}
			map.set(key, value);
		},
		delete(key) {
			return map.delete(key);
		},
		clear() {
			map.clear();
		},
		get size() {
			return map.size;
		},
	};
}

export function createPolicyEngine({
	ttlMs = DEFAULT_CACHE_TTL_MS,
	maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
	failureThreshold = DEFAULT_CIRCUIT_THRESHOLD,
	now = () => Date.now(),
} = {}) {
	const guardMap = createBoundedFifoMap(maxEntries);
	const timezoneCache = createBoundedFifoMap(maxEntries);
	const inFlightTzProbes = new Map();
	let spillCounter = 0;
	const nextSpillSeq = () => {
		spillCounter += 1;
		return spillCounter;
	};

	function buildKey(source, tool, args) {
		const cleanArgs =
			args && typeof args === "object" && !Array.isArray(args)
				? { ...args }
				: args;
		if (cleanArgs && typeof cleanArgs === "object" && !Array.isArray(cleanArgs)) {
			delete cleanArgs.no_cache;
		}
		return JSON.stringify([source, tool, canonicalizeValue(cleanArgs ?? {})]);
	}

	async function executeWithGuard({ source, tool, args, noCache = false }, fn) {
		const key = buildKey(source, tool, args);
		const currentNow = now();
		let existing = guardMap.get(key);
		if (existing && currentNow > existing.expiresAt) {
			guardMap.delete(key);
			existing = undefined;
		}

		if (
			existing &&
			existing.kind === "failure" &&
			existing.count >= failureThreshold
		) {
			throw new AgsQueryError(
				"REPEATED_FAILURE_CIRCUIT_OPEN",
				`Circuit open for ${source}:${tool}: identical request failed ${existing.count} consecutive times within ${Math.round(ttlMs / 1000)}s. Modify query parameters before retrying.`,
				{
					details: {
						source,
						tool,
						consecutive_failures: existing.count,
					},
					tripCircuit: false,
				},
			);
		}

		if (!noCache && existing && existing.kind === "success") {
			return { cached: true, value: existing.value };
		}

		try {
			const value = await fn();
			guardMap.set(key, {
				kind: "success",
				value,
				expiresAt: now() + ttlMs,
			});
			return { cached: false, value };
		} catch (err) {
			const shouldTrip =
				!(err instanceof AgsQueryError) || err.tripCircuit !== false;
			if (shouldTrip) {
				const prevCount =
					existing && existing.kind === "failure" ? existing.count : 0;
				guardMap.set(key, {
					kind: "failure",
					count: prevCount + 1,
					expiresAt: now() + ttlMs,
				});
			}
			throw err;
		}
	}

	return {
		assertToolAllowed,
		filterAllowedTools,
		compactCallToolResult(opts) {
			return compactCallToolResultInternal({ ...opts, nextSpillSeq });
		},
		compactMarkdownWithSpill(opts) {
			return compactMarkdownWithSpillInternal({ ...opts, nextSpillSeq });
		},
		timezoneCache,
		inFlightTzProbes,
		executeWithGuard,
	};
}
