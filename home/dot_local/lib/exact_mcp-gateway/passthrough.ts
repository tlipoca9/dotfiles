import {
	deleteStreamableHttpSession,
	findMatchingRpcMessage,
	postStreamableHttp,
	type JsonRpcMessage,
} from "./http-client.ts";
import {
	GatewayError,
	expandHome,
	isRecord,
	redactSecrets,
	redactValue,
	validateHttpUrl,
} from "./shared.ts";

const DISCOVER_PROTOCOL_VERSION = "2026-07-28";
const DEFAULT_PASSTHROUGH_TIMEOUT_MS = 30_000;

export interface PassthroughOptions {
	url: string;
	tokenFile: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	stdin?: NodeJS.ReadableStream;
	stdout?: NodeJS.WritableStream;
	stderr?: NodeJS.WritableStream;
	registerSignalHandlers?: boolean;
}

export async function runPassthroughBridge(
	options: PassthroughOptions,
): Promise<number> {
	const env = options.env ?? process.env;
	const url = validateHttpUrl(options.url, "passthrough");
	const tokenFile = expandHome(options.tokenFile, env);
	const timeoutMs = options.timeoutMs ?? DEFAULT_PASSTHROUGH_TIMEOUT_MS;
	const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin;
	const stdout: NodeJS.WritableStream = options.stdout ?? process.stdout;
	const stderr: NodeJS.WritableStream = options.stderr ?? process.stderr;
	const registerSignalHandlers = options.registerSignalHandlers ?? true;

	const secrets = new Set<string>();
	const redact = (text: unknown): string => redactSecrets(text, secrets);

	let sessionId: string | null = null;
	let negotiatedProtocolVersion: string | null = null;
	let cachedInitParams: Record<string, unknown> | null = null;
	let sawInitializedNotification = false;
	let reinitPromise: Promise<void> | null = null;
	let reinitSeq = 0;
	let teardownPromise: Promise<void> | null = null;

	const writeMessage = (message: unknown): void => {
		const safe = redactValue(message, secrets);
		stdout.write(`${JSON.stringify(safe)}\n`);
	};

	const logError = (detail: string): void => {
		stderr.write(`[mcp-gateway] ${redact(detail)}\n`);
	};

	const closeSessionOnce = (): Promise<void> => {
		if (teardownPromise) return teardownPromise;
		const currentSessionId = sessionId;
		sessionId = null;
		teardownPromise = deleteStreamableHttpSession({
			url,
			tokenFile,
			sessionId: currentSessionId,
			protocolVersion: negotiatedProtocolVersion,
			secrets,
			env,
		});
		return teardownPromise;
	};

	const replaySessionOnce = async (
		expiredSessionId: string | null,
	): Promise<void> => {
		if (cachedInitParams === null) {
			throw new GatewayError(
				"UPSTREAM_SESSION_EXPIRED",
				"Upstream session expired before any initialize request was cached; cannot replay session.",
				{ tripCircuit: false },
			);
		}
		if (
			expiredSessionId !== null &&
			sessionId !== null &&
			sessionId !== expiredSessionId
		) {
			return;
		}
		if (reinitPromise) {
			return reinitPromise;
		}

		const initParamsSnapshot = structuredClone(cachedInitParams);
		reinitPromise = (async () => {
			try {
				sessionId = null;
				const syntheticId = `__mcp_gateway_reinit_${++reinitSeq}`;
				const initRes = await postStreamableHttp({
					url,
					tokenFile,
					payload: {
						jsonrpc: "2.0",
						id: syntheticId,
						method: "initialize",
						params: initParamsSnapshot,
					},
					timeoutMs,
					sessionId: null,
					protocolVersion: null,
					isNotification: false,
					secrets,
					env,
				});

				const matched = findMatchingRpcMessage(initRes.messages, syntheticId);
				if (matched?.error) {
					const errMsg =
						typeof matched.error.message === "string"
							? matched.error.message
							: JSON.stringify(matched.error);
					throw new GatewayError(
						"UPSTREAM_RPC_ERROR",
						`Synthetic re-initialize failed: ${redact(errMsg)}`,
						{ tripCircuit: false },
					);
				}

				if (initRes.sessionId) {
					sessionId = initRes.sessionId;
				}
				if (
					matched &&
					isRecord(matched.result) &&
					typeof matched.result.protocolVersion === "string" &&
					matched.result.protocolVersion.trim() !== ""
				) {
					negotiatedProtocolVersion = matched.result.protocolVersion.trim();
				}

				if (sawInitializedNotification) {
					try {
						await postStreamableHttp({
							url,
							tokenFile,
							payload: {
								jsonrpc: "2.0",
								method: "notifications/initialized",
							},
							timeoutMs,
							sessionId,
							protocolVersion: negotiatedProtocolVersion,
							isNotification: true,
							secrets,
							env,
						});
					} catch {
						// Best-effort replayed notification; proceed with retried request.
					}
				}
			} finally {
				reinitPromise = null;
			}
		})();

		return reinitPromise;
	};

	const isHttp404Or410 = (err: unknown): boolean => {
		if (!(err instanceof GatewayError)) return false;
		const status = err.details?.status;
		return status === 404 || status === 410;
	};

	const forwardMessage = async (msg: Record<string, unknown>): Promise<void> => {
		const hasId =
			Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
		const isNotification = !hasId;
		const method = typeof msg.method === "string" ? msg.method : undefined;

		const isInitialize = method === "initialize" && hasId;
		const isInitializedNotification =
			method === "notifications/initialized" && isNotification;
		const isDiscover = method === "server/discover";

		const sendAttempt = async (allowReplay: boolean): Promise<void> => {
			// If a replay is already in flight for a non-initialize message, wait for it
			// so concurrent requests share the freshly established session.
			if (!isInitialize && reinitPromise) {
				await reinitPromise;
			}

			const usedSessionId = isInitialize ? null : sessionId;
			const requestProtocolVersion = isInitialize
				? null
				: isDiscover
					? DISCOVER_PROTOCOL_VERSION
					: negotiatedProtocolVersion;

			try {
				const res = await postStreamableHttp({
					url,
					tokenFile,
					payload: msg,
					timeoutMs,
					sessionId: usedSessionId,
					protocolVersion: requestProtocolVersion,
					isNotification,
					secrets,
					env,
				});

				if (res.sessionId) {
					sessionId = res.sessionId;
				}

				if (isInitializedNotification) {
					sawInitializedNotification = true;
				}

				if (isInitialize) {
					const matched = findMatchingRpcMessage(
						res.messages,
						msg.id as JsonRpcMessage["id"],
					);
					if (matched && !matched.error) {
						cachedInitParams = isRecord(msg.params)
							? structuredClone(msg.params)
							: {};
						sawInitializedNotification = false;
						if (
							isRecord(matched.result) &&
							typeof matched.result.protocolVersion === "string" &&
							matched.result.protocolVersion.trim() !== ""
						) {
							negotiatedProtocolVersion = matched.result.protocolVersion.trim();
						}
					}
				}

				for (const outMsg of res.messages) {
					writeMessage(outMsg);
				}

				// Fail closed if upstream returned only server notifications without an answer for this request id.
				if (
					!isNotification &&
					findMatchingRpcMessage(
						res.messages,
						msg.id as JsonRpcMessage["id"],
					) === null
				) {
					throw new GatewayError(
						"UPSTREAM_PROTOCOL_ERROR",
						"Upstream response stream ended without a matching JSON-RPC response.",
						{ tripCircuit: false },
					);
				}
			} catch (err) {
				if (
					allowReplay &&
					!isInitialize &&
					isHttp404Or410(err) &&
					cachedInitParams !== null
				) {
					await replaySessionOnce(usedSessionId);
					await sendAttempt(false);
					return;
				}
				throw err;
			}
		};

		try {
			await sendAttempt(true);
		} catch (err) {
			const detail = redact(err instanceof Error ? err.message : String(err));
			logError(`forward failed: ${detail}`);
			if (hasId) {
				writeMessage({
					jsonrpc: "2.0",
					id: msg.id,
					error: {
						code: -32000,
						message: detail,
					},
				});
			}
		}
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
			void closeSessionOnce().finally(() => resolve(code));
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
				logError("invalid JSON on stdin");
				writeMessage({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				});
				return;
			}
			if (!isRecord(parsed)) {
				writeMessage({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
				});
				return;
			}
			inFlight += 1;
			void forwardMessage(parsed).finally(() => {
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
