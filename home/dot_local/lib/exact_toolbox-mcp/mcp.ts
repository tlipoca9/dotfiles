import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_EXPORT_LIMIT,
	DEFAULT_LIMIT,
	DEFAULT_MAX_BYTES,
	MAX_EXPORT_LIMIT,
	MAX_LIMIT,
	MAX_OUTPUT_BYTES,
} from "./data-query/format.ts";

export interface ToolDispatchContext {
	baseCwd: string;
}

export type ToolDispatchResult = string | { text?: string; isError?: boolean };

export type ToolDispatcher = (
	toolName: string,
	args: Record<string, unknown>,
	context: ToolDispatchContext,
) => Promise<ToolDispatchResult> | ToolDispatchResult;

export interface McpStdioServerOptions {
	dispatchTool: ToolDispatcher;
	stdin?: NodeJS.ReadableStream;
	stdout?: NodeJS.WritableStream;
	defaultCwd?: () => string;
}

interface JsonRpcMessage {
	jsonrpc?: unknown;
	id?: string | number | null;
	method?: unknown;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: unknown;
}

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = Object.freeze({
	name: "toolbox",
	version: "0.1.0",
});

export const TOOLS = Object.freeze([
	{
		name: "fast_search",
		description:
			"Execute 1-12 fuzzy file searches, ripgrep content searches, or read-only git queries concurrently in one call with bounded, compact output.",
		inputSchema: {
			type: "object",
			required: ["queries"],
			properties: {
				queries: {
					type: "array",
					minItems: 1,
					maxItems: 12,
					items: {
						type: "object",
						required: ["kind", "query"],
						properties: {
							kind: {
								type: "string",
								enum: ["files", "grep", "git"],
								description:
									'"files" for fuzzy path lookup, "grep" for ripgrep content search, "git" for read-only git subcommands (e.g. "log -n 5 --oneline").',
							},
							query: {
								type: "string",
								minLength: 1,
								description: "Search terms, ripgrep pattern, or read-only git arguments.",
							},
							path: {
								type: "string",
								description: "Optional relative or absolute subdirectory/file scope.",
							},
							glob: {
								type: "string",
								description: "Optional glob filter (e.g. '*.ts', '!test/**').",
							},
							maxResults: {
								type: "integer",
								minimum: 1,
								maximum: 100,
								description: "Max results to return (default 20).",
							},
							caseSensitive: {
								type: "boolean",
								description: "Case-sensitive grep (default smart-case).",
							},
							filesOnly: {
								type: "boolean",
								description: "Return only matching file paths for grep.",
							},
						},
					},
				},
				cwd: {
					type: "string",
					description:
						"Working directory (absolute path or ~/...). Defaults to the active workspace root.",
				},
			},
		},
	},
	{
		name: "fast_outline",
		description:
			"Extract structural symbol outlines with 1-based line numbers for 1-20 files (TS/JS, Go, Python, Rust, Markdown, JSON, YAML) before ranged reads.",
		inputSchema: {
			type: "object",
			required: ["paths"],
			properties: {
				paths: {
					type: "array",
					minItems: 1,
					maxItems: 20,
					items: { type: "string", minLength: 1 },
					description: "1-20 file paths to outline.",
				},
				maxSymbolsPerFile: {
					type: "integer",
					minimum: 10,
					maximum: 300,
					description: "Maximum symbols per file (default 80).",
				},
				cwd: {
					type: "string",
					description:
						"Working directory for resolving relative paths. Defaults to the active workspace root.",
				},
			},
		},
	},
	{
		name: "data_query",
		description:
			"Read-only DuckDB SQL exploration, querying, and file export over local JSON, JSONL, CSV, TSV, Parquet, YAML, text/log, glob patterns, and SQLite/DuckDB files. Bind paths with `sources` ({ alias: path }); omit `sql` and `queries` to inspect schemas and samples, pass `sql` for one query (optionally writing full output to `outputPath`), or pass `queries` to run 1-12 named queries in one session.",
		inputSchema: {
			type: "object",
			properties: {
				sources: {
					type: "object",
					additionalProperties: { type: "string", minLength: 1 },
					description:
						'SQL alias to file path or glob (e.g. { "logs": "tmp/*.jsonl", "db": "~/.paseo/paseo.db" }). Files become TEMP VIEWs; SQLite/DuckDB databases attach read-only as <alias>.<table>.',
				},
				sql: {
					type: "string",
					minLength: 1,
					description:
						"Single read-only DuckDB SQL statement (SELECT, WITH, FROM, VALUES, DESCRIBE, SUMMARIZE, SHOW, EXPLAIN, PIVOT). Omit both `sql` and `queries` to explore bound sources.",
				},
				queries: {
					type: "array",
					minItems: 1,
					maxItems: 12,
					items: {
						type: "object",
						required: ["sql"],
						properties: {
							name: { type: "string", description: "Short label for this query." },
							sql: { type: "string", minLength: 1, description: "Read-only DuckDB SQL statement." },
						},
					},
					description: "1-12 independent read-only SQL queries run in one DuckDB session.",
				},
				limit: {
					type: "integer",
					minimum: 1,
					maximum: MAX_EXPORT_LIMIT,
					description: `Maximum rows per query (inline default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}; with outputPath default ${DEFAULT_EXPORT_LIMIT}, max ${MAX_EXPORT_LIMIT}).`,
				},
				format: {
					type: "string",
					enum: ["csv", "tsv", "table", "json", "jsonl"],
					description:
						'Output format: "csv" (default RFC-4180 CSV), "tsv", "table" (Markdown), "json", or "jsonl".',
				},
				outputPath: {
					type: "string",
					minLength: 1,
					description:
						"Optional destination file path (single-query `sql` mode only) to write full unclipped results and return a compact summary + preview.",
				},
				maxBytes: {
					type: "integer",
					minimum: 512,
					maximum: MAX_OUTPUT_BYTES,
					description: `Maximum UTF-8 bytes of inline text output (default ${DEFAULT_MAX_BYTES}, max ${MAX_OUTPUT_BYTES}).`,
				},
				timeoutSeconds: {
					type: "integer",
					minimum: 1,
					maximum: 120,
					description: "Query execution timeout in seconds (default 15, max 120).",
				},
				cwd: {
					type: "string",
					description:
						"Working directory for resolving relative source/output paths. Defaults to the active workspace root.",
				},
			},
		},
	},
	{
		name: "shell_batch",
		description:
			"Run 2-16 independent short non-interactive shell commands concurrently in one call and return all results together. Ideal for parallel typecheck, lint, test, or read-only queries.",
		inputSchema: {
			type: "object",
			required: ["commands"],
			properties: {
				commands: {
					type: "array",
					minItems: 2,
					maxItems: 16,
					items: {
						type: "object",
						required: ["command"],
						properties: {
							label: { type: "string", description: "Short label for this command." },
							command: {
								type: "string",
								minLength: 1,
								description: "Self-contained shell command safe to run in parallel.",
							},
							cwd: {
								type: "string",
								description: "Optional working directory override for this command.",
							},
						},
					},
				},
				timeoutSeconds: {
					type: "integer",
					minimum: 1,
					maximum: 300,
					description: "Per-command timeout in seconds (default 60).",
				},
				outputMode: {
					type: "string",
					enum: ["compact", "full"],
					description:
						'Output mode: "compact" (default, concise on exit 0, full on failure) or "full".',
				},
				cwd: {
					type: "string",
					description:
						"Default working directory for commands without per-command cwd. Defaults to the active workspace root.",
				},
			},
		},
	},
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function fileUriToPath(uri: unknown): string | null {
	if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
	try {
		return fileURLToPath(uri);
	} catch {
		return null;
	}
}

export async function runMcpStdioServer({
	dispatchTool,
	stdin = process.stdin,
	stdout = process.stdout,
	defaultCwd = () => process.cwd(),
}: McpStdioServerOptions): Promise<number> {
	const writeFrame = (frame: Record<string, unknown>): void => {
		stdout.write(`${JSON.stringify(frame)}\n`);
	};

	let clientSupportsRoots = false;
	let cachedRootCwd: string | null | undefined = undefined;
	let nextServerReqId = 1;
	const pendingClientRequests = new Map<string | number, (msg: JsonRpcMessage) => void>();

	const requestClientRoots = (): Promise<string | null> => {
		if (!clientSupportsRoots) return Promise.resolve(null);
		const reqId = `toolbox-roots-${nextServerReqId++}`;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				pendingClientRequests.delete(reqId);
				resolve(null);
			}, 500);
			timer.unref();
			pendingClientRequests.set(reqId, (msg) => {
				clearTimeout(timer);
				const roots = msg.result?.roots;
				if (Array.isArray(roots)) {
					for (const entry of roots) {
						const uri = isRecord(entry) ? entry.uri : undefined;
						const p = fileUriToPath(uri);
						if (p) {
							resolve(p);
							return;
						}
					}
				}
				resolve(null);
			});
			writeFrame({ jsonrpc: "2.0", id: reqId, method: "roots/list", params: {} });
		});
	};

	const resolveBaseCwd = async (): Promise<string> => {
		if (cachedRootCwd === undefined && clientSupportsRoots) {
			cachedRootCwd = await requestClientRoots();
		}
		return cachedRootCwd || path.resolve(defaultCwd());
	};

	const handleMessage = async (rawMsg: unknown): Promise<void> => {
		if (!isRecord(rawMsg) || rawMsg.jsonrpc !== "2.0") {
			const fallbackId = isRecord(rawMsg) ? (rawMsg.id ?? null) : null;
			writeFrame({
				jsonrpc: "2.0",
				id: fallbackId,
				error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
			});
			return;
		}

		const msg = rawMsg as JsonRpcMessage;

		// Handle response to a server-initiated request (e.g. roots/list).
		const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
		if (
			hasId &&
			!msg.method &&
			(typeof msg.id === "string" || typeof msg.id === "number") &&
			pendingClientRequests.has(msg.id)
		) {
			const resolver = pendingClientRequests.get(msg.id);
			pendingClientRequests.delete(msg.id);
			resolver?.(msg);
			return;
		}

		const method = msg.method;

		if (!hasId) {
			if (method === "notifications/roots/list_changed") {
				cachedRootCwd = undefined;
			}
			return;
		}

		const params = isRecord(msg.params) ? msg.params : undefined;

		if (method === "initialize") {
			const requestedVersion =
				typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
			const capabilities = isRecord(params?.capabilities) ? params.capabilities : undefined;
			clientSupportsRoots = Boolean(capabilities?.roots);
			cachedRootCwd = undefined;
			writeFrame({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: requestedVersion,
					capabilities: { tools: {} },
					serverInfo: SERVER_INFO,
				},
			});
			return;
		}

		if (method === "ping") {
			writeFrame({ jsonrpc: "2.0", id: msg.id, result: {} });
			return;
		}

		if (method === "tools/list") {
			writeFrame({
				jsonrpc: "2.0",
				id: msg.id,
				result: { tools: TOOLS },
			});
			return;
		}

		if (method === "tools/call") {
			const toolName = params?.name;
			const toolArgs = isRecord(params?.arguments) ? params.arguments : {};
			if (typeof toolName !== "string" || !toolName) {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32602, message: "Missing tool name" },
				});
				return;
			}
			if (!TOOLS.some((t) => t.name === toolName)) {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32602, message: `Unknown tool: ${toolName}` },
				});
				return;
			}

			try {
				const baseCwd = await resolveBaseCwd();
				const outcome = await dispatchTool(toolName, toolArgs, { baseCwd });
				const text =
					typeof outcome === "string"
						? outcome
						: typeof outcome?.text === "string"
							? outcome.text
							: JSON.stringify(outcome);
				const isError = Boolean(outcome && typeof outcome === "object" && outcome.isError);
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [{ type: "text", text }],
						...(isError ? { isError: true } : {}),
					},
				});
			} catch (err) {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
						isError: true,
					},
				});
			}
			return;
		}

		writeFrame({
			jsonrpc: "2.0",
			id: msg.id,
			error: { code: -32601, message: `Method not found: ${String(method)}` },
		});
	};

	return new Promise((resolve) => {
		let buffer = "";
		let inFlight = 0;
		let ended = false;

		const maybeResolve = (): void => {
			if (ended && inFlight === 0) {
				resolve(0);
			}
		};

		const processLine = (rawLine: string): void => {
			const line = rawLine.replace(/\r$/, "").trim();
			if (!line) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				writeFrame({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				});
				return;
			}
			inFlight += 1;
			void handleMessage(parsed)
				.catch((err: unknown) => {
					const fallbackId = isRecord(parsed) ? (parsed.id ?? null) : null;
					writeFrame({
						jsonrpc: "2.0",
						id: fallbackId,
						error: {
							code: -32603,
							message: err instanceof Error ? err.message : String(err),
						},
					});
				})
				.finally(() => {
					inFlight -= 1;
					maybeResolve();
				});
		};

		stdin.setEncoding("utf8");
		stdin.on("data", (chunk: string | Buffer) => {
			buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			while (true) {
				const idx = buffer.indexOf("\n");
				if (idx === -1) break;
				const line = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 1);
				processLine(line);
			}
		});
		stdin.on("end", () => {
			if (buffer.trim()) {
				processLine(buffer);
				buffer = "";
			}
			ended = true;
			maybeResolve();
		});
		stdin.on("error", () => {
			ended = true;
			maybeResolve();
		});
		stdin.resume();
	});
}
