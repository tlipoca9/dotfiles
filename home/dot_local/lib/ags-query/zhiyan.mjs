import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

import {
	AgsQueryError,
	CHONGQING_LOG_INDEX,
	DEFAULT_TZ_OFFSET_MINUTES,
	SANDHUB_EXTRA_REGION_ALIASES,
	ZHIYAN_PROJECT_ID,
	escapeMdCell,
	fitMarkdownWithFooter,
	formatOffsetSuffix,
	formatRfc3339Offset,
	resolveRegionMeta,
	unwrapUpstreamPayload,
} from "./shared.mjs";

const REGION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REGION_CACHE_FILENAME = "zhiyan-region-map.json";
const ZHIYAN_OUTPUT_BUDGET_BYTES = 4095;
const DEFAULT_SEARCH_SIZE = 20;

const ALIAS_SHORT_TO_CLOUD = new Map(SANDHUB_EXTRA_REGION_ALIASES);
const ALIAS_CLOUD_TO_SHORT = new Map(
	SANDHUB_EXTRA_REGION_ALIASES.map(([shortCode, cloud]) => [cloud, shortCode]),
);

function normalizeIndexType(raw) {
	if (raw === undefined || raw === null || raw === "") return "log";
	const val = String(raw).trim().toLowerCase();
	if (val !== "log" && val !== "trace") {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid index_type "${String(raw)}". Expected "log" or "trace".`,
			{ tripCircuit: false },
		);
	}
	return val;
}

function normalizeIndexNameList(raw) {
	if (raw === undefined || raw === null) return null;
	const arr = Array.isArray(raw) ? raw : [raw];
	const cleaned = arr
		.map((item) => (typeof item === "string" ? item.trim() : ""))
		.filter(Boolean);
	if (cleaned.length === 0) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			"index_name_list must be a non-empty array of index names.",
			{ tripCircuit: false },
		);
	}
	return cleaned;
}

function readRegionCache(cacheDir) {
	if (!cacheDir) return { version: 1, entries: {} };
	const filePath = path.join(cacheDir, REGION_CACHE_FILENAME);
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw);
		if (
			parsed &&
			typeof parsed === "object" &&
			parsed.entries &&
			typeof parsed.entries === "object"
		) {
			return parsed;
		}
	} catch {
		// Cache missing or unreadable; treat as empty.
	}
	return { version: 1, entries: {} };
}

function writeRegionCacheAtomic(cacheDir, cacheObj) {
	if (!cacheDir) return;
	mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
	chmodSync(cacheDir, 0o700);
	const filePath = path.join(cacheDir, REGION_CACHE_FILENAME);
	const tmpName = `.${REGION_CACHE_FILENAME}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const tmpPath = path.join(cacheDir, tmpName);
	try {
		writeFileSync(tmpPath, JSON.stringify(cacheObj, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});
		chmodSync(tmpPath, 0o600);
		renameSync(tmpPath, filePath);
	} catch (err) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw err;
	}
}

function buildRegionCandidateKeys(regionKey) {
	const keys = new Set([regionKey]);
	const aliasCloud = ALIAS_SHORT_TO_CLOUD.get(regionKey);
	if (aliasCloud) keys.add(aliasCloud);
	const aliasShort = ALIAS_CLOUD_TO_SHORT.get(regionKey);
	if (aliasShort) keys.add(aliasShort);
	const dashIdx = regionKey.indexOf("-");
	if (dashIdx !== -1 && dashIdx < regionKey.length - 1) {
		keys.add(regionKey.slice(dashIdx + 1));
	}
	return keys;
}

function unwrapDataflowItems(parsed) {
	if (Array.isArray(parsed)) return parsed;
	if (!parsed || typeof parsed !== "object") return [];
	const listKeys = [
		"dataflowName",
		"dataflowNames",
		"dataflows",
		"list",
		"items",
		"result",
	];
	for (const key of listKeys) {
		if (Array.isArray(parsed[key])) return parsed[key];
	}
	if (Array.isArray(parsed.data)) {
		if (
			parsed.data.length === 1 &&
			parsed.data[0] &&
			typeof parsed.data[0] === "object"
		) {
			for (const key of listKeys) {
				if (Array.isArray(parsed.data[0][key])) return parsed.data[0][key];
			}
		}
		return parsed.data;
	}
	if (parsed.data && typeof parsed.data === "object") {
		for (const key of listKeys) {
			if (Array.isArray(parsed.data[key])) return parsed.data[key];
		}
	}
	return [];
}

function extractDiscoveredRegionEntries(parsed, rawText, nowMs) {
	const byPrefix = new Map();
	const items = unwrapDataflowItems(parsed);

	const recordIndex = (indexName, explicitRegion = "") => {
		if (typeof indexName !== "string") return;
		const trimmed = indexName.trim();
		if (!trimmed) return;
		const match = trimmed.match(
			/^(apm_18826_([a-z0-9]+(?:_[a-z0-9]+)*)_([a-z0-9]+))_(log|trace)$/i,
		);
		if (match) {
			const prefix = match[1].toLowerCase();
			const shortCode = match[2].toLowerCase();
			const kind = match[4].toLowerCase();
			const cloudRegion =
				(explicitRegion && explicitRegion.trim().toLowerCase()) ||
				ALIAS_SHORT_TO_CLOUD.get(shortCode) ||
				null;
			const entry = byPrefix.get(prefix) ?? {
				shortCode,
				cloudRegion,
				prefix,
				logIndex: null,
				traceIndex: null,
				cachedAt: nowMs,
				source: "discovered",
			};
			if (!entry.cloudRegion && cloudRegion) {
				entry.cloudRegion = cloudRegion;
			}
			if (kind === "log") entry.logIndex = trimmed;
			if (kind === "trace") entry.traceIndex = trimmed;
			byPrefix.set(prefix, entry);
			return;
		}

		// Fallback for custom dataflow naming when explicit region is supplied
		if (explicitRegion) {
			const regionNorm = explicitRegion.trim().toLowerCase();
			const kindMatch = trimmed.match(/^(.*?)_(log|trace)$/i);
			if (kindMatch) {
				const prefix = kindMatch[1].toLowerCase();
				const kind = kindMatch[2].toLowerCase();
				const shortCode = ALIAS_CLOUD_TO_SHORT.get(regionNorm) || regionNorm;
				const entry = byPrefix.get(prefix) ?? {
					shortCode,
					cloudRegion: regionNorm,
					prefix,
					logIndex: null,
					traceIndex: null,
					cachedAt: nowMs,
					source: "discovered",
				};
				if (kind === "log") entry.logIndex = trimmed;
				if (kind === "trace") entry.traceIndex = trimmed;
				byPrefix.set(prefix, entry);
			}
		}
	};

	for (const item of items) {
		if (typeof item === "string") {
			recordIndex(item, "");
			continue;
		}
		if (!item || typeof item !== "object") continue;
		const explicitRegion = String(
			item.region ??
				item.cloud_region ??
				item.region_code ??
				item.region_id ??
				"",
		).trim();
		const indexCandidates = [
			item.index_name,
			item.es_index_name,
			item.es_index,
			item.index,
			item.dataflow_name,
			item.name,
			item.alias,
		];
		for (const candidate of indexCandidates) {
			if (typeof candidate === "string" && candidate.trim()) {
				recordIndex(candidate, explicitRegion);
			}
		}
	}

	// Regex fallback across raw text so non-standard envelopes still yield 18826 indexes
	if (typeof rawText === "string" && rawText) {
		const re = /\bapm_18826_[a-z0-9]+_[a-z0-9]+_(?:log|trace)\b/gi;
		for (const m of rawText.matchAll(re)) {
			recordIndex(m[0], "");
		}
	}

	const entries = {};
	for (const entry of byPrefix.values()) {
		if (entry.shortCode) {
			entries[entry.shortCode] = entry;
		}
		if (entry.cloudRegion) {
			entries[entry.cloudRegion] = entry;
		}
	}
	return entries;
}

function matchCachedRegionEntry(entries, regionKey, indexType, nowMs, ttlMs) {
	const candidates = buildRegionCandidateKeys(regionKey);
	for (const candidate of candidates) {
		const entry = entries[candidate];
		if (!entry || typeof entry !== "object") continue;
		if (
			typeof entry.cachedAt !== "number" ||
			nowMs - entry.cachedAt >= ttlMs
		) {
			continue;
		}
		const targetIndex =
			indexType === "trace" ? entry.traceIndex : entry.logIndex;
		if (typeof targetIndex === "string" && targetIndex) {
			return { entry, targetIndex };
		}
	}
	return null;
}

function buildChongqingRoutingNote({ source, serviceName, indexName }) {
	const rawHint =
		(typeof source === "string" && source.trim()) ||
		(typeof serviceName === "string" && serviceName.trim()) ||
		"";
	const hintLower = rawHint.toLowerCase();
	if (hintLower === "agr" || hintLower === "sandhub") {
		return `重庆无 CLS 投递（${rawHint}），已自动路由至智研日志索引 \`${indexName}\`。`;
	}
	return `重庆无 CLS 投递，已自动路由至智研日志索引 \`${indexName}\`。`;
}

export async function resolveZhiyanIndexes({
	region,
	indexType = "log",
	indexNameList,
	source,
	serviceName,
	transport,
	cacheDir,
	timeoutMs,
	now = () => Date.now(),
	cacheTtlMs = REGION_CACHE_TTL_MS,
} = {}) {
	const type = normalizeIndexType(indexType);
	const customList = normalizeIndexNameList(indexNameList);
	if (customList) {
		return {
			indexNameList: customList,
			indexType: type,
			regionMeta: null,
			routingNote: null,
			discoveryUsed: false,
			cacheHit: false,
		};
	}

	if (typeof region !== "string" || !region.trim()) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			'Either "region" or "index_name_list" must be provided.',
			{ tripCircuit: false },
		);
	}

	const builtin = resolveRegionMeta(region);
	if (builtin) {
		if (builtin.kind === "group") {
			const indexes = builtin.regions.map((r) =>
				type === "trace" ? r.traceIndex : r.logIndex,
			);
			const includesCq = builtin.regions.some((r) => r.shortCode === "cq");
			const routingNote =
				includesCq && type === "log"
					? buildChongqingRoutingNote({
							source,
							serviceName,
							indexName: CHONGQING_LOG_INDEX,
						})
					: null;
			return {
				indexNameList: indexes,
				indexType: type,
				regionMeta: builtin,
				routingNote,
				discoveryUsed: false,
				cacheHit: false,
			};
		}
		const idx = type === "trace" ? builtin.traceIndex : builtin.logIndex;
		const routingNote =
			builtin.shortCode === "cq" && type === "log"
				? buildChongqingRoutingNote({ source, serviceName, indexName: idx })
				: null;
		return {
			indexNameList: [idx],
			indexType: type,
			regionMeta: builtin,
			routingNote,
			discoveryUsed: false,
			cacheHit: false,
		};
	}

	const normalizedKey = region.trim().toLowerCase();
	const effectiveCacheDir = cacheDir ?? transport?.config?.cacheDir;
	const currentNow = now();
	const existingCache = readRegionCache(effectiveCacheDir);
	const cachedMatch = matchCachedRegionEntry(
		existingCache.entries,
		normalizedKey,
		type,
		currentNow,
		cacheTtlMs,
	);
	if (cachedMatch) {
		return {
			indexNameList: [cachedMatch.targetIndex],
			indexType: type,
			regionMeta: {
				kind: "region",
				...cachedMatch.entry,
				source: "cache",
			},
			routingNote: null,
			discoveryUsed: false,
			cacheHit: true,
		};
	}

	if (!transport) {
		throw new AgsQueryError(
			"UNKNOWN_REGION",
			`Unknown region "${region}": no transport available for dynamic discovery.`,
			{ details: { region }, tripCircuit: false },
		);
	}

	const rawDiscovery = await transport.callTool(
		"zhiyan",
		"GetDataflowListByProjectId",
		{ projectId: ZHIYAN_PROJECT_ID },
		{ timeoutMs },
	);
	const { rawText, parsed } = unwrapUpstreamPayload(rawDiscovery, {
		redact: transport.redact,
		secrets: transport.getSecrets(),
	});
	const discoveredEntries = extractDiscoveredRegionEntries(
		parsed,
		rawText,
		now(),
	);

	// Merge fresh entries over non-expired existing entries and persist atomically
	const mergedEntries = {};
	for (const [k, v] of Object.entries(existingCache.entries)) {
		if (
			v &&
			typeof v.cachedAt === "number" &&
			currentNow - v.cachedAt < cacheTtlMs
		) {
			mergedEntries[k] = v;
		}
	}
	Object.assign(mergedEntries, discoveredEntries);

	const freshMatch = matchCachedRegionEntry(
		discoveredEntries,
		normalizedKey,
		type,
		now(),
		cacheTtlMs,
	);
	if (freshMatch) {
		mergedEntries[normalizedKey] = freshMatch.entry;
		writeRegionCacheAtomic(effectiveCacheDir, {
			version: 1,
			entries: mergedEntries,
		});
		return {
			indexNameList: [freshMatch.targetIndex],
			indexType: type,
			regionMeta: {
				kind: "region",
				...freshMatch.entry,
				source: "discovered",
			},
			routingNote: null,
			discoveryUsed: true,
			cacheHit: false,
		};
	}

	if (Object.keys(discoveredEntries).length > 0) {
		writeRegionCacheAtomic(effectiveCacheDir, {
			version: 1,
			entries: mergedEntries,
		});
	}

	throw new AgsQueryError(
		"UNKNOWN_REGION",
		`Unknown region "${region}": no matching Zhiyan project ${ZHIYAN_PROJECT_ID} dataflow found. Pass index_name_list explicitly for non-${ZHIYAN_PROJECT_ID} projects.`,
		{ details: { region, index_type: type }, tripCircuit: false },
	);
}

export function extractZhiyanSearchError(parsed) {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	if (
		typeof parsed.code === "number" &&
		parsed.code !== 0 &&
		!parsed.hits &&
		!Array.isArray(parsed.data)
	) {
		return {
			code: parsed.code,
			message: String(
				parsed.error ?? parsed.message ?? parsed.msg ?? `Zhiyan error code ${parsed.code}`,
			),
		};
	}
	if (typeof parsed.error === "string" && parsed.error.trim() && !parsed.hits) {
		return { code: parsed.code ?? null, message: parsed.error.trim() };
	}
	const items = Array.isArray(parsed.data)
		? parsed.data
		: parsed.data && typeof parsed.data === "object"
			? [parsed.data]
			: [];
	for (const entry of items) {
		if (!entry || typeof entry !== "object") continue;
		const hasEsData = entry.hits !== undefined || entry.aggregations !== undefined;
		if (hasEsData) continue;
		if (
			(typeof entry.error === "string" && entry.error.trim()) ||
			(typeof entry.code === "number" && entry.code !== 0)
		) {
			return {
				code: entry.code ?? null,
				index: entry.index ?? null,
				message: String(
					entry.error ?? entry.message ?? `Zhiyan ES error code ${entry.code}`,
				).trim(),
			};
		}
	}
	return null;
}

export function extractEsSearchMetrics(parsed) {
	if (!parsed || typeof parsed !== "object") {
		return { totalHits: null, totalRelation: "eq", hits: [], aggregations: null };
	}
	if (Array.isArray(parsed.data) && parsed.data.length === 0) {
		return { totalHits: 0, totalRelation: "eq", hits: [], aggregations: null };
	}

	const unwrappedData = Array.isArray(parsed.data)
		? parsed.data[0]
		: parsed.data;
	const es =
		parsed.hits !== undefined ||
		parsed.aggregations !== undefined ||
		parsed.aggs !== undefined
			? parsed
			: unwrappedData && typeof unwrappedData === "object"
				? unwrappedData
				: parsed.result &&
						typeof parsed.result === "object" &&
						!Array.isArray(parsed.result)
					? parsed.result
					: parsed;

	let hits = [];
	let hasHitsArray = false;
	if (Array.isArray(es.hits?.hits)) {
		hits = es.hits.hits;
		hasHitsArray = true;
	} else if (Array.isArray(es.hits)) {
		hits = es.hits;
		hasHitsArray = true;
	} else if (Array.isArray(es.logs)) {
		hits = es.logs;
		hasHitsArray = true;
	} else if (Array.isArray(es.list)) {
		hits = es.list;
		hasHitsArray = true;
	}

	let totalHits = null;
	let totalRelation = "eq";
	if (typeof es.hits?.total === "number") {
		totalHits = es.hits.total;
	} else if (typeof es.hits?.total?.value === "number") {
		totalHits = es.hits.total.value;
		if (typeof es.hits.total.relation === "string") {
			totalRelation = es.hits.total.relation;
		}
	} else if (typeof es.total === "number") {
		totalHits = es.total;
	} else if (typeof es.total_hits === "number") {
		totalHits = es.total_hits;
	} else if (typeof es.count === "number") {
		totalHits = es.count;
	} else if (hasHitsArray) {
		totalHits = hits.length;
	}

	const aggregations =
		es.aggregations && typeof es.aggregations === "object"
			? es.aggregations
			: es.aggs && typeof es.aggs === "object"
				? es.aggs
				: null;

	return { totalHits, totalRelation, hits, aggregations };
}

function isExactMatchAllQuery(queryObj) {
	if (!queryObj || typeof queryObj !== "object" || Array.isArray(queryObj)) {
		return false;
	}
	const keys = Object.keys(queryObj);
	return keys.length === 1 && keys[0] === "match_all";
}

function formatZeroHitDiagnosis(probe) {
	if (!probe) return null;
	if (probe.error) {
		return `> 0-hit probe failed: ${probe.error}`;
	}
	if (probe.total === 0) {
		return "> 0-hit diagnosis: 窗口内无日志上报（检查时区/地域/采集）。";
	}
	if (typeof probe.total === "number" && probe.total > 0) {
		const countStr = `${probe.total}${probe.relation === "gte" ? "+" : ""}`;
		return `> 0-hit diagnosis: 窗口有 ${countStr} 条日志但过滤条件未命中 — 请核对字段名或改用无字段前缀全文检索。`;
	}
	return null;
}

const MAX_RENDERED_BUCKETS = 25;
const MAX_RENDERED_HITS = 10;
const MAX_CELL_CHARS = 100;
const MAX_MSG_CHARS = 160;

const STRIPPED_ES_FIELDS = new Set([
	"_index",
	"_type",
	"_id",
	"_score",
	"_shard",
	"_node",
	"_routing",
	"_version",
	"_seq_no",
	"_primary_term",
	"sort",
	"fields",
	"matched_queries",
	"explanation",
	"@version",
	"ecs",
	"agent",
	"input",
	"beat",
	"prospector",
	"kubernetes",
	"k8s",
	"container",
	"docker",
	"cloud",
	"host",
	"process",
	"os",
	"telemetry",
	"otel",
	"instrumentation_scope",
	"scope",
	"resource",
]);

const BUCKET_META_KEYS = new Set([
	"key",
	"key_as_string",
	"doc_count",
	"from",
	"from_as_string",
	"to",
	"to_as_string",
	"bg_count",
	"score",
]);

const NS_METRIC_KEY_RE = /(?:^|_)ns$/i;

function formatMetricNumber(val) {
	if (typeof val !== "number" || !Number.isFinite(val)) return String(val ?? "-");
	if (Number.isInteger(val)) return String(val);
	return String(Math.round(val * 1000) / 1000);
}

function formatNsDuration(ns) {
	if (typeof ns !== "number" || !Number.isFinite(ns)) return String(ns ?? "-");
	const abs = Math.abs(ns);
	if (abs >= 1e9) return `${Math.round((ns / 1e9) * 10) / 10}s`;
	if (abs >= 1e6) return `${Math.round((ns / 1e6) * 10) / 10}ms`;
	if (abs >= 1e3) return `${Math.round((ns / 1e3) * 10) / 10}us`;
	return `${Math.round(ns)}ns`;
}

function formatScalarValue(val, metricName = "") {
	if (
		NS_METRIC_KEY_RE.test(metricName) &&
		typeof val === "number" &&
		Number.isFinite(val)
	) {
		return formatNsDuration(val);
	}
	return formatMetricNumber(val);
}

const ISO_TS_KEY_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_SUMMARY_TIME_BUCKETS = 18;

export function formatIsoKeyAsCst(rawKey) {
	if (typeof rawKey !== "string" || !ISO_TS_KEY_RE.test(rawKey)) {
		return null;
	}
	const ms = Date.parse(rawKey);
	if (!Number.isFinite(ms)) return null;
	const shifted = new Date(ms + DEFAULT_TZ_OFFSET_MINUTES * 60_000);
	const mo = String(shifted.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(shifted.getUTCDate()).padStart(2, "0");
	const hh = String(shifted.getUTCHours()).padStart(2, "0");
	const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
	const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
	return ss === "00" ? `${mo}-${dd} ${hh}:${mi}` : `${mo}-${dd} ${hh}:${mi}:${ss}`;
}

function formatEpochMsAsCst(val) {
	const n = typeof val === "number" ? val : Number(val);
	if (!Number.isFinite(n) || n < 1e12 || n > 1e14) return null;
	const shifted = new Date(n + DEFAULT_TZ_OFFSET_MINUTES * 60_000);
	const mo = String(shifted.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(shifted.getUTCDate()).padStart(2, "0");
	const hh = String(shifted.getUTCHours()).padStart(2, "0");
	const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
	const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
	const ms = String(shifted.getUTCMilliseconds()).padStart(3, "0");
	return `${mo}-${dd} ${hh}:${mi}:${ss}.${ms}`;
}

function extractNestedBucketMetrics(bucket) {
	if (!bucket || typeof bucket !== "object") return [];
	const parts = [];
	for (const [k, v] of Object.entries(bucket)) {
		if (BUCKET_META_KEYS.has(k) || !v || typeof v !== "object") continue;
		if (v.value !== undefined) {
			parts.push(`${k}=${formatScalarValue(v.value, k)}`);
		} else if (
			v.values &&
			typeof v.values === "object" &&
			!Array.isArray(v.values)
		) {
			const p = Object.entries(v.values)
				.slice(0, 2)
				.map(
					([pk, pv]) => `p${pk.replace(/\.0+$/, "")}=${formatScalarValue(pv, k)}`,
				)
				.join(" ");
			if (p) parts.push(`${k}:${p}`);
		} else if (typeof v.min === "number" && typeof v.max === "number") {
			parts.push(`${k}=${formatScalarValue(v.avg ?? v.max, k)}`);
		}
		if (parts.length >= 2) break;
	}
	return parts;
}

function summarizeSubAgg(sub, metricName = "") {
	if (!sub || typeof sub !== "object") return "-";
	if (sub.value_as_string !== undefined) {
		const cst = formatIsoKeyAsCst(sub.value_as_string);
		return escapeMdCell(cst ?? sub.value_as_string, MAX_CELL_CHARS);
	}
	if (sub.value !== undefined) return formatScalarValue(sub.value, metricName);
	if (sub.values && typeof sub.values === "object" && !Array.isArray(sub.values)) {
		const parts = Object.entries(sub.values).map(
			([k, v]) => `p${k.replace(/\.0+$/, "")}=${formatScalarValue(v, metricName)}`,
		);
		return escapeMdCell(parts.join(" "), MAX_CELL_CHARS);
	}
	if (typeof sub.min === "number" && typeof sub.max === "number") {
		const avgPart =
			typeof sub.avg === "number"
				? ` avg=${formatScalarValue(sub.avg, metricName)}`
				: "";
		return escapeMdCell(
			`min=${formatScalarValue(sub.min, metricName)}${avgPart} max=${formatScalarValue(sub.max, metricName)}`,
			MAX_CELL_CHARS,
		);
	}
	if (Array.isArray(sub.buckets)) {
		const top = sub.buckets.slice(0, 4).map((b) => {
			const rawK = b.key_as_string ?? b.key;
			const label = formatIsoKeyAsCst(rawK) ?? rawK;
			const extras = extractNestedBucketMetrics(b);
			return extras.length > 0
				? `${label}(${b.doc_count ?? 0}, ${extras.join(", ")})`
				: `${label}(${b.doc_count ?? 0})`;
		});
		const suffix = sub.buckets.length > 4 ? ` +${sub.buckets.length - 4}` : "";
		return escapeMdCell(`${top.join(", ")}${suffix}`, 180);
	}
	if (sub.buckets && typeof sub.buckets === "object") {
		const entries = Object.entries(sub.buckets);
		const top = entries.slice(0, 4).map(([k, v]) => {
			const label = formatIsoKeyAsCst(k) ?? k;
			const extras = extractNestedBucketMetrics(v);
			return extras.length > 0
				? `${label}(${v?.doc_count ?? 0}, ${extras.join(", ")})`
				: `${label}(${v?.doc_count ?? 0})`;
		});
		const suffix = entries.length > 4 ? ` +${entries.length - 4}` : "";
		return escapeMdCell(`${top.join(", ")}${suffix}`, 180);
	}
	if (typeof sub.doc_count === "number") return String(sub.doc_count);
	return "-";
}

function selectPeakAndBoundaryRows(rows, limit) {
	const selected = new Set();
	// Always keep first and last boundary buckets for baseline orientation.
	if (rows.length > 0) selected.add(0);
	if (rows.length > 1) selected.add(rows.length - 1);

	const ranked = rows
		.map((r, idx) => ({ idx, count: Number(r.count) || 0 }))
		.sort((a, b) => b.count - a.count || a.idx - b.idx);

	for (const item of ranked) {
		if (selected.size >= limit) break;
		selected.add(item.idx);
	}
	// If slots remain (e.g. small edge), include immediate neighbors of top peak.
	if (ranked.length > 0 && selected.size < limit) {
		const topIdx = ranked[0].idx;
		if (topIdx > 0 && selected.size < limit) selected.add(topIdx - 1);
		if (topIdx + 1 < rows.length && selected.size < limit) {
			selected.add(topIdx + 1);
		}
	}
	return Array.from(selected)
		.sort((a, b) => a - b)
		.map((idx) => rows[idx]);
}

function renderBucketTable(aggName, aggObj) {
	const rawBuckets = aggObj.buckets;
	let rows = [];
	if (Array.isArray(rawBuckets)) {
		rows = rawBuckets.map((b) => {
			const rawKey = b?.key_as_string ?? b?.key ?? "-";
			const cst = formatIsoKeyAsCst(rawKey);
			return {
				key: cst ?? rawKey,
				isIsoTime: cst !== null,
				count: b?.doc_count ?? 0,
				raw: b && typeof b === "object" ? b : {},
			};
		});
	} else if (rawBuckets && typeof rawBuckets === "object") {
		rows = Object.entries(rawBuckets).map(([k, v]) => {
			const cst = formatIsoKeyAsCst(k);
			return {
				key: cst ?? k,
				isIsoTime: cst !== null,
				count: v?.doc_count ?? 0,
				raw: v && typeof v === "object" ? v : {},
			};
		});
	}

	const isTimeSeries =
		rows.length > 0 && rows.every((r) => r.isIsoTime);

	const subColSet = new Set();
	for (const row of rows) {
		for (const [k, v] of Object.entries(row.raw)) {
			if (BUCKET_META_KEYS.has(k)) continue;
			if (v && typeof v === "object") {
				subColSet.add(k);
			}
		}
	}
	const subCols = Array.from(subColSet);

	const otherCount =
		typeof aggObj.sum_other_doc_count === "number" &&
		aggObj.sum_other_doc_count > 0
			? `, +${aggObj.sum_other_doc_count} other docs`
			: "";
	const lines = [`#### Agg: ${aggName} (${rows.length} buckets${otherCount})`];
	if (rows.length === 0) {
		lines.push("_No buckets_");
		return lines.join("\n");
	}

	let shown;
	let tailNote = "";
	if (rows.length > MAX_RENDERED_BUCKETS) {
		let total = 0;
		let minVal = Infinity;
		let maxVal = -Infinity;
		let peakKey = rows[0].key;
		for (const r of rows) {
			const c = Number(r.count) || 0;
			total += c;
			if (c < minVal) minVal = c;
			if (c > maxVal) {
				maxVal = c;
				peakKey = r.key;
			}
		}
		const avg = Math.round(total / rows.length);
		lines.push(
			`- Stats (all ${rows.length} buckets): total=${total} | min=${minVal} | avg=${avg} | max=${maxVal} (peak ${peakKey})`,
		);
		if (isTimeSeries) {
			shown = selectPeakAndBoundaryRows(rows, MAX_SUMMARY_TIME_BUCKETS);
			tailNote = `_... showing ${shown.length} peak+boundary buckets of ${rows.length} (full series in spill file)_`;
		} else {
			shown = rows.slice(0, MAX_RENDERED_BUCKETS);
			tailNote = `_... +${rows.length - shown.length} more buckets in spill file_`;
		}
	} else {
		shown = rows;
	}

	const headers = [isTimeSeries ? "CST" : "Key", "Count", ...subCols];
	const aligns = ["---", "---:", ...subCols.map(() => "---")];
	lines.push(`| ${headers.map((h) => escapeMdCell(h, 40)).join(" | ")} |`);
	lines.push(`| ${aligns.join(" | ")} |`);

	for (const row of shown) {
		const cells = [
			escapeMdCell(row.key, MAX_CELL_CHARS),
			formatMetricNumber(row.count),
			...subCols.map((col) => summarizeSubAgg(row.raw[col], col)),
		];
		lines.push(`| ${cells.join(" | ")} |`);
	}
	if (tailNote) {
		lines.push(tailNote);
	}
	return lines.join("\n");
}

export function renderAggregationsMarkdown(aggregations) {
	if (!aggregations || typeof aggregations !== "object") return "";
	const sections = [];
	const scalarMetrics = [];

	const visit = (aggName, aggObj) => {
		if (!aggObj || typeof aggObj !== "object") return;
		if (
			Array.isArray(aggObj.buckets) ||
			(aggObj.buckets && typeof aggObj.buckets === "object")
		) {
			sections.push(renderBucketTable(aggName, aggObj));
			return;
		}
		if (
			aggObj.value !== undefined ||
			aggObj.value_as_string !== undefined ||
			(aggObj.values && typeof aggObj.values === "object") ||
			(typeof aggObj.min === "number" && typeof aggObj.max === "number")
		) {
			scalarMetrics.push([aggName, summarizeSubAgg(aggObj, aggName)]);
			return;
		}
		if (typeof aggObj.doc_count === "number") {
			scalarMetrics.push([`${aggName}.doc_count`, String(aggObj.doc_count)]);
			for (const [subName, subVal] of Object.entries(aggObj)) {
				if (subName === "doc_count" || subName === "meta") continue;
				if (subVal && typeof subVal === "object") {
					visit(`${aggName}.${subName}`, subVal);
				}
			}
		}
	};

	for (const [name, obj] of Object.entries(aggregations)) {
		visit(name, obj);
	}

	if (scalarMetrics.length > 0) {
		const metricLines = [
			"#### Metrics",
			"| Metric | Value |",
			"| --- | ---: |",
			...scalarMetrics.map(
				([k, v]) =>
					`| ${escapeMdCell(k, 60)} | ${escapeMdCell(v, MAX_CELL_CHARS)} |`,
			),
		];
		sections.push(metricLines.join("\n"));
	}

	return sections.join("\n\n");
}

export function stripEsHitMetadata(hit) {
	if (!hit || typeof hit !== "object") return {};
	const src =
		hit._source && typeof hit._source === "object" && !Array.isArray(hit._source)
			? hit._source
			: hit;

	const clean = {};

	// Hoist high-signal nested fields before dropping collector/resource envelopes
	const nestedService =
		src.service?.name ?? src.resource?.service?.name ?? undefined;
	const nestedVersion =
		src.service?.version ?? src.resource?.service?.version ?? undefined;
	const nestedLogLevel =
		src.log && typeof src.log === "object" ? src.log.level : undefined;

	for (const [k, v] of Object.entries(src)) {
		if (STRIPPED_ES_FIELDS.has(k)) continue;
		if (v === undefined || v === null || v === "") continue;
		if ((k === "service" || k === "log") && typeof v === "object") continue;
		clean[k] = v;
	}

	if (nestedService && !clean.service_name) {
		clean.service_name = nestedService;
	}
	if (nestedVersion && !clean.service_version) {
		clean.service_version = nestedVersion;
	}
	if (nestedLogLevel && !clean.level) {
		clean.level = nestedLogLevel;
	}

	return clean;
}

const TRACE_PRIORITY_ATTRS = [
	"action",
	"rpc.method",
	"http.route",
	"http.status_code",
	"db.system",
	"net.peer.name",
	"net.peer.ip",
	"server.address",
	"peer.address",
	"db.instance",
	"db.sql.table",
	"db.statement",
	"app_id",
	"tool_id",
	"client_ip",
	"error",
	"error.message",
];

const TRACE_NOISY_ATTR_RE =
	/^(?:tps\.|topic\.|service\.|tenant\.|telemetry\.|otel\.|host\.|process\.|k8s\.|container\.|uin$|sub_account_uin$)/;

function parseTraceAttributes(rawAttrs) {
	const map = new Map();
	if (Array.isArray(rawAttrs)) {
		for (const item of rawAttrs) {
			if (!item || typeof item !== "object" || typeof item.key !== "string") continue;
			if (item.value === undefined || item.value === null || item.value === "") continue;
			map.set(item.key, String(item.value));
		}
	} else if (rawAttrs && typeof rawAttrs === "object") {
		for (const [k, v] of Object.entries(rawAttrs)) {
			if (v === undefined || v === null || v === "") continue;
			map.set(k, String(v));
		}
	}
	return map;
}

function summarizeTraceAttributes(attrMap) {
	if (attrMap.size === 0) return "";
	const picked = [];
	const used = new Set();
	const pushAttr = (k, v) => {
		const cleanVal = v.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
		const maxLen = k === "db.statement" ? 100 : 48;
		const trimmed =
			cleanVal.length > maxLen ? `${cleanVal.slice(0, maxLen - 3)}...` : cleanVal;
		picked.push(`${k}=${trimmed}`);
		used.add(k);
	};
	for (const key of TRACE_PRIORITY_ATTRS) {
		if (attrMap.has(key)) {
			pushAttr(key, attrMap.get(key));
			if (picked.length >= 5) break;
		}
	}
	if (picked.length < 3) {
		for (const [k, v] of attrMap.entries()) {
			if (used.has(k) || TRACE_NOISY_ATTR_RE.test(k)) continue;
			pushAttr(k, v);
			if (picked.length >= 4) break;
		}
	}
	return picked.join(" ");
}

function formatHitSampleLine(clean) {
	const isTraceSpan = Boolean(clean.spanName || clean.traceID);
	const traceAttrs = isTraceSpan ? parseTraceAttributes(clean.attributes) : new Map();

	const rawTs =
		clean["@timestamp"] ?? clean.timestamp ?? clean.time ?? clean.ts ?? "";
	const ts = isTraceSpan
		? (formatEpochMsAsCst(rawTs) ?? formatIsoKeyAsCst(String(rawTs)) ?? rawTs)
		: rawTs;
	const level =
		clean.level ?? clean.severity_text ?? clean.severity ?? clean.log_level ?? "";
	const svc =
		clean.service_name ??
		clean.serviceName ??
		clean["service.name"] ??
		traceAttrs.get("service.name") ??
		clean.app ??
		"";
	const ver =
		clean.service_version ??
		clean["service.version"] ??
		traceAttrs.get("service.version") ??
		"";
	const reqId =
		clean.request_id ?? clean.requestId ?? traceAttrs.get("request_id") ?? "";
	const instId =
		clean.instance_id ??
		clean.instanceId ??
		clean.sandbox_id ??
		traceAttrs.get("instance_id") ??
		"";
	const traceId = clean.trace_id ?? clean.traceId ?? clean.traceID ?? "";
	const status =
		clean.status_code ??
		clean.http_status ??
		clean.status ??
		clean.err_code ??
		clean.error_code ??
		(clean.errorCode && String(clean.errorCode) !== "0" ? clean.errorCode : "");
	const errVal = clean.error ?? clean.err ?? "";
	const rawMsg =
		clean["@message"] ??
		clean.message ??
		clean.msg ??
		(typeof clean.log === "string" ? clean.log : undefined) ??
		clean.body ??
		clean.content ??
		"";
	const msg = isTraceSpan && clean.spanName && rawMsg === "-" ? "" : rawMsg;

	const tags = [];
	if (ts) tags.push(String(ts));
	if (level) tags.push(String(level));
	if (svc) tags.push(ver ? `${svc}@${ver}` : String(svc));
	if (isTraceSpan && typeof clean.duration === "number") {
		tags.push(formatNsDuration(clean.duration));
	}
	if (status !== "") tags.push(`status=${status}`);
	if (reqId) tags.push(`req=${reqId}`);
	if (instId) tags.push(`inst=${instId}`);
	if (traceId) tags.push(`trace=${traceId}`);

	const prefix = tags.length > 0 ? `[${tags.join(" | ")}] ` : "";
	const bodyParts = [];
	if (isTraceSpan && clean.spanName) {
		bodyParts.push(String(clean.spanName));
		const attrSummary = summarizeTraceAttributes(traceAttrs);
		if (attrSummary) bodyParts.push(attrSummary);
	}
	if (msg) {
		const single = String(msg).replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
		bodyParts.push(
			single.length > MAX_MSG_CHARS
				? `${single.slice(0, MAX_MSG_CHARS - 3)}...`
				: single,
		);
	}
	if (errVal && String(errVal) !== String(msg)) {
		const errStr =
			typeof errVal === "string" ? errVal : JSON.stringify(errVal);
		bodyParts.push(
			`err=${errStr.length > 80 ? `${errStr.slice(0, 77)}...` : errStr}`,
		);
	}

	if (bodyParts.length === 0) {
		const fallback = JSON.stringify(clean);
		bodyParts.push(
			fallback.length > MAX_MSG_CHARS
				? `${fallback.slice(0, MAX_MSG_CHARS - 3)}...`
				: fallback,
		);
	}

	return `- ${prefix}${bodyParts.join(" | ")}`;
}

function renderZhiyanMarkdown({
	indexNameList,
	timeWindow,
	parsed,
	probe = null,
	routingNote = null,
	autoRewroteAggs = false,
	cached = false,
}) {
	const metrics = extractEsSearchMetrics(parsed);
	const totalDisplay =
		metrics.totalHits === null
			? "unknown"
			: `${metrics.totalHits}${metrics.totalRelation === "gte" ? "+" : ""}`;
	const metaParts = [
		`Window: \`${timeWindow.startTime}\` -> \`${timeWindow.endTime}\``,
		`Hits: **${totalDisplay}**`,
	];
	if (autoRewroteAggs) metaParts.push("auto `size:0, raw_json:true`");
	if (cached) metaParts.push("cached: true");

	const blocks = [
		`### Zhiyan Search (${indexNameList.join(", ")})\n- ${metaParts.join(" | ")}`,
	];

	if (routingNote) {
		blocks.push(`> Routing: ${routingNote}`);
	}

	const probeLine = formatZeroHitDiagnosis(probe);
	if (probeLine) {
		blocks.push(probeLine);
	}

	const aggsMd = renderAggregationsMarkdown(metrics.aggregations);
	if (aggsMd) {
		blocks.push(aggsMd);
	}

	if (metrics.hits.length > 0) {
		const shown = metrics.hits.slice(0, MAX_RENDERED_HITS);
		const sampleLines = [
			`#### Samples (${shown.length}/${metrics.hits.length})`,
			...shown.map((hit) => formatHitSampleLine(stripEsHitMetadata(hit))),
		];
		blocks.push(sampleLines.join("\n"));
	}

	return blocks.join("\n\n");
}

function markZhiyanCachedHeader(body) {
	const cleanBody = body.replace(/\n\.\.\.\[truncated\]$/, "");
	const lines = cleanBody.split("\n");
	if (lines.length >= 2 && lines[1].startsWith("- Window:")) {
		lines[1] = `${lines[1]} | cached: true`;
		return lines.join("\n");
	}
	return `${cleanBody}\n- cached: true`;
}

const DEFAULT_LAST_WINDOW = "30m";
const DEFAULT_AROUND_WINDOW_MIN = 15;

function parseDurationMs(raw) {
	if (typeof raw !== "string" && typeof raw !== "number") {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Invalid "last" duration: ${String(raw)}. Expected e.g. "30m", "2h", "90s".`,
			{ tripCircuit: false },
		);
	}
	const trimmed = String(raw).trim();
	const match = trimmed.match(
		/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/i,
	);
	if (!match) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Invalid "last" duration "${trimmed}". Expected e.g. "30m", "2h", "90s", "1d".`,
			{ tripCircuit: false },
		);
	}
	const value = Number(match[1]);
	const unit = match[2].toLowerCase();
	const multiplier = unit.startsWith("s")
		? 1000
		: unit.startsWith("m")
			? 60_000
			: unit.startsWith("h")
				? 3_600_000
				: 86_400_000;
	const ms = Math.round(value * multiplier);
	if (!Number.isFinite(ms) || ms <= 0) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Duration "${trimmed}" must be greater than zero.`,
			{ tripCircuit: false },
		);
	}
	return ms;
}

function assertValidCalendarParts(
	year,
	month,
	day,
	hour,
	minute,
	second,
	label,
	raw,
) {
	const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() + 1 !== month ||
		check.getUTCDate() !== day ||
		check.getUTCHours() !== hour ||
		check.getUTCMinutes() !== minute ||
		check.getUTCSeconds() !== second
	) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Invalid calendar date/time for ${label}: "${raw}".`,
			{ tripCircuit: false },
		);
	}
}

function parseTimestampInput(
	raw,
	label,
	defaultOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
) {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Invalid ${label}: expected non-empty RFC3339 or datetime string.`,
			{ tripCircuit: false },
		);
	}
	const trimmed = raw.trim();
	const match = trimmed.match(
		/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?$/i,
	);
	if (!match) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Invalid ${label} "${trimmed}". Expected RFC3339 (e.g. "2026-12-06T14:30:00+08:00") or "YYYY-MM-DD HH:MM:SS".`,
			{ tripCircuit: false },
		);
	}

	assertValidCalendarParts(
		Number(match[1]),
		Number(match[2]),
		Number(match[3]),
		Number(match[4]),
		Number(match[5]),
		Number(match[6] ?? "0"),
		label,
		trimmed,
	);

	const explicitTz = match[8];
	if (explicitTz && explicitTz.toUpperCase() !== "Z") {
		const tzH = Number(explicitTz.slice(1, 3));
		const tzM = Number(explicitTz.slice(4, 6));
		if (tzH > 23 || tzM > 59) {
			throw new AgsQueryError(
				"INVALID_TIME_WINDOW",
				`Invalid timezone offset in ${label}: "${trimmed}".`,
				{ tripCircuit: false },
			);
		}
	}

	const suffix = explicitTz
		? explicitTz.toUpperCase()
		: formatOffsetSuffix(defaultOffsetMinutes);
	const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? "00"}${match[7] ? `.${match[7]}` : ""}${suffix}`;
	const ms = Date.parse(normalized);
	if (!Number.isFinite(ms)) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Unparseable ${label} timestamp "${trimmed}".`,
			{ tripCircuit: false },
		);
	}
	return { ms, formatted: normalized, hasExplicitTz: Boolean(explicitTz) };
}

export function expandTimeWindow(
	{ start_time, end_time, last, around, window_min } = {},
	{
		now = () => Date.now(),
		defaultLast = DEFAULT_LAST_WINDOW,
		tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
	} = {},
) {
	const hasStart =
		start_time !== undefined && start_time !== null && start_time !== "";
	const hasEnd = end_time !== undefined && end_time !== null && end_time !== "";
	const hasAround = around !== undefined && around !== null && around !== "";
	const hasLast = last !== undefined && last !== null && last !== "";

	let startMs;
	let endMs;
	let anchorMs = null;
	let startTime;
	let endTime;
	let source;

	if (hasStart || hasEnd) {
		if (!hasStart || !hasEnd) {
			throw new AgsQueryError(
				"INVALID_TIME_WINDOW",
				'Both "start_time" and "end_time" must be provided together.',
				{ tripCircuit: false },
			);
		}
		const s = parseTimestampInput(start_time, "start_time", tzOffsetMinutes);
		const e = parseTimestampInput(end_time, "end_time", tzOffsetMinutes);
		startMs = s.ms;
		endMs = e.ms;
		startTime = s.formatted;
		endTime = e.formatted;
		source = "explicit";
	} else if (hasAround) {
		const anchor = parseTimestampInput(around, "around", tzOffsetMinutes);
		const winMin =
			window_min !== undefined && window_min !== null && window_min !== ""
				? Number(window_min)
				: DEFAULT_AROUND_WINDOW_MIN;
		if (!Number.isFinite(winMin) || winMin <= 0) {
			throw new AgsQueryError(
				"INVALID_TIME_WINDOW",
				`Invalid window_min "${String(window_min)}". Expected a positive number of minutes.`,
				{ tripCircuit: false },
			);
		}
		const halfMs = Math.round(winMin * 60_000);
		anchorMs = anchor.ms;
		startMs = anchor.ms - halfMs;
		endMs = anchor.ms + halfMs;
		startTime = formatRfc3339Offset(startMs, tzOffsetMinutes);
		endTime = formatRfc3339Offset(endMs, tzOffsetMinutes);
		source = "around";
	} else {
		const durationMs = parseDurationMs(hasLast ? last : defaultLast);
		endMs = Math.floor(now() / 1000) * 1000;
		startMs = endMs - durationMs;
		startTime = formatRfc3339Offset(startMs, tzOffsetMinutes);
		endTime = formatRfc3339Offset(endMs, tzOffsetMinutes);
		source = hasLast ? "last" : "default";
	}

	const durationMs = endMs - startMs;
	if (durationMs <= 0) {
		throw new AgsQueryError(
			"INVALID_TIME_WINDOW",
			`Invalid time window: start_time (${startTime}) must be strictly earlier than end_time (${endTime}).`,
			{
				details: { start_time: startTime, end_time: endTime },
				tripCircuit: false,
			},
		);
	}

	return {
		startTime,
		endTime,
		startMs,
		endMs,
		anchorMs,
		durationMs,
		source,
	};
}

function parseJsonContent(raw) {
	if (raw === undefined || raw === null || raw === "") return {};
	if (typeof raw === "object" && !Array.isArray(raw)) {
		return structuredClone(raw);
	}
	if (typeof raw !== "string") {
		throw new AgsQueryError(
			"INVALID_ARGS",
			"json_content must be a JSON object string.",
			{ tripCircuit: false },
		);
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("expected a JSON object");
		}
		return parsed;
	} catch (err) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid json_content: ${err instanceof Error ? err.message : String(err)}`,
			{ tripCircuit: false },
		);
	}
}

function validateNonNegativeInt(val, label) {
	const num = Number(val);
	if (!Number.isInteger(num) || num < 0) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid ${label}: ${String(val)}. Expected a non-negative integer.`,
			{ tripCircuit: false },
		);
	}
	return num;
}

const MAX_UNFILTERED_RAW_MS = 15 * 60 * 1000;
const MAX_RAW_SEARCH_MS = 6 * 60 * 60 * 1000;
const MAX_PURE_AGG_MS = 24 * 60 * 60 * 1000;

const TIME_RANGE_FIELDS = new Set([
	"@timestamp",
	"timestamp",
	"time",
	"ts",
	"datetime",
]);

function isWildcardQueryString(str) {
	const trimmed = typeof str === "string" ? str.trim() : "";
	if (!trimmed) return true;
	return /^[*\s:]+$/.test(trimmed);
}

function isUnfilteredEsQuery(queryObj) {
	if (!queryObj || typeof queryObj !== "object" || Array.isArray(queryObj)) {
		return true;
	}
	const keys = Object.keys(queryObj);
	if (keys.length === 0) return true;

	if (keys.length === 1 && keys[0] === "match_all") {
		return true;
	}
	if (
		keys.length === 1 &&
		(keys[0] === "query_string" || keys[0] === "simple_query_string")
	) {
		const inner = queryObj[keys[0]];
		return isWildcardQueryString(inner?.query);
	}
	if (keys.length === 1 && keys[0] === "range") {
		const rangeObj = queryObj.range;
		if (rangeObj && typeof rangeObj === "object") {
			const rangeFields = Object.keys(rangeObj);
			if (
				rangeFields.length > 0 &&
				rangeFields.every((f) => TIME_RANGE_FIELDS.has(f.toLowerCase()))
			) {
				return true;
			}
		}
		return false;
	}
	if (keys.length === 1 && keys[0] === "bool") {
		const boolObj = queryObj.bool;
		if (!boolObj || typeof boolObj !== "object") return true;
		const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
		if (asArray(boolObj.must_not).length > 0) return false;
		const clauses = [
			...asArray(boolObj.must),
			...asArray(boolObj.filter),
			...asArray(boolObj.should),
		];
		if (clauses.length === 0) return true;
		return clauses.every((clause) => isUnfilteredEsQuery(clause));
	}
	return false;
}

function assertQueryWindowWithinLimits({
	timeWindow,
	isPureAgg,
	isUnfiltered,
}) {
	const durationMs = timeWindow.durationMs;
	const durationMin = Math.round((durationMs / 60_000) * 10) / 10;

	if (!isPureAgg && isUnfiltered && durationMs > MAX_UNFILTERED_RAW_MS) {
		throw new AgsQueryError(
			"QUERY_WINDOW_TOO_WIDE",
			`Unfiltered raw log scan (${durationMin}m) exceeds the 15m limit. Add a filter (query/service_name), use a pure aggregation (aggs with size:0), or narrow the window to <=15m.`,
			{
				details: {
					duration_ms: durationMs,
					max_ms: MAX_UNFILTERED_RAW_MS,
					reason: "unfiltered_raw_scan",
				},
				tripCircuit: false,
			},
		);
	}

	if (!isPureAgg && durationMs > MAX_RAW_SEARCH_MS) {
		throw new AgsQueryError(
			"QUERY_WINDOW_TOO_WIDE",
			`Raw log search window (${durationMin}m) exceeds the 6h limit. Narrow the window to <=6h or use a pure aggregation (aggs with size:0, up to 24h).`,
			{
				details: {
					duration_ms: durationMs,
					max_ms: MAX_RAW_SEARCH_MS,
					reason: "raw_search_limit",
				},
				tripCircuit: false,
			},
		);
	}

	if (isPureAgg && durationMs > MAX_PURE_AGG_MS) {
		throw new AgsQueryError(
			"QUERY_WINDOW_TOO_WIDE",
			`Pure aggregation window (${durationMin}m) exceeds the 24h limit. Narrow the window to <=24h.`,
			{
				details: {
					duration_ms: durationMs,
					max_ms: MAX_PURE_AGG_MS,
					reason: "pure_agg_limit",
				},
				tripCircuit: false,
			},
		);
	}
}

function buildZhiyanQuery(args = {}) {
	const esBody = parseJsonContent(args.json_content);
	const hasBodySize = Object.prototype.hasOwnProperty.call(esBody, "size");
	const hasArgSize = args.size !== undefined && args.size !== null;
	const hasExplicitSize = hasArgSize || hasBodySize;

	if (hasBodySize) {
		esBody.size = validateNonNegativeInt(esBody.size, "json_content.size");
	}
	if (hasArgSize) {
		esBody.size = validateNonNegativeInt(args.size, "size");
	}

	const hasAggs = Boolean(
		(esBody.aggs &&
			typeof esBody.aggs === "object" &&
			Object.keys(esBody.aggs).length > 0) ||
			(esBody.aggregations &&
				typeof esBody.aggregations === "object" &&
				Object.keys(esBody.aggregations).length > 0),
	);

	let rawJson;
	let autoRewroteAggs = false;

	if (hasAggs) {
		if (!hasExplicitSize) {
			esBody.size = 0;
			autoRewroteAggs = true;
		}
		rawJson = true;
	} else {
		if (!hasExplicitSize) {
			esBody.size = DEFAULT_SEARCH_SIZE;
		}
		rawJson = args.raw_json === false ? false : true;
	}

	const queryStr = typeof args.query === "string" ? args.query.trim() : "";
	const rawServiceName =
		typeof args.service_name === "string" ? args.service_name.trim() : "";

	const extraClauses = [];
	if (queryStr) {
		extraClauses.push({ query_string: { query: queryStr } });
	}
	if (rawServiceName) {
		extraClauses.push({
			multi_match: {
				query: rawServiceName,
				fields: ["service_name", "service.name", "resource.service.name"],
				type: "phrase",
			},
		});
	}

	if (extraClauses.length > 0) {
		if (esBody.query && typeof esBody.query === "object") {
			esBody.query = {
				bool: {
					must: [esBody.query, ...extraClauses],
				},
			};
		} else if (extraClauses.length === 1) {
			esBody.query = extraClauses[0];
		} else {
			esBody.query = {
				bool: {
					must: extraClauses,
				},
			};
		}
	} else if (!esBody.query || typeof esBody.query !== "object") {
		esBody.query = { match_all: {} };
	}

	const isPureAgg = esBody.size === 0;
	const isUnfiltered = isUnfilteredEsQuery(esBody.query);
	return {
		esBody,
		jsonContent: JSON.stringify(esBody),
		rawJson,
		isPureAgg,
		isUnfiltered,
		hasAggs,
		autoRewroteAggs,
		size: esBody.size,
	};
}

export async function handleZhiyanSearch({ transport, policy, args = {} }) {
	const timeWindow = expandTimeWindow(args);
	const builtQuery = buildZhiyanQuery(args);
	assertQueryWindowWithinLimits({
		timeWindow,
		isPureAgg: builtQuery.isPureAgg,
		isUnfiltered: builtQuery.isUnfiltered,
	});

	const guardArgs = {};
	for (const [k, v] of Object.entries(args)) {
		if (k === "no_cache" || k === "timeout_ms" || v === undefined) continue;
		guardArgs[k] = v;
	}

	const runSearch = async () => {
		const resolved = await resolveZhiyanIndexes({
			region: args.region,
			indexType: args.index_type,
			indexNameList: args.index_name_list,
			source: args.source,
			serviceName: args.service_name,
			transport,
			cacheDir: transport.config.cacheDir,
			timeoutMs: args.timeout_ms,
		});

		const searchParams = {
			index_name_list: resolved.indexNameList,
			start_time: timeWindow.startTime,
			end_time: timeWindow.endTime,
			json_content: builtQuery.jsonContent,
			raw_json: builtQuery.rawJson,
		};

		const rawResult = await transport.callTool(
			"zhiyan",
			"SearchLog",
			searchParams,
			{ timeoutMs: args.timeout_ms },
		);
		const { rawText, parsed } = unwrapUpstreamPayload(rawResult, {
			redact: transport.redact,
			secrets: transport.getSecrets(),
		});
		const upstreamErr = extractZhiyanSearchError(parsed);
		if (upstreamErr) {
			const msg = transport.redact(upstreamErr.message).slice(0, 600);
			throw new AgsQueryError("UPSTREAM_TOOL_ERROR", msg, {
				details: {
					source: "zhiyan",
					tool: "SearchLog",
					upstream_code: upstreamErr.code,
					index: upstreamErr.index ?? resolved.indexNameList[0] ?? null,
				},
				tripCircuit: true,
			});
		}

		const metrics = extractEsSearchMetrics(parsed);
		let probe = null;
		if (metrics.totalHits === 0) {
			if (isExactMatchAllQuery(builtQuery.esBody.query)) {
				probe = { total: 0, relation: "eq" };
			} else {
				try {
					const probeRaw = await transport.callTool(
						"zhiyan",
						"SearchLog",
						{
							index_name_list: resolved.indexNameList,
							start_time: timeWindow.startTime,
							end_time: timeWindow.endTime,
							json_content: JSON.stringify({
								size: 0,
								query: { match_all: {} },
							}),
							raw_json: true,
						},
						{ timeoutMs: args.timeout_ms },
					);
					const probeExtracted = unwrapUpstreamPayload(probeRaw, {
						redact: transport.redact,
						secrets: transport.getSecrets(),
					});
					const probeMetrics = extractEsSearchMetrics(probeExtracted.parsed);
					probe = {
						total: probeMetrics.totalHits,
						relation: probeMetrics.totalRelation,
					};
				} catch (err) {
					probe = {
						error: transport.redact(
							err instanceof Error ? err.message : String(err),
						),
					};
				}
			}
		}

		const markdown = renderZhiyanMarkdown({
			indexNameList: resolved.indexNameList,
			timeWindow,
			parsed,
			probe,
			routingNote: resolved.routingNote,
			autoRewroteAggs: builtQuery.autoRewroteAggs,
			cached: false,
		});
		const compacted = policy.compactMarkdownWithSpill({
			markdown,
			rawContent: rawText,
			prefix: "zhiyan-search",
			spillDir: transport.config.spillDir,
			secrets: transport.getSecrets(),
			budgetBytes: ZHIYAN_OUTPUT_BUDGET_BYTES,
		});
		const footerSuffix = `\n\nFull output: ${compacted.spillPath}`;
		const compactBody = compacted.text.endsWith(footerSuffix)
			? compacted.text.slice(0, -footerSuffix.length)
			: compacted.text;

		// Cache only compact rendered body + spill path (never raw uncompacted ES JSON).
		return {
			text: compacted.text,
			body: compactBody,
			spillPath: compacted.spillPath,
		};
	};

	const { cached, value } = policy
		? await policy.executeWithGuard(
				{
					source: "zhiyan",
					tool: "zhiyan_search",
					args: guardArgs,
					noCache: Boolean(args.no_cache),
				},
				runSearch,
			)
		: { cached: false, value: await runSearch() };

	const finalText = cached
		? fitMarkdownWithFooter({
				markdown: markZhiyanCachedHeader(value.body),
				spillPath: value.spillPath,
				secrets: transport.getSecrets(),
				budgetBytes: ZHIYAN_OUTPUT_BUDGET_BYTES,
			})
		: value.text;

	return {
		rawText: finalText,
		spill_path: value.spillPath,
		cached,
	};
}
