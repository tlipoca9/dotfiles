import { AgsQueryError, redactValue } from "./shared.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = Object.freeze({
	name: "ags-query",
	version: "0.1.0",
});

const SERVER_INSTRUCTIONS = [
	"Read-only gateway to AGS data query (`ags`) and Zhiyan ES (`zhiyan`). Outputs compact to <=4KB with full JSON spilled to /tmp/ags-query/.",
	"- Start broad triage with `snapshot` (modes: create-drop, latency-cpu, gateway-502, trace-id); line 1 prints running `service_version`.",
	"- `_log` vs `_trace` (`zhiyan_search`): in `_log`, `elapsed` is a string (ns); never sort `elapsed:desc`. In `_trace` (`index_type: \"trace\"`), `duration` is numeric (ns) and supports ES `sum`, `percentiles`, and `sort: [{\"duration\":{\"order\":\"desc\"}}]`. Name nanosecond aggs with a `_ns` suffix (e.g. `sum_dur_ns`, `p99_ns`) for automatic ms/s formatting, and filter by `serviceName` or `attributes.value` before nested aggs to avoid ES timeouts.",
	"- CLS routing (`call_tool` on `ags`): `query_log_histogram` and `search_logs` require `region_group` (domestic or overseas) alongside single-region `region` for `agr*`/`sandcred*`; `cq` has no CLS delivery, so query Zhiyan directly.",
	"- SQL (`call_tool` `execute_sql*`): pass cloud regions (e.g. `ap-shanghai`) and plain DB-timezone datetimes (`'YYYY-MM-DD HH:MM:SS'`, no `Z`/`+08:00`). `SELECT`/`WITH` runs an `EXPLAIN` safety gate (returning `table_indexes` on block); read-only metadata verbs (`SHOW TABLE STATUS`, `SHOW CREATE TABLE`, `SHOW INDEX`, `DESCRIBE`, `EXPLAIN`) pass through directly.",
].join("\n");

const COMPACT_TOOLS = Object.freeze([
	{
		name: "snapshot",
		description:
			"Concurrent AGS + Zhiyan incident snapshot (<=4KB summary + spill file).",
		inputSchema: {
			type: "object",
			required: ["mode"],
			properties: {
				mode: {
					type: "string",
					enum: ["create-drop", "latency-cpu", "gateway-502", "trace-id"],
					description: "Incident view",
				},
				region: {
					type: "string",
					description: "Region or group (default domestic)",
				},
				last: { type: "string", description: "Lookback (default 30m)" },
				around: { type: "string", description: "Center timestamp" },
				window_min: {
					type: "number",
					exclusiveMinimum: 0,
					description: "Half-window min (default 15)",
				},
				start_time: { type: "string", description: "Window start" },
				end_time: { type: "string", description: "Window end" },
				app_id: { type: "string", description: "App ID" },
				tool_id: { type: "string", description: "Tool ID" },
				instance_id: { type: "string", description: "Instance ID" },
				request_id: { type: "string", description: "Request ID" },
				trace_id: { type: "string", description: "Trace ID" },
				service_name: {
					type: "string",
					description: "Service (default sandhub)",
				},
				no_cache: { type: "boolean", description: "Skip cache" },
			},
		},
	},
	{
		name: "zhiyan_search",
		description:
			"Zhiyan ES search/aggs with 12-region map, 0-hit probe, and <=4KB compaction.",
		inputSchema: {
			type: "object",
			properties: {
				region: { type: "string", description: "Region or group" },
				index_type: {
					type: "string",
					enum: ["log", "trace"],
					description: "Index type (default log)",
				},
				index_name_list: {
					type: "array",
					items: { type: "string" },
					description: "ES index names",
				},
				query: { type: "string", description: "Lucene query" },
				json_content: { type: "string", description: "ES DSL JSON" },
				service_name: { type: "string", description: "Service name" },
				source: { type: "string", description: "Chongqing log source" },
				last: { type: "string", description: "Lookback (default 30m)" },
				around: { type: "string", description: "Center timestamp" },
				window_min: {
					type: "number",
					exclusiveMinimum: 0,
					description: "Half-window min (default 15)",
				},
				start_time: { type: "string", description: "Window start" },
				end_time: { type: "string", description: "Window end" },
				size: {
					type: "integer",
					minimum: 0,
					description: "Hits (default 20, 0 for aggs)",
				},
				raw_json: { type: "boolean", description: "Return raw JSON" },
				no_cache: { type: "boolean", description: "Skip cache" },
			},
		},
	},
	{
		name: "list_tools",
		description: "List allowlisted read-only tools from ags and/or zhiyan.",
		inputSchema: {
			type: "object",
			properties: {
				source: {
					type: "string",
					enum: ["ags", "zhiyan", "all"],
					description: "Source (default all)",
				},
				filter: { type: "string", description: "Substring filter" },
				include_schema: { type: "boolean", description: "Include schemas" },
				no_cache: { type: "boolean", description: "Skip cache" },
			},
		},
	},
	{
		name: "call_tool",
		description:
			"Call allowlisted read-only upstream tool (SQL EXPLAIN-guarded; >8KB spilled).",
		inputSchema: {
			type: "object",
			required: ["source", "tool"],
			properties: {
				source: {
					type: "string",
					enum: ["ags", "zhiyan"],
					description: "Upstream source",
				},
				tool: { type: "string", description: "Allowlisted tool name" },
				arguments: { type: "object", description: "Tool arguments" },
				timeout_ms: {
					type: "integer",
					minimum: 1,
					maximum: 60000,
					description: "Timeout ms (default 30000)",
				},
				no_cache: { type: "boolean", description: "Skip cache" },
			},
		},
	},
	{
		name: "read_resource",
		description: "Read ags skill:// docs, 'instructions', or 'list'.",
		inputSchema: {
			type: "object",
			properties: {
				uri: {
					type: "string",
					description: "skill:// URI, 'instructions', or 'list'",
				},
				no_cache: { type: "boolean", description: "Skip cache" },
			},
		},
	},
]);

function formatErrorPayload(err, secrets) {
	if (err instanceof AgsQueryError) {
		return redactValue(err.toPayload(), secrets);
	}
	return redactValue(
		{
			ok: false,
			error: {
				code: "INTERNAL_ERROR",
				message: err instanceof Error ? err.message : String(err),
			},
		},
		secrets,
	);
}

export async function runMcpStdioServer({
	dispatchTool,
	redact = (s) => String(s ?? ""),
	getSecrets = () => [],
	stdin = process.stdin,
	stdout = process.stdout,
}) {
	const writeFrame = (frame) => {
		stdout.write(`${JSON.stringify(frame)}\n`);
	};

	const handleMessage = async (msg) => {
		if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
			writeFrame({
				jsonrpc: "2.0",
				id: msg?.id ?? null,
				error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
			});
			return;
		}

		const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
		const method = msg.method;

		// Notifications do not receive responses.
		if (!hasId) {
			return;
		}

		if (method === "initialize") {
			const requestedVersion =
				typeof msg.params?.protocolVersion === "string"
					? msg.params.protocolVersion
					: PROTOCOL_VERSION;
			writeFrame({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: requestedVersion,
					capabilities: { tools: {} },
					serverInfo: SERVER_INFO,
					instructions: SERVER_INSTRUCTIONS,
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
				result: { tools: COMPACT_TOOLS },
			});
			return;
		}

		if (method === "tools/call") {
			const toolName = msg.params?.name;
			const toolArgs =
				msg.params?.arguments && typeof msg.params.arguments === "object"
					? msg.params.arguments
					: {};
			if (typeof toolName !== "string" || !toolName) {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32602, message: "Missing tool name" },
				});
				return;
			}
			const known = COMPACT_TOOLS.some((t) => t.name === toolName);
			if (!known) {
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32602, message: `Unknown tool: ${toolName}` },
				});
				return;
			}

			try {
				const outcome = await dispatchTool(toolName, toolArgs, { mode: "mcp" });
				const secrets = getSecrets();
				const text =
					typeof outcome === "string"
						? redact(outcome)
						: typeof outcome?.rawText === "string"
							? redact(outcome.rawText)
							: JSON.stringify(redactValue(outcome, secrets));
				const isError = Boolean(
					typeof outcome === "object" && outcome !== null && outcome.isError,
				);
				writeFrame({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [{ type: "text", text }],
						...(isError ? { isError: true } : {}),
					},
				});
			} catch (err) {
				const payload = formatErrorPayload(err, getSecrets());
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

	return new Promise((resolve) => {
		let buffer = "";
		let inFlight = 0;
		let ended = false;

		const maybeResolve = () => {
			if (ended && inFlight === 0) {
				resolve(0);
			}
		};

		const processLine = (rawLine) => {
			const line = rawLine.replace(/\r$/, "").trim();
			if (!line) return;
			let parsed;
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
				.catch((err) => {
					const payload = formatErrorPayload(err, getSecrets());
					writeFrame({
						jsonrpc: "2.0",
						id: parsed?.id ?? null,
						error: {
							code: -32603,
							message: payload.error.message,
						},
					});
				})
				.finally(() => {
					inFlight -= 1;
					maybeResolve();
				});
		};

		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => {
			buffer += chunk;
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
