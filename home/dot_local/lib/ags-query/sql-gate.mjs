import {
	AgsQueryError,
	SANDHUB_PRODUCTION_REGIONS,
	formatOffsetSuffix,
	unwrapUpstreamPayload,
} from "./shared.mjs";

const DEFAULT_MAX_EXECUTION_TIME_MS = 10_000;
const FUTURE_TIME_WARNING_THRESHOLD_MS = 10 * 60 * 1000;
const TIMEZONE_DRIFT_GRACE_MS = 5_000;

const TIMEZONE_PROBE_SQL =
	"SELECT @@session.time_zone AS sess_tz, @@system_time_zone AS sys_tz, NOW() AS db_now, UTC_TIMESTAMP() AS utc_now";

const INVALID_DATETIME_LITERAL_RE =
	/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

const PLAIN_DATETIME_LITERAL_RE =
	/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?$/;

const STATEMENT_VERBS = new Set([
	"SELECT",
	"WITH",
	"INSERT",
	"UPDATE",
	"DELETE",
	"REPLACE",
	"TABLE",
	"FOR",
]);

export const STRIPPED_BYPASS_KEYS = Object.freeze([
	"allow_full_scan",
	"allowFullScan",
	"skip_explain",
	"skipExplain",
	"bypass_explain",
	"bypassExplain",
	"bypass_gate",
	"bypassGate",
	"no_explain",
	"noExplain",
	"max_execution_time_ms",
	"maxExecutionTimeMs",
]);

export function stripBypassArgs(args) {
	const clean = args && typeof args === "object" ? { ...args } : {};
	for (const key of STRIPPED_BYPASS_KEYS) {
		delete clean[key];
	}
	return clean;
}

function isWordStart(ch) {
	return (
		(ch >= "a" && ch <= "z") ||
		(ch >= "A" && ch <= "Z") ||
		ch === "_"
	);
}

function isWordPart(ch) {
	return (
		isWordStart(ch) ||
		(ch >= "0" && ch <= "9") ||
		ch === "$"
	);
}

function tokenizeSql(sql) {
	const tokens = [];
	const len = sql.length;
	let i = 0;

	while (i < len) {
		const ch = sql[i];

		// Whitespace
		if (ch <= " ") {
			i += 1;
			continue;
		}

		// Line comment: --
		if (ch === "-" && sql[i + 1] === "-") {
			const start = i;
			i += 2;
			while (i < len && sql[i] !== "\n") {
				i += 1;
			}
			tokens.push({
				type: "comment",
				value: sql.slice(start, i),
				start,
				end: i,
			});
			continue;
		}

		// Line comment: #
		if (ch === "#") {
			const start = i;
			i += 1;
			while (i < len && sql[i] !== "\n") {
				i += 1;
			}
			tokens.push({
				type: "comment",
				value: sql.slice(start, i),
				start,
				end: i,
			});
			continue;
		}

		// Block comment / optimizer hint / MySQL conditional executable comment
		if (ch === "/" && sql[i + 1] === "*") {
			const start = i;
			const marker = sql[i + 2];
			i += 2;
			while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) {
				i += 1;
			}
			if (i < len) {
				i += 2;
			}
			const raw = sql.slice(start, i);
			const type =
				marker === "+"
					? "hint"
					: marker === "!"
						? "exec_comment"
						: "comment";
			tokens.push({ type, value: raw, start, end: i });
			continue;
		}

		// Single or double quoted string literal
		if (ch === "'" || ch === '"') {
			const quote = ch;
			const start = i;
			i += 1;
			let value = "";
			while (i < len) {
				const c = sql[i];
				if (c === "\\") {
					if (i + 1 < len) {
						value += sql[i + 1];
						i += 2;
					} else {
						i += 1;
					}
					continue;
				}
				if (c === quote) {
					if (sql[i + 1] === quote) {
						value += quote;
						i += 2;
						continue;
					}
					i += 1;
					break;
				}
				value += c;
				i += 1;
			}
			tokens.push({ type: "string", value, quote, start, end: i });
			continue;
		}

		// Backtick quoted identifier
		if (ch === "`") {
			const start = i;
			i += 1;
			let value = "";
			while (i < len) {
				if (sql[i] === "`") {
					if (sql[i + 1] === "`") {
						value += "`";
						i += 2;
						continue;
					}
					i += 1;
					break;
				}
				value += sql[i];
				i += 1;
			}
			tokens.push({ type: "ident", value, start, end: i });
			continue;
		}

		// Word (keyword or unquoted identifier)
		if (isWordStart(ch)) {
			const start = i;
			i += 1;
			while (i < len && isWordPart(sql[i])) {
				i += 1;
			}
			const value = sql.slice(start, i);
			tokens.push({
				type: "word",
				value,
				upper: value.toUpperCase(),
				start,
				end: i,
			});
			continue;
		}

		// Number literal
		if (ch >= "0" && ch <= "9") {
			const start = i;
			i += 1;
			while (i < len && ((sql[i] >= "0" && sql[i] <= "9") || sql[i] === ".")) {
				i += 1;
			}
			tokens.push({
				type: "number",
				value: sql.slice(start, i),
				start,
				end: i,
			});
			continue;
		}

		// Single-character punctuation/operator
		tokens.push({ type: "punct", value: ch, start: i, end: i + 1 });
		i += 1;
	}

	return tokens;
}

function hasExplainAnalyzeModifier(significant, allowBareTableName) {
	if (allowBareTableName && significant.length <= 2) {
		return false;
	}
	for (let i = 1; i < significant.length; i++) {
		const tok = significant[i];
		if (tok.type === "word") {
			if (tok.upper === "ANALYZE") {
				return true;
			}
			if (STATEMENT_VERBS.has(tok.upper)) {
				return false;
			}
		}
	}
	return false;
}

function findMainSelectAfterWith(significant) {
	let depth = 0;
	let state = "expect_as";

	for (let i = 1; i < significant.length; i++) {
		const tok = significant[i];

		if (state === "expect_as") {
			if (tok.type === "punct" && tok.value === "(") {
				depth += 1;
			} else if (tok.type === "punct" && tok.value === ")") {
				depth = Math.max(0, depth - 1);
			} else if (depth === 0 && tok.type === "word" && tok.upper === "AS") {
				state = "expect_body";
			}
			continue;
		}

		if (state === "expect_body") {
			if (tok.type === "punct" && tok.value === "(") {
				depth = 1;
				state = "in_body";
			} else if (tok.type === "word" && (tok.upper === "MATERIALIZED" || tok.upper === "NOT")) {
				// Allow optional [NOT] MATERIALIZED keyword before CTE body
				continue;
			} else {
				return null;
			}
			continue;
		}

		if (state === "in_body") {
			if (tok.type === "punct" && tok.value === "(") {
				depth += 1;
			} else if (tok.type === "punct" && tok.value === ")") {
				depth -= 1;
				if (depth === 0) {
					state = "after_body";
				}
			}
			continue;
		}

		// state === "after_body"
		if (tok.type === "punct" && tok.value === ",") {
			state = "expect_as";
			continue;
		}
		if (tok.type === "word" && tok.upper === "SELECT") {
			return tok;
		}
		if (tok.type === "punct" && tok.value === "(") {
			let j = i + 1;
			while (
				j < significant.length &&
				significant[j].type === "punct" &&
				significant[j].value === "("
			) {
				j += 1;
			}
			const inner = significant[j];
			if (inner && inner.type === "word" && inner.upper === "SELECT") {
				return inner;
			}
			return null;
		}
		return null;
	}

	return null;
}

function resolveMaxExecutionTimeMs({ mode, maxExecutionTimeMs }) {
	if (mode !== "cli" || maxExecutionTimeMs === undefined) {
		return DEFAULT_MAX_EXECUTION_TIME_MS;
	}
	const num = Number(maxExecutionTimeMs);
	if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid max_execution_time_ms: ${String(maxExecutionTimeMs)}. Expected a positive integer.`,
			{ tripCircuit: false },
		);
	}
	return num;
}

function injectMaxExecutionTime(classified, maxExecutionTimeMs) {
	const sql = classified.trimmedSql;
	const ms = maxExecutionTimeMs;

	// If any optimizer hint block already specifies MAX_EXECUTION_TIME, preserve as-is.
	for (const tok of classified.bodyTokens) {
		if (tok.type === "hint" && /\bMAX_EXECUTION_TIME\s*\(/i.test(tok.value)) {
			return sql;
		}
	}

	const selectTok = classified.mainSelectToken;
	if (!selectTok) return sql;

	// Check if there is an existing /*+ ... */ optimizer hint right after main SELECT.
	const selectIdx = classified.bodyTokens.indexOf(selectTok);
	const nextTok = selectIdx >= 0 ? classified.bodyTokens[selectIdx + 1] : null;
	if (nextTok && nextTok.type === "hint") {
		const inner = nextTok.value.slice(3, -2).trim();
		const mergedHint = inner
			? `/*+ MAX_EXECUTION_TIME(${ms}) ${inner} */`
			: `/*+ MAX_EXECUTION_TIME(${ms}) */`;
		return `${sql.slice(0, nextTok.start)}${mergedHint}${sql.slice(nextTok.end)}`;
	}

	return `${sql.slice(0, selectTok.end)} /*+ MAX_EXECUTION_TIME(${ms}) */${sql.slice(selectTok.end)}`;
}

function classifySql(rawSql) {
	if (typeof rawSql !== "string" || rawSql.trim().length === 0) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			"SQL statement must be a non-empty string.",
			{ tripCircuit: false },
		);
	}

	const tokens = tokenizeSql(rawSql);
	const significant = tokens.filter((t) => t.type !== "comment");

	// Reject any non-trailing semicolon (multi-statement SQL) outside string literals & comments.
	for (let i = 0; i < significant.length; i++) {
		const tok = significant[i];
		if (tok.type === "punct" && tok.value === ";") {
			if (i < significant.length - 1) {
				throw new AgsQueryError(
					"MULTI_STATEMENT_BLOCKED",
					"Multi-statement SQL is not allowed. Submit a single read-only statement.",
					{ tripCircuit: false },
				);
			}
		}
		if (tok.type === "exec_comment" && tok.value.includes(";")) {
			throw new AgsQueryError(
				"MULTI_STATEMENT_BLOCKED",
				"Semicolons inside MySQL conditional comments are not allowed.",
				{ tripCircuit: false },
			);
		}
	}

	// Trim optional single trailing semicolon
	let statementEnd = rawSql.length;
	const bodyTokens = [...significant];
	if (
		bodyTokens.length > 0 &&
		bodyTokens[bodyTokens.length - 1].type === "punct" &&
		bodyTokens[bodyTokens.length - 1].value === ";"
	) {
		const semi = bodyTokens.pop();
		statementEnd = semi.start;
	}

	if (bodyTokens.length === 0) {
		throw new AgsQueryError(
			"READ_ONLY_VIOLATION",
			"SQL statement is empty after stripping comments.",
			{ tripCircuit: false },
		);
	}

	const first = bodyTokens[0];
	if (first.type !== "word") {
		throw new AgsQueryError(
			"READ_ONLY_VIOLATION",
			`Only read-only SELECT/WITH/SHOW/DESC/DESCRIBE/EXPLAIN statements are allowed (found "${first.value}").`,
			{ details: { first_token: first.value }, tripCircuit: false },
		);
	}

	const lead = first.upper;
	const strippedSql = rawSql.slice(first.start, statementEnd).trim();
	const trimmedSql = rawSql.slice(0, statementEnd).trimEnd();

	if (lead === "EXPLAIN") {
		if (hasExplainAnalyzeModifier(bodyTokens, false)) {
			throw new AgsQueryError(
				"EXPLAIN_ANALYZE_BLOCKED",
				"EXPLAIN ANALYZE executes the query and is unconditionally blocked. Use plain EXPLAIN instead.",
				{ tripCircuit: false },
			);
		}
		return {
			kind: "passthrough",
			leadKeyword: "EXPLAIN",
			tokens,
			bodyTokens,
			strippedSql,
			trimmedSql,
		};
	}

	if (lead === "DESC" || lead === "DESCRIBE") {
		if (hasExplainAnalyzeModifier(bodyTokens, true)) {
			throw new AgsQueryError(
				"EXPLAIN_ANALYZE_BLOCKED",
				"DESCRIBE/DESC ANALYZE executes the query and is unconditionally blocked.",
				{ tripCircuit: false },
			);
		}
		return {
			kind: "passthrough",
			leadKeyword: lead,
			tokens,
			bodyTokens,
			strippedSql,
			trimmedSql,
		};
	}

	if (lead === "SHOW") {
		return {
			kind: "passthrough",
			leadKeyword: "SHOW",
			tokens,
			bodyTokens,
			strippedSql,
			trimmedSql,
		};
	}

	if (lead === "SELECT") {
		return {
			kind: "query",
			leadKeyword: "SELECT",
			mainSelectToken: first,
			tokens,
			bodyTokens,
			strippedSql,
			trimmedSql,
		};
	}

	if (lead === "WITH") {
		const mainSelectToken = findMainSelectAfterWith(bodyTokens);
		if (!mainSelectToken) {
			throw new AgsQueryError(
				"READ_ONLY_VIOLATION",
				"WITH queries must conclude with a read-only SELECT statement.",
				{ details: { first_keyword: "WITH" }, tripCircuit: false },
			);
		}
		return {
			kind: "query",
			leadKeyword: "WITH",
			mainSelectToken,
			tokens,
			bodyTokens,
			strippedSql,
			trimmedSql,
		};
	}

	throw new AgsQueryError(
		"READ_ONLY_VIOLATION",
		`Statement starting with "${lead}" is blocked. Only SELECT, WITH, SHOW, DESC, DESCRIBE, and plain EXPLAIN are permitted.`,
		{ details: { first_keyword: lead }, tripCircuit: false },
	);
}

const SMALL_TABLE_ROW_EXEMPTION = 50_000;
const MAX_ALLOWED_EXPLAIN_ROWS = 200_000;

const CONST_FOLD_EXTRA_PATTERNS = Object.freeze([
	"no matching row in const table",
	"impossible where",
	"select tables optimized away",
	"no tables used",
]);

const POINT_LOOKUP_TYPES = Object.freeze(new Set(["system", "const", "eq_ref"]));

function getRowField(row, targetKey) {
	if (!row || typeof row !== "object") return undefined;
	if (Object.prototype.hasOwnProperty.call(row, targetKey)) {
		return row[targetKey];
	}
	const lower = targetKey.toLowerCase();
	for (const [k, v] of Object.entries(row)) {
		if (k.toLowerCase() === lower) {
			return v;
		}
	}
	return undefined;
}

function parsePlanRowCount(raw) {
	if (raw === null || raw === undefined || raw === "") {
		return null;
	}
	if (typeof raw === "number") {
		return Number.isInteger(raw) && raw >= 0 ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (/^\d+$/.test(trimmed)) {
			const num = Number(trimmed);
			return Number.isSafeInteger(num) ? num : null;
		}
	}
	return null;
}

function evaluateExplainPlan(rows) {
	if (!Array.isArray(rows) || rows.length === 0) {
		return {
			allowed: false,
			violations: [
				{
					table: null,
					type: null,
					key: null,
					rows: null,
					extra: null,
					reasons: ["empty_or_unparseable_explain"],
					plan_row: null,
				},
			],
		};
	}

	const violations = [];
	for (const row of rows) {
		const tableRaw = getRowField(row, "table");
		const table =
			typeof tableRaw === "string" && tableRaw.trim() !== ""
				? tableRaw.trim()
				: null;
		const typeRaw = getRowField(row, "type");
		const typeStr =
			typeof typeRaw === "string" && typeRaw.trim() !== ""
				? typeRaw.trim()
				: null;
		const typeLower = typeStr ? typeStr.toLowerCase() : "";
		const keyRaw = getRowField(row, "key");
		const keyStr =
			typeof keyRaw === "string" && keyRaw.trim() !== "" ? keyRaw.trim() : null;
		const rowCount = parsePlanRowCount(getRowField(row, "rows"));
		const extraRaw = getRowField(row, "Extra");
		const extraStr =
			typeof extraRaw === "string" && extraRaw.trim() !== ""
				? extraRaw.trim()
				: null;
		const extraLower = extraStr ? extraStr.toLowerCase() : "";

		// Exemption 1: constant folding or unique-key point lookup
		const isConstFold = CONST_FOLD_EXTRA_PATTERNS.some((p) =>
			extraLower.includes(p),
		);
		if (isConstFold || POINT_LOOKUP_TYPES.has(typeLower)) {
			continue;
		}

		// Exemption 2: small table (non-null integer rows <= 50,000)
		if (rowCount !== null && rowCount <= SMALL_TABLE_ROW_EXEMPTION) {
			continue;
		}

		const reasons = [];
		if (keyStr === null) {
			reasons.push("missing_index");
		}
		if (typeLower === "all" || typeLower === "index") {
			reasons.push("full_scan");
		}
		if (rowCount === null) {
			reasons.push("unknown_rows");
		} else if (rowCount > MAX_ALLOWED_EXPLAIN_ROWS) {
			reasons.push("rows_exceed_limit");
		}
		if (extraLower.includes("using filesort")) {
			reasons.push("using_filesort");
		}
		if (extraLower.includes("using temporary")) {
			reasons.push("using_temporary");
		}

		if (reasons.length > 0) {
			violations.push({
				table,
				type: typeStr,
				key: keyStr,
				rows: rowCount,
				extra: extraStr,
				reasons,
				plan_row: row,
			});
		}
	}

	return {
		allowed: violations.length === 0,
		violations,
	};
}

const MAX_SHOW_INDEX_TABLES = 3;

const NON_ALIAS_KEYWORDS = Object.freeze(
	new Set([
		"WHERE",
		"JOIN",
		"INNER",
		"LEFT",
		"RIGHT",
		"FULL",
		"OUTER",
		"CROSS",
		"NATURAL",
		"STRAIGHT_JOIN",
		"ON",
		"USING",
		"GROUP",
		"ORDER",
		"HAVING",
		"LIMIT",
		"OFFSET",
		"UNION",
		"EXCEPT",
		"INTERSECT",
		"WINDOW",
		"FOR",
		"LOCK",
		"INTO",
		"SET",
		"FORCE",
		"USE",
		"IGNORE",
		"PARTITION",
		"AS",
	]),
);

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_$]+$/;

function isIdentToken(tok) {
	return Boolean(tok && (tok.type === "word" || tok.type === "ident"));
}

function escapeMysqlIdent(ident) {
	return `\`${String(ident).replace(/`/g, "``")}\``;
}

function extractSqlTableInfo(bodyTokens) {
	const cteNames = new Set();
	const tables = [];
	const aliasMap = new Map();

	// Collect CTE names from top-level WITH [RECURSIVE] cte_name [(cols)] AS (...)
	if (
		bodyTokens.length > 0 &&
		bodyTokens[0].type === "word" &&
		bodyTokens[0].upper === "WITH"
	) {
		let idx = 1;
		if (bodyTokens[idx]?.type === "word" && bodyTokens[idx].upper === "RECURSIVE") {
			idx += 1;
		}
		let depth = 0;
		let state = "expect_name";
		while (idx < bodyTokens.length) {
			const tok = bodyTokens[idx];
			if (state === "expect_name") {
				if (isIdentToken(tok)) {
					cteNames.add(tok.value.toLowerCase());
					state = "expect_as";
				}
				idx += 1;
				continue;
			}
			if (state === "expect_as") {
				if (tok.type === "punct" && tok.value === "(") depth += 1;
				else if (tok.type === "punct" && tok.value === ")") depth = Math.max(0, depth - 1);
				else if (depth === 0 && tok.type === "word" && tok.upper === "AS") {
					state = "expect_body";
				}
				idx += 1;
				continue;
			}
			if (state === "expect_body") {
				if (tok.type === "punct" && tok.value === "(") {
					depth = 1;
					state = "in_body";
				}
				idx += 1;
				continue;
			}
			// state === "in_body"
			if (tok.type === "punct" && tok.value === "(") {
				depth += 1;
			} else if (tok.type === "punct" && tok.value === ")") {
				depth -= 1;
				if (depth === 0) {
					const next = bodyTokens[idx + 1];
					if (next?.type === "punct" && next.value === ",") {
						state = "expect_name";
						idx += 2;
						continue;
					}
					break;
				}
			}
			idx += 1;
		}
	}

	// Scan FROM / JOIN table references across all nesting depths
	const parseTableFactor = (startIdx) => {
		let i = startIdx;
		if (i >= bodyTokens.length) return i;
		const first = bodyTokens[i];
		// Subquery in FROM/JOIN: skip '(' so inner FROMs are scanned by outer loop
		if (first.type === "punct" && first.value === "(") {
			return i + 1;
		}
		if (
			!isIdentToken(first) ||
			(first.type === "word" && NON_ALIAS_KEYWORDS.has(first.upper))
		) {
			return i;
		}

		let schema = null;
		let table = first.value;
		i += 1;

		if (
			bodyTokens[i]?.type === "punct" &&
			bodyTokens[i].value === "." &&
			isIdentToken(bodyTokens[i + 1])
		) {
			schema = table;
			table = bodyTokens[i + 1].value;
			i += 2;
		}

		// Optional PARTITION (...) clause before alias
		if (
			bodyTokens[i]?.type === "word" &&
			bodyTokens[i].upper === "PARTITION" &&
			bodyTokens[i + 1]?.type === "punct" &&
			bodyTokens[i + 1].value === "("
		) {
			i += 2;
			let d = 1;
			while (i < bodyTokens.length && d > 0) {
				if (bodyTokens[i].type === "punct" && bodyTokens[i].value === "(") d += 1;
				else if (bodyTokens[i].type === "punct" && bodyTokens[i].value === ")") d -= 1;
				i += 1;
			}
		}

		let alias = null;
		if (bodyTokens[i]?.type === "word" && bodyTokens[i].upper === "AS") {
			if (isIdentToken(bodyTokens[i + 1])) {
				alias = bodyTokens[i + 1].value;
				i += 2;
			}
		} else if (
			isIdentToken(bodyTokens[i]) &&
			!(
				bodyTokens[i].type === "word" &&
				NON_ALIAS_KEYWORDS.has(bodyTokens[i].upper)
			)
		) {
			alias = bodyTokens[i].value;
			i += 1;
		}

		const ref = { schema, table, alias };
		tables.push(ref);
		if (alias) {
			aliasMap.set(alias.toLowerCase(), { schema, table });
		}
		if (!aliasMap.has(table.toLowerCase())) {
			aliasMap.set(table.toLowerCase(), { schema, table });
		}
		return i;
	};

	for (let i = 0; i < bodyTokens.length; i++) {
		const tok = bodyTokens[i];
		if (tok.type !== "word") continue;
		if (tok.upper === "JOIN") {
			parseTableFactor(i + 1);
		} else if (tok.upper === "FROM") {
			let nextIdx = parseTableFactor(i + 1);
			while (
				bodyTokens[nextIdx]?.type === "punct" &&
				bodyTokens[nextIdx].value === ","
			) {
				nextIdx = parseTableFactor(nextIdx + 1);
			}
		}
	}

	return { cteNames, tables, aliasMap };
}

function resolveViolatingTables(
	violations,
	tableInfo,
	maxTables = MAX_SHOW_INDEX_TABLES,
) {
	const seen = new Set();
	const resolved = [];

	for (const v of violations) {
		const rawName = typeof v.table === "string" ? v.table.trim() : "";
		if (!rawName || rawName.startsWith("<")) {
			continue;
		}

		const mapped = tableInfo.aliasMap.get(rawName.toLowerCase());
		const schema = mapped?.schema ?? null;
		const table = mapped?.table ?? rawName;
		if (tableInfo.cteNames.has(table.toLowerCase())) {
			continue;
		}
		if (!SAFE_IDENTIFIER_RE.test(table)) {
			continue;
		}
		if (schema && !SAFE_IDENTIFIER_RE.test(schema)) {
			continue;
		}

		const dedupKey = `${schema ? schema.toLowerCase() : ""}::${table.toLowerCase()}`;
		if (seen.has(dedupKey)) {
			continue;
		}
		seen.add(dedupKey);
		resolved.push({ schema, table });
		if (resolved.length >= maxTables) {
			break;
		}
	}

	return resolved;
}

function parseShowIndexRows(rows) {
	if (!Array.isArray(rows)) return [];
	const byKey = new Map();

	for (const row of rows) {
		const keyNameRaw = getRowField(row, "Key_name");
		const keyName =
			typeof keyNameRaw === "string" ? keyNameRaw.trim() : "";
		if (!keyName) continue;

		const nonUniqueRaw = getRowField(row, "Non_unique");
		const unique =
			nonUniqueRaw === 0 ||
			nonUniqueRaw === "0" ||
			nonUniqueRaw === false;

		const seqRaw = getRowField(row, "Seq_in_index");
		const seq = Number.isFinite(Number(seqRaw)) ? Number(seqRaw) : 0;

		const colRaw = getRowField(row, "Column_name");
		const columnName =
			typeof colRaw === "string" && colRaw.trim() !== ""
				? colRaw.trim()
				: String(getRowField(row, "Expression") ?? "");

		const cardRaw = getRowField(row, "Cardinality");
		const cardinality =
			cardRaw !== null &&
			cardRaw !== undefined &&
			cardRaw !== "" &&
			Number.isFinite(Number(cardRaw))
				? Number(cardRaw)
				: null;

		let entry = byKey.get(keyName);
		if (!entry) {
			entry = { name: keyName, unique, cols: [] };
			byKey.set(keyName, entry);
		}
		entry.cols.push({ seq, columnName, cardinality });
	}

	const result = [];
	for (const entry of byKey.values()) {
		entry.cols.sort((a, b) => a.seq - b.seq);
		const columns = entry.cols
			.map((c) => c.columnName)
			.filter((name) => name.length > 0);
		let cardinality = null;
		for (const c of entry.cols) {
			if (c.cardinality !== null) {
				cardinality = c.cardinality;
			}
		}
		result.push({
			name: entry.name,
			unique: entry.unique,
			columns,
			cardinality,
		});
	}

	return result;
}

async function fetchShowIndexHints({
	transport,
	tables,
	database,
	region,
	timeoutMs,
}) {
	if (!tables || tables.length === 0) return [];

	const settled = await Promise.allSettled(
		tables.map(async ({ schema, table }) => {
			const target = schema
				? `${escapeMysqlIdent(schema)}.${escapeMysqlIdent(table)}`
				: escapeMysqlIdent(table);
			const raw = await transport.callTool(
				"ags",
				"execute_sql",
				{
					sql: `SHOW INDEX FROM ${target}`,
					...(database ? { database } : {}),
					...(region ? { region } : {}),
				},
				{ timeoutMs },
			);
			const { parsed } = unwrapUpstreamPayload(raw, {
				redact: transport.redact,
				secrets: transport.getSecrets(),
			});
			const rows =
				parsed && typeof parsed === "object" && Array.isArray(parsed.rows)
					? parsed.rows
					: [];
			return {
				table,
				indexes: parseShowIndexRows(rows),
			};
		}),
	);

	return settled.map((outcome, idx) => {
		const table = tables[idx].table;
		if (outcome.status === "fulfilled") {
			return outcome.value;
		}
		const err = outcome.reason;
		return {
			table,
			indexes: [],
			error: transport.redact(
				err instanceof Error ? err.message : String(err),
			),
		};
	});
}

function parseWallClockMs(raw) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	const m = trimmed.match(PLAIN_DATETIME_LITERAL_RE);
	if (!m) return null;
	const year = Number(m[1]);
	const month = Number(m[2]);
	const day = Number(m[3]);
	const hour = m[4] !== undefined ? Number(m[4]) : 0;
	const minute = m[5] !== undefined ? Number(m[5]) : 0;
	const second = m[6] !== undefined ? Number(m[6]) : 0;
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > 31 ||
		hour > 23 ||
		minute > 59 ||
		second > 59
	) {
		return null;
	}
	return Date.UTC(year, month - 1, day, hour, minute, second);
}

function formatWallClockMs(ms) {
	const d = new Date(ms);
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function resolveTimezoneOffset(sessTz, dbNowWallMs, utcNowWallMs) {
	if (typeof sessTz === "string") {
		const trimmed = sessTz.trim();
		if (/^[+-]\d{2}:\d{2}$/.test(trimmed)) {
			return trimmed;
		}
		if (trimmed.toUpperCase() === "UTC") {
			return "+00:00";
		}
	}
	if (dbNowWallMs !== null && utcNowWallMs !== null) {
		const diffMinutes = Math.round((dbNowWallMs - utcNowWallMs) / 60_000);
		const rounded = Math.round(diffMinutes / 15) * 15;
		return formatOffsetSuffix(rounded);
	}
	return null;
}

function inspectSqlDatetimeLiterals(bodyTokens) {
	const invalidLiterals = [];
	const plainLiterals = [];

	for (let i = 0; i < bodyTokens.length; i++) {
		const tok = bodyTokens[i];
		if (tok.type !== "string") continue;
		const trimmed = tok.value.trim();

		if (INVALID_DATETIME_LITERAL_RE.test(trimmed)) {
			invalidLiterals.push(trimmed);
			continue;
		}

		const m = trimmed.match(PLAIN_DATETIME_LITERAL_RE);
		if (!m) continue;
		const wallMs = parseWallClockMs(trimmed);
		if (wallMs === null) continue;

		const prev = i > 0 ? bodyTokens[i - 1] : null;
		const prevOp =
			prev?.type === "punct"
				? prev.value
				: prev?.type === "word"
					? prev.upper
					: null;
		plainLiterals.push({
			raw: trimmed,
			wallMs,
			hasTime: m[4] !== undefined,
			dateStr: `${m[1]}-${m[2]}-${m[3]}`,
			prevOp,
		});
	}

	if (invalidLiterals.length > 0) {
		throw new AgsQueryError(
			"INVALID_DATETIME_LITERAL",
			`SQL contains datetime literal(s) with timezone suffix (${invalidLiterals.join(", ")}), which causes implicit conversion or index/comparison errors on MySQL DATETIME columns. Use plain 'YYYY-MM-DD HH:MM:SS' in the database timezone.`,
			{
				details: {
					literals: invalidLiterals,
					hint: "Remove 'Z' or '±HH:MM' suffix and express the literal in the target database timezone as 'YYYY-MM-DD HH:MM:SS'.",
				},
				tripCircuit: false,
			},
		);
	}

	return plainLiterals;
}

function materializeTzAnchor(entry) {
	const elapsed = Math.max(0, Date.now() - entry.probedAtMs);
	const effectiveDbNowWallMs =
		entry.dbNowWallMs !== null
			? elapsed >= TIMEZONE_DRIFT_GRACE_MS
				? entry.dbNowWallMs + elapsed
				: entry.dbNowWallMs
			: null;
	const effectiveUtcNowWallMs =
		entry.utcNowWallMs !== null
			? elapsed >= TIMEZONE_DRIFT_GRACE_MS
				? entry.utcNowWallMs + elapsed
				: entry.utcNowWallMs
			: null;

	const dbNowStr =
		effectiveDbNowWallMs !== null
			? elapsed >= TIMEZONE_DRIFT_GRACE_MS
				? formatWallClockMs(effectiveDbNowWallMs)
				: entry.dbNowRaw
			: entry.dbNowRaw;
	const utcNowStr =
		effectiveUtcNowWallMs !== null
			? elapsed >= TIMEZONE_DRIFT_GRACE_MS
				? formatWallClockMs(effectiveUtcNowWallMs)
				: entry.utcNowRaw
			: entry.utcNowRaw;

	return {
		publicAnchor: {
			...(entry.database ? { database: entry.database } : {}),
			...(entry.region ? { region: entry.region } : {}),
			session_time_zone: entry.sessTz,
			system_time_zone: entry.sysTz,
			offset: entry.offset,
			db_now: dbNowStr,
			...(utcNowStr ? { utc_now: utcNowStr } : {}),
		},
		effectiveDbNowWallMs,
		offset: entry.offset,
		dbNowStr,
	};
}

export async function probeTimezoneCached({
	transport,
	policy,
	database,
	region,
	timeoutMs,
}) {
	const cache = policy?.timezoneCache ?? null;
	const pendingMap = policy?.inFlightTzProbes ?? null;
	const cacheKey = `${database || "default"}::${region || "default"}`;
	if (cache && cache.has(cacheKey)) {
		return materializeTzAnchor(cache.get(cacheKey));
	}

	if (pendingMap && pendingMap.has(cacheKey)) {
		const entry = await pendingMap.get(cacheKey);
		return entry ? materializeTzAnchor(entry) : null;
	}

	const probePromise = (async () => {
		try {
			const raw = await transport.callTool(
				"ags",
				"execute_sql",
				{
					sql: TIMEZONE_PROBE_SQL,
					...(database ? { database } : {}),
					...(region ? { region } : {}),
				},
				{ timeoutMs },
			);
			const { parsed } = unwrapUpstreamPayload(raw, {
				redact: transport.redact,
				secrets: transport.getSecrets(),
			});
			const rows =
				parsed && typeof parsed === "object" && Array.isArray(parsed.rows)
					? parsed.rows
					: null;
			if (!rows || rows.length === 0) {
				return null;
			}
			const row = rows[0];
			const sessTzRaw = getRowField(row, "sess_tz");
			const sysTzRaw = getRowField(row, "sys_tz");
			const dbNowRawVal = getRowField(row, "db_now");
			const utcNowRawVal = getRowField(row, "utc_now");
			const dbNowRaw =
				typeof dbNowRawVal === "string" && dbNowRawVal.trim() !== ""
					? dbNowRawVal.trim()
					: null;
			const utcNowRaw =
				typeof utcNowRawVal === "string" && utcNowRawVal.trim() !== ""
					? utcNowRawVal.trim()
					: null;
			const sessTz =
				typeof sessTzRaw === "string" && sessTzRaw.trim() !== ""
					? sessTzRaw.trim()
					: null;
			const sysTz =
				typeof sysTzRaw === "string" && sysTzRaw.trim() !== ""
					? sysTzRaw.trim()
					: null;
			if (!sessTz && !dbNowRaw) {
				return null;
			}

			const dbNowWallMs = dbNowRaw ? parseWallClockMs(dbNowRaw) : null;
			const utcNowWallMs = utcNowRaw ? parseWallClockMs(utcNowRaw) : null;
			const offset = resolveTimezoneOffset(sessTz, dbNowWallMs, utcNowWallMs);

			const entry = {
				database: database || null,
				region: region || null,
				sessTz,
				sysTz,
				offset,
				dbNowRaw,
				utcNowRaw,
				dbNowWallMs,
				utcNowWallMs,
				probedAtMs: Date.now(),
			};
			if (cache) {
				cache.set(cacheKey, entry);
			}
			return entry;
		} catch {
			return null;
		} finally {
			if (pendingMap) {
				pendingMap.delete(cacheKey);
			}
		}
	})();

	if (pendingMap) {
		pendingMap.set(cacheKey, probePromise);
	}
	const entry = await probePromise;
	return entry ? materializeTzAnchor(entry) : null;
}

function buildFutureTimeWarnings({ plainLiterals, tzInfo, region }) {
	if (!tzInfo || tzInfo.effectiveDbNowWallMs === null || plainLiterals.length === 0) {
		return [];
	}
	const threshold = tzInfo.effectiveDbNowWallMs + FUTURE_TIME_WARNING_THRESHOLD_MS;
	const dbDate = new Date(tzInfo.effectiveDbNowWallMs);
	const tomorrowStartMs = Date.UTC(
		dbDate.getUTCFullYear(),
		dbDate.getUTCMonth(),
		dbDate.getUTCDate() + 1,
	);
	const warnings = [];
	const seen = new Set();

	for (const lit of plainLiterals) {
		if (!lit.hasTime && lit.prevOp === "<" && lit.wallMs === tomorrowStartMs) {
			continue;
		}
		if (lit.wallMs > threshold && !seen.has(lit.raw)) {
			seen.add(lit.raw);
			const aheadMin = Math.round(
				(lit.wallMs - tzInfo.effectiveDbNowWallMs) / 60_000,
			);
			const regionPrefix = region ? `[${region}] ` : "";
			const tzLabel = tzInfo.offset ?? tzInfo.publicAnchor.session_time_zone ?? "unknown";
			warnings.push(
				`TIMEZONE_MISMATCH_WARNING: ${regionPrefix}SQL literal '${lit.raw}' is ${aheadMin}m ahead of db_now '${tzInfo.dbNowStr}' (tz: ${tzLabel}). Verify UTC vs CST (+08:00) alignment.`,
			);
		}
	}

	return warnings;
}

const SANDBOX_PARTITION_NOTE =
	"PARTITION_NOTE (sandbox_instances): sandbox_instances is archived daily by stopped_at (sandbox_instances_YYYYMMDD); union hot + daily archive tables and deduplicate by instance_id for historical queries.";

const BILLING_PARTITION_NOTE =
	"PARTITION_NOTE (billing_stat): billing_stat is archived monthly (billing_stat_archive_YYYYMM); union hot + monthly archive tables and sum across all push_version values for historical totals.";

function hasMultiDayLookback(bodyTokens) {
	for (let i = 0; i < bodyTokens.length - 2; i++) {
		const tok = bodyTokens[i];
		if (tok.type !== "word" || tok.upper !== "INTERVAL") continue;
		const numTok = bodyTokens[i + 1];
		const unitTok = bodyTokens[i + 2];
		if (numTok.type !== "number" || unitTok.type !== "word") continue;
		const val = Number(numTok.value);
		const unit = unitTok.upper;
		if (!Number.isFinite(val)) continue;
		if (
			(unit === "DAY" ||
				unit === "DAYS" ||
				unit === "WEEK" ||
				unit === "WEEKS" ||
				unit === "MONTH" ||
				unit === "MONTHS" ||
				unit === "YEAR" ||
				unit === "YEARS") &&
			val >= 1
		) {
			return true;
		}
		if ((unit === "HOUR" || unit === "HOURS") && val >= 24) {
			return true;
		}
	}
	return false;
}

function hasTodayFunctionAnchor(bodyTokens) {
	for (const tok of bodyTokens) {
		if (
			tok.type === "word" &&
			(tok.upper === "CURDATE" || tok.upper === "CURRENT_DATE")
		) {
			return true;
		}
	}
	return false;
}

function buildPartitionNotes({
	tableInfo,
	bodyTokens,
	plainLiterals,
	dbNowWallMs,
}) {
	const tableNames = new Set(
		tableInfo.tables.map((t) => t.table.toLowerCase()),
	);
	const hasSandboxHot = tableNames.has("sandbox_instances");
	const hasSandboxArchive = Array.from(tableNames).some((name) =>
		/^sandbox_instances_(?:\d{6,8}|archive)/i.test(name),
	);
	const hasBillingHot = tableNames.has("billing_stat");
	const hasBillingArchive = Array.from(tableNames).some((name) =>
		/^billing_stat_(?:\d{6,8}|archive)/i.test(name),
	);

	const checkSandbox = hasSandboxHot && !hasSandboxArchive;
	const checkBilling = hasBillingHot && !hasBillingArchive;
	if (!checkSandbox && !checkBilling) {
		return [];
	}

	const refDate =
		dbNowWallMs !== null && dbNowWallMs !== undefined
			? new Date(dbNowWallMs)
			: new Date();
	const todayStartMs = Date.UTC(
		refDate.getUTCFullYear(),
		refDate.getUTCMonth(),
		refDate.getUTCDate(),
	);

	const multiDay = hasMultiDayLookback(bodyTokens);
	const hasPreTodayLiteral = plainLiterals.some(
		(lit) => lit.wallMs < todayStartMs,
	);
	const hasTodayOnlyFilter =
		!multiDay &&
		!hasPreTodayLiteral &&
		(plainLiterals.length > 0 || hasTodayFunctionAnchor(bodyTokens));

	if (hasTodayOnlyFilter) {
		return [];
	}

	const notes = [];
	if (checkSandbox) {
		notes.push(SANDBOX_PARTITION_NOTE);
	}
	if (checkBilling) {
		notes.push(BILLING_PARTITION_NOTE);
	}
	return notes;
}

function resolveTargetRegions(rawRegions) {
	if (rawRegions === undefined || rawRegions === null) {
		return [...SANDHUB_PRODUCTION_REGIONS];
	}
	let list;
	if (Array.isArray(rawRegions)) {
		list = rawRegions;
	} else if (typeof rawRegions === "string") {
		list = rawRegions.split(",");
	} else {
		throw new AgsQueryError(
			"INVALID_ARGS",
			"regions must be an array of region codes or comma-separated string.",
			{ tripCircuit: false },
		);
	}
	const deduped = [];
	const seen = new Set();
	for (const item of list) {
		const trimmed = String(item ?? "").trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		deduped.push(trimmed);
	}
	return deduped.length > 0 ? deduped : [...SANDHUB_PRODUCTION_REGIONS];
}

function wrapEnrichedPayload(parsed, rawText, extraFields) {
	const base =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? { ...parsed }
			: { text: rawText };
	return { ...base, ...extraFields };
}

async function runRegionExplainPreflight({
	transport,
	explainSql,
	tableInfo,
	database,
	region,
	timeoutMs,
}) {
	const explainRaw = await transport.callTool(
		"ags",
		"execute_sql",
		{
			sql: explainSql,
			...(database ? { database } : {}),
			...(region ? { region } : {}),
		},
		{ timeoutMs },
	);
	const { parsed: explainParsed } = unwrapUpstreamPayload(explainRaw, {
		redact: transport.redact,
		secrets: transport.getSecrets(),
	});
	const explainRows =
		explainParsed &&
		typeof explainParsed === "object" &&
		Array.isArray(explainParsed.rows)
			? explainParsed.rows
			: null;
	const evaluation = evaluateExplainPlan(explainRows);
	if (evaluation.allowed) {
		return { allowed: true, explainRows: explainRows ?? [] };
	}

	const targetTables = resolveViolatingTables(
		evaluation.violations,
		tableInfo,
		MAX_SHOW_INDEX_TABLES,
	);
	const tableIndexes = await fetchShowIndexHints({
		transport,
		tables: targetTables,
		database,
		region,
		timeoutMs,
	});
	return {
		allowed: false,
		message: `SQL blocked by EXPLAIN safety gate (${evaluation.violations.length} violating plan row(s)). Rewrite the query to use an indexed filter.`,
		violations: evaluation.violations,
		explain_rows: explainRows ?? [],
		table_indexes: tableIndexes,
	};
}

export async function executeGuardedSql({
	transport,
	policy,
	tool,
	args,
	mode = "mcp",
	allowFullScan = false,
	maxExecutionTimeMs,
	timeoutMs,
}) {
	const cleanArgs = stripBypassArgs(args);
	const effectiveMaxExecMs = resolveMaxExecutionTimeMs({
		mode,
		maxExecutionTimeMs,
	});
	const skipExplain = mode === "cli" && allowFullScan === true;
	const classified = classifySql(cleanArgs.sql);

	if (classified.kind === "passthrough") {
		return transport.callTool("ags", tool, cleanArgs, { timeoutMs });
	}

	const plainLiterals = inspectSqlDatetimeLiterals(classified.bodyTokens);
	const tableInfo = extractSqlTableInfo(classified.bodyTokens);
	const explainSql = `EXPLAIN ${classified.strippedSql}`;
	const guardedSql = injectMaxExecutionTime(classified, effectiveMaxExecMs);

	if (tool === "execute_sql_multi_region") {
		const targetRegions = resolveTargetRegions(cleanArgs.regions);
		const database = cleanArgs.database || "sandhub";
		const passedRegions = [];
		const blockedRegions = [];
		const failedRegions = [];

		if (skipExplain) {
			passedRegions.push(...targetRegions);
		} else {
			const settled = await Promise.allSettled(
				targetRegions.map(async (region) => ({
					region,
					outcome: await runRegionExplainPreflight({
						transport,
						explainSql,
						tableInfo,
						database,
						region,
						timeoutMs,
					}),
				})),
			);

			for (let i = 0; i < targetRegions.length; i++) {
				const region = targetRegions[i];
				const entry = settled[i];
				if (entry.status === "rejected") {
					const err = entry.reason;
					failedRegions.push({
						region,
						code:
							err instanceof AgsQueryError
								? err.code
								: "EXPLAIN_PREFLIGHT_ERROR",
						message: transport.redact(
							err instanceof Error ? err.message : String(err),
						),
					});
					continue;
				}
				const { outcome } = entry.value;
				if (outcome.allowed) {
					passedRegions.push(region);
				} else {
					blockedRegions.push({
						region,
						code: "EXPLAIN_GATE_BLOCKED",
						message: outcome.message,
						violations: outcome.violations,
						explain_rows: outcome.explain_rows,
						table_indexes: outcome.table_indexes,
					});
				}
			}

			if (passedRegions.length === 0) {
				if (blockedRegions.length > 0) {
					throw new AgsQueryError(
						"EXPLAIN_GATE_BLOCKED",
						`SQL blocked by EXPLAIN safety gate in ${blockedRegions.length} region(s) (${failedRegions.length} region(s) failed preflight); 0 regions eligible for execution.`,
						{
							details: {
								database,
								executed_regions: [],
								blocked_regions: blockedRegions,
								failed_regions: failedRegions,
							},
							tripCircuit: true,
						},
					);
				}
				throw new AgsQueryError(
					"EXPLAIN_PREFLIGHT_FAILED",
					`EXPLAIN preflight failed in all ${failedRegions.length} target region(s); query execution skipped.`,
					{
						details: {
							database,
							executed_regions: [],
							blocked_regions: [],
							failed_regions: failedRegions,
						},
						tripCircuit: true,
					},
				);
			}
		}

		const [execSettled, tzSettled] = await Promise.allSettled([
			transport.callTool(
				"ags",
				"execute_sql_multi_region",
				{
					...cleanArgs,
					sql: guardedSql,
					regions: passedRegions,
				},
				{ timeoutMs },
			),
			Promise.allSettled(
				passedRegions.map(async (region) => ({
					region,
					tzInfo: await probeTimezoneCached({
						transport,
						policy,
						database,
						region,
						timeoutMs,
					}),
				})),
			),
		]);
		if (execSettled.status === "rejected") {
			throw execSettled.reason;
		}
		const execRaw = execSettled.value;
		const tzResults =
			tzSettled.status === "fulfilled"
				? tzSettled.value
						.filter((entry) => entry.status === "fulfilled")
						.map((entry) => entry.value)
				: [];

		const timezones = {};
		const warnings = [];
		let refDbNowWallMs = null;
		for (const { region, tzInfo } of tzResults) {
			if (tzInfo) {
				timezones[region] = tzInfo.publicAnchor;
				if (refDbNowWallMs === null && tzInfo.effectiveDbNowWallMs !== null) {
					refDbNowWallMs = tzInfo.effectiveDbNowWallMs;
				}
				warnings.push(
					...buildFutureTimeWarnings({ plainLiterals, tzInfo, region }),
				);
			}
		}

		const partitionNotes = buildPartitionNotes({
			tableInfo,
			bodyTokens: classified.bodyTokens,
			plainLiterals,
			dbNowWallMs: refDbNowWallMs,
		});

		const { rawText, parsed } = unwrapUpstreamPayload(execRaw, {
			redact: transport.redact,
			secrets: transport.getSecrets(),
		});
		const upstreamFailedRegions = Array.isArray(parsed?.failed_regions)
			? parsed.failed_regions.map((item) => {
					if (typeof item === "string") {
						return {
							region: item,
							code: "UPSTREAM_EXECUTION_ERROR",
							message: "Upstream region execution failed",
						};
					}
					if (item && typeof item === "object") {
						return {
							...item,
							code: item.code ?? "UPSTREAM_EXECUTION_ERROR",
							message:
								item.message ??
								item.error ??
								"Upstream region execution failed",
						};
					}
					return item;
				})
			: [];
		const mergedFailedRegions = [...failedRegions, ...upstreamFailedRegions];

		return wrapEnrichedPayload(parsed, rawText, {
			executed_regions: passedRegions,
			blocked_regions: blockedRegions,
			failed_regions: mergedFailedRegions,
			...(Object.keys(timezones).length > 0 ? { timezones } : {}),
			...(warnings.length > 0 ? { warnings } : {}),
			...(partitionNotes.length > 0 ? { partition_notes: partitionNotes } : {}),
		});
	}

	if (!skipExplain) {
		const preflight = await runRegionExplainPreflight({
			transport,
			explainSql,
			tableInfo,
			database: cleanArgs.database,
			region: cleanArgs.region,
			timeoutMs,
		});
		if (!preflight.allowed) {
			throw new AgsQueryError("EXPLAIN_GATE_BLOCKED", preflight.message, {
				details: {
					...(cleanArgs.database ? { database: cleanArgs.database } : {}),
					...(cleanArgs.region ? { region: cleanArgs.region } : {}),
					violations: preflight.violations,
					explain_rows: preflight.explain_rows,
					table_indexes: preflight.table_indexes,
				},
				tripCircuit: true,
			});
		}
	}

	const [execSettled, tzSettled] = await Promise.allSettled([
		transport.callTool(
			"ags",
			tool,
			{ ...cleanArgs, sql: guardedSql },
			{ timeoutMs },
		),
		probeTimezoneCached({
			transport,
			policy,
			database: cleanArgs.database,
			region: cleanArgs.region,
			timeoutMs,
		}),
	]);
	if (execSettled.status === "rejected") {
		throw execSettled.reason;
	}
	const execRaw = execSettled.value;
	const tzInfo = tzSettled.status === "fulfilled" ? tzSettled.value : null;

	const warnings = buildFutureTimeWarnings({
		plainLiterals,
		tzInfo,
		region: cleanArgs.region,
	});
	const partitionNotes = buildPartitionNotes({
		tableInfo,
		bodyTokens: classified.bodyTokens,
		plainLiterals,
		dbNowWallMs: tzInfo?.effectiveDbNowWallMs ?? null,
	});
	const { rawText, parsed } = unwrapUpstreamPayload(execRaw, {
		redact: transport.redact,
		secrets: transport.getSecrets(),
	});
	return wrapEnrichedPayload(parsed, rawText, {
		...(tzInfo ? { timezone: tzInfo.publicAnchor } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
		...(partitionNotes.length > 0 ? { partition_notes: partitionNotes } : {}),
	});
}
