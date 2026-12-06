import {
	clipLinesToBytes,
	clipUtf8Bytes,
	DEFAULT_OUTLINE_MAX_BYTES,
	setOwnProp,
	truncateChars,
	utf8ByteLength,
} from "./budget.mjs";
import { tryParseJsonContainerString } from "./input.mjs";

const MAX_ARRAY_SAMPLE = 100;
const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_KEYS = 40;
const MAX_SAMPLE_ITEMS = 2;
const MAX_SAMPLE_VALUE_CHARS = 120;
const MAX_SAMPLE_OBJECT_KEYS = 12;
const MAX_SAMPLE_ARRAY_ITEMS = 3;
const MAX_SAMPLE_DEPTH = 3;
const MAX_JSON_STRING_KEYS_PREVIEW = 8;
const TEXT_PATTERN_SAMPLE_LINES = 2000;
const TEXT_PREVIEW_EDGE_LINES = 5;

function valueKind(val) {
	if (val === null) return "null";
	if (Array.isArray(val)) return "array";
	return typeof val;
}

function inspectJsonStringValue(str) {
	const parsed = tryParseJsonContainerString(str);
	if (!parsed.ok) {
		return null;
	}
	const inner = parsed.value;
	if (Array.isArray(inner)) {
		const elemTypes = new Set();
		const innerKeys = new Set();
		for (const item of inner.slice(0, 20)) {
			const k = valueKind(item);
			elemTypes.add(k);
			if (k === "object") {
				for (const key of Object.keys(item)) {
					innerKeys.add(key);
				}
			}
		}
		return {
			innerKind: "array",
			length: inner.length,
			elemTypes: [...elemTypes],
			innerKeys: [...innerKeys],
		};
	}
	return {
		innerKind: "object",
		innerKeys: Object.keys(inner),
	};
}

function mergeJsonStringInfo(acc, info) {
	if (!acc) {
		return {
			innerKinds: new Set([info.innerKind]),
			innerKeys: new Set(info.innerKeys),
			elemTypes: new Set(info.elemTypes ?? []),
		};
	}
	acc.innerKinds.add(info.innerKind);
	for (const k of info.innerKeys) {
		acc.innerKeys.add(k);
	}
	for (const t of info.elemTypes ?? []) {
		acc.elemTypes.add(t);
	}
	return acc;
}

function finalizeJsonStringInfo(acc) {
	if (!acc) return null;
	const kinds = [...acc.innerKinds];
	const allKeys = [...acc.innerKeys];
	return {
		innerKind: kinds.length === 1 ? kinds[0] : "mixed",
		keys: allKeys.slice(0, MAX_JSON_STRING_KEYS_PREVIEW),
		moreKeys: Math.max(0, allKeys.length - MAX_JSON_STRING_KEYS_PREVIEW),
		elemTypes: [...acc.elemTypes],
	};
}

function formatJsonStringDescriptor(info) {
	if (!info) return "json-string";
	if (info.innerKind === "object") {
		if (info.keys.length === 0) {
			return "json-string{empty}";
		}
		const suffix = info.moreKeys > 0 ? `, +${info.moreKeys} more` : "";
		return `json-string{keys: ${info.keys.join(", ")}${suffix}}`;
	}
	if (info.innerKind === "array") {
		if (info.keys.length > 0) {
			const suffix = info.moreKeys > 0 ? `, +${info.moreKeys} more` : "";
			return `json-string[array of {keys: ${info.keys.join(", ")}${suffix}}]`;
		}
		if (info.elemTypes.length > 0) {
			return `json-string[array of ${info.elemTypes.join("|")}]`;
		}
		return "json-string[empty]";
	}
	if (info.keys.length > 0) {
		const suffix = info.moreKeys > 0 ? `, +${info.moreKeys} more` : "";
		return `json-string{keys: ${info.keys.join(", ")}${suffix}}`;
	}
	return "json-string";
}

function buildObjectSchema(obj, depth, fieldPath, ctx) {
	const entries = Object.entries(obj);
	const totalKeys = entries.length;
	if (depth >= ctx.maxDepth) {
		return {
			kind: "object",
			keyCount: totalKeys,
			foldedDepth: true,
			fields: [],
			omittedKeys: 0,
		};
	}

	const limited = entries.slice(0, ctx.maxKeys);
	const omittedKeys = Math.max(0, totalKeys - limited.length);
	const fields = [];

	for (const [key, val] of limited) {
		const childPath = fieldPath ? `${fieldPath}.${key}` : key;
		const kind = valueKind(val);
		if (kind === "string") {
			const jsInfo = inspectJsonStringValue(val);
			if (jsInfo) {
				ctx.unwrapCandidates.add(childPath);
				fields.push({
					name: key,
					types: ["json-string"],
					jsonString: finalizeJsonStringInfo(mergeJsonStringInfo(null, jsInfo)),
				});
				continue;
			}
			fields.push({ name: key, types: ["string"] });
			continue;
		}
		if (kind === "object") {
			fields.push({
				name: key,
				types: ["object"],
				child: buildObjectSchema(val, depth + 1, childPath, ctx),
			});
			continue;
		}
		if (kind === "array") {
			fields.push({
				name: key,
				types: ["array"],
				child: buildArraySchema(val, depth + 1, childPath, ctx),
			});
			continue;
		}
		fields.push({ name: key, types: [kind] });
	}

	return {
		kind: "object",
		keyCount: totalKeys,
		foldedDepth: false,
		fields,
		omittedKeys,
	};
}

function buildMergedObjectSchema(objects, depth, fieldPath, ctx) {
	const fieldMap = new Map();
	for (const obj of objects) {
		for (const [key, val] of Object.entries(obj)) {
			let entry = fieldMap.get(key);
			if (!entry) {
				entry = {
					name: key,
					count: 0,
					types: new Set(),
					jsonStringAcc: null,
					nestedObjects: [],
					nestedArrays: [],
				};
				fieldMap.set(key, entry);
			}
			entry.count += 1;
			const kind = valueKind(val);
			if (kind === "string") {
				const jsInfo = inspectJsonStringValue(val);
				if (jsInfo) {
					entry.types.add("json-string");
					entry.jsonStringAcc = mergeJsonStringInfo(entry.jsonStringAcc, jsInfo);
				} else {
					entry.types.add("string");
				}
			} else {
				entry.types.add(kind);
				if (kind === "object") {
					entry.nestedObjects.push(val);
				} else if (kind === "array") {
					entry.nestedArrays.push(val);
				}
			}
		}
	}

	let allEntries = [...fieldMap.values()];
	const totalKeys = allEntries.length;
	if (totalKeys > ctx.maxKeys) {
		allEntries.sort((a, b) => b.count - a.count);
	}
	const limited = allEntries.slice(0, ctx.maxKeys);
	const omittedKeys = Math.max(0, totalKeys - limited.length);

	const fields = [];
	for (const entry of limited) {
		const childPath = fieldPath ? `${fieldPath}.${entry.name}` : entry.name;
		const jsonString = finalizeJsonStringInfo(entry.jsonStringAcc);
		if (jsonString) {
			ctx.unwrapCandidates.add(childPath);
		}

		const fieldNode = {
			name: entry.name,
			types: [...entry.types],
			present: entry.count,
			sampled: objects.length,
			...(jsonString ? { jsonString } : {}),
		};

		if (entry.nestedObjects.length > 0) {
			if (depth + 1 >= ctx.maxDepth) {
				fieldNode.child = {
					kind: "object",
					keyCount: collectDistinctKeyCount(entry.nestedObjects),
					foldedDepth: true,
					fields: [],
					omittedKeys: 0,
				};
			} else {
				fieldNode.child = buildMergedObjectSchema(
					entry.nestedObjects,
					depth + 1,
					childPath,
					ctx,
				);
			}
		} else if (entry.nestedArrays.length > 0) {
			const flattened = [];
			let minLen = Number.POSITIVE_INFINITY;
			let maxLen = 0;
			for (const arr of entry.nestedArrays) {
				minLen = Math.min(minLen, arr.length);
				maxLen = Math.max(maxLen, arr.length);
				for (const item of arr) {
					if (flattened.length < MAX_ARRAY_SAMPLE) {
						flattened.push(item);
					}
				}
			}
			const arrSchema = buildArraySchema(flattened, depth + 1, childPath, ctx, {
				isNestedSummary: true,
				minLen,
				maxLen,
			});
			fieldNode.child = arrSchema;
		}

		fields.push(fieldNode);
	}

	return {
		kind: "object",
		keyCount: totalKeys,
		foldedDepth: false,
		fields,
		omittedKeys,
	};
}

function collectDistinctKeyCount(objects) {
	const keys = new Set();
	for (const obj of objects) {
		for (const k of Object.keys(obj)) {
			keys.add(k);
		}
	}
	return keys.size;
}

function buildArraySchema(arr, depth, fieldPath, ctx, meta = {}) {
	const sample = arr.slice(0, MAX_ARRAY_SAMPLE);
	const typeCounts = {};
	const objectItems = [];
	for (const item of sample) {
		const k = valueKind(item);
		typeCounts[k] = (typeCounts[k] ?? 0) + 1;
		if (k === "object") {
			objectItems.push(item);
		}
	}

	const node = {
		kind: "array",
		length: arr.length,
		sampled: sample.length,
		elementTypes: typeCounts,
		...(meta.isNestedSummary
			? { minLength: meta.minLen, maxLength: meta.maxLen, isNestedSummary: true }
			: {}),
	};

	if (objectItems.length > 0) {
		if (depth >= ctx.maxDepth) {
			node.foldedDepth = true;
			node.itemKeyCount = collectDistinctKeyCount(objectItems);
		} else {
			const elemPath = fieldPath ? `${fieldPath}[]` : "";
			node.itemSchema = buildMergedObjectSchema(objectItems, depth, elemPath, ctx);
		}
	}

	return node;
}

function clipSampleValue(val, depth = 0) {
	if (val === null || typeof val === "number" || typeof val === "boolean") {
		return val;
	}
	if (typeof val === "string") {
		return truncateChars(val, MAX_SAMPLE_VALUE_CHARS);
	}
	if (Array.isArray(val)) {
		if (depth >= MAX_SAMPLE_DEPTH) {
			return `[... ${val.length} items]`;
		}
		const out = val.slice(0, MAX_SAMPLE_ARRAY_ITEMS).map((item) => clipSampleValue(item, depth + 1));
		if (val.length > MAX_SAMPLE_ARRAY_ITEMS) {
			out.push(`... (+${val.length - MAX_SAMPLE_ARRAY_ITEMS} more)`);
		}
		return out;
	}
	if (typeof val === "object") {
		const entries = Object.entries(val);
		if (depth >= MAX_SAMPLE_DEPTH) {
			return `{... ${entries.length} keys}`;
		}
		const out = {};
		const shown = entries.slice(0, MAX_SAMPLE_OBJECT_KEYS);
		for (const [k, v] of shown) {
			setOwnProp(out, k, clipSampleValue(v, depth + 1));
		}
		if (entries.length > MAX_SAMPLE_OBJECT_KEYS) {
			out["..."] = `+${entries.length - MAX_SAMPLE_OBJECT_KEYS} more keys`;
		}
		return out;
	}
	return String(val);
}

function buildSamples(data) {
	if (Array.isArray(data)) {
		return data.slice(0, MAX_SAMPLE_ITEMS).map((item, idx) => ({
			index: idx,
			value: clipSampleValue(item, 0),
		}));
	}
	if (data !== null && typeof data === "object") {
		return [{ index: null, value: clipSampleValue(data, 0) }];
	}
	return [];
}

function formatTypeCounts(elementTypes) {
	return Object.entries(elementTypes)
		.map(([k, v]) => `${k}=${v}`)
		.join(", ");
}

function formatArrayHeader(arrNode, labelOverride) {
	const base = labelOverride
		? `${labelOverride}[${arrNode.length}]`
		: arrNode.isNestedSummary
			? arrNode.minLength === arrNode.maxLength
				? `array[${arrNode.minLength}]`
				: `array[${arrNode.minLength}..${arrNode.maxLength}]`
			: `array[${arrNode.length}]`;
	const typesStr = formatTypeCounts(arrNode.elementTypes);
	if (arrNode.isNestedSummary) {
		return typesStr ? `${base} (${typesStr})` : base;
	}
	if (arrNode.length === 0) {
		return `${base} (empty)`;
	}
	const sampleNote = arrNode.length > arrNode.sampled ? `sampled ${arrNode.sampled}; ` : "";
	return `${base} (${sampleNote}types: ${typesStr})`;
}

function formatFieldTypeSummary(field) {
	const parts = field.types.map((t) => {
		if (t === "json-string") {
			return formatJsonStringDescriptor(field.jsonString);
		}
		if (t === "object" && field.child?.kind === "object") {
			return field.child.foldedDepth
				? `object (${field.child.keyCount} keys, max depth ${DEFAULT_MAX_DEPTH})`
				: `object (${field.child.keyCount} keys)`;
		}
		if (t === "array" && field.child?.kind === "array") {
			return formatArrayHeader(field.child);
		}
		return t;
	});
	return parts.join("|");
}

function renderSchemaLines(node, indent, lines) {
	if (!node) return;
	if (node.kind === "object") {
		if (node.foldedDepth) {
			lines.push(`${indent}... (folded object, ${node.keyCount} keys)`);
			return;
		}
		for (const field of node.fields) {
			const typeStr = formatFieldTypeSummary(field);
			const coverage =
				field.present !== undefined ? ` (${field.present}/${field.sampled})` : "";
			lines.push(`${indent}- ${field.name}: ${typeStr}${coverage}`);
			if (field.child) {
				if (field.child.kind === "object" && !field.child.foldedDepth && field.child.fields.length > 0) {
					renderSchemaLines(field.child, `${indent}  `, lines);
				} else if (field.child.kind === "array") {
					if (field.child.foldedDepth) {
						lines.push(
							`${indent}  ... (folded array items, ${field.child.itemKeyCount} keys)`,
						);
					} else if (field.child.itemSchema && field.child.itemSchema.fields.length > 0) {
						renderSchemaLines(field.child.itemSchema, `${indent}  `, lines);
					}
				}
			}
		}
		if (node.omittedKeys > 0) {
			lines.push(`${indent}... (+${node.omittedKeys} more keys)`);
		}
		return;
	}

	if (node.kind === "array") {
		if (node.foldedDepth) {
			lines.push(`${indent}... (folded array items, ${node.itemKeyCount} keys)`);
			return;
		}
		if (node.itemSchema) {
			renderSchemaLines(node.itemSchema, indent, lines);
		}
	}
}

function pickWrapperMeta(normalized) {
	if (!normalized.strippedWrapper) {
		return {};
	}
	return {
		strippedWrapper: true,
		...(normalized.wrapperMeta ? { wrapperMeta: normalized.wrapperMeta } : {}),
	};
}

function formatWrapperLine(model) {
	if (!model.strippedWrapper) {
		return null;
	}
	const exitSuffix =
		model.wrapperMeta?.exitCode !== undefined
			? ` (exit_code=${model.wrapperMeta.exitCode})`
			: "";
	return `wrapper: stripped Antigravity command output header${exitSuffix}`;
}

function buildStructuredModel(normalized, { maxDepth = DEFAULT_MAX_DEPTH, maxKeys = DEFAULT_MAX_KEYS } = {}) {
	const ctx = {
		maxDepth,
		maxKeys,
		unwrapCandidates: new Set(),
	};

	const data = normalized.data;
	const kind = valueKind(data);
	let root;
	let schema = null;

	if (kind === "array") {
		const arrSchema = buildArraySchema(data, 0, "", ctx);
		root = {
			kind: normalized.format === "jsonl" ? "jsonl" : "array",
			length: data.length,
			sampled: arrSchema.sampled,
			elementTypes: arrSchema.elementTypes,
		};
		schema = arrSchema;
	} else if (kind === "object") {
		const objSchema = buildObjectSchema(data, 0, "", ctx);
		root = {
			kind: "object",
			keyCount: Object.keys(data).length,
		};
		schema = objSchema;
	} else {
		root = {
			kind,
			preview:
				typeof data === "string"
					? truncateChars(data, MAX_SAMPLE_VALUE_CHARS)
					: data,
		};
	}

	return {
		format: normalized.format,
		source: normalized.source,
		bytes: normalized.bodyBytes,
		...pickWrapperMeta(normalized),
		...(normalized.topLevelJsonString ? { topLevelJsonString: true } : {}),
		root,
		schema,
		unwrapCandidates: [...ctx.unwrapCandidates],
		samples: buildSamples(data),
	};
}

function renderStructuredText(model, maxBytes) {
	const formatLabel = model.topLevelJsonString
		? `${model.format} (unwrapped top-level json-string)`
		: model.format;
	const headerLines = [
		`format: ${formatLabel}`,
		`source: ${model.source}`,
		`bytes: ${model.bytes}`,
	];
	const wrapperLine = formatWrapperLine(model);
	if (wrapperLine) {
		headerLines.push(wrapperLine);
	}

	if (model.root.kind === "jsonl" || model.root.kind === "array") {
		const label = model.root.kind === "jsonl" ? "jsonl" : "array";
		headerLines.push(`root: ${formatArrayHeader(model.schema, label)}`);
	} else if (model.root.kind === "object") {
		headerLines.push(`root: object (${model.root.keyCount} keys)`);
	} else {
		const preview =
			model.root.preview !== undefined ? ` (${JSON.stringify(model.root.preview)})` : "";
		headerLines.push(`root: ${model.root.kind}${preview}`);
	}

	if (model.unwrapCandidates.length > 0) {
		headerLines.push(
			`unwrap_candidates: ${model.unwrapCandidates.join(", ")} (use \`dataq query --unwrap <field>\`)`,
		);
	}

	const schemaLines = [];
	if (model.schema) {
		const temp = [];
		renderSchemaLines(model.schema, "  ", temp);
		if (temp.length > 0) {
			schemaLines.push("schema:", ...temp);
		}
	}

	const sampleLines = [];
	if (model.samples.length > 0) {
		sampleLines.push("samples:");
		for (const sample of model.samples) {
			const prefix = sample.index !== null ? `  [${sample.index}] ` : "  ";
			sampleLines.push(`${prefix}${JSON.stringify(sample.value)}`);
		}
	}

	const fullText = `${[...headerLines, ...schemaLines, ...sampleLines].join("\n")}\n`;
	if (utf8ByteLength(fullText) <= maxBytes) {
		return fullText;
	}

	const notice = `... (truncated to ${maxBytes} bytes; use --max-bytes to increase or \`dataq query --path\` to narrow)\n`;

	// Try dropping samples first while preserving full schema.
	if (sampleLines.length > 0) {
		const withoutSamples = `${[...headerLines, ...schemaLines].join("\n")}\n${notice}`;
		if (utf8ByteLength(withoutSamples) <= maxBytes) {
			// See if first sample alone fits before dropping all samples.
			if (model.samples.length > 1) {
				const oneSample = [
					"samples:",
					`  [${model.samples[0].index}] ${JSON.stringify(model.samples[0].value)}`,
				];
				const withOne = `${[...headerLines, ...schemaLines, ...oneSample].join("\n")}\n${notice}`;
				if (utf8ByteLength(withOne) <= maxBytes) {
					return withOne;
				}
			}
			return withoutSamples;
		}
	}

	const bodyText = `${[...headerLines, ...schemaLines].join("\n")}\n`;
	return clipLinesToBytes(bodyText, maxBytes, notice).text;
}

function renderStructuredJson(normalized, maxBytes) {
	const fullModel = buildStructuredModel(normalized);
	const fullJson = `${JSON.stringify(fullModel)}\n`;
	if (utf8ByteLength(fullJson) <= maxBytes) {
		return fullJson;
	}

	// Progressively reduce detail while keeping output valid JSON within maxBytes.
	const attempts = [
		{ maxDepth: DEFAULT_MAX_DEPTH, maxKeys: DEFAULT_MAX_KEYS, includeSamples: false },
		{ maxDepth: 2, maxKeys: 20, includeSamples: false },
		{ maxDepth: 2, maxKeys: 10, includeSamples: false },
		{ maxDepth: 1, maxKeys: 5, includeSamples: false },
		{ maxDepth: 1, maxKeys: 2, includeSamples: false },
	];

	for (const attempt of attempts) {
		const reduced = buildStructuredModel(normalized, {
			maxDepth: attempt.maxDepth,
			maxKeys: attempt.maxKeys,
		});
		if (!attempt.includeSamples) {
			delete reduced.samples;
		}
		reduced.truncated = true;
		reduced.maxBytes = maxBytes;
		const json = `${JSON.stringify(reduced)}\n`;
		if (utf8ByteLength(json) <= maxBytes) {
			return json;
		}
	}

	const minimal = {
		format: fullModel.format,
		bytes: fullModel.bytes,
		root: fullModel.root,
		unwrapCandidates: fullModel.unwrapCandidates.slice(0, 5),
		truncated: true,
		maxBytes,
	};
	const minimalJson = `${JSON.stringify(minimal)}\n`;
	if (utf8ByteLength(minimalJson) <= maxBytes) {
		return minimalJson;
	}

	const tiny = `${JSON.stringify({ format: fullModel.format, truncated: true })}\n`;
	if (utf8ByteLength(tiny) <= maxBytes) {
		return tiny;
	}
	return clipUtf8Bytes(`${JSON.stringify({ truncated: true })}\n`, maxBytes);
}

function estimateConsistentColumns(counts) {
	if (counts.length === 0) return null;
	const freq = new Map();
	let bestCol = counts[0];
	let bestFreq = 0;
	for (const c of counts) {
		const next = (freq.get(c) ?? 0) + 1;
		freq.set(c, next);
		if (next > bestFreq) {
			bestFreq = next;
			bestCol = c;
		}
	}
	return bestFreq / counts.length >= 0.6 ? bestCol : null;
}

function analyzeTextPatterns(lines) {
	const nonEmpty = [];
	for (const line of lines) {
		if (line.trim().length > 0) {
			nonEmpty.push(line);
			if (nonEmpty.length >= TEXT_PATTERN_SAMPLE_LINES) {
				break;
			}
		}
	}

	const total = nonEmpty.length;
	const tabCols = [];
	const commaCols = [];
	const pipeCols = [];
	let colonLines = 0;
	let kvLines = 0;
	let multiSpaceLines = 0;

	for (const line of nonEmpty) {
		if (line.includes("\t")) {
			tabCols.push(line.split("\t").length);
		}
		if (line.includes(",")) {
			commaCols.push(line.split(",").length);
		}
		if (line.includes("|")) {
			pipeCols.push(line.split("|").length);
		}
		if (line.includes(":")) {
			colonLines += 1;
		}
		if (/(?:^|\s)[A-Za-z0-9_.-]+=\S+/.test(line)) {
			kvLines += 1;
		}
		if (/\S+ {2,}\S+/.test(line)) {
			multiSpaceLines += 1;
		}
	}

	const counts = {
		tab: tabCols.length,
		comma: commaCols.length,
		pipe: pipeCols.length,
		colon: colonLines,
		keyValue: kvLines,
		multiSpace: multiSpaceLines,
	};

	const likely = [];
	if (total > 0) {
		if (tabCols.length / total >= 0.5) {
			const cols = estimateConsistentColumns(tabCols);
			likely.push(cols ? `tab-delimited (~${cols} cols)` : "tab-delimited");
		}
		if (commaCols.length / total >= 0.5) {
			const cols = estimateConsistentColumns(commaCols);
			likely.push(cols ? `comma-delimited (~${cols} cols)` : "comma-delimited");
		}
		if (pipeCols.length / total >= 0.5) {
			const cols = estimateConsistentColumns(pipeCols);
			likely.push(cols ? `pipe-delimited (~${cols} cols)` : "pipe-delimited");
		}
		if (kvLines / total >= 0.5) {
			likely.push("key=value");
		}
		if (colonLines / total >= 0.5) {
			likely.push("colon-delimited");
		}
		if (multiSpaceLines / total >= 0.5 && likely.length === 0) {
			likely.push("whitespace-columns");
		}
	}
	if (likely.length === 0) {
		likely.push("unstructured");
	}

	return { sampledNonEmpty: total, counts, likely };
}

function buildTextModel(normalized) {
	const lines = normalized.lines ?? [];
	const totalLines = lines.length;
	const patterns = analyzeTextPatterns(lines);

	let head;
	let tail;
	if (totalLines <= TEXT_PREVIEW_EDGE_LINES * 2) {
		head = lines.map((line, i) => ({
			line: i + 1,
			text: truncateChars(line, MAX_SAMPLE_VALUE_CHARS),
		}));
		tail = [];
	} else {
		head = lines.slice(0, TEXT_PREVIEW_EDGE_LINES).map((line, i) => ({
			line: i + 1,
			text: truncateChars(line, MAX_SAMPLE_VALUE_CHARS),
		}));
		const tailStart = totalLines - TEXT_PREVIEW_EDGE_LINES;
		tail = lines.slice(tailStart).map((line, i) => ({
			line: tailStart + i + 1,
			text: truncateChars(line, MAX_SAMPLE_VALUE_CHARS),
		}));
	}

	return {
		format: "text",
		source: normalized.source,
		bytes: normalized.bodyBytes,
		lines: totalLines,
		...pickWrapperMeta(normalized),
		patterns,
		head,
		tail,
	};
}

function renderPlainTextOutline(normalized, maxBytes, outputFormat) {
	const model = buildTextModel(normalized);

	if (outputFormat === "json") {
		const fullJson = `${JSON.stringify(model)}\n`;
		if (utf8ByteLength(fullJson) <= maxBytes) {
			return fullJson;
		}
		const compact = {
			format: model.format,
			source: model.source,
			bytes: model.bytes,
			lines: model.lines,
			patterns: model.patterns,
			truncated: true,
			maxBytes,
		};
		const compactJson = `${JSON.stringify(compact)}\n`;
		if (utf8ByteLength(compactJson) <= maxBytes) {
			return compactJson;
		}
		return clipUtf8Bytes(`${JSON.stringify({ format: "text", lines: model.lines, truncated: true })}\n`, maxBytes);
	}

	const out = [
		`format: text`,
		`source: ${model.source}`,
		`bytes: ${model.bytes}`,
		`lines: ${model.lines}`,
	];
	const wrapperLine = formatWrapperLine(model);
	if (wrapperLine) {
		out.push(wrapperLine);
	}

	const c = model.patterns.counts;
	out.push(
		`patterns: ${model.patterns.likely.join(", ")} (sampled=${model.patterns.sampledNonEmpty}: tab=${c.tab}, comma=${c.comma}, pipe=${c.pipe}, colon=${c.colon}, key=value=${c.keyValue})`,
	);

	if (model.tail.length === 0) {
		out.push(`preview (1..${model.head.length}):`);
		for (const item of model.head) {
			out.push(`  ${item.line}: ${item.text}`);
		}
	} else {
		out.push(`head (1..${model.head.length}):`);
		for (const item of model.head) {
			out.push(`  ${item.line}: ${item.text}`);
		}
		out.push(`tail (${model.tail[0].line}..${model.tail[model.tail.length - 1].line}):`);
		for (const item of model.tail) {
			out.push(`  ${item.line}: ${item.text}`);
		}
	}

	const fullText = `${out.join("\n")}\n`;
	if (utf8ByteLength(fullText) <= maxBytes) {
		return fullText;
	}
	const notice = `... (truncated to ${maxBytes} bytes; use --max-bytes to increase or \`dataq query --regex\` to filter)\n`;
	return clipLinesToBytes(fullText, maxBytes, notice).text;
}

export function renderOutline(normalized, options = {}) {
	const maxBytes = options.maxBytes ?? DEFAULT_OUTLINE_MAX_BYTES;
	const outputFormat = options.format ?? "text";

	if (normalized.format === "sqlite") {
		const payload = {
			format: "sqlite",
			source: normalized.source,
			bytes: normalized.bodyBytes,
			hint: `SQLite database detected. Run \`dataq sqlite ${normalized.source}\` to list tables and schemas, or \`dataq sqlite ${normalized.source} --sql "SELECT ..."\` for read-only queries.`,
		};
		if (outputFormat === "json") {
			const json = `${JSON.stringify(payload)}\n`;
			return utf8ByteLength(json) <= maxBytes ? json : clipUtf8Bytes(json, maxBytes);
		}
		const text =
			`format: sqlite\n` +
			`source: ${payload.source}\n` +
			`bytes: ${payload.bytes}\n` +
			`hint: ${payload.hint}\n`;
		return clipLinesToBytes(text, maxBytes).text;
	}

	if (
		normalized.format === "json" ||
		normalized.format === "jsonl" ||
		normalized.format === "yaml"
	) {
		if (outputFormat === "json") {
			return renderStructuredJson(normalized, maxBytes);
		}
		const model = buildStructuredModel(normalized);
		return renderStructuredText(model, maxBytes);
	}

	return renderPlainTextOutline(normalized, maxBytes, outputFormat);
}
