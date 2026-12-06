import { runMcpStdioServer } from "./mcp.mjs";
import {
	assertToolAllowed,
	createPolicyEngine,
	filterAllowedTools,
} from "./policy.mjs";
import {
	AgsQueryError,
	redactValue,
	unwrapUpstreamPayload,
} from "./shared.mjs";
import { handleSnapshot } from "./snapshot.mjs";
import { executeGuardedSql, stripBypassArgs } from "./sql-gate.mjs";
import { createTransport } from "./transport.mjs";
import { handleZhiyanSearch } from "./zhiyan.mjs";

const USAGE = `Usage: ags-query [command] [options]

Modes:
  ags-query | ags-query --mcp          Start Compact Stdio MCP server (5 tools)
  ags-query list-tools [options]       List allowlisted read-only tools
  ags-query call <src> <tool> [json]   Call an allowlisted read-only upstream tool
  ags-query read-resource [uri]        Read ags skill:// docs, 'instructions', or 'list'
  ags-query sql <sql> [options]        Run guarded read-only SQL (CLI supports --allow-full-scan)
  ags-query zhiyan [options]           Search/aggregate Zhiyan ES logs
  ags-query snapshot <mode> [options]  Run concurrent AGS + Zhiyan incident snapshot
`;

function parseJsonArg(raw, label) {
	if (raw === undefined || raw === null || raw === "") return {};
	try {
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("expected JSON object");
		}
		return parsed;
	} catch (err) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid JSON for ${label}: ${err instanceof Error ? err.message : String(err)}`,
			{ tripCircuit: false },
		);
	}
}

function parseNumberFlag(raw, name) {
	const num = Number(raw);
	if (!Number.isFinite(num)) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Flag --${name} expects a number, got "${String(raw)}".`,
			{ tripCircuit: false },
		);
	}
	return num;
}

function parseCliTokens(tokens, booleanFlags = new Set()) {
	const positionals = [];
	const flags = {};
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i];
		if (tok === "--") {
			positionals.push(...tokens.slice(i + 1));
			break;
		}
		if (/^--[a-zA-Z0-9][a-zA-Z0-9-]*(?:=[\s\S]*)?$/.test(tok)) {
			const eqIdx = tok.indexOf("=");
			if (eqIdx !== -1) {
				const key = tok.slice(2, eqIdx);
				const val = tok.slice(eqIdx + 1);
				flags[key] = booleanFlags.has(key) ? val !== "false" : val;
				i += 1;
				continue;
			}
			const key = tok.slice(2);
			if (booleanFlags.has(key)) {
				flags[key] = true;
				i += 1;
				continue;
			}
			if (i + 1 >= tokens.length) {
				throw new AgsQueryError(
					"INVALID_ARGS",
					`Flag --${key} requires a value.`,
					{ tripCircuit: false },
				);
			}
			flags[key] = tokens[i + 1];
			i += 2;
			continue;
		}
		positionals.push(tok);
		i += 1;
	}
	return { positionals, flags };
}

function parseListFlag(raw, label = "list") {
	if (!raw) return undefined;
	const trimmed = String(raw).trim();
	if (trimmed.startsWith("[")) {
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch (err) {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Invalid JSON array for --${label}: ${err instanceof Error ? err.message : String(err)}`,
				{ tripCircuit: false },
			);
		}
		if (!Array.isArray(parsed)) {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Flag --${label} must be a JSON array or comma-separated list.`,
				{ tripCircuit: false },
			);
		}
		return parsed.map(String);
	}
	return trimmed
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

function formatErrorForOutput(err, secrets) {
	if (err instanceof AgsQueryError) {
		return JSON.stringify(redactValue(err.toPayload(), secrets));
	}
	return JSON.stringify(
		redactValue(
			{
				ok: false,
				error: {
					code: "INTERNAL_ERROR",
					message: err instanceof Error ? err.message : String(err),
				},
			},
			secrets,
		),
	);
}

function createGateway({ env = process.env } = {}) {
	const transport = createTransport({ env });
	const policy = createPolicyEngine();

	async function handleListTools(args = {}) {
		const source = args.source ?? "all";
		if (source !== "ags" && source !== "zhiyan" && source !== "all") {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Invalid source "${String(source)}". Expected "ags", "zhiyan", or "all".`,
				{ tripCircuit: false },
			);
		}
		const filter = typeof args.filter === "string" ? args.filter : "";
		const includeSchema = Boolean(args.include_schema);
		const timeoutMs = args.timeout_ms;
		const noCache = Boolean(args.no_cache);

		const { cached, value } = await policy.executeWithGuard(
			{
				source,
				tool: "list_tools",
				args: { source, filter, include_schema: includeSchema },
				noCache,
			},
			async () => {
				const sources = source === "all" ? ["ags", "zhiyan"] : [source];
				const settled = await Promise.allSettled(
					sources.map(async (src) => {
						const raw = await transport.listTools(src, { timeoutMs });
						return {
							source: src,
							tools: filterAllowedTools(src, raw, { filter, includeSchema }),
						};
					}),
				);

				const tools = [];
				const errors = {};
				for (let i = 0; i < sources.length; i++) {
					const src = sources[i];
					const outcome = settled[i];
					if (outcome.status === "fulfilled") {
						tools.push(...outcome.value.tools);
					} else {
						const err = outcome.reason;
						if (sources.length === 1) {
							throw err;
						}
						errors[src] = transport.redact(
							err instanceof Error ? err.message : String(err),
						);
					}
				}

				if (
					tools.length === 0 &&
					Object.keys(errors).length === sources.length
				) {
					const firstFailure = settled.find((s) => s.status === "rejected");
					throw firstFailure.reason;
				}

				const result = {
					source,
					count: tools.length,
					cached: false,
					tools,
				};
				if (Object.keys(errors).length > 0) {
					result.errors = errors;
				}
				return result;
			},
		);

		return { ...value, cached };
	}

	async function handleCallTool(
		args = {},
		{ mode = "mcp", allowFullScan = false, maxExecutionTimeMs } = {},
	) {
		const source = args.source;
		const tool = args.tool;
		assertToolAllowed(source, tool);

		const isGuardedSql =
			source === "ags" &&
			(tool === "execute_sql" || tool === "execute_sql_multi_region");
		let rawToolArgs =
			args.arguments && typeof args.arguments === "object"
				? { ...args.arguments }
				: {};
		const noCache = Boolean(args.no_cache || rawToolArgs.no_cache);
		delete rawToolArgs.no_cache;
		if (isGuardedSql) {
			rawToolArgs = stripBypassArgs(rawToolArgs);
		} else if (mode === "mcp") {
			delete rawToolArgs.allow_full_scan;
			delete rawToolArgs.allowFullScan;
		}

		const timeoutMs = args.timeout_ms;
		const { cached, value } = await policy.executeWithGuard(
			{
				source,
				tool,
				args: rawToolArgs,
				noCache,
			},
			async () => {
				let upstreamResult;
				if (isGuardedSql) {
					upstreamResult = await executeGuardedSql({
						transport,
						policy,
						tool,
						args: rawToolArgs,
						mode,
						allowFullScan: mode === "cli" ? Boolean(allowFullScan) : false,
						maxExecutionTimeMs:
							mode === "cli" ? maxExecutionTimeMs : undefined,
						timeoutMs,
					});
				} else {
					upstreamResult = await transport.callTool(source, tool, rawToolArgs, {
						timeoutMs,
					});
				}

				const { rawText, parsed } = unwrapUpstreamPayload(upstreamResult, {
					redact: transport.redact,
					secrets: transport.getSecrets(),
				});
				return policy.compactCallToolResult({
					source,
					tool,
					rawText,
					parsed,
					cached: false,
					spillDir: transport.config.spillDir,
					secrets: transport.getSecrets(),
				});
			},
		);

		return { ...value, cached };
	}

	async function handleReadResource(args = {}) {
		const uri = typeof args.uri === "string" ? args.uri.trim() : "";
		const normalizedUri = uri || "list";
		const timeoutMs = args.timeout_ms;
		const noCache = Boolean(args.no_cache);

		const { cached, value } = await policy.executeWithGuard(
			{
				source: "ags",
				tool: "read_resource",
				args: { uri: normalizedUri },
				noCache,
			},
			async () => {
				if (normalizedUri === "list") {
					const resources = await transport.listResources("ags", { timeoutMs });
					return {
						source: "ags",
						uri: "list",
						cached: false,
						resources,
					};
				}

				if (normalizedUri === "instructions") {
					const instructions = await transport.getInstructions("ags", {
						timeoutMs,
					});
					return {
						source: "ags",
						uri: "instructions",
						cached: false,
						text: transport.redact(instructions),
					};
				}

				const res = await transport.readResource("ags", normalizedUri, {
					timeoutMs,
				});
				const contents = Array.isArray(res?.contents)
					? res.contents.map((item) => ({
							...item,
							...(typeof item?.text === "string"
								? { text: transport.redact(item.text) }
								: {}),
						}))
					: [];
				const text = contents
					.filter((c) => typeof c.text === "string")
					.map((c) => c.text)
					.join("\n");

				return {
					source: "ags",
					uri: normalizedUri,
					cached: false,
					text,
					contents,
				};
			},
		);

		return { ...value, cached };
	}

	async function dispatchTool(toolName, args = {}, options = { mode: "mcp" }) {
		if (toolName === "list_tools") {
			return handleListTools(args);
		}
		if (toolName === "call_tool") {
			return handleCallTool(args, options);
		}
		if (toolName === "read_resource") {
			return handleReadResource(args);
		}
		if (toolName === "zhiyan_search") {
			return handleZhiyanSearch({ transport, policy, args });
		}
		if (toolName === "snapshot") {
			return handleSnapshot({ transport, policy, args });
		}
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Unknown tool: ${String(toolName)}`,
			{ tripCircuit: false },
		);
	}

	return {
		transport,
		policy,
		dispatchTool,
	};
}

async function runCliSubcommand(
	argv,
	{ gateway, stdout = process.stdout, stderr = process.stderr },
) {
	const [subcommand, ...rest] = argv;

	if (subcommand === "-h" || subcommand === "--help" || subcommand === "help") {
		stdout.write(USAGE);
		return 0;
	}

	try {
		let outcome;
		if (subcommand === "list-tools") {
			const { flags } = parseCliTokens(
				rest,
				new Set(["include-schema", "no-cache"]),
			);
			outcome = await gateway.dispatchTool(
				"list_tools",
				{
					source: flags.source ?? "all",
					filter: flags.filter,
					include_schema: Boolean(flags["include-schema"]),
					no_cache: Boolean(flags["no-cache"]),
					...(flags["timeout-ms"] !== undefined
						? { timeout_ms: parseNumberFlag(flags["timeout-ms"], "timeout-ms") }
						: {}),
				},
				{ mode: "cli" },
			);
		} else if (subcommand === "call") {
			const { positionals, flags } = parseCliTokens(
				rest,
				new Set(["no-cache"]),
			);
			const source = flags.source ?? positionals[0];
			const tool = flags.tool ?? positionals[1];
			const rawArgsJson =
				flags.args ?? flags.arguments ?? positionals[2] ?? undefined;
			outcome = await gateway.dispatchTool(
				"call_tool",
				{
					source,
					tool,
					arguments: parseJsonArg(rawArgsJson, "arguments"),
					no_cache: Boolean(flags["no-cache"]),
					...(flags["timeout-ms"] !== undefined
						? { timeout_ms: parseNumberFlag(flags["timeout-ms"], "timeout-ms") }
						: {}),
				},
				{ mode: "cli" },
			);
		} else if (subcommand === "read-resource") {
			const { positionals, flags } = parseCliTokens(
				rest,
				new Set(["no-cache"]),
			);
			const uri = flags.uri ?? positionals[0] ?? "list";
			outcome = await gateway.dispatchTool(
				"read_resource",
				{
					uri,
					no_cache: Boolean(flags["no-cache"]),
					...(flags["timeout-ms"] !== undefined
						? { timeout_ms: parseNumberFlag(flags["timeout-ms"], "timeout-ms") }
						: {}),
				},
				{ mode: "cli" },
			);
		} else if (subcommand === "sql") {
			const { positionals, flags } = parseCliTokens(
				rest,
				new Set(["allow-full-scan", "multi-region", "no-cache"]),
			);
			const sql = flags.sql ?? positionals[0];
			if (!sql) {
				throw new AgsQueryError(
					"INVALID_ARGS",
					"Missing SQL statement. Usage: ags-query sql \"<SQL>\" --database <db> --region <region>",
					{ tripCircuit: false },
				);
			}
			const isMultiRegion = Boolean(flags["multi-region"] || flags.regions);
			const sqlArgs = { sql };
			if (flags.database || flags.db) {
				sqlArgs.database = flags.database ?? flags.db;
			}
			if (flags.region) {
				sqlArgs.region = flags.region;
			}
			if (flags.regions) {
				sqlArgs.regions = parseListFlag(flags.regions, "regions");
			}
			if (flags.limit !== undefined) {
				sqlArgs.limit = parseNumberFlag(flags.limit, "limit");
			}
			const maxExecRaw =
				flags["max-execution-time-ms"] ?? flags["max-execution-time"];
			outcome = await gateway.dispatchTool(
				"call_tool",
				{
					source: "ags",
					tool: isMultiRegion ? "execute_sql_multi_region" : "execute_sql",
					arguments: sqlArgs,
					no_cache: Boolean(flags["no-cache"]),
					...(flags["timeout-ms"] !== undefined
						? { timeout_ms: parseNumberFlag(flags["timeout-ms"], "timeout-ms") }
						: {}),
				},
				{
					mode: "cli",
					allowFullScan: Boolean(flags["allow-full-scan"]),
					...(maxExecRaw !== undefined
						? {
								maxExecutionTimeMs: parseNumberFlag(
									maxExecRaw,
									"max-execution-time-ms",
								),
							}
						: {}),
				},
			);
		} else if (subcommand === "zhiyan") {
			const { flags } = parseCliTokens(
				rest,
				new Set(["raw-json", "no-cache"]),
			);
			const zhiyanArgs = {};
			if (flags.region) zhiyanArgs.region = flags.region;
			if (flags["index-type"]) zhiyanArgs.index_type = flags["index-type"];
			const idxRaw = flags["index-name-list"] ?? flags.index;
			if (idxRaw) zhiyanArgs.index_name_list = parseListFlag(idxRaw, "index-name-list");
			if (flags.query) zhiyanArgs.query = flags.query;
			if (flags["json-content"]) zhiyanArgs.json_content = flags["json-content"];
			if (flags["service-name"] ?? flags.service) {
				zhiyanArgs.service_name = flags["service-name"] ?? flags.service;
			}
			if (flags.source) zhiyanArgs.source = flags.source;
			if (flags.last) zhiyanArgs.last = flags.last;
			if (flags.around) zhiyanArgs.around = flags.around;
			if (flags["window-min"] !== undefined) {
				zhiyanArgs.window_min = parseNumberFlag(
					flags["window-min"],
					"window-min",
				);
			}
			if (flags["start-time"]) zhiyanArgs.start_time = flags["start-time"];
			if (flags["end-time"]) zhiyanArgs.end_time = flags["end-time"];
			if (flags.size !== undefined) {
				zhiyanArgs.size = parseNumberFlag(flags.size, "size");
			}
			if (flags["raw-json"] !== undefined) {
				zhiyanArgs.raw_json = Boolean(flags["raw-json"]);
			}
			if (flags["no-cache"]) zhiyanArgs.no_cache = true;
			if (flags["timeout-ms"] !== undefined) {
				zhiyanArgs.timeout_ms = parseNumberFlag(
					flags["timeout-ms"],
					"timeout-ms",
				);
			}
			outcome = await gateway.dispatchTool("zhiyan_search", zhiyanArgs, {
				mode: "cli",
			});
		} else if (subcommand === "snapshot") {
			const { positionals, flags } = parseCliTokens(
				rest,
				new Set(["no-cache"]),
			);
			const snapshotArgs = {};
			const mode = flags.mode ?? positionals[0];
			if (mode) snapshotArgs.mode = mode;
			if (flags.region) snapshotArgs.region = flags.region;
			if (flags.last) snapshotArgs.last = flags.last;
			if (flags.around) snapshotArgs.around = flags.around;
			if (flags["window-min"] !== undefined) {
				snapshotArgs.window_min = parseNumberFlag(
					flags["window-min"],
					"window-min",
				);
			}
			if (flags["start-time"]) snapshotArgs.start_time = flags["start-time"];
			if (flags["end-time"]) snapshotArgs.end_time = flags["end-time"];
			if (flags["app-id"]) snapshotArgs.app_id = flags["app-id"];
			if (flags["tool-id"]) snapshotArgs.tool_id = flags["tool-id"];
			if (flags["instance-id"]) snapshotArgs.instance_id = flags["instance-id"];
			if (flags["request-id"]) snapshotArgs.request_id = flags["request-id"];
			if (flags["trace-id"]) snapshotArgs.trace_id = flags["trace-id"];
			if (flags["service-name"] ?? flags.service) {
				snapshotArgs.service_name = flags["service-name"] ?? flags.service;
			}
			if (flags["no-cache"]) snapshotArgs.no_cache = true;
			if (flags["timeout-ms"] !== undefined) {
				snapshotArgs.timeout_ms = parseNumberFlag(
					flags["timeout-ms"],
					"timeout-ms",
				);
			}
			outcome = await gateway.dispatchTool("snapshot", snapshotArgs, {
				mode: "cli",
			});
		} else {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Unknown command: ${subcommand}. Run "ags-query --help" for usage.`,
				{ tripCircuit: false },
			);
		}

		const secrets = gateway.transport.getSecrets();
		const text =
			typeof outcome === "string"
				? gateway.transport.redact(outcome)
				: typeof outcome?.rawText === "string"
					? gateway.transport.redact(outcome.rawText)
					: JSON.stringify(redactValue(outcome, secrets));
		const isError = Boolean(
			typeof outcome === "object" && outcome !== null && outcome.isError,
		);
		if (isError) {
			stderr.write(`${text}\n`);
			return 1;
		}
		stdout.write(`${text}\n`);
		return 0;
	} catch (err) {
		stderr.write(
			`${formatErrorForOutput(err, gateway.transport.getSecrets())}\n`,
		);
		return 1;
	}
}

export async function runMain(argv, { env = process.env } = {}) {
	const gateway = createGateway({ env });
	if (argv.length === 0 || argv[0] === "--mcp") {
		return runMcpStdioServer({
			dispatchTool: gateway.dispatchTool,
			redact: gateway.transport.redact,
			getSecrets: gateway.transport.getSecrets,
		});
	}
	return runCliSubcommand(argv, { gateway });
}
