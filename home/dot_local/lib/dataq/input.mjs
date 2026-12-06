import { spawnSync } from "node:child_process";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { DataqError, DEFAULT_MAX_INPUT_BYTES, utf8ByteLength } from "./budget.mjs";

export const INPUT_FORMATS = new Set(["auto", "json", "jsonl", "yaml", "text", "sqlite"]);

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const WRAPPER_HEADER_SCAN_LIMIT = 64 * 1024;
const WRAPPER_MAX_HEADER_LINES = 200;
const JSONL_PROBE_LINES = 5;

export function isSqliteBuffer(buf) {
	return buf.length >= SQLITE_MAGIC.length && buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
}

function stripAntigravityWrapper(text) {
	const startsWithCreatedAt = /^Created At:[ \t]*/.test(text);
	const startsWithExitCode =
		/^(?:Duration:[ \t]*.*\r?\n)?Command exited with code -?\d+\.[ \t]*\r?\n/.test(text);
	if (!startsWithCreatedAt && !startsWithExitCode) {
		return { strippedWrapper: false, body: text, wrapperMeta: null };
	}

	const scanWindow = text.slice(0, WRAPPER_HEADER_SCAN_LIMIT);
	const regex = /^Command output:[ \t]*\r?(?:\n|$)/gm;
	let match;
	while ((match = regex.exec(scanWindow)) !== null) {
		const prefix = scanWindow.slice(0, match.index);
		const headerLines = prefix.split(/\r?\n/);
		if (headerLines.length > WRAPPER_MAX_HEADER_LINES) {
			break;
		}
		const body = text.slice(match.index + match[0].length);
		const wrapperMeta = {};
		for (const line of headerLines) {
			const clean = line.replace(/\r$/, "");
			const createdMatch = /^Created At:\s*(.+)$/.exec(clean);
			if (createdMatch) {
				wrapperMeta.createdAt = createdMatch[1].trim();
			}
			const exitMatch = /^(?:Exit Code:\s*(-?\d+)|Command exited with code (-?\d+)\.)$/.exec(
				clean.trim(),
			);
			if (exitMatch) {
				wrapperMeta.exitCode = Number.parseInt(exitMatch[1] ?? exitMatch[2], 10);
			}
		}
		return {
			strippedWrapper: true,
			body,
			wrapperMeta: Object.keys(wrapperMeta).length > 0 ? wrapperMeta : null,
		};
	}

	return { strippedWrapper: false, body: text, wrapperMeta: null };
}

export function tryParseJsonContainerString(value) {
	if (typeof value !== "string") {
		return { ok: false, value: null };
	}
	const trimmed = value.trim();
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]"))
	) {
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed !== null && typeof parsed === "object") {
				return { ok: true, value: parsed };
			}
		} catch {
			return { ok: false, value: null };
		}
	}
	return { ok: false, value: null };
}

export async function readStreamWithLimit(
	stream,
	maxInputBytes,
	sourceLabel,
	{ hint = "Use streaming filters (rg/head/tail) or a dedicated tool for inputs larger than 32 MB." } = {},
) {
	const chunks = [];
	let totalBytes = 0;
	for await (const chunk of stream) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buf.length;
		if (totalBytes > maxInputBytes) {
			throw new DataqError(
				"INPUT_TOO_LARGE",
				`Input exceeds ${maxInputBytes} byte limit (>${maxInputBytes} bytes from ${sourceLabel})`,
				{
					source: sourceLabel,
					maxBytes: maxInputBytes,
					...(hint ? { hint } : {}),
				},
			);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks, totalBytes);
}

export async function readBoundedFile(
	source,
	maxInputBytes,
	{
		label = "Input file",
		hint = "Use streaming filters (rg/head/tail) or a dedicated tool for files larger than 32 MB.",
	} = {},
) {
	let stats;
	try {
		stats = statSync(source);
	} catch (err) {
		if (err && err.code === "ENOENT") {
			throw new DataqError("FILE_NOT_FOUND", `${label} not found: ${source}`, {
				path: source,
			});
		}
		throw new DataqError("IO_ERROR", `Unable to access ${label.toLowerCase()}: ${err.message}`, {
			path: source,
		});
	}

	if (stats.isDirectory()) {
		throw new DataqError("INVALID_INPUT", `${label} path is a directory: ${source}`, {
			path: source,
		});
	}

	let buf;
	if (stats.isFile()) {
		if (stats.size > maxInputBytes) {
			throw new DataqError(
				"INPUT_TOO_LARGE",
				`${label} exceeds ${maxInputBytes} byte limit (${stats.size} bytes)`,
				{
					path: source,
					bytes: stats.size,
					maxBytes: maxInputBytes,
					...(hint ? { hint } : {}),
				},
			);
		}
		buf = readFileSync(source);
	} else {
		buf = await readStreamWithLimit(createReadStream(source), maxInputBytes, source, { hint });
	}

	return {
		buf,
		sourceLabel: source,
		ext: extname(source).toLowerCase(),
	};
}

async function readRawInput(source, maxInputBytes, stdinStream) {
	if (source === "-") {
		const buf = await readStreamWithLimit(stdinStream ?? process.stdin, maxInputBytes, "stdin");
		return { buf, sourceLabel: "stdin", ext: "" };
	}

	return readBoundedFile(source, maxInputBytes);
}

function parseStrictJson(text, sourceLabel) {
	try {
		return JSON.parse(text);
	} catch (err) {
		throw new DataqError("INVALID_JSON", `Invalid JSON: ${err.message}`, {
			source: sourceLabel,
			hint: "Use --input-format text to inspect raw content, or --input-format jsonl for line-delimited JSON.",
		});
	}
}

function unwrapTopLevelJsonValue(parsed) {
	const nested = tryParseJsonContainerString(parsed);
	if (nested.ok) {
		return { data: nested.value, topLevelJsonString: true };
	}
	return { data: parsed, topLevelJsonString: false };
}

function splitLinesPreservingCount(text) {
	if (text.length === 0) {
		return [];
	}
	const normalized = text.endsWith("\r\n")
		? text.slice(0, -2)
		: text.endsWith("\n")
			? text.slice(0, -1)
			: text;
	return normalized.split(/\r?\n/);
}

function parseStrictJsonl(text, sourceLabel) {
	const rawLines = splitLinesPreservingCount(text);
	const records = [];
	for (let i = 0; i < rawLines.length; i += 1) {
		const trimmed = rawLines[i].trim();
		if (trimmed.length === 0) {
			continue;
		}
		try {
			records.push(JSON.parse(trimmed));
		} catch (err) {
			throw new DataqError(
				"INVALID_JSONL",
				`Invalid JSONL at line ${i + 1}: ${err.message}`,
				{
					source: sourceLabel,
					line: i + 1,
					hint: "Use --input-format text to inspect raw lines.",
				},
			);
		}
	}
	return records;
}

function tryAutoDetectJsonl(text) {
	const rawLines = splitLinesPreservingCount(text);
	const nonEmpty = [];
	for (const line of rawLines) {
		const trimmed = line.trim();
		if (trimmed.length > 0) {
			nonEmpty.push(trimmed);
		}
	}
	if (nonEmpty.length < 2) {
		return null;
	}

	const probeCount = Math.min(JSONL_PROBE_LINES, nonEmpty.length);
	const records = [];
	for (let i = 0; i < probeCount; i += 1) {
		try {
			const parsed = JSON.parse(nonEmpty[i]);
			if (parsed === null || typeof parsed !== "object") {
				return null;
			}
			records.push(parsed);
		} catch {
			return null;
		}
	}

	for (let i = probeCount; i < nonEmpty.length; i += 1) {
		try {
			const parsed = JSON.parse(nonEmpty[i]);
			if (parsed === null || typeof parsed !== "object") {
				return null;
			}
			records.push(parsed);
		} catch {
			return null;
		}
	}
	return records;
}

function countTrailingEmptyYamlSeparators(yamlText) {
	const lines = yamlText.split(/\r?\n/);
	let count = 0;
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const trimmed = lines[i].trim();
		if (trimmed === "" || trimmed === "..." || trimmed.startsWith("#")) {
			continue;
		}
		if (trimmed === "---") {
			count += 1;
			continue;
		}
		break;
	}
	return count;
}

function convertYamlWithYq(yamlText, sourceLabel, maxInputBytes) {
	const result = spawnSync("yq", ["eval-all", "[.]", "-o=json", "-I=0", "-"], {
		input: yamlText,
		encoding: "utf8",
		maxBuffer: maxInputBytes * 2,
	});

	if (result.error) {
		if (result.error.code === "ENOENT") {
			throw new DataqError(
				"YQ_NOT_FOUND",
				"yq is required to parse YAML input, but was not found in PATH",
				{
					source: sourceLabel,
					hint: "Install yq (e.g. `brew install yq`) or convert the file to JSON first.",
				},
			);
		}
		throw new DataqError("YAML_PARSE_ERROR", `Failed to execute yq: ${result.error.message}`, {
			source: sourceLabel,
		});
	}

	if (result.status !== 0) {
		const detail = (result.stderr || "").trim() || `exit code ${result.status}`;
		throw new DataqError("YAML_PARSE_ERROR", `Failed to parse YAML via yq: ${detail}`, {
			source: sourceLabel,
		});
	}

	let docs;
	try {
		docs = JSON.parse(result.stdout);
	} catch (err) {
		throw new DataqError(
			"YAML_PARSE_ERROR",
			`yq produced invalid JSON output: ${err.message}`,
			{ source: sourceLabel },
		);
	}

	if (Array.isArray(docs)) {
		let trailingEmpty = countTrailingEmptyYamlSeparators(yamlText);
		while (trailingEmpty > 0 && docs.length > 1 && docs[docs.length - 1] === null) {
			docs.pop();
			trailingEmpty -= 1;
		}
		if (docs.length === 0) {
			return null;
		}
		return docs.length === 1 ? docs[0] : docs;
	}
	return docs;
}

export async function loadInput(source, options = {}) {
	const inputFormat = options.inputFormat ?? "auto";
	const maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
	if (!INPUT_FORMATS.has(inputFormat)) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			`Unsupported --input-format: ${inputFormat}`,
			{ flag: "--input-format", allowed: [...INPUT_FORMATS] },
			2,
		);
	}

	const { buf, sourceLabel, ext } = await readRawInput(source, maxInputBytes, options.stdin);

	if (buf.length === 0) {
		throw new DataqError("EMPTY_INPUT", "Input is empty", {
			source: sourceLabel,
			strippedWrapper: false,
		});
	}

	if (inputFormat === "sqlite" || (inputFormat === "auto" && isSqliteBuffer(buf))) {
		return {
			source: sourceLabel,
			format: "sqlite",
			rawBytes: buf.length,
			bodyBytes: buf.length,
			strippedWrapper: false,
			wrapperMeta: null,
			topLevelJsonString: false,
			data: null,
			lines: null,
			text: null,
		};
	}

	let rawText = buf.toString("utf8");
	if (rawText.startsWith("\uFEFF")) {
		rawText = rawText.slice(1);
	}

	const isYaml =
		inputFormat === "yaml" ||
		(inputFormat === "auto" && (ext === ".yaml" || ext === ".yml"));

	const { strippedWrapper, body: bodyText, wrapperMeta } = isYaml
		? { strippedWrapper: false, body: rawText, wrapperMeta: null }
		: stripAntigravityWrapper(rawText);
	const trimmed = bodyText.trim();
	if (trimmed.length === 0) {
		throw new DataqError(
			"EMPTY_INPUT",
			strippedWrapper
				? "Input body is empty after stripping Antigravity command output wrapper"
				: "Input is empty",
			{
				source: sourceLabel,
				strippedWrapper,
				...(wrapperMeta ? { wrapperMeta } : {}),
			},
		);
	}

	const bodyBytes = utf8ByteLength(bodyText);
	const baseMeta = {
		source: sourceLabel,
		rawBytes: buf.length,
		bodyBytes,
		strippedWrapper,
		wrapperMeta,
		topLevelJsonString: false,
	};

	if (inputFormat === "text") {
		return {
			...baseMeta,
			format: "text",
			data: null,
			lines: splitLinesPreservingCount(bodyText),
			text: bodyText,
		};
	}

	if (isYaml) {
		const data = convertYamlWithYq(bodyText, sourceLabel, maxInputBytes);
		return {
			...baseMeta,
			format: "yaml",
			data,
			lines: null,
			text: bodyText,
		};
	}

	if (
		inputFormat === "jsonl" ||
		(inputFormat === "auto" && (ext === ".jsonl" || ext === ".ndjson"))
	) {
		const records = parseStrictJsonl(bodyText, sourceLabel);
		return {
			...baseMeta,
			format: "jsonl",
			data: records,
			lines: null,
			text: bodyText,
		};
	}

	if (inputFormat === "json" || (inputFormat === "auto" && ext === ".json")) {
		const rawParsed = parseStrictJson(trimmed, sourceLabel);
		const { data, topLevelJsonString } = unwrapTopLevelJsonValue(rawParsed);
		return {
			...baseMeta,
			topLevelJsonString,
			format: "json",
			data,
			lines: null,
			text: bodyText,
		};
	}

	if (inputFormat === "auto") {
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed !== null && typeof parsed === "object") {
				return {
					...baseMeta,
					format: "json",
					data: parsed,
					lines: null,
					text: bodyText,
				};
			}
			const nested = tryParseJsonContainerString(parsed);
			if (nested.ok) {
				return {
					...baseMeta,
					topLevelJsonString: true,
					format: "json",
					data: nested.value,
					lines: null,
					text: bodyText,
				};
			}
		} catch {
			// Not a single JSON document; try JSONL next.
		}

		const jsonlRecords = tryAutoDetectJsonl(bodyText);
		if (jsonlRecords !== null) {
			return {
				...baseMeta,
				format: "jsonl",
				data: jsonlRecords,
				lines: null,
				text: bodyText,
			};
		}
	}

	return {
		...baseMeta,
		format: "text",
		data: null,
		lines: splitLinesPreservingCount(bodyText),
		text: bodyText,
	};
}
