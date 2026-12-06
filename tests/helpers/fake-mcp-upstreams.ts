import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BIN_PATH = path.resolve(
	__dirname,
	"../../home/dot_local/bin/executable_ags-query",
);

export const AGS_ALLOWED_TOOL_NAMES = [
	"list_data_sources",
	"search_tables",
	"describe_table",
	"list_table_partitions",
	"execute_sql",
	"execute_sql_multi_region",
	"list_log_sources",
	"describe_log_source",
	"search_logs",
	"query_log_histogram",
	"get_log_context",
	"describe_cls_log_source",
	"search_cls_logs",
	"query_cls_log_histogram",
	"get_cls_log_context",
	"describe_monitor_metrics",
	"query_app_resource_metrics",
	"query_app_status_metrics",
	"query_app_tool_metrics",
	"query_sandbox_resource_metrics",
	"query_cube_context",
	"query_cube_code",
] as const;

export const ZHIYAN_ALLOWED_TOOL_NAMES = [
	"SearchLog",
	"ExtractAndAggregate",
	"QueryClickhouse",
	"LogClassify",
	"EtlOperatorsParse",
	"GetProject",
	"GetApplicationList",
	"GetDataflowListByProjectId",
	"GetDataflowByProjectOrApp",
	"GetEsFields",
	"GetClickhouseFields",
	"QueryLogConfigInfo",
	"GetCurrentTimestamp",
	"GetGrafanaDatasource",
	"GetLogDiagnosisResult",
] as const;

export interface ToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface RecordedRequest {
	method: string;
	path: string;
	headers: Record<string, string | string[] | undefined>;
	sessionId: string | undefined;
	bodyText: string;
	body: Record<string, unknown> | null;
	rpcMethod: string | null;
}

export interface ToolCallDirective {
	content?: Array<{ type: string; text: string }>;
	text?: string;
	json?: unknown;
	isError?: boolean;
	httpStatus?: number;
	httpBody?: string;
	httpHeaders?: Record<string, string>;
	jsonRpcError?: { code: number; message: string; data?: unknown };
	delayMs?: number;
	responseMode?: "json" | "sse";
	ssePrefixEvents?: Array<Record<string, unknown>>;
}

export interface ResourceEntry {
	uri: string;
	name: string;
	description?: string;
	mimeType?: string;
	text: string;
}

export type SessionExpiryMode = "http404" | "http410" | "jsonrpc";

export function wrapLiveSearchLog(esBody: Record<string, unknown>): Record<string, unknown> {
	return {
		code: 0,
		data: [
			{
				_shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
				...esBody,
			},
		],
	};
}

export function wrapLiveMultiRegionSql(
	results: Array<{
		region: string;
		result: {
			columns?: string[];
			returned?: number;
			truncated?: boolean;
			execution_ms?: number;
			rows: Array<Record<string, unknown>>;
		};
	}>,
	failedRegions: Array<Record<string, unknown> | string> = [],
): Record<string, unknown> {
	return {
		data_complete: failedRegions.length === 0,
		failed_regions: failedRegions,
		results,
	};
}

export class FakeUpstreamController {
	readonly name: "ags" | "zhiyan";
	responseMode: "json" | "sse" = "json";
	instructions: string;
	tools: ToolDef[];
	resources: ResourceEntry[];
	expectedToken: string;
	requireValidSession = true;
	requests: RecordedRequest[] = [];
	issuedSessionIds: string[] = [];
	activeSessions = new Set<string>();
	nextExpiryQueue: SessionExpiryMode[] = [];
	onToolCall?: (
		tool: string,
		args: Record<string, unknown>,
		ctx: { request: RecordedRequest; sessionId: string | undefined },
	) => Promise<ToolCallDirective | undefined> | ToolCallDirective | undefined;
	onRawRequest?: (
		req: http.IncomingMessage,
		body: Record<string, unknown> | null,
		res: http.ServerResponse,
	) => Promise<boolean> | boolean;

	private sessionSeq = 0;

	constructor(name: "ags" | "zhiyan", expectedToken: string) {
		this.name = name;
		this.expectedToken = expectedToken;
		this.instructions =
			name === "ags"
				? "AGS data query read-only instructions: always verify region and table partitions."
				: "Zhiyan log instructions.";
		this.tools =
			name === "ags"
				? [
						...AGS_ALLOWED_TOOL_NAMES.map((toolName) => ({
							name: toolName,
							description: `AGS read-only tool ${toolName}`,
							inputSchema: {
								type: "object",
								properties: {
									region: { type: "string" },
									sql: { type: "string" },
								},
							},
						})),
						{
							name: "drop_table",
							description: "Dangerous write tool that must be filtered",
							inputSchema: { type: "object", properties: {} },
						},
					]
				: [
						...ZHIYAN_ALLOWED_TOOL_NAMES.map((toolName) => ({
							name: toolName,
							description: `Zhiyan read-only tool ${toolName}`,
							inputSchema: {
								type: "object",
								properties: {
									index_name_list: { type: "array", items: { type: "string" } },
								},
							},
						})),
						{
							name: "CreateDataflow",
							description: "Write tool: create dataflow (must be blocked)",
							inputSchema: { type: "object", properties: {} },
						},
						{
							name: "CreateLogDiagnosis",
							description: "Write tool: create log diagnosis (must be blocked)",
							inputSchema: { type: "object", properties: {} },
						},
					];
		this.resources =
			name === "ags"
				? [
						{
							uri: "skill://sandhub-db-schema",
							name: "SandHub DB Schema",
							description: "Schema and partition rules for SandHub tables",
							mimeType: "text/markdown",
							text: "# SandHub DB Schema\nUse uk_instance_id for point lookups.",
						},
						{
							uri: "skill://triage-playbook",
							name: "Triage Playbook",
							description: "Incident troubleshooting playbook",
							mimeType: "text/markdown",
							text: "# Triage Playbook\nCheck service_version first.",
						},
					]
				: [];
	}

	resetRequests(): void {
		this.requests = [];
	}

	expireNextCalls(mode: SessionExpiryMode, count = 1): void {
		for (let i = 0; i < count; i++) {
			this.nextExpiryQueue.push(mode);
		}
	}

	invalidateSessions(): void {
		this.activeSessions.clear();
	}

	private issueSessionId(): string {
		this.sessionSeq += 1;
		const sid = `${this.name}-session-${this.sessionSeq}`;
		this.issuedSessionIds.push(sid);
		this.activeSessions.add(sid);
		return sid;
	}

	private writeRpcResponse(
		res: http.ServerResponse,
		payload: Record<string, unknown>,
		options: {
			status?: number;
			sessionId?: string;
			mode?: "json" | "sse";
			ssePrefixEvents?: Array<Record<string, unknown>>;
			extraHeaders?: Record<string, string>;
		} = {},
	): void {
		const mode = options.mode ?? this.responseMode;
		const status = options.status ?? 200;
		const headers: Record<string, string> = {
			...(options.extraHeaders ?? {}),
		};
		if (options.sessionId) {
			headers["Mcp-Session-Id"] = options.sessionId;
		}
		if (mode === "sse") {
			headers["Content-Type"] = "text/event-stream; charset=utf-8";
			res.writeHead(status, headers);
			for (const prefix of options.ssePrefixEvents ?? []) {
				res.write(`event: message\ndata: ${JSON.stringify(prefix)}\n\n`);
			}
			res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
			res.end();
			return;
		}
		headers["Content-Type"] = "application/json; charset=utf-8";
		res.writeHead(status, headers);
		res.end(JSON.stringify(payload));
	}

	async handleHttp(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		bodyText: string,
	): Promise<void> {
		let parsed: Record<string, unknown> | null = null;
		if (bodyText.trim().length > 0) {
			try {
				parsed = JSON.parse(bodyText) as Record<string, unknown>;
			} catch {
				parsed = null;
			}
		}

		const sessionIdHeader = req.headers["mcp-session-id"];
		const sessionId = Array.isArray(sessionIdHeader)
			? sessionIdHeader[0]
			: sessionIdHeader;

		const record: RecordedRequest = {
			method: req.method ?? "GET",
			path: req.url ?? "/",
			headers: { ...req.headers },
			sessionId,
			bodyText,
			body: parsed,
			rpcMethod: typeof parsed?.method === "string" ? parsed.method : null,
		};
		this.requests.push(record);

		if (this.onRawRequest) {
			const handled = await this.onRawRequest(req, parsed, res);
			if (handled) return;
		}

		const auth = req.headers.authorization;
		if (this.expectedToken && auth !== `Bearer ${this.expectedToken}`) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}

		if (!parsed) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "invalid json" }));
			return;
		}

		const id = parsed.id;
		const rpcMethod = String(parsed.method ?? "");

		if (rpcMethod === "initialize") {
			const newSid = this.issueSessionId();
			this.writeRpcResponse(
				res,
				{
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: "2025-03-26",
						capabilities: {
							tools: {},
							resources: this.name === "ags" ? {} : undefined,
						},
						serverInfo: {
							name: `fake-${this.name}`,
							version: "1.0.0",
						},
						instructions: this.instructions,
					},
				},
				{ sessionId: newSid },
			);
			return;
		}

		if (rpcMethod === "notifications/initialized") {
			res.writeHead(202);
			res.end();
			return;
		}

		if (this.nextExpiryQueue.length > 0) {
			const expiryMode = this.nextExpiryQueue.shift()!;
			if (sessionId) {
				this.activeSessions.delete(sessionId);
			}
			if (expiryMode === "http404") {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "Session not found" }));
				return;
			}
			if (expiryMode === "http410") {
				res.writeHead(410, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "Session expired" }));
				return;
			}
			this.writeRpcResponse(res, {
				jsonrpc: "2.0",
				id,
				error: {
					code: -32001,
					message: "Session expired: please re-initialize",
				},
			});
			return;
		}

		if (
			this.requireValidSession &&
			(!sessionId || !this.activeSessions.has(sessionId))
		) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Invalid or expired Mcp-Session-Id" }));
			return;
		}

		if (rpcMethod === "tools/list") {
			this.writeRpcResponse(
				res,
				{
					jsonrpc: "2.0",
					id,
					result: { tools: this.tools },
				},
				{ sessionId },
			);
			return;
		}

		if (rpcMethod === "resources/list") {
			this.writeRpcResponse(
				res,
				{
					jsonrpc: "2.0",
					id,
					result: {
						resources: this.resources.map(({ text: _text, ...meta }) => meta),
					},
				},
				{ sessionId },
			);
			return;
		}

		if (rpcMethod === "resources/read") {
			const params = (parsed.params ?? {}) as { uri?: string };
			const found = this.resources.find((r) => r.uri === params.uri);
			if (!found) {
				this.writeRpcResponse(
					res,
					{
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: `Resource not found: ${params.uri}` },
					},
					{ sessionId },
				);
				return;
			}
			this.writeRpcResponse(
				res,
				{
					jsonrpc: "2.0",
					id,
					result: {
						contents: [
							{
								uri: found.uri,
								mimeType: found.mimeType ?? "text/plain",
								text: found.text,
							},
						],
					},
				},
				{ sessionId },
			);
			return;
		}

		if (rpcMethod === "tools/call") {
			const params = (parsed.params ?? {}) as {
				name?: string;
				arguments?: Record<string, unknown>;
			};
			const toolName = String(params.name ?? "");
			const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
			const directive = this.onToolCall
				? await this.onToolCall(toolName, toolArgs, {
						request: record,
						sessionId,
					})
				: undefined;

			if (directive?.delayMs && directive.delayMs > 0) {
				await new Promise((resolve) => setTimeout(resolve, directive.delayMs));
			}
			if (res.writableEnded || res.destroyed) return;

			if (directive?.httpStatus) {
				res.writeHead(directive.httpStatus, {
					"Content-Type": "application/json",
					...(directive.httpHeaders ?? {}),
				});
				res.end(
					directive.httpBody ?? JSON.stringify({ error: `HTTP ${directive.httpStatus}` }),
				);
				return;
			}

			if (directive?.jsonRpcError) {
				this.writeRpcResponse(
					res,
					{
						jsonrpc: "2.0",
						id,
						error: directive.jsonRpcError,
					},
					{
						sessionId,
						mode: directive.responseMode,
						ssePrefixEvents: directive.ssePrefixEvents,
					},
				);
				return;
			}

			let defaultJson: unknown = {
				upstream: this.name,
				tool: toolName,
				args: toolArgs,
			};
			if (!directive && this.name === "zhiyan") {
				if (toolName === "SearchLog") {
					defaultJson = wrapLiveSearchLog({
						hits: { total: { value: 0, relation: "eq" }, hits: [] },
					});
				} else if (toolName === "GetDataflowListByProjectId") {
					defaultJson = { dataflowName: [] };
				}
			}
			if (!directive && this.name === "ags") {
				if (toolName === "search_logs") {
					defaultJson = {
						source: toolArgs.source,
						from: toolArgs.from,
						to: toolArgs.to,
						...(toolArgs.region ? { region: toolArgs.region } : {}),
						...(toolArgs.region_group
							? { region_group: toolArgs.region_group }
							: {}),
						total: 0,
						logs: [],
					};
				} else if (toolName === "query_log_histogram") {
					defaultJson = {
						source: toolArgs.source,
						from: toolArgs.from,
						to: toolArgs.to,
						...(toolArgs.region ? { region: toolArgs.region } : {}),
						...(toolArgs.region_group
							? { region_group: toolArgs.region_group }
							: {}),
						total: 0,
						buckets: [],
					};
				} else if (toolName === "query_app_resource_metrics") {
					defaultJson = {
						app_ids: toolArgs.app_ids,
						regions: toolArgs.regions,
						start_date: toolArgs.start_date,
						end_date: toolArgs.end_date,
						metrics: [],
					};
				}
			}
			if (
				!directive &&
				this.name === "ags" &&
				toolName === "execute_sql_multi_region"
			) {
				const regions = Array.isArray(toolArgs.regions)
					? (toolArgs.regions as string[])
					: [];
				defaultJson = wrapLiveMultiRegionSql(
					regions.map((region) => ({
						region,
						result: {
							columns: ["ok"],
							returned: 1,
							truncated: false,
							execution_ms: 12,
							rows: [{ ok: 1 }],
						},
					})),
				);
			}
			if (
				!directive &&
				this.name === "ags" &&
				toolName === "execute_sql" &&
				typeof toolArgs.sql === "string"
			) {
				const rawSql = toolArgs.sql;
				if (/@@session\.time_zone/i.test(rawSql) && /NOW\(\)/i.test(rawSql)) {
					defaultJson = {
						columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
						returned: 1,
						truncated: false,
						execution_ms: 8,
						rows: [
							{
								sess_tz: "+08:00",
								sys_tz: "CST",
								db_now: "2026-12-06 12:00:00",
								utc_now: "2026-12-06 04:00:00",
							},
						],
					};
				} else if (/^\s*EXPLAIN\b/i.test(rawSql)) {
					defaultJson = {
						columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
						returned: 1,
						truncated: false,
						execution_ms: 35,
						rows: [
							{
								id: 1,
								select_type: "SIMPLE",
								table: null,
								type: null,
								key: null,
								rows: null,
								Extra: "No tables used",
							},
						],
					};
				}
			}

			const content =
				directive?.content ??
				(directive?.text !== undefined
					? [{ type: "text", text: directive.text }]
					: directive?.json !== undefined
						? [{ type: "text", text: JSON.stringify(directive.json) }]
						: [
								{
									type: "text",
									text: JSON.stringify(defaultJson),
								},
							]);

			this.writeRpcResponse(
				res,
				{
					jsonrpc: "2.0",
					id,
					result: {
						content,
						...(directive?.isError ? { isError: true } : {}),
					},
				},
				{
					sessionId,
					mode: directive?.responseMode,
					ssePrefixEvents: directive?.ssePrefixEvents,
				},
			);
			return;
		}

		this.writeRpcResponse(
			res,
			{
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${rpcMethod}` },
			},
			{ sessionId },
		);
	}
}

export interface FakeUpstreamsHarness {
	ags: FakeUpstreamController;
	zhiyan: FakeUpstreamController;
	agsUrl: string;
	zhiyanUrl: string;
	agsToken: string;
	zhiyanToken: string;
	agsTokenFile: string;
	zhiyanTokenFile: string;
	cacheDir: string;
	spillDir: string;
	tempDir: string;
	env: Record<string, string>;
	close: () => Promise<void>;
}

export async function startFakeUpstreams(): Promise<FakeUpstreamsHarness> {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), "ags-query-test-"));
	const agsToken = `ags-secret-${randomBytes(8).toString("hex")}`;
	const zhiyanToken = `zhiyan-secret-${randomBytes(8).toString("hex")}`;
	const agsTokenFile = path.join(tempDir, "ags.token");
	const zhiyanTokenFile = path.join(tempDir, "zhiyan.token");
	const cacheDir = path.join(tempDir, "cache");
	const spillDir = path.join(tempDir, "spill");

	writeFileSync(agsTokenFile, `${agsToken}\n`, { mode: 0o600 });
	chmodSync(agsTokenFile, 0o600);
	writeFileSync(zhiyanTokenFile, zhiyanToken, { mode: 0o600 });
	chmodSync(zhiyanTokenFile, 0o600);

	const ags = new FakeUpstreamController("ags", agsToken);
	const zhiyan = new FakeUpstreamController("zhiyan", zhiyanToken);

	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const bodyText = Buffer.concat(chunks).toString("utf8");
			const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
			const target =
				pathname === "/ags"
					? ags
					: pathname === "/zhiyan"
						? zhiyan
						: null;
			if (!target) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "unknown endpoint" }));
				return;
			}
			void target.handleHttp(req, res, bodyText).catch((err) => {
				if (!res.headersSent) {
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: String(err) }));
				}
			});
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to bind fake upstream server");
	}
	const baseUrl = `http://127.0.0.1:${address.port}`;
	const agsUrl = `${baseUrl}/ags`;
	const zhiyanUrl = `${baseUrl}/zhiyan`;

	const env: Record<string, string> = {
		AGS_QUERY_AGS_URL: agsUrl,
		AGS_QUERY_ZHIYAN_URL: zhiyanUrl,
		AGS_QUERY_AGS_TOKEN_FILE: agsTokenFile,
		AGS_QUERY_ZHIYAN_TOKEN_FILE: zhiyanTokenFile,
		AGS_QUERY_CACHE_DIR: cacheDir,
		AGS_QUERY_SPILL_DIR: spillDir,
		AGS_QUERY_TIMEOUT_MS: "5000",
	};

	return {
		ags,
		zhiyan,
		agsUrl,
		zhiyanUrl,
		agsToken,
		zhiyanToken,
		agsTokenFile,
		zhiyanTokenFile,
		cacheDir,
		spillDir,
		tempDir,
		env,
		async close() {
			await new Promise<void>((resolve, reject) => {
				server.close((err) => (err ? reject(err) : resolve()));
			});
			rmSync(tempDir, { recursive: true, force: true });
		},
	};
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: Record<string, unknown>;
	error?: { code: number; message: string; data?: unknown };
}

export interface McpClientHandle {
	request: (
		method: string,
		params?: Record<string, unknown>,
		id?: number,
	) => Promise<JsonRpcResponse>;
	notify: (method: string, params?: Record<string, unknown>) => void;
	initialize: () => Promise<JsonRpcResponse>;
	listTools: () => Promise<JsonRpcResponse>;
	callTool: (
		name: string,
		args?: Record<string, unknown>,
	) => Promise<JsonRpcResponse>;
	getStderr: () => string;
	close: () => Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		stderr: string;
		invalidStdoutLines: string[];
	}>;
}

export function spawnMcpClient(options: {
	args?: string[];
	env?: Record<string, string>;
} = {}): McpClientHandle {
	const child = spawn(BIN_PATH, options.args ?? [], {
		env: { ...process.env, ...(options.env ?? {}) },
		stdio: ["pipe", "pipe", "pipe"],
	});

	let nextId = 1;
	let stdoutBuf = "";
	let stderr = "";
	const invalidStdoutLines: string[] = [];
	const pending = new Map<
		number | string,
		{
			resolve: (msg: JsonRpcResponse) => void;
			reject: (err: Error) => void;
			timer: NodeJS.Timeout;
		}
	>();

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdoutBuf += chunk;
		while (true) {
			const idx = stdoutBuf.indexOf("\n");
			if (idx === -1) break;
			const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
			stdoutBuf = stdoutBuf.slice(idx + 1);
			if (!line.trim()) continue;
			try {
				const msg = JSON.parse(line) as JsonRpcResponse;
				if (msg.id !== undefined && msg.id !== null) {
					const entry = pending.get(msg.id);
					if (entry) {
						clearTimeout(entry.timer);
						pending.delete(msg.id);
						entry.resolve(msg);
					}
				}
			} catch {
				invalidStdoutLines.push(line);
			}
		}
	});

	let spawnError: Error | null = null;
	const exitPromise = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>((resolve) => {
		const rejectPending = (reason: string) => {
			for (const [, entry] of pending) {
				clearTimeout(entry.timer);
				entry.reject(new Error(reason));
			}
			pending.clear();
		};
		child.on("error", (err) => {
			spawnError = err;
			rejectPending(`MCP process failed to spawn: ${err.message}`);
			resolve({ code: -1, signal: null });
		});
		child.on("exit", (code, signal) => {
			rejectPending(
				`MCP process exited early (code=${code}, signal=${signal}): ${stderr}`,
			);
			resolve({ code, signal });
		});
	});

	const request = (
		method: string,
		params?: Record<string, unknown>,
		explicitId?: number,
	): Promise<JsonRpcResponse> => {
		const id = explicitId ?? nextId++;
		return new Promise<JsonRpcResponse>((resolve, reject) => {
			if (spawnError) {
				reject(spawnError);
				return;
			}
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`Timed out waiting for JSON-RPC response id=${id} (${method}); stderr=${stderr}`));
			}, 10_000);
			pending.set(id, { resolve, reject, timer });
			const frame: Record<string, unknown> = { jsonrpc: "2.0", id, method };
			if (params !== undefined) frame.params = params;
			child.stdin.write(`${JSON.stringify(frame)}\n`);
		});
	};

	const notify = (method: string, params?: Record<string, unknown>): void => {
		const frame: Record<string, unknown> = { jsonrpc: "2.0", method };
		if (params !== undefined) frame.params = params;
		child.stdin.write(`${JSON.stringify(frame)}\n`);
	};

	return {
		request,
		notify,
		initialize() {
			return request("initialize", {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "test-client", version: "1.0.0" },
			});
		},
		listTools() {
			return request("tools/list", {});
		},
		callTool(name, args = {}) {
			return request("tools/call", { name, arguments: args });
		},
		getStderr() {
			return stderr;
		},
		async close() {
			if (!child.stdin.destroyed) {
				child.stdin.end();
			}
			const { code, signal } = await Promise.race([
				exitPromise,
				new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
					(resolve) =>
						setTimeout(() => {
							child.kill("SIGKILL");
							resolve({ code: null, signal: "SIGKILL" });
						}, 3000),
				),
			]);
			return { code, signal, stderr, invalidStdoutLines };
		},
	};
}

export async function runCli(
	args: string[],
	options: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(BIN_PATH, args, {
			env: { ...process.env, ...(options.env ?? {}) },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (c: string) => {
			stdout += c;
		});
		child.stderr.on("data", (c: string) => {
			stderr += c;
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`CLI timed out after ${options.timeoutMs ?? 10_000}ms`));
		}, options.timeoutMs ?? 10_000);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}
