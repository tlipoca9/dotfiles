import {
	clipLinesToBytes,
	clipUtf8Bytes,
	DataqError,
	DEFAULT_QUERY_MAX_BYTES,
	packItemsWithinBytes,
	packJsonlLinesWithinBytes,
	packJsonWithinBytes,
	parseBoundedInt,
	setOwnProp,
	truncateChars,
	utf8ByteLength,
} from "./budget.mjs";
import {
	parseCliArgs,
	parseInputFormat,
	parseMaxBytes,
	parseOutputFormat,
	requireSinglePositional,
} from "./cli.mjs";
import {
	formatTableCell,
	renderMarkdownTableHeader,
	renderMarkdownTableRow,
} from "./format.mjs";
import {
	loadInput,
	readBoundedFile,
	readStreamWithLimit,
	tryParseJsonContainerString,
} from "./input.mjs";

const DEFAULT_QUERY_LIMIT = 20;
const MAX_AVAILABLE_KEYS_IN_ERROR = 30;
const MAX_TABLE_COLUMNS = 12;
const MAX_TABLE_CELL_CHARS = 120;
const MAX_SELECT_VALUE_CHARS = 200;
const MAX_BATCH_SPEC_BYTES = 2 * 1024 * 1024;

const BATCH_ITEM_ALLOWED_KEYS = new Set([
	"name",
	"path",
	"unwrap",
	"where",
	"regex",
	"regex_field",
	"regex-field",
	"regexField",
	"group_by",
	"group-by",
	"groupBy",
	"sort",
	"offset",
	"limit",
	"select",
]);

const QUERY_USAGE = `Usage: dataq query <file|-> [options]

Options:
  --input-format <fmt>   Input format: auto (default), json, jsonl, yaml, text
  --path <expr>          Dot/index/wildcard path into structured data (e.g. data.hits[].source)
  --unwrap <field>       Fault-tolerant JSON.parse on string field (repeatable)
  --where <expr>         Filter predicate "<field> <op> <value>" (repeatable, logical AND)
                         Ops: = != > >= < <= ~ | eq ne gt ge lt le contains exists empty
  --regex <pattern>      Filter/extract regex matches on text lines or --regex-field
  --regex-field <field>  Target field for --regex on structured records
  --group-by <field>     Group records by field with count and percent (sorted descending)
  --sort <field[:dir]>   Sort by field (:asc default, or :desc)
  --offset <n>           Skip first n matching records (default: 0)
  --limit <n>            Maximum records to return (default: ${DEFAULT_QUERY_LIMIT})
  --select <fields>      Comma-separated fields to project with clipped long values (repeatable)
  --batch <json|->       Execute multiple named queries sharing one parse (JSON array or '-' for stdin)
  --batch-file <path>    Read --batch JSON array from file
  --format <fmt>         Output format: table (default), json, jsonl
  --max-bytes <n>        Maximum output size in UTF-8 bytes (default: ${DEFAULT_QUERY_MAX_BYTES})
  -h, --help             Show this help message
`;

function isPlainObject(val) {
	return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * Parses a declarative path expression such as `data.hits[].source`,
 * `items[0].name`, `items.0.name`, or `$.a["b.c"]` into typed tokens.
 */
function parsePathExpression(expr) {
	if (typeof expr !== "string") {
		throw new DataqError("INVALID_PATH", "Path must be a string", { path: expr }, 2);
	}
	let raw = expr.trim();
	if (raw === "" || raw === "$" || raw === ".") {
		return [];
	}
	if (raw.startsWith("$.")) {
		raw = raw.slice(2);
	} else if (raw.startsWith("$[")) {
		raw = raw.slice(1);
	} else if (raw.startsWith(".")) {
		raw = raw.slice(1);
	}

	const tokens = [];
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i];
		if (ch === ".") {
			if (i === 0 || i === raw.length - 1 || raw[i + 1] === ".") {
				throw new DataqError("INVALID_PATH", `Invalid path syntax: ${expr}`, { path: expr }, 2);
			}
			i += 1;
			continue;
		}
		if (ch === "[") {
			const closeIdx = raw.indexOf("]", i + 1);
			if (closeIdx === -1) {
				throw new DataqError(
					"INVALID_PATH",
					`Unclosed bracket in path: ${expr}`,
					{ path: expr },
					2,
				);
			}
			const inside = raw.slice(i + 1, closeIdx).trim();
			if (inside === "" || inside === "*") {
				tokens.push({ type: "wildcard", label: "[]" });
			} else if (/^\d+$/.test(inside)) {
				const idx = Number.parseInt(inside, 10);
				tokens.push({ type: "index", index: idx, label: `[${idx}]` });
			} else if (
				(inside.startsWith('"') && inside.endsWith('"')) ||
				(inside.startsWith("'") && inside.endsWith("'"))
			) {
				const key = inside.slice(1, -1);
				tokens.push({ type: "key", key, label: `[${inside}]` });
			} else {
				throw new DataqError(
					"INVALID_PATH",
					`Invalid bracket segment [${inside}] in path: ${expr}`,
					{ path: expr },
					2,
				);
			}
			i = closeIdx + 1;
			continue;
		}

		let start = i;
		while (i < raw.length && raw[i] !== "." && raw[i] !== "[") {
			i += 1;
		}
		const key = raw.slice(start, i);
		if (key.length > 0) {
			tokens.push({ type: "key", key, label: key });
		}
	}

	return tokens;
}

function appendPathLabel(parentLabel, token) {
	if (!parentLabel || parentLabel === "root") {
		return token.type === "key" ? token.key : token.label;
	}
	return token.type === "key" ? `${parentLabel}.${token.key}` : `${parentLabel}${token.label}`;
}

function collectAvailableKeys(node, isFanout) {
	const keys = new Set();
	if (isFanout && Array.isArray(node)) {
		for (const item of node.slice(0, 100)) {
			if (isPlainObject(item)) {
				for (const k of Object.keys(item)) {
					keys.add(k);
				}
			}
		}
	} else if (isPlainObject(node)) {
		for (const k of Object.keys(node)) {
			keys.add(k);
		}
	}
	const all = [...keys];
	return {
		availableKeys: all.slice(0, MAX_AVAILABLE_KEYS_IN_ERROR),
		moreKeys: Math.max(0, all.length - MAX_AVAILABLE_KEYS_IN_ERROR),
	};
}

function buildPathNotFoundError(fullPath, nearestParent, node, isFanout, detailReason) {
	const { availableKeys, moreKeys } = collectAvailableKeys(node, isFanout);
	const keyPart =
		availableKeys.length > 0
			? `; available keys: ${availableKeys.join(", ")}${moreKeys > 0 ? ` (+${moreKeys} more)` : ""}`
			: "";
	const reasonPart = detailReason ? ` (${detailReason})` : "";
	return new DataqError(
		"PATH_NOT_FOUND",
		`Path "${fullPath}" not found at "${nearestParent}"${reasonPart}${keyPart}`,
		{
			path: fullPath,
			nearestParent,
			availableKeys,
			...(moreKeys > 0 ? { moreKeys } : {}),
		},
		1,
	);
}

function resolvePath(rootData, pathExpr) {
	const tokens = parsePathExpression(pathExpr);
	if (tokens.length === 0) {
		return { value: rootData, isCollection: Array.isArray(rootData) };
	}

	let current = rootData;
	let isFanout = false;
	let nearestParent = "root";

	for (const token of tokens) {
		if (token.type === "wildcard") {
			if (isFanout) {
				if (!Array.isArray(current)) {
					throw buildPathNotFoundError(pathExpr, nearestParent, current, true, "not an array");
				}
				const flattened = [];
				let sawArray = false;
				for (const item of current) {
					if (Array.isArray(item)) {
						sawArray = true;
						for (const sub of item) {
							flattened.push(sub);
						}
					}
				}
				if (current.length > 0 && !sawArray) {
					throw buildPathNotFoundError(
						pathExpr,
						nearestParent,
						current,
						true,
						"elements are not arrays",
					);
				}
				current = flattened;
			} else {
				if (!Array.isArray(current)) {
					throw buildPathNotFoundError(
						pathExpr,
						nearestParent,
						current,
						false,
						`expected array, got ${current === null ? "null" : typeof current}`,
					);
				}
				isFanout = true;
			}
			nearestParent = appendPathLabel(nearestParent, token);
			continue;
		}

		if (token.type === "index") {
			if (isFanout) {
				const mapped = [];
				let matchedAny = false;
				for (const item of current) {
					if (Array.isArray(item) && token.index >= 0 && token.index < item.length) {
						matchedAny = true;
						mapped.push(item[token.index]);
					}
				}
				if (current.length > 0 && !matchedAny) {
					throw buildPathNotFoundError(
						pathExpr,
						nearestParent,
						current,
						true,
						`index ${token.index} out of bounds`,
					);
				}
				current = mapped;
			} else {
				if (!Array.isArray(current)) {
					throw buildPathNotFoundError(
						pathExpr,
						nearestParent,
						current,
						false,
						`expected array for index [${token.index}]`,
					);
				}
				if (token.index < 0 || token.index >= current.length) {
					throw buildPathNotFoundError(
						pathExpr,
						nearestParent,
						current,
						false,
						`index ${token.index} out of bounds (length ${current.length})`,
					);
				}
				current = current[token.index];
			}
			nearestParent = appendPathLabel(nearestParent, token);
			continue;
		}

		// token.type === "key"
		if (isFanout) {
			const mapped = [];
			let matchedAny = false;
			for (const item of current) {
				if (isPlainObject(item) && Object.hasOwn(item, token.key)) {
					matchedAny = true;
					mapped.push(item[token.key]);
				} else if (Array.isArray(item) && /^\d+$/.test(token.key)) {
					const idx = Number.parseInt(token.key, 10);
					if (idx >= 0 && idx < item.length) {
						matchedAny = true;
						mapped.push(item[idx]);
					}
				}
			}
			if (current.length > 0 && !matchedAny) {
				throw buildPathNotFoundError(
					pathExpr,
					nearestParent,
					current,
					true,
					`key "${token.key}" missing`,
				);
			}
			current = mapped;
			nearestParent = appendPathLabel(nearestParent, token);
			continue;
		}

		if (Array.isArray(current) && /^\d+$/.test(token.key)) {
			const idx = Number.parseInt(token.key, 10);
			if (idx < 0 || idx >= current.length) {
				throw buildPathNotFoundError(
					pathExpr,
					nearestParent,
					current,
					false,
					`index ${idx} out of bounds (length ${current.length})`,
				);
			}
			current = current[idx];
			nearestParent = appendPathLabel(nearestParent, token);
			continue;
		}

		if (!isPlainObject(current) || !Object.hasOwn(current, token.key)) {
			throw buildPathNotFoundError(
				pathExpr,
				nearestParent,
				current,
				false,
				`key "${token.key}" missing`,
			);
		}
		current = current[token.key];
		nearestParent = appendPathLabel(nearestParent, token);
	}

	return { value: current, isCollection: isFanout || Array.isArray(current) };
}

function unwrapLeafValue(rawVal) {
	if (rawVal !== null && typeof rawVal === "object") {
		return { value: rawVal, changed: false, skipped: 0 };
	}
	if (typeof rawVal === "string") {
		const parsed = tryParseJsonContainerString(rawVal);
		if (parsed.ok) {
			return { value: parsed.value, changed: true, skipped: 0 };
		}
	}
	return { value: rawVal, changed: false, skipped: 1 };
}

function unwrapAtTokens(node, tokens, idx) {
	if (idx >= tokens.length) {
		return unwrapLeafValue(node);
	}
	const token = tokens[idx];

	if (token.type === "wildcard") {
		if (!Array.isArray(node)) {
			return { value: node, changed: false, skipped: 1 };
		}
		let anyChanged = false;
		let totalSkipped = 0;
		const nextItems = new Array(node.length);
		for (let i = 0; i < node.length; i += 1) {
			const res = unwrapAtTokens(node[i], tokens, idx + 1);
			nextItems[i] = res.value;
			totalSkipped += res.skipped;
			if (res.changed) {
				anyChanged = true;
			}
		}
		return { value: anyChanged ? nextItems : node, changed: anyChanged, skipped: totalSkipped };
	}

	if (token.type === "index" || (token.type === "key" && Array.isArray(node) && /^\d+$/.test(token.key))) {
		const arrayIdx = token.type === "index" ? token.index : Number.parseInt(token.key, 10);
		if (!Array.isArray(node) || arrayIdx < 0 || arrayIdx >= node.length) {
			return { value: node, changed: false, skipped: 1 };
		}
		const res = unwrapAtTokens(node[arrayIdx], tokens, idx + 1);
		if (!res.changed) {
			return { value: node, changed: false, skipped: res.skipped };
		}
		const next = [...node];
		next[arrayIdx] = res.value;
		return { value: next, changed: true, skipped: res.skipped };
	}

	if (isPlainObject(node) && Object.hasOwn(node, token.key)) {
		const res = unwrapAtTokens(node[token.key], tokens, idx + 1);
		if (!res.changed) {
			return { value: node, changed: false, skipped: res.skipped };
		}
		return {
			value: { ...node, [token.key]: res.value },
			changed: true,
			skipped: res.skipped,
		};
	}

	return { value: node, changed: false, skipped: 1 };
}

function unwrapFieldOnRecord(record, rawField, tokens) {
	if (isPlainObject(record) && Object.hasOwn(record, rawField)) {
		const res = unwrapLeafValue(record[rawField]);
		return {
			record: res.changed ? { ...record, [rawField]: res.value } : record,
			skipped: res.skipped,
		};
	}
	const res = unwrapAtTokens(record, tokens, 0);
	return { record: res.value, skipped: res.skipped };
}

function applyUnwrap(records, unwrapFields) {
	if (unwrapFields.length === 0) {
		return { records, unwrapSkipped: undefined };
	}
	const parsedPaths = unwrapFields.map((field) => {
		const trimmed = typeof field === "string" ? field.trim() : "";
		const tokens = trimmed ? parsePathExpression(trimmed) : [];
		if (tokens.length === 0) {
			throw new DataqError(
				"INVALID_ARGUMENT",
				"--unwrap field must be non-empty",
				{ flag: "--unwrap" },
				2,
			);
		}
		return { rawField: trimmed, tokens };
	});

	let unwrapSkipped = 0;
	const nextRecords = records.map((rec) => {
		let current = rec;
		for (const { rawField, tokens } of parsedPaths) {
			const res = unwrapFieldOnRecord(current, rawField, tokens);
			current = res.record;
			unwrapSkipped += res.skipped;
		}
		return current;
	});

	return { records: nextRecords, unwrapSkipped };
}

const NUMERIC_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const WHERE_OP_MAP = new Map([
	["=", "eq"],
	["==", "eq"],
	["eq", "eq"],
	["!=", "ne"],
	["ne", "ne"],
	[">", "gt"],
	["gt", "gt"],
	[">=", "ge"],
	["ge", "ge"],
	["<", "lt"],
	["lt", "lt"],
	["<=", "le"],
	["le", "le"],
	["~", "regex"],
	["contains", "contains"],
	["exists", "exists"],
	["empty", "empty"],
]);

function parseFiniteNumber(raw) {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length > 0 && NUMERIC_RE.test(trimmed)) {
			const n = Number(trimmed);
			return Number.isFinite(n) ? n : null;
		}
	}
	return null;
}

function getValueByTokens(node, tokens, startIndex = 0) {
	let current = node;
	for (let i = startIndex; i < tokens.length; i += 1) {
		if (current === null || current === undefined) {
			return undefined;
		}
		const token = tokens[i];
		if (token.type === "key") {
			if (isPlainObject(current) && Object.hasOwn(current, token.key)) {
				current = current[token.key];
			} else if (Array.isArray(current) && /^\d+$/.test(token.key)) {
				const idx = Number.parseInt(token.key, 10);
				current = idx >= 0 && idx < current.length ? current[idx] : undefined;
			} else {
				return undefined;
			}
		} else if (token.type === "index") {
			if (Array.isArray(current) && token.index >= 0 && token.index < current.length) {
				current = current[token.index];
			} else {
				return undefined;
			}
		} else if (token.type === "wildcard") {
			if (!Array.isArray(current)) {
				return undefined;
			}
			if (i + 1 >= tokens.length) {
				return current;
			}
			const results = [];
			for (const item of current) {
				const val = getValueByTokens(item, tokens, i + 1);
				if (val !== undefined) {
					if (Array.isArray(val)) {
						results.push(...val);
					} else {
						results.push(val);
					}
				}
			}
			return results;
		}
	}
	return current;
}

function collectWildcardValues(node, tokens, startIndex = 0) {
	let current = node;
	for (let i = startIndex; i < tokens.length; i += 1) {
		if (current === null || current === undefined) {
			return [];
		}
		const token = tokens[i];
		if (token.type === "key") {
			if (isPlainObject(current) && Object.hasOwn(current, token.key)) {
				current = current[token.key];
			} else if (Array.isArray(current) && /^\d+$/.test(token.key)) {
				const idx = Number.parseInt(token.key, 10);
				if (idx >= 0 && idx < current.length) {
					current = current[idx];
				} else {
					return [];
				}
			} else {
				return [];
			}
		} else if (token.type === "index") {
			if (Array.isArray(current) && token.index >= 0 && token.index < current.length) {
				current = current[token.index];
			} else {
				return [];
			}
		} else if (token.type === "wildcard") {
			if (!Array.isArray(current)) {
				return [];
			}
			const results = [];
			for (const item of current) {
				results.push(...collectWildcardValues(item, tokens, i + 1));
			}
			return results;
		}
	}
	return [current];
}

function getFieldValue(record, fieldPath, parsedTokens) {
	if (record === null || record === undefined) {
		return undefined;
	}
	if (isPlainObject(record) && Object.hasOwn(record, fieldPath)) {
		return record[fieldPath];
	}
	return getValueByTokens(record, parsedTokens ?? parsePathExpression(fieldPath), 0);
}

function unquoteWhereValue(raw) {
	const trimmed = raw.trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		const quote = trimmed[0];
		const inner = trimmed.slice(1, -1).replace(/\\(.)/g, (_, ch) => {
			if (ch === quote || ch === "\\") return ch;
			if (ch === "n") return "\n";
			if (ch === "t") return "\t";
			return `\\${ch}`;
		});
		return { text: inner, quoted: true };
	}
	return { text: trimmed, quoted: false };
}

function parseWhereClause(expr) {
	if (typeof expr !== "string" || expr.trim().length === 0) {
		throw new DataqError(
			"INVALID_WHERE",
			"Where clause must be a non-empty string of the form '<field> <op> [value]'",
			{ where: expr },
			2,
		);
	}

	const trimmed = expr.trim();
	let field;
	let opRaw;
	let valueRaw;

	const spacedMatch =
		/^([^\s=!<>~]+)\s+(==|!=|>=|<=|=|>|<|~|[A-Za-z]+)(?:\s+([\s\S]+))?$/.exec(trimmed);
	if (spacedMatch && WHERE_OP_MAP.has(spacedMatch[2].toLowerCase())) {
		field = spacedMatch[1];
		opRaw = spacedMatch[2].toLowerCase();
		valueRaw = spacedMatch[3];
	} else {
		const compactMatch = /^([^\s=!<>~]+)\s*(==|!=|>=|<=|=|>|<|~)\s*([\s\S]+)$/.exec(trimmed);
		if (!compactMatch) {
			throw new DataqError(
				"INVALID_WHERE",
				`Invalid --where expression: "${expr}". Expected "<field> <op> <value>"`,
				{ where: expr },
				2,
			);
		}
		field = compactMatch[1];
		opRaw = compactMatch[2];
		valueRaw = compactMatch[3];
	}

	const op = WHERE_OP_MAP.get(opRaw);
	if (!op) {
		throw new DataqError(
			"INVALID_WHERE",
			`Unsupported operator "${opRaw}" in --where: "${expr}"`,
			{ where: expr, operator: opRaw },
			2,
		);
	}

	// Validate field path syntax upfront and cache parsed tokens
	const fieldTokens = parsePathExpression(field);
	const hasWildcard = fieldTokens.some((t) => t.type === "wildcard");

	if (op === "exists" || op === "empty") {
		let expected = true;
		if (valueRaw !== undefined && valueRaw.trim().length > 0) {
			const norm = unquoteWhereValue(valueRaw).text.toLowerCase();
			if (norm === "true") {
				expected = true;
			} else if (norm === "false") {
				expected = false;
			} else {
				throw new DataqError(
					"INVALID_WHERE",
					`Operator "${op}" accepts optional boolean (true/false), got: ${valueRaw}`,
					{ where: expr },
					2,
				);
			}
		}
		return { field, fieldTokens, hasWildcard, op, expected };
	}

	if (valueRaw === undefined || valueRaw.trim().length === 0) {
		throw new DataqError(
			"INVALID_WHERE",
			`Operator "${opRaw}" requires a value in --where: "${expr}"`,
			{ where: expr },
			2,
		);
	}

	const { text, quoted } = unquoteWhereValue(valueRaw);
	let regex = null;
	if (op === "regex") {
		try {
			regex = new RegExp(text);
		} catch (err) {
			throw new DataqError(
				"INVALID_REGEX",
				`Invalid regex pattern in --where "${expr}": ${err.message}`,
				{ where: expr, pattern: text },
				2,
			);
		}
	}

	const numVal = quoted ? null : parseFiniteNumber(text);
	const boolVal = !quoted && (text === "true" || text === "false") ? text === "true" : null;
	const isNullLiteral = !quoted && text === "null";

	return { field, fieldTokens, hasWildcard, op, text, quoted, numVal, boolVal, isNullLiteral, regex };
}

function evalEq(fieldVal, clause) {
	if (fieldVal === undefined) {
		return false;
	}
	if (fieldVal === null) {
		return clause.isNullLiteral;
	}
	if (typeof fieldVal === "boolean") {
		return clause.boolVal !== null && fieldVal === clause.boolVal;
	}
	if (typeof fieldVal === "number") {
		return clause.numVal !== null && fieldVal === clause.numVal;
	}
	if (typeof fieldVal === "string") {
		return fieldVal === clause.text;
	}
	return JSON.stringify(fieldVal) === clause.text;
}

function evalOrdering(fieldVal, clause) {
	if (
		fieldVal === undefined ||
		fieldVal === null ||
		typeof fieldVal === "boolean" ||
		typeof fieldVal === "object"
	) {
		return false;
	}

	let cmp;
	if (typeof fieldVal === "number") {
		if (clause.numVal === null) {
			return false;
		}
		cmp = fieldVal - clause.numVal;
	} else if (typeof fieldVal === "string") {
		cmp = fieldVal < clause.text ? -1 : fieldVal > clause.text ? 1 : 0;
	} else {
		return false;
	}

	switch (clause.op) {
		case "gt":
			return cmp > 0;
		case "ge":
			return cmp >= 0;
		case "lt":
			return cmp < 0;
		case "le":
			return cmp <= 0;
		default:
			return false;
	}
}

function evalContainsSingle(val, clause) {
	if (typeof val === "string") {
		return val.includes(clause.text);
	}
	if (Array.isArray(val)) {
		return val.some((item) => evalEq(item, clause));
	}
	return false;
}

function evalRegexSingle(val, clause) {
	if (val === undefined || val === null) {
		return false;
	}
	if (typeof val === "string") {
		return clause.regex.test(val);
	}
	if (typeof val === "number" || typeof val === "boolean") {
		return clause.regex.test(String(val));
	}
	if (Array.isArray(val)) {
		return val.some((item) => typeof item === "string" && clause.regex.test(item));
	}
	return false;
}

function isValueEmpty(val) {
	return (
		val === undefined ||
		val === null ||
		val === "" ||
		(Array.isArray(val) && val.length === 0) ||
		(isPlainObject(val) && Object.keys(val).length === 0)
	);
}

function evalWhereClause(record, clause) {
	if (clause.hasWildcard) {
		const values = collectWildcardValues(record, clause.fieldTokens, 0);
		switch (clause.op) {
			case "eq":
				return values.some((v) => evalEq(v, clause));
			case "ne":
				return !values.some((v) => evalEq(v, clause));
			case "gt":
			case "ge":
			case "lt":
			case "le":
				return values.some((v) => evalOrdering(v, clause));
			case "contains":
				return values.some((v) => evalContainsSingle(v, clause));
			case "regex":
				return values.some((v) => evalRegexSingle(v, clause));
			case "exists": {
				const present = values.some((v) => v !== undefined && v !== null);
				return clause.expected ? present : !present;
			}
			case "empty": {
				const isEmpty = values.length === 0 || values.every((v) => isValueEmpty(v));
				return clause.expected ? isEmpty : !isEmpty;
			}
			default:
				return false;
		}
	}

	const fieldVal = getFieldValue(record, clause.field, clause.fieldTokens);

	switch (clause.op) {
		case "eq":
			return evalEq(fieldVal, clause);
		case "ne":
			return !evalEq(fieldVal, clause);
		case "gt":
		case "ge":
		case "lt":
		case "le":
			return evalOrdering(fieldVal, clause);
		case "contains":
			return evalContainsSingle(fieldVal, clause);
		case "regex":
			return evalRegexSingle(fieldVal, clause);
		case "exists": {
			const present = fieldVal !== undefined && fieldVal !== null;
			return clause.expected ? present : !present;
		}
		case "empty": {
			const isEmpty = isValueEmpty(fieldVal);
			return clause.expected ? isEmpty : !isEmpty;
		}
		default:
			return false;
	}
}

function applyWhere(records, whereExprs) {
	if (whereExprs.length === 0) {
		return records;
	}
	const clauses = whereExprs.map((expr) => parseWhereClause(expr));
	return records.filter((rec) => clauses.every((clause) => evalWhereClause(rec, clause)));
}

function attachRegexCaptures(out, m) {
	const namedGroups = m.groups && Object.keys(m.groups).length > 0 ? m.groups : null;
	const positionalCaptures = m.length > 1 ? m.slice(1) : [];
	const namedCount = namedGroups ? Object.keys(namedGroups).length : 0;
	if (namedGroups) {
		for (const [k, v] of Object.entries(namedGroups)) {
			setOwnProp(out, k, v);
		}
	}
	if (positionalCaptures.length > 0 && positionalCaptures.length > namedCount) {
		out.captures = positionalCaptures;
	}
}

function applyRegex(records, regexPattern, regexField, isTextInput) {
	if (regexPattern === undefined) {
		if (regexField !== undefined) {
			throw new DataqError(
				"INVALID_ARGUMENT",
				"--regex-field requires --regex to be specified",
				{ flag: "--regex-field" },
				2,
			);
		}
		return records;
	}

	let regex;
	try {
		regex = new RegExp(regexPattern);
	} catch (err) {
		throw new DataqError(
			"INVALID_REGEX",
			`Invalid --regex pattern "${regexPattern}": ${err.message}`,
			{ flag: "--regex", pattern: regexPattern },
			2,
		);
	}

	const regexFieldTokens = regexField !== undefined ? parsePathExpression(regexField) : null;

	const matched = [];
	for (let idx = 0; idx < records.length; idx += 1) {
		const rec = records[idx];
		let targetText = null;

		if (regexField !== undefined) {
			const val = getFieldValue(rec, regexField, regexFieldTokens);
			if (typeof val === "string") {
				targetText = val;
			} else if (typeof val === "number" || typeof val === "boolean") {
				targetText = String(val);
			}
		} else if (isTextInput && isPlainObject(rec) && typeof rec.text === "string") {
			targetText = rec.text;
		} else if (typeof rec === "string") {
			targetText = rec;
		} else if (rec !== null && typeof rec === "object") {
			targetText = JSON.stringify(rec);
		} else if (rec !== undefined && rec !== null) {
			targetText = String(rec);
		}

		if (targetText === null) {
			continue;
		}
		const m = regex.exec(targetText);
		if (!m) {
			continue;
		}

		if (isTextInput && isPlainObject(rec)) {
			const out = { line: rec.line, match: m[0] };
			attachRegexCaptures(out, m);
			out.text = rec.text;
			matched.push(out);
		} else if (isPlainObject(rec)) {
			const out = { ...rec };
			if (!Object.hasOwn(out, "match")) {
				out.match = m[0];
			} else {
				out._match = m[0];
			}
			attachRegexCaptures(out, m);
			matched.push(out);
		} else {
			const out = { index: idx, match: m[0] };
			attachRegexCaptures(out, m);
			out.value = rec;
			matched.push(out);
		}
	}

	return matched;
}

function applyGroupBy(records, groupByField) {
	if (typeof groupByField !== "string" || groupByField.trim().length === 0) {
		throw new DataqError("INVALID_ARGUMENT", "--group-by requires a non-empty field name", {
			flag: "--group-by",
		}, 2);
	}
	parsePathExpression(groupByField.trim());

	const counts = new Map();
	for (const rec of records) {
		const rawVal = getFieldValue(rec, groupByField.trim());
		let mapKey;
		let displayKey;
		if (rawVal === undefined) {
			mapKey = "undefined:";
			displayKey = "(missing)";
		} else if (rawVal === null) {
			mapKey = "null:";
			displayKey = null;
		} else if (typeof rawVal === "object") {
			const serialized = JSON.stringify(rawVal);
			mapKey = `object:${serialized}`;
			displayKey = serialized;
		} else {
			mapKey = `${typeof rawVal}:${String(rawVal)}`;
			displayKey = rawVal;
		}
		const existing = counts.get(mapKey);
		if (existing) {
			existing.count += 1;
		} else {
			counts.set(mapKey, { key: displayKey, count: 1 });
		}
	}

	const totalRecords = records.length;
	const groups = [...counts.values()].map((entry) => ({
		key: entry.key,
		count: entry.count,
		percent: totalRecords > 0 ? Math.round((entry.count / totalRecords) * 1000) / 10 : 0,
	}));

	groups.sort((a, b) => {
		if (b.count !== a.count) {
			return b.count - a.count;
		}
		const ka = String(a.key);
		const kb = String(b.key);
		return ka < kb ? -1 : ka > kb ? 1 : 0;
	});

	return { groups, totalRecords };
}

function parseSortSpec(sortExpr) {
	if (typeof sortExpr !== "string" || sortExpr.trim().length === 0) {
		throw new DataqError("INVALID_ARGUMENT", "--sort requires <field[:asc|:desc]>", {
			flag: "--sort",
		}, 2);
	}
	const trimmed = sortExpr.trim();
	const colonIdx = trimmed.lastIndexOf(":");
	let field = trimmed;
	let direction = "asc";
	if (colonIdx !== -1) {
		const dirRaw = trimmed.slice(colonIdx + 1).toLowerCase();
		field = trimmed.slice(0, colonIdx).trim();
		if (dirRaw !== "asc" && dirRaw !== "desc") {
			throw new DataqError(
				"INVALID_ARGUMENT",
				`Invalid --sort direction "${trimmed.slice(colonIdx + 1)}"; expected :asc or :desc`,
				{ flag: "--sort", value: sortExpr },
				2,
			);
		}
		direction = dirRaw;
	}
	if (!field) {
		throw new DataqError("INVALID_ARGUMENT", `Missing field name in --sort: "${sortExpr}"`, {
			flag: "--sort",
			value: sortExpr,
		}, 2);
	}
	parsePathExpression(field);
	return { field, direction };
}

function compareSortValues(a, b, direction) {
	const aMissing = a === undefined || a === null;
	const bMissing = b === undefined || b === null;
	if (aMissing && bMissing) return 0;
	if (aMissing) return 1; // Always place null/undefined last
	if (bMissing) return -1;

	let cmp = 0;
	const aNum = parseFiniteNumber(a);
	const bNum = parseFiniteNumber(b);
	if (aNum !== null && bNum !== null && typeof a !== "boolean" && typeof b !== "boolean") {
		cmp = aNum - bNum;
	} else if (typeof a === "boolean" && typeof b === "boolean") {
		cmp = a === b ? 0 : a ? 1 : -1;
	} else {
		const sa = typeof a === "string" ? a : JSON.stringify(a);
		const sb = typeof b === "string" ? b : JSON.stringify(b);
		cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
	}
	return direction === "desc" ? -cmp : cmp;
}

function applySort(records, sortExpr) {
	const { field, direction } = parseSortSpec(sortExpr);
	return [...records].sort((a, b) =>
		compareSortValues(getFieldValue(a, field), getFieldValue(b, field), direction),
	);
}

function parseSelectFields(selectSpecs) {
	const fields = [];
	for (const spec of selectSpecs) {
		if (typeof spec !== "string") {
			throw new DataqError("INVALID_ARGUMENT", "--select entries must be strings", {
				flag: "--select",
			}, 2);
		}
		for (const part of spec.split(",")) {
			const trimmed = part.trim();
			if (trimmed.length > 0) {
				parsePathExpression(trimmed);
				fields.push(trimmed);
			}
		}
	}
	if (selectSpecs.length > 0 && fields.length === 0) {
		throw new DataqError("INVALID_ARGUMENT", "--select requires at least one field name", {
			flag: "--select",
		}, 2);
	}
	return fields;
}

function clipSelectedValue(val, maxChars = MAX_SELECT_VALUE_CHARS, depth = 0) {
	if (val === null || val === undefined || typeof val === "number" || typeof val === "boolean") {
		return val;
	}
	if (typeof val === "string") {
		return truncateChars(val, maxChars);
	}
	if (depth >= 4) {
		return truncateChars(JSON.stringify(val), maxChars);
	}
	if (Array.isArray(val)) {
		return val.map((item) => clipSelectedValue(item, maxChars, depth + 1));
	}
	if (isPlainObject(val)) {
		const out = {};
		for (const [k, v] of Object.entries(val)) {
			setOwnProp(out, k, clipSelectedValue(v, maxChars, depth + 1));
		}
		return out;
	}
	return truncateChars(String(val), maxChars);
}

function applySelect(records, selectFields) {
	if (selectFields.length === 0) {
		return records;
	}
	const parsedFields = selectFields.map((field) => ({
		field,
		tokens: parsePathExpression(field),
	}));
	return records.map((rec) => {
		const projected = {};
		for (const { field, tokens } of parsedFields) {
			const val = getFieldValue(rec, field, tokens);
			setOwnProp(projected, field, clipSelectedValue(val));
		}
		return projected;
	});
}

function renderSummaryLine(meta) {
	const parts = [`total: ${meta.total}`, `returned: ${meta.returned}`];
	if (meta.truncated > 0) {
		parts.push(`truncated: ${meta.truncated}`);
	}
	if (meta.offset > 0) {
		parts.push(`offset: ${meta.offset}`);
	}
	if (meta.unwrapSkipped !== undefined) {
		parts.push(`unwrap_skipped: ${meta.unwrapSkipped}`);
	}
	if (meta.omittedCols > 0) {
		parts.push(`+${meta.omittedCols} more cols`);
	}
	const base = parts.join(" | ");
	return meta.truncated > 0
		? `${base} (use --offset/--limit, --where, --select, or --max-bytes)\n`
		: `${base}\n`;
}

function renderJsonPayload(rows, meta, maxBytes) {
	const buildWithCount = (count) => {
		const truncated = Math.max(0, meta.total - meta.offset - count);
		const obj = {
			total: meta.total,
			returned: count,
			truncated,
			...(meta.offset > 0 ? { offset: meta.offset } : {}),
			...(meta.unwrapSkipped !== undefined ? { unwrap_skipped: meta.unwrapSkipped } : {}),
			...(truncated > 0
				? { hint: "Use --offset/--limit, --where, --select, or --max-bytes to narrow." }
				: {}),
			rows: rows.slice(0, count),
		};
		return `${JSON.stringify(obj)}\n`;
	};

	const minimal = `${JSON.stringify({
		total: meta.total,
		returned: 0,
		truncated: Math.max(0, meta.total - meta.offset),
		...(meta.offset > 0 ? { offset: meta.offset } : {}),
		rows: [],
	})}\n`;

	return packJsonWithinBytes(rows.length, maxBytes, buildWithCount, minimal, minimal);
}

function renderJsonlResult(rows, meta, maxBytes) {
	const encodedRows = rows.map((row) => `${JSON.stringify(row)}\n`);
	const makeMeta = (count) => {
		const truncated = Math.max(0, meta.total - meta.offset - count);
		if (truncated === 0 && meta.unwrapSkipped === undefined) {
			return "";
		}
		const metaObj = {
			_meta: {
				total: meta.total,
				returned: count,
				truncated,
				...(meta.offset > 0 ? { offset: meta.offset } : {}),
				...(meta.unwrapSkipped !== undefined ? { unwrap_skipped: meta.unwrapSkipped } : {}),
				...(truncated > 0
					? { hint: "Use --offset/--limit, --where, --select, or --max-bytes to narrow." }
					: {}),
			},
		};
		return `${JSON.stringify(metaObj)}\n`;
	};

	const fallback = `${JSON.stringify({
		_meta: {
			total: meta.total,
			returned: 0,
			truncated: Math.max(0, meta.total - meta.offset),
			...(meta.offset > 0 ? { offset: meta.offset } : {}),
		},
	})}\n`;

	return packJsonlLinesWithinBytes(encodedRows, maxBytes, makeMeta, fallback);
}

function renderTableResult(rows, meta, maxBytes) {
	if (rows.length === 0) {
		const out = `(no matching rows)\n${renderSummaryLine({ ...meta, returned: 0, truncated: Math.max(0, meta.total - meta.offset), omittedCols: 0 })}`;
		return clipLinesToBytes(out, maxBytes).text;
	}

	const allObjects = rows.every((r) => isPlainObject(r));
	let columns;
	let omittedCols = 0;
	if (allObjects) {
		const seen = new Set();
		for (const row of rows) {
			for (const k of Object.keys(row)) {
				seen.add(k);
			}
		}
		const allCols = [...seen];
		columns = allCols.slice(0, MAX_TABLE_COLUMNS);
		omittedCols = Math.max(0, allCols.length - columns.length);
	} else {
		columns = ["value"];
	}

	const tableHeader = renderMarkdownTableHeader(columns);

	for (const cellLimit of [MAX_TABLE_CELL_CHARS, 60, 30]) {
		const rowLines = rows.map((row) => {
			if (!allObjects) {
				return renderMarkdownTableRow([formatTableCell(row, cellLimit)]);
			}
			return renderMarkdownTableRow(
				columns.map((c) => {
					const val = Object.hasOwn(row, c) ? row[c] : undefined;
					if (meta.isGroupBy && c === "percent" && typeof val === "number") {
						return `${val}%`;
					}
					return formatTableCell(val, cellLimit);
				}),
			);
		});

		const buildWithCount = (count) => {
			const truncated = Math.max(0, meta.total - meta.offset - count);
			const summary = renderSummaryLine({
				...meta,
				returned: count,
				truncated,
				omittedCols,
			});
			return `${tableHeader}${rowLines.slice(0, count).join("")}${summary}`;
		};

		const packed = packItemsWithinBytes(rows.length, maxBytes, buildWithCount);
		if (packed.fits && packed.count > 0) {
			return packed.text;
		}
	}

	const emptySummary = renderSummaryLine({
		...meta,
		returned: 0,
		truncated: Math.max(0, meta.total - meta.offset),
		omittedCols,
	});
	return clipLinesToBytes(`${tableHeader}${emptySummary}`, maxBytes, emptySummary).text;
}

function normalizeStringList(raw, keyName) {
	if (raw === undefined) {
		return [];
	}
	if (typeof raw === "string") {
		return [raw];
	}
	if (Array.isArray(raw) && raw.every((v) => typeof v === "string")) {
		return raw;
	}
	throw new DataqError(
		"INVALID_ARGUMENT",
		`Batch option "${keyName}" must be a string or array of strings`,
		{ key: keyName },
		2,
	);
}

function parseBatchIntOption(raw, keyName, min) {
	if (raw === undefined) {
		return undefined;
	}
	if (typeof raw === "number") {
		if (!Number.isSafeInteger(raw) || raw < min) {
			throw new DataqError(
				"INVALID_ARGUMENT",
				`Batch option "${keyName}" must be an integer >= ${min}, got: ${raw}`,
				{ key: keyName, value: raw },
				2,
			);
		}
		return raw;
	}
	if (typeof raw === "string") {
		return parseBoundedInt(raw, keyName, { min });
	}
	throw new DataqError(
		"INVALID_ARGUMENT",
		`Batch option "${keyName}" must be an integer >= ${min}`,
		{ key: keyName },
		2,
	);
}

function pickSingleAlias(obj, aliases, canonicalName) {
	let foundKey = null;
	let foundVal;
	for (const alias of aliases) {
		if (Object.hasOwn(obj, alias) && obj[alias] !== undefined) {
			if (foundKey !== null) {
				throw new DataqError(
					"INVALID_ARGUMENT",
					`Specify only one of ${aliases.join(" / ")} for "${canonicalName}"`,
					{ key: canonicalName },
					2,
				);
			}
			foundKey = alias;
			foundVal = obj[alias];
		}
	}
	if (foundVal !== undefined && typeof foundVal !== "string") {
		throw new DataqError(
			"INVALID_ARGUMENT",
			`Batch option "${foundKey}" must be a string`,
			{ key: foundKey },
			2,
		);
	}
	return foundVal;
}

function parseBatchItem(rawItem, fallbackName) {
	if (!isPlainObject(rawItem)) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			`Batch entry ${fallbackName} must be a JSON object`,
			{ name: fallbackName },
			2,
		);
	}

	for (const key of Object.keys(rawItem)) {
		if (key === "eval") {
			throw new DataqError(
				"UNSUPPORTED_OPTION",
				"Arbitrary expression evaluation (eval) is not supported; dataq is a declarative read-only CLI",
				{ key: "eval" },
				2,
			);
		}
		if (!BATCH_ITEM_ALLOWED_KEYS.has(key)) {
			throw new DataqError(
				"INVALID_ARGUMENT",
				`Unknown batch query option: ${key}`,
				{ key },
				2,
			);
		}
	}

	const name =
		typeof rawItem.name === "string" && rawItem.name.trim().length > 0
			? rawItem.name.trim()
			: fallbackName;

	if (rawItem.path !== undefined && typeof rawItem.path !== "string") {
		throw new DataqError("INVALID_ARGUMENT", 'Batch option "path" must be a string', {
			key: "path",
		}, 2);
	}
	if (rawItem.regex !== undefined && typeof rawItem.regex !== "string") {
		throw new DataqError("INVALID_ARGUMENT", 'Batch option "regex" must be a string', {
			key: "regex",
		}, 2);
	}
	if (rawItem.sort !== undefined && typeof rawItem.sort !== "string") {
		throw new DataqError("INVALID_ARGUMENT", 'Batch option "sort" must be a string', {
			key: "sort",
		}, 2);
	}

	const regexField = pickSingleAlias(
		rawItem,
		["regex_field", "regex-field", "regexField"],
		"regex_field",
	);
	const groupBy = pickSingleAlias(rawItem, ["group_by", "group-by", "groupBy"], "group_by");

	if (regexField !== undefined && rawItem.regex === undefined) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			"regex_field requires regex to be specified",
			{ key: "regex_field" },
			2,
		);
	}

	const offset = parseBatchIntOption(rawItem.offset, "offset", 0) ?? 0;
	const limit = parseBatchIntOption(rawItem.limit, "limit", 1) ?? DEFAULT_QUERY_LIMIT;
	const unwrap = normalizeStringList(rawItem.unwrap, "unwrap");
	const where = normalizeStringList(rawItem.where, "where");
	const select = parseSelectFields(normalizeStringList(rawItem.select, "select"));

	if (rawItem.sort !== undefined) {
		parseSortSpec(rawItem.sort);
	}

	return {
		name,
		path: rawItem.path,
		unwrap,
		where,
		regex: rawItem.regex,
		regexField,
		groupBy,
		sort: rawItem.sort,
		offset,
		limit,
		select,
	};
}

function executePipeline(normalized, opts) {
	let records;
	if (normalized.format === "text") {
		if (opts.path !== undefined) {
			throw new DataqError(
				"PATH_NOT_FOUND",
				`Path "${opts.path}" cannot be evaluated on plain text input`,
				{ path: opts.path, nearestParent: "root", availableKeys: [] },
				1,
			);
		}
		records = (normalized.lines ?? []).map((text, idx) => ({ line: idx + 1, text }));
	} else {
		const target =
			opts.path !== undefined
				? resolvePath(normalized.data, opts.path)
				: { value: normalized.data, isCollection: Array.isArray(normalized.data) };
		records = target.isCollection ? target.value : [target.value];
	}

	const unwrapped = applyUnwrap(records, opts.unwrap);
	records = unwrapped.records;
	records = applyWhere(records, opts.where);
	records = applyRegex(records, opts.regex, opts.regexField, normalized.format === "text");

	let isGroupBy = false;
	if (opts.groupBy !== undefined) {
		const grouped = applyGroupBy(records, opts.groupBy);
		records = grouped.groups;
		isGroupBy = true;
	}
	if (opts.sort !== undefined) {
		records = applySort(records, opts.sort);
	}

	const total = records.length;
	let sliced = records.slice(opts.offset, opts.offset + opts.limit);
	if (opts.select.length > 0) {
		sliced = applySelect(sliced, opts.select);
	}

	return {
		rows: sliced,
		meta: {
			total,
			offset: opts.offset,
			isGroupBy,
			...(unwrapped.unwrapSkipped !== undefined ? { unwrapSkipped: unwrapped.unwrapSkipped } : {}),
		},
	};
}

/**
 * Water-filling max-min fair byte allocation:
 * Any subquery whose natural byte length <= equal share keeps its exact need,
 * and all unused surplus is redistributed evenly among heavier subqueries.
 */
function allocateFairBudgets(needs, totalAvailable) {
	const n = needs.length;
	const alloc = new Array(n).fill(0);
	if (n === 0 || totalAvailable <= 0) {
		return alloc;
	}

	const order = needs.map((need, idx) => ({ need, idx })).sort((a, b) => a.need - b.need);
	let remaining = totalAvailable;

	for (let k = 0; k < n; k += 1) {
		const remCount = n - k;
		const share = Math.floor(remaining / remCount);
		if (order[k].need <= share) {
			alloc[order[k].idx] = order[k].need;
			remaining -= order[k].need;
		} else {
			const base = Math.floor(remaining / remCount);
			let extra = remaining % remCount;
			for (let j = k; j < n; j += 1) {
				alloc[order[j].idx] = base + (extra > 0 ? 1 : 0);
				if (extra > 0) extra -= 1;
			}
			break;
		}
	}

	return alloc;
}

function renderJsonBatchEntryState(outcome, budgetBytes) {
	if (!outcome.ok) {
		const full = JSON.stringify({ name: outcome.name, ok: false, error: outcome.error });
		if (utf8ByteLength(full) <= budgetBytes) {
			return { text: full, truncated: false };
		}
		const slimErr = { code: outcome.error.code, message: outcome.error.message };
		const slim = JSON.stringify({ name: outcome.name, ok: false, error: slimErr });
		if (utf8ByteLength(slim) <= budgetBytes) {
			return { text: slim, truncated: false };
		}
		const minimal = JSON.stringify({
			name: outcome.name,
			ok: false,
			error: { code: outcome.error.code, message: truncateChars(outcome.error.message, 40) },
		});
		if (utf8ByteLength(minimal) <= budgetBytes) {
			return { text: minimal, truncated: false };
		}
		return {
			text: JSON.stringify({ name: outcome.name, ok: false, error: { code: outcome.error.code } }),
			truncated: false,
		};
	}

	const { rows, meta } = outcome;
	const buildWithCount = (count) => {
		const truncated = Math.max(0, meta.total - meta.offset - count);
		return JSON.stringify({
			name: outcome.name,
			ok: true,
			total: meta.total,
			returned: count,
			truncated,
			...(meta.offset > 0 ? { offset: meta.offset } : {}),
			...(meta.unwrapSkipped !== undefined ? { unwrap_skipped: meta.unwrapSkipped } : {}),
			...(truncated > 0
				? { hint: "Use --offset/--limit, --where, --select, or --max-bytes to narrow." }
				: {}),
			rows: rows.slice(0, count),
		});
	};

	const packed = packItemsWithinBytes(rows.length, budgetBytes, buildWithCount);
	if (packed.fits) {
		const truncated = Math.max(0, meta.total - meta.offset - packed.count) > 0;
		return { text: packed.text, truncated };
	}

	const truncatedCount = Math.max(0, meta.total - meta.offset);
	return {
		text: JSON.stringify({
			name: outcome.name,
			ok: true,
			total: meta.total,
			returned: 0,
			truncated: truncatedCount,
			...(meta.offset > 0 ? { offset: meta.offset } : {}),
			rows: [],
		}),
		truncated: truncatedCount > 0,
	};
}

function renderTableBatchSectionState(outcome, budgetBytes) {
	const header = `### ${outcome.name}\n`;
	const headerBytes = utf8ByteLength(header);
	if (budgetBytes <= headerBytes) {
		return { text: clipLinesToBytes(header, budgetBytes).text, truncated: true };
	}
	const innerBudget = budgetBytes - headerBytes;
	if (!outcome.ok) {
		const errLine = `error [${outcome.error.code}]: ${outcome.error.message}\n`;
		return { text: `${header}${clipLinesToBytes(errLine, innerBudget).text}`, truncated: false };
	}
	const tableBody = renderTableResult(outcome.rows, outcome.meta, innerBudget);
	return { text: `${header}${tableBody}`, truncated: false };
}

function renderSubqueriesFairly(outcomes, availableBudget, renderState) {
	const n = outcomes.length;
	const uncapped = outcomes.map((o) => renderState(o, Number.MAX_SAFE_INTEGER));
	const needs = uncapped.map((s) => utf8ByteLength(s.text));
	const alloc = allocateFairBudgets(needs, availableBudget);

	const rendered = outcomes.map((o, i) =>
		needs[i] <= alloc[i] ? uncapped[i] : renderState(o, alloc[i]),
	);

	// Reclaim discrete-row rounding surplus and give it to truncated subqueries.
	for (let pass = 0; pass < 2; pass += 1) {
		const used = rendered.reduce((sum, s) => sum + utf8ByteLength(s.text), 0);
		const surplus = availableBudget - used;
		if (surplus <= 16) {
			break;
		}
		const truncatedIndices = [];
		for (let i = 0; i < n; i += 1) {
			if (utf8ByteLength(rendered[i].text) < needs[i]) {
				truncatedIndices.push(i);
			}
		}
		if (truncatedIndices.length === 0) {
			break;
		}
		const bonus = Math.floor(surplus / truncatedIndices.length);
		let extra = surplus % truncatedIndices.length;
		let grew = false;
		for (const idx of truncatedIndices) {
			const currentBytes = utf8ByteLength(rendered[idx].text);
			const targetBudget = Math.min(needs[idx], currentBytes + bonus + (extra > 0 ? 1 : 0));
			if (extra > 0) extra -= 1;
			if (targetBudget > currentBytes) {
				const candidate = renderState(outcomes[idx], targetBudget);
				const candBytes = utf8ByteLength(candidate.text);
				if (candBytes > currentBytes && candBytes <= targetBudget) {
					rendered[idx] = candidate;
					grew = true;
				}
			}
		}
		if (!grew) {
			break;
		}
	}

	return { rendered, uncapped };
}

function packTightBatchJson(outcomes, minimalTexts, maxBytes, buildWrapper) {
	const n = outcomes.length;
	const packed = packItemsWithinBytes(n, maxBytes, (count) =>
		buildWrapper(minimalTexts.slice(0, count), count),
	);
	if (!packed.fits || packed.count === 0) {
		return null;
	}
	const keptCount = packed.count;
	const emptyWrapperBytes = utf8ByteLength(buildWrapper(new Array(keptCount).fill(""), keptCount));
	const innerBudget = Math.max(0, maxBytes - emptyWrapperBytes);
	const { rendered: upgraded } = renderSubqueriesFairly(
		outcomes.slice(0, keptCount),
		innerBudget,
		renderJsonBatchEntryState,
	);
	const upgradedText = buildWrapper(
		upgraded.map((s) => s.text),
		keptCount,
	);
	return utf8ByteLength(upgradedText) <= maxBytes ? upgradedText : packed.text;
}

function renderBatchWithFairBudget(outcomes, outputFormat, maxBytes) {
	const n = outcomes.length;

	if (outputFormat === "json") {
		const overheadBytes = utf8ByteLength('{"batch":[]}\n') + Math.max(0, n - 1);
		const { rendered } = renderSubqueriesFairly(
			outcomes,
			Math.max(0, maxBytes - overheadBytes),
			renderJsonBatchEntryState,
		);
		const texts = rendered.map((s) => s.text);
		const assembled = `{"batch":[${texts.join(",")}]}\n`;
		if (utf8ByteLength(assembled) <= maxBytes) {
			return assembled;
		}

		const minimalTexts = outcomes.map((o) => renderJsonBatchEntryState(o, 0).text);
		const verbose = packTightBatchJson(
			outcomes,
			minimalTexts,
			maxBytes,
			(entries, count) =>
				`{"batch":[${entries.join(",")}],"truncated":true,"returned":${count},"totalQueries":${n},"omittedQueries":${n - count},"maxBytes":${maxBytes}}\n`,
		);
		if (verbose !== null) {
			return verbose;
		}

		const slim = packTightBatchJson(
			outcomes,
			minimalTexts,
			maxBytes,
			(entries) => `{"batch":[${entries.join(",")}],"truncated":true}\n`,
		);
		if (slim !== null) {
			return slim;
		}

		const fallback = `${JSON.stringify({ batch: [], truncated: true, maxBytes })}\n`;
		if (utf8ByteLength(fallback) <= maxBytes) {
			return fallback;
		}
		const tiny = `${JSON.stringify({ batch: [], truncated: true })}\n`;
		return utf8ByteLength(tiny) <= maxBytes ? tiny : clipUtf8Bytes(tiny, maxBytes);
	}

	if (outputFormat === "jsonl") {
		const makeMeta = (kept, states) => {
			const omittedQueries = n - kept;
			let truncatedQueries = 0;
			for (let i = 0; i < kept; i += 1) {
				if (states[i].truncated) {
					truncatedQueries += 1;
				}
			}
			if (omittedQueries === 0 && truncatedQueries === 0) {
				return "";
			}
			return `${JSON.stringify({
				_truncated: true,
				returned: kept,
				totalQueries: n,
				omittedQueries,
				...(truncatedQueries > 0 ? { truncatedQueries } : {}),
				maxBytes,
				hint: "Use --max-bytes, --select, or fewer batch queries.",
			})}\n`;
		};

		const uncapped = outcomes.map((o) => renderJsonBatchEntryState(o, Number.MAX_SAFE_INTEGER));
		const uncappedLines = uncapped.map((s) => `${s.text}\n`);
		const uncappedMeta = makeMeta(n, uncapped);
		if (uncappedMeta === "" && utf8ByteLength(uncappedLines.join("")) <= maxBytes) {
			return uncappedLines.join("");
		}

		const metaReserve = utf8ByteLength(
			makeMeta(
				n,
				outcomes.map(() => ({ truncated: true })),
			),
		);
		const { rendered } = renderSubqueriesFairly(
			outcomes,
			Math.max(0, maxBytes - n - metaReserve),
			renderJsonBatchEntryState,
		);
		const lines = rendered.map((s) => `${s.text}\n`);
		return packJsonlLinesWithinBytes(lines, maxBytes, (kept) => makeMeta(kept, rendered));
	}

	const overheadBytes = Math.max(0, n - 1);
	const { rendered } = renderSubqueriesFairly(
		outcomes,
		Math.max(0, maxBytes - overheadBytes),
		renderTableBatchSectionState,
	);
	const assembled = rendered.map((s) => s.text).join("\n");
	if (utf8ByteLength(assembled) > maxBytes) {
		return clipLinesToBytes(assembled, maxBytes, `... (truncated to ${maxBytes}B)\n`).text;
	}
	return assembled;
}

async function loadBatchSpec(batchArg, batchFileArg, stdinStream) {
	let rawText;
	if (batchArg !== undefined) {
		if (batchArg === "-") {
			const buf = await readStreamWithLimit(
				stdinStream ?? process.stdin,
				MAX_BATCH_SPEC_BYTES,
				"--batch stdin",
				{ hint: "Keep batch specifications under 2 MB." },
			);
			rawText = buf.toString("utf8");
		} else {
			if (utf8ByteLength(batchArg) > MAX_BATCH_SPEC_BYTES) {
				throw new DataqError(
					"INPUT_TOO_LARGE",
					`--batch exceeds ${MAX_BATCH_SPEC_BYTES} byte limit`,
					{ source: "--batch", maxBytes: MAX_BATCH_SPEC_BYTES },
				);
			}
			rawText = batchArg;
		}
	} else if (batchFileArg === "-") {
		const buf = await readStreamWithLimit(
			stdinStream ?? process.stdin,
			MAX_BATCH_SPEC_BYTES,
			"--batch-file stdin",
			{ hint: "Keep batch specifications under 2 MB." },
		);
		rawText = buf.toString("utf8");
	} else {
		const { buf } = await readBoundedFile(batchFileArg, MAX_BATCH_SPEC_BYTES, {
			label: "Batch file",
			hint: "Keep batch specification files under 2 MB.",
		});
		rawText = buf.toString("utf8");
	}

	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		throw new DataqError("INVALID_BATCH", `Invalid --batch JSON: ${err.message}`, {}, 2);
	}

	if (!Array.isArray(parsed) || parsed.length === 0) {
		throw new DataqError(
			"INVALID_BATCH",
			"--batch must be a non-empty JSON array of query objects",
			{},
			2,
		);
	}
	return parsed;
}

function assertNotSqliteInput(normalized) {
	if (normalized.format === "sqlite") {
		throw new DataqError(
			"UNSUPPORTED_INPUT_FORMAT",
			"SQLite databases cannot be queried with `dataq query`; use `dataq sqlite` instead",
			{
				source: normalized.source,
				hint: `Run \`dataq sqlite ${normalized.source}\` to inspect schema or pass \`--sql "SELECT ..."\`.`,
			},
			1,
		);
	}
}

export async function runQueryCommand(argv, io) {
	const { values, positionals } = parseCliArgs(argv, {
		"--input-format": { type: "string" },
		"--path": { type: "string" },
		"--unwrap": { type: "string", multiple: true },
		"--where": { type: "string", multiple: true },
		"--regex": { type: "string" },
		"--regex-field": { type: "string" },
		"--group-by": { type: "string" },
		"--sort": { type: "string" },
		"--offset": { type: "string" },
		"--limit": { type: "string" },
		"--select": { type: "string", multiple: true },
		"--batch": { type: "string" },
		"--batch-file": { type: "string" },
		"--format": { type: "string" },
		"--max-bytes": { type: "string" },
	});

	if (values.help) {
		io.stdout.write(QUERY_USAGE);
		return 0;
	}

	const inputSource = requireSinglePositional(positionals, "query", {
		missingMsg: "query requires an input path or '-' for stdin",
		extraNoun: "input path",
		hint: "Usage: dataq query <file|-> [options]",
	});
	const inputFormat = parseInputFormat(values["--input-format"]);
	const outputFormat = parseOutputFormat(values["--format"], {
		defaultFormat: "table",
		cmdName: "query",
	});
	const maxBytes = parseMaxBytes(values["--max-bytes"], DEFAULT_QUERY_MAX_BYTES);

	const hasBatch = values["--batch"] !== undefined || values["--batch-file"] !== undefined;
	if (values["--batch"] !== undefined && values["--batch-file"] !== undefined) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			"Specify either --batch or --batch-file, not both",
			{},
			2,
		);
	}

	if (hasBatch) {
		if (
			inputSource === "-" &&
			(values["--batch"] === "-" || values["--batch-file"] === "-")
		) {
			throw new DataqError(
				"CONFLICTING_STDIN",
				"Cannot read both input data and --batch specification from stdin ('-')",
				{
					hint: "Pass an input file path, use --batch-file <path>, or pass inline JSON to --batch.",
				},
				2,
			);
		}

		const conflictingSingleFlags = [
			["--path", values["--path"] !== undefined],
			["--unwrap", values["--unwrap"].length > 0],
			["--where", values["--where"].length > 0],
			["--regex", values["--regex"] !== undefined],
			["--regex-field", values["--regex-field"] !== undefined],
			["--group-by", values["--group-by"] !== undefined],
			["--sort", values["--sort"] !== undefined],
			["--offset", values["--offset"] !== undefined],
			["--limit", values["--limit"] !== undefined],
			["--select", values["--select"].length > 0],
		]
			.filter(([, present]) => present)
			.map(([flag]) => flag);

		if (conflictingSingleFlags.length > 0) {
			throw new DataqError(
				"INVALID_ARGUMENT",
				`Single-query flags (${conflictingSingleFlags.join(", ")}) cannot be combined with --batch/--batch-file`,
				{ flags: conflictingSingleFlags },
				2,
			);
		}

		const batchItems = await loadBatchSpec(values["--batch"], values["--batch-file"], io.stdin);
		const normalized = await loadInput(inputSource, {
			inputFormat,
			stdin: io.stdin,
		});
		assertNotSqliteInput(normalized);

		const outcomes = [];
		for (let i = 0; i < batchItems.length; i += 1) {
			const rawItem = batchItems[i];
			const fallbackName =
				isPlainObject(rawItem) && typeof rawItem.name === "string" && rawItem.name.trim().length > 0
					? rawItem.name.trim()
					: `#${i + 1}`;
			try {
				const queryOpts = parseBatchItem(rawItem, fallbackName);
				const result = executePipeline(normalized, queryOpts);
				outcomes.push({
					name: queryOpts.name,
					ok: true,
					rows: result.rows,
					meta: result.meta,
				});
			} catch (err) {
				const errorPayload =
					err instanceof DataqError
						? err.toPayload().error
						: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) };
				outcomes.push({
					name: fallbackName,
					ok: false,
					error: errorPayload,
				});
			}
		}

		const output = renderBatchWithFairBudget(outcomes, outputFormat, maxBytes);
		io.stdout.write(output);
		return 0;
	}

	const offset =
		values["--offset"] !== undefined
			? parseBoundedInt(values["--offset"], "--offset", { min: 0 })
			: 0;

	const limit =
		values["--limit"] !== undefined
			? parseBoundedInt(values["--limit"], "--limit", { min: 1 })
			: DEFAULT_QUERY_LIMIT;

	if (values["--regex-field"] !== undefined && values["--regex"] === undefined) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			"--regex-field requires --regex to be specified",
			{ flag: "--regex-field" },
			2,
		);
	}
	if (values["--sort"] !== undefined) {
		parseSortSpec(values["--sort"]);
	}
	const selectFields = parseSelectFields(values["--select"]);

	const normalized = await loadInput(inputSource, {
		inputFormat,
		stdin: io.stdin,
	});
	assertNotSqliteInput(normalized);

	const { rows, meta } = executePipeline(normalized, {
		path: values["--path"],
		unwrap: values["--unwrap"],
		where: values["--where"],
		regex: values["--regex"],
		regexField: values["--regex-field"],
		groupBy: values["--group-by"],
		sort: values["--sort"],
		offset,
		limit,
		select: selectFields,
	});

	let output;
	if (outputFormat === "json") {
		output = renderJsonPayload(rows, meta, maxBytes);
	} else if (outputFormat === "jsonl") {
		output = renderJsonlResult(rows, meta, maxBytes);
	} else {
		output = renderTableResult(rows, meta, maxBytes);
	}
	io.stdout.write(output);
	return 0;
}
