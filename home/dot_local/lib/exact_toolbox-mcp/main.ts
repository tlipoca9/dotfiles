import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type DataQueryItem, runDataQuery } from "./data-query/engine.ts";
import type { DataQueryFormat } from "./data-query/format.ts";
import { runMcpStdioServer, type ToolDispatchContext, type ToolDispatchResult } from "./mcp.ts";
import { outlineFiles } from "./outline.ts";
import {
	expandHomePath,
	runBatchSearch,
	type SearchQuery,
	type SearchQueryKind,
} from "./search.ts";
import {
	runShellBatch,
	type ShellBatchCommand,
	type ShellBatchOutputMode,
} from "./shell-batch.ts";

const USAGE = `Usage: toolbox-mcp [--help | --version]

Starts a local stdio MCP server exposing 4 read-mostly high-frequency tools:
  - fast_search   Concurrent fuzzy file lookup, ripgrep search, and read-only git queries
  - fast_outline  Structural symbol outlines with 1-based line numbers
  - data_query    Read-only DuckDB SQL exploration, querying, and file export
  - shell_batch   Concurrent short non-interactive shell commands
`;

const VALID_SEARCH_KINDS = new Set<string>(["files", "grep", "git"]);
const VALID_DATA_FORMATS = new Set<string>(["csv", "tsv", "table", "json", "jsonl"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function resolveTargetCwd(rawCwd: unknown, baseCwd: string): string {
	if (typeof rawCwd !== "string" || !rawCwd.trim()) return baseCwd;
	const expanded = expandHomePath(rawCwd);
	return path.isAbsolute(expanded) ? expanded : path.resolve(baseCwd, expanded);
}

function parseSourcesMap(raw: unknown): Record<string, string> | undefined {
	if (!isRecord(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		out[k] = typeof v === "string" ? v : String(v);
	}
	return out;
}

function parseDataQueryItems(raw: unknown): DataQueryItem[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const items: DataQueryItem[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		items.push({
			name: typeof entry.name === "string" ? entry.name : undefined,
			sql: typeof entry.sql === "string" ? entry.sql : "",
		});
	}
	return items;
}

function parseDataFormat(raw: unknown): DataQueryFormat | undefined {
	return typeof raw === "string" && VALID_DATA_FORMATS.has(raw)
		? (raw as DataQueryFormat)
		: undefined;
}

function parseOutputMode(raw: unknown): ShellBatchOutputMode | undefined {
	return raw === "full" || raw === "compact" ? raw : undefined;
}

export async function dispatchTool(
	toolName: string,
	args: Record<string, unknown>,
	{ baseCwd }: ToolDispatchContext,
): Promise<ToolDispatchResult> {
	const targetCwd = resolveTargetCwd(args?.cwd, baseCwd);

	if (toolName === "fast_search") {
		const rawQueries = args?.queries;
		if (!Array.isArray(rawQueries) || rawQueries.length < 1 || rawQueries.length > 12) {
			return { isError: true, text: "`queries` must be an array of 1-12 search queries." };
		}
		const queries: SearchQuery[] = [];
		for (const q of rawQueries) {
			if (!isRecord(q) || typeof q.kind !== "string" || !VALID_SEARCH_KINDS.has(q.kind)) {
				return { isError: true, text: 'Each query must specify kind: "files" | "grep" | "git".' };
			}
			if (typeof q.query !== "string" || !q.query.trim()) {
				return { isError: true, text: "Each query must include a non-empty `query` string." };
			}
			queries.push({
				kind: q.kind as SearchQueryKind,
				query: q.query,
				path: typeof q.path === "string" ? q.path : undefined,
				glob: typeof q.glob === "string" ? q.glob : undefined,
				maxResults: typeof q.maxResults === "number" ? q.maxResults : undefined,
				caseSensitive: typeof q.caseSensitive === "boolean" ? q.caseSensitive : undefined,
				filesOnly: typeof q.filesOnly === "boolean" ? q.filesOnly : undefined,
			});
		}
		const { outcomes, text } = await runBatchSearch(queries, targetCwd);
		return { isError: outcomes.some((o) => !o.ok), text };
	}

	if (toolName === "fast_outline") {
		const rawPaths = args?.paths;
		if (
			!Array.isArray(rawPaths) ||
			rawPaths.length < 1 ||
			rawPaths.length > 20 ||
			!rawPaths.every((p): p is string => typeof p === "string")
		) {
			return { isError: true, text: "`paths` must be an array of 1-20 file paths." };
		}
		const maxSymbols =
			typeof args.maxSymbolsPerFile === "number" && Number.isFinite(args.maxSymbolsPerFile)
				? Math.max(10, Math.min(300, Math.floor(args.maxSymbolsPerFile)))
				: 80;
		const text = await outlineFiles(rawPaths, targetCwd, maxSymbols);
		return { text };
	}

	if (toolName === "data_query") {
		const res = await runDataQuery({
			sources: parseSourcesMap(args?.sources),
			sql: typeof args?.sql === "string" ? args.sql : undefined,
			queries: parseDataQueryItems(args?.queries),
			limit: typeof args?.limit === "number" ? args.limit : undefined,
			format: parseDataFormat(args?.format),
			outputPath: typeof args?.outputPath === "string" ? args.outputPath : undefined,
			maxBytes: typeof args?.maxBytes === "number" ? args.maxBytes : undefined,
			timeoutSeconds: typeof args?.timeoutSeconds === "number" ? args.timeoutSeconds : undefined,
			cwd: targetCwd,
		});
		return { isError: !res.ok, text: res.text };
	}

	if (toolName === "shell_batch") {
		const rawCommands = args?.commands;
		if (!Array.isArray(rawCommands) || rawCommands.length < 2 || rawCommands.length > 16) {
			return { isError: true, text: "`commands` must be an array of 2-16 shell commands." };
		}
		const commands: ShellBatchCommand[] = [];
		for (const cmd of rawCommands) {
			if (!isRecord(cmd) || typeof cmd.command !== "string" || !cmd.command.trim()) {
				return { isError: true, text: "Each command item must include a non-empty `command` string." };
			}
			commands.push({
				label: typeof cmd.label === "string" ? cmd.label : undefined,
				command: cmd.command,
				cwd: typeof cmd.cwd === "string" ? cmd.cwd : undefined,
			});
		}
		const outcome = await runShellBatch(commands, {
			cwd: targetCwd,
			timeoutSeconds: typeof args?.timeoutSeconds === "number" ? args.timeoutSeconds : undefined,
			outputMode: parseOutputMode(args?.outputMode),
		});
		return { isError: outcome.anyFailed, text: outcome.text };
	}

	return { isError: true, text: `Unknown tool: ${toolName}` };
}

export async function runMain(argv: readonly string[] = []): Promise<number> {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(USAGE);
		return 0;
	}
	if (argv.includes("--version") || argv.includes("-v")) {
		process.stdout.write("toolbox-mcp 0.1.0\n");
		return 0;
	}
	return runMcpStdioServer({ dispatchTool });
}

function isExecutedDirectly(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(entry) === fileURLToPath(import.meta.url);
	}
}

if (isExecutedDirectly()) {
	const exitCode = await runMain(process.argv.slice(2));
	if (typeof exitCode === "number" && exitCode !== 0) {
		process.exitCode = exitCode;
	}
}
