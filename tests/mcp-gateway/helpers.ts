import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http, {
	type IncomingHttpHeaders,
	type IncomingMessage,
	type Server,
} from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const GATEWAY_ENTRY = path.join(
	REPO_ROOT,
	"home/dot_local/lib/exact_mcp-gateway/main.ts",
);
export const GATEWAY_LAUNCHER = path.join(
	REPO_ROOT,
	"home/dot_local/bin/executable_mcp-gateway",
);

export type ExpiryMode = "http404" | "http410" | "jsonrpc";

export interface RecordedRequest {
	httpMethod: string;
	url: string;
	headers: IncomingHttpHeaders;
	sessionId: string | null;
	protocolVersion: string | null;
	rpcMethod: string | null;
	body: Record<string, unknown> | null;
}

export interface ToolCallDirective {
	json?: unknown;
	text?: string;
	isError?: boolean;
	httpStatus?: number;
	httpBody?: string;
	responseMode?: "json" | "sse";
	ssePrefixEvents?: Record<string, unknown>[];
	delayMs?: number;
	rpcError?: { code: number; message: string; data?: unknown };
}

export interface MockToolSpec {
	name: string;
	description: string;
	inputSchema?: Record<string, unknown>;
}

export interface MockUpstream {
	url: string;
	server: Server;
	requests: RecordedRequest[];
	issuedSessionIds: string[];
	deletedSessionIds: string[];
	instructions: string;
	protocolVersion: string;
	responseMode: "json" | "sse";
	initDelayMs: number;
	tools: MockToolSpec[];
	discoverPayload: Record<string, unknown>;
	onToolCall?: (
		tool: string,
		args: Record<string, unknown>,
		ctx: { request: IncomingMessage; body: Record<string, unknown> },
	) => ToolCallDirective | undefined;
	onRawRequest?: (
		req: IncomingMessage,
		body: Record<string, unknown> | null,
	) =>
		| {
				status?: number;
				headers?: Record<string, string>;
				body?: string;
				delayMs?: number;
		  }
		| undefined;
	expireNextCalls(mode: ExpiryMode, count?: number): void;
	close(): Promise<void>;
}

const DEFAULT_MOCK_TOOLS: MockToolSpec[] = [
	{
		name: "discover",
		description: "Discover available domains and documentation.",
		inputSchema: {
			type: "object",
			properties: { topic: { type: "string" } },
		},
	},
	{
		name: "get_instructions",
		description: "Fetch operational guide for a domain.",
		inputSchema: {
			type: "object",
			properties: { domain: { type: "string" } },
		},
	},
	{
		name: "load_skill",
		description: "Load reference skill content.",
		inputSchema: {
			type: "object",
			properties: { name: { type: "string" } },
		},
	},
	{
		name: "read_resource",
		description: "Read a named resource URI.",
		inputSchema: {
			type: "object",
			properties: { uri: { type: "string" } },
		},
	},
	{
		name: "db_execute_sql",
		description: "Run a read-only SQL query against a single region.",
		inputSchema: {
			type: "object",
			required: ["sql"],
			properties: {
				sql: { type: "string" },
				database: { type: "string" },
				region: { type: "string" },
				target: { type: "string" },
			},
		},
	},
	{
		name: "db_execute_sql_multi",
		description: "Run a read-only SQL query across multiple regions.",
		inputSchema: {
			type: "object",
			required: ["sql"],
			properties: {
				sql: { type: "string" },
				database: { type: "string" },
				regions: { type: "array", items: { type: "string" } },
				target: { type: "string" },
			},
		},
	},
	{
		name: "logs_search",
		description: "Search structured application logs.",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string" } },
		},
	},
	{
		name: "logs_histogram",
		description: "Aggregate log volume over time buckets.",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string" } },
		},
	},
	{
		name: "metrics_query",
		description: "Query time-series telemetry metrics.",
		inputSchema: {
			type: "object",
			properties: { metric: { type: "string" } },
		},
	},
];

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function encodeSse(messages: unknown[]): string {
	return messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join("");
}

export async function startMockUpstream(
	options: {
		instructions?: string;
		protocolVersion?: string;
		responseMode?: "json" | "sse";
		tools?: MockToolSpec[];
		expectedToken?: string;
	} = {},
): Promise<MockUpstream> {
	const requests: RecordedRequest[] = [];
	const issuedSessionIds: string[] = [];
	const deletedSessionIds: string[] = [];
	let expiryQueue: ExpiryMode[] = [];
	let sessionCounter = 0;

	const mock: MockUpstream = {
		url: "",
		server: null as unknown as Server,
		requests,
		issuedSessionIds,
		deletedSessionIds,
		instructions:
			options.instructions ??
			"Upstream operational instructions: query read-only analytics tables.",
		protocolVersion: options.protocolVersion ?? "2025-11-25",
		responseMode: options.responseMode ?? "json",
		initDelayMs: 0,
		tools: options.tools ? [...options.tools] : [...DEFAULT_MOCK_TOOLS],
		discoverPayload: {
			protocolVersion: "2026-07-28",
			serverInfo: { name: "mock-upstream", version: "1.0.0" },
			capabilities: { tools: {} },
		},
		expireNextCalls(mode: ExpiryMode, count = 1) {
			for (let i = 0; i < count; i++) {
				expiryQueue.push(mode);
			}
		},
		async close() {
			await new Promise<void>((resolve) => {
				mock.server.close(() => resolve());
			});
		},
	};

	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		const rawBody = Buffer.concat(chunks).toString("utf8");
		let body: Record<string, unknown> | null = null;
		if (rawBody.trim()) {
			try {
				body = JSON.parse(rawBody) as Record<string, unknown>;
			} catch {
				body = null;
			}
		}

		const headerSession =
			typeof req.headers["mcp-session-id"] === "string"
				? req.headers["mcp-session-id"]
				: null;
		const headerProto =
			typeof req.headers["mcp-protocol-version"] === "string"
				? req.headers["mcp-protocol-version"]
				: null;
		const rpcMethod =
			body && typeof body.method === "string" ? body.method : null;

		requests.push({
			httpMethod: req.method ?? "GET",
			url: req.url ?? "/",
			headers: req.headers,
			sessionId: headerSession,
			protocolVersion: headerProto,
			rpcMethod,
			body,
		});

		if (mock.onRawRequest) {
			const override = mock.onRawRequest(req, body);
			if (override) {
				if (override.delayMs) await sleep(override.delayMs);
				res.writeHead(override.status ?? 200, override.headers);
				res.end(override.body ?? "");
				return;
			}
		}

		if (req.method === "DELETE") {
			if (headerSession) {
				deletedSessionIds.push(headerSession);
			}
			res.writeHead(204);
			res.end();
			return;
		}

		if (options.expectedToken) {
			const auth = req.headers.authorization;
			if (auth !== `Bearer ${options.expectedToken}`) {
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
		}

		if (!body) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "invalid json" }));
			return;
		}

		const hasId = Object.prototype.hasOwnProperty.call(body, "id");
		const rpcId = body.id;

		if (rpcMethod === "initialize") {
			if (mock.initDelayMs > 0) {
				await sleep(mock.initDelayMs);
			}
			sessionCounter += 1;
			const newSession = `sess-${sessionCounter}-${randomBytes(2).toString("hex")}`;
			issuedSessionIds.push(newSession);
			const rpcResponse = {
				jsonrpc: "2.0",
				id: rpcId,
				result: {
					protocolVersion: mock.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "mock-upstream", version: "1.0.0" },
					instructions: mock.instructions,
				},
			};
			if (mock.responseMode === "sse") {
				res.writeHead(200, {
					"Content-Type": "text/event-stream",
					"Mcp-Session-Id": newSession,
				});
				res.end(encodeSse([rpcResponse]));
			} else {
				res.writeHead(200, {
					"Content-Type": "application/json",
					"Mcp-Session-Id": newSession,
				});
				res.end(JSON.stringify(rpcResponse));
			}
			return;
		}

		// Apply queued session expiry on non-initialize requests.
		if (expiryQueue.length > 0) {
			const nextExpiry = expiryQueue.shift()!;
			if (nextExpiry === "http404") {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "session not found" }));
				return;
			}
			if (nextExpiry === "http410") {
				res.writeHead(410, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "session expired" }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpcId ?? null,
					error: { code: -32001, message: "Session expired" },
				}),
			);
			return;
		}

		if (!hasId) {
			res.writeHead(202);
			res.end();
			return;
		}

		if (rpcMethod === "server/discover") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpcId,
					result: mock.discoverPayload,
				}),
			);
			return;
		}

		if (rpcMethod === "tools/list") {
			const rpcResponse = {
				jsonrpc: "2.0",
				id: rpcId,
				result: { tools: mock.tools },
			};
			if (mock.responseMode === "sse") {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end(encodeSse([rpcResponse]));
			} else {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(rpcResponse));
			}
			return;
		}

		if (rpcMethod === "tools/call") {
			const params = (body.params ?? {}) as Record<string, unknown>;
			const toolName = String(params.name ?? "");
			const toolArgs =
				params.arguments && typeof params.arguments === "object"
					? (params.arguments as Record<string, unknown>)
					: {};

			const directive = mock.onToolCall?.(toolName, toolArgs, {
				request: req,
				body,
			});

			if (directive?.delayMs) {
				await sleep(directive.delayMs);
			}
			if (directive?.httpStatus) {
				res.writeHead(directive.httpStatus, {
					"Content-Type": "application/json",
				});
				res.end(directive.httpBody ?? JSON.stringify({ error: "upstream error" }));
				return;
			}
			if (directive?.rpcError) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: rpcId,
						error: directive.rpcError,
					}),
				);
				return;
			}

			const payloadText =
				directive?.text !== undefined
					? directive.text
					: JSON.stringify(
							directive?.json !== undefined
								? directive.json
								: { tool: toolName, args: toolArgs },
						);

			const rpcResponse = {
				jsonrpc: "2.0",
				id: rpcId,
				result: {
					content: [{ type: "text", text: payloadText }],
					...(directive?.isError ? { isError: true } : {}),
				},
			};

			const mode = directive?.responseMode ?? mock.responseMode;
			if (mode === "sse") {
				const events = [
					...(directive?.ssePrefixEvents ?? []),
					rpcResponse,
				];
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end(encodeSse(events));
			} else {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(rpcResponse));
			}
			return;
		}

		if (rpcMethod === "ping") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: {} }));
			return;
		}

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: rpcId,
				error: { code: -32601, message: `Method not found: ${String(rpcMethod)}` },
			}),
		);
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const addr = server.address();
	if (!addr || typeof addr === "string") {
		throw new Error("Failed to bind mock HTTP server");
	}
	mock.server = server;
	mock.url = `http://127.0.0.1:${addr.port}/mcp`;
	return mock;
}

export interface TempWorkspace {
	dir: string;
	homeDir: string;
	tokenPath: string;
	tokenValue: string;
	spillDir: string;
	env: NodeJS.ProcessEnv;
	writeFile(relPath: string, content: string, mode?: number): string;
	writeConfig(configObj: unknown, fileName?: string): string;
	cleanup(): void;
}

export function createTempWorkspace(
	options: { tokenValue?: string } = {},
): TempWorkspace {
	const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-gateway-test-"));
	const homeDir = path.join(dir, "home");
	const spillDir = path.join(dir, "spill");
	const tokenValue =
		options.tokenValue ?? `tok-${randomBytes(8).toString("hex")}`;
	const tokenPath = path.join(homeDir, ".config", "test-gateway.token");

	const ensureAndWrite = (
		relPath: string,
		content: string,
		mode = 0o600,
	): string => {
		const fullPath = path.isAbsolute(relPath)
			? relPath
			: path.join(dir, relPath);
		mkdirSync(path.dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content, { encoding: "utf8", mode });
		chmodSync(fullPath, mode);
		return fullPath;
	};

	ensureAndWrite(tokenPath, `${tokenValue}\n`, 0o600);

	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: homeDir,
	};

	return {
		dir,
		homeDir,
		tokenPath,
		tokenValue,
		spillDir,
		env,
		writeFile: ensureAndWrite,
		writeConfig(configObj: unknown, fileName = "config.json") {
			return ensureAndWrite(
				fileName,
				JSON.stringify(configObj, null, 2),
				0o600,
			);
		},
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export interface RpcResponse {
	jsonrpc: "2.0";
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code?: number; message?: string; data?: unknown };
}

export interface GatewayClient {
	child: ChildProcessWithoutNullStreams;
	notifications: RpcResponse[];
	allMessages: RpcResponse[];
	invalidStdoutLines: string[];
	request(
		method: string,
		params?: Record<string, unknown>,
		id?: string | number,
	): Promise<RpcResponse>;
	notify(method: string, params?: Record<string, unknown>): void;
	sendRaw(line: string): void;
	initialize(params?: Record<string, unknown>): Promise<RpcResponse>;
	listTools(): Promise<RpcResponse>;
	callTool(name: string, args?: Record<string, unknown>): Promise<RpcResponse>;
	waitForExit(): Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		stderr: string;
		invalidStdoutLines: string[];
	}>;
	close(): Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		stderr: string;
		invalidStdoutLines: string[];
	}>;
}

export function spawnGatewayClient(
	args: string[],
	options: { env?: NodeJS.ProcessEnv; executable?: string } = {},
): GatewayClient {
	const executable = options.executable ?? process.execPath;
	const spawnArgs =
		executable === process.execPath ? [GATEWAY_ENTRY, ...args] : args;

	const child = spawn(executable, spawnArgs, {
		env: options.env ?? process.env,
		stdio: ["pipe", "pipe", "pipe"],
	});

	let nextId = 1;
	let stdoutBuf = "";
	let stderr = "";
	const invalidStdoutLines: string[] = [];
	const notifications: RpcResponse[] = [];
	const allMessages: RpcResponse[] = [];
	const pending = new Map<
		string | number,
		{ resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }
	>();

	const exitPromise = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		stderr: string;
		invalidStdoutLines: string[];
	}>((resolve) => {
		child.on("close", (code, signal) => {
			for (const [id, entry] of pending.entries()) {
				entry.reject(
					new Error(
						`Gateway exited (code=${String(code)}, signal=${String(signal)}) before answering id=${String(id)}; stderr=${stderr}`,
					),
				);
			}
			pending.clear();
			resolve({ code, signal, stderr, invalidStdoutLines });
		});
	});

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
			let parsed: RpcResponse;
			try {
				parsed = JSON.parse(line) as RpcResponse;
			} catch {
				invalidStdoutLines.push(line);
				continue;
			}
			allMessages.push(parsed);
			if (
				parsed.id !== undefined &&
				parsed.id !== null &&
				pending.has(parsed.id)
			) {
				const entry = pending.get(parsed.id)!;
				pending.delete(parsed.id);
				entry.resolve(parsed);
			} else if (parsed.method && parsed.id === undefined) {
				notifications.push(parsed);
			}
		}
	});

	const request = (
		method: string,
		params: Record<string, unknown> = {},
		explicitId?: string | number,
	): Promise<RpcResponse> => {
		const id = explicitId ?? nextId++;
		return new Promise<RpcResponse>((resolve, reject) => {
			pending.set(id, { resolve, reject });
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
			);
		});
	};

	const notify = (method: string, params?: Record<string, unknown>): void => {
		const frame: Record<string, unknown> = { jsonrpc: "2.0", method };
		if (params !== undefined) frame.params = params;
		child.stdin.write(`${JSON.stringify(frame)}\n`);
	};

	return {
		child,
		notifications,
		allMessages,
		invalidStdoutLines,
		request,
		notify,
		sendRaw(line: string) {
			child.stdin.write(`${line}\n`);
		},
		initialize(params = {}) {
			return request("initialize", {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "test-client", version: "1.0.0" },
				...params,
			});
		},
		listTools() {
			return request("tools/list", {});
		},
		callTool(name: string, toolArgs: Record<string, unknown> = {}) {
			return request("tools/call", { name, arguments: toolArgs });
		},
		waitForExit() {
			return exitPromise;
		},
		async close() {
			if (!child.stdin.writableEnded) {
				child.stdin.end();
			}
			return exitPromise;
		},
	};
}

export function parseToolText(res: RpcResponse): {
	parsed: Record<string, unknown>;
	text: string;
	isError: boolean;
} {
	if (res.error) {
		throw new Error(`Unexpected JSON-RPC error: ${JSON.stringify(res.error)}`);
	}
	const content = (res.result?.content ?? []) as Array<{
		type: string;
		text: string;
	}>;
	if (content.length === 0) {
		throw new Error("Expected non-empty MCP content");
	}
	const text = content[0].text;
	return {
		parsed: JSON.parse(text) as Record<string, unknown>,
		text,
		isError: Boolean(res.result?.isError),
	};
}
