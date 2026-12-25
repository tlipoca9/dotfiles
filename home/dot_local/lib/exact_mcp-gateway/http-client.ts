import {
	GatewayError,
	isRecord,
	parseSsePayloads,
	readAndValidateTokenFile,
	redactSecrets,
} from "./shared.ts";

export interface JsonRpcMessage {
	jsonrpc: "2.0";
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: {
		code?: number;
		message?: string;
		data?: unknown;
	};
}

export interface UpstreamToolDefinition {
	name: string;
	description?: string;
	inputSchema?: unknown;
}

export interface RawHttpExchangeResult {
	status: number;
	sessionId: string | null;
	messages: JsonRpcMessage[];
}

export interface StreamableHttpClientOptions {
	url: string;
	tokenFile: string;
	timeoutMs: number;
	protocolVersion: string;
	clientInfo: { name: string; version: string };
	secrets?: Set<string>;
	env?: NodeJS.ProcessEnv;
}

export interface LazyUpstreamClient {
	redact(text: unknown): string;
	getSecrets(): ReadonlySet<string>;
	listTools(opts?: { timeoutMs?: number }): Promise<UpstreamToolDefinition[]>;
	callTool(
		toolName: string,
		toolArgs?: Record<string, unknown>,
		opts?: { timeoutMs?: number },
	): Promise<unknown>;
	getInstructions(opts?: { timeoutMs?: number }): Promise<string>;
	close(): Promise<void>;
}

const SESSION_EXPIRED_PATTERN =
	/(session[^a-z0-9]*(expired|invalid|not\s*found|missing|closed|terminated|unknown)|(expired|invalid|missing|unknown|terminated)[^a-z0-9]*session)/i;

const SHUTDOWN_DELETE_TIMEOUT_MS = 2_000;

export function isSessionExpiredRpcError(errObj: unknown): boolean {
	if (!isRecord(errObj)) return false;
	const text = [
		typeof errObj.message === "string" ? errObj.message : "",
		typeof errObj.data === "string"
			? errObj.data
			: errObj.data !== undefined
				? JSON.stringify(errObj.data)
				: "",
	].join(" ");
	return SESSION_EXPIRED_PATTERN.test(text);
}

export function findMatchingRpcMessage(
	messages: JsonRpcMessage[],
	requestId: string | number | null | undefined,
): JsonRpcMessage | null {
	for (const msg of messages) {
		if (msg.id === requestId) {
			return msg;
		}
	}
	// Fallback only for a single JSON-RPC error frame with id: null (never match notifications).
	if (
		messages.length === 1 &&
		messages[0].id === null &&
		messages[0].error !== undefined
	) {
		return messages[0];
	}
	return null;
}

function normalizeParsedMessages(parsed: unknown): JsonRpcMessage[] {
	if (Array.isArray(parsed)) {
		return parsed.filter((item): item is JsonRpcMessage => isRecord(item)) as JsonRpcMessage[];
	}
	if (isRecord(parsed)) {
		return [parsed as unknown as JsonRpcMessage];
	}
	return [];
}

export async function postStreamableHttp(options: {
	url: string;
	tokenFile: string;
	payload: unknown;
	timeoutMs: number;
	sessionId?: string | null;
	protocolVersion?: string | null;
	isNotification?: boolean;
	secrets: Set<string>;
	env?: NodeJS.ProcessEnv;
}): Promise<RawHttpExchangeResult> {
	const {
		url,
		tokenFile,
		payload,
		timeoutMs,
		sessionId,
		protocolVersion,
		isNotification = false,
		secrets,
		env,
	} = options;

	const redact = (text: unknown): string => redactSecrets(text, secrets);
	const token = readAndValidateTokenFile(tokenFile, secrets, env);

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		Authorization: `Bearer ${token}`,
	};
	if (protocolVersion) {
		headers["MCP-Protocol-Version"] = protocolVersion;
	}
	if (sessionId) {
		headers["Mcp-Session-Id"] = sessionId;
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	let res: Response;
	let bodyText = "";
	try {
		res = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: controller.signal,
		});
		bodyText = await res.text();
	} catch (err) {
		if (
			(err instanceof Error && err.name === "AbortError") ||
			controller.signal.aborted
		) {
			throw new GatewayError(
				"UPSTREAM_TIMEOUT",
				`Upstream request timed out after ${timeoutMs}ms.`,
				{ details: { timeout_ms: timeoutMs }, tripCircuit: true },
			);
		}
		const safeMsg = redact(err instanceof Error ? err.message : String(err));
		throw new GatewayError(
			"UPSTREAM_NETWORK_ERROR",
			`Upstream network error: ${safeMsg}`,
			{ tripCircuit: true },
		);
	} finally {
		clearTimeout(timer);
	}

	const responseSessionId = res.headers.get("mcp-session-id");
	const contentType = (res.headers.get("content-type") || "").toLowerCase();

	if (res.status === 404 || res.status === 410) {
		const safeBody = redact(bodyText).slice(0, 300);
		const err = new GatewayError(
			sessionId ? "UPSTREAM_SESSION_EXPIRED" : "UPSTREAM_HTTP_ERROR",
			`Upstream returned HTTP ${res.status}: ${safeBody}`,
			{
				details: { status: res.status },
				tripCircuit: true,
				sessionExpired: Boolean(sessionId),
			},
		);
		throw err;
	}

	if (isNotification && (res.status === 202 || res.status === 204 || res.ok)) {
		if (res.status === 202 || res.status === 204 || bodyText.trim() === "") {
			return { status: res.status, sessionId: responseSessionId, messages: [] };
		}
	}

	if (!res.ok) {
		if (bodyText.trim()) {
			try {
				const maybeJson = JSON.parse(bodyText) as unknown;
				if (
					isRecord(maybeJson) &&
					isRecord(maybeJson.error) &&
					isSessionExpiredRpcError(maybeJson.error)
				) {
					throw new GatewayError(
						"UPSTREAM_SESSION_EXPIRED",
						`Upstream session expired: ${redact(maybeJson.error.message)}`,
						{
							details: { status: res.status },
							tripCircuit: true,
							sessionExpired: true,
						},
					);
				}
			} catch (inner) {
				if (inner instanceof GatewayError) throw inner;
			}
		}
		const safeBody = redact(bodyText).slice(0, 500);
		throw new GatewayError(
			"UPSTREAM_HTTP_ERROR",
			`Upstream returned HTTP ${res.status}: ${safeBody}`,
			{ details: { status: res.status }, tripCircuit: true },
		);
	}

	if (res.status === 202 || res.status === 204 || bodyText.trim() === "") {
		if (isNotification) {
			return { status: res.status, sessionId: responseSessionId, messages: [] };
		}
		throw new GatewayError(
			"UPSTREAM_PROTOCOL_ERROR",
			`Upstream returned empty response (HTTP ${res.status}) for a JSON-RPC request.`,
			{ details: { status: res.status }, tripCircuit: true },
		);
	}

	let messages: JsonRpcMessage[];
	if (contentType.includes("text/event-stream")) {
		messages = normalizeParsedMessages(parseSsePayloads(bodyText));
	} else {
		try {
			messages = normalizeParsedMessages(JSON.parse(bodyText) as unknown);
		} catch {
			messages = normalizeParsedMessages(parseSsePayloads(bodyText));
		}
	}

	if (!isNotification && messages.length === 0) {
		throw new GatewayError(
			"UPSTREAM_PROTOCOL_ERROR",
			"Upstream returned an unparseable MCP response.",
			{ tripCircuit: true },
		);
	}

	return {
		status: res.status,
		sessionId: responseSessionId,
		messages,
	};
}

export async function deleteStreamableHttpSession(options: {
	url: string;
	tokenFile: string;
	sessionId: string | null;
	protocolVersion?: string | null;
	secrets: Set<string>;
	env?: NodeJS.ProcessEnv;
}): Promise<void> {
	if (!options.sessionId) return;
	let token: string;
	try {
		token = readAndValidateTokenFile(
			options.tokenFile,
			options.secrets,
			options.env,
		);
	} catch {
		return;
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"Mcp-Session-Id": options.sessionId,
	};
	if (options.protocolVersion) {
		headers["MCP-Protocol-Version"] = options.protocolVersion;
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SHUTDOWN_DELETE_TIMEOUT_MS);
	try {
		await fetch(options.url, {
			method: "DELETE",
			headers,
			signal: controller.signal,
		});
	} catch {
		// Best-effort session teardown.
	} finally {
		clearTimeout(timer);
	}
}

export function createLazyUpstreamClient(
	options: StreamableHttpClientOptions,
): LazyUpstreamClient {
	const secrets = options.secrets ?? new Set<string>();
	const redact = (text: unknown): string => redactSecrets(text, secrets);

	let nextRpcId = 1;
	let sessionId: string | null = null;
	let sessionGeneration = 0;
	let negotiatedProtocolVersion = options.protocolVersion;
	let initialized = false;
	let instructions = "";
	let initPromise: Promise<void> | null = null;

	function resetSession(expectedGeneration: number): void {
		if (initPromise !== null || sessionGeneration !== expectedGeneration) {
			return;
		}
		sessionId = null;
		initialized = false;
	}

	async function postRpc(
		payload: JsonRpcMessage,
		opts: { timeoutMs?: number; includeSession: boolean; isNotification?: boolean },
	): Promise<{ sessionId: string | null; rpc: JsonRpcMessage | null }> {
		const effectiveTimeout = opts.timeoutMs ?? options.timeoutMs;
		const res = await postStreamableHttp({
			url: options.url,
			tokenFile: options.tokenFile,
			payload,
			timeoutMs: effectiveTimeout,
			sessionId: opts.includeSession ? sessionId : null,
			protocolVersion: negotiatedProtocolVersion,
			isNotification: opts.isNotification,
			secrets,
			env: options.env,
		});

		if (opts.isNotification) {
			return { sessionId: res.sessionId, rpc: null };
		}

		const rpc = findMatchingRpcMessage(res.messages, payload.id);
		if (!rpc) {
			throw new GatewayError(
				"UPSTREAM_PROTOCOL_ERROR",
				"Upstream returned an unparseable MCP response.",
				{ tripCircuit: true },
			);
		}

		if (rpc.error) {
			const safeMessage = redact(
				typeof rpc.error.message === "string"
					? rpc.error.message
					: JSON.stringify(rpc.error),
			);
			const sessionExpired = isSessionExpiredRpcError(rpc.error);
			throw new GatewayError(
				sessionExpired ? "UPSTREAM_SESSION_EXPIRED" : "UPSTREAM_RPC_ERROR",
				`Upstream JSON-RPC error (${rpc.error.code ?? "unknown"}): ${safeMessage}`,
				{
					details: { rpc_code: rpc.error.code },
					tripCircuit: true,
					sessionExpired,
				},
			);
		}

		return { sessionId: res.sessionId, rpc };
	}

	async function ensureInitialized(opts: { timeoutMs?: number } = {}): Promise<void> {
		if (initialized) return;
		if (initPromise) return initPromise;

		let currentInit: Promise<void> | null = null;
		currentInit = (async () => {
			try {
				const initId = nextRpcId++;
				const { sessionId: newSessionId, rpc } = await postRpc(
					{
						jsonrpc: "2.0",
						id: initId,
						method: "initialize",
						params: {
							protocolVersion: options.protocolVersion,
							capabilities: {},
							clientInfo: options.clientInfo,
						},
					},
					{ timeoutMs: opts.timeoutMs, includeSession: false },
				);

				if (newSessionId) {
					sessionId = newSessionId;
				}
				const initResult = isRecord(rpc?.result) ? rpc.result : null;
				if (
					initResult &&
					typeof initResult.protocolVersion === "string" &&
					initResult.protocolVersion.trim() !== ""
				) {
					negotiatedProtocolVersion = initResult.protocolVersion.trim();
				}
				instructions =
					initResult && typeof initResult.instructions === "string"
						? redact(initResult.instructions)
						: "";

				try {
					await postRpc(
						{
							jsonrpc: "2.0",
							method: "notifications/initialized",
						},
						{
							timeoutMs: opts.timeoutMs,
							includeSession: true,
							isNotification: true,
						},
					);
				} catch {
					// Ignore non-fatal notification failure so main RPC can proceed.
				}
				sessionGeneration += 1;
				initialized = true;
			} finally {
				if (initPromise === currentInit) {
					initPromise = null;
				}
			}
		})();

		initPromise = currentInit;
		return currentInit;
	}

	async function rpcCall(
		method: string,
		params: Record<string, unknown>,
		opts: { timeoutMs?: number } = {},
	): Promise<unknown> {
		let attempt = 0;
		while (true) {
			await ensureInitialized(opts);
			const usedGeneration = sessionGeneration;
			const id = nextRpcId++;
			try {
				const { sessionId: newSessionId, rpc } = await postRpc(
					{
						jsonrpc: "2.0",
						id,
						method,
						params,
					},
					{ timeoutMs: opts.timeoutMs, includeSession: true },
				);
				if (newSessionId) {
					sessionId = newSessionId;
				}
				return rpc?.result;
			} catch (err) {
				if (
					err instanceof GatewayError &&
					err.sessionExpired &&
					attempt === 0
				) {
					attempt += 1;
					resetSession(usedGeneration);
					continue;
				}
				throw err;
			}
		}
	}

	return {
		redact,
		getSecrets() {
			return secrets;
		},
		async listTools(opts = {}) {
			const res = await rpcCall("tools/list", {}, opts);
			if (!isRecord(res) || !Array.isArray(res.tools)) {
				return [];
			}
			const out: UpstreamToolDefinition[] = [];
			for (const entry of res.tools) {
				if (!isRecord(entry) || typeof entry.name !== "string") continue;
				const def: UpstreamToolDefinition = { name: entry.name };
				if (typeof entry.description === "string") {
					def.description = redact(entry.description);
				}
				if (entry.inputSchema !== undefined) {
					def.inputSchema = entry.inputSchema;
				}
				out.push(def);
			}
			return out;
		},
		async callTool(toolName, toolArgs = {}, opts = {}) {
			return rpcCall(
				"tools/call",
				{ name: toolName, arguments: toolArgs },
				opts,
			);
		},
		async getInstructions(opts = {}) {
			await ensureInitialized(opts);
			return instructions;
		},
		async close() {
			const current = sessionId;
			sessionId = null;
			initialized = false;
			await deleteStreamableHttpSession({
				url: options.url,
				tokenFile: options.tokenFile,
				sessionId: current,
				protocolVersion: negotiatedProtocolVersion,
				secrets,
				env: options.env,
			});
		},
	};
}
