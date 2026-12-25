import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	clipTextToBytes,
	type DataQueryFormat,
	type DataRow,
	DEFAULT_EXPLORE_MAX_BYTES,
	DEFAULT_EXPORT_LIMIT,
	DEFAULT_FORMAT,
	DEFAULT_LIMIT,
	DEFAULT_MAX_BYTES,
	formatRows,
	formatRowsForFile,
	MAX_EXPORT_LIMIT,
	MAX_LIMIT,
	MAX_OUTPUT_BYTES,
	truncateChars,
	utf8Bytes,
} from "./format.ts";
import {
	buildSourceBindingSql,
	type PreparedSource,
	type PreparedSources,
	prepareSources,
	quoteSqlIdent,
	quoteSqlString,
} from "./sources.ts";
import { type ValidatedSqlKind, validateReadOnlySql, wrapWithLimit } from "./sql-guard.ts";

export interface DataQueryItem {
	name?: string;
	sql: string;
}

export interface DataQueryInput {
	sources?: Record<string, string>;
	sql?: string;
	queries?: DataQueryItem[];
	limit?: number;
	format?: DataQueryFormat;
	outputPath?: string;
	maxBytes?: number;
	timeoutSeconds?: number;
	cwd: string;
	signal?: AbortSignal;
}

export type DataQueryMode = "explore" | "single" | "batch";

export interface DataQueryResult {
	ok: boolean;
	text: string;
	mode: DataQueryMode;
	durationMs: number;
	queryCount: number;
	warnings: string[];
	outputPath?: string;
	writtenRows?: number;
	writtenBytes?: number;
}

interface ExecDuckDbOptions {
	timeoutMs: number;
	signal?: AbortSignal;
}

interface ExecDuckDbResult {
	exitCode: number | null;
	timedOut: boolean;
	stdoutOverflow: boolean;
	stdout: string;
	stderr: string;
}

const DEFAULT_TIMEOUT_SEC = 15;
const MAX_TIMEOUT_SEC = 120;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const DUCKDB_MEMORY_LIMIT = "1GB";
const DUCKDB_THREADS = 4;

export function resolveDuckDbBinary(): string {
	const fromEnv = process.env.DUCKDB_BIN?.trim();
	if (fromEnv) return fromEnv;
	for (const candidate of ["/opt/homebrew/bin/duckdb", "/usr/local/bin/duckdb", "/usr/bin/duckdb"]) {
		if (existsSync(candidate)) return candidate;
	}
	return "duckdb";
}

function execDuckDb(sqlScript: string, options: ExecDuckDbOptions): Promise<ExecDuckDbResult> {
	const binary = resolveDuckDbBinary();

	return new Promise((resolve) => {
		const child = spawn(binary, ["-no-agent", "-no-init", "-bail", "-json"], {
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				DUCKDB_AGENT_MODE: "0",
			},
		});

		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stdoutOverflow = false;

		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;

		let timedOut = false;
		let settled = false;

		const killChild = (): void => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Already exited.
			}
			setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already exited.
				}
			}, 1500).unref();
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, options.timeoutMs);
		timer.unref();

		const onAbort = (): void => {
			killChild();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const finish = (exitCode: number | null, extraErr?: string): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			if (extraErr) {
				stderrChunks.push(Buffer.from(extraErr, "utf8"));
			}
			resolve({
				exitCode,
				timedOut,
				stdoutOverflow,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8").trim(),
			});
		};

		child.stdout.on("data", (chunk: Buffer) => {
			if (stdoutBytes + chunk.length > MAX_STDOUT_BYTES) {
				stdoutOverflow = true;
				killChild();
				return;
			}
			stdoutChunks.push(chunk);
			stdoutBytes += chunk.length;
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrBytes >= MAX_STDERR_BYTES) return;
			const remaining = MAX_STDERR_BYTES - stderrBytes;
			if (chunk.length > remaining) {
				stderrChunks.push(chunk.subarray(0, remaining));
				stderrBytes += remaining;
			} else {
				stderrChunks.push(chunk);
				stderrBytes += chunk.length;
			}
		});

		child.on("error", (err: NodeJS.ErrnoException) => {
			const hint =
				err.code === "ENOENT"
					? `DuckDB CLI ("${binary}") was not found. Install it (e.g. \`brew install duckdb\`) or set DUCKDB_BIN.`
					: `Failed to spawn DuckDB CLI: ${err.message}`;
			finish(1, hint);
		});

		child.on("close", (code) => {
			finish(code);
		});

		child.stdin.on("error", () => {
			// Ignore EPIPE when DuckDB bails early before consuming all stdin.
		});
		child.stdin.end(`${sqlScript}\n`);
	});
}

function isDataRow(value: unknown): value is DataRow {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function parseDuckDbJsonStreams(stdout: string): DataRow[][] {
	const results: DataRow[][] = [];
	const len = stdout.length;
	let i = 0;

	while (i < len) {
		while (i < len && /\s/.test(stdout[i])) i++;
		if (i >= len) break;

		const start = i;
		const opener = stdout[i];
		if (opener !== "[" && opener !== "{") {
			throw new Error(`Unexpected DuckDB JSON output starting with: ${stdout.slice(i, i + 80)}`);
		}

		let depth = 0;
		let inString = false;
		let escaped = false;

		while (i < len) {
			const ch = stdout[i];
			if (inString) {
				if (escaped) {
					escaped = false;
				} else if (ch === "\\") {
					escaped = true;
				} else if (ch === '"') {
					inString = false;
				}
				i++;
				continue;
			}

			if (ch === '"') {
				inString = true;
			} else if (ch === "[" || ch === "{") {
				depth++;
			} else if (ch === "]" || ch === "}") {
				depth--;
				if (depth === 0) {
					i++;
					break;
				}
			}
			i++;
		}

		if (depth !== 0) {
			throw new Error("Truncated or malformed JSON stream returned by DuckDB.");
		}

		const parsed: unknown = JSON.parse(stdout.slice(start, i));
		if (Array.isArray(parsed)) {
			results.push(parsed.map((item) => (isDataRow(item) ? item : { value: item })));
		} else if (isDataRow(parsed)) {
			results.push([parsed]);
		} else {
			results.push([{ value: parsed }]);
		}
	}

	return results;
}

function buildPrologueSql(
	prepared: PreparedSources,
	timeoutMs: number,
	rawJsonFallbackAliases: ReadonlySet<string>,
): string {
	const lines = [
		`SET memory_limit='${DUCKDB_MEMORY_LIMIT}';`,
		`SET threads=${DUCKDB_THREADS};`,
		`SET max_execution_time=${timeoutMs};`,
		"SET autoinstall_known_extensions=false;",
		"SET allow_community_extensions=false;",
		"SET allow_persistent_secrets=false;",
	];

	if (prepared.needsSqliteExtension) {
		lines.push("LOAD sqlite;");
	}

	for (const src of prepared.sources) {
		lines.push(
			buildSourceBindingSql(src, {
				rawJsonFallback: rawJsonFallbackAliases.has(src.alias),
			}),
		);
	}

	const allowedList = prepared.allowedPaths.map(quoteSqlString).join(", ");
	lines.push(`SET allowed_paths=[${allowedList}];`);
	lines.push("SET enable_external_access=false;");
	lines.push("SET lock_configuration=true;");

	return lines.join("\n");
}

function extractErrorHeadline(stderr: string): string {
	return stderr.split(/\r?\n\s*\r?\nLINE \d+:/)[0] ?? stderr;
}

function looksLikeJsonParseError(stderr: string): boolean {
	const headline = extractErrorHeadline(stderr).trim();
	if (
		/^(?:Binder|Catalog|Parser|Permission|Out of Memory|Syntax|Not implemented)\s+Error:/i.test(
			headline,
		)
	) {
		return false;
	}
	return /(?:Malformed JSON|maximum_object_size|Invalid Input Error:.*(?:json|could not parse|unterminated|unexpected character|empty file)|Conversion Error:.*json)/i.test(
		headline,
	);
}

function looksLikeBinderOrCatalogError(stderr: string): boolean {
	const headline = extractErrorHeadline(stderr).trim();
	return /^(?:Binder Error|Catalog Error):/i.test(headline);
}

function looksLikeMissingSqliteExt(stderr: string): boolean {
	return /Extension.*sqlite.*not found|sqlite.*not installed/i.test(stderr);
}

async function detectFailingJsonAliases(
	prepared: PreparedSources,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<string[]> {
	const jsonSources = prepared.sources.filter(
		(s) => s.format === "json" || s.format === "jsonl" || s.format === "yaml",
	);
	if (jsonSources.length === 0) return [];

	const failing: string[] = [];
	await Promise.all(
		jsonSources.map(async (src) => {
			const probeSql = [
				`SET memory_limit='${DUCKDB_MEMORY_LIMIT}';`,
				"SET threads=2;",
				`SET max_execution_time=${Math.min(timeoutMs, 5000)};`,
				"SET autoinstall_known_extensions=false;",
				"SET allow_community_extensions=false;",
				buildSourceBindingSql(src),
				`SELECT count(*) AS n FROM ${quoteSqlIdent(src.alias)};`,
			].join("\n");
			const res = await execDuckDb(probeSql, {
				timeoutMs: Math.min(timeoutMs, 5000),
				signal,
			});
			if (res.exitCode !== 0 && looksLikeJsonParseError(res.stderr)) {
				failing.push(src.alias);
			}
		}),
	);
	return failing;
}

async function fetchCompactSchemaHint(
	prepared: PreparedSources,
	rawJsonFallbackAliases: ReadonlySet<string>,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<string | null> {
	if (prepared.sources.length === 0) return null;

	const statements: string[] = [];
	for (const src of prepared.sources) {
		if (src.isDatabase) {
			statements.push(
				`SELECT table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = ${quoteSqlString(src.alias)} ORDER BY table_name, column_index;`,
			);
		} else {
			statements.push(`DESCRIBE ${quoteSqlIdent(src.alias)};`);
		}
	}

	const script = `${buildPrologueSql(prepared, Math.min(timeoutMs, 5000), rawJsonFallbackAliases)}\n${statements.join("\n")}`;
	const res = await execDuckDb(script, { timeoutMs: Math.min(timeoutMs, 5000), signal });
	if (res.exitCode !== 0) return null;

	let streams: DataRow[][];
	try {
		streams = parseDuckDbJsonStreams(res.stdout);
	} catch {
		return null;
	}

	const lines: string[] = [];
	for (let i = 0; i < prepared.sources.length; i++) {
		const src = prepared.sources[i];
		const rows = streams[i] ?? [];
		if (src.isDatabase) {
			const byTable = new Map<string, string[]>();
			for (const row of rows) {
				const tbl = String(row.table_name ?? "");
				const col = String(row.column_name ?? "");
				const dtype = truncateChars(String(row.data_type ?? ""), 40);
				if (!tbl) continue;
				const list = byTable.get(tbl) ?? [];
				list.push(`${col}:${dtype}`);
				byTable.set(tbl, list);
			}
			const tblLines = [...byTable.entries()]
				.slice(0, 15)
				.map(
					([tbl, cols]) =>
						`  - ${src.alias}.${tbl} (${cols.slice(0, 12).join(", ")}${cols.length > 12 ? ", ..." : ""})`,
				);
			lines.push(`- ${src.alias} (${src.format} DB, ${byTable.size} tables):\n${tblLines.join("\n")}`);
		} else {
			const cols = rows
				.slice(0, 25)
				.map((r) => `${String(r.column_name ?? "")}:${truncateChars(String(r.column_type ?? ""), 60)}`);
			const more = rows.length > 25 ? `, ... (+${rows.length - 25} cols)` : "";
			lines.push(`- ${src.alias} (${src.format}): ${cols.join(", ")}${more}`);
		}
	}

	return lines.length > 0 ? clipTextToBytes(lines.join("\n"), 2048) : null;
}

function formatCleanDuckDbError(
	stderr: string,
	timedOut: boolean,
	stdoutOverflow: boolean,
): string {
	if (timedOut) {
		return "Query timed out. Narrow the scan with WHERE / LIMIT, or raise timeoutSeconds.";
	}
	if (stdoutOverflow) {
		return "Query output exceeded 16 MB raw transfer cap. Select fewer columns, aggregate with GROUP BY, or reduce LIMIT.";
	}
	if (looksLikeMissingSqliteExt(stderr)) {
		return `${stderr}\n\nHint: DuckDB sqlite extension is not installed locally. Run once: duckdb -c "INSTALL sqlite;"`;
	}
	return stderr || "DuckDB query failed with no error message.";
}

function formatExploreOutput(
	sources: readonly PreparedSource[],
	streams: readonly DataRow[][],
	rawJsonFallbackAliases: ReadonlySet<string>,
	maxBytes: number,
): string {
	const sections: string[] = [];
	let cursor = 0;

	for (const src of sources) {
		const fileDesc =
			src.sourceFiles.length === 1
				? path.basename(src.sourceFiles[0])
				: `${src.sourceFiles.length} files (${src.originalSpec})`;

		if (src.isDatabase) {
			const colRows = streams[cursor++] ?? [];
			const tableRows = streams[cursor++] ?? [];

			const estByTable = new Map<string, number>();
			for (const r of tableRows) {
				const name = String(r.table_name ?? "");
				const est = Number(r.estimated_size ?? 0);
				if (name) estByTable.set(name, Number.isFinite(est) ? est : 0);
			}

			const colsByTable = new Map<string, string[]>();
			for (const r of colRows) {
				const name = String(r.table_name ?? "");
				const col = String(r.column_name ?? "");
				const dtype = truncateChars(String(r.data_type ?? ""), 48);
				if (!name) continue;
				const list = colsByTable.get(name) ?? [];
				list.push(`${col} (${dtype})`);
				colsByTable.set(name, list);
			}

			const tableNames = [...new Set([...estByTable.keys(), ...colsByTable.keys()])].sort();
			const lines = [
				`### ${src.alias} [${src.format} DB: ${fileDesc} | ${tableNames.length} table${tableNames.length === 1 ? "" : "s"}]`,
			];
			for (const note of src.notes) lines.push(`Note: ${note}`);

			const maxTables = 30;
			for (const tbl of tableNames.slice(0, maxTables)) {
				const cols = colsByTable.get(tbl) ?? [];
				const previewCols =
					cols.slice(0, 16).join(", ") + (cols.length > 16 ? `, ... (+${cols.length - 16})` : "");
				lines.push(`- \`${src.alias}.${tbl}\`: ${previewCols || "(no columns)"}`);
			}
			if (tableNames.length > maxTables) {
				lines.push(
					`- ... (+${tableNames.length - maxTables} more tables; run \`SHOW ALL TABLES\` to list all)`,
				);
			}
			sections.push(lines.join("\n"));
			continue;
		}

		const descRows = streams[cursor++] ?? [];
		const countRows = streams[cursor++] ?? [];
		const sampleRows = streams[cursor++] ?? [];

		const rowCount = countRows[0]?.row_count ?? "?";
		const fallbackTag = rawJsonFallbackAliases.has(src.alias) ? ", raw-lines fallback" : "";
		const lines = [
			`### ${src.alias} [${src.format}${fallbackTag}: ${fileDesc} | ${rowCount} rows]`,
		];

		for (const note of src.notes) lines.push(`Note: ${note}`);
		if (rawJsonFallbackAliases.has(src.alias)) {
			lines.push(
				"Note: JSON auto-inference failed on this source; exposed as raw lines `(line_no, raw)`. Query fields with `try_cast(raw AS JSON)->>'$.field'`.",
			);
		}

		const colSummary = descRows
			.slice(0, 40)
			.map(
				(r) => `${String(r.column_name ?? "")}: ${truncateChars(String(r.column_type ?? ""), 120)}`,
			)
			.join(", ");
		const extraCols = descRows.length > 40 ? `, ... (+${descRows.length - 40} more columns)` : "";
		lines.push(`Columns (${descRows.length}): ${colSummary}${extraCols}`);

		if (sampleRows.length > 0) {
			const sampleBudget = Math.max(512, Math.floor(maxBytes / Math.max(1, sources.length)) - 300);
			const sampleFmt = formatRows(sampleRows, {
				format: DEFAULT_FORMAT,
				limit: 3,
				maxBytes: sampleBudget,
				maxCellChars: 100,
			});
			lines.push(`Sample:\n${sampleFmt.text}`);
		} else {
			lines.push("Sample: (0 rows)");
		}

		sections.push(lines.join("\n"));
	}

	return clipTextToBytes(
		sections.join("\n\n"),
		maxBytes,
		`\n... (explore output truncated at ${maxBytes}B budget; pass specific sources or a SQL query)`,
	);
}

function resolveOutputPath(rawPath: string, cwd: string): string {
	const trimmed = rawPath.trim();
	const expanded =
		trimmed === "~"
			? os.homedir()
			: trimmed.startsWith("~/")
				? path.join(os.homedir(), trimmed.slice(2))
				: trimmed;
	return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

export async function runDataQuery(input: DataQueryInput): Promise<DataQueryResult> {
	const startedAt = Date.now();
	const format = input.format ?? DEFAULT_FORMAT;
	const timeoutSec = Math.max(
		1,
		Math.min(input.timeoutSeconds ?? DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC),
	);
	const timeoutMs = timeoutSec * 1000;

	if (input.sql && input.queries && input.queries.length > 0) {
		return {
			ok: false,
			text: "Specify either `sql` or `queries`, not both.",
			mode: "single",
			durationMs: Date.now() - startedAt,
			queryCount: 0,
			warnings: [],
		};
	}

	const mode: DataQueryMode =
		input.queries && input.queries.length > 0
			? "batch"
			: input.sql && input.sql.trim().length > 0
				? "single"
				: "explore";

	const outputPathStr =
		typeof input.outputPath === "string" && input.outputPath.trim().length > 0
			? input.outputPath
			: null;
	if (outputPathStr && mode !== "single") {
		return {
			ok: false,
			text: "`outputPath` is only supported with single-query `sql` mode.",
			mode,
			durationMs: Date.now() - startedAt,
			queryCount: 0,
			warnings: [],
		};
	}

	const effectiveLimit = outputPathStr
		? Math.max(1, Math.min(input.limit ?? DEFAULT_EXPORT_LIMIT, MAX_EXPORT_LIMIT))
		: Math.max(1, Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LIMIT));

	const maxBytes = Math.max(
		512,
		Math.min(
			input.maxBytes ?? (mode === "explore" ? DEFAULT_EXPLORE_MAX_BYTES : DEFAULT_MAX_BYTES),
			MAX_OUTPUT_BYTES,
		),
	);

	let prepared: PreparedSources;
	try {
		prepared = await prepareSources(input.sources, input.cwd);
	} catch (error) {
		return {
			ok: false,
			text: error instanceof Error ? error.message : String(error),
			mode,
			durationMs: Date.now() - startedAt,
			queryCount: 0,
			warnings: [],
		};
	}

	try {
		if (mode === "explore" && prepared.sources.length === 0) {
			return {
				ok: false,
				text: "Provide `sources` to explore files/databases, or pass `sql` / `queries` to run SQL.",
				mode,
				durationMs: Date.now() - startedAt,
				queryCount: 0,
				warnings: [],
			};
		}

		const warnings: string[] = [];
		for (const src of prepared.sources) {
			warnings.push(...src.notes);
		}

		const statements: string[] = [];
		const namedLabels: string[] = [];
		const statementKinds: ValidatedSqlKind[] = [];

		if (mode === "explore") {
			for (const src of prepared.sources) {
				if (src.isDatabase) {
					statements.push(
						`SELECT table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = ${quoteSqlString(src.alias)} ORDER BY table_name, column_index;`,
					);
					statements.push(
						`SELECT table_name, estimated_size FROM duckdb_tables() WHERE database_name = ${quoteSqlString(src.alias)} ORDER BY table_name;`,
					);
				} else {
					const ident = quoteSqlIdent(src.alias);
					statements.push(`DESCRIBE ${ident};`);
					statements.push(`SELECT count(*) AS row_count FROM ${ident};`);
					statements.push(`SELECT * FROM ${ident} LIMIT 3;`);
				}
			}
		} else {
			const items: DataQueryItem[] =
				mode === "single" ? [{ name: "result", sql: input.sql ?? "" }] : (input.queries ?? []);

			for (let idx = 0; idx < items.length; idx++) {
				const item = items[idx];
				const label = item.name?.trim() || `q${idx + 1}`;
				try {
					const validated = validateReadOnlySql(item.sql);
					statements.push(`${wrapWithLimit(validated, effectiveLimit)};`);
					namedLabels.push(label);
					statementKinds.push(validated.kind);
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					return {
						ok: false,
						text: mode === "batch" ? `Query [${label}] rejected: ${msg}` : msg,
						mode,
						durationMs: Date.now() - startedAt,
						queryCount: items.length,
						warnings,
					};
				}
			}
		}

		const rawJsonFallbackAliases = new Set<string>();

		const runWithCurrentBindings = async (): Promise<ExecDuckDbResult> => {
			const script = `${buildPrologueSql(prepared, timeoutMs, rawJsonFallbackAliases)}\n${statements.join("\n")}`;
			return execDuckDb(script, { timeoutMs, signal: input.signal });
		};

		let execRes = await runWithCurrentBindings();

		if (
			execRes.exitCode !== 0 &&
			!execRes.timedOut &&
			!execRes.stdoutOverflow &&
			looksLikeJsonParseError(execRes.stderr)
		) {
			const failingAliases = await detectFailingJsonAliases(prepared, timeoutMs, input.signal);
			if (failingAliases.length > 0) {
				for (const alias of failingAliases) {
					rawJsonFallbackAliases.add(alias);
					warnings.push(
						`Source "${alias}" fell back to raw text lines (line_no, raw) because JSON schema inference failed; query fields via try_cast(raw AS JSON)->>'$.field'.`,
					);
				}
				execRes = await runWithCurrentBindings();
			}
		}

		if (execRes.exitCode !== 0 || execRes.timedOut || execRes.stdoutOverflow) {
			let errText = formatCleanDuckDbError(execRes.stderr, execRes.timedOut, execRes.stdoutOverflow);

			if (
				!execRes.timedOut &&
				!execRes.stdoutOverflow &&
				prepared.sources.length > 0 &&
				looksLikeBinderOrCatalogError(execRes.stderr)
			) {
				const schemaHint = await fetchCompactSchemaHint(
					prepared,
					rawJsonFallbackAliases,
					timeoutMs,
					input.signal,
				);
				if (schemaHint) {
					errText += `\n\nAvailable schema:\n${schemaHint}`;
				}
			}

			return {
				ok: false,
				text: clipTextToBytes(errText, maxBytes),
				mode,
				durationMs: Date.now() - startedAt,
				queryCount: mode === "explore" ? prepared.sources.length : namedLabels.length,
				warnings,
			};
		}

		let streams: DataRow[][];
		try {
			streams = parseDuckDbJsonStreams(execRes.stdout);
		} catch (error) {
			return {
				ok: false,
				text: error instanceof Error ? error.message : String(error),
				mode,
				durationMs: Date.now() - startedAt,
				queryCount: mode === "explore" ? prepared.sources.length : namedLabels.length,
				warnings,
			};
		}

		if (mode === "explore") {
			const exploreText = formatExploreOutput(
				prepared.sources,
				streams,
				rawJsonFallbackAliases,
				maxBytes,
			);
			return {
				ok: true,
				text: exploreText,
				mode,
				durationMs: Date.now() - startedAt,
				queryCount: prepared.sources.length,
				warnings,
			};
		}

		const warningBanner =
			warnings.length > 0 ? `${warnings.map((w) => `[Note] ${w}`).join("\n")}\n\n` : "";
		const effectiveBudget = Math.max(512, maxBytes - utf8Bytes(warningBanner));

		if (mode === "single") {
			const rows = streams[0] ?? [];
			const kind = statementKinds[0];
			const effectiveFormat: DataQueryFormat = kind === "explain" ? "json" : format;

			if (outputPathStr) {
				const destPath = resolveOutputPath(outputPathStr, input.cwd);
				const fileLimit = kind === "query" ? effectiveLimit : MAX_EXPORT_LIMIT;
				const exported = formatRowsForFile(rows, {
					format: effectiveFormat,
					limit: fileLimit,
				});
				await mkdir(path.dirname(destPath), { recursive: true });
				await writeFile(destPath, exported.content, "utf8");
				const writtenBytes = utf8Bytes(exported.content);

				const limitNote = exported.truncatedByLimit
					? ` (truncated at limit=${fileLimit}; raise limit up to ${MAX_EXPORT_LIMIT} if needed)`
					: "";
				const header = `Wrote ${exported.writtenRows} row${exported.writtenRows === 1 ? "" : "s"} (${effectiveFormat}, ${writtenBytes} bytes) to ${destPath}${limitNote}`;

				let summary = `${warningBanner}${header}`;
				if (exported.writtenRows > 0) {
					const previewBudget = Math.max(256, maxBytes - utf8Bytes(summary) - 64);
					const preview = formatRows(rows.slice(0, 5), {
						format: effectiveFormat,
						limit: 5,
						maxBytes: previewBudget,
					});
					if (preview.text) {
						summary += `\n\nPreview (first ${preview.shownRows} row${preview.shownRows === 1 ? "" : "s"}):\n${preview.text}`;
					}
				}

				return {
					ok: true,
					text: clipTextToBytes(summary, maxBytes),
					mode,
					durationMs: Date.now() - startedAt,
					queryCount: 1,
					warnings,
					outputPath: destPath,
					writtenRows: exported.writtenRows,
					writtenBytes,
				};
			}

			const formatted = formatRows(rows, {
				format: effectiveFormat,
				limit: kind === "query" ? effectiveLimit : MAX_LIMIT,
				maxBytes: effectiveBudget,
			});
			return {
				ok: true,
				text: `${warningBanner}${formatted.text}`,
				mode,
				durationMs: Date.now() - startedAt,
				queryCount: 1,
				warnings,
			};
		}

		const count = namedLabels.length;
		const perQueryBudget = Math.max(512, Math.floor((effectiveBudget - count * 48) / count));
		const sections: string[] = [];

		for (let i = 0; i < count; i++) {
			const label = namedLabels[i];
			const rows = streams[i] ?? [];
			const kind = statementKinds[i];
			const formatted = formatRows(rows, {
				format: kind === "explain" ? "json" : format,
				limit: kind === "query" ? effectiveLimit : MAX_LIMIT,
				maxBytes: perQueryBudget,
			});
			sections.push(`=== [${label}] ===\n${formatted.text}`);
		}

		const combined = clipTextToBytes(
			`${warningBanner}${sections.join("\n\n")}`,
			maxBytes,
			`\n... (batch output truncated at ${maxBytes}B budget)`,
		);

		return {
			ok: true,
			text: combined,
			mode,
			durationMs: Date.now() - startedAt,
			queryCount: count,
			warnings,
		};
	} finally {
		await prepared.cleanup();
	}
}
