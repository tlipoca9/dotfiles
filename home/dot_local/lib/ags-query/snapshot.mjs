import {
	AgsQueryError,
	CHONGQING_LOG_INDEX,
	DEFAULT_TZ_OFFSET_MINUTES,
	escapeMdCell,
	fitMarkdownWithFooter,
	formatOffsetDate,
	formatOffsetDatetime,
	formatRfc3339Offset,
	parseOffsetToMinutes,
	redactValue,
	resolveRegionMeta,
	truncateUtf8,
	unwrapUpstreamPayload,
} from "./shared.mjs";
import { executeGuardedSql, probeTimezoneCached } from "./sql-gate.mjs";
import {
	expandTimeWindow,
	extractEsSearchMetrics,
	extractZhiyanSearchError,
	formatIsoKeyAsCst,
	renderAggregationsMarkdown,
	resolveZhiyanIndexes,
	stripEsHitMetadata,
} from "./zhiyan.mjs";

const SNAPSHOT_MODES = Object.freeze([
	"create-drop",
	"latency-cpu",
	"gateway-502",
	"trace-id",
]);

const SNAPSHOT_MODE_SET = new Set(SNAPSHOT_MODES);
const SNAPSHOT_OUTPUT_BUDGET_BYTES = 4095;
const VERSION_LOOKBACK_MS = 6 * 60 * 60 * 1000;
const BARAD_DAILY_BASELINE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REGION = "domestic";
const DEFAULT_SERVICE_NAME = "sandhub";
const MAX_HISTOGRAM_ROWS = 8;
const MAX_SAMPLE_ROWS = 6;
const MAX_SQL_ROWS = 10;
const MAX_TRACE_SPANS = 12;
const MAX_CELL_CHARS = 72;
const MAX_SAMPLE_CHARS = 140;

function trimString(val) {
	return typeof val === "string" ? val.trim() : "";
}

function escapeQueryPhrase(val) {
	return String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapeSqlString(val) {
	return String(val)
		.replace(/[\0\r\n]/g, "")
		.replace(/\\/g, "\\\\")
		.replace(/'/g, "''");
}

function normalizeSnapshotArgs(args = {}) {
	const mode = trimString(args.mode);
	if (!mode || !SNAPSHOT_MODE_SET.has(mode)) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid or missing snapshot mode "${String(args.mode ?? "")}". Expected one of: ${SNAPSHOT_MODES.join(", ")}.`,
			{ details: { allowed_modes: SNAPSHOT_MODES }, tripCircuit: false },
		);
	}

	const filters = {
		app_id: trimString(args.app_id) || undefined,
		tool_id: trimString(args.tool_id) || undefined,
		instance_id: trimString(args.instance_id) || undefined,
		request_id: trimString(args.request_id) || undefined,
		trace_id: trimString(args.trace_id) || undefined,
		service_name: trimString(args.service_name) || undefined,
	};

	if (
		mode === "trace-id" &&
		!filters.instance_id &&
		!filters.request_id &&
		!filters.trace_id
	) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			'Snapshot mode "trace-id" requires at least one of: instance_id, request_id, or trace_id.',
			{
				details: {
					mode: "trace-id",
					required_one_of: ["instance_id", "request_id", "trace_id"],
				},
				tripCircuit: false,
			},
		);
	}

	const timeWindow = expandTimeWindow(args, { defaultLast: "30m" });
	const regionInput = trimString(args.region) || DEFAULT_REGION;

	return {
		mode,
		regionInput,
		timeWindow,
		filters,
		targetService: filters.service_name || DEFAULT_SERVICE_NAME,
		noCache: Boolean(args.no_cache),
		timeoutMs: args.timeout_ms,
	};
}

function buildRegionContext(regionInput) {
	const meta = resolveRegionMeta(regionInput);
	if (meta?.kind === "region") {
		const isChongqingOnly = meta.shortCode === "cq";
		return {
			input: regionInput,
			kind: "region",
			displayLabel: `${meta.cloudRegion} (${meta.shortCode})`,
			shortCode: meta.shortCode,
			cloudRegion: meta.cloudRegion,
			regionGroup: meta.group ?? null,
			agsRegionParams: { region: meta.cloudRegion },
			baradRegions: [meta.cloudRegion],
			isChongqingOnly,
			includesChongqing: isChongqingOnly,
			staticLogIndexes: [meta.logIndex],
			staticTraceIndexes: [meta.traceIndex],
			sqlTarget: {
				tool: "execute_sql",
				database: "sandhub",
				region: meta.cloudRegion,
			},
			routingNote: isChongqingOnly
				? `重庆（ap-chongqing）无 CLS 投递，已自动跳过 AGS CLS \`agr\` 入口并路由至智研日志 \`${meta.logIndex}\`。`
				: null,
		};
	}

	if (meta?.kind === "group") {
		const includesChongqing = meta.regions.some((r) => r.shortCode === "cq");
		const regionGroup =
			meta.group === "domestic" || meta.group === "overseas"
				? meta.group
				: null;
		const agsRegionParams = regionGroup ? { region_group: regionGroup } : {};
		const cloudRegions = meta.regions.map((r) => r.cloudRegion);
		return {
			input: regionInput,
			kind: "group",
			displayLabel: meta.group,
			shortCode: null,
			cloudRegion: null,
			regionGroup,
			agsRegionParams,
			baradRegions: regionGroup ? cloudRegions : undefined,
			isChongqingOnly: false,
			includesChongqing,
			staticLogIndexes: meta.regions.map((r) => r.logIndex),
			staticTraceIndexes: meta.regions.map((r) => r.traceIndex),
			sqlTarget: {
				tool: "execute_sql_multi_region",
				database: "sandhub",
				regions: cloudRegions,
			},
			routingNote: includesChongqing
				? `区域组包含重庆（ap-chongqing）：重庆无 CLS \`agr\` 投递，其日志已由智研索引 \`${CHONGQING_LOG_INDEX}\` 覆盖。`
				: null,
		};
	}

	const normalized = regionInput.trim();
	return {
		input: regionInput,
		kind: "dynamic",
		displayLabel: normalized,
		shortCode: null,
		cloudRegion: normalized,
		regionGroup: null,
		agsRegionParams: { region: normalized },
		baradRegions: [normalized],
		isChongqingOnly: false,
		includesChongqing: false,
		staticLogIndexes: null,
		staticTraceIndexes: null,
		sqlTarget: {
			tool: "execute_sql",
			database: "sandhub",
			region: normalized,
		},
		routingNote: null,
	};
}

function extractVersionFromImageName(rawImage) {
	if (typeof rawImage !== "string") return null;
	const trimmed = rawImage.trim();
	if (!trimmed) return null;
	const withoutDigest = trimmed.split("@")[0];
	const lastSlash = withoutDigest.lastIndexOf("/");
	const repoAndTag =
		lastSlash >= 0 ? withoutDigest.slice(lastSlash + 1) : withoutDigest;
	const colonIdx = repoAndTag.lastIndexOf(":");
	if (colonIdx === -1) return null;
	const tag = repoAndTag.slice(colonIdx + 1).trim();
	return tag || null;
}

function extractServiceVersionsFromEs(parsed) {
	const metrics = extractEsSearchMetrics(parsed);
	const versions = [];
	const seen = new Set();
	const addVersion = (v) => {
		if (typeof v !== "string") return;
		const trimmed = v.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		versions.push(trimmed);
	};

	for (const hit of metrics.hits) {
		const clean = stripEsHitMetadata(hit);
		addVersion(clean.service_version);
		addVersion(clean["service.version"]);
		const src = hit?._source ?? hit;
		if (src && typeof src === "object") {
			addVersion(src.service_version);
			addVersion(src.service?.version);
			addVersion(src.resource?.service?.version);
			addVersion(extractVersionFromImageName(src["__TAG__.image_name"]));
			addVersion(extractVersionFromImageName(src.__TAG__?.image_name));
			addVersion(extractVersionFromImageName(src.image_name));
			const textMsg =
				src["@message"] ??
				src.message ??
				src.msg ??
				(typeof src.log === "string" ? src.log : null) ??
				src.content;
			if (typeof textMsg === "string") {
				const m = textMsg.match(
					/\bservice_version[=:\s]+"?([A-Za-z0-9._-]+)"?/,
				);
				if (m) addVersion(m[1]);
			}
		}
	}

	const verAgg =
		metrics.aggregations?.service_version ??
		metrics.aggregations?.by_version ??
		metrics.aggregations?.versions;
	if (Array.isArray(verAgg?.buckets)) {
		for (const b of verAgg.buckets) {
			if (b?.key !== undefined && b?.key !== null) {
				addVersion(String(b.key));
			}
		}
	}

	return versions;
}

function extractServiceVersionsFromLogs(parsed) {
	const items = extractLogItems(parsed);
	const versions = [];
	const seen = new Set();
	const addVersion = (v) => {
		if (typeof v !== "string") return;
		const trimmed = v.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		versions.push(trimmed);
	};

	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const src =
			item._source && typeof item._source === "object" ? item._source : item;
		const fields =
			src.fields && typeof src.fields === "object" && !Array.isArray(src.fields)
				? src.fields
				: item.fields &&
						typeof item.fields === "object" &&
						!Array.isArray(item.fields)
					? item.fields
					: null;
		addVersion(src.service_version);
		addVersion(src["service.version"]);
		addVersion(src.service?.version);
		addVersion(fields?.service_version);
		addVersion(fields?.["service.version"]);
		addVersion(extractVersionFromImageName(fields?.__TAG__?.image_name));
		addVersion(extractVersionFromImageName(fields?.["__TAG__.image_name"]));
		addVersion(extractVersionFromImageName(fields?.image_name));
		addVersion(extractVersionFromImageName(src["__TAG__.image_name"]));
		addVersion(extractVersionFromImageName(src.__TAG__?.image_name));
		addVersion(extractVersionFromImageName(src.tags?.image_name));
		addVersion(extractVersionFromImageName(src.image_name));
		addVersion(extractVersionFromImageName(src.container_image));
		addVersion(extractVersionFromImageName(src.image));
	}

	return versions;
}

function extractLogItems(parsed) {
	if (!parsed || typeof parsed !== "object") return [];
	if (Array.isArray(parsed)) return parsed;
	if (Array.isArray(parsed.logs)) return parsed.logs;
	if (Array.isArray(parsed.hits?.hits)) return parsed.hits.hits;
	if (Array.isArray(parsed.hits)) return parsed.hits;
	if (Array.isArray(parsed.items)) return parsed.items;
	if (Array.isArray(parsed.rows)) return parsed.rows;
	if (Array.isArray(parsed.records)) return parsed.records;
	if (Array.isArray(parsed.data)) return parsed.data;
	return [];
}

function extractHistogramBuckets(parsed) {
	if (!parsed || typeof parsed !== "object") return { total: null, buckets: [] };
	const rawList = Array.isArray(parsed.buckets)
		? parsed.buckets
		: Array.isArray(parsed.histogram)
			? parsed.histogram
			: Array.isArray(parsed.series)
				? parsed.series
				: Array.isArray(parsed.items)
					? parsed.items
					: Array.isArray(parsed.rows)
						? parsed.rows
						: Array.isArray(parsed.data)
							? parsed.data
							: [];

	const buckets = rawList
		.filter((b) => b && typeof b === "object")
		.map((b) => {
			const startMsTime =
				typeof b.start_ms === "number" && Number.isFinite(b.start_ms)
					? formatRfc3339Offset(b.start_ms, DEFAULT_TZ_OFFSET_MINUTES)
					: b.start_ms;
			const rawTime =
				b.time ??
				b.timestamp ??
				b.key_as_string ??
				startMsTime ??
				b.key ??
				b.bucket ??
				b.interval ??
				"-";
			return {
				time: String(rawTime),
				count: Number(b.count ?? b.doc_count ?? b.total ?? b.value ?? 0),
			};
		});

	const explicitTotal =
		typeof parsed.total === "number"
			? parsed.total
			: typeof parsed.total_count === "number"
				? parsed.total_count
				: typeof parsed.count === "number"
					? parsed.count
					: null;
	const computedTotal =
		explicitTotal !== null
			? explicitTotal
			: buckets.length > 0
				? buckets.reduce(
						(acc, b) => acc + (Number.isFinite(b.count) ? b.count : 0),
						0,
					)
				: null;

	return { total: computedTotal, buckets };
}

function assertNoAgsPayloadError(parsed, rawText, tool, redact) {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return;
	}
	const rawCode = parsed.error_code;
	if (
		rawCode === undefined ||
		rawCode === null ||
		rawCode === "" ||
		rawCode === 0 ||
		rawCode === "0"
	) {
		return;
	}
	const errCode = String(rawCode).trim();
	const errMsg =
		parsed.message ?? parsed.error ?? parsed.detail ?? rawText ?? errCode;
	throw new AgsQueryError(errCode, redact(String(errMsg)), {
		details: { source: "ags", tool, error_code: errCode },
		tripCircuit: true,
	});
}

function isAggregatedRegionGroupSource(source) {
	return /^(?:agr|sandcred)(?:$|-)/.test(String(source ?? "").trim());
}

function buildAgsLogParams({
	source,
	regionCtx,
	timeWindow,
	filters = {},
	keyword,
	matchAll = false,
	limit,
	sort,
	intervalMs,
}) {
	const params = {
		source,
		from: timeWindow.startTime,
		to: timeWindow.endTime,
		...regionCtx.agsRegionParams,
	};
	// agr* and sandcred* use aggregate_by_region_group routing on ags-data-query;
	// omitting region_group on a single-region query triggers LOG_SCOPE_REQUIRED.
	if (
		isAggregatedRegionGroupSource(source) &&
		regionCtx.regionGroup &&
		!params.region_group
	) {
		params.region_group = regionCtx.regionGroup;
	}
	if (keyword) {
		params.keyword = keyword;
	}
	if (filters.instance_id) {
		params.instance_id = filters.instance_id;
	}
	if (filters.request_id) {
		params.request_id = filters.request_id;
	}
	if (filters.trace_id) {
		params.trace_id = filters.trace_id;
	}
	const structuredFilters = {};
	if (filters.app_id) structuredFilters.app_id = filters.app_id;
	if (filters.tool_id) structuredFilters.tool_id = filters.tool_id;
	if (Object.keys(structuredFilters).length > 0) {
		params.filters = structuredFilters;
	}
	const hasAnyFilter = Boolean(
		keyword ||
			filters.instance_id ||
			filters.request_id ||
			filters.trace_id ||
			Object.keys(structuredFilters).length > 0,
	);
	if (matchAll && !hasAnyFilter) {
		params.match_all = true;
	}
	if (limit !== undefined) {
		params.limit = limit;
	}
	if (sort !== undefined) {
		params.sort = sort;
	}
	if (intervalMs !== undefined) {
		params.interval_ms = intervalMs;
	}
	return params;
}

function buildFilterClauses(filters) {
	const parts = [];
	if (filters.app_id) parts.push(`app_id:"${escapeQueryPhrase(filters.app_id)}"`);
	if (filters.tool_id) {
		parts.push(`tool_id:"${escapeQueryPhrase(filters.tool_id)}"`);
	}
	if (filters.instance_id) {
		parts.push(`instance_id:"${escapeQueryPhrase(filters.instance_id)}"`);
	}
	if (filters.request_id) {
		parts.push(`request_id:"${escapeQueryPhrase(filters.request_id)}"`);
	}
	if (filters.trace_id) {
		parts.push(`trace_id:"${escapeQueryPhrase(filters.trace_id)}"`);
	}
	return parts;
}

function buildTraceIdMatchClauses(filters) {
	const idClauses = [];
	if (filters.instance_id) {
		const v = escapeQueryPhrase(filters.instance_id);
		idClauses.push(`instance_id:"${v}" OR "${v}"`);
	}
	if (filters.request_id) {
		const v = escapeQueryPhrase(filters.request_id);
		idClauses.push(`request_id:"${v}" OR "${v}"`);
	}
	if (filters.trace_id) {
		const v = escapeQueryPhrase(filters.trace_id);
		idClauses.push(`trace_id:"${v}" OR traceID:"${v}" OR "${v}"`);
	}
	return idClauses.map((c) => `(${c})`).join(" OR ");
}

function buildGateway502ZhiyanBody(targetService, filters) {
	const clauses = [
		`service_name:"${escapeQueryPhrase(targetService)}"`,
		'(status_code:[500 TO 599] OR http_status:[500 TO 599] OR "502" OR "bad gateway" OR "connection reset" OR "connection refused" OR "upstream" OR level:ERROR)',
		...buildFilterClauses(filters),
	];
	return JSON.stringify({
		size: 5,
		query: {
			query_string: {
				query: clauses.join(" AND "),
			},
		},
		aggs: {
			by_minute: {
				date_histogram: {
					field: "@timestamp",
					fixed_interval: "1m",
				},
			},
			by_status: {
				terms: {
					field: "status_code",
					size: 10,
				},
			},
			by_error: {
				terms: {
					field: "error.keyword",
					size: 10,
				},
			},
		},
	});
}

function buildTraceLogsZhiyanBody(filters) {
	return JSON.stringify({
		size: 15,
		query: {
			query_string: {
				query: buildTraceIdMatchClauses(filters),
			},
		},
	});
}

function buildTraceSpansZhiyanBody(traceId) {
	const v = escapeQueryPhrase(traceId);
	return JSON.stringify({
		size: 30,
		sort: [{ startTime: { order: "asc" } }],
		query: {
			query_string: {
				query: `traceID:"${v}" OR trace_id:"${v}"`,
			},
		},
	});
}

function buildTraceInstanceSql(instanceId) {
	return `SELECT instance_id, app_id, tool_id, status, created_at, updated_at, stopped_at FROM sandbox_instances WHERE instance_id = '${escapeSqlString(instanceId)}' LIMIT 5`;
}

function extractDiscoveredTraceId(candidates) {
	for (const parsed of candidates) {
		const esMetrics = extractEsSearchMetrics(parsed);
		const items =
			esMetrics.hits.length > 0 ? esMetrics.hits : extractLogItems(parsed);
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const src =
				item._source && typeof item._source === "object" ? item._source : item;
			const raw =
				src.trace_id ??
				src.traceId ??
				src.traceID ??
				src.tags?.trace_id ??
				src.attributes?.trace_id ??
				src.fields?.trace_id ??
				item.fields?.trace_id;
			if (typeof raw === "string" && raw.trim()) {
				return raw.trim();
			}
		}
	}
	return null;
}

function buildLatencyCpuZhiyanBody(targetService, filters) {
	const baseClauses = [
		`service_name:"${escapeQueryPhrase(targetService)}"`,
		...buildFilterClauses(filters),
	];
	return JSON.stringify({
		size: 0,
		query: {
			query_string: {
				query: baseClauses.join(" AND "),
			},
		},
		aggs: {
			log_volume_1m: {
				date_histogram: {
					field: "@timestamp",
					fixed_interval: "1m",
				},
			},
			slow_calls: {
				filter: {
					query_string: {
						query:
							'((level:warn AND (sql:* OR "GORM slow" OR "slow query")) OR "SLOW SQL" OR "deadline exceeded" OR "Lock wait timeout" OR "i/o timeout" OR duration_ms:>1000 OR latency_ms:>1000)',
					},
				},
				aggs: {
					per_minute: {
						date_histogram: {
							field: "@timestamp",
							fixed_interval: "1m",
						},
					},
					by_file: {
						terms: {
							field: "code_file_path",
							size: 6,
						},
					},
				},
			},
			background_scans: {
				filter: {
					query_string: {
						query:
							'("scan" OR "reconcile" OR "sweep" OR "billing" OR "sync" OR "gc")',
					},
				},
				aggs: {
					per_minute: {
						date_histogram: {
							field: "@timestamp",
							fixed_interval: "1m",
						},
					},
				},
			},
		},
	});
}

function buildCrossServiceSlowSqlZhiyanBody(filters) {
	const clauses = [
		'(level:warn AND (sql:* OR "GORM slow" OR "slow query" OR "SLOW SQL"))',
		...buildFilterClauses(filters),
	];
	return JSON.stringify({
		size: 0,
		query: {
			query_string: {
				query: clauses.join(" AND "),
			},
		},
		aggs: {
			by_service: {
				terms: {
					field: "service_name",
					size: 8,
				},
			},
			by_file: {
				terms: {
					field: "code_file_path",
					size: 6,
				},
			},
		},
	});
}

function buildZhiyanVersionSearchBody(targetService) {
	return JSON.stringify({
		size: 5,
		sort: [{ "@timestamp": { order: "desc" } }],
		query: {
			query_string: {
				query: `service_name:"${escapeQueryPhrase(targetService)}" AND "Telemetry system initialized"`,
			},
		},
	});
}

function buildCreateDropZhiyanBody(targetService, filters, isChongqingOnly) {
	const clauses = [
		`service_name:"${escapeQueryPhrase(targetService)}"`,
		"(level:ERROR OR level:error OR severity_text:ERROR OR err_code:*)",
		...buildFilterClauses(filters),
	];
	return JSON.stringify({
		size: isChongqingOnly ? 8 : 5,
		query: {
			query_string: {
				query: clauses.join(" AND "),
			},
		},
		aggs: {
			by_minute: {
				date_histogram: {
					field: "@timestamp",
					fixed_interval: "1m",
				},
			},
			by_error: {
				terms: {
					field: "error.keyword",
					size: 10,
				},
			},
			by_action: {
				terms: {
					field: "action.keyword",
					size: 10,
				},
			},
		},
	});
}

function buildCreateDropSql(
	filters,
	timeWindow,
	offsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
) {
	const where = [];
	if (filters.app_id) {
		where.push(`app_id = '${escapeSqlString(filters.app_id)}'`);
	}
	if (filters.tool_id) {
		where.push(`tool_id = '${escapeSqlString(filters.tool_id)}'`);
	}
	where.push(
		`created_at >= '${formatOffsetDatetime(timeWindow.startMs, offsetMinutes)}'`,
	);
	where.push(
		`created_at <= '${formatOffsetDatetime(timeWindow.endMs, offsetMinutes)}'`,
	);
	return `SELECT status, COUNT(*) AS cnt FROM sandbox_instances WHERE ${where.join(" AND ")} GROUP BY status`;
}

async function resolveSqlTimezoneOffsetMinutes({
	transport,
	policy,
	sqlTarget,
	timeoutMs,
}) {
	const candidateRegions = sqlTarget.region
		? [sqlTarget.region]
		: Array.isArray(sqlTarget.regions)
			? sqlTarget.regions
			: [];
	for (const region of candidateRegions) {
		const tzInfo = await probeTimezoneCached({
			transport,
			policy,
			database: sqlTarget.database,
			region,
			timeoutMs,
		});
		const minutes = parseOffsetToMinutes(tzInfo?.offset);
		if (minutes !== null) {
			return minutes;
		}
	}
	return DEFAULT_TZ_OFFSET_MINUTES;
}

function formatCompactSampleLine(item) {
	const clean = stripEsHitMetadata(item);
	const fields =
		item?.fields && typeof item.fields === "object" && !Array.isArray(item.fields)
			? item.fields
			: item?._source?.fields &&
					typeof item._source.fields === "object" &&
					!Array.isArray(item._source.fields)
				? item._source.fields
				: null;

	const ts =
		clean["@timestamp"] ??
		clean.timestamp ??
		clean.time ??
		fields?.["@timestamp"] ??
		fields?.timestamp ??
		"";
	const level =
		clean.level ??
		clean.severity_text ??
		fields?.level ??
		fields?.severity_text ??
		"";
	const status =
		clean.status_code ??
		clean.http_status ??
		clean.status ??
		fields?.status_code ??
		fields?.http_status ??
		fields?.status ??
		"";
	const reqId =
		clean.request_id ??
		clean.requestId ??
		fields?.request_id ??
		fields?.requestId ??
		"";
	const instId =
		clean.instance_id ??
		clean.instanceId ??
		fields?.instance_id ??
		fields?.instanceId ??
		"";
	const traceId =
		clean.trace_id ??
		clean.traceId ??
		clean.traceID ??
		fields?.trace_id ??
		fields?.traceId ??
		fields?.traceID ??
		"";
	const msg =
		clean["@message"] ??
		clean.message ??
		clean.msg ??
		(typeof clean.log === "string" ? clean.log : undefined) ??
		clean.body ??
		clean.content ??
		fields?.["@message"] ??
		fields?.message ??
		fields?.msg ??
		(typeof fields?.log === "string" ? fields.log : undefined) ??
		fields?.body ??
		fields?.content ??
		clean.error ??
		fields?.error ??
		"";

	const tags = [];
	if (ts) tags.push(String(ts));
	if (level) tags.push(String(level));
	if (status !== "") tags.push(`status=${status}`);
	if (reqId) tags.push(`req=${reqId}`);
	if (instId) tags.push(`inst=${instId}`);
	if (traceId) tags.push(`trace=${traceId}`);

	const prefix = tags.length > 0 ? `[${tags.join(" | ")}] ` : "";
	const text = msg
		? String(msg).replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim()
		: JSON.stringify(clean);
	const clipped =
		text.length > MAX_SAMPLE_CHARS
			? `${text.slice(0, MAX_SAMPLE_CHARS - 3)}...`
			: text;
	return `- ${prefix}${clipped}`;
}

function renderHistogramSection(title, parsed) {
	const { total, buckets } = extractHistogramBuckets(parsed);
	const lines = [`### ${title}`];
	if (total !== null) {
		lines.push(`- Total: **${total}** (${buckets.length} buckets)`);
	}
	if (buckets.length > 0) {
		const nonZero = buckets.filter((b) => b.count > 0);
		const display = (nonZero.length > 0 ? nonZero : buckets).slice(
			0,
			MAX_HISTOGRAM_ROWS,
		);
		lines.push("| Bucket | Count |");
		lines.push("| --- | ---: |");
		for (const b of display) {
			lines.push(`| ${escapeMdCell(b.time, 32)} | ${b.count} |`);
		}
		if (buckets.length > display.length) {
			lines.push(
				`_... +${buckets.length - display.length} more buckets in spill file_`,
			);
		}
	} else if (total === null) {
		lines.push("_No histogram buckets returned_");
	}
	return lines.join("\n");
}

function renderLogSamplesSection(title, parsed) {
	const items = extractLogItems(parsed);
	const lines = [
		`### ${title} (${items.length} sample${items.length === 1 ? "" : "s"})`,
	];
	if (items.length === 0) {
		lines.push("_No matching log samples_");
		return lines.join("\n");
	}
	const shown = items.slice(0, MAX_SAMPLE_ROWS);
	for (const item of shown) {
		lines.push(formatCompactSampleLine(item));
	}
	if (items.length > shown.length) {
		lines.push(
			`_... +${items.length - shown.length} more samples in spill file_`,
		);
	}
	return lines.join("\n");
}

function shortSourcePath(rawPath) {
	if (typeof rawPath !== "string") return String(rawPath ?? "-");
	return rawPath
		.replace(/^\/data\/orange-ci\/workspace\//, "")
		.replace(/^\/go\/pkg\/mod\//, "pkg/");
}

function renderLatencyCpuWavesSection(title, parsed, { anchorMs = null } = {}) {
	const metrics = extractEsSearchMetrics(parsed);
	const aggs = metrics.aggregations;
	const volBuckets = Array.isArray(aggs?.log_volume_1m?.buckets)
		? aggs.log_volume_1m.buckets
		: null;
	const slowBuckets = Array.isArray(aggs?.slow_calls?.per_minute?.buckets)
		? aggs.slow_calls.per_minute.buckets
		: null;
	const bgBuckets = Array.isArray(aggs?.background_scans?.per_minute?.buckets)
		? aggs.background_scans.per_minute.buckets
		: null;

	if (!volBuckets && !slowBuckets && !bgBuckets) {
		return renderZhiyanSection(title, parsed);
	}

	const byKey = new Map();
	const ensureRow = (b) => {
		const rawKey = String(b?.key_as_string ?? b?.key ?? "");
		const parsedMs =
			typeof b?.key === "number" && Number.isFinite(b.key)
				? b.key
				: Date.parse(rawKey);
		const mapKey = Number.isFinite(parsedMs) ? String(parsedMs) : rawKey;
		if (!byKey.has(mapKey)) {
			byKey.set(mapKey, {
				ms: Number.isFinite(parsedMs) ? parsedMs : null,
				label: formatIsoKeyAsCst(rawKey) ?? rawKey,
				vol: 0,
				slow: 0,
				bg: 0,
			});
		}
		return byKey.get(mapKey);
	};

	for (const b of volBuckets ?? []) {
		ensureRow(b).vol = Number(b?.doc_count ?? 0);
	}
	for (const b of slowBuckets ?? []) {
		ensureRow(b).slow = Number(b?.doc_count ?? 0);
	}
	for (const b of bgBuckets ?? []) {
		ensureRow(b).bg = Number(b?.doc_count ?? 0);
	}

	const rows = Array.from(byKey.values()).sort((a, b) => {
		if (a.ms !== null && b.ms !== null) return a.ms - b.ms;
		return a.label.localeCompare(b.label);
	});

	const totalDisplay =
		metrics.totalHits === null
			? "unknown"
			: `${metrics.totalHits}${metrics.totalRelation === "gte" ? "+" : ""}`;
	const slowTotal =
		typeof aggs?.slow_calls?.doc_count === "number"
			? aggs.slow_calls.doc_count
			: rows.reduce((s, r) => s + r.slow, 0);
	const bgTotal =
		typeof aggs?.background_scans?.doc_count === "number"
			? aggs.background_scans.doc_count
			: rows.reduce((s, r) => s + r.bg, 0);

	const peakOf = (field) => {
		let best = rows[0] ?? null;
		for (const r of rows) {
			if (!best || r[field] > best[field]) best = r;
		}
		return best;
	};

	const lines = [
		`### ${title}`,
		`- Hits: **${totalDisplay}** | slow_calls: **${slowTotal}** | background_scans: **${bgTotal}** (${rows.length} mins, CST +08:00)`,
	];

	if (rows.length > 0) {
		const pSlow = peakOf("slow");
		const pVol = peakOf("vol");
		const pBg = peakOf("bg");
		lines.push(
			`- Peaks: slow_calls **${pSlow.slow}** @ ${pSlow.label} | log_volume **${pVol.vol}** @ ${pVol.label} | bg_scans **${pBg.bg}** @ ${pBg.label}`,
		);

		const MAX_MERGED_ROWS = 14;
		let shown = rows;
		let clipped = false;
		if (rows.length > MAX_MERGED_ROWS) {
			clipped = true;
			const picked = new Set([0, rows.length - 1]);
			// Anchor-centered slice (+/- 2m around `around` timestamp)
			if (anchorMs !== null) {
				let nearestIdx = 0;
				let bestDiff = Infinity;
				for (let i = 0; i < rows.length; i++) {
					if (rows[i].ms === null) continue;
					const diff = Math.abs(rows[i].ms - anchorMs);
					if (diff < bestDiff) {
						bestDiff = diff;
						nearestIdx = i;
					}
				}
				for (
					let i = Math.max(0, nearestIdx - 2);
					i <= Math.min(rows.length - 1, nearestIdx + 2);
					i++
				) {
					picked.add(i);
				}
			}
			// Top slow_calls peaks
			const bySlow = rows
				.map((r, idx) => ({ idx, val: r.slow }))
				.sort((a, b) => b.val - a.val || a.idx - b.idx);
			for (const item of bySlow) {
				if (picked.size >= MAX_MERGED_ROWS - 1) break;
				picked.add(item.idx);
			}
			// Top log_volume peak
			const byVol = rows
				.map((r, idx) => ({ idx, val: r.vol }))
				.sort((a, b) => b.val - a.val || a.idx - b.idx);
			for (const item of byVol) {
				if (picked.size >= MAX_MERGED_ROWS) break;
				picked.add(item.idx);
			}
			shown = Array.from(picked)
				.sort((a, b) => a - b)
				.map((idx) => rows[idx]);
		}

		lines.push("| CST | log_volume | slow_calls | background_scans |");
		lines.push("| --- | ---: | ---: | ---: |");
		for (const r of shown) {
			lines.push(
				`| ${escapeMdCell(r.label, 24)} | ${r.vol} | ${r.slow} | ${r.bg} |`,
			);
		}
		if (clipped) {
			lines.push(
				`_... showing ${shown.length} anchor+peak mins of ${rows.length} (full 1m series in spill file)_`,
			);
		}
	}

	const fileBuckets = Array.isArray(aggs?.slow_calls?.by_file?.buckets)
		? aggs.slow_calls.by_file.buckets
		: [];
	if (fileBuckets.length > 0) {
		const summary = fileBuckets
			.slice(0, 6)
			.map((b) => `${escapeMdCell(shortSourcePath(b.key), 56)} (${b.doc_count})`)
			.join("; ");
		lines.push(`- Slow top files: ${summary}`);
	}

	return lines.join("\n");
}

function renderCrossServiceSlowSqlSection(title, parsed) {
	const metrics = extractEsSearchMetrics(parsed);
	const totalDisplay =
		metrics.totalHits === null
			? "unknown"
			: `${metrics.totalHits}${metrics.totalRelation === "gte" ? "+" : ""}`;
	const lines = [`### ${title} (hits: **${totalDisplay}**)`];
	const svcBuckets = Array.isArray(metrics.aggregations?.by_service?.buckets)
		? metrics.aggregations.by_service.buckets
		: [];
	if (svcBuckets.length > 0) {
		lines.push(
			`- By service: ${svcBuckets
				.slice(0, 8)
				.map((b) => `\`${escapeMdCell(b.key, 32)}\` (${b.doc_count})`)
				.join(", ")}`,
		);
	}
	const fileBuckets = Array.isArray(metrics.aggregations?.by_file?.buckets)
		? metrics.aggregations.by_file.buckets
		: [];
	if (fileBuckets.length > 0) {
		lines.push(
			`- Top files: ${fileBuckets
				.slice(0, 6)
				.map((b) => `${escapeMdCell(shortSourcePath(b.key), 56)} (${b.doc_count})`)
				.join("; ")}`,
		);
	}
	if (svcBuckets.length === 0 && fileBuckets.length === 0) {
		lines.push("_No slow SQL warn logs matched in window_");
	}
	return lines.join("\n");
}

function renderZhiyanSection(title, parsed) {
	const metrics = extractEsSearchMetrics(parsed);
	const totalDisplay =
		metrics.totalHits === null
			? "unknown"
			: `${metrics.totalHits}${metrics.totalRelation === "gte" ? "+" : ""}`;
	const parts = [`### ${title}\n- Hits: **${totalDisplay}**`];
	const aggsMd = renderAggregationsMarkdown(metrics.aggregations);
	if (aggsMd) {
		parts.push(aggsMd);
	}
	if (metrics.hits.length > 0) {
		const shown = metrics.hits.slice(0, MAX_SAMPLE_ROWS);
		parts.push(shown.map((hit) => formatCompactSampleLine(hit)).join("\n"));
	}
	return parts.join("\n\n");
}

function renderBaradMetricsSection(title, parsed) {
	const lines = [`### ${title}`];
	const items = Array.isArray(parsed?.metrics)
		? parsed.metrics
		: Array.isArray(parsed?.series)
			? parsed.series
			: Array.isArray(parsed?.items)
				? parsed.items
				: Array.isArray(parsed?.rows)
					? parsed.rows
					: Array.isArray(parsed?.data)
						? parsed.data
						: [];

	if (items.length > 0) {
		lines.push("| Metric | Min | Avg | Max | Latest |");
		lines.push("| --- | ---: | ---: | ---: | ---: |");
		for (const item of items.slice(0, 8)) {
			if (!item || typeof item !== "object") continue;
			const name = item.name ?? item.metric ?? item.metric_name ?? "metric";
			const unit = item.unit ? ` (${item.unit})` : "";
			let min = item.min;
			let avg = item.avg;
			let max = item.max;
			let latest = item.latest ?? item.value;
			const pts = Array.isArray(item.datapoints)
				? item.datapoints
				: Array.isArray(item.values)
					? item.values
					: null;
			if (pts && pts.length > 0 && min === undefined && max === undefined) {
				const nums = pts
					.map((p) => Number(typeof p === "object" ? (p?.value ?? p?.v) : p))
					.filter((n) => Number.isFinite(n));
				if (nums.length > 0) {
					min = Math.min(...nums);
					max = Math.max(...nums);
					avg =
						Math.round(
							(nums.reduce((a, b) => a + b, 0) / nums.length) * 100,
						) / 100;
					latest = nums[nums.length - 1];
				}
			}
			lines.push(
				`| ${escapeMdCell(`${name}${unit}`, 40)} | ${escapeMdCell(min ?? "-", 16)} | ${escapeMdCell(avg ?? "-", 16)} | ${escapeMdCell(max ?? "-", 16)} | ${escapeMdCell(latest ?? "-", 16)} |`,
			);
		}
		return lines.join("\n");
	}

	if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
		lines.push(`- ${escapeMdCell(JSON.stringify(parsed), 240)}`);
		return lines.join("\n");
	}
	lines.push("_No Barad metrics returned_");
	return lines.join("\n");
}

function renderStartupVersionsSection(title, parsed) {
	const metrics = extractEsSearchMetrics(parsed);
	const lines = [
		`### ${title} (${metrics.hits.length} record${metrics.hits.length === 1 ? "" : "s"})`,
	];
	if (metrics.hits.length === 0) {
		lines.push("_No startup version events in lookback window_");
		return lines.join("\n");
	}
	lines.push("| Timestamp | Service | Version |");
	lines.push("| --- | --- | --- |");
	for (const hit of metrics.hits.slice(0, 6)) {
		const clean = stripEsHitMetadata(hit);
		const ts = clean["@timestamp"] ?? clean.timestamp ?? clean.time ?? "-";
		const svc = clean.service_name ?? clean["service.name"] ?? "-";
		const ver = clean.service_version ?? clean["service.version"] ?? "-";
		lines.push(
			`| ${escapeMdCell(ts, 32)} | ${escapeMdCell(svc, 24)} | ${escapeMdCell(ver, 32)} |`,
		);
	}
	return lines.join("\n");
}

function formatMicrosDuration(us) {
	if (us >= 1_000_000) {
		return `${Math.round((us / 1_000_000) * 100) / 100}s`;
	}
	if (us >= 1000) {
		return `${Math.round((us / 1000) * 10) / 10}ms`;
	}
	return `${us}us`;
}

function formatSpanDuration(src) {
	if (typeof src.duration_ms === "number") return `${src.duration_ms}ms`;
	if (typeof src.durationMs === "number") return `${src.durationMs}ms`;
	if (typeof src.duration_us === "number") {
		return formatMicrosDuration(src.duration_us);
	}
	if (typeof src.duration === "number") {
		return formatMicrosDuration(src.duration);
	}
	if (typeof src.duration === "string" && src.duration.trim()) {
		return src.duration.trim();
	}
	return "-";
}

function renderTraceSpansSection(
	title,
	parsed,
	{ discoveredTraceId = null } = {},
) {
	const metrics = extractEsSearchMetrics(parsed);
	const totalDisplay =
		metrics.totalHits === null
			? String(metrics.hits.length)
			: `${metrics.totalHits}${metrics.totalRelation === "gte" ? "+" : ""}`;
	const lines = [`### ${title}`];
	const meta = [`Spans: **${totalDisplay}**`];
	if (discoveredTraceId) {
		meta.push(`resolved trace_id: \`${discoveredTraceId}\` (via logs)`);
	}
	lines.push(`- ${meta.join(" | ")}`);
	if (metrics.hits.length === 0) {
		lines.push("_No trace spans returned_");
		return lines.join("\n");
	}
	lines.push("| Service | Span | Duration | Status |");
	lines.push("| --- | --- | ---: | --- |");
	const shown = metrics.hits.slice(0, MAX_TRACE_SPANS);
	for (const hit of shown) {
		const src =
			hit?._source && typeof hit._source === "object" ? hit._source : hit;
		const svc =
			src?.serviceName ?? src?.service_name ?? src?.process?.serviceName ?? "-";
		const span = src?.spanName ?? src?.operationName ?? src?.span_name ?? "-";
		const dur = formatSpanDuration(src ?? {});
		const statusVal = src?.error
			? `${src.status ?? "ERROR"}: ${src.error}`
			: (src?.status ?? src?.statusCode ?? "OK");
		lines.push(
			`| ${escapeMdCell(svc, 24)} | ${escapeMdCell(span, 36)} | ${escapeMdCell(dur, 14)} | ${escapeMdCell(statusVal, 36)} |`,
		);
	}
	if (metrics.hits.length > shown.length) {
		lines.push(
			`_... +${metrics.hits.length - shown.length} more spans in spill file_`,
		);
	}
	return lines.join("\n");
}

function collectSqlRowsAndColumns(parsed) {
	if (Array.isArray(parsed?.rows)) {
		const cols =
			Array.isArray(parsed.columns) && parsed.columns.length > 0
				? parsed.columns
				: parsed.rows.length > 0 && typeof parsed.rows[0] === "object"
					? Object.keys(parsed.rows[0])
					: [];
		return { columns: cols, rows: parsed.rows };
	}

	if (Array.isArray(parsed?.results)) {
		const combinedRows = [];
		const colSet = new Set(["region"]);
		for (const entry of parsed.results) {
			if (!entry || typeof entry !== "object") continue;
			const region = entry.region ?? "unknown";
			const inner =
				entry.result && typeof entry.result === "object" ? entry.result : entry;
			const regionRows = Array.isArray(inner.rows)
				? inner.rows
				: Array.isArray(entry.rows)
					? entry.rows
					: [];
			if (Array.isArray(inner.columns)) {
				for (const c of inner.columns) colSet.add(String(c));
			}
			for (const r of regionRows) {
				if (!r || typeof r !== "object") continue;
				for (const k of Object.keys(r)) colSet.add(k);
				combinedRows.push({ region, ...r });
			}
		}
		return { columns: Array.from(colSet), rows: combinedRows };
	}

	if (
		parsed?.results &&
		typeof parsed.results === "object" &&
		!Array.isArray(parsed.results)
	) {
		const combinedRows = [];
		const colSet = new Set(["region"]);
		for (const [region, regionData] of Object.entries(parsed.results)) {
			const regionRows = Array.isArray(regionData?.rows)
				? regionData.rows
				: Array.isArray(regionData)
					? regionData
					: [];
			for (const r of regionRows) {
				if (!r || typeof r !== "object") continue;
				for (const k of Object.keys(r)) colSet.add(k);
				combinedRows.push({ region, ...r });
			}
		}
		return { columns: Array.from(colSet), rows: combinedRows };
	}

	return { columns: [], rows: [] };
}

function renderSqlSection(title, parsed) {
	const lines = [`### ${title}`];
	const { columns, rows } = collectSqlRowsAndColumns(parsed);
	if (parsed?.timezone?.offset) {
		lines.push(
			`- DB TZ: \`${parsed.timezone.offset}\` (db_now: \`${parsed.timezone.db_now ?? "unknown"}\`)`,
		);
	} else if (
		Array.isArray(parsed?.executed_regions) &&
		parsed.executed_regions.length > 0
	) {
		lines.push(`- Executed regions: ${parsed.executed_regions.join(", ")}`);
	}
	if (rows.length > 0 && columns.length > 0) {
		lines.push(`| ${columns.map((c) => escapeMdCell(c, 32)).join(" | ")} |`);
		lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
		const shown = rows.slice(0, MAX_SQL_ROWS);
		for (const row of shown) {
			lines.push(
				`| ${columns.map((c) => escapeMdCell(row?.[c], 48)).join(" | ")} |`,
			);
		}
		if (rows.length > shown.length) {
			lines.push(
				`_... +${rows.length - shown.length} more rows in spill file_`,
			);
		}
	} else {
		lines.push("_0 rows returned_");
	}
	if (Array.isArray(parsed?.warnings)) {
		for (const w of parsed.warnings) {
			lines.push(`> ${w}`);
		}
	}
	if (Array.isArray(parsed?.partition_notes)) {
		for (const n of parsed.partition_notes) {
			lines.push(`> ${n}`);
		}
	}
	return lines.join("\n");
}

function renderVersionHeaderLine({
	versionInfo,
	mode,
	regionCtx,
	cached = false,
}) {
	let versionDisplay;
	if (versionInfo.versions.length > 0) {
		versionDisplay = `${versionInfo.versions.join(", ")} (${versionInfo.source})`;
	} else if (versionInfo.probeError) {
		versionDisplay = `unknown (probe failed: ${escapeMdCell(versionInfo.probeError, 48)})`;
	} else {
		versionDisplay = "unknown (not observed in window)";
	}
	const parts = [
		`service_version: ${versionDisplay}`,
		`mode: ${mode}`,
		`region: ${regionCtx.displayLabel}`,
	];
	if (cached) parts.push("cached: true");
	return parts.join(" | ");
}

function trimSectionToBudget(markdown, budgetBytes) {
	if (Buffer.byteLength(markdown, "utf8") <= budgetBytes) {
		return markdown;
	}
	const marker = "\n_...(truncated; see spill file)_";
	const markerBytes = Buffer.byteLength(marker, "utf8");
	const allowed = Math.max(0, budgetBytes - markerBytes);
	if (allowed <= 0) {
		return truncateUtf8(markdown, budgetBytes);
	}
	const lines = markdown.split("\n");
	const kept = [];
	let used = 0;
	for (const line of lines) {
		const sep = kept.length > 0 ? 1 : 0;
		const lineBytes = Buffer.byteLength(line, "utf8");
		if (used + sep + lineBytes <= allowed) {
			kept.push(line);
			used += sep + lineBytes;
		} else {
			if (kept.length === 0) {
				kept.push(truncateUtf8(line, allowed));
			}
			break;
		}
	}
	return `${kept.join("\n")}${marker}`;
}

function balanceSectionsToBudget(sectionTexts, totalBudgetBytes) {
	if (sectionTexts.length === 0) return [];
	const sepBytes = 2 * (sectionTexts.length - 1);
	const rawSizes = sectionTexts.map((t) => Buffer.byteLength(t, "utf8"));
	const totalRaw = rawSizes.reduce((a, b) => a + b, 0) + sepBytes;
	if (totalRaw <= totalBudgetBytes) {
		return sectionTexts;
	}

	const available = Math.max(0, totalBudgetBytes - sepBytes);
	const caps = new Array(sectionTexts.length).fill(0);
	const remainingIdx = new Set(sectionTexts.map((_, i) => i));
	let remainingBudget = available;

	// Water-filling allocation: small sections keep full size, surplus feeds larger sections.
	while (remainingIdx.size > 0) {
		const share = Math.floor(remainingBudget / remainingIdx.size);
		let anyFit = false;
		for (const idx of Array.from(remainingIdx)) {
			if (rawSizes[idx] <= share) {
				caps[idx] = rawSizes[idx];
				remainingBudget -= rawSizes[idx];
				remainingIdx.delete(idx);
				anyFit = true;
			}
		}
		if (!anyFit) {
			const fairShare = Math.floor(remainingBudget / remainingIdx.size);
			let extra = remainingBudget - fairShare * remainingIdx.size;
			for (const idx of remainingIdx) {
				caps[idx] = fairShare + (extra > 0 ? 1 : 0);
				if (extra > 0) extra -= 1;
			}
			break;
		}
	}

	return sectionTexts.map((text, i) => trimSectionToBudget(text, caps[i]));
}

function renderSnapshotMarkdown({
	mode,
	regionCtx,
	timeWindow,
	filters,
	versionInfo,
	failedSources,
	sections,
	cached = false,
	maxBodyBytes = SNAPSHOT_OUTPUT_BUDGET_BYTES - 180,
}) {
	const line1 = renderVersionHeaderLine({
		versionInfo,
		mode,
		regionCtx,
		cached,
	});

	const filterSummary = Object.entries(filters)
		.filter(([, v]) => Boolean(v))
		.map(([k, v]) => `${k}=${v}`)
		.join(", ");
	const metaLine = `- Window: \`${timeWindow.startTime}\` -> \`${timeWindow.endTime}\`${filterSummary ? ` | Filters: ${filterSummary}` : ""}`;

	const prefixBlocks = [`${line1}\n${metaLine}`];

	if (regionCtx.routingNote) {
		prefixBlocks.push(`> Routing: ${regionCtx.routingNote}`);
	}

	if (failedSources.length > 0) {
		const failLines = [
			`## Failed / Timed-Out Sources (${failedSources.length})`,
			...failedSources.map(
				(f) =>
					`- **${f.label}** (${f.source}:${f.tool}) — \`${f.code}\`: ${escapeMdCell(f.message, 120)}`,
			),
		];
		prefixBlocks.push(failLines.join("\n"));
	}

	const sectionTexts = sections
		.map((s) => s.markdown)
		.filter((md) => typeof md === "string" && md.length > 0);
	if (sectionTexts.length === 0) {
		return prefixBlocks.join("\n\n");
	}

	const prefixStr = prefixBlocks.join("\n\n");
	const prefixBytes = Buffer.byteLength(prefixStr, "utf8");
	const sectionBudget = Math.max(0, maxBodyBytes - prefixBytes - 2);
	if (sectionBudget < 64) {
		return prefixStr;
	}
	const balancedSections = balanceSectionsToBudget(sectionTexts, sectionBudget);
	return [prefixStr, ...balancedSections].join("\n\n");
}

function markSnapshotCachedHeader(body) {
	const cleanBody = body.replace(/\n\.\.\.\[truncated\]$/, "");
	const lines = cleanBody.split("\n");
	if (lines.length >= 1 && lines[0].startsWith("service_version:")) {
		lines[0] = `${lines[0]} | cached: true`;
		return lines.join("\n");
	}
	return `${cleanBody}\n- cached: true`;
}

export async function handleSnapshot({ transport, policy, args = {} }) {
	const normalized = normalizeSnapshotArgs(args);
	const {
		mode,
		regionInput,
		timeWindow,
		filters,
		targetService,
		noCache,
		timeoutMs,
	} = normalized;
	const regionCtx = buildRegionContext(regionInput);

	const guardArgs = {};
	for (const [k, v] of Object.entries(args)) {
		if (k === "no_cache" || k === "timeout_ms" || v === undefined) continue;
		guardArgs[k] = v;
	}

	const runSnapshot = async () => {
		const indexPromises = new Map();
		const getZhiyanIndexes = (indexType = "log") => {
			if (indexType === "log" && regionCtx.staticLogIndexes) {
				return Promise.resolve(regionCtx.staticLogIndexes);
			}
			if (indexType === "trace" && regionCtx.staticTraceIndexes) {
				return Promise.resolve(regionCtx.staticTraceIndexes);
			}
			if (!indexPromises.has(indexType)) {
				indexPromises.set(
					indexType,
					resolveZhiyanIndexes({
						region: regionInput,
						indexType,
						transport,
						cacheDir: transport.config.cacheDir,
						timeoutMs,
					}).then((res) => res.indexNameList),
				);
			}
			return indexPromises.get(indexType);
		};

		const callAgsTool = async (tool, toolArgs) => {
			const raw = await transport.callTool("ags", tool, toolArgs, {
				timeoutMs,
			});
			const extracted = unwrapUpstreamPayload(raw, {
				redact: transport.redact,
				secrets: transport.getSecrets(),
			});
			assertNoAgsPayloadError(
				extracted.parsed,
				extracted.rawText,
				tool,
				transport.redact,
			);
			return extracted;
		};

		const callZhiyanSearch = async ({
			indexType = "log",
			startTime,
			endTime,
			jsonContent,
		}) => {
			const indexNameList = await getZhiyanIndexes(indexType);
			const raw = await transport.callTool(
				"zhiyan",
				"SearchLog",
				{
					index_name_list: indexNameList,
					start_time: startTime,
					end_time: endTime,
					json_content: jsonContent,
					raw_json: true,
				},
				{ timeoutMs },
			);
			const extracted = unwrapUpstreamPayload(raw, {
				redact: transport.redact,
				secrets: transport.getSecrets(),
			});
			const zyErr = extractZhiyanSearchError(extracted.parsed);
			if (zyErr) {
				throw new AgsQueryError(
					"UPSTREAM_TOOL_ERROR",
					transport.redact(zyErr.message).slice(0, 600),
					{
						details: {
							source: "zhiyan",
							tool: "SearchLog",
							upstream_code: zyErr.code,
							index: zyErr.index ?? indexNameList[0] ?? null,
						},
						tripCircuit: true,
					},
				);
			}
			return extracted;
		};

		const callGuardedSql = async (sql) => {
			const sqlTarget = regionCtx.sqlTarget;
			const parsed = await executeGuardedSql({
				transport,
				policy,
				tool: sqlTarget.tool,
				args: {
					database: sqlTarget.database,
					...(sqlTarget.region ? { region: sqlTarget.region } : {}),
					...(sqlTarget.regions ? { regions: sqlTarget.regions } : {}),
					sql,
				},
				mode: "mcp",
				allowFullScan: false,
				timeoutMs,
			});
			assertNoAgsPayloadError(
				parsed,
				typeof parsed === "string" ? parsed : JSON.stringify(parsed),
				sqlTarget.tool,
				transport.redact,
			);
			return { parsed };
		};

		const versionStartTime = formatRfc3339Offset(
			Math.min(timeWindow.startMs, timeWindow.endMs - VERSION_LOOKBACK_MS),
			DEFAULT_TZ_OFFSET_MINUTES,
		);

		const tasks = [
			{
				id: "zhiyan_version",
				label: "Zhiyan service_version probe",
				source: "zhiyan",
				tool: "SearchLog",
				kind: "version",
				run: () =>
					callZhiyanSearch({
						indexType: "log",
						startTime: versionStartTime,
						endTime: timeWindow.endTime,
						jsonContent: buildZhiyanVersionSearchBody(targetService),
					}),
			},
		];

		if (mode === "create-drop") {
			if (!regionCtx.isChongqingOnly) {
				tasks.push(
					{
						id: "ags_agr_error_histogram",
						label: "AGS agr Error Histogram",
						source: "ags",
						tool: "query_log_histogram",
						kind: "histogram",
						run: () =>
							callAgsTool(
								"query_log_histogram",
								buildAgsLogParams({
									source: "agr",
									regionCtx,
									timeWindow,
									filters,
									keyword: "ERROR",
								}),
							),
					},
					{
						id: "ags_agr_error_samples",
						label: "AGS agr Error Samples",
						source: "ags",
						agsSource: "agr",
						tool: "search_logs",
						kind: "samples",
						run: () =>
							callAgsTool(
								"search_logs",
								buildAgsLogParams({
									source: "agr",
									regionCtx,
									timeWindow,
									filters,
									keyword: "ERROR",
									limit: 10,
								}),
							),
					},
				);
			}

			tasks.push({
				id: "zhiyan_sandhub_errors",
				label: `Zhiyan ${targetService} Error Aggs`,
				source: "zhiyan",
				tool: "SearchLog",
				kind: "zhiyan",
				run: () =>
					callZhiyanSearch({
						indexType: "log",
						startTime: timeWindow.startTime,
						endTime: timeWindow.endTime,
						jsonContent: buildCreateDropZhiyanBody(
							targetService,
							filters,
							regionCtx.isChongqingOnly,
						),
					}),
			});

			if (filters.app_id || filters.tool_id) {
				tasks.push({
					id: "sandhub_instance_status_sql",
					label: "SandHub Instance Status (SQL)",
					source: "ags",
					tool: regionCtx.sqlTarget.tool,
					kind: "sql",
					run: async () => {
						const offsetMin = await resolveSqlTimezoneOffsetMinutes({
							transport,
							policy,
							sqlTarget: regionCtx.sqlTarget,
							timeoutMs,
						});
						const sql = buildCreateDropSql(filters, timeWindow, offsetMin);
						return callGuardedSql(sql);
					},
				});
			}
		} else if (mode === "latency-cpu") {
			tasks.push({
				id: "zhiyan_sandhub_waves",
				label: `Zhiyan ${targetService} 1m Volume / Slow / Scan Waves`,
				source: "zhiyan",
				tool: "SearchLog",
				kind: "zhiyan_waves",
				run: () =>
					callZhiyanSearch({
						indexType: "log",
						startTime: timeWindow.startTime,
						endTime: timeWindow.endTime,
						jsonContent: buildLatencyCpuZhiyanBody(targetService, filters),
					}),
			});

			if (!filters.service_name) {
				tasks.push({
					id: "zhiyan_cross_service_slow_sql",
					label: "Zhiyan Cross-Service Slow SQL",
					source: "zhiyan",
					tool: "SearchLog",
					kind: "zhiyan_slow_sql",
					run: () =>
						callZhiyanSearch({
							indexType: "log",
							startTime: timeWindow.startTime,
							endTime: timeWindow.endTime,
							jsonContent: buildCrossServiceSlowSqlZhiyanBody(filters),
						}),
				});
			}

			if (!regionCtx.isChongqingOnly) {
				tasks.push({
					id: "ags_agr_histogram",
					label: "AGS agr Log Histogram",
					source: "ags",
					tool: "query_log_histogram",
					kind: "histogram",
					run: () =>
						callAgsTool(
							"query_log_histogram",
							buildAgsLogParams({
								source: "agr",
								regionCtx,
								timeWindow,
								filters,
								matchAll: true,
							}),
						),
				});
			}

			tasks.push({
				id: "ags_billing_worker_histogram",
				label: "AGS agr-billing-worker Log Histogram",
				source: "ags",
				tool: "query_log_histogram",
				kind: "histogram",
				run: () =>
					callAgsTool(
						"query_log_histogram",
						buildAgsLogParams({
							source: "agr-billing-worker",
							regionCtx,
							timeWindow,
							filters,
							matchAll: true,
						}),
					),
			});

			if (filters.app_id) {
				const startDate = formatOffsetDate(
					Math.min(
						timeWindow.startMs,
						timeWindow.endMs - BARAD_DAILY_BASELINE_MS,
					),
					DEFAULT_TZ_OFFSET_MINUTES,
				);
				const endDate = formatOffsetDate(
					timeWindow.endMs,
					DEFAULT_TZ_OFFSET_MINUTES,
				);
				tasks.push({
					id: "ags_barad_baseline",
					label: "Barad Daily Baseline (24h)",
					source: "ags",
					tool: "query_app_resource_metrics",
					kind: "barad",
					run: () =>
						callAgsTool("query_app_resource_metrics", {
							app_ids: [filters.app_id],
							...(regionCtx.baradRegions
								? { regions: regionCtx.baradRegions }
								: {}),
							start_date: startDate,
							end_date: endDate,
						}),
				});
			}
		} else if (mode === "gateway-502") {
			const gwSources = regionCtx.isChongqingOnly
				? ["agr-control-gateway", "agr-data-gateway"]
				: ["agr-control-gateway", "agr-data-gateway", "agr"];

			for (const src of gwSources) {
				const safeId = src.replace(/[^a-z0-9]+/gi, "_");
				tasks.push(
					{
						id: `ags_${safeId}_5xx_histogram`,
						label: `AGS ${src} 5xx Histogram`,
						source: "ags",
						tool: "query_log_histogram",
						kind: "histogram",
						run: () =>
							callAgsTool(
								"query_log_histogram",
								buildAgsLogParams({
									source: src,
									regionCtx,
									timeWindow,
									filters,
									keyword: "502",
								}),
							),
					},
					{
						id: `ags_${safeId}_5xx_samples`,
						label: `AGS ${src} 5xx Samples`,
						source: "ags",
						agsSource: src,
						tool: "search_logs",
						kind: "samples",
						run: () =>
							callAgsTool(
								"search_logs",
								buildAgsLogParams({
									source: src,
									regionCtx,
									timeWindow,
									filters,
									keyword: "502",
									limit: 5,
								}),
							),
					},
				);
			}

			tasks.push({
				id: "zhiyan_sandhub_upstream_errors",
				label: `Zhiyan ${targetService} Upstream Errors`,
				source: "zhiyan",
				tool: "SearchLog",
				kind: "zhiyan",
				run: () =>
					callZhiyanSearch({
						indexType: "log",
						startTime: timeWindow.startTime,
						endTime: timeWindow.endTime,
						jsonContent: buildGateway502ZhiyanBody(targetService, filters),
					}),
			});
		} else if (mode === "trace-id") {
			if (filters.instance_id) {
				const sql = buildTraceInstanceSql(filters.instance_id);
				tasks.push({
					id: "sandhub_instance_sql",
					label: "SandHub DB Instance Record",
					source: "ags",
					tool: regionCtx.sqlTarget.tool,
					kind: "sql",
					run: () => callGuardedSql(sql),
				});
			}

			const agsTraceSources = regionCtx.isChongqingOnly
				? ["agr-control-gateway", "agr-data-gateway", "cube"]
				: ["agr", "agr-control-gateway", "agr-data-gateway", "cube"];
			for (const src of agsTraceSources) {
				const safeId = src.replace(/[^a-z0-9]+/gi, "_");
				tasks.push({
					id: `ags_${safeId}_trace_logs`,
					label: `AGS ${src} Trace Logs`,
					source: "ags",
					agsSource: src,
					tool: "search_logs",
					kind: "samples",
					run: () =>
						callAgsTool(
							"search_logs",
							buildAgsLogParams({
								source: src,
								regionCtx,
								timeWindow,
								filters,
								limit: 10,
							}),
						),
				});
			}

			tasks.push({
				id: "zhiyan_trace_logs",
				label: "Zhiyan Trace Logs",
				source: "zhiyan",
				tool: "SearchLog",
				kind: "zhiyan",
				run: () =>
					callZhiyanSearch({
						indexType: "log",
						startTime: timeWindow.startTime,
						endTime: timeWindow.endTime,
						jsonContent: buildTraceLogsZhiyanBody(filters),
					}),
			});

			if (filters.trace_id) {
				tasks.push({
					id: "zhiyan_trace_spans",
					label: "Zhiyan Trace Spans",
					source: "zhiyan",
					tool: "SearchLog",
					kind: "trace_spans",
					run: () =>
						callZhiyanSearch({
							indexType: "trace",
							startTime: timeWindow.startTime,
							endTime: timeWindow.endTime,
							jsonContent: buildTraceSpansZhiyanBody(filters.trace_id),
						}),
				});
			}
		}

		const settled = await Promise.allSettled(tasks.map((task) => task.run()));

		const failedSources = [];
		const rawSources = {};
		const sections = [];
		const versionInfo = {
			versions: [],
			source: null,
			probeError: null,
		};
		const clsFallbackCandidates = [];
		const traceDiscoveryCandidates = [];

		for (let i = 0; i < tasks.length; i++) {
			const task = tasks[i];
			const outcome = settled[i];
			if (outcome.status === "rejected") {
				const err = outcome.reason;
				const code =
					err instanceof AgsQueryError ? err.code : "UPSTREAM_ERROR";
				const message = transport.redact(
					err instanceof Error ? err.message : String(err),
				);
				if (task.id === "zhiyan_version") {
					versionInfo.probeError = `${code}: ${message}`;
				}
				failedSources.push({
					id: task.id,
					label: task.label,
					source: task.source,
					tool: task.tool,
					code,
					message,
					...(err instanceof AgsQueryError && err.details !== undefined
						? { details: redactValue(err.details, transport.getSecrets()) }
						: {}),
				});
				continue;
			}

			const { parsed } = outcome.value;
			rawSources[task.id] = parsed;

			if (task.kind === "version") {
				const found = extractServiceVersionsFromEs(parsed);
				if (found.length > 0) {
					versionInfo.versions = found;
					versionInfo.source = "zhiyan";
				}
				if (mode === "gateway-502") {
					sections.push({
						id: "zhiyan_startup_versions",
						markdown: renderStartupVersionsSection(
							`Zhiyan ${targetService} Startup Versions`,
							parsed,
						),
					});
				}
				continue;
			}

			if (task.kind === "histogram") {
				sections.push({
					id: task.id,
					markdown: renderHistogramSection(task.label, parsed),
				});
			} else if (task.kind === "samples") {
				clsFallbackCandidates.push(parsed);
				if (mode === "trace-id") {
					traceDiscoveryCandidates.push(parsed);
				}
				sections.push({
					id: task.id,
					markdown: renderLogSamplesSection(task.label, parsed),
				});
			} else if (task.kind === "zhiyan_waves") {
				sections.push({
					id: task.id,
					markdown: renderLatencyCpuWavesSection(task.label, parsed, {
						anchorMs: timeWindow.anchorMs,
					}),
				});
			} else if (task.kind === "zhiyan_slow_sql") {
				sections.push({
					id: task.id,
					markdown: renderCrossServiceSlowSqlSection(task.label, parsed),
				});
			} else if (task.kind === "zhiyan") {
				if (mode === "trace-id") {
					traceDiscoveryCandidates.unshift(parsed);
				}
				sections.push({
					id: task.id,
					markdown: renderZhiyanSection(task.label, parsed),
				});
			} else if (task.kind === "sql") {
				if (Array.isArray(parsed?.blocked_regions)) {
					for (const blocked of parsed.blocked_regions) {
						failedSources.push({
							id: `${task.id}_${blocked.region ?? "blocked"}`,
							label: `${task.label} [${blocked.region ?? "unknown"}]`,
							source: task.source,
							tool: task.tool,
							code: blocked.code ?? "EXPLAIN_GATE_BLOCKED",
							message: transport.redact(
								blocked.message ?? "Blocked by EXPLAIN safety gate",
							),
						});
					}
				}
				if (Array.isArray(parsed?.failed_regions)) {
					for (const failed of parsed.failed_regions) {
						const regionName =
							typeof failed === "string" ? failed : (failed?.region ?? "unknown");
						const msg =
							typeof failed === "string"
								? "Upstream region execution failed"
								: (failed?.message ?? failed?.error ?? "Region preflight failed");
						failedSources.push({
							id: `${task.id}_${regionName}`,
							label: `${task.label} [${regionName}]`,
							source: task.source,
							tool: task.tool,
							code:
								typeof failed === "object" && failed?.code
									? failed.code
									: "EXPLAIN_PREFLIGHT_ERROR",
							message: transport.redact(String(msg)),
						});
					}
				}
				sections.push({
					id: task.id,
					markdown: renderSqlSection(task.label, parsed),
				});
			} else if (task.kind === "barad") {
				sections.push({
					id: task.id,
					markdown: renderBaradMetricsSection(task.label, parsed),
				});
			} else if (task.kind === "trace_spans") {
				sections.push({
					id: task.id,
					markdown: renderTraceSpansSection(task.label, parsed),
				});
			}
		}

		// Two-hop trace_id resolution: when trace-id mode runs without an explicit trace_id,
		// inspect batch-1 logs and fetch apm_18826_*_trace spans if a trace_id was discovered.
		if (mode === "trace-id" && !filters.trace_id) {
			const discoveredTraceId = extractDiscoveredTraceId(
				traceDiscoveryCandidates,
			);
			if (discoveredTraceId) {
				try {
					const spanRes = await callZhiyanSearch({
						indexType: "trace",
						startTime: timeWindow.startTime,
						endTime: timeWindow.endTime,
						jsonContent: buildTraceSpansZhiyanBody(discoveredTraceId),
					});
					rawSources.zhiyan_trace_spans = spanRes.parsed;
					sections.push({
						id: "zhiyan_trace_spans",
						markdown: renderTraceSpansSection(
							"Zhiyan Trace Spans",
							spanRes.parsed,
							{ discoveredTraceId },
						),
					});
				} catch (err) {
					const code =
						err instanceof AgsQueryError ? err.code : "UPSTREAM_ERROR";
					const message = transport.redact(
						err instanceof Error ? err.message : String(err),
					);
					failedSources.push({
						id: "zhiyan_trace_spans",
						label: "Zhiyan Trace Spans (two-hop)",
						source: "zhiyan",
						tool: "SearchLog",
						code,
						message,
					});
				}
			}
		}

		if (versionInfo.versions.length === 0) {
			for (const candidate of clsFallbackCandidates) {
				const clsVersions = extractServiceVersionsFromLogs(candidate);
				if (clsVersions.length > 0) {
					versionInfo.versions = clsVersions;
					versionInfo.source = "cls:image_name";
					break;
				}
			}
		}

		const ranAgrSamples = tasks.some(
			(t) =>
				t.source === "ags" &&
				t.tool === "search_logs" &&
				t.agsSource === "agr",
		);
		if (
			versionInfo.versions.length === 0 &&
			!regionCtx.isChongqingOnly &&
			!ranAgrSamples
		) {
			try {
				const clsProbe = await callAgsTool(
					"search_logs",
					buildAgsLogParams({
						source: "agr",
						regionCtx,
						timeWindow,
						matchAll: true,
						limit: 3,
					}),
				);
				rawSources.cls_version_fallback = clsProbe.parsed;
				const clsVersions = extractServiceVersionsFromLogs(clsProbe.parsed);
				if (clsVersions.length > 0) {
					versionInfo.versions = clsVersions;
					versionInfo.source = "cls:image_name";
				}
			} catch {
				// Fallback version probe is best-effort; primary version probe error is already recorded.
			}
		}

		const estimatedFooterBytes =
			Buffer.byteLength(
				`\n\nFull output: ${transport.config.spillDir}/`,
				"utf8",
			) + 80;
		const markdown = renderSnapshotMarkdown({
			mode,
			regionCtx,
			timeWindow,
			filters,
			versionInfo,
			failedSources,
			sections,
			cached: false,
			maxBodyBytes: Math.max(
				512,
				SNAPSHOT_OUTPUT_BUDGET_BYTES - estimatedFooterBytes,
			),
		});
		const rawPayload = {
			mode,
			region: regionCtx.displayLabel,
			time_window: timeWindow,
			filters,
			service_version: versionInfo,
			routing_note: regionCtx.routingNote,
			failed_sources: failedSources,
			sources: rawSources,
		};
		const compacted = policy.compactMarkdownWithSpill({
			markdown,
			rawContent: rawPayload,
			prefix: `snapshot-${mode}`,
			spillDir: transport.config.spillDir,
			secrets: transport.getSecrets(),
			budgetBytes: SNAPSHOT_OUTPUT_BUDGET_BYTES,
		});
		const footerSuffix = `\n\nFull output: ${compacted.spillPath}`;
		const compactBody = compacted.text.endsWith(footerSuffix)
			? compacted.text.slice(0, -footerSuffix.length)
			: compacted.text;

		return {
			text: compacted.text,
			body: compactBody,
			spillPath: compacted.spillPath,
		};
	};

	const { cached, value } = policy
		? await policy.executeWithGuard(
				{
					source: "snapshot",
					tool: "snapshot",
					args: guardArgs,
					noCache,
				},
				runSnapshot,
			)
		: { cached: false, value: await runSnapshot() };

	const finalText = cached
		? fitMarkdownWithFooter({
				markdown: markSnapshotCachedHeader(value.body),
				spillPath: value.spillPath,
				secrets: transport.getSecrets(),
				budgetBytes: SNAPSHOT_OUTPUT_BUDGET_BYTES,
			})
		: value.text;

	return {
		rawText: finalText,
		spill_path: value.spillPath,
		cached,
	};
}
