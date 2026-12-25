import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import test from "node:test";

import {
	createTempWorkspace,
	parseToolText,
	spawnGatewayClient,
	startMockUpstream,
} from "./helpers.ts";

function buildBaseConfig(
	url: string,
	spillDir: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		upstream: {
			url,
			tokenFile: "~/.config/test-gateway.token",
			timeoutMs: 5000,
			protocolVersion: "2025-11-25",
		},
		server: {
			name: "test-gateway",
			version: "1.0.0",
		},
		passthroughTools: [
			"discover",
			"get_instructions",
			"load_skill",
			"read_resource",
		],
		sqlGate: {
			singleQueryTools: ["db_execute_sql"],
			multiRegionTools: [
				{ tool: "db_execute_sql_multi", preflightTool: "db_execute_sql" },
			],
			defaultDatabase: "analytics",
			defaultRegions: ["region-a", "region-b"],
			maxExecutionTimeMs: 10_000,
			partitionNotes: [
				{
					table: "events",
					archiveRegex: "^events_(?:\\d{6,8}|archive)",
					note: "PARTITION_NOTE (events): union hot + daily archive tables.",
				},
			],
		},
		spill: {
			dir: spillDir,
			thresholdBytes: 8192,
			maxFiles: 50,
		},
		dedupTtlMs: 60_000,
		circuitBreakerThreshold: 2,
		...overrides,
	};
}

test("Startup config & CLI fail-closed validation", async (t) => {
	const invalidConfigCases: Array<{
		label: string;
		mutate: (cfg: Record<string, unknown>, wsDir: string) => unknown;
		expectedCode: string;
	}> = [
		{
			label: "unknown top-level key",
			mutate: (cfg) => ({ ...cfg, bogusField: true }),
			expectedCode: "CONFIG_ERROR",
		},
		{
			label: "non-HTTP upstream URL",
			mutate: (cfg) => ({
				...cfg,
				upstream: { ...(cfg.upstream as Record<string, unknown>), url: "ftp://example.com" },
			}),
			expectedCode: "CONFIG_ERROR",
		},
		{
			label: "unreadable ~/ tokenFile",
			mutate: (cfg) => ({
				...cfg,
				upstream: {
					...(cfg.upstream as Record<string, unknown>),
					tokenFile: "~/.config/does-not-exist.token",
				},
			}),
			expectedCode: "CREDENTIAL_ERROR",
		},
		{
			label: "overlap between passthroughTools and sqlGate.singleQueryTools",
			mutate: (cfg) => ({
				...cfg,
				passthroughTools: ["discover", "db_execute_sql"],
			}),
			expectedCode: "CONFIG_ERROR",
		},
		{
			label: "overlap between passthroughTools and sqlGate.multiRegionTools",
			mutate: (cfg) => ({
				...cfg,
				passthroughTools: ["discover", "db_execute_sql_multi"],
			}),
			expectedCode: "CONFIG_ERROR",
		},
		{
			label: "reserved gateway name in passthroughTools",
			mutate: (cfg) => ({
				...cfg,
				passthroughTools: ["call_tool"],
			}),
			expectedCode: "CONFIG_ERROR",
		},
		{
			label: "preflightTool missing from singleQueryTools",
			mutate: (cfg) => ({
				...cfg,
				sqlGate: {
					...(cfg.sqlGate as Record<string, unknown>),
					multiRegionTools: [
						{ tool: "db_execute_sql_multi", preflightTool: "nonexistent_sql" },
					],
				},
			}),
			expectedCode: "CONFIG_ERROR",
		},
		{
			label: "invalid regex in partitionNotes",
			mutate: (cfg) => ({
				...cfg,
				sqlGate: {
					...(cfg.sqlGate as Record<string, unknown>),
					partitionNotes: [
						{
							table: "events",
							archiveRegex: "[unclosed-regex",
							note: "broken",
						},
					],
				},
			}),
			expectedCode: "CONFIG_ERROR",
		},
	];

	for (const tc of invalidConfigCases) {
		await t.test(`rejects ${tc.label} at startup with ${tc.expectedCode}`, async () => {
			const ws = createTempWorkspace();
			try {
				const base = buildBaseConfig("http://127.0.0.1:1/mcp", ws.spillDir);
				const mutated = tc.mutate(base, ws.dir);
				const cfgPath = ws.writeConfig(mutated);
				const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
				const exit = await client.waitForExit();
				assert.notEqual(exit.code, 0, `Expected non-zero exit for ${tc.label}`);
				const parsed = JSON.parse(exit.stderr) as {
					error?: { code?: string };
				};
				assert.equal(parsed.error?.code, tc.expectedCode);
			} finally {
				ws.cleanup();
			}
		});
	}

	await t.test("rejects invalid CLI combinations and malformed JSON config", async () => {
		const ws = createTempWorkspace();
		try {
			const badJsonPath = ws.writeFile("bad.json", "{not-json", 0o600);
			const cliCases: string[][] = [
				[],
				["--unknown-flag"],
				["--passthrough", "--config", badJsonPath],
				["--passthrough", "--url", "http://127.0.0.1:1/mcp"],
				["--config", badJsonPath, "--url", "http://127.0.0.1:1/mcp"],
				["--config", badJsonPath],
				["--config", `${ws.dir}/missing-config.json`],
			];
			for (const args of cliCases) {
				const client = spawnGatewayClient(args, { env: ws.env });
				const exit = await client.waitForExit();
				assert.notEqual(exit.code, 0, `Expected failure for args: ${args.join(" ")}`);
			}
		} finally {
			ws.cleanup();
		}
	});
});

test("Lazy discovery, live passthrough tools, instructions forwarding, and offline fallback", async (t) => {
	await t.test(
		"exposes live passthroughTools + list_tools + call_tool, forwards upstream instructions + 2 lines, and caches catalog",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream({
				instructions: "UPSTREAM_GUIDE: use analytics.events for telemetry.",
				expectedToken: ws.tokenValue,
			});
			const cfgPath = ws.writeConfig(buildBaseConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });

			try {
				const initRes = await client.initialize();
				assert.equal(initRes.error, undefined);
				assert.equal(
					(initRes.result?.serverInfo as { name?: string })?.name,
					"test-gateway",
				);
				const instructions = String(initRes.result?.instructions ?? "");
				assert.ok(
					instructions.startsWith(
						"UPSTREAM_GUIDE: use analytics.events for telemetry.",
					),
					`Expected upstream instructions verbatim, got: ${instructions}`,
				);
				const tailLines = instructions
					.slice("UPSTREAM_GUIDE: use analytics.events for telemetry.".length)
					.trim()
					.split("\n");
				assert.equal(tailLines.length, 2, `Expected 2 crisp gateway lines, got: ${JSON.stringify(tailLines)}`);
				assert.match(tailLines[0], /list_tools/);
				assert.match(tailLines[0], /call_tool/);
				assert.match(tailLines[1], /EXPLAIN/);

				client.notify("notifications/initialized");

				const listRes1 = await client.listTools();
				assert.equal(listRes1.error, undefined);
				const tools = (listRes1.result?.tools ?? []) as Array<{
					name: string;
					inputSchema?: Record<string, unknown>;
				}>;
				assert.deepEqual(
					tools.map((x) => x.name),
					[
						"discover",
						"get_instructions",
						"load_skill",
						"read_resource",
						"list_tools",
						"call_tool",
					],
				);

				// Core list_tools + call_tool schema overhead must stay well under 4KB and expose no SQL bypass keys.
				const coreTools = tools.filter(
					(x) => x.name === "list_tools" || x.name === "call_tool",
				);
				assert.ok(Buffer.byteLength(JSON.stringify(coreTools), "utf8") < 4096);
				const callProps = (coreTools.find((x) => x.name === "call_tool")
					?.inputSchema?.properties ?? {}) as Record<string, unknown>;
				assert.equal("allow_full_scan" in callProps, false);
				assert.equal("skip_explain" in callProps, false);

				// Second tools/list hits in-memory TTL cache (still only 1 upstream tools/list call).
				const listCallsBefore = upstream.requests.filter(
					(r) => r.rpcMethod === "tools/list",
				).length;
				assert.equal(listCallsBefore, 1);
				await client.listTools();
				assert.equal(
					upstream.requests.filter((r) => r.rpcMethod === "tools/list").length,
					1,
				);

				// Direct passthrough tool call works and routes to upstream.
				const discoverRes = parseToolText(
					await client.callTool("discover", { topic: "events" }),
				);
				assert.equal(discoverRes.isError, false);
				assert.equal(discoverRes.parsed.tool, "discover");
				assert.deepEqual(discoverRes.parsed.result, {
					tool: "discover",
					args: { topic: "events" },
				});

				// list_tools supports prefix, filter, include_schema, and no_cache.
				const byPrefix = parseToolText(
					await client.callTool("list_tools", { prefix: "logs_" }),
				);
				assert.equal(byPrefix.isError, false);
				assert.equal(byPrefix.parsed.cached, true);
				assert.deepEqual(
					(byPrefix.parsed.tools as Array<{ name: string }>).map((x) => x.name),
					["logs_search", "logs_histogram"],
				);
				assert.equal(
					"inputSchema" in
						(byPrefix.parsed.tools as Array<Record<string, unknown>>)[0],
					false,
				);

				const byFilterSchema = parseToolText(
					await client.callTool("list_tools", {
						filter: "histogram",
						include_schema: true,
						no_cache: true,
					}),
				);
				assert.equal(byFilterSchema.isError, false);
				assert.equal(byFilterSchema.parsed.cached, false);
				const histTools = byFilterSchema.parsed.tools as Array<
					Record<string, unknown>
				>;
				assert.equal(histTools.length, 1);
				assert.equal(histTools[0].name, "logs_histogram");
				assert.ok(histTools[0].inputSchema);
				assert.equal(
					upstream.requests.filter((r) => r.rpcMethod === "tools/list").length,
					2,
				);

				// Unknown direct tool returns JSON-RPC -32602.
				const unknownDirect = await client.callTool("logs_search", {
					query: "direct-not-passthrough",
				});
				assert.equal(unknownDirect.error?.code, -32602);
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
		"gracefully falls back to [list_tools, call_tool] when upstream is offline, while all executions fail closed",
		async () => {
			const ws = createTempWorkspace();
			// Start and immediately close a server to get a guaranteed refused port.
			const tempServer = await startMockUpstream();
			const deadUrl = tempServer.url;
			await tempServer.close();

			const cfgPath = ws.writeConfig(
				buildBaseConfig(deadUrl, ws.spillDir, {
					upstream: {
						url: deadUrl,
						tokenFile: "~/.config/test-gateway.token",
						timeoutMs: 500,
					},
				}),
			);
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });

			try {
				const initRes = await client.initialize();
				assert.equal(initRes.error, undefined);
				assert.match(String(initRes.result?.instructions ?? ""), /list_tools/);

				const listRes = await client.listTools();
				assert.equal(listRes.error, undefined);
				assert.deepEqual(
					((listRes.result?.tools ?? []) as Array<{ name: string }>).map(
						(x) => x.name,
					),
					["list_tools", "call_tool"],
				);

				// Every execution fails closed.
				const listToolCall = parseToolText(
					await client.callTool("list_tools", {}),
				);
				assert.equal(listToolCall.isError, true);
				assert.equal(
					(listToolCall.parsed.error as { code?: string })?.code,
					"UPSTREAM_NETWORK_ERROR",
				);

				const execCall = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { query: "err" },
					}),
				);
				assert.equal(execCall.isError, true);
				assert.equal(
					(execCall.parsed.error as { code?: string })?.code,
					"UPSTREAM_NETWORK_ERROR",
				);

				const passthroughCall = parseToolText(
					await client.callTool("discover", {}),
				);
				assert.equal(passthroughCall.isError, true);
				assert.equal(
					(passthroughCall.parsed.error as { code?: string })?.code,
					"UPSTREAM_NETWORK_ERROR",
				);
			} finally {
				const exit = await client.close();
				ws.cleanup();
				assert.equal(exit.code, 0);
				assert.deepEqual(exit.invalidStdoutLines, []);
			}
		},
	);
});

test("Spill (>8KB -> <=4KB, 0700/0600, max 50), secret redaction, 60s FIFO dedup, and 2-strike circuit breaker", async (t) => {
	await t.test(
		"spills >8KB multi-byte responses to 0700/0600 files, prunes to newest 50, and redacts secrets everywhere",
		async () => {
			const ws = createTempWorkspace({ tokenValue: "secret-gateway-tok-777" });
			const upstream = await startMockUpstream({ expectedToken: ws.tokenValue });
			const smallPayload = JSON.stringify({ items: "x".repeat(4000) });
			const bigPayload = JSON.stringify({
				debug_header: `Authorization: Bearer ${ws.tokenValue}`,
				leaked_token: ws.tokenValue,
				rows: Array.from({ length: 200 }, (_, i) => ({
					id: i,
					msg: `telemetry-sample-${i}-多字节UTF8日志内容测试`,
				})),
			});
			assert.ok(Buffer.byteLength(smallPayload, "utf8") <= 8192);
			assert.ok(Buffer.byteLength(bigPayload, "utf8") > 8192);

			upstream.onToolCall = (_tool, args) => {
				if (args.kind === "small") return { text: smallPayload };
				if (args.kind === "big") return { text: bigPayload };
				if (args.kind === "err") {
					return {
						httpStatus: 500,
						httpBody: JSON.stringify({
							error: `Failure with Authorization: Bearer ${ws.tokenValue} ${"p".repeat(470)}raw=${ws.tokenValue}`,
						}),
					};
				}
				return {
					text: JSON.stringify({ seq: args.seq, filler: "A".repeat(9000) }),
				};
			};

			const cfgPath = ws.writeConfig(buildBaseConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });

			try {
				await client.initialize();

				const smallRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { kind: "small" },
					}),
				);
				assert.equal(smallRes.isError, false);
				assert.equal(smallRes.parsed.truncated, undefined);
				assert.equal(existsSync(ws.spillDir), false);

				const bigRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { kind: "big" },
					}),
				);
				assert.equal(bigRes.isError, false);
				assert.equal(bigRes.parsed.truncated, true);
				assert.ok(
					Buffer.byteLength(bigRes.text, "utf8") <= 4096,
					`Expected <= 4096 UTF-8 bytes, got ${Buffer.byteLength(bigRes.text, "utf8")}`,
				);
				assert.equal(bigRes.text.includes(ws.tokenValue), false);
				assert.equal(/authorization\s*[:=]\s*["']?bearer/i.test(bigRes.text), false);

				const spillPath = String(bigRes.parsed.spill_path ?? "");
				assert.ok(spillPath.startsWith(ws.spillDir));
				assert.equal(statSync(ws.spillDir).mode & 0o777, 0o700);
				assert.equal(statSync(spillPath).mode & 0o777, 0o600);
				const spilled = readFileSync(spillPath, "utf8");
				assert.equal(spilled.includes(ws.tokenValue), false);
				assert.equal(/authorization["']?\s*[:=]\s*["']?bearer/i.test(spilled), false);

				// Upstream error redaction (including secret spanning the 500-char error truncation boundary)
				const errRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { kind: "err" },
					}),
				);
				assert.equal(errRes.isError, true);
				assert.equal(errRes.text.includes(ws.tokenValue), false);
				assert.equal(errRes.text.includes(ws.tokenValue.slice(0, 12)), false);

				// Auto-prune spill dir to newest 50 files
				const spillPaths: string[] = [spillPath];
				for (let i = 1; i <= 54; i++) {
					const r = parseToolText(
						await client.callTool("call_tool", {
							tool: "logs_search",
							arguments: { seq: i },
						}),
					);
					assert.equal(r.isError, false);
					spillPaths.push(String(r.parsed.spill_path));
				}
				assert.equal(readdirSync(ws.spillDir).length, 50);
				for (let i = 0; i < 5; i++) {
					assert.equal(existsSync(spillPaths[i]), false);
				}
				for (let i = 5; i < 55; i++) {
					assert.equal(existsSync(spillPaths[i]), true);
				}
			} finally {
				const exit = await client.close();
				await upstream.close();
				ws.cleanup();
				assert.equal(exit.stderr.includes(ws.tokenValue), false);
			}
		},
	);

	await t.test(
		"enforces 60s FIFO dedup (256-entry cap + canonical key order + no_cache) and 2-strike circuit breaker",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			let calls = 0;
			let transientAttempt = 0;

			upstream.onToolCall = (_tool, args) => {
				calls += 1;
				if (args.fail === true) {
					return { httpStatus: 500, httpBody: '{"error":"boom"}' };
				}
				if (args.transient === true) {
					transientAttempt += 1;
					if (transientAttempt === 1 || transientAttempt === 3) {
						return { httpStatus: 500, httpBody: '{"error":"transient"}' };
					}
				}
				return { json: { call_num: calls, args } };
			};

			const cfgPath = ws.writeConfig(buildBaseConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });

			try {
				await client.initialize();

				// Canonical dedup & no_cache
				const r1 = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { b: 2, a: 1 },
					}),
				);
				assert.equal(r1.parsed.cached, false);
				const r2 = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { a: 1, b: 2 },
					}),
				);
				assert.equal(r2.parsed.cached, true);
				assert.equal(calls, 1);

				const r3 = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { a: 1, b: 2 },
						no_cache: true,
					}),
				);
				assert.equal(r3.parsed.cached, false);
				assert.equal(calls, 2);

				// 2-strike consecutive-failure circuit breaker
				const f1 = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { fail: true, q: "same" },
					}),
				);
				assert.equal(f1.isError, true);
				assert.equal(
					(f1.parsed.error as { code?: string })?.code,
					"UPSTREAM_HTTP_ERROR",
				);
				const f2 = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { q: "same", fail: true },
					}),
				);
				assert.equal(f2.isError, true);
				assert.equal(
					(f2.parsed.error as { code?: string })?.code,
					"UPSTREAM_HTTP_ERROR",
				);
				const callsBeforeCircuit = calls;
				const f3 = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { fail: true, q: "same" },
					}),
				);
				assert.equal(f3.isError, true);
				assert.equal(
					(f3.parsed.error as { code?: string })?.code,
					"REPEATED_FAILURE_CIRCUIT_OPEN",
				);
				assert.equal(calls, callsBeforeCircuit);

				// Success resets consecutive failure count
				const t1 = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { transient: true },
					}),
				);
				assert.equal(t1.isError, true);
				const t2 = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { transient: true },
					}),
				);
				assert.equal(t2.isError, false);
				const t3 = parseToolText(
					await client.callTool("call_tool", {
						tool: "logs_search",
						arguments: { transient: true },
						no_cache: true,
					}),
				);
				assert.equal(t3.isError, true);
				assert.equal(
					(t3.parsed.error as { code?: string })?.code,
					"UPSTREAM_HTTP_ERROR",
				);

				// 256-entry FIFO boundary eviction
				const startCalls = calls;
				for (let i = 1; i <= 257; i++) {
					const res = parseToolText(
						await client.callTool("call_tool", {
							tool: "metrics_query",
							arguments: { fifo_k: i },
						}),
					);
					assert.equal(res.isError, false);
				}
				assert.equal(calls - startCalls, 257);

				const hit2 = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { fifo_k: 2 },
					}),
				);
				assert.equal(hit2.parsed.cached, true);

				const miss1 = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { fifo_k: 1 },
					}),
				);
				assert.equal(miss1.parsed.cached, false);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"exits cleanly on SIGTERM while stdin is open and sends best-effort HTTP DELETE teardown",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const cfgPath = ws.writeConfig(buildBaseConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				assert.equal(upstream.issuedSessionIds.length, 1);

				client.child.kill("SIGTERM");
				const exit = await client.waitForExit();
				assert.equal(exit.code, 0, `stderr: ${exit.stderr}`);
				assert.equal(exit.stderr, "", `Unexpected stderr: ${exit.stderr}`);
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
		"coalesces concurrent 404 session-expiry retries into one re-initialize and fails closed on notification-only SSE",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			let notificationOnly = false;

			upstream.onRawRequest = (req, body) => {
				if (notificationOnly && req.method === "POST" && body?.method === "tools/call") {
					return {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
						body: 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n',
					};
				}
				return undefined;
			};

			const cfgPath = ws.writeConfig(buildBaseConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				// Establish initial session
				const warm = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { step: 0 },
					}),
				);
				assert.equal(warm.isError, false);
				assert.equal(upstream.issuedSessionIds.length, 1);

				// Delay re-initialize so all 3 concurrent 404 callers overlap while initPromise is in flight.
				upstream.initDelayMs = 40;
				upstream.expireNextCalls("http404", 3);
				const [a, b, c] = await Promise.all([
					client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { step: 1 },
					}),
					client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { step: 2 },
					}),
					client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { step: 3 },
					}),
				]);
				assert.equal(parseToolText(a).isError, false);
				assert.equal(parseToolText(b).isError, false);
				assert.equal(parseToolText(c).isError, false);
				assert.equal(
					upstream.issuedSessionIds.length,
					2,
					"Concurrent 404 retries must coalesce into a single re-initialize",
				);

				// Notification-only SSE stream without matching response must fail closed with UPSTREAM_PROTOCOL_ERROR
				notificationOnly = true;
				const badSse = parseToolText(
					await client.callTool("call_tool", {
						tool: "metrics_query",
						arguments: { step: 4 },
					}),
				);
				assert.equal(badSse.isError, true);
				assert.equal(
					(badSse.parsed.error as { code?: string })?.code,
					"UPSTREAM_PROTOCOL_ERROR",
				);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);
});
