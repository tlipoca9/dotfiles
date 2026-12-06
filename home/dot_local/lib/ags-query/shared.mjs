export const DEFAULT_TZ_OFFSET_MINUTES = 480; // +08:00
export const ZHIYAN_PROJECT_ID = 18826;

export class AgsQueryError extends Error {
	constructor(code, message, options = {}) {
		super(message);
		this.name = "AgsQueryError";
		this.code = code;
		this.details = options.details ?? undefined;
		this.tripCircuit = options.tripCircuit ?? false;
	}

	toPayload() {
		const error = {
			code: this.code,
			message: this.message,
		};
		if (this.details !== undefined) {
			Object.assign(error, this.details);
		}
		return { ok: false, error };
	}
}

export function redactSecrets(input, secrets = []) {
	let text = typeof input === "string" ? input : String(input ?? "");
	if (!text) return text;

	// Replace exact known secrets first (longest-first to avoid partial fragments).
	const list = Array.from(secrets)
		.filter((s) => typeof s === "string" && s.length > 0)
		.sort((a, b) => b.length - a.length);
	for (const secret of list) {
		if (text.includes(secret)) {
			text = text.split(secret).join("[REDACTED]");
		}
	}

	// Redact Authorization header patterns without touching JSON quotes/escapes.
	text = text.replace(
		/\bauthorization\s*[:=]\s*(?:bearer\s+)?[^\s"',;}\]\\]+/gi,
		"[REDACTED]",
	);
	text = text.replace(
		/("authorization"\s*:\s*")(?:bearer\s+)?[^"\\]+(")/gi,
		"$1[REDACTED]$2",
	);
	text = text.replace(/\bBearer\s+[^\s"',;}\]\\]+/gi, "[REDACTED]");

	return text;
}

export function redactValue(value, secrets = []) {
	if (typeof value === "string") {
		return redactSecrets(value, secrets);
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactValue(item, secrets));
	}
	if (value && typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = redactValue(v, secrets);
		}
		return out;
	}
	return value;
}

export function avoidDanglingSurrogate(str, endIdx) {
	if (endIdx <= 0) return 0;
	const code = str.charCodeAt(endIdx - 1);
	if (code >= 0xd800 && code <= 0xdbff) {
		return endIdx - 1;
	}
	return endIdx;
}

export function truncateUtf8(str, maxBytes) {
	const input = typeof str === "string" ? str : String(str ?? "");
	if (maxBytes <= 0 || input.length === 0) return "";
	if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;

	let lo = 0;
	let hi = input.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const safeMid = avoidDanglingSurrogate(input, mid);
		if (safeMid === lo) break;
		if (Buffer.byteLength(input.slice(0, safeMid), "utf8") <= maxBytes) {
			lo = safeMid;
		} else {
			hi = mid - 1;
		}
	}
	return input.slice(0, avoidDanglingSurrogate(input, lo));
}

export function fitMarkdownWithFooter({
	markdown,
	spillPath,
	secrets = [],
	budgetBytes,
}) {
	const safeBody = redactSecrets(markdown, secrets).trimEnd();
	const footer = `\n\nFull output: ${spillPath}`;
	const footerBytes = Buffer.byteLength(footer, "utf8");
	const maxBodyBytes = Math.max(0, budgetBytes - footerBytes);

	if (Buffer.byteLength(safeBody, "utf8") <= maxBodyBytes) {
		return `${safeBody}${footer}`;
	}

	const marker = "\n...[truncated]";
	const markerBytes = Buffer.byteLength(marker, "utf8");
	const truncatedBody = truncateUtf8(
		safeBody,
		Math.max(0, maxBodyBytes - markerBytes),
	);
	return `${truncatedBody}${marker}${footer}`;
}

export function unwrapUpstreamPayload(
	rawResult,
	{ redact = (s) => String(s ?? ""), secrets = [] } = {},
) {
	if (
		rawResult &&
		typeof rawResult === "object" &&
		Array.isArray(rawResult.content)
	) {
		const texts = rawResult.content
			.filter((item) => item && typeof item.text === "string")
			.map((item) => item.text);
		const combined = redact(
			texts.length > 0 ? texts.join("\n") : JSON.stringify(rawResult.content),
		);
		if (rawResult.isError) {
			throw new AgsQueryError("UPSTREAM_TOOL_ERROR", combined, {
				tripCircuit: true,
			});
		}
		try {
			return { rawText: combined, parsed: JSON.parse(combined) };
		} catch {
			return { rawText: combined, parsed: combined };
		}
	}
	const safeValue = redactValue(rawResult, secrets);
	const serialized =
		typeof safeValue === "string" ? safeValue : JSON.stringify(safeValue);
	return { rawText: serialized, parsed: safeValue };
}

export function escapeMdCell(value, maxChars = 100) {
	const text = String(value ?? "-")
		.replace(/\r?\n/g, " ")
		.replace(/\s+/g, " ")
		.replace(/\|/g, "\\|")
		.trim();
	if (!text) return "-";
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function formatOffsetSuffix(offsetMinutes) {
	const sign = offsetMinutes < 0 ? "-" : "+";
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `${sign}${hh}:${mm}`;
}

export function parseOffsetToMinutes(offsetStr) {
	if (typeof offsetStr !== "string") return null;
	const trimmed = offsetStr.trim().toUpperCase();
	if (!trimmed) return null;
	if (trimmed === "Z" || trimmed === "UTC") return 0;
	const m = trimmed.match(/^([+-])(\d{2}):?(\d{2})$/);
	if (!m) return null;
	const hh = Number(m[2]);
	const mm = Number(m[3]);
	if (hh > 23 || mm > 59) return null;
	const total = hh * 60 + mm;
	return m[1] === "-" ? -total : total;
}

function getOffsetParts(epochMs, offsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
	const shifted = new Date(epochMs + offsetMinutes * 60_000);
	return {
		yyyy: String(shifted.getUTCFullYear()).padStart(4, "0"),
		mo: String(shifted.getUTCMonth() + 1).padStart(2, "0"),
		dd: String(shifted.getUTCDate()).padStart(2, "0"),
		hh: String(shifted.getUTCHours()).padStart(2, "0"),
		mi: String(shifted.getUTCMinutes()).padStart(2, "0"),
		ss: String(shifted.getUTCSeconds()).padStart(2, "0"),
	};
}

export function formatRfc3339Offset(
	epochMs,
	offsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
) {
	const p = getOffsetParts(epochMs, offsetMinutes);
	return `${p.yyyy}-${p.mo}-${p.dd}T${p.hh}:${p.mi}:${p.ss}${formatOffsetSuffix(offsetMinutes)}`;
}

export function formatOffsetDatetime(
	epochMs,
	offsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
) {
	const p = getOffsetParts(epochMs, offsetMinutes);
	return `${p.yyyy}-${p.mo}-${p.dd} ${p.hh}:${p.mi}:${p.ss}`;
}

export function formatOffsetDate(
	epochMs,
	offsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
) {
	const p = getOffsetParts(epochMs, offsetMinutes);
	return `${p.yyyy}-${p.mo}-${p.dd}`;
}

const BUILTIN_REGION_SPECS = [
	["gz", "ap-guangzhou", "e1b1", "domestic", true],
	["sh", "ap-shanghai", "c9fb", "domestic", true],
	["nj", "ap-nanjing", "6172", "domestic", true],
	["bj", "ap-beijing", "bbd5", "domestic", true],
	["cq", "ap-chongqing", "9caf", "domestic", false],
	["sg", "ap-singapore", "8218", "overseas", true],
	["hk", "ap-hongkong", "289e", "overseas", true],
	["jp", "ap-tokyo", "3deb", "overseas", true],
	["jb", "ap-johorbahru", "5b77", "overseas", true],
	["use", "na-ashburn", "386c", "overseas", true],
	["de", "eu-frankfurt", "484d", "overseas", true],
	["sa", "me-saudi-arabia", "d7a2", "overseas", true],
];

const BUILTIN_REGIONS = Object.freeze(
	BUILTIN_REGION_SPECS.map(([shortCode, cloudRegion, hash, group, hasCls]) => {
		const prefix = `apm_${ZHIYAN_PROJECT_ID}_${shortCode}_${hash}`;
		return Object.freeze({
			shortCode,
			cloudRegion,
			prefix,
			logIndex: `${prefix}_log`,
			traceIndex: `${prefix}_trace`,
			group,
			hasCls,
		});
	}),
);

export const CHONGQING_LOG_INDEX = BUILTIN_REGIONS.find(
	(r) => r.shortCode === "cq",
).logIndex;

// SandHub DB runs in all 12 built-in Zhiyan regions plus ap-qingyuan (13 total).
export const SANDHUB_EXTRA_REGION_ALIASES = Object.freeze([
	Object.freeze(["qy", "ap-qingyuan"]),
]);

export const SANDHUB_PRODUCTION_REGIONS = Object.freeze(
	[
		...BUILTIN_REGIONS.map((r) => r.cloudRegion),
		...SANDHUB_EXTRA_REGION_ALIASES.map(([, cloud]) => cloud),
	].sort(),
);

const BUILTIN_BY_KEY = new Map();
for (const meta of BUILTIN_REGIONS) {
	BUILTIN_BY_KEY.set(meta.shortCode, meta);
	BUILTIN_BY_KEY.set(meta.cloudRegion, meta);
}

export function resolveRegionMeta(regionInput) {
	if (typeof regionInput !== "string") return null;
	const key = regionInput.trim().toLowerCase();
	if (!key) return null;

	if (key === "domestic" || key === "overseas" || key === "all") {
		const regions =
			key === "all"
				? [...BUILTIN_REGIONS]
				: BUILTIN_REGIONS.filter((r) => r.group === key);
		return {
			kind: "group",
			group: key,
			regions,
		};
	}

	const hit = BUILTIN_BY_KEY.get(key);
	if (!hit) return null;
	return {
		kind: "region",
		...hit,
		source: "builtin",
	};
}
