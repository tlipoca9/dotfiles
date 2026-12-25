import assert from "node:assert/strict";
import test from "node:test";

import {
	createTempWorkspace,
	spawnGatewayClient,
	startMockUpstream,
} from "./helpers.ts";

test("Passthrough mode: Streamable HTTP JSON & SSE, negotiated protocol version, token rotation, and DELETE teardown", async (t) => {
	await t.test(
		"forwards JSON and SSE (with prefix notifications), tracks negotiated MCP-Protocol-Version, reloads rotated ~/ token, and sends HTTP DELETE on shutdown",
		async () => {
			const ws = createTempWorkspace({ tokenValue: "tok-alpha-001" });
			const upstream = await startMockUpstream({
				protocolVersion: "2025-11-25",
				responseMode: "json",
			});

			upstream.onToolCall = (tool, args) => {
				if (args.sse === true) {
					return {
						responseMode: "sse",
						ssePrefixEvents: [
							{
								jsonrpc: "2.0",
								method: "notifications/progress",
								params: { progress: 50, total: 100 },
							},
						],
						json: { ok: true, tool, mode: "sse" },
					};
				}
				return { json: { ok: true, tool, args } };
			};

			const client = spawnGatewayClient(
				[
					"--passthrough",
					"--url",
					upstream.url,
					"--token-file",
					"~/.config/test-gateway.token",
				],
				{ env: ws.env },
			);

			try {
				const initRes = await client.initialize({
					protocolVersion: "2025-03-26",
				});
				assert.equal(initRes.error, undefined);
				assert.equal(initRes.result?.protocolVersion, "2025-11-25");

				client.notify("notifications/initialized");

				const listRes = await client.listTools();
				assert.equal(listRes.error, undefined);
				assert.ok(Array.isArray(listRes.result?.tools));

				// Verify negotiated protocol version and Mcp-Session-Id were sent on tools/list.
				const listReq = upstream.requests.find(
					(r) => r.rpcMethod === "tools/list",
				);
				assert.equal(listReq?.protocolVersion, "2025-11-25");
				assert.equal(listReq?.sessionId, upstream.issuedSessionIds[0]);
				assert.equal(listReq?.headers.authorization, "Bearer tok-alpha-001");

				// Rotate token on disk without restarting gateway.
				ws.writeFile(ws.tokenPath, "tok-rotated-002\n", 0o600);

				const sseRes = await client.callTool("logs_search", { sse: true });
				assert.equal(sseRes.error, undefined);
				assert.equal(client.notifications.length, 1);
				assert.equal(
					client.notifications[0].method,
					"notifications/progress",
				);

				const sseReq = upstream.requests.find(
					(r) => r.rpcMethod === "tools/call",
				);
				assert.equal(sseReq?.headers.authorization, "Bearer tok-rotated-002");
				assert.equal(sseReq?.protocolVersion, "2025-11-25");
			} finally {
				const exit = await client.close();
				await upstream.close();
				ws.cleanup();
				assert.equal(exit.code, 0, `stderr: ${exit.stderr}`);
				assert.equal(exit.stderr, "", `Unexpected stderr: ${exit.stderr}`);
				assert.deepEqual(exit.invalidStdoutLines, []);
				assert.deepEqual(upstream.deletedSessionIds, [
					upstream.issuedSessionIds[0],
				]);
			}
		},
	);

	await t.test(
		"sets MCP-Protocol-Version: 2026-07-28 for server/discover and skips session replay when no initialize was cached",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();

			const client = spawnGatewayClient(
				[
					"--passthrough",
					"--url",
					upstream.url,
					"--token-file",
					ws.tokenPath,
				],
				{ env: ws.env },
			);

			try {
				// 1. server/discover before initialize carries MCP-Protocol-Version: 2026-07-28.
				const discoverRes = await client.request("server/discover", {});
				assert.equal(discoverRes.error, undefined);
				assert.equal(discoverRes.result?.protocolVersion, "2026-07-28");
				assert.equal(upstream.requests[0].rpcMethod, "server/discover");
				assert.equal(upstream.requests[0].protocolVersion, "2026-07-28");

				// 2. HTTP 404 on server/discover before any initialize MUST NOT invent a synthetic initialize.
				upstream.expireNextCalls("http404", 1);
				const failedDiscover = await client.request("server/discover", {});
				assert.ok(failedDiscover.error, "Expected JSON-RPC error on 404");
				assert.match(failedDiscover.error?.message ?? "", /404/);
				const initReqs = upstream.requests.filter(
					(r) => r.rpcMethod === "initialize",
				);
				assert.equal(
					initReqs.length,
					0,
					"Must not replay initialize when none was cached",
				);

				// 3. Even after initialize negotiates 2025-11-25, server/discover still sends 2026-07-28.
				await client.initialize();
				const discoverAfter = await client.request("server/discover", {});
				assert.equal(discoverAfter.error, undefined);
				const lastDiscover = upstream.requests
					.filter((r) => r.rpcMethod === "server/discover")
					.at(-1);
				assert.equal(lastDiscover?.protocolVersion, "2026-07-28");
			} finally {
				const exit = await client.close();
				await upstream.close();
				ws.cleanup();
				assert.equal(exit.code, 0);
				assert.deepEqual(exit.invalidStdoutLines, []);
			}
		},
	);
});

test("Passthrough mode: single-flight HTTP 404/410 session-expiry replay swallows synthetic re-init response", async (t) => {
	for (const expiryMode of ["http404", "http410"] as const) {
		await t.test(
			`transparently replays cached initialize + notifications/initialized on ${expiryMode} and retries original request once`,
			async () => {
				const ws = createTempWorkspace();
				const upstream = await startMockUpstream({
					protocolVersion: "2025-11-25",
				});
				const client = spawnGatewayClient(
					[
						"--passthrough",
						"--url",
						upstream.url,
						"--token-file",
						ws.tokenPath,
					],
					{ env: ws.env },
				);

				try {
					const initParams = {
						protocolVersion: "2025-11-25",
						capabilities: { roots: { listChanged: true } },
						clientInfo: { name: "custom-harness", version: "2.3.4" },
					};
					const initRes = await client.initialize(initParams);
					assert.equal(initRes.error, undefined);
					client.notify("notifications/initialized");
					// Ensure notifications/initialized is processed before expiring session.
					const ping1 = await client.request("ping");
					assert.equal(ping1.error, undefined);
					assert.equal(upstream.issuedSessionIds.length, 1);

					const stdoutCountBefore = client.allMessages.length;
					upstream.expireNextCalls(expiryMode, 1);

					const callRes = await client.callTool("logs_search", {
						query: "timeout",
					});
					assert.equal(callRes.error, undefined);

					// Exactly 1 new stdout message (the retried callTool response) — synthetic re-init swallowed!
					assert.equal(client.allMessages.length, stdoutCountBefore + 1);
					assert.equal(upstream.issuedSessionIds.length, 2);

					const initReqs = upstream.requests.filter(
						(r) => r.rpcMethod === "initialize",
					);
					assert.equal(initReqs.length, 2);
					assert.deepEqual(initReqs[1].body?.params, initParams);

					const notifReqs = upstream.requests.filter(
						(r) => r.rpcMethod === "notifications/initialized",
					);
					assert.equal(notifReqs.length, 2);
					assert.equal(notifReqs[1].sessionId, upstream.issuedSessionIds[1]);

					const finalCallReq = upstream.requests
						.filter((r) => r.rpcMethod === "tools/call")
						.at(-1);
					assert.equal(finalCallReq?.sessionId, upstream.issuedSessionIds[1]);
				} finally {
					const exit = await client.close();
					await upstream.close();
					ws.cleanup();
					assert.equal(exit.code, 0);
					assert.deepEqual(exit.invalidStdoutLines, []);
				}
			},
		);
	}

	await t.test(
		"serializes concurrent 404 session-expiry failures into a single re-initialize replay",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();

			const client = spawnGatewayClient(
				[
					"--passthrough",
					"--url",
					upstream.url,
					"--token-file",
					ws.tokenPath,
				],
				{ env: ws.env },
			);

			try {
				await client.initialize();
				client.notify("notifications/initialized");
				await client.request("ping");
				upstream.initDelayMs = 40;

				// Expire two concurrent requests on the old session.
				upstream.expireNextCalls("http404", 2);

				const [r1, r2] = await Promise.all([
					client.callTool("logs_search", { query: "one" }),
					client.callTool("logs_search", { query: "two" }),
				]);
				assert.equal(r1.error, undefined);
				assert.equal(r2.error, undefined);

				// Initial initialize + strictly 1 coalesced re-initialize!
				const initReqs = upstream.requests.filter(
					(r) => r.rpcMethod === "initialize",
				);
				assert.equal(initReqs.length, 2);
				assert.equal(upstream.issuedSessionIds.length, 2);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"stops after 1 retry if 404 persists and does not loop",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const client = spawnGatewayClient(
				[
					"--passthrough",
					"--url",
					upstream.url,
					"--token-file",
					ws.tokenPath,
				],
				{ env: ws.env },
			);

			try {
				await client.initialize();
				upstream.expireNextCalls("http404", 5);
				const res = await client.callTool("logs_search", { query: "fail" });
				assert.ok(res.error, "Expected error when 404 persists");
				// Initial initialize + 1 replay attempt only.
				assert.equal(upstream.issuedSessionIds.length, 2);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);
});

test("Passthrough mode: token validation fail-closed, timeout, secret redaction, and SIGTERM teardown", async (t) => {
	const badTokenCases: Array<{
		label: string;
		content: string | null;
		secrets: string[];
	}> = [
		{ label: "missing token file", content: null, secrets: [] },
		{ label: "empty token file", content: "", secrets: [] },
		{ label: "whitespace-only token", content: "   \n", secrets: [] },
		{
			label: "newline in token",
			content: "secret-a\nsecret-b",
			secrets: ["secret-a", "secret-b"],
		},
		{
			label: "Bearer prefix in token",
			content: "Bearer secret-prefixed\n",
			secrets: ["secret-prefixed"],
		},
	];

	for (const tc of badTokenCases) {
		await t.test(
			`fails closed on ${tc.label} with 0 upstream requests and zero token leakage`,
			async () => {
				const ws = createTempWorkspace();
				const upstream = await startMockUpstream();
				const badPath =
					tc.content === null
						? `${ws.dir}/missing.token`
						: ws.writeFile("bad.token", tc.content, 0o600);
				const client = spawnGatewayClient(
					[
						"--passthrough",
						"--url",
						upstream.url,
						"--token-file",
						badPath,
					],
					{ env: ws.env },
				);

				try {
					const res = await client.initialize();
					assert.ok(res.error, "Expected JSON-RPC error");
					assert.equal(upstream.requests.length, 0);
					const serialized = JSON.stringify(res);
					for (const secret of tc.secrets) {
						assert.equal(serialized.includes(secret), false);
					}
				} finally {
					const exit = await client.close();
					await upstream.close();
					ws.cleanup();
					for (const secret of tc.secrets) {
						assert.equal(exit.stderr.includes(secret), false);
					}
				}
			},
		);
	}

	await t.test(
		"enforces --timeout-ms, redacts echoed bearer secrets, and sends DELETE on SIGTERM",
		async () => {
			const ws = createTempWorkspace({ tokenValue: "super-secret-xyz-999" });
			const upstream = await startMockUpstream();
			upstream.onToolCall = (_tool, args, ctx) => {
				if (args.slow) {
					return { delayMs: 500, json: { ok: true } };
				}
				return {
					httpStatus: 500,
					httpBody: JSON.stringify({
						error: `bad header ${String(ctx.request.headers.authorization)} raw=${ws.tokenValue}`,
					}),
				};
			};

			const client = spawnGatewayClient(
				[
					"--passthrough",
					"--url",
					upstream.url,
					"--token-file",
					ws.tokenPath,
					"--timeout-ms",
					"150",
				],
				{ env: ws.env },
			);

			try {
				await client.initialize();
				const timeoutRes = await client.callTool("logs_search", { slow: true });
				assert.ok(timeoutRes.error);
				assert.match(timeoutRes.error?.message ?? "", /timed out/i);

				const errRes = await client.callTool("logs_search", { leak: true });
				assert.ok(errRes.error);
				assert.equal(
					JSON.stringify(errRes).includes(ws.tokenValue),
					false,
					"Secret leaked in JSON-RPC error",
				);

				// Trigger SIGTERM for clean DELETE teardown.
				client.child.kill("SIGTERM");
				const exit = await client.waitForExit();
				assert.equal(exit.code, 0);
				assert.equal(
					exit.stderr.includes(ws.tokenValue),
					false,
					"Secret leaked in stderr",
				);
				assert.deepEqual(upstream.deletedSessionIds, [
					upstream.issuedSessionIds[0],
				]);
			} finally {
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"fails closed with JSON-RPC error (never hangs) when upstream returns HTTP 202/204 or notification-only SSE for a request with id",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			let mode: "normal" | "empty202" | "notifOnlySse" = "normal";

			upstream.onRawRequest = (req, body) => {
				if (req.method === "POST" && body?.method === "tools/call") {
					if (mode === "empty202") {
						return { status: 202, body: "" };
					}
					if (mode === "notifOnlySse") {
						return {
							status: 200,
							headers: { "Content-Type": "text/event-stream" },
							body: 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n',
						};
					}
				}
				return undefined;
			};

			const client = spawnGatewayClient(
				[
					"--passthrough",
					"--url",
					upstream.url,
					"--token-file",
					ws.tokenPath,
				],
				{ env: ws.env },
			);

			try {
				await client.initialize();

				mode = "empty202";
				const emptyRes = await client.callTool("logs_search", { q: "empty" });
				assert.ok(emptyRes.error, "Expected JSON-RPC error on HTTP 202 for request with id");
				assert.match(emptyRes.error?.message ?? "", /empty response/i);

				mode = "notifOnlySse";
				const notifRes = await client.callTool("logs_search", { q: "notif" });
				assert.ok(notifRes.error, "Expected JSON-RPC error when SSE stream has no matching response");
				assert.match(notifRes.error?.message ?? "", /without a matching JSON-RPC response/i);
			} finally {
				const exit = await client.close();
				await upstream.close();
				ws.cleanup();
				assert.equal(exit.code, 0);
				assert.deepEqual(exit.invalidStdoutLines, []);
			}
		},
	);
});
