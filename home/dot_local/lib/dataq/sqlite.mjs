import { closeSync, openSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	clipLinesToBytes,
	DataqError,
	DEFAULT_QUERY_MAX_BYTES,
	packJsonlLinesWithinBytes,
	packJsonWithinBytes,
	parseBoundedInt,
	setOwnProp,
	truncateChars,
	utf8ByteLength,
} from "./budget.mjs";
import {
	parseCliArgs,
	parseMaxBytes,
	parseOutputFormat,
	requireSinglePositional,
} from "./cli.mjs";
import {
	escapeMarkdownCell,
	formatTableCell,
	renderMarkdownTableHeader,
	renderMarkdownTableRow,
} from "./format.mjs";
import { isSqliteBuffer } from "./input.mjs";

const DEFAULT_SQLITE_LIMIT = 50;
const MAX_SQLITE_LIMIT = 500;
const DEFAULT_MAX_CELL_CHARS = 200;

const ALLOWED_READONLY_PRAGMAS = new Set(["TABLE_INFO", "INDEX_LIST", "TABLE_LIST"]);
const SQLITE_HEADER_BYTES = 16;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const SQLITE_USAGE = `Usage: dataq sqlite <db-file> [options]

Options:
  --sql <statement>   Read-only SQL (SELECT, WITH, EXPLAIN, PRAGMA table_info/index_list/table_list)
  --limit <n>         Auto-injected LIMIT for SELECT/WITH without top-level LIMIT (default: ${DEFAULT_SQLITE_LIMIT}, max: ${MAX_SQLITE_LIMIT})
  --format <fmt>      Output format: table (default), json, jsonl
  --max-bytes <n>     Maximum output size in UTF-8 bytes (default: ${DEFAULT_QUERY_MAX_BYTES})
  -h, --help          Show this help message
`;

function quoteIdent(name) {
	return `"${String(name).replaceAll('"', '""')}"`;
}

function toSafeNumber(val) {
	if (typeof val === "bigint") {
		if (val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT) {
			return Number(val);
		}
		return val.toString();
	}
	return val;
}

function rethrowSqliteError(err, rawPath, contextMsg) {
	if (err instanceof DataqError) {
		throw err;
	}
	if (err && err.errcode === 26) {
		throw new DataqError(
			"INVALID_SQLITE_DB",
			`File is not a valid SQLite 3 database: ${rawPath}`,
			{ path: rawPath },
			1,
		);
	}
	throw new DataqError(
		"SQL_ERROR",
		`${contextMsg}: ${err instanceof Error ? err.message : String(err)}`,
		{ path: rawPath },
		1,
	);
}

function isWordStart(ch) {
	return /[A-Za-z_\u0080-\uFFFF]/.test(ch);
}

function isWordPart(ch) {
	return /[A-Za-z0-9_$\u0080-\uFFFF]/.test(ch);
}

/**
 * Pure SQLite lexer that strips whitespace and comments while respecting
 * string literals, quoted identifiers, and parenthesis nesting depth.
 */
function tokenizeSql(sql) {
	const tokens = [];
	let i = 0;
	let depth = 0;
	const len = sql.length;

	while (i < len) {
		const ch = sql[i];

		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}

		// Line comment: -- ...
		if (ch === "-" && sql[i + 1] === "-") {
			i += 2;
			while (i < len && sql[i] !== "\n") {
				i += 1;
			}
			continue;
		}

		// Block comment: /* ... */
		if (ch === "/" && sql[i + 1] === "*") {
			const end = sql.indexOf("*/", i + 2);
			if (end === -1) {
				throw new DataqError("INVALID_SQL", "Unterminated SQL block comment", {}, 1);
			}
			i = end + 2;
			continue;
		}

		// Single-quoted string literal ('...' with '' escape)
		if (ch === "'") {
			const start = i;
			i += 1;
			let value = "";
			let closed = false;
			while (i < len) {
				if (sql[i] === "'") {
					if (sql[i + 1] === "'") {
						value += "'";
						i += 2;
						continue;
					}
					i += 1;
					closed = true;
					break;
				}
				value += sql[i];
				i += 1;
			}
			if (!closed) {
				throw new DataqError("INVALID_SQL", "Unterminated SQL string literal", {}, 1);
			}
			tokens.push({ type: "string", value, start, end: i, depth });
			continue;
		}

		// Double-quoted or backtick-quoted identifier
		if (ch === '"' || ch === "`") {
			const quote = ch;
			const start = i;
			i += 1;
			let value = "";
			let closed = false;
			while (i < len) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						value += quote;
						i += 2;
						continue;
					}
					i += 1;
					closed = true;
					break;
				}
				value += sql[i];
				i += 1;
			}
			if (!closed) {
				throw new DataqError("INVALID_SQL", "Unterminated SQL quoted identifier", {}, 1);
			}
			tokens.push({ type: "ident", value, start, end: i, depth });
			continue;
		}

		// Bracket-quoted identifier: [...]
		if (ch === "[") {
			const start = i;
			const closeIdx = sql.indexOf("]", i + 1);
			if (closeIdx === -1) {
				throw new DataqError("INVALID_SQL", "Unterminated SQL bracketed identifier", {}, 1);
			}
			const value = sql.slice(i + 1, closeIdx);
			i = closeIdx + 1;
			tokens.push({ type: "ident", value, start, end: i, depth });
			continue;
		}

		if (ch === "(") {
			tokens.push({ type: "lparen", value: "(", start: i, end: i + 1, depth });
			depth += 1;
			i += 1;
			continue;
		}

		if (ch === ")") {
			depth -= 1;
			tokens.push({ type: "rparen", value: ")", start: i, end: i + 1, depth });
			i += 1;
			continue;
		}

		if (ch === ";") {
			tokens.push({ type: "semicolon", value: ";", start: i, end: i + 1, depth });
			i += 1;
			continue;
		}

		if (ch === ",") {
			tokens.push({ type: "comma", value: ",", start: i, end: i + 1, depth });
			i += 1;
			continue;
		}

		if (ch === ".") {
			tokens.push({ type: "dot", value: ".", start: i, end: i + 1, depth });
			i += 1;
			continue;
		}

		if (ch === "=") {
			tokens.push({ type: "eq", value: "=", start: i, end: i + 1, depth });
			i += 1;
			continue;
		}

		// Hex blob literal: X'...' / x'...'
		if ((ch === "X" || ch === "x") && sql[i + 1] === "'") {
			const start = i;
			i += 2;
			let value = "";
			let closed = false;
			while (i < len) {
				if (sql[i] === "'") {
					i += 1;
					closed = true;
					break;
				}
				value += sql[i];
				i += 1;
			}
			if (!closed) {
				throw new DataqError("INVALID_SQL", "Unterminated SQL blob literal", {}, 1);
			}
			tokens.push({ type: "string", value, start, end: i, depth });
			continue;
		}

		if (isWordStart(ch)) {
			const start = i;
			i += 1;
			while (i < len && isWordPart(sql[i])) {
				i += 1;
			}
			const value = sql.slice(start, i);
			tokens.push({ type: "word", value, upper: value.toUpperCase(), start, end: i, depth });
			continue;
		}

		// Numbers or operators
		const start = i;
		i += 1;
		tokens.push({ type: "punct", value: ch, start, end: i, depth });
	}

	return tokens;
}

function skipBalancedParens(tokens, openIdx) {
	if (tokens[openIdx]?.type !== "lparen") {
		return -1;
	}
	const baseDepth = tokens[openIdx].depth;
	let i = openIdx + 1;
	while (i < tokens.length) {
		if (tokens[i].type === "rparen" && tokens[i].depth === baseDepth) {
			return i + 1;
		}
		i += 1;
	}
	return -1;
}

function validateReadOnlyPragma(tokens, startIdx) {
	let idx = startIdx + 1;
	if (tokens[idx]?.type === "word" && tokens[idx + 1]?.type === "dot") {
		if (tokens[idx].upper !== "MAIN") {
			throw new DataqError(
				"READ_ONLY_VIOLATION",
				`PRAGMA schema '${tokens[idx].value}' is not allowed; only main schema read-only PRAGMAs are permitted`,
				{ schema: tokens[idx].value },
				1,
			);
		}
		idx += 2;
	}

	const nameTok = tokens[idx];
	if (!nameTok || (nameTok.type !== "word" && nameTok.type !== "ident")) {
		throw new DataqError(
			"READ_ONLY_VIOLATION",
			"Invalid or disallowed PRAGMA statement; only PRAGMA table_info, index_list, and table_list are permitted",
			{},
			1,
		);
	}

	const pragmaName = (nameTok.type === "word" ? nameTok.upper : nameTok.value.toUpperCase());
	if (!ALLOWED_READONLY_PRAGMAS.has(pragmaName)) {
		throw new DataqError(
			"READ_ONLY_VIOLATION",
			`PRAGMA '${nameTok.value}' is not allowed; only read-only PRAGMA table_info, index_list, and table_list are permitted`,
			{ pragma: nameTok.value, allowed: ["table_info", "index_list", "table_list"] },
			1,
		);
	}

	const rest = tokens.slice(idx + 1);
	if (rest.length === 0) {
		return { kind: "PRAGMA", supportsAutoLimit: false };
	}

	if (
		rest.length === 3 &&
		rest[0].type === "lparen" &&
		(rest[1].type === "word" || rest[1].type === "ident" || rest[1].type === "string") &&
		rest[2].type === "rparen"
	) {
		return { kind: "PRAGMA", supportsAutoLimit: false };
	}

	throw new DataqError(
		"READ_ONLY_VIOLATION",
		`Disallowed PRAGMA syntax for '${nameTok.value}'; assignment and extra clauses are not permitted`,
		{ pragma: nameTok.value },
		1,
	);
}

function validateWithStatement(tokens, startIdx) {
	let i = startIdx + 1;
	if (tokens[i]?.type === "word" && tokens[i].upper === "RECURSIVE") {
		i += 1;
	}

	let parsedCte = false;
	while (i < tokens.length) {
		const nameTok = tokens[i];
		if (!nameTok || (nameTok.type !== "word" && nameTok.type !== "ident")) {
			break;
		}
		i += 1;

		// Optional CTE column list: cte(a, b)
		if (tokens[i]?.type === "lparen") {
			const afterCols = skipBalancedParens(tokens, i);
			if (afterCols === -1) {
				throw new DataqError("INVALID_SQL", "Unbalanced parentheses in WITH CTE column list", {}, 1);
			}
			i = afterCols;
		}

		if (tokens[i]?.type !== "word" || tokens[i].upper !== "AS") {
			break;
		}
		i += 1;

		// Optional [NOT] MATERIALIZED
		if (tokens[i]?.type === "word" && tokens[i].upper === "NOT") {
			i += 1;
		}
		if (tokens[i]?.type === "word" && tokens[i].upper === "MATERIALIZED") {
			i += 1;
		}

		if (tokens[i]?.type !== "lparen") {
			break;
		}
		const afterBody = skipBalancedParens(tokens, i);
		if (afterBody === -1) {
			throw new DataqError("INVALID_SQL", "Unbalanced parentheses in WITH CTE body", {}, 1);
		}
		i = afterBody;
		parsedCte = true;

		if (tokens[i]?.type === "comma") {
			i += 1;
			continue;
		}
		break;
	}

	const mainVerb = tokens[i];
	if (parsedCte && mainVerb?.type === "word" && mainVerb.upper === "SELECT") {
		return { kind: "WITH", supportsAutoLimit: true };
	}

	throw new DataqError(
		"READ_ONLY_VIOLATION",
		"WITH statements may only execute read-only SELECT queries",
		{ keyword: mainVerb?.upper ?? mainVerb?.value ?? null },
		1,
	);
}

function validateStatementTokens(tokens, startIdx, allowExplain) {
	const first = tokens[startIdx];
	if (!first) {
		throw new DataqError("INVALID_SQL", "Incomplete SQL statement", {}, 1);
	}
	if (first.type !== "word") {
		throw new DataqError(
			"READ_ONLY_VIOLATION",
			`Read-only violation: unexpected token '${first.value}' at start of statement`,
			{ token: first.value },
			1,
		);
	}

	const kw = first.upper;
	if (kw === "SELECT") {
		return { kind: "SELECT", supportsAutoLimit: true };
	}
	if (kw === "WITH") {
		return validateWithStatement(tokens, startIdx);
	}
	if (kw === "PRAGMA") {
		return validateReadOnlyPragma(tokens, startIdx);
	}
	if (kw === "EXPLAIN") {
		if (!allowExplain) {
			throw new DataqError(
				"READ_ONLY_VIOLATION",
				"Nested EXPLAIN statements are not allowed",
				{},
				1,
			);
		}
		let nextIdx = startIdx + 1;
		if (
			tokens[nextIdx]?.type === "word" &&
			tokens[nextIdx].upper === "QUERY" &&
			tokens[nextIdx + 1]?.type === "word" &&
			tokens[nextIdx + 1].upper === "PLAN"
		) {
			nextIdx += 2;
		}
		if (nextIdx >= tokens.length) {
			throw new DataqError("INVALID_SQL", "EXPLAIN requires a read-only target statement", {}, 1);
		}
		validateStatementTokens(tokens, nextIdx, false);
		return { kind: "EXPLAIN", supportsAutoLimit: false };
	}

	throw new DataqError(
		"READ_ONLY_VIOLATION",
		`Read-only violation: '${first.value}' statements are not permitted`,
		{
			keyword: kw,
			allowed: [
				"SELECT",
				"WITH",
				"EXPLAIN",
				"PRAGMA table_info",
				"PRAGMA index_list",
				"PRAGMA table_list",
			],
		},
		1,
	);
}

function validateAndPrepareSql(rawSql, limit) {
	const tokens = tokenizeSql(rawSql);
	if (tokens.length === 0) {
		throw new DataqError("INVALID_SQL", "SQL statement is empty", {}, 1);
	}

	for (let i = 0; i < tokens.length; i += 1) {
		if (tokens[i].type === "semicolon" && i !== tokens.length - 1) {
			throw new DataqError(
				"MULTI_STATEMENT_BLOCKED",
				"Multiple SQL statements are not allowed",
				{ hint: "Execute a single read-only SQL statement per invocation." },
				1,
			);
		}
	}

	const effectiveTokens =
		tokens[tokens.length - 1].type === "semicolon" ? tokens.slice(0, -1) : tokens;
	if (effectiveTokens.length === 0) {
		throw new DataqError("INVALID_SQL", "SQL statement is empty", {}, 1);
	}

	const { kind, supportsAutoLimit } = validateStatementTokens(effectiveTokens, 0, true);
	const cleanSql = rawSql.slice(
		effectiveTokens[0].start,
		effectiveTokens[effectiveTokens.length - 1].end,
	);

	const hasTopLevelLimit =
		supportsAutoLimit &&
		effectiveTokens.some((tok) => tok.depth === 0 && tok.type === "word" && tok.upper === "LIMIT");

	if (supportsAutoLimit && !hasTopLevelLimit) {
		return {
			kind,
			sql: `${cleanSql} LIMIT ${limit + 1}`,
			displayLimit: limit,
			autoLimit: true,
		};
	}

	return {
		kind,
		sql: cleanSql,
		displayLimit: null,
		autoLimit: false,
	};
}

function normalizeCellValue(val, maxCellChars = DEFAULT_MAX_CELL_CHARS) {
	if (val === null || val === undefined) {
		return null;
	}
	if (typeof val === "bigint") {
		const num = toSafeNumber(val);
		return typeof num === "string" ? truncateChars(num, maxCellChars) : num;
	}
	if (typeof val === "number" || typeof val === "boolean") {
		return val;
	}
	if (val instanceof Uint8Array) {
		const previewBytes = Math.min(val.byteLength, 16);
		const hex = Buffer.from(val.subarray(0, previewBytes)).toString("hex");
		const suffix = val.byteLength > previewBytes ? "…" : "";
		const formatted =
			val.byteLength === 0
				? "<blob 0B>"
				: `<blob ${val.byteLength}B 0x${hex}${suffix}>`;
		return truncateChars(formatted, maxCellChars);
	}
	return truncateChars(String(val), maxCellChars);
}

function executeReadOnlyQuery(db, prepared, rawPath) {
	try {
		const stmt = db.prepare(prepared.sql);
		stmt.setReadBigInts(true);
		const rawRows = stmt.all();

		let moreRowsAvailable = false;
		let boundedRows = rawRows;
		if (prepared.autoLimit && rawRows.length > prepared.displayLimit) {
			moreRowsAvailable = true;
			boundedRows = rawRows.slice(0, prepared.displayLimit);
		}

		let columns;
		if (boundedRows.length > 0) {
			columns = Object.keys(boundedRows[0]);
		} else {
			const metaCols = typeof stmt.columns === "function" ? stmt.columns() : [];
			const seen = new Set();
			columns = [];
			for (const c of metaCols) {
				if (!seen.has(c.name)) {
					seen.add(c.name);
					columns.push(c.name);
				}
			}
		}

		const rows = boundedRows.map((rawRow) => {
			const normalized = {};
			for (const col of columns) {
				const rawVal = Object.hasOwn(rawRow, col) ? rawRow[col] : undefined;
				setOwnProp(normalized, col, normalizeCellValue(rawVal));
			}
			return normalized;
		});

		return {
			mode: "query",
			columns,
			rows,
			total: rows.length,
			autoLimit: prepared.autoLimit ? prepared.displayLimit : null,
			moreRowsAvailable,
		};
	} catch (err) {
		rethrowSqliteError(err, rawPath, "SQLite query failed");
	}
}

function packTableWithNotice(prefix, rowLines, maxBytes, makeNotice, fallbackText) {
	const prefixBytes = utf8ByteLength(prefix);
	const keptLines = [];
	let usedBytes = prefixBytes;
	for (let i = 0; i < rowLines.length; i += 1) {
		const lineBytes = utf8ByteLength(rowLines[i]);
		const nextNoticeBytes = utf8ByteLength(makeNotice(i + 1));
		if (usedBytes + lineBytes + nextNoticeBytes <= maxBytes) {
			keptLines.push(rowLines[i]);
			usedBytes += lineBytes;
		} else {
			break;
		}
	}

	const notice = makeNotice(keptLines.length);
	if (prefixBytes + utf8ByteLength(notice) <= maxBytes) {
		return `${prefix}${keptLines.join("")}${notice}`;
	}
	return clipLinesToBytes(fallbackText, maxBytes, `... (truncated to ${maxBytes}B)\n`).text;
}

function renderQueryTable(result, maxBytes) {
	const { columns, rows, autoLimit, moreRowsAvailable } = result;
	if (rows.length === 0) {
		if (columns.length === 0) {
			return clipLinesToBytes("(0 rows)\n", maxBytes).text;
		}
		const emptyTable = `${renderMarkdownTableHeader(columns)}(0 rows)\n`;
		return clipLinesToBytes(emptyTable, maxBytes).text;
	}

	const header = renderMarkdownTableHeader(columns);
	const rowLines = rows.map((row) =>
		renderMarkdownTableRow(
			columns.map((col) => formatTableCell(Object.hasOwn(row, col) ? row[col] : undefined)),
		),
	);

	const limitFooter = moreRowsAvailable
		? `\n... (truncated: showing ${rows.length} rows; auto LIMIT ${autoLimit} reached, pass --limit <n> up to ${MAX_SQLITE_LIMIT} or explicit LIMIT)\n`
		: "";

	const fullText = `${header}${rowLines.join("")}${limitFooter}`;
	if (utf8ByteLength(fullText) <= maxBytes) {
		return fullText;
	}

	const total = rows.length;
	const plus = moreRowsAvailable ? "+" : "";
	const makeNotice = (kept) => {
		const omitted = total - kept;
		if (omitted === 0 && moreRowsAvailable) {
			return `\n... (truncated: showing ${kept} rows; auto LIMIT ${autoLimit} reached)\n`;
		}
		return `\n... (truncated: showing ${kept} of ${total}${plus} rows, ${omitted}${plus} rows omitted due to ${maxBytes}B budget; use --max-bytes or narrow SQL)\n`;
	};

	return packTableWithNotice(header, rowLines, maxBytes, makeNotice, fullText);
}

function renderQueryJson(result, maxBytes) {
	const { columns, rows, autoLimit, moreRowsAvailable } = result;
	const fullPayload = {
		mode: "query",
		columns,
		rows,
		returned: rows.length,
		total: rows.length,
		...(autoLimit !== null ? { autoLimit } : {}),
		...(moreRowsAvailable ? { moreRowsAvailable: true } : {}),
		truncated: moreRowsAvailable,
	};
	const fullJson = `${JSON.stringify(fullPayload)}\n`;
	if (utf8ByteLength(fullJson) <= maxBytes) {
		return fullJson;
	}

	const total = rows.length;
	const buildReduced = (count) =>
		`${JSON.stringify({
			mode: "query",
			columns,
			rows: rows.slice(0, count),
			returned: count,
			total,
			...(autoLimit !== null ? { autoLimit } : {}),
			...(moreRowsAvailable ? { moreRowsAvailable: true } : {}),
			truncated: true,
			truncatedRows: total - count,
			maxBytes,
		})}\n`;

	const minimal = `${JSON.stringify({
		mode: "query",
		returned: 0,
		total,
		truncated: true,
		truncatedRows: total,
	})}\n`;

	return packJsonWithinBytes(total, maxBytes, buildReduced, minimal);
}

function renderQueryJsonl(result, maxBytes) {
	const { rows, autoLimit, moreRowsAvailable } = result;
	if (rows.length === 0) {
		return "";
	}
	const lines = rows.map((row) => `${JSON.stringify(row)}\n`);
	const total = rows.length;
	const makeMeta = (kept) => {
		const omittedRows = total - kept;
		if (omittedRows === 0 && !moreRowsAvailable) {
			return "";
		}
		return `${JSON.stringify({
			_truncated: true,
			returned: kept,
			omittedRows,
			...(moreRowsAvailable ? { moreRowsAvailable: true, autoLimit } : {}),
			...(omittedRows > 0 ? { maxBytes } : {}),
			hint:
				moreRowsAvailable && omittedRows === 0
					? `Auto LIMIT ${autoLimit} reached; pass --limit <n> up to ${MAX_SQLITE_LIMIT} or explicit LIMIT.`
					: "Use --max-bytes, --limit, or narrow SQL.",
		})}\n`;
	};

	return packJsonlLinesWithinBytes(lines, maxBytes, makeMeta);
}

function renderQuery(result, { format, maxBytes }) {
	if (format === "json") {
		return renderQueryJson(result, maxBytes);
	}
	if (format === "jsonl") {
		return renderQueryJsonl(result, maxBytes);
	}
	return renderQueryTable(result, maxBytes);
}

function validateDatabasePath(rawPath) {
	if (rawPath === "-") {
		throw new DataqError(
			"INVALID_ARGUMENT",
			"sqlite requires a local database file path; stdin ('-') is not supported",
			{ path: rawPath },
			2,
		);
	}
	if (rawPath === ":memory:") {
		throw new DataqError(
			"INVALID_ARGUMENT",
			"In-memory ':memory:' database is not supported; provide a local file path",
			{ path: rawPath },
			2,
		);
	}
	if (/^file:/i.test(rawPath)) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			"SQLite URI paths (file:...) are not allowed; provide a direct local file path",
			{ path: rawPath },
			2,
		);
	}

	let stats;
	try {
		stats = statSync(rawPath);
	} catch (err) {
		if (err && err.code === "ENOENT") {
			throw new DataqError(
				"FILE_NOT_FOUND",
				`SQLite database file not found: ${rawPath}`,
				{ path: rawPath },
				1,
			);
		}
		throw new DataqError(
			"IO_ERROR",
			`Unable to access SQLite database file: ${err.message}`,
			{ path: rawPath },
			1,
		);
	}

	if (stats.isDirectory()) {
		throw new DataqError(
			"INVALID_INPUT",
			`Path is a directory, not a SQLite database file: ${rawPath}`,
			{ path: rawPath },
			1,
		);
	}

	const resolvedPath = resolve(rawPath);
	if (stats.size > 0) {
		const header = Buffer.alloc(SQLITE_HEADER_BYTES);
		let bytesRead = 0;
		const fd = openSync(resolvedPath, "r");
		try {
			bytesRead = readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
		} finally {
			closeSync(fd);
		}
		if (!isSqliteBuffer(header.subarray(0, bytesRead))) {
			throw new DataqError(
				"INVALID_SQLITE_DB",
				`File is not a valid SQLite 3 database: ${rawPath}`,
				{ path: rawPath },
				1,
			);
		}
	}

	return resolvedPath;
}

function openReadOnlyDb(resolvedPath, rawPath) {
	let db;
	try {
		db = new DatabaseSync(resolvedPath, { readOnly: true, timeout: 2000 });
		if (typeof db.enableDefensive === "function") {
			db.enableDefensive(true);
		}
		db.exec("PRAGMA query_only = ON");
		return db;
	} catch (err) {
		if (db) {
			try {
				db.close();
			} catch {
				// Ignore secondary close error.
			}
		}
		rethrowSqliteError(err, rawPath, "Failed to open SQLite database in read-only mode");
	}
}

function inspectDatabaseSchema(db, rawPath) {
	let tableRows;
	try {
		tableRows = db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.all();
	} catch (err) {
		rethrowSqliteError(err, rawPath, "Failed to inspect database schema");
	}

	const tables = [];
	for (const row of tableRows) {
		const name = String(row.name);
		const quoted = quoteIdent(name);

		let rowCount = null;
		let countError = null;
		try {
			const countStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoted}`);
			countStmt.setReadBigInts(true);
			const countRow = countStmt.get();
			rowCount = countRow ? toSafeNumber(countRow.cnt) : 0;
		} catch (err) {
			countError = err instanceof Error ? err.message : String(err);
		}

		let rawCols = [];
		try {
			rawCols = db.prepare(`PRAGMA table_info(${quoted})`).all();
		} catch {
			rawCols = [];
		}

		const columns = rawCols.map((col) => ({
			name: String(col.name),
			type: col.type === null || col.type === undefined ? "" : String(col.type),
			pk: Number(col.pk ?? 0),
			notnull: Boolean(col.notnull),
			default: col.dflt_value === null || col.dflt_value === undefined ? null : String(col.dflt_value),
		}));

		tables.push({
			name,
			rowCount,
			...(countError ? { countError } : {}),
			columns,
		});
	}

	return {
		mode: "schema",
		database: rawPath,
		tableCount: tables.length,
		tables,
	};
}

function formatColumnDefinition(col, hasCompositePk) {
	const parts = [col.name];
	if (col.type) {
		parts.push(col.type);
	}
	if (col.pk > 0) {
		parts.push(hasCompositePk ? `PK(${col.pk})` : "PK");
	}
	if (col.notnull) {
		parts.push("NOT NULL");
	}
	if (col.default !== null) {
		parts.push(`DEFAULT ${col.default}`);
	}
	return parts.join(" ");
}

function formatTableColumnsSummary(columns) {
	const pkCount = columns.filter((col) => col.pk > 0).length;
	const hasCompositePk = pkCount > 1;
	return columns.map((col) => formatColumnDefinition(col, hasCompositePk)).join(", ");
}

function renderSchemaTable(model, maxBytes) {
	const metaHeader = `database: ${model.database}\ntables: ${model.tableCount}\n`;
	if (model.tables.length === 0) {
		return clipLinesToBytes(`${metaHeader}(no user tables)\n`, maxBytes).text;
	}

	const tableHeader = `\n${renderMarkdownTableHeader(["table", "rows", "columns"])}`;
	const prefix = `${metaHeader}${tableHeader}`;
	const rowLines = model.tables.map((t) => {
		const rowsCell = t.rowCount === null ? "error" : String(t.rowCount);
		const colsSummary = formatTableColumnsSummary(t.columns);
		return renderMarkdownTableRow([
			escapeMarkdownCell(t.name),
			rowsCell,
			escapeMarkdownCell(colsSummary),
		]);
	});

	const fullText = `${prefix}${rowLines.join("")}`;
	if (utf8ByteLength(fullText) <= maxBytes) {
		return fullText;
	}

	const total = model.tables.length;
	const makeNotice = (kept) =>
		`\n... (truncated: showing ${kept} of ${total} tables, ${total - kept} tables omitted due to ${maxBytes}B budget; use --max-bytes to increase)\n`;

	return packTableWithNotice(prefix, rowLines, maxBytes, makeNotice, fullText);
}

function renderSchemaJson(model, maxBytes) {
	const fullPayload = {
		mode: "schema",
		database: model.database,
		tableCount: model.tableCount,
		tables: model.tables,
		truncated: false,
	};
	const fullJson = `${JSON.stringify(fullPayload)}\n`;
	if (utf8ByteLength(fullJson) <= maxBytes) {
		return fullJson;
	}

	const total = model.tables.length;
	const buildReduced = (count) =>
		`${JSON.stringify({
			mode: "schema",
			database: model.database,
			tableCount: model.tableCount,
			tables: model.tables.slice(0, count),
			returned: count,
			truncated: true,
			truncatedTables: total - count,
			maxBytes,
		})}\n`;

	const minimal = `${JSON.stringify({
		mode: "schema",
		tableCount: model.tableCount,
		truncated: true,
		truncatedTables: total,
	})}\n`;

	return packJsonWithinBytes(total, maxBytes, buildReduced, minimal);
}

function renderSchemaJsonl(model, maxBytes) {
	if (model.tables.length === 0) {
		return "";
	}
	const lines = model.tables.map((t) => `${JSON.stringify(t)}\n`);
	const total = model.tables.length;
	const makeMeta = (kept) => {
		const omittedTables = total - kept;
		if (omittedTables === 0) {
			return "";
		}
		return `${JSON.stringify({
			_truncated: true,
			returned: kept,
			omittedTables,
			maxBytes,
		})}\n`;
	};

	return packJsonlLinesWithinBytes(lines, maxBytes, makeMeta);
}

function renderSchema(model, { format, maxBytes }) {
	if (format === "json") {
		return renderSchemaJson(model, maxBytes);
	}
	if (format === "jsonl") {
		return renderSchemaJsonl(model, maxBytes);
	}
	return renderSchemaTable(model, maxBytes);
}

export async function runSqliteCommand(argv, io) {
	const { values, positionals } = parseCliArgs(argv, {
		"--sql": { type: "string" },
		"--limit": { type: "string" },
		"--format": { type: "string" },
		"--max-bytes": { type: "string" },
	});

	if (values.help) {
		io.stdout.write(SQLITE_USAGE);
		return 0;
	}

	const rawPath = requireSinglePositional(positionals, "sqlite", {
		missingMsg: "sqlite requires a local database file path",
		extraNoun: "database file path",
		hint: "Usage: dataq sqlite <db-file> [--sql <statement>] [--limit 50] [--format table]",
	});

	const format = parseOutputFormat(values["--format"], {
		defaultFormat: "table",
		cmdName: "sqlite",
	});

	const limit =
		values["--limit"] !== undefined
			? parseBoundedInt(values["--limit"], "--limit", { min: 1, max: MAX_SQLITE_LIMIT })
			: DEFAULT_SQLITE_LIMIT;

	const maxBytes = parseMaxBytes(values["--max-bytes"], DEFAULT_QUERY_MAX_BYTES);
	const resolvedPath = validateDatabasePath(rawPath);

	if (values["--sql"] === undefined) {
		const db = openReadOnlyDb(resolvedPath, rawPath);
		try {
			const schema = inspectDatabaseSchema(db, rawPath);
			io.stdout.write(renderSchema(schema, { format, maxBytes }));
			return 0;
		} finally {
			db.close();
		}
	}

	const prepared = validateAndPrepareSql(values["--sql"], limit);
	const db = openReadOnlyDb(resolvedPath, rawPath);
	try {
		const result = executeReadOnlyQuery(db, prepared, rawPath);
		io.stdout.write(renderQuery(result, { format, maxBytes }));
		return 0;
	} finally {
		db.close();
	}
}
