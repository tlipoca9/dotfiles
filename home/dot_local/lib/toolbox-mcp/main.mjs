import path from "node:path";
import { runDataQuery } from "./data-query/engine.mjs";
import { runMcpStdioServer } from "./mcp.mjs";
import { outlineFiles } from "./outline.mjs";
import { expandHomePath, runBatchSearch } from "./search.mjs";
import { runShellBatch } from "./shell-batch.mjs";

const USAGE = `Usage: toolbox-mcp [--help | --version]

Starts a local stdio MCP server exposing 4 read-mostly high-frequency tools:
  - fast_search   Concurrent fuzzy file lookup, ripgrep search, and read-only git queries
  - fast_outline  Structural symbol outlines with 1-based line numbers
  - data_query    Read-only DuckDB SQL exploration, querying, and file export
  - shell_batch   Concurrent short non-interactive shell commands
`;

function resolveTargetCwd(rawCwd, baseCwd) {
	if (typeof rawCwd !== "string" || !rawCwd.trim()) return baseCwd;
	const expanded = expandHomePath(rawCwd);
	return path.isAbsolute(expanded) ? expanded : path.resolve(baseCwd, expanded);
}

export async function dispatchTool(toolName, args, { baseCwd }) {
	const targetCwd = resolveTargetCwd(args?.cwd, baseCwd);

	if (toolName === "fast_search") {
		if (!Array.isArray(args?.queries) || args.queries.length < 1 || args.queries.length > 12) {
			return { isError: true, text: "`queries` must be an array of 1-12 search queries." };
		}
		for (const q of args.queries) {
			if (!q || typeof q !== "object" || !["files", "grep", "git"].includes(q.kind)) {
				return { isError: true, text: 'Each query must specify kind: "files" | "grep" | "git".' };
			}
			if (typeof q.query !== "string" || !q.query.trim()) {
				return { isError: true, text: "Each query must include a non-empty `query` string." };
			}
		}
		const { outcomes, text } = await runBatchSearch(args.queries, targetCwd);
		return { isError: outcomes.some((o) => !o.ok), text };
	}

	if (toolName === "fast_outline") {
		if (!Array.isArray(args?.paths) || args.paths.length < 1 || args.paths.length > 20) {
			return { isError: true, text: "`paths` must be an array of 1-20 file paths." };
		}
		const maxSymbols =
			typeof args.maxSymbolsPerFile === "number" && Number.isFinite(args.maxSymbolsPerFile)
				? Math.max(10, Math.min(300, Math.floor(args.maxSymbolsPerFile)))
				: 80;
		const text = await outlineFiles(args.paths, targetCwd, maxSymbols);
		return { text };
	}

	if (toolName === "data_query") {
		const res = await runDataQuery({
			sources: args?.sources,
			sql: args?.sql,
			queries: args?.queries,
			limit: args?.limit,
			format: args?.format,
			outputPath: args?.outputPath,
			maxBytes: args?.maxBytes,
			timeoutSeconds: args?.timeoutSeconds,
			cwd: targetCwd,
		});
		return { isError: !res.ok, text: res.text };
	}

	if (toolName === "shell_batch") {
		if (!Array.isArray(args?.commands) || args.commands.length < 2 || args.commands.length > 16) {
			return { isError: true, text: "`commands` must be an array of 2-16 shell commands." };
		}
		for (const cmd of args.commands) {
			if (!cmd || typeof cmd !== "object" || typeof cmd.command !== "string" || !cmd.command.trim()) {
				return { isError: true, text: "Each command item must include a non-empty `command` string." };
			}
		}
		const outcome = await runShellBatch(args.commands, {
			cwd: targetCwd,
			timeoutSeconds: args?.timeoutSeconds,
			outputMode: args?.outputMode,
		});
		return { isError: outcome.anyFailed, text: outcome.text };
	}

	return { isError: true, text: `Unknown tool: ${toolName}` };
}

export async function runMain(argv = []) {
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
