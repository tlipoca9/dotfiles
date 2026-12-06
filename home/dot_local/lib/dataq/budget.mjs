export const DEFAULT_MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_OUTLINE_MAX_BYTES = 3072;
export const DEFAULT_QUERY_MAX_BYTES = 4096;

export class DataqError extends Error {
	constructor(code, message, details = {}, exitCode = 1) {
		super(message);
		this.name = "DataqError";
		this.code = code;
		this.details = details;
		this.exitCode = exitCode;
	}

	toPayload() {
		return {
			error: {
				code: this.code,
				message: this.message,
				...this.details,
			},
		};
	}
}

export function formatErrorJson(err) {
	if (err instanceof DataqError) {
		return `${JSON.stringify(err.toPayload())}\n`;
	}
	const message = err instanceof Error ? err.message : String(err);
	return `${JSON.stringify({
		error: {
			code: "INTERNAL_ERROR",
			message,
		},
	})}\n`;
}

export function utf8ByteLength(text) {
	return Buffer.byteLength(text, "utf8");
}

export function parseBoundedInt(raw, flagName, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
	if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			`${flagName} must be an integer between ${min} and ${max}, got: ${raw}`,
			{ flag: flagName, value: raw },
			2,
		);
	}
	const value = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			`${flagName} must be between ${min} and ${max}, got: ${raw}`,
			{ flag: flagName, value: raw },
			2,
		);
	}
	return value;
}

export function truncateChars(str, maxChars, suffix = "…") {
	if (str.length <= maxChars) {
		return str;
	}
	if (maxChars <= suffix.length) {
		return suffix.slice(0, maxChars);
	}
	const limit = maxChars - suffix.length;
	let cut = limit;
	// Avoid splitting a UTF-16 surrogate pair.
	const code = str.charCodeAt(cut - 1);
	if (code >= 0xd800 && code <= 0xdbff && cut > 0) {
		cut -= 1;
	}
	return `${str.slice(0, cut)}${suffix}`;
}

export function setOwnProp(obj, key, value) {
	if (key === "__proto__") {
		Object.defineProperty(obj, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	} else {
		obj[key] = value;
	}
}

/**
 * Binary-searches the largest integer count in [0, maxCount] where fits(count) is true.
 * Assumes fits(count) is monotonic (fits(k) implies fits(k - 1)).
 */
function findMaxFittingCount(maxCount, fits) {
	let low = 0;
	let high = maxCount;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (fits(mid)) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	return low;
}

export function clipUtf8Bytes(str, maxBytes) {
	if (maxBytes <= 0) {
		return "";
	}
	if (utf8ByteLength(str) <= maxBytes) {
		return str;
	}
	let cut = findMaxFittingCount(str.length, (mid) => utf8ByteLength(str.slice(0, mid)) <= maxBytes);
	if (cut > 0) {
		const code = str.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) {
			cut -= 1;
		}
	}
	return str.slice(0, cut);
}

/**
 * Packs up to maxCount items rendered via buildWithCount(count) within maxBytes (UTF-8).
 * Returns { count, text, fits }.
 */
export function packItemsWithinBytes(maxCount, maxBytes, buildWithCount) {
	const full = buildWithCount(maxCount);
	if (utf8ByteLength(full) <= maxBytes) {
		return { count: maxCount, text: full, fits: true };
	}
	if (maxCount <= 0) {
		return { count: 0, text: full, fits: false };
	}
	const empty = buildWithCount(0);
	if (utf8ByteLength(empty) > maxBytes) {
		return { count: 0, text: empty, fits: false };
	}
	const bestCount = findMaxFittingCount(
		maxCount - 1,
		(count) => utf8ByteLength(buildWithCount(count)) <= maxBytes,
	);
	return {
		count: bestCount,
		text: buildWithCount(bestCount),
		fits: true,
	};
}

/**
 * Packs a JSON payload with binary search over item count, falling back to
 * minimalFallback and finally a clipped minimal truncation object when maxBytes is tiny.
 */
export function packJsonWithinBytes(
	maxCount,
	maxBytes,
	buildWithCount,
	minimalFallback,
	tinyFallback = `${JSON.stringify({ truncated: true })}\n`,
) {
	const packed = packItemsWithinBytes(maxCount, maxBytes, buildWithCount);
	if (packed.fits) {
		return packed.text;
	}
	if (minimalFallback !== undefined && utf8ByteLength(minimalFallback) <= maxBytes) {
		return minimalFallback;
	}
	if (tinyFallback && utf8ByteLength(tinyFallback) <= maxBytes) {
		return tinyFallback;
	}
	return clipUtf8Bytes(tinyFallback || minimalFallback || "", maxBytes);
}

/**
 * Packs pre-encoded JSONL lines (each ending with "\n") plus an optional trailing
 * metadata line returned by makeMeta(keptCount) strictly within maxBytes (UTF-8).
 */
export function packJsonlLinesWithinBytes(
	lines,
	maxBytes,
	makeMeta,
	fallbackMeta = `${JSON.stringify({ _truncated: true })}\n`,
) {
	const fullMeta = makeMeta ? makeMeta(lines.length) : "";
	const full = `${lines.join("")}${fullMeta}`;
	if (utf8ByteLength(full) <= maxBytes) {
		return full;
	}

	const kept = [];
	let used = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const lineBytes = utf8ByteLength(lines[i]);
		const metaBytes = makeMeta ? utf8ByteLength(makeMeta(i + 1)) : 0;
		if (used + lineBytes + metaBytes <= maxBytes) {
			kept.push(lines[i]);
			used += lineBytes;
		} else {
			break;
		}
	}

	const meta = makeMeta ? makeMeta(kept.length) : "";
	if (used + (meta ? utf8ByteLength(meta) : 0) <= maxBytes) {
		return `${kept.join("")}${meta}`;
	}
	if (fallbackMeta && utf8ByteLength(fallbackMeta) <= maxBytes) {
		return fallbackMeta;
	}
	const tiny = `${JSON.stringify({ _truncated: true })}\n`;
	return utf8ByteLength(tiny) <= maxBytes ? tiny : clipUtf8Bytes(tiny, maxBytes);
}

/**
 * Clips multi-line text to stay strictly within maxBytes (UTF-8),
 * preserving complete lines whenever possible and appending notice when clipped.
 */
export function clipLinesToBytes(text, maxBytes, notice = "") {
	if (maxBytes <= 0) {
		return { text: "", truncated: text.length > 0 };
	}
	if (utf8ByteLength(text) <= maxBytes) {
		return { text, truncated: false };
	}
	const noticeBytes = notice ? utf8ByteLength(notice) : 0;
	if (noticeBytes >= maxBytes) {
		return { text: clipUtf8Bytes(notice || text, maxBytes), truncated: true };
	}
	const bodyBudget = maxBytes - noticeBytes;
	const cleanText = text.endsWith("\n") ? text.slice(0, -1) : text;
	const lines = cleanText.split("\n");
	const kept = [];
	let used = 0;
	for (const line of lines) {
		const lineWithNl = `${line}\n`;
		const len = utf8ByteLength(lineWithNl);
		if (used + len <= bodyBudget) {
			kept.push(lineWithNl);
			used += len;
		} else {
			if (kept.length === 0) {
				const clippedLine = clipUtf8Bytes(line, Math.max(0, bodyBudget - 1));
				if (clippedLine.length > 0) {
					kept.push(`${clippedLine}\n`);
				}
			}
			break;
		}
	}
	const result = `${kept.join("")}${notice}`;
	return { text: clipUtf8Bytes(result, maxBytes), truncated: true };
}
