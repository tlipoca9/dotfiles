import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgsQueryError, redactSecrets } from "./shared.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_ZHIYAN_URL = "https://mcpgw.knot.woa.com/zhiyan/log";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 60_000;

const SESSION_EXPIRED_PATTERN =
	/(session[^a-z0-9]*(expired|invalid|not\s*found|missing|closed|terminated|unknown)|(expired|invalid|missing|unknown|terminated)[^a-z0-9]*session)/i;

function resolveConfig(env = process.env) {
	const homeDir = env.HOME || os.homedir();
	const rawTimeout = env.AGS_QUERY_TIMEOUT_MS;
	const parsedEnvTimeout =
		rawTimeout !== undefined && rawTimeout !== "" ? Number(rawTimeout) : NaN;
	const defaultTimeoutMs =
		Number.isFinite(parsedEnvTimeout) && parsedEnvTimeout > 0
			? Math.min(Math.floor(parsedEnvTimeout), MAX_TIMEOUT_MS)
			: DEFAULT_TIMEOUT_MS;

	const envAgsUrl =
		typeof env.AGS_QUERY_AGS_URL === "string" && env.AGS_QUERY_AGS_URL.trim()
			? env.AGS_QUERY_AGS_URL.trim()
			: null;
	const envZhiyanUrl =
		typeof env.AGS_QUERY_ZHIYAN_URL === "string" &&
		env.AGS_QUERY_ZHIYAN_URL.trim()
			? env.AGS_QUERY_ZHIYAN_URL.trim()
			: DEFAULT_ZHIYAN_URL;

	return {
		upstreams: {
			ags: {
				url: envAgsUrl,
				urlFile:
					env.AGS_QUERY_AGS_URL_FILE ||
					path.join(homeDir, ".config", "ags-data-query", "url"),
				tokenFile:
					env.AGS_QUERY_AGS_TOKEN_FILE ||
					path.join(homeDir, ".config", "ags-data-query", "token"),
			},
			zhiyan: {
				url: envZhiyanUrl,
				urlFile: null,
				tokenFile:
					env.AGS_QUERY_ZHIYAN_TOKEN_FILE ||
					path.join(homeDir, ".config", "taihu.txt"),
			},
		},
		cacheDir:
			env.AGS_QUERY_CACHE_DIR || path.join(homeDir, ".cache", "ags-query"),
		spillDir: env.AGS_QUERY_SPILL_DIR || "/tmp/ags-query",
		defaultTimeoutMs,
	};
}

function clampTimeoutMs(value, fallback = DEFAULT_TIMEOUT_MS) {
	if (value === undefined || value === null || value === "") {
		return fallback;
	}
	const num = Number(value);
	if (!Number.isFinite(num) || num <= 0) {
		throw new AgsQueryError(
			"INVALID_ARGS",
			`Invalid timeout_ms: ${String(value)}. Expected a positive number up to ${MAX_TIMEOUT_MS}.`,
			{ tripCircuit: false },
		);
	}
	return Math.min(Math.floor(num), MAX_TIMEOUT_MS);
}

function validateHttpUrl(candidate, source) {
	let parsed;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new AgsQueryError(
			"MISSING_UPSTREAM_URL",
			`Upstream "${source}" URL is not a valid HTTP(S) URL.`,
			{ details: { source }, tripCircuit: false },
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new AgsQueryError(
			"MISSING_UPSTREAM_URL",
			`Upstream "${source}" URL must use http:// or https://.`,
			{ details: { source }, tripCircuit: false },
		);
	}
	return candidate;
}

function parseSsePayloads(bodyText) {
	const normalized = bodyText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const blocks = normalized.split("\n\n");
	const messages = [];

	for (const block of blocks) {
		if (!block.trim()) continue;
		const dataLines = [];
		for (const line of block.split("\n")) {
			if (line.startsWith(":")) continue;
			if (line.startsWith("data:")) {
				const value = line.slice(5);
				dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
			}
		}
		if (dataLines.length === 0) continue;
		const payload = dataLines.join("\n").trim();
		if (!payload || payload === "[DONE]") continue;
		try {
			messages.push(JSON.parse(payload));
		} catch {
			// Ignore non-JSON SSE control frames.
		}
	}
	return messages;
}

function findMatchingRpcMessage(messages, requestId) {
	for (const msg of messages) {
		if (msg && typeof msg === "object" && msg.id === requestId) {
			return msg;
		}
	}
	// Fallback if server returned a single JSON-RPC error with id: null
	if (messages.length === 1 && messages[0] && typeof messages[0] === "object") {
		return messages[0];
	}
	return null;
}

function isSessionExpiredRpcError(errObj) {
	if (!errObj || typeof errObj !== "object") return false;
	const text = [
		typeof errObj.message === "string" ? errObj.message : "",
		typeof errObj.data === "string"
			? errObj.data
			: errObj.data
				? JSON.stringify(errObj.data)
				: "",
	].join(" ");
	return SESSION_EXPIRED_PATTERN.test(text);
}

export function createTransport({ env = process.env } = {}) {
	const config = resolveConfig(env);
	const secrets = new Set();
	let nextRpcId = 1;

	const states = {
		ags: {
			url: null,
			token: null,
			sessionId: null,
			initialized: false,
			instructions: "",
			serverInfo: null,
			initPromise: null,
		},
		zhiyan: {
			url: null,
			token: null,
			sessionId: null,
			initialized: false,
			instructions: "",
			serverInfo: null,
			initPromise: null,
		},
	};

	const redact = (text) => redactSecrets(text, secrets);

	function registerRawSecrets(raw) {
		if (typeof raw !== "string" || !raw) return;
		const trimmed = raw.trim();
		if (trimmed) secrets.add(trimmed);
		for (const line of raw.split(/\r?\n/)) {
			const part = line.trim();
			if (part) {
				secrets.add(part);
				const withoutBearer = part.replace(/^Bearer\s+/i, "").trim();
				if (withoutBearer) secrets.add(withoutBearer);
			}
		}
	}

	function loadUrl(source) {
		const upstream = config.upstreams[source];
		const state = states[source];
		if (!upstream || !state) {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Unknown upstream source: ${String(source)}`,
				{ tripCircuit: false },
			);
		}
		if (state.url !== null) {
			return state.url;
		}
		if (upstream.url) {
			state.url = validateHttpUrl(upstream.url, source);
			return state.url;
		}
		if (!upstream.urlFile) {
			throw new AgsQueryError(
				"MISSING_UPSTREAM_URL",
				`Upstream "${source}" URL is not configured. Set AGS_QUERY_AGS_URL or configure ~/.config/ags-data-query/url.`,
				{ details: { source }, tripCircuit: false },
			);
		}

		let raw;
		try {
			raw = readFileSync(upstream.urlFile, "utf8");
		} catch (err) {
			const code = err?.code ? ` (${err.code})` : "";
			throw new AgsQueryError(
				"MISSING_UPSTREAM_URL",
				`Upstream "${source}" URL is not configured: failed to read ${upstream.urlFile}${code}. Set AGS_QUERY_AGS_URL or deploy ~/.config/ags-data-query/url.`,
				{ details: { source }, tripCircuit: false },
			);
		}

		const withoutTrailingNewline = raw.replace(/\r?\n$/, "");
		if (withoutTrailingNewline.trim().length === 0) {
			throw new AgsQueryError(
				"MISSING_UPSTREAM_URL",
				`Upstream "${source}" URL file at ${upstream.urlFile} is empty.`,
				{ details: { source }, tripCircuit: false },
			);
		}
		if (/[\r\n\s]/.test(withoutTrailingNewline)) {
			throw new AgsQueryError(
				"MISSING_UPSTREAM_URL",
				`Upstream "${source}" URL file at ${upstream.urlFile} must contain a single-line URL without whitespace.`,
				{ details: { source }, tripCircuit: false },
			);
		}

		state.url = validateHttpUrl(withoutTrailingNewline, source);
		return state.url;
	}

	function loadToken(source) {
		const upstream = config.upstreams[source];
		const state = states[source];
		if (!upstream || !state) {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Unknown upstream source: ${String(source)}`,
				{ tripCircuit: false },
			);
		}
		if (state.token !== null) {
			return state.token;
		}

		let raw;
		try {
			raw = readFileSync(upstream.tokenFile, "utf8");
		} catch (err) {
			const code = err?.code ? ` (${err.code})` : "";
			throw new AgsQueryError(
				"CREDENTIAL_ERROR",
				`Failed to read credential file for upstream "${source}" at ${upstream.tokenFile}${code}.`,
				{ details: { source }, tripCircuit: false },
			);
		}

		registerRawSecrets(raw);

		// Allow a single optional trailing POSIX newline, reject any other newline/CR.
		const withoutTrailingNewline = raw.replace(/\r?\n$/, "");
		if (withoutTrailingNewline.trim().length === 0) {
			throw new AgsQueryError(
				"CREDENTIAL_ERROR",
				`Credential file for upstream "${source}" is empty.`,
				{ details: { source }, tripCircuit: false },
			);
		}
		if (/[\r\n]/.test(withoutTrailingNewline)) {
			throw new AgsQueryError(
				"CREDENTIAL_ERROR",
				`Credential file for upstream "${source}" must not contain newlines.`,
				{ details: { source }, tripCircuit: false },
			);
		}
		if (/^Bearer\s+/i.test(withoutTrailingNewline.trim())) {
			throw new AgsQueryError(
				"CREDENTIAL_ERROR",
				`Credential file for upstream "${source}" must contain a raw token without "Bearer " prefix.`,
				{ details: { source }, tripCircuit: false },
			);
		}
		if (/\s/.test(withoutTrailingNewline)) {
			throw new AgsQueryError(
				"CREDENTIAL_ERROR",
				`Credential file for upstream "${source}" must not contain whitespace.`,
				{ details: { source }, tripCircuit: false },
			);
		}

		state.token = withoutTrailingNewline;
		secrets.add(withoutTrailingNewline);
		return state.token;
	}

	async function postJsonRpc(
		source,
		payload,
		{ timeoutMs, includeSession = true, isNotification = false } = {},
	) {
		const state = states[source];
		const url = loadUrl(source);
		const token = loadToken(source);
		const effectiveTimeout = clampTimeoutMs(timeoutMs, config.defaultTimeoutMs);

		const headers = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${token}`,
			"MCP-Protocol-Version": PROTOCOL_VERSION,
		};
		if (includeSession && state.sessionId) {
			headers["Mcp-Session-Id"] = state.sessionId;
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), effectiveTimeout);

		let res;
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
			if (err?.name === "AbortError" || controller.signal.aborted) {
				throw new AgsQueryError(
					"UPSTREAM_TIMEOUT",
					`Upstream "${source}" request timed out after ${effectiveTimeout}ms.`,
					{
						details: { source, timeout_ms: effectiveTimeout },
						tripCircuit: true,
					},
				);
			}
			const safeMsg = redact(err instanceof Error ? err.message : String(err));
			throw new AgsQueryError(
				"UPSTREAM_NETWORK_ERROR",
				`Upstream "${source}" network error: ${safeMsg}`,
				{ details: { source }, tripCircuit: true },
			);
		} finally {
			clearTimeout(timer);
		}

		const responseSessionId = res.headers.get("mcp-session-id");
		const contentType = (res.headers.get("content-type") || "").toLowerCase();

		if (res.status === 404 || res.status === 410) {
			const safeBody = redact(bodyText.slice(0, 300));
			const err = new AgsQueryError(
				includeSession ? "UPSTREAM_SESSION_EXPIRED" : "UPSTREAM_HTTP_ERROR",
				`Upstream "${source}" returned HTTP ${res.status}: ${safeBody}`,
				{ details: { source, status: res.status }, tripCircuit: true },
			);
			if (includeSession) {
				err.sessionExpired = true;
			}
			throw err;
		}

		if (isNotification && (res.status === 202 || res.status === 204 || res.ok)) {
			return { sessionId: responseSessionId, rpc: null };
		}

		if (!res.ok) {
			// Some servers return HTTP 400 with a JSON-RPC session-expired error.
			if (bodyText.trim()) {
				try {
					const maybeJson = JSON.parse(bodyText);
					if (maybeJson?.error && isSessionExpiredRpcError(maybeJson.error)) {
						const err = new AgsQueryError(
							"UPSTREAM_SESSION_EXPIRED",
							`Upstream "${source}" session expired: ${redact(maybeJson.error.message)}`,
							{ details: { source, status: res.status }, tripCircuit: true },
						);
						err.sessionExpired = true;
						throw err;
					}
				} catch (inner) {
					if (inner instanceof AgsQueryError) throw inner;
				}
			}
			const safeBody = redact(bodyText.slice(0, 500));
			throw new AgsQueryError(
				"UPSTREAM_HTTP_ERROR",
				`Upstream "${source}" returned HTTP ${res.status}: ${safeBody}`,
				{ details: { source, status: res.status }, tripCircuit: true },
			);
		}

		if (isNotification) {
			return { sessionId: responseSessionId, rpc: null };
		}

		let rpc = null;
		if (contentType.includes("text/event-stream")) {
			const messages = parseSsePayloads(bodyText);
			rpc = findMatchingRpcMessage(messages, payload.id);
		} else {
			try {
				const parsed = JSON.parse(bodyText);
				rpc = Array.isArray(parsed)
					? findMatchingRpcMessage(parsed, payload.id)
					: parsed;
			} catch {
				// Some servers omit text/event-stream content-type even when returning SSE.
				const sseMessages = parseSsePayloads(bodyText);
				rpc = findMatchingRpcMessage(sseMessages, payload.id);
			}
		}

		if (!rpc || typeof rpc !== "object") {
			throw new AgsQueryError(
				"UPSTREAM_PROTOCOL_ERROR",
				`Upstream "${source}" returned an unparseable MCP response.`,
				{ details: { source }, tripCircuit: true },
			);
		}

		if (rpc.error) {
			const safeMessage = redact(
				rpc.error.message || JSON.stringify(rpc.error),
			);
			const err = new AgsQueryError(
				isSessionExpiredRpcError(rpc.error)
					? "UPSTREAM_SESSION_EXPIRED"
					: "UPSTREAM_RPC_ERROR",
				`Upstream "${source}" JSON-RPC error (${rpc.error.code ?? "unknown"}): ${safeMessage}`,
				{
					details: { source, rpc_code: rpc.error.code },
					tripCircuit: true,
				},
			);
			if (isSessionExpiredRpcError(rpc.error)) {
				err.sessionExpired = true;
			}
			throw err;
		}

		return { sessionId: responseSessionId, rpc };
	}

	function resetSession(source, expectedSessionId = null) {
		const state = states[source];
		if (
			expectedSessionId &&
			state.sessionId &&
			state.sessionId !== expectedSessionId
		) {
			return;
		}
		state.sessionId = null;
		state.initialized = false;
		state.initPromise = null;
	}

	async function ensureInitialized(source, { timeoutMs } = {}) {
		const state = states[source];
		if (!state) {
			throw new AgsQueryError(
				"INVALID_ARGS",
				`Unknown upstream source: ${String(source)}`,
				{ tripCircuit: false },
			);
		}
		if (state.initialized) {
			return state;
		}
		if (state.initPromise) {
			return state.initPromise;
		}

		state.initPromise = (async () => {
			try {
				const initId = nextRpcId++;
				const { sessionId, rpc } = await postJsonRpc(
					source,
					{
						jsonrpc: "2.0",
						id: initId,
						method: "initialize",
						params: {
							protocolVersion: PROTOCOL_VERSION,
							capabilities: {},
							clientInfo: { name: "ags-query", version: "0.1.0" },
						},
					},
					{ timeoutMs, includeSession: false },
				);

				if (sessionId) {
					state.sessionId = sessionId;
				}
				state.instructions =
					typeof rpc.result?.instructions === "string"
						? redact(rpc.result.instructions)
						: "";
				state.serverInfo = rpc.result?.serverInfo ?? null;
				state.initialized = true;

				// Best-effort initialized notification per MCP 2025-03-26.
				try {
					await postJsonRpc(
						source,
						{
							jsonrpc: "2.0",
							method: "notifications/initialized",
						},
						{ timeoutMs, includeSession: true, isNotification: true },
					);
				} catch {
					// Ignore non-fatal notification failure so main RPC can still proceed.
				}
				return state;
			} finally {
				state.initPromise = null;
			}
		})();

		return state.initPromise;
	}

	async function rpcCall(source, method, params = {}, { timeoutMs } = {}) {
		let attempt = 0;
		while (true) {
			await ensureInitialized(source, { timeoutMs });
			const usedSessionId = states[source].sessionId;
			const id = nextRpcId++;
			try {
				const { sessionId, rpc } = await postJsonRpc(
					source,
					{
						jsonrpc: "2.0",
						id,
						method,
						params,
					},
					{ timeoutMs, includeSession: true },
				);
				if (sessionId) {
					states[source].sessionId = sessionId;
				}
				return rpc.result;
			} catch (err) {
				if (err?.sessionExpired && attempt === 0) {
					attempt += 1;
					resetSession(source, usedSessionId);
					continue;
				}
				throw err;
			}
		}
	}

	return {
		config,
		redact,
		getSecrets() {
			return secrets;
		},
		async listTools(source, opts = {}) {
			const res = await rpcCall(source, "tools/list", {}, opts);
			return Array.isArray(res?.tools) ? res.tools : [];
		},
		async callTool(source, toolName, toolArgs = {}, opts = {}) {
			return rpcCall(
				source,
				"tools/call",
				{ name: toolName, arguments: toolArgs },
				opts,
			);
		},
		async listResources(source, opts = {}) {
			const res = await rpcCall(source, "resources/list", {}, opts);
			return Array.isArray(res?.resources) ? res.resources : [];
		},
		async readResource(source, uri, opts = {}) {
			return rpcCall(source, "resources/read", { uri }, opts);
		},
		async getInstructions(source, opts = {}) {
			const state = await ensureInitialized(source, opts);
			return state.instructions;
		},
	};
}
