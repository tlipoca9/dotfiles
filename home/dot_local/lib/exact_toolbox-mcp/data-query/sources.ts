import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { glob, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SourceFormat =
	| "sqlite"
	| "duckdb"
	| "parquet"
	| "csv"
	| "tsv"
	| "jsonl"
	| "json"
	| "yaml"
	| "text";

export interface PreparedSource {
	alias: string;
	originalSpec: string;
	format: SourceFormat;
	duckdbPaths: string[];
	sourceFiles: string[];
	isDatabase: boolean;
	maxFileBytes?: number;
	notes: string[];
}

export interface PreparedSources {
	sources: PreparedSource[];
	allowedPaths: string[];
	needsSqliteExtension: boolean;
	cleanup: () => Promise<void>;
}

export interface BuildSourceBindingOptions {
	rawJsonFallback?: boolean;
}

interface YamlConverter {
	kind: "yq" | "python3" | "ruby" | "none";
	bin: string;
}

const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ALIASES = new Set(["memory", "system", "temp", "main"]);
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const DUCKDB_MAGIC = Buffer.from("DUCK", "ascii");
const MAX_GLOB_FILES = 2000;
const MAX_YAML_BYTES = 32 * 1024 * 1024;
const WRAPPER_SCAN_BYTES = 64 * 1024;
const DUCKDB_DEFAULT_JSON_MAX_OBJ = 16 * 1024 * 1024;
const DUCKDB_UPPER_JSON_MAX_OBJ = 64 * 1024 * 1024;

export function quoteSqlString(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

export function quoteSqlIdent(ident: string): string {
	return `"${ident.replace(/"/g, '""')}"`;
}

export function validateAlias(alias: string): void {
	if (!ALIAS_PATTERN.test(alias)) {
		throw new Error(
			`Invalid source alias "${alias}". Use ASCII letters, digits, and underscores starting with a letter or underscore.`,
		);
	}
	if (RESERVED_ALIASES.has(alias.toLowerCase())) {
		throw new Error(`Source alias "${alias}" is reserved by DuckDB. Choose a different alias.`);
	}
}

function expandHome(inputPath: string): string {
	if (inputPath === "~") return os.homedir();
	if (inputPath.startsWith("~/")) {
		return path.join(os.homedir(), inputPath.slice(2));
	}
	return inputPath;
}

function hasGlobMeta(spec: string): boolean {
	return /[*?[\]{}]/.test(spec);
}

async function resolveSpecFiles(spec: string, cwd: string): Promise<string[]> {
	const expanded = expandHome(spec.trim());
	if (!expanded) {
		throw new Error("Source path must be non-empty.");
	}

	if (!hasGlobMeta(expanded)) {
		const absPath = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
		let info;
		try {
			info = await stat(absPath);
		} catch {
			throw new Error(`Source file not found: ${absPath}`);
		}
		if (!info.isFile()) {
			throw new Error(`Source path is not a regular file: ${absPath}`);
		}
		return [absPath];
	}

	const isAbs = path.isAbsolute(expanded);
	const matched: string[] = [];
	const entries = isAbs ? glob(expanded) : glob(expanded, { cwd });

	for await (const entry of entries) {
		const absEntry = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
		const info = await stat(absEntry).catch(() => null);
		if (info?.isFile()) {
			matched.push(absEntry);
			if (matched.length > MAX_GLOB_FILES) {
				throw new Error(
					`Glob pattern "${spec}" matched more than ${MAX_GLOB_FILES} files. Narrow the pattern.`,
				);
			}
		}
	}

	if (matched.length === 0) {
		throw new Error(`Glob pattern "${spec}" matched 0 files (cwd: ${cwd}).`);
	}

	matched.sort();
	return matched;
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer {
	const fd = openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(maxBytes);
		const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
		return buf.subarray(0, bytesRead);
	} finally {
		closeSync(fd);
	}
}

function isSqliteMagic(buf: Buffer): boolean {
	return (
		buf.length >= SQLITE_MAGIC.length && buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)
	);
}

function isDuckdbMagic(buf: Buffer): boolean {
	return buf.length >= 12 && buf.subarray(8, 12).equals(DUCKDB_MAGIC);
}

function stripAntigravityWrapper(text: string): { stripped: boolean; body: string } {
	const hasHeader =
		/^Created At:[ \t]*/.test(text) ||
		/^(?:Duration:[ \t]*.*\r?\n)?Command exited with code -?\d+\.[ \t]*\r?\n/.test(text);
	if (!hasHeader) return { stripped: false, body: text };

	const scan = text.slice(0, WRAPPER_SCAN_BYTES);
	const match = /^Command output:[ \t]*\r?(?:\n|$)/m.exec(scan);
	if (!match || match.index === undefined) return { stripped: false, body: text };

	const lineCount = scan.slice(0, match.index).split(/\r?\n/).length;
	if (lineCount > 200) return { stripped: false, body: text };

	return { stripped: true, body: text.slice(match.index + match[0].length) };
}

function sniffTextAsJsonKind(sample: string): "json" | "jsonl" | null {
	const trimmed = sample.trimStart();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;

	const nonEmptyLines = trimmed
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

	if (nonEmptyLines.length >= 2) {
		let parsedLines = 0;
		for (const line of nonEmptyLines.slice(0, 5)) {
			if (!line.startsWith("{") && !line.startsWith("[")) break;
			try {
				JSON.parse(line);
				parsedLines++;
			} catch {
				break;
			}
		}
		if (parsedLines >= 2) return "jsonl";
	}

	try {
		JSON.parse(trimmed);
		return "json";
	} catch {
		if (trimmed.startsWith("[") || (trimmed.startsWith("{") && nonEmptyLines.length > 1)) {
			const firstLine = nonEmptyLines[0];
			try {
				JSON.parse(firstLine);
				return "jsonl";
			} catch {
				return "json";
			}
		}
		return null;
	}
}

function detectFormat(filePath: string): SourceFormat {
	const head = readHeadBytes(filePath, 4096);
	if (isSqliteMagic(head)) return "sqlite";
	if (isDuckdbMagic(head)) return "duckdb";

	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".parquet":
		case ".pq":
			return "parquet";
		case ".csv":
			return "csv";
		case ".tsv":
			return "tsv";
		case ".jsonl":
		case ".ndjson":
			return "jsonl";
		case ".json":
			return "json";
		case ".yaml":
		case ".yml":
			return "yaml";
		case ".sqlite":
		case ".sqlite3":
		case ".db":
			return head.length === 0 ? "sqlite" : "text";
		case ".duckdb":
		case ".ddb":
			return "duckdb";
		default: {
			const sample = head.toString("utf8");
			const maybeJson = sniffTextAsJsonKind(sample);
			return maybeJson ?? "text";
		}
	}
}

function resolveCandidate(candidates: readonly string[], fallback: string): string {
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return fallback;
}

let cachedYamlConverter: YamlConverter | null = null;

async function detectYamlConverter(): Promise<YamlConverter> {
	if (cachedYamlConverter !== null) return cachedYamlConverter;

	// 1. Prefer mikefarah yq v4 (fast Go binary, strict YAML 1.2)
	const yqBin = resolveCandidate(["/opt/homebrew/bin/yq", "/usr/local/bin/yq", "/usr/bin/yq"], "yq");
	try {
		const { stdout } = await execFileAsync(yqBin, ["--version"], { timeout: 3000 });
		if (/mikefarah/i.test(stdout)) {
			cachedYamlConverter = { kind: "yq", bin: yqBin };
			return cachedYamlConverter;
		}
	} catch {
		// Fall through
	}

	// 2. Python 3 with PyYAML (common on Linux)
	const pyBin = resolveCandidate(
		["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"],
		"python3",
	);
	try {
		await execFileAsync(pyBin, ["-c", "import yaml"], { timeout: 3000 });
		cachedYamlConverter = { kind: "python3", bin: pyBin };
		return cachedYamlConverter;
	} catch {
		// Fall through
	}

	// 3. Ruby stdlib YAML (built-in on macOS)
	const rubyBin = resolveCandidate(["/usr/bin/ruby", "/opt/homebrew/bin/ruby"], "ruby");
	try {
		await execFileAsync(rubyBin, ["-ryaml", "-rjson", "-e", "puts :ok"], { timeout: 3000 });
		cachedYamlConverter = { kind: "ruby", bin: rubyBin };
		return cachedYamlConverter;
	} catch {
		// Fall through
	}

	cachedYamlConverter = { kind: "none", bin: "" };
	return cachedYamlConverter;
}

async function parseYamlFileToDocs(filePath: string): Promise<unknown[]> {
	const converter = await detectYamlConverter();
	if (converter.kind === "none") {
		throw new Error(
			"No YAML parser available for YAML sources (tried mikefarah yq, python3 PyYAML, ruby YAML).",
		);
	}

	try {
		if (converter.kind === "yq") {
			const { stdout } = await execFileAsync(
				converter.bin,
				["eval-all", "-o=json", "[.]", filePath],
				{ maxBuffer: MAX_YAML_BYTES * 2, timeout: 15_000 },
			);
			const parsed: unknown = stdout.trim() ? JSON.parse(stdout) : [];
			return Array.isArray(parsed) ? parsed.filter((d) => d !== null && d !== undefined) : [parsed];
		}

		if (converter.kind === "python3") {
			const script = [
				"import json, sys, yaml",
				"with open(sys.argv[1], 'r', encoding='utf-8') as f:",
				"    docs = [d for d in yaml.safe_load_all(f) if d is not None]",
				"print(json.dumps(docs, default=str))",
			].join("\n");
			const { stdout } = await execFileAsync(converter.bin, ["-c", script, filePath], {
				maxBuffer: MAX_YAML_BYTES * 2,
				timeout: 15_000,
			});
			const parsed: unknown = JSON.parse(stdout);
			return Array.isArray(parsed) ? parsed : [parsed];
		}

		const rubyScript = [
			"require 'yaml'; require 'json'; require 'date'",
			"docs = []",
			"YAML.load_stream(File.read(ARGV[0])) { |d| docs << d unless d.nil? }",
			"puts JSON.generate(docs)",
		].join("; ");
		const { stdout } = await execFileAsync(converter.bin, ["-e", rubyScript, filePath], {
			maxBuffer: MAX_YAML_BYTES * 2,
			timeout: 15_000,
		});
		const parsed: unknown = JSON.parse(stdout);
		return Array.isArray(parsed) ? parsed : [parsed];
	} catch (error) {
		const stderr =
			error && typeof error === "object" && "stderr" in error
				? String((error as { stderr?: unknown }).stderr ?? "").trim()
				: "";
		const detail = stderr || (error instanceof Error ? error.message : String(error));
		throw new Error(`Failed to parse YAML in ${filePath}: ${detail}`);
	}
}

async function convertYamlFilesToJson(
	alias: string,
	files: readonly string[],
	tempDir: string,
): Promise<string> {
	const docs: unknown[] = [];

	for (const file of files) {
		const info = await stat(file);
		if (info.size > MAX_YAML_BYTES) {
			throw new Error(`YAML source "${alias}" exceeds 32 MB conversion limit: ${file}`);
		}
		const parsedDocs = await parseYamlFileToDocs(file);
		for (const doc of parsedDocs) {
			if (doc !== null && doc !== undefined) {
				docs.push(doc);
			}
		}
	}

	const payload = docs.length === 0 ? [] : docs.length === 1 ? docs[0] : docs;
	const outPath = path.join(tempDir, `${alias}.yaml.json`);
	await writeFile(outPath, JSON.stringify(payload), "utf8");
	return outPath;
}

export async function prepareSources(
	sourcesMap: Record<string, string> | undefined,
	cwd: string,
): Promise<PreparedSources> {
	const entries = Object.entries(sourcesMap ?? {});
	const seenLower = new Set<string>();
	const resolved: PreparedSource[] = [];
	const allowedPaths: string[] = [];
	let tempDir: string | null = null;
	let needsSqliteExtension = false;

	const ensureTempDir = async (): Promise<string> => {
		if (!tempDir) {
			tempDir = await mkdtemp(path.join(os.tmpdir(), "toolbox-data-query-"));
		}
		return tempDir;
	};

	try {
		for (const [alias, spec] of entries) {
			validateAlias(alias);
			const lower = alias.toLowerCase();
			if (seenLower.has(lower)) {
				throw new Error(`Duplicate source alias (case-insensitive): "${alias}".`);
			}
			seenLower.add(lower);

			const files = await resolveSpecFiles(spec, cwd);
			const format = detectFormat(files[0]);
			const notes: string[] = [];

			if (format === "sqlite" || format === "duckdb") {
				if (files.length > 1) {
					throw new Error(
						`Database source "${alias}" matched ${files.length} files. Attach one database file per alias.`,
					);
				}
				if (format === "sqlite") needsSqliteExtension = true;
				allowedPaths.push(files[0]);
				resolved.push({
					alias,
					originalSpec: spec,
					format,
					duckdbPaths: files,
					sourceFiles: files,
					isDatabase: true,
					notes,
				});
				continue;
			}

			if (format === "yaml") {
				const dir = await ensureTempDir();
				const jsonPath = await convertYamlFilesToJson(alias, files, dir);
				const jsonInfo = await stat(jsonPath);
				allowedPaths.push(jsonPath);
				resolved.push({
					alias,
					originalSpec: spec,
					format: "yaml",
					duckdbPaths: [jsonPath],
					sourceFiles: files,
					isDatabase: false,
					maxFileBytes: jsonInfo.size,
					notes,
				});
				continue;
			}

			if (format === "text" && files.length === 1) {
				const info = await stat(files[0]);
				if (info.size <= MAX_YAML_BYTES) {
					const headText = readHeadBytes(files[0], WRAPPER_SCAN_BYTES).toString("utf8");
					if (/^(?:Created At:|Duration:|Command exited with code )/.test(headText)) {
						const fullText = await readFile(files[0], "utf8");
						const unwrapped = stripAntigravityWrapper(fullText);
						if (unwrapped.stripped) {
							const innerKind = sniffTextAsJsonKind(unwrapped.body);
							const dir = await ensureTempDir();
							const ext = innerKind === "jsonl" ? ".jsonl" : innerKind === "json" ? ".json" : ".txt";
							const outPath = path.join(dir, `${alias}.unwrapped${ext}`);
							await writeFile(outPath, unwrapped.body, "utf8");
							allowedPaths.push(outPath);
							notes.push(`Stripped command-output wrapper from ${path.basename(files[0])}.`);
							resolved.push({
								alias,
								originalSpec: spec,
								format: innerKind ?? "text",
								duckdbPaths: [outPath],
								sourceFiles: files,
								isDatabase: false,
								notes,
							});
							continue;
						}
					}
				}
			}

			let maxFileBytes = 0;
			if (format === "json") {
				for (const f of files) {
					const st = await stat(f).catch(() => null);
					if (st && st.size > maxFileBytes) maxFileBytes = st.size;
				}
			}

			for (const f of files) allowedPaths.push(f);
			resolved.push({
				alias,
				originalSpec: spec,
				format,
				duckdbPaths: files,
				sourceFiles: files,
				isDatabase: false,
				maxFileBytes,
				notes,
			});
		}
	} catch (error) {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
		throw error;
	}

	return {
		sources: resolved,
		allowedPaths,
		needsSqliteExtension,
		cleanup: async () => {
			if (tempDir) {
				await rm(tempDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	};
}

function sqlPathList(paths: readonly string[]): string {
	if (paths.length === 1) return quoteSqlString(paths[0]);
	return `[${paths.map(quoteSqlString).join(", ")}]`;
}

export function buildSourceBindingSql(
	source: PreparedSource,
	options: BuildSourceBindingOptions = {},
): string {
	const ident = quoteSqlIdent(source.alias);

	if (source.format === "sqlite") {
		return `ATTACH ${quoteSqlString(source.duckdbPaths[0])} AS ${ident} (TYPE sqlite, READ_ONLY);`;
	}
	if (source.format === "duckdb") {
		return `ATTACH ${quoteSqlString(source.duckdbPaths[0])} AS ${ident} (READ_ONLY);`;
	}

	const pathsExpr = sqlPathList(source.duckdbPaths);
	const multi = source.duckdbPaths.length > 1;
	const filenameOpt = multi ? ", filename=true" : "";

	if (options.rawJsonFallback) {
		return `CREATE TEMP VIEW ${ident} AS SELECT row_number() OVER () AS line_no, coalesce(raw, '') AS raw FROM read_csv(${pathsExpr}, sep='\\0', header=false, columns={'raw': 'VARCHAR'}, quote='', escape='', auto_detect=false, strict_mode=false${filenameOpt});`;
	}

	switch (source.format) {
		case "parquet":
			return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_parquet(${pathsExpr}, union_by_name=true${filenameOpt});`;
		case "csv":
			return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_csv_auto(${pathsExpr}, union_by_name=true${filenameOpt});`;
		case "tsv":
			return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_csv_auto(${pathsExpr}, delim='\\t', union_by_name=true${filenameOpt});`;
		case "jsonl":
			return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_json_auto(${pathsExpr}, format='newline_delimited', union_by_name=true${filenameOpt});`;
		case "json":
		case "yaml": {
			const maxObjOpt =
				source.maxFileBytes && source.maxFileBytes > DUCKDB_DEFAULT_JSON_MAX_OBJ
					? `, maximum_object_size=${Math.min(DUCKDB_UPPER_JSON_MAX_OBJ, source.maxFileBytes + 1024 * 1024)}`
					: "";
			return `CREATE TEMP VIEW ${ident} AS SELECT * FROM read_json_auto(${pathsExpr}, union_by_name=true${maxObjOpt}${filenameOpt});`;
		}
		case "text":
			return `CREATE TEMP VIEW ${ident} AS SELECT row_number() OVER () AS line_no, coalesce(line, '') AS line FROM read_csv(${pathsExpr}, sep='\\0', header=false, columns={'line': 'VARCHAR'}, quote='', escape='', auto_detect=false, strict_mode=false${filenameOpt});`;
	}
}
