type SqlTokenType = "string" | "quoted_ident" | "semicolon" | "word" | "symbol";

interface SqlToken {
	type: SqlTokenType;
	value: string;
	upper: string;
	start: number;
	end: number;
}

export type ValidatedSqlKind = "query" | "meta" | "explain";

export interface ValidatedSql {
	sql: string;
	kind: ValidatedSqlKind;
	leadingKeyword: string;
}

const WRAPPABLE_START_KEYWORDS = new Set([
	"SELECT",
	"WITH",
	"FROM",
	"VALUES",
	"PIVOT",
	"UNPIVOT",
	"TABLE",
]);

const META_START_KEYWORDS = new Set(["DESCRIBE", "DESC", "SUMMARIZE", "SHOW"]);

const READONLY_START_KEYWORDS = new Set([
	...WRAPPABLE_START_KEYWORDS,
	...META_START_KEYWORDS,
	"EXPLAIN",
]);

const FORBIDDEN_STATEMENT_KEYWORDS = new Set([
	"COPY",
	"EXPORT",
	"IMPORT",
	"ATTACH",
	"DETACH",
	"INSTALL",
	"LOAD",
	"SET",
	"RESET",
	"PRAGMA",
	"CREATE",
	"DROP",
	"ALTER",
	"INSERT",
	"UPDATE",
	"DELETE",
	"MERGE",
	"TRUNCATE",
	"VACUUM",
	"CALL",
	"CHECKPOINT",
	"FORCE",
	"BEGIN",
	"COMMIT",
	"ROLLBACK",
	"TRANSACTION",
	"PREPARE",
	"EXECUTE",
	"DEALLOCATE",
	"USE",
	"COMMENT",
	"GRANT",
	"REVOKE",
]);

function tokenizeSql(input: string): SqlToken[] {
	const tokens: SqlToken[] = [];
	const len = input.length;
	let i = 0;

	while (i < len) {
		const ch = input[i];

		if (/\s/.test(ch)) {
			i++;
			continue;
		}

		if (ch === "-" && input[i + 1] === "-") {
			i += 2;
			while (i < len && input[i] !== "\n") i++;
			continue;
		}

		if (ch === "/" && input[i + 1] === "*") {
			let depth = 1;
			i += 2;
			while (i < len && depth > 0) {
				if (input[i] === "/" && input[i + 1] === "*") {
					depth++;
					i += 2;
				} else if (input[i] === "*" && input[i + 1] === "/") {
					depth--;
					i += 2;
				} else {
					i++;
				}
			}
			if (depth > 0) {
				throw new Error("Unterminated block comment in SQL.");
			}
			continue;
		}

		if (ch === "'") {
			const start = i;
			i++;
			while (i < len) {
				if (input[i] === "'") {
					if (input[i + 1] === "'") {
						i += 2;
						continue;
					}
					i++;
					break;
				}
				i++;
			}
			if (input[i - 1] !== "'" || i - start < 2) {
				throw new Error("Unterminated single-quoted string literal in SQL.");
			}
			const value = input.slice(start, i);
			tokens.push({ type: "string", value, upper: value, start, end: i });
			continue;
		}

		if (ch === '"') {
			const start = i;
			i++;
			while (i < len) {
				if (input[i] === '"') {
					if (input[i + 1] === '"') {
						i += 2;
						continue;
					}
					i++;
					break;
				}
				i++;
			}
			if (input[i - 1] !== '"' || i - start < 2) {
				throw new Error("Unterminated double-quoted identifier in SQL.");
			}
			const value = input.slice(start, i);
			tokens.push({ type: "quoted_ident", value, upper: value, start, end: i });
			continue;
		}

		if (ch === "$") {
			const tagMatch = /^\$[A-Za-z_0-9]*\$/.exec(input.slice(i));
			if (tagMatch) {
				const tag = tagMatch[0];
				const start = i;
				const closeIdx = input.indexOf(tag, i + tag.length);
				if (closeIdx === -1) {
					throw new Error(`Unterminated dollar-quoted string (${tag}) in SQL.`);
				}
				i = closeIdx + tag.length;
				const value = input.slice(start, i);
				tokens.push({ type: "string", value, upper: value, start, end: i });
				continue;
			}
		}

		if (ch === ";") {
			tokens.push({ type: "semicolon", value: ";", upper: ";", start: i, end: i + 1 });
			i++;
			continue;
		}

		if (/[A-Za-z_]/.test(ch)) {
			const start = i;
			i++;
			while (i < len && /[A-Za-z0-9_$]/.test(input[i])) i++;
			const value = input.slice(start, i);
			tokens.push({ type: "word", value, upper: value.toUpperCase(), start, end: i });
			continue;
		}

		if (ch === ".") {
			const lineStart = input.lastIndexOf("\n", i - 1) + 1;
			const prefix = input.slice(lineStart, i);
			if (/^[ \t]*$/.test(prefix) && /[A-Za-z]/.test(input[i + 1] ?? "")) {
				throw new Error(
					"DuckDB CLI dot-commands (e.g. .shell, .read, .output) are not allowed in data_query.",
				);
			}
		}

		tokens.push({ type: "symbol", value: ch, upper: ch, start: i, end: i + 1 });
		i++;
	}

	return tokens;
}

function assertSubStatementReadonly(tokens: readonly SqlToken[], startIndex: number): void {
	let idx = startIndex;

	if (tokens[idx]?.value === "(") {
		let depth = 0;
		while (idx < tokens.length) {
			if (tokens[idx].value === "(") depth++;
			else if (tokens[idx].value === ")") {
				depth--;
				if (depth === 0) {
					idx++;
					break;
				}
			}
			idx++;
		}
	}

	if (tokens[idx]?.type === "word" && tokens[idx].upper === "ANALYZE") {
		idx++;
	}

	while (tokens[idx]?.value === "(") {
		idx++;
	}

	const next = tokens[idx];
	if (!next) {
		throw new Error("Incomplete EXPLAIN/DESCRIBE/SUMMARIZE statement.");
	}

	if (next.type === "word" && FORBIDDEN_STATEMENT_KEYWORDS.has(next.upper)) {
		throw new Error(`Forbidden SQL statement keyword "${next.value}" inside metadata/explain query.`);
	}
}

function normalizeExplainSql(sql: string, tokens: readonly SqlToken[]): string {
	const first = tokens[0];
	const second = tokens[1];
	if (!second) {
		throw new Error("Incomplete EXPLAIN statement.");
	}

	if (second.value === "(") {
		let depth = 0;
		let closeIdx = -1;
		for (let i = 1; i < tokens.length; i++) {
			if (tokens[i].value === "(") depth++;
			else if (tokens[i].value === ")") {
				depth--;
				if (depth === 0) {
					closeIdx = i;
					break;
				}
			}
		}
		if (closeIdx === -1) {
			throw new Error("Malformed EXPLAIN (...) options.");
		}
		const inner = sql.slice(second.end, tokens[closeIdx].start);
		const hasFormat = /\bFORMAT\b/i.test(inner);
		if (hasFormat) {
			if (!/\bFORMAT\s+JSON\b/i.test(inner)) {
				throw new Error("EXPLAIN FORMAT must be JSON (or omit FORMAT to default to JSON).");
			}
			return sql;
		}
		const merged = inner.trim().length > 0 ? `${inner.trim()}, FORMAT JSON` : "FORMAT JSON";
		return `EXPLAIN (${merged}) ${sql.slice(tokens[closeIdx].end).trimStart()}`;
	}

	if (second.type === "word" && second.upper === "ANALYZE") {
		return `EXPLAIN (ANALYZE, FORMAT JSON) ${sql.slice(second.end).trimStart()}`;
	}

	return `EXPLAIN (FORMAT JSON) ${sql.slice(first.end).trimStart()}`;
}

export function validateReadOnlySql(rawSql: string): ValidatedSql {
	if (typeof rawSql !== "string" || !rawSql.trim()) {
		throw new Error("SQL query must be a non-empty string.");
	}

	const tokens = tokenizeSql(rawSql);
	if (tokens.length === 0) {
		throw new Error("SQL query contains no executable statements.");
	}

	let effectiveTokens = tokens;
	let trimmedSql = rawSql.trim();
	const last = tokens[tokens.length - 1];
	if (last.type === "semicolon") {
		effectiveTokens = tokens.slice(0, -1);
		trimmedSql = rawSql.slice(0, last.start).trim();
	}

	if (effectiveTokens.length === 0) {
		throw new Error("SQL query contains no executable statements.");
	}

	if (effectiveTokens.some((t) => t.type === "semicolon")) {
		throw new Error(
			"Multiple SQL statements separated by ';' are not allowed in one sql string. Use the `queries` array instead.",
		);
	}

	const first = effectiveTokens[0];
	if (first.type !== "word" || !READONLY_START_KEYWORDS.has(first.upper)) {
		throw new Error(
			`Only read-only SQL statements are allowed (starting with SELECT, WITH, FROM, VALUES, DESCRIBE, SUMMARIZE, SHOW, EXPLAIN, PIVOT, UNPIVOT, or TABLE). Got: "${first.value}".`,
		);
	}

	if (
		first.upper === "EXPLAIN" ||
		first.upper === "DESCRIBE" ||
		first.upper === "DESC" ||
		first.upper === "SUMMARIZE"
	) {
		assertSubStatementReadonly(effectiveTokens, 1);
	}

	for (let i = 0; i < effectiveTokens.length; i++) {
		const tok = effectiveTokens[i];
		if (tok.type !== "word") continue;
		const prev = effectiveTokens[i - 1];
		if (prev?.value === "." || (prev?.type === "word" && prev.upper === "AS")) continue;
		if (
			tok.upper === "INSTALL" ||
			tok.upper === "ATTACH" ||
			tok.upper === "DETACH" ||
			tok.upper === "PRAGMA" ||
			tok.upper === "COPY" ||
			tok.upper === "EXPORT"
		) {
			const next = effectiveTokens[i + 1];
			const looksLikeStatement =
				!prev ||
				prev.value === "(" ||
				(prev.type === "word" && (prev.upper === "EXPLAIN" || prev.upper === "ANALYZE"));
			if (looksLikeStatement) {
				throw new Error(`Forbidden SQL operation "${tok.value}" is not permitted in read-only mode.`);
			}
			if (
				tok.upper === "COPY" &&
				next &&
				(next.value === "(" || next.type === "word" || next.type === "quoted_ident")
			) {
				if (next.upper !== "FROM" && next.upper !== "AS" && next.value !== "," && next.value !== ")") {
					throw new Error(`Forbidden SQL operation "${tok.value}" is not permitted in read-only mode.`);
				}
			}
		}
	}

	if (first.upper === "EXPLAIN") {
		return {
			sql: normalizeExplainSql(trimmedSql, effectiveTokens),
			kind: "explain",
			leadingKeyword: first.upper,
		};
	}

	if (META_START_KEYWORDS.has(first.upper)) {
		return {
			sql: trimmedSql,
			kind: "meta",
			leadingKeyword: first.upper,
		};
	}

	return {
		sql: trimmedSql,
		kind: "query",
		leadingKeyword: first.upper,
	};
}

export function wrapWithLimit(validated: ValidatedSql, limit: number): string {
	if (validated.kind !== "query") {
		return validated.sql;
	}
	const fetchLimit = Math.max(1, Math.floor(limit)) + 1;
	return `SELECT * FROM (${validated.sql}) AS _toolbox_q LIMIT ${fetchLimit}`;
}
