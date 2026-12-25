import type { ResolvedGatewayConfig } from "./config.ts";
import {
	createLazyUpstreamClient,
	type LazyUpstreamClient,
	type UpstreamToolDefinition,
} from "./http-client.ts";
import { createPolicyEngine, type PolicyEngine } from "./policy.ts";
import {
	GatewayError,
	formatErrorPayload,
	isRecord,
	redactValue,
	unwrapUpstreamPayload,
} from "./shared.ts";
import { executeGuardedSql, stripBypassArgs } from "./sql-gate.ts";

const DISCOVERY_TIMEOUT_CAP_MS = 10_000;

const BUILTIN_TOOLS: readonly UpstreamToolDefinition[] = Object.freeze([
	{
		name: "list_tools",
		description:
			"Search upstream tools by prefix or substring filter (with optional inputSchema).",
		inputSchema: {
			type: "object",
			properties: {
				prefix: { type: "string", description: "Tool name prefix filter" },
				filter: {
					type: "string",
					description: "Case-insensitive substring filter on name/description",
				},
				include_schema: {
					type: "boolean",
					description: "Include tool inputSchema (default false)",
				},
				no_cache: { type: "boolean", description: "Bypass catalog cache" },
			},
		},
	},
	{
		name: "call_tool",
		description:
			"Invoke an upstream tool by name (SQL tools run through the EXPLAIN safety gate; >8KB outputs spill to disk).",
		inputSchema: {
			type: "object",
			required: ["tool"],
			properties: {
				tool: { type: "string", description: "Upstream tool name" },
				arguments: { type: "object", description: "Tool arguments" },
				no_cache: { type: "boolean", description: "Bypass response cache" },
			},
		},
	},
]);

export interface LazyServerOptions {
	config: ResolvedGatewayConfig;
	secrets?: Set<string>;
	env?: NodeJS.ProcessEnv;
	stdin?: NodeJS.ReadableStream;
	stdout?: NodeJS.WritableStream;
	registerSignalHandlers?: boolean;
	now?: () => number;
}

interface CatalogCacheEntry {
	tools: UpstreamToolDefinition[];
	expiresAt: number;
}

function buildGatewayInstructionLines(config: ResolvedGatewayConfig): string {
	const line1 =
		"Gateway tools: use `list_tools` (`prefix`, `filter`, `include_schema`) to discover upstream tools and `call_tool` to invoke them; responses >8KB compact to <=4KB and spill to disk.";
	const line2 = config.sqlGate
		? "SQL safety gate: guarded SQL tools run read-only `EXPLAIN` preflight (blocking full scans/high row counts with `table_indexes`), inject `MAX_EXECUTION_TIME`, and require plain DB-timezone datetimes (`YYYY-MM-DD HH:MM:SS`, no `Z`/offset); metadata verbs (`SHOW`, `DESCRIBE`, plain `EXPLAIN`) pass through directly."
		: "Gateway policy: responses are secret-redacted, deduplicated in memory (`no_cache: true` bypasses), and protected by a consecutive-failure circuit breaker.";
	return `${line1}\n${line2}`;
}

export async function runLazyGatewayServer(
	options: LazyServerOptions,
): Promise<number> {
	const {
		config,
		env = process.env,
		registerSignalHandlers = true,
		now = () => Date.now(),
	} = options;
	const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin;
	const stdout: NodeJS.WritableStream = options.stdout ?? process.stdout;

	const secrets = options.secrets ?? new Set<string>();
	const discoveryTimeoutMs = Math.min(
		DISCOVERY_TIMEOUT_CAP_MS,
		config.upstream.timeoutMs,
	);

	const upstream: LazyUpstreamClient = createLazyUpstreamClient({
		url: config.upstream.url,
		tokenFile: config.upstream.tokenFile,
		timeoutMs: config.upstream.timeoutMs,
		protocolVersion: config.upstream.protocolVersion,
		clientInfo: {
			name: config.server.name,
			version: config.server.version,
		},
		secrets,
		env,
	});

	const policy: PolicyEngine = createPolicyEngine({
		ttlMs: config.dedupTtlMs,
		failureThreshold: config.circuitBreakerThreshold,
		now,
	});

	let catalogCache: CatalogCacheEntry | null = null;
	let inFlightCatalog: Promise<UpstreamToolDefinition[]> | null = null;
	let teardownPromise: Promise<void> | null = null;

	const closeUpstreamOnce = (): Promise<void> => {
		if (teardownPromise) return teardownPromise;
		teardownPromise = upstream.close();
		return teardownPromise;
	};

	async function fetchUpstreamCatalog(opts: {
		noCache?: boolean;
		timeoutMs?: number;
	} = {}): Promise<{ cached: boolean; tools: UpstreamToolDefinition[] }> {
		const currentNow = now();
		if (
			!opts.noCache &&
			catalogCache !== null &&
			currentNow <= catalogCache.expiresAt
		) {
			return { cached: true, tools: catalogCache.tools };
		}

		if (!opts.noCache && inFlightCatalog) {
			const tools = await inFlightCatalog;
			return { cached: false, tools };
		}

		let fetchPromise: Promise<UpstreamToolDefinition[]> | null = null;
		fetchPromise = (async () => {
			try {
				const tools = await upstream.listTools({
					timeoutMs: opts.timeoutMs ?? config.upstream.timeoutMs,
				});
				catalogCache = {
					tools,
					expiresAt: now() + config.dedupTtlMs,
				};
				return tools;
			} finally {
				if (inFlightCatalog === fetchPromise) {
					inFlightCatalog = null;
				}
			}
		})();

		if (!opts.noCache) {
			inFlightCatalog = fetchPromise;
		}
		const tools = await fetchPromise;
		return { cached: false, tools };
	}

	async function buildExposedTools(): Promise<UpstreamToolDefinition[]> {
		if (config.passthroughTools.length === 0) {
			return [...BUILTIN_TOOLS];
		}
		try {
			const { tools: upstreamTools } = await fetchUpstreamCatalog({
				timeoutMs: discoveryTimeoutMs,
			});
			const byName = new Map<string, UpstreamToolDefinition>();
			for (const tool of upstreamTools) {
				byName.set(tool.name, tool);
			}
			const resolvedPassthrough: UpstreamToolDefinition[] = [];
			for (const name of config.passthroughTools) {
				const def = byName.get(name);
				if (def) {
					resolvedPassthrough.push({
						name: def.name,
						...(def.description !== undefined
							? { description: upstream.redact(def.description) }
							: {}),
						...(def.inputSchema !== undefined
							? { inputSchema: redactValue(def.inputSchema, upstream.getSecrets()) }
							: { inputSchema: { type: "object", properties: {} } }),
					});
				}
			}
			return [...resolvedPassthrough, ...BUILTIN_TOOLS];
		} catch {
			// Graceful fallback if upstream is temporarily offline during tools/list.
			return [...BUILTIN_TOOLS];
		}
	}

	async function handleListTools(
		rawArgs: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		if (rawArgs.prefix !== undefined && typeof rawArgs.prefix !== "string") {
			throw new GatewayError(
				"INVALID_ARGS",
				'Argument "prefix" must be a string.',
				{ tripCircuit: false },
			);
		}
		if (rawArgs.filter !== undefined && typeof rawArgs.filter !== "string") {
			throw new GatewayError(
				"INVALID_ARGS",
				'Argument "filter" must be a string.',
				{ tripCircuit: false },
			);
		}
		const prefix = typeof rawArgs.prefix === "string" ? rawArgs.prefix.trim() : "";
		const filter =
			typeof rawArgs.filter === "string"
				? rawArgs.filter.trim().toLowerCase()
				: "";
		const includeSchema = Boolean(rawArgs.include_schema);
		const noCache = Boolean(rawArgs.no_cache);

		const { cached, tools: allTools } = await fetchUpstreamCatalog({
			noCache,
			timeoutMs: config.upstream.timeoutMs,
		});

		const filtered: Array<Record<string, unknown>> = [];
		for (const tool of allTools) {
			if (prefix && !tool.name.startsWith(prefix)) continue;
			const desc = tool.description ?? "";
			if (filter) {
				const hay = `${tool.name} ${desc}`.toLowerCase();
				if (!hay.includes(filter)) continue;
			}
			const entry: Record<string, unknown> = {
				name: tool.name,
				description: upstream.redact(desc),
			};
			if (includeSchema && tool.inputSchema !== undefined) {
				entry.inputSchema = redactValue(tool.inputSchema, upstream.getSecrets());
			}
			filtered.push(entry);
		}

		const payload = {
			count: filtered.length,
			cached,
			tools: filtered,
		};
		const serialized = JSON.stringify(payload);
		if (Buffer.byteLength(serialized, "utf8") > config.spill.thresholdBytes) {
			return policy.compactCallToolResult({
				tool: "list_tools",
				rawText: serialized,
				parsed: payload,
				cached,
				spillDir: config.spill.dir,
				secrets: upstream.getSecrets(),
				thresholdBytes: config.spill.thresholdBytes,
				maxFiles: config.spill.maxFiles,
			});
		}
		return payload;
	}

	async function executeUpstreamTool(
		toolName: string,
		rawToolArgs: Record<string, unknown>,
		noCache: boolean,
	): Promise<Record<string, unknown>> {
		const isGuardedSql = Boolean(config.sqlGate?.allTools.has(toolName));
		let cleanArgs: Record<string, unknown> = { ...rawToolArgs };
		if (isGuardedSql) {
			cleanArgs = stripBypassArgs(cleanArgs);
		} else {
			delete cleanArgs.allow_full_scan;
			delete cleanArgs.allowFullScan;
		}

		const { cached, value } = await policy.executeWithGuard(
			{
				tool: toolName,
				args: cleanArgs,
				noCache,
			},
			async () => {
				const upstreamResult =
					isGuardedSql && config.sqlGate
						? await executeGuardedSql({
								upstream,
								policy,
								sqlGate: config.sqlGate,
								tool: toolName,
								args: cleanArgs,
								timeoutMs: config.upstream.timeoutMs,
							})
						: await upstream.callTool(toolName, cleanArgs, {
								timeoutMs: config.upstream.timeoutMs,
							});

				const { rawText, parsed } = unwrapUpstreamPayload(upstreamResult, {
					redact: upstream.redact,
					secrets: upstream.getSecrets(),
				});
				return policy.compactCallToolResult({
					tool: toolName,
					rawText,
					parsed,
					cached: false,
					spillDir: config.spill.dir,
					secrets: upstream.getSecrets(),
					thresholdBytes: config.spill.thresholdBytes,
					maxFiles: config.spill.maxFiles,
				});
			},
		);

		return { ...value, cached };
	}

	async function handleCallTool(
		rawArgs: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		if (typeof rawArgs.tool !== "string" || rawArgs.tool.trim().length === 0) {
			throw new GatewayError(
				"INVALID_ARGS",
				'Argument "tool" must be a non-empty string.',
				{ tripCircuit: false },
			);
		}
		const toolName = rawArgs.tool.trim();
		if (
			rawArgs.arguments !== undefined &&
			!isRecord(rawArgs.arguments)
		) {
			throw new GatewayError(
				"INVALID_ARGS",
				'Argument "arguments" must be a JSON object.',
				{ tripCircuit: false },
			);
		}
		const toolArgs: Record<string, unknown> = isRecord(rawArgs.arguments)
			? { ...rawArgs.arguments }
			: {};
		const noCache = Boolean(rawArgs.no_cache || toolArgs.no_cache);
		delete toolArgs.no_cache;

		return executeUpstreamTool(toolName, toolArgs, noCache);
	}

	const writeFrame = (frame: unknown): void => {
		stdout.write(`${JSON.stringify(redactValue(frame, upstream.getSecrets()))}\n`);
	};

	const handleMessage = async (msg: unknown): Promise<void> => {
		if (!isRecord(msg) || msg.jsonrpc !== "2.0") {
			writeFrame({
				jsonrpc: "2.0",
				id: isRecord(msg) ? (msg.id ?? null) : null,
				error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
			});
			return;
		}

		const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
		if (!hasId) {
			return;
		}

		const method = msg.method;

		if (method === "initialize") {
			const params = isRecord(msg.params) ? msg.params : {};
			const requestedVersion =
				typeof params.protocolVersion === "string" &&
				params.protocolVersion.trim() !== ""
					? params.protocolVersion.trim()
					: config.upstream.protocolVersion;

			let upstreamInstructions = "";
			try {
				upstreamInstructions = (
					await upstream.getInstructions({ timeoutMs: discoveryTimeoutMs })
				).trim();
			} catch {
				// Graceful fallback when upstream is unreachable at initialize.
			}

			const gatewayLines = buildGatewayInstructionLines(config);
			const instructions = upstreamInstructions
				? `${upstreamInstructions}\n\n${gatewayLines}`
				: gatewayLines;

			writeFrame({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: requestedVersion,
					capabilities: { tools: {} },
					serverInfo: {
						name: config.server.name,
						version: config.server.version,
					},
					instructions,
				},
			});
			return;
		}

		if (method === "ping") {
			writeFrame({ jsonrpc: "2.0", id: msg.id, result: {} });
			return;
		}

		if (method === "tools/list") {
			const tools = await buildExposedTools();
			writeFrame({
				jsonrpc: "2.0",
				id: msg.id,
				result: { tools },
			});
			return;
		}

		if (method === "tools/call") {
			const params = isRecord(msg.params) ? msg.params : {};
			const toolName = params.name;
			const toolArgs = isRecord(params.arguments) ? params.arguments : {};

			if (typeof toolName !== "string" || toolName.trim() === "") {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32602, message: "Missing tool name" },
				});
				return;
			}

			const isBuiltin = toolName === "list_tools" || toolName === "call_tool";
			const isPassthrough = config.passthroughToolSet.has(toolName);

			if (!isBuiltin && !isPassthrough) {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32602, message: `Unknown tool: ${toolName}` },
				});
				return;
			}

			try {
				let outcome: Record<string, unknown>;
				if (toolName === "list_tools") {
					outcome = await handleListTools(toolArgs);
				} else if (toolName === "call_tool") {
					outcome = await handleCallTool(toolArgs);
				} else {
					outcome = await executeUpstreamTool(toolName, toolArgs, false);
				}

				const text = JSON.stringify(redactValue(outcome, upstream.getSecrets()));
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [{ type: "text", text }],
					},
				});
			} catch (err) {
				const payload = formatErrorPayload(err, upstream.getSecrets());
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [{ type: "text", text: JSON.stringify(payload) }],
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

	return new Promise<number>((resolve) => {
		let buffer = "";
		let inFlight = 0;
		let ended = false;
		let finished = false;

		const cleanupSignals = (): void => {
			if (!registerSignalHandlers) return;
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
		};

		const detachStdin = (): void => {
			stdin.off("data", onData);
			stdin.off("end", onEnd);
			stdin.off("error", onError);
			stdin.pause();
			if ("unref" in stdin && typeof stdin.unref === "function") {
				(stdin as NodeJS.ReadableStream & { unref: () => void }).unref();
			}
		};

		const finish = (code: number): void => {
			if (finished) return;
			finished = true;
			cleanupSignals();
			detachStdin();
			void closeUpstreamOnce().finally(() => resolve(code));
		};

		const onSignal = (): void => {
			finish(0);
		};

		if (registerSignalHandlers) {
			process.on("SIGINT", onSignal);
			process.on("SIGTERM", onSignal);
		}

		const maybeResolve = (): void => {
			if (ended && inFlight === 0) {
				finish(0);
			}
		};

		const processLine = (rawLine: string): void => {
			const line = rawLine.replace(/\r$/, "").trim();
			if (!line) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line) as unknown;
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
					const payload = formatErrorPayload(err, upstream.getSecrets());
					writeFrame({
						jsonrpc: "2.0",
						id: isRecord(parsed) ? (parsed.id ?? null) : null,
						error: {
							code: -32603,
							message: String(payload.error.message ?? "Internal error"),
						},
					});
				})
				.finally(() => {
					inFlight -= 1;
					maybeResolve();
				});
		};

		const onData = (chunk: string | Buffer): void => {
			buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			while (true) {
				const idx = buffer.indexOf("\n");
				if (idx === -1) break;
				const line = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 1);
				processLine(line);
			}
		};

		const onEnd = (): void => {
			if (buffer.trim()) {
				processLine(buffer);
				buffer = "";
			}
			ended = true;
			maybeResolve();
		};

		const onError = (): void => {
			ended = true;
			maybeResolve();
		};

		stdin.setEncoding("utf8");
		stdin.on("data", onData);
		stdin.on("end", onEnd);
		stdin.on("error", onError);
		stdin.resume();
	});
}
