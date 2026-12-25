export type DataQueryFormat = "csv" | "tsv" | "table" | "json" | "jsonl";

export type DataRow = Record<string, unknown>;

export interface FormatRowsOptions {
	format: DataQueryFormat;
	limit: number;
	maxBytes: number;
	maxCellChars?: number;
}

export interface FormatRowsResult {
	text: string;
	shownRows: number;
	totalFetchedRows: number;
	truncatedByLimit: boolean;
	truncatedByBytes: boolean;
}

export interface FormatRowsForFileOptions {
	format: DataQueryFormat;
	limit: number;
}

export interface FormatRowsForFileResult {
	content: string;
	writtenRows: number;
	truncatedByLimit: boolean;
}

export const DEFAULT_FORMAT: DataQueryFormat = "csv";
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;
export const DEFAULT_EXPORT_LIMIT = 10_000;
export const MAX_EXPORT_LIMIT = 50_000;
export const DEFAULT_MAX_BYTES = 8192;
export const DEFAULT_EXPLORE_MAX_BYTES = 4096;
export const MAX_OUTPUT_BYTES = 32768;
const DEFAULT_MAX_CELL_CHARS = 200;

export function utf8Bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

export function truncateChars(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	if (maxChars <= 1) return "…";
	return `${value.slice(0, maxChars - 1)}…`;
}

export function clipTextToBytes(
	text: string,
	maxBytes: number,
	suffix = "\n... (truncated)",
): string {
	if (utf8Bytes(text) <= maxBytes) return text;
	const budget = Math.max(32, maxBytes - utf8Bytes(suffix));
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (utf8Bytes(text.slice(0, mid)) <= budget) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	return `${text.slice(0, lo).trimEnd()}${suffix}`;
}

function serializeScalar(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

function formatMarkdownCell(value: unknown, maxCellChars: number | null): string {
	if (value === null || value === undefined) return "NULL";
	const raw = serializeScalar(value);
	const singleLine = raw.replace(/\r?\n/g, "\\n").replace(/\|/g, "\\|");
	return maxCellChars === null ? singleLine : truncateChars(singleLine, maxCellChars);
}

function formatCsvCell(value: unknown, maxCellChars: number | null): string {
	const raw = serializeScalar(value);
	const text = maxCellChars === null ? raw : truncateChars(raw, maxCellChars);
	if (/[",\r\n]/.test(text)) {
		return `"${text.replace(/"/g, '""')}"`;
	}
	return text;
}

function formatTsvCell(value: unknown, maxCellChars: number | null): string {
	const raw = serializeScalar(value);
	const text = maxCellChars === null ? raw : truncateChars(raw, maxCellChars);
	return text.replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

export function formatRows(
	rawRows: readonly DataRow[],
	options: FormatRowsOptions,
): FormatRowsResult {
	const truncatedByLimit = rawRows.length > options.limit;
	const rows = truncatedByLimit ? rawRows.slice(0, options.limit) : rawRows;
	const maxCellChars = options.maxCellChars ?? DEFAULT_MAX_CELL_CHARS;

	if (rows.length === 0) {
		return {
			text: options.format === "json" ? "[]" : options.format === "table" ? "(0 rows)" : "",
			shownRows: 0,
			totalFetchedRows: 0,
			truncatedByLimit: false,
			truncatedByBytes: false,
		};
	}

	if (options.format === "json") {
		const kept: DataRow[] = [];
		let bytes = 2;
		let truncatedByBytes = false;
		const footerReserve = 96;

		for (const row of rows) {
			const serialized = JSON.stringify(row);
			const added = utf8Bytes(serialized) + (kept.length > 0 ? 2 : 0);
			if (kept.length > 0 && bytes + added + footerReserve > options.maxBytes) {
				truncatedByBytes = true;
				break;
			}
			kept.push(row);
			bytes += added;
		}

		let body = JSON.stringify(kept, null, 2);
		if (utf8Bytes(body) > options.maxBytes) {
			body = clipTextToBytes(body, options.maxBytes);
			truncatedByBytes = true;
		} else if (truncatedByLimit || truncatedByBytes) {
			const reason = truncatedByBytes
				? `byte budget (${options.maxBytes}B)`
				: `limit (${options.limit})`;
			const note = `\n-- showing ${kept.length}${truncatedByLimit ? "+" : `/${rows.length}`} rows (truncated by ${reason})`;
			if (utf8Bytes(body) + utf8Bytes(note) <= options.maxBytes) {
				body += note;
			}
		}

		return {
			text: body,
			shownRows: kept.length,
			totalFetchedRows: rows.length,
			truncatedByLimit,
			truncatedByBytes,
		};
	}

	if (options.format === "jsonl") {
		const lines: string[] = [];
		let bytes = 0;
		let truncatedByBytes = false;
		const footerReserve = 96;

		for (const row of rows) {
			const line = JSON.stringify(row);
			const lineBytes = utf8Bytes(line) + (lines.length > 0 ? 1 : 0);
			if (lines.length > 0 && bytes + lineBytes + footerReserve > options.maxBytes) {
				truncatedByBytes = true;
				break;
			}
			lines.push(line);
			bytes += lineBytes;
		}

		let body = lines.join("\n");
		if (utf8Bytes(body) > options.maxBytes) {
			body = clipTextToBytes(body, options.maxBytes);
			truncatedByBytes = true;
		} else if (truncatedByLimit || truncatedByBytes) {
			const reason = truncatedByBytes
				? `byte budget (${options.maxBytes}B)`
				: `limit (${options.limit})`;
			body += `\n-- showing ${lines.length}${truncatedByLimit ? "+" : `/${rows.length}`} rows (truncated by ${reason})`;
		}

		return {
			text: body,
			shownRows: lines.length,
			totalFetchedRows: rows.length,
			truncatedByLimit,
			truncatedByBytes,
		};
	}

	const columns = Object.keys(rows[0]);

	if (options.format === "csv" || options.format === "tsv") {
		const sep = options.format === "csv" ? "," : "\t";
		const fmtCell = options.format === "csv" ? formatCsvCell : formatTsvCell;
		const header = columns.map((c) => fmtCell(c, 80)).join(sep);
		const lines = [header];
		let bytes = utf8Bytes(header) + 1;
		let shownRows = 0;
		let truncatedByBytes = false;
		const footerReserve = 96;

		for (const row of rows) {
			const line = columns.map((c) => fmtCell(row[c], maxCellChars)).join(sep);
			const lineBytes = utf8Bytes(line) + 1;
			if (shownRows > 0 && bytes + lineBytes + footerReserve > options.maxBytes) {
				truncatedByBytes = true;
				break;
			}
			lines.push(line);
			bytes += lineBytes;
			shownRows++;
		}

		let body = lines.join("\n");
		if (utf8Bytes(body) > options.maxBytes) {
			body = clipTextToBytes(body, options.maxBytes);
			truncatedByBytes = true;
		} else if (truncatedByLimit || truncatedByBytes) {
			const notes: string[] = [];
			if (truncatedByLimit) notes.push(`more rows available beyond limit=${options.limit}`);
			if (truncatedByBytes) notes.push(`truncated at ${options.maxBytes}B budget`);
			const suffix = `\n# ${shownRows} row${shownRows === 1 ? "" : "s"} shown (${notes.join("; ")})`;
			if (utf8Bytes(body) + utf8Bytes(suffix) <= options.maxBytes) {
				body += suffix;
			}
		}

		return {
			text: body,
			shownRows,
			totalFetchedRows: rows.length,
			truncatedByLimit,
			truncatedByBytes,
		};
	}

	const header = `| ${columns.map((c) => formatMarkdownCell(c, 80)).join(" | ")} |`;
	const sep = `| ${columns.map(() => "---").join(" | ")} |`;
	const lines = [header, sep];
	let bytes = utf8Bytes(header) + utf8Bytes(sep) + 2;
	let shownRows = 0;
	let truncatedByBytes = false;
	const footerReserve = 96;

	for (const row of rows) {
		const line = `| ${columns.map((c) => formatMarkdownCell(row[c], maxCellChars)).join(" | ")} |`;
		const lineBytes = utf8Bytes(line) + 1;
		if (shownRows > 0 && bytes + lineBytes + footerReserve > options.maxBytes) {
			truncatedByBytes = true;
			break;
		}
		lines.push(line);
		bytes += lineBytes;
		shownRows++;
	}

	let body = lines.join("\n");
	if (utf8Bytes(body) > options.maxBytes) {
		body = clipTextToBytes(body, options.maxBytes);
		truncatedByBytes = true;
	} else {
		const notes: string[] = [];
		if (truncatedByLimit) notes.push(`more rows available beyond limit=${options.limit}`);
		if (truncatedByBytes) notes.push(`truncated at ${options.maxBytes}B budget`);
		const suffix =
			notes.length > 0
				? `\n(${shownRows} row${shownRows === 1 ? "" : "s"} shown; ${notes.join("; ")})`
				: `\n(${shownRows} row${shownRows === 1 ? "" : "s"})`;
		if (utf8Bytes(body) + utf8Bytes(suffix) <= options.maxBytes) {
			body += suffix;
		}
	}

	return {
		text: body,
		shownRows,
		totalFetchedRows: rows.length,
		truncatedByLimit,
		truncatedByBytes,
	};
}

export function formatRowsForFile(
	rawRows: readonly DataRow[],
	options: FormatRowsForFileOptions,
): FormatRowsForFileResult {
	const truncatedByLimit = rawRows.length > options.limit;
	const rows = truncatedByLimit ? rawRows.slice(0, options.limit) : rawRows;

	if (rows.length === 0) {
		return {
			content: options.format === "json" ? "[]\n" : "",
			writtenRows: 0,
			truncatedByLimit: false,
		};
	}

	if (options.format === "json") {
		return {
			content: `${JSON.stringify(rows, null, 2)}\n`,
			writtenRows: rows.length,
			truncatedByLimit,
		};
	}

	if (options.format === "jsonl") {
		return {
			content: `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
			writtenRows: rows.length,
			truncatedByLimit,
		};
	}

	const columns = Object.keys(rows[0]);

	if (options.format === "csv" || options.format === "tsv") {
		const sep = options.format === "csv" ? "," : "\t";
		const fmtCell = options.format === "csv" ? formatCsvCell : formatTsvCell;
		const header = columns.map((c) => fmtCell(c, null)).join(sep);
		const dataLines = rows.map((row) => columns.map((c) => fmtCell(row[c], null)).join(sep));
		return {
			content: `${[header, ...dataLines].join("\n")}\n`,
			writtenRows: rows.length,
			truncatedByLimit,
		};
	}

	const header = `| ${columns.map((c) => formatMarkdownCell(c, null)).join(" | ")} |`;
	const sep = `| ${columns.map(() => "---").join(" | ")} |`;
	const dataLines = rows.map(
		(row) => `| ${columns.map((c) => formatMarkdownCell(row[c], null)).join(" | ")} |`,
	);
	return {
		content: `${[header, sep, ...dataLines].join("\n")}\n`,
		writtenRows: rows.length,
		truncatedByLimit,
	};
}
