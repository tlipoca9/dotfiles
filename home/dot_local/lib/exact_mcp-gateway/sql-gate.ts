import type {
	CompiledPartitionNoteRule,
	ResolvedSqlGateConfig,
} from "./config.ts";
import type { LazyUpstreamClient } from "./http-client.ts";
import {
	canonicalizeValue,
	type PolicyEngine,
	type TimezoneCacheEntry,
} from "./policy.ts";
import {
	GatewayError,
	formatOffsetSuffix,
	isRecord,
	unwrapUpstreamPayload,
} from "./shared.ts";

const FUTURE_TIME_WARNING_THRESHOLD_MS = 10 * 60 * 1000;
const TIMEZONE_DRIFT_GRACE_MS = 5_000;
const SMALL_TABLE_ROW_EXEMPTION = 50_000;
const MAX_ALLOWED_EXPLAIN_ROWS = 200_000;
const MAX_SHOW_INDEX_TABLES = 3;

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

const RESERVED_SQL_ARG_KEYS = new Set([
	"sql",
	"database",
	"region",
	"regions",
	"limit",
]);

export const STRIPPED_BYPASS_KEYS: readonly string[] = Object.freeze([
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

const CONST_FOLD_EXTRA_PATTERNS: readonly string[] = Object.freeze([
	"no matching row in const table",
	"impossible where",
	"select tables optimized away",
	"no tables used",
]);

const POINT_LOOKUP_TYPES: ReadonlySet<string> = Object.freeze(
	new Set(["system", "const", "eq_ref"]),
);

const NON_ALIAS_KEYWORDS: ReadonlySet<string> = Object.freeze(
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

type SqlToken =
	| { type: "comment"; value: string; start: number; end: number }
	| { type: "hint"; value: string; start: number; end: number }
	| { type: "exec_comment"; value: string; start: number; end: number }
	| {
			type: "string";
			value: string;
			quote: string;
			start: number;
			end: number;
	  }
	| { type: "ident"; value: string; start: number; end: number }
	| { type: "word"; value: string; upper: string; start: number; end: number }
	| { type: "number"; value: string; start: number; end: number }
	| { type: "punct"; value: string; start: number; end: number };

interface ClassifiedPassthrough {
	kind: "passthrough";
	leadKeyword: string;
	tokens: SqlToken[];
	bodyTokens: SqlToken[];
	strippedSql: string;
	trimmedSql: string;
}

interface ClassifiedQuery {
	kind: "query";
	leadKeyword: "SELECT" | "WITH";
	mainSelectToken: Extract<SqlToken, { type: "word" }>;
	tokens: SqlToken[];
	bodyTokens: SqlToken[];
	strippedSql: string;
	trimmedSql: string;
}

type ClassifiedSql = ClassifiedPassthrough | ClassifiedQuery;

interface ExplainViolation {
	table: string | null;
	type: string | null;
	key: string | null;
	rows: number | null;
	extra: string | null;
	reasons: string[];
	plan_row: unknown;
}

interface TableRef {
	schema: string | null;
	table: string;
	alias: string | null;
}

interface SqlTableInfo {
	cteNames: Set<string>;
	tables: TableRef[];
	aliasMap: Map<string, { schema: string | null; table: string }>;
}

interface PlainDatetimeLiteral {
	raw: string;
	wallMs: number;
	hasTime: boolean;
	dateStr: string;
	prevOp: string | null;
}

interface MaterializedTzAnchor {
	publicAnchor: Record<string, unknown>;
	effectiveDbNowWallMs: number | null;
	offset: string | null;
	dbNowStr: string | null;
}

interface ParsedIndexInfo {
	name: string;
	unique: boolean;
	columns: string[];
	cardinality: number | null;
}

interface TableIndexHint {
	table: string;
	indexes: ParsedIndexInfo[];
	error?: string;
}

type PreflightOutcome =
	| { allowed: true; explainRows: unknown[] }
	| {
			allowed: false;
			message: string;
			violations: ExplainViolation[];
			explain_rows: unknown[];
			table_indexes: TableIndexHint[];
	  };

export function stripBypassArgs(
	args: Record<string, unknown>,
): Record<string, unknown> {
	const clean: Record<string, unknown> = { ...args };
	for (const key of STRIPPED_BYPASS_KEYS) {
		delete clean[key];
	}
	return clean;
}

function extractExtraRoutingArgs(
	args: Record<string, unknown>,
): Record<string, unknown> {
	const extra: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if (RESERVED_SQL_ARG_KEYS.has(key) || value === undefined) continue;
		extra[key] = value;
	}
	return extra;
}

function isWordStart(ch: string): boolean {
	return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isWordPart(ch: string): boolean {
	return isWordStart(ch) || (ch >= "0" && ch <= "9") || ch === "$";
}

function tokenizeSql(sql: string): SqlToken[] {
	const tokens: SqlToken[] = [];
	const len = sql.length;
	let i = 0;

	while (i < len) {
		const ch = sql[i];

		if (ch <= " ") {
			i += 1;
			continue;
		}

		// Line comment: -- (MySQL requires whitespace/control char or EOF after --)
		if (ch === "-" && sql[i + 1] === "-" && (i + 2 >= len || sql[i + 2] <= " ")) {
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

		tokens.push({ type: "punct", value: ch, start: i, end: i + 1 });
		i += 1;
	}

	return tokens;
}

function hasExplainAnalyzeModifier(
	significant: SqlToken[],
	allowBareTableName: boolean,
): boolean {
	if (allowBareTableName && significant.length <= 2) {
		return false;
	}
	for (let i = 1; i < significant.length; i++) {
		const tok = significant[i];
		if (tok.type === "exec_comment") {
			// Fail closed on MySQL conditional executable comments in EXPLAIN/DESCRIBE header (e.g. /*!80018 ANALYZE */).
			return true;
		}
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

function findMainSelectAfterWith(
	significant: SqlToken[],
): Extract<SqlToken, { type: "word" }> | null {
	let depth = 0;
	let state: "expect_as" | "expect_body" | "in_body" | "after_body" =
		"expect_as";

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
			} else if (
				tok.type === "word" &&
				(tok.upper === "MATERIALIZED" || tok.upper === "NOT")
			) {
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

function injectMaxExecutionTime(
	classified: ClassifiedQuery,
	maxExecutionTimeMs: number,
): string {
	const sql = classified.trimmedSql;
	const ms = maxExecutionTimeMs;

	for (const tok of classified.bodyTokens) {
		if (tok.type === "hint" && /\bMAX_EXECUTION_TIME\s*\(/i.test(tok.value)) {
			return sql;
		}
	}

	const selectTok = classified.mainSelectToken;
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

function classifySql(rawSql: unknown): ClassifiedSql {
	if (typeof rawSql !== "string" || rawSql.trim().length === 0) {
		throw new GatewayError(
			"INVALID_ARGS",
			"SQL statement must be a non-empty string.",
			{ tripCircuit: false },
		);
	}

	const tokens = tokenizeSql(rawSql);
	const significant = tokens.filter((t) => t.type !== "comment");

	for (let i = 0; i < significant.length; i++) {
		const tok = significant[i];
		if (tok.type === "punct" && tok.value === ";") {
			if (i < significant.length - 1) {
				throw new GatewayError(
					"MULTI_STATEMENT_BLOCKED",
					"Multi-statement SQL is not allowed. Submit a single read-only statement.",
					{ tripCircuit: false },
				);
			}
		}
		if (tok.type === "exec_comment" && tok.value.includes(";")) {
			throw new GatewayError(
				"MULTI_STATEMENT_BLOCKED",
				"Semicolons inside MySQL conditional comments are not allowed.",
				{ tripCircuit: false },
			);
		}
	}

	let statementEnd = rawSql.length;
	const bodyTokens = [...significant];
	const lastTok = bodyTokens[bodyTokens.length - 1];
	if (lastTok && lastTok.type === "punct" && lastTok.value === ";") {
		bodyTokens.pop();
		statementEnd = lastTok.start;
	}

	if (bodyTokens.length === 0) {
		throw new GatewayError(
			"READ_ONLY_VIOLATION",
			"SQL statement is empty after stripping comments.",
			{ tripCircuit: false },
		);
	}

	const first = bodyTokens[0];
	if (first.type !== "word") {
		throw new GatewayError(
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
			throw new GatewayError(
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
			throw new GatewayError(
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
			throw new GatewayError(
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

	throw new GatewayError(
		"READ_ONLY_VIOLATION",
		`Statement starting with "${lead}" is blocked. Only SELECT, WITH, SHOW, DESC, DESCRIBE, and plain EXPLAIN are permitted.`,
		{ details: { first_keyword: lead }, tripCircuit: false },
	);
}

function getRowField(row: unknown, targetKey: string): unknown {
	if (!isRecord(row)) return undefined;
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

function parsePlanRowCount(raw: unknown): number | null {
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

function evaluateExplainPlan(rows: unknown[] | null): {
	allowed: boolean;
	violations: ExplainViolation[];
} {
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

	const violations: ExplainViolation[] = [];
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

		const isConstFold = CONST_FOLD_EXTRA_PATTERNS.some((p) =>
			extraLower.includes(p),
		);
		if (isConstFold || POINT_LOOKUP_TYPES.has(typeLower)) {
			continue;
		}

		if (rowCount !== null && rowCount <= SMALL_TABLE_ROW_EXEMPTION) {
			continue;
		}

		const reasons: string[] = [];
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

function isIdentToken(
	tok: SqlToken | undefined,
): tok is Extract<SqlToken, { type: "word" | "ident" }> {
	return Boolean(tok && (tok.type === "word" || tok.type === "ident"));
}

function escapeMysqlIdent(ident: string): string {
	return `\`${ident.replace(/`/g, "``")}\``;
}

function extractSqlTableInfo(bodyTokens: SqlToken[]): SqlTableInfo {
	const cteNames = new Set<string>();
	const tables: TableRef[] = [];
	const aliasMap = new Map<string, { schema: string | null; table: string }>();

	if (
		bodyTokens.length > 0 &&
		bodyTokens[0].type === "word" &&
		bodyTokens[0].upper === "WITH"
	) {
		let idx = 1;
		const second = bodyTokens[idx];
		if (second?.type === "word" && second.upper === "RECURSIVE") {
			idx += 1;
		}
		let depth = 0;
		let state: "expect_name" | "expect_as" | "expect_body" | "in_body" =
			"expect_name";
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
				else if (tok.type === "punct" && tok.value === ")")
					depth = Math.max(0, depth - 1);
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

	const parseTableFactor = (startIdx: number): number => {
		let i = startIdx;
		if (i >= bodyTokens.length) return i;
		const first = bodyTokens[i];
		if (first.type === "punct" && first.value === "(") {
			return i + 1;
		}
		if (
			!isIdentToken(first) ||
			(first.type === "word" && NON_ALIAS_KEYWORDS.has(first.upper))
		) {
			return i;
		}

		let schema: string | null = null;
		let table = first.value;
		i += 1;

		const dotTok = bodyTokens[i];
		const tableTok = bodyTokens[i + 1];
		if (dotTok?.type === "punct" && dotTok.value === "." && isIdentToken(tableTok)) {
			schema = table;
			table = tableTok.value;
			i += 2;
		}

		// Optional PARTITION (...) clause before alias
		const partTok = bodyTokens[i];
		const partOpenTok = bodyTokens[i + 1];
		if (
			partTok?.type === "word" &&
			partTok.upper === "PARTITION" &&
			partOpenTok?.type === "punct" &&
			partOpenTok.value === "("
		) {
			i += 2;
			let d = 1;
			while (i < bodyTokens.length && d > 0) {
				if (bodyTokens[i].type === "punct" && bodyTokens[i].value === "(") d += 1;
				else if (bodyTokens[i].type === "punct" && bodyTokens[i].value === ")")
					d -= 1;
				i += 1;
			}
		}

		let alias: string | null = null;
		const maybeAs = bodyTokens[i];
		const afterAs = bodyTokens[i + 1];
		if (maybeAs?.type === "word" && maybeAs.upper === "AS") {
			if (isIdentToken(afterAs)) {
				alias = afterAs.value;
				i += 2;
			}
		} else if (
			isIdentToken(maybeAs) &&
			!(maybeAs.type === "word" && NON_ALIAS_KEYWORDS.has(maybeAs.upper))
		) {
			alias = maybeAs.value;
			i += 1;
		}

		tables.push({ schema, table, alias });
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
	violations: ExplainViolation[],
	tableInfo: SqlTableInfo,
	maxTables = MAX_SHOW_INDEX_TABLES,
): Array<{ schema: string | null; table: string }> {
	const seen = new Set<string>();
	const resolved: Array<{ schema: string | null; table: string }> = [];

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

function parseShowIndexRows(rows: unknown): ParsedIndexInfo[] {
	if (!Array.isArray(rows)) return [];
	const byKey = new Map<
		string,
		{
			name: string;
			unique: boolean;
			cols: Array<{
				seq: number;
				columnName: string;
				cardinality: number | null;
			}>;
		}
	>();

	for (const row of rows) {
		const keyNameRaw = getRowField(row, "Key_name");
		const keyName = typeof keyNameRaw === "string" ? keyNameRaw.trim() : "";
		if (!keyName) continue;

		const nonUniqueRaw = getRowField(row, "Non_unique");
		const unique =
			nonUniqueRaw === 0 || nonUniqueRaw === "0" || nonUniqueRaw === false;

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

	const result: ParsedIndexInfo[] = [];
	for (const entry of byKey.values()) {
		entry.cols.sort((a, b) => a.seq - b.seq);
		const columns = entry.cols
			.map((c) => c.columnName)
			.filter((name) => name.length > 0);
		let cardinality: number | null = null;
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

async function fetchShowIndexHints(opts: {
	upstream: LazyUpstreamClient;
	preflightTool: string;
	tables: Array<{ schema: string | null; table: string }>;
	database?: string;
	region?: string;
	extraRoutingArgs: Record<string, unknown>;
	timeoutMs?: number;
}): Promise<TableIndexHint[]> {
	const {
		upstream,
		preflightTool,
		tables,
		database,
		region,
		extraRoutingArgs,
		timeoutMs,
	} = opts;
	if (tables.length === 0) return [];

	const settled = await Promise.allSettled(
		tables.map(async ({ schema, table }): Promise<TableIndexHint> => {
			const target = schema
				? `${escapeMysqlIdent(schema)}.${escapeMysqlIdent(table)}`
				: escapeMysqlIdent(table);
			const raw = await upstream.callTool(
				preflightTool,
				{
					...extraRoutingArgs,
					sql: `SHOW INDEX FROM ${target}`,
					...(database ? { database } : {}),
					...(region ? { region } : {}),
				},
				{ timeoutMs },
			);
			const { parsed } = unwrapUpstreamPayload(raw, {
				redact: upstream.redact,
				secrets: upstream.getSecrets(),
			});
			const rows =
				isRecord(parsed) && Array.isArray(parsed.rows) ? parsed.rows : [];
			return {
				table,
				indexes: parseShowIndexRows(rows),
			};
		}),
	);

	return settled.map((outcome, idx): TableIndexHint => {
		const table = tables[idx].table;
		if (outcome.status === "fulfilled") {
			return outcome.value;
		}
		const err: unknown = outcome.reason;
		return {
			table,
			indexes: [],
			error: upstream.redact(err instanceof Error ? err.message : String(err)),
		};
	});
}

function parseWallClockMs(raw: unknown): number | null {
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

function formatWallClockMs(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function resolveTimezoneOffset(
	sessTz: string | null,
	dbNowWallMs: number | null,
	utcNowWallMs: number | null,
): string | null {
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

function inspectSqlDatetimeLiterals(
	bodyTokens: SqlToken[],
): PlainDatetimeLiteral[] {
	const invalidLiterals: string[] = [];
	const plainLiterals: PlainDatetimeLiteral[] = [];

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
		throw new GatewayError(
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

function materializeTzAnchor(entry: TimezoneCacheEntry): MaterializedTzAnchor {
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

export async function probeTimezoneCached(opts: {
	upstream: LazyUpstreamClient;
	policy: PolicyEngine;
	preflightTool: string;
	database?: string;
	region?: string;
	extraRoutingArgs: Record<string, unknown>;
	timeoutMs?: number;
}): Promise<MaterializedTzAnchor | null> {
	const {
		upstream,
		policy,
		preflightTool,
		database,
		region,
		extraRoutingArgs,
		timeoutMs,
	} = opts;

	const routingKey = JSON.stringify(canonicalizeValue(extraRoutingArgs));
	const cacheKey = `${preflightTool}::${database || "default"}::${region || "default"}::${routingKey}`;

	const cached = policy.timezoneCache.get(cacheKey);
	if (cached) {
		return materializeTzAnchor(cached);
	}

	const pending = policy.inFlightTzProbes.get(cacheKey);
	if (pending) {
		const entry = await pending;
		return entry ? materializeTzAnchor(entry) : null;
	}

	const probePromise: Promise<TimezoneCacheEntry | null> = (async () => {
		try {
			const raw = await upstream.callTool(
				preflightTool,
				{
					...extraRoutingArgs,
					sql: TIMEZONE_PROBE_SQL,
					...(database ? { database } : {}),
					...(region ? { region } : {}),
				},
				{ timeoutMs },
			);
			const { parsed } = unwrapUpstreamPayload(raw, {
				redact: upstream.redact,
				secrets: upstream.getSecrets(),
			});
			const rows =
				isRecord(parsed) && Array.isArray(parsed.rows) ? parsed.rows : null;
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

			const entry: TimezoneCacheEntry = {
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
			policy.timezoneCache.set(cacheKey, entry);
			return entry;
		} catch {
			return null;
		} finally {
			policy.inFlightTzProbes.delete(cacheKey);
		}
	})();

	policy.inFlightTzProbes.set(cacheKey, probePromise);
	const entry = await probePromise;
	return entry ? materializeTzAnchor(entry) : null;
}

function buildFutureTimeWarnings(opts: {
	plainLiterals: PlainDatetimeLiteral[];
	tzInfo: MaterializedTzAnchor | null;
	region?: string;
}): string[] {
	const { plainLiterals, tzInfo, region } = opts;
	if (!tzInfo || tzInfo.effectiveDbNowWallMs === null || plainLiterals.length === 0) {
		return [];
	}
	const threshold =
		tzInfo.effectiveDbNowWallMs + FUTURE_TIME_WARNING_THRESHOLD_MS;
	const dbDate = new Date(tzInfo.effectiveDbNowWallMs);
	const tomorrowStartMs = Date.UTC(
		dbDate.getUTCFullYear(),
		dbDate.getUTCMonth(),
		dbDate.getUTCDate() + 1,
	);
	const warnings: string[] = [];
	const seen = new Set<string>();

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
			const tzLabel =
				tzInfo.offset ??
				(typeof tzInfo.publicAnchor.session_time_zone === "string"
					? tzInfo.publicAnchor.session_time_zone
					: "unknown");
			warnings.push(
				`TIMEZONE_MISMATCH_WARNING: ${regionPrefix}SQL literal '${lit.raw}' is ${aheadMin}m ahead of db_now '${tzInfo.dbNowStr ?? "unknown"}' (tz: ${tzLabel}). Verify UTC vs database timezone alignment.`,
			);
		}
	}

	return warnings;
}

function hasMultiDayLookback(bodyTokens: SqlToken[]): boolean {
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

function hasTodayFunctionAnchor(bodyTokens: SqlToken[]): boolean {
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

function buildPartitionNotes(opts: {
	rules: readonly CompiledPartitionNoteRule[];
	tableInfo: SqlTableInfo;
	bodyTokens: SqlToken[];
	plainLiterals: PlainDatetimeLiteral[];
	dbNowWallMs: number | null;
}): string[] {
	const { rules, tableInfo, bodyTokens, plainLiterals, dbNowWallMs } = opts;
	if (rules.length === 0) return [];

	const tableNames = new Set(
		tableInfo.tables.map((t) => t.table.toLowerCase()),
	);
	const matchedRules: CompiledPartitionNoteRule[] = [];
	for (const rule of rules) {
		const hasHot = tableNames.has(rule.table);
		if (!hasHot) continue;
		const hasArchive = Array.from(tableNames).some((name) =>
			rule.archiveRegex.test(name),
		);
		if (!hasArchive) {
			matchedRules.push(rule);
		}
	}

	if (matchedRules.length === 0) {
		return [];
	}

	const refDate = dbNowWallMs !== null ? new Date(dbNowWallMs) : new Date();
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

	return matchedRules.map((rule) => rule.note);
}

function resolveTargetRegions(
	rawRegions: unknown,
	defaultRegions: readonly string[],
): string[] {
	if (rawRegions === undefined || rawRegions === null) {
		if (defaultRegions.length === 0) {
			throw new GatewayError(
				"INVALID_ARGS",
				'Multi-region SQL call requires a non-empty "regions" argument because sqlGate.defaultRegions is not configured.',
				{ tripCircuit: false },
			);
		}
		return [...defaultRegions];
	}

	let list: unknown[];
	if (Array.isArray(rawRegions)) {
		list = rawRegions;
	} else if (typeof rawRegions === "string") {
		list = rawRegions.split(",");
	} else {
		throw new GatewayError(
			"INVALID_ARGS",
			"regions must be an array of region codes or a comma-separated string.",
			{ tripCircuit: false },
		);
	}

	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const item of list) {
		const trimmed = String(item ?? "").trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		deduped.push(trimmed);
	}

	if (deduped.length === 0) {
		throw new GatewayError(
			"INVALID_ARGS",
			'Multi-region SQL call requires at least one valid region in "regions".',
			{ tripCircuit: false },
		);
	}
	return deduped;
}

function wrapEnrichedPayload(
	parsed: unknown,
	rawText: string,
	extraFields: Record<string, unknown>,
): Record<string, unknown> {
	const base: Record<string, unknown> = isRecord(parsed)
		? { ...parsed }
		: { text: rawText };
	return { ...base, ...extraFields };
}

async function runRegionExplainPreflight(opts: {
	upstream: LazyUpstreamClient;
	preflightTool: string;
	explainSql: string;
	tableInfo: SqlTableInfo;
	database?: string;
	region?: string;
	extraRoutingArgs: Record<string, unknown>;
	timeoutMs?: number;
}): Promise<PreflightOutcome> {
	const {
		upstream,
		preflightTool,
		explainSql,
		tableInfo,
		database,
		region,
		extraRoutingArgs,
		timeoutMs,
	} = opts;

	const explainRaw = await upstream.callTool(
		preflightTool,
		{
			...extraRoutingArgs,
			sql: explainSql,
			...(database ? { database } : {}),
			...(region ? { region } : {}),
		},
		{ timeoutMs },
	);
	const { parsed: explainParsed } = unwrapUpstreamPayload(explainRaw, {
		redact: upstream.redact,
		secrets: upstream.getSecrets(),
	});
	const explainRows =
		isRecord(explainParsed) && Array.isArray(explainParsed.rows)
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
		upstream,
		preflightTool,
		tables: targetTables,
		database,
		region,
		extraRoutingArgs,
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

export async function executeGuardedSql(opts: {
	upstream: LazyUpstreamClient;
	policy: PolicyEngine;
	sqlGate: ResolvedSqlGateConfig;
	tool: string;
	args: Record<string, unknown>;
	timeoutMs?: number;
}): Promise<unknown> {
	const { upstream, policy, sqlGate, tool, args, timeoutMs } = opts;

	const cleanArgs = stripBypassArgs(args);
	const classified = classifySql(cleanArgs.sql);
	const multiRegionSpec = sqlGate.multiRegionByTool.get(tool);

	if (classified.kind === "passthrough") {
		if (multiRegionSpec) {
			const targetRegions = resolveTargetRegions(
				cleanArgs.regions,
				sqlGate.defaultRegions,
			);
			return upstream.callTool(
				tool,
				{ ...cleanArgs, regions: targetRegions },
				{ timeoutMs },
			);
		}
		return upstream.callTool(tool, cleanArgs, { timeoutMs });
	}

	const plainLiterals = inspectSqlDatetimeLiterals(classified.bodyTokens);
	const tableInfo = extractSqlTableInfo(classified.bodyTokens);
	const explainSql = `EXPLAIN ${classified.strippedSql}`;
	const guardedSql = injectMaxExecutionTime(
		classified,
		sqlGate.maxExecutionTimeMs,
	);
	const extraRoutingArgs = extractExtraRoutingArgs(cleanArgs);

	const explicitDatabase =
		typeof cleanArgs.database === "string" && cleanArgs.database.trim() !== ""
			? cleanArgs.database.trim()
			: undefined;
	const explicitRegion =
		typeof cleanArgs.region === "string" && cleanArgs.region.trim() !== ""
			? cleanArgs.region.trim()
			: undefined;

	if (multiRegionSpec) {
		const preflightTool = multiRegionSpec.preflightTool;
		const targetRegions = resolveTargetRegions(
			cleanArgs.regions,
			sqlGate.defaultRegions,
		);
		const database = explicitDatabase ?? sqlGate.defaultDatabase;
		const passedRegions: string[] = [];
		const blockedRegions: Array<Record<string, unknown>> = [];
		const failedRegions: Array<Record<string, unknown>> = [];

		const settled = await Promise.allSettled(
			targetRegions.map(async (region) => ({
				region,
				outcome: await runRegionExplainPreflight({
					upstream,
					preflightTool,
					explainSql,
					tableInfo,
					database,
					region,
					extraRoutingArgs,
					timeoutMs,
				}),
			})),
		);

		for (let i = 0; i < targetRegions.length; i++) {
			const region = targetRegions[i];
			const entry = settled[i];
			if (entry.status === "rejected") {
				const err: unknown = entry.reason;
				failedRegions.push({
					region,
					code:
						err instanceof GatewayError
							? err.code
							: "EXPLAIN_PREFLIGHT_ERROR",
					message: upstream.redact(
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
				throw new GatewayError(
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
			throw new GatewayError(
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

		const [execSettled, tzSettled] = await Promise.allSettled([
			upstream.callTool(
				tool,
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
						upstream,
						policy,
						preflightTool,
						database,
						region,
						extraRoutingArgs,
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
						.filter(
							(
								entry,
							): entry is PromiseFulfilledResult<{
								region: string;
								tzInfo: MaterializedTzAnchor | null;
							}> => entry.status === "fulfilled",
						)
						.map((entry) => entry.value)
				: [];

		const timezones: Record<string, Record<string, unknown>> = {};
		const warnings: string[] = [];
		let refDbNowWallMs: number | null = null;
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
			rules: sqlGate.partitionNotes,
			tableInfo,
			bodyTokens: classified.bodyTokens,
			plainLiterals,
			dbNowWallMs: refDbNowWallMs,
		});

		const { rawText, parsed } = unwrapUpstreamPayload(execRaw, {
			redact: upstream.redact,
			secrets: upstream.getSecrets(),
		});
		const upstreamFailedRegions =
			isRecord(parsed) && Array.isArray(parsed.failed_regions)
				? parsed.failed_regions.map((item) => {
						if (typeof item === "string") {
							return {
								region: item,
								code: "UPSTREAM_EXECUTION_ERROR",
								message: "Upstream region execution failed",
							};
						}
						if (isRecord(item)) {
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

	// Single-query tool path
	const preflightDatabase = explicitDatabase ?? sqlGate.defaultDatabase;
	const preflight = await runRegionExplainPreflight({
		upstream,
		preflightTool: tool,
		explainSql,
		tableInfo,
		database: preflightDatabase,
		region: explicitRegion,
		extraRoutingArgs,
		timeoutMs,
	});
	if (!preflight.allowed) {
		throw new GatewayError("EXPLAIN_GATE_BLOCKED", preflight.message, {
			details: {
				...(preflightDatabase ? { database: preflightDatabase } : {}),
				...(explicitRegion ? { region: explicitRegion } : {}),
				violations: preflight.violations,
				explain_rows: preflight.explain_rows,
				table_indexes: preflight.table_indexes,
			},
			tripCircuit: true,
		});
	}

	const [execSettled, tzSettled] = await Promise.allSettled([
		upstream.callTool(tool, { ...cleanArgs, sql: guardedSql }, { timeoutMs }),
		probeTimezoneCached({
			upstream,
			policy,
			preflightTool: tool,
			database: preflightDatabase,
			region: explicitRegion,
			extraRoutingArgs,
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
		region: explicitRegion,
	});
	const partitionNotes = buildPartitionNotes({
		rules: sqlGate.partitionNotes,
		tableInfo,
		bodyTokens: classified.bodyTokens,
		plainLiterals,
		dbNowWallMs: tzInfo?.effectiveDbNowWallMs ?? null,
	});
	const { rawText, parsed } = unwrapUpstreamPayload(execRaw, {
		redact: upstream.redact,
		secrets: upstream.getSecrets(),
	});
	return wrapEnrichedPayload(parsed, rawText, {
		...(tzInfo ? { timezone: tzInfo.publicAnchor } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
		...(partitionNotes.length > 0 ? { partition_notes: partitionNotes } : {}),
	});
}
