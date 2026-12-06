import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";

import {
	AGS_ALLOWED_TOOL_NAMES,
	ZHIYAN_ALLOWED_TOOL_NAMES,
	type SessionExpiryMode,
	runCli,
	spawnMcpClient,
	startFakeUpstreams,
} from "./helpers/fake-mcp-upstreams.ts";

function parseToolText(res: {
	result?: Record<string, unknown>;
	error?: unknown;
}): { parsed: Record<string, unknown>; text: string; isError: boolean } {
	assert.equal(res.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(res.error)}`);
	const content = (res.result?.content ?? []) as Array<{ type: string; text: string }>;
	assert.ok(content.length > 0, "Expected non-empty MCP content");
	const text = content[0].text;
	return {
		parsed: JSON.parse(text) as Record<string, unknown>,
		text,
		isError: Boolean(res.result?.isError),
	};
}

test("MCP lazy startup & compact 5-tool schema (<3.5KB, 0 upstream requests)", async (t) => {
	const modes: Array<{ label: string; args: string[] }> = [
		{ label: "no arguments", args: [] },
		{ label: "--mcp flag", args: ["--mcp"] },
	];

	for (const { label, args } of modes) {
		await t.test(`starts in MCP mode with ${label}`, async () => {
			const harness = await startFakeUpstreams();
			const client = spawnMcpClient({
				args,
				env: {
					...harness.env,
					// Even with missing URL & token files, initialize + tools/list must stay 100% offline/lazy.
					AGS_QUERY_AGS_URL: "",
					AGS_QUERY_AGS_URL_FILE: "/nonexistent/ags-url",
					AGS_QUERY_AGS_TOKEN_FILE: "/nonexistent/ags-token",
					AGS_QUERY_ZHIYAN_TOKEN_FILE: "/nonexistent/zhiyan-token",
				},
			});
			try {
				const initRes = await client.initialize();
				assert.equal(initRes.error, undefined);
				assert.equal(
					(initRes.result?.serverInfo as { name?: string })?.name,
					"ags-query",
				);
				const instructions = initRes.result?.instructions;
				assert.equal(typeof instructions, "string");
				assert.ok(
					Buffer.byteLength(instructions as string, "utf8") <= 1536,
					"Expected concise MCP server instructions <= 1536 bytes",
				);
				assert.match(instructions as string, /index_type.*trace/);
				assert.match(instructions as string, /SHOW TABLE STATUS/);

				client.notify("notifications/initialized");

				const listRes = await client.listTools();
				assert.equal(listRes.error, undefined);

				const tools = (listRes.result?.tools ?? []) as Array<{
					name: string;
					description?: string;
					inputSchema?: Record<string, unknown>;
				}>;
				const names = tools.map((tool) => tool.name);
				assert.deepEqual(names, [
					"snapshot",
					"zhiyan_search",
					"list_tools",
					"call_tool",
					"read_resource",
				]);

				const schemaBytes = Buffer.byteLength(
					JSON.stringify(listRes.result),
					"utf8",
				);
				assert.ok(
					schemaBytes < 3584,
					`Expected tools/list schema < 3584 bytes, got ${schemaBytes}`,
				);

				// Verify call_tool schema exposes NO bypass switch for SQL EXPLAIN gate
				const callToolDef = tools.find((tool) => tool.name === "call_tool");
				const callProps = (callToolDef?.inputSchema?.properties ??
					{}) as Record<string, unknown>;
				assert.equal("allow_full_scan" in callProps, false);
				assert.equal("allowFullScan" in callProps, false);

				assert.equal(harness.ags.requests.length, 0);
				assert.equal(harness.zhiyan.requests.length, 0);
			} finally {
				const exit = await client.close();
				await harness.close();
				assert.equal(exit.code, 0, `stderr: ${exit.stderr}`);
				assert.deepEqual(exit.invalidStdoutLines, []);
			}
		});
	}
});

test("Positive read-only allowlist filters list_tools and blocks call_tool locally with 0 upstream calls", async (t) => {
	await t.test("list_tools enforces exact 22 ags + 15 zhiyan allowlist, filter, and include_schema", async () => {
		const harness = await startFakeUpstreams();
		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const agsList = parseToolText(
				await client.callTool("list_tools", { source: "ags" }),
			);
			assert.equal(agsList.isError, false);
			const agsTools = agsList.parsed.tools as Array<Record<string, unknown>>;
			assert.deepEqual(
				agsTools.map((x) => x.name),
				[...AGS_ALLOWED_TOOL_NAMES],
			);
			assert.equal("inputSchema" in agsTools[0], false);
			// Only ags upstream was lazily touched; zhiyan still 0 requests.
			assert.equal(harness.zhiyan.requests.length, 0);

			const zyList = parseToolText(
				await client.callTool("list_tools", {
					source: "zhiyan",
					include_schema: true,
				}),
			);
			assert.equal(zyList.isError, false);
			const zyTools = zyList.parsed.tools as Array<Record<string, unknown>>;
			assert.deepEqual(
				zyTools.map((x) => x.name),
				[...ZHIYAN_ALLOWED_TOOL_NAMES],
			);
			assert.ok(zyTools[0].inputSchema, "Expected inputSchema when include_schema=true");
			assert.equal(
				zyTools.some(
					(x) => x.name === "CreateDataflow" || x.name === "CreateLogDiagnosis",
				),
				false,
			);

			const filtered = parseToolText(
				await client.callTool("list_tools", {
					source: "all",
					filter: "histogram",
				}),
			);
			assert.equal(filtered.isError, false);
			const filteredNames = (
				filtered.parsed.tools as Array<{ name: string }>
			).map((x) => x.name);
			assert.deepEqual(filteredNames, [
				"query_log_histogram",
				"query_cls_log_histogram",
			]);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	const blockedCases: Array<{
		label: string;
		source: string;
		tool: string;
	}> = [
		{ label: "zhiyan CreateDataflow", source: "zhiyan", tool: "CreateDataflow" },
		{
			label: "zhiyan CreateLogDiagnosis",
			source: "zhiyan",
			tool: "CreateLogDiagnosis",
		},
		{ label: "ags unauthorized write tool", source: "ags", tool: "drop_table" },
		{ label: "cross-upstream tool mismatch", source: "ags", tool: "SearchLog" },
		{ label: "unknown tool name", source: "zhiyan", tool: "DeleteIndex" },
	];

	for (const tc of blockedCases) {
		await t.test(`call_tool blocks ${tc.label} with TOOL_NOT_ALLOWED and 0 upstream requests`, async () => {
			const harness = await startFakeUpstreams();
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: tc.source,
						tool: tc.tool,
						arguments: {},
					}),
				);
				assert.equal(res.isError, true);
				assert.equal(
					(res.parsed.error as { code?: string })?.code,
					"TOOL_NOT_ALLOWED",
				);
				assert.equal(harness.ags.requests.length, 0);
				assert.equal(harness.zhiyan.requests.length, 0);
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}
});

test("Streamable HTTP transport handles JSON + SSE, per-upstream Mcp-Session-Id, session expiry retry, and timeout", async (t) => {
	await t.test("handles JSON on ags and SSE (with prefix notification) on zhiyan with independent Mcp-Session-Id", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.responseMode = "json";
		harness.zhiyan.responseMode = "sse";
		harness.zhiyan.onToolCall = (tool, args) => ({
			responseMode: "sse",
			ssePrefixEvents: [
				{ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 50 } },
			],
			json: { echoed: tool, args },
		});

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const agsRes = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { env: "prod" },
				}),
			);
			assert.equal(agsRes.isError, false);
			assert.equal(agsRes.parsed.source, "ags");
			assert.equal(agsRes.parsed.tool, "list_data_sources");

			const zyRes = parseToolText(
				await client.callTool("call_tool", {
					source: "zhiyan",
					tool: "GetProject",
					arguments: { project_id: 18826 },
				}),
			);
			assert.equal(zyRes.isError, false);
			assert.deepEqual(zyRes.parsed.result, {
				echoed: "GetProject",
				args: { project_id: 18826 },
			});

			// Independent Mcp-Session-Id headers sent on each upstream's tools/call
			const agsToolCall = harness.ags.requests.find((r) => r.rpcMethod === "tools/call");
			const zyToolCall = harness.zhiyan.requests.find((r) => r.rpcMethod === "tools/call");
			assert.equal(agsToolCall?.sessionId, harness.ags.issuedSessionIds[0]);
			assert.equal(zyToolCall?.sessionId, harness.zhiyan.issuedSessionIds[0]);
			assert.notEqual(agsToolCall?.sessionId, zyToolCall?.sessionId);
			assert.equal(
				agsToolCall?.headers.authorization,
				`Bearer ${harness.agsToken}`,
			);
			assert.equal(
				zyToolCall?.headers.authorization,
				`Bearer ${harness.zhiyanToken}`,
			);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	const expiryModes: SessionExpiryMode[] = ["http404", "http410", "jsonrpc"];
	for (const expiryMode of expiryModes) {
		await t.test(`re-initializes and retries once on ${expiryMode} session expiry`, async () => {
			const harness = await startFakeUpstreams();
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				// Establish initial session
				const first = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "list_data_sources",
						arguments: { step: 1 },
					}),
				);
				assert.equal(first.isError, false);
				assert.equal(harness.ags.issuedSessionIds.length, 1);

				// Expire session on next call
				harness.ags.expireNextCalls(expiryMode, 1);

				const second = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "list_data_sources",
						arguments: { step: 2 },
					}),
				);
				assert.equal(second.isError, false);
				assert.equal(harness.ags.issuedSessionIds.length, 2);
				const lastCall = harness.ags.requests
					.filter((r) => r.rpcMethod === "tools/call")
					.at(-1);
				assert.equal(lastCall?.sessionId, harness.ags.issuedSessionIds[1]);
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}

	await t.test("stops after a single retry if session expiry persists", async () => {
		const harness = await startFakeUpstreams();
		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			await client.callTool("call_tool", {
				source: "ags",
				tool: "list_data_sources",
				arguments: { step: 1 },
			});
			harness.ags.expireNextCalls("http404", 5);

			const res = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { step: 2 },
				}),
			);
			assert.equal(res.isError, true);
			// Initial session + exactly 1 re-init
			assert.equal(harness.ags.issuedSessionIds.length, 2);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("enforces per-request AbortController timeout", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.onToolCall = () => ({ delayMs: 600, json: { ok: true } });

		const client = spawnMcpClient({
			env: { ...harness.env, AGS_QUERY_TIMEOUT_MS: "150" },
		});
		try {
			await client.initialize();
			const res = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: {},
				}),
			);
			assert.equal(res.isError, true);
			assert.equal(
				(res.parsed.error as { code?: string })?.code,
				"UPSTREAM_TIMEOUT",
			);

			// Per-call timeout_ms override allows a slower request within max 60s budget
			harness.ags.onToolCall = () => ({ delayMs: 250, json: { ok: "slow-ok" } });
			const resOk = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { slow: true },
					timeout_ms: 1500,
				}),
			);
			assert.equal(resOk.isError, false);
			assert.deepEqual(resOk.parsed.result, { ok: "slow-ok" });
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("read_resource and CLI subcommands share core behavior with MCP", async (t) => {
	await t.test("MCP read_resource supports skill:// URI, 'instructions', and 'list'/empty URI", async () => {
		const harness = await startFakeUpstreams();
		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const skillRes = parseToolText(
				await client.callTool("read_resource", {
					uri: "skill://sandhub-db-schema",
				}),
			);
			assert.equal(skillRes.isError, false);
			assert.equal(skillRes.parsed.uri, "skill://sandhub-db-schema");
			assert.match(String(skillRes.parsed.text), /uk_instance_id/);

			const instrRes = parseToolText(
				await client.callTool("read_resource", { uri: "instructions" }),
			);
			assert.equal(instrRes.isError, false);
			assert.equal(instrRes.parsed.uri, "instructions");
			assert.equal(instrRes.parsed.text, harness.ags.instructions);

			const listRes = parseToolText(
				await client.callTool("read_resource", { uri: "list" }),
			);
			assert.equal(listRes.isError, false);
			const uris = (
				listRes.parsed.resources as Array<{ uri: string }>
			).map((r) => r.uri);
			assert.deepEqual(uris, [
				"skill://sandhub-db-schema",
				"skill://triage-playbook",
			]);

			const emptyListRes = parseToolText(
				await client.callTool("read_resource", {}),
			);
			assert.equal(emptyListRes.isError, false);
			assert.deepEqual(
				(emptyListRes.parsed.resources as Array<{ uri: string }>).map(
					(r) => r.uri,
				),
				uris,
			);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("CLI list-tools, call, read-resource match MCP parity and allowlist enforcement", async () => {
		const harness = await startFakeUpstreams();
		try {
			// CLI list-tools
			const cliList = await runCli(
				["list-tools", "--source", "zhiyan", "--filter", "Search"],
				{ env: harness.env },
			);
			assert.equal(cliList.code, 0, cliList.stderr);
			const listJson = JSON.parse(cliList.stdout) as {
				tools: Array<{ name: string }>;
			};
			assert.deepEqual(
				listJson.tools.map((x) => x.name),
				["SearchLog"],
			);

			// CLI call (allowed, positional form)
			const cliCall = await runCli(
				["call", "ags", "list_data_sources", '{"env":"prod"}'],
				{ env: harness.env },
			);
			assert.equal(cliCall.code, 0, cliCall.stderr);
			const callJson = JSON.parse(cliCall.stdout) as {
				source: string;
				tool: string;
				result: { args: Record<string, unknown> };
			};
			assert.equal(callJson.source, "ags");
			assert.equal(callJson.tool, "list_data_sources");
			assert.deepEqual(callJson.result.args, { env: "prod" });

			// CLI call (blocked tool -> TOOL_NOT_ALLOWED, 0 extra upstream calls)
			const reqCountBefore =
				harness.ags.requests.length + harness.zhiyan.requests.length;
			const cliBlocked = await runCli(["call", "zhiyan", "CreateDataflow"], {
				env: harness.env,
			});
			assert.notEqual(cliBlocked.code, 0);
			const blockedErr = JSON.parse(cliBlocked.stderr) as {
				error?: { code?: string };
			};
			assert.equal(blockedErr.error?.code, "TOOL_NOT_ALLOWED");
			assert.equal(
				harness.ags.requests.length + harness.zhiyan.requests.length,
				reqCountBefore,
			);

			// CLI read-resource (skill URI + instructions)
			const cliRes = await runCli(
				["read-resource", "skill://triage-playbook"],
				{ env: harness.env },
			);
			assert.equal(cliRes.code, 0, cliRes.stderr);
			const resJson = JSON.parse(cliRes.stdout) as { text: string };
			assert.match(resJson.text, /service_version/);

			const cliInstr = await runCli(["read-resource", "instructions"], {
				env: harness.env,
			});
			assert.equal(cliInstr.code, 0, cliInstr.stderr);
			assert.equal(
				(JSON.parse(cliInstr.stdout) as { text: string }).text,
				harness.ags.instructions,
			);

			// CLI sql subcommand routes through sql-gate hook to execute_sql
			const cliSql = await runCli(
				[
					"sql",
					"SELECT 1",
					"--database",
					"sandhub",
					"--region",
					"ap-shanghai",
				],
				{ env: harness.env },
			);
			assert.equal(cliSql.code, 0, cliSql.stderr);
			const sqlJson = JSON.parse(cliSql.stdout) as {
				tool: string;
				result: { tool: string; args: Record<string, unknown> };
			};
			assert.equal(sqlJson.tool, "execute_sql");
			assert.equal(
				sqlJson.result.args.sql,
				"SELECT /*+ MAX_EXECUTION_TIME(10000) */ 1",
			);
			assert.equal(sqlJson.result.args.region, "ap-shanghai");

			// CLI snapshot subcommand routes through concurrent snapshot engine
			const cliSnap = await runCli(
				["snapshot", "create-drop", "--region", "sh"],
				{ env: harness.env },
			);
			assert.equal(cliSnap.code, 0, cliSnap.stderr);
			assert.match(cliSnap.stdout.split("\n")[0], /^service_version:/);
			assert.match(cliSnap.stdout, /Full output:\s*\S+/);
		} finally {
			await harness.close();
		}
	});
});

test("Oversized call_tool responses (>8KB) compact to <=4096 UTF-8 bytes and spill to 0700/0600 files (max 50)", async (t) => {
	await t.test("does not spill responses <=8KB, spills >8KB ASCII and multi-byte UTF-8 to 0700/0600", async () => {
		const harness = await startFakeUpstreams();
		const smallPayload = JSON.stringify({ items: "x".repeat(4000) });
		const bigMultiBytePayload = JSON.stringify({
			region: "ap-shanghai",
			rows: Array.from({ length: 200 }, (_, i) => ({
				id: i,
				msg: `线上告警排查样本日志-${i}-沙箱创建超时与数据库慢查询详情`,
			})),
		});
		assert.ok(Buffer.byteLength(smallPayload, "utf8") <= 8192);
		assert.ok(Buffer.byteLength(bigMultiBytePayload, "utf8") > 8192);

		harness.ags.onToolCall = (_tool, args) => ({
			text: args.kind === "small" ? smallPayload : bigMultiBytePayload,
		});

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const smallRes = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { kind: "small" },
				}),
			);
			assert.equal(smallRes.isError, false);
			assert.equal(smallRes.parsed.truncated, undefined);
			assert.equal(smallRes.parsed.spill_path, undefined);
			assert.equal(existsSync(harness.spillDir), false);

			const bigRes = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { kind: "big" },
				}),
			);
			assert.equal(bigRes.isError, false);
			assert.equal(bigRes.parsed.truncated, true);
			assert.ok(
				Buffer.byteLength(bigRes.text, "utf8") <= 4096,
				`Expected compacted response <= 4096 UTF-8 bytes, got ${Buffer.byteLength(bigRes.text, "utf8")}`,
			);

			const spillPath = String(bigRes.parsed.spill_path ?? "");
			assert.ok(spillPath.startsWith(harness.spillDir), `Unexpected spill path: ${spillPath}`);
			assert.ok(
				bigRes.text.indexOf(spillPath) > bigRes.text.length - spillPath.length - 10,
				"Expected spill_path at end of compacted response",
			);

			assert.equal(statSync(harness.spillDir).mode & 0o777, 0o700);
			assert.equal(statSync(spillPath).mode & 0o777, 0o600);
			assert.equal(readFileSync(spillPath, "utf8"), bigMultiBytePayload);

			// Verify CLI produces identical <=4096-byte compacted output + spill file
			const cliBig = await runCli(
				["call", "ags", "search_logs", '{"kind":"big-cli"}'],
				{ env: harness.env },
			);
			assert.equal(cliBig.code, 0, cliBig.stderr);
			const cliOut = cliBig.stdout.trimEnd();
			assert.ok(Buffer.byteLength(cliOut, "utf8") <= 4096);
			const cliParsed = JSON.parse(cliOut) as { spill_path?: string; truncated?: boolean };
			assert.equal(cliParsed.truncated, true);
			assert.ok(cliParsed.spill_path && existsSync(cliParsed.spill_path));
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("auto-prunes spill directory to retain at most the newest 50 files", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.onToolCall = (_tool, args) => ({
			text: JSON.stringify({
				seq: args.seq,
				payload: "A".repeat(9000),
			}),
		});

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const spillPaths: string[] = [];
			for (let i = 1; i <= 55; i++) {
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "search_logs",
						arguments: { seq: i },
					}),
				);
				assert.equal(res.isError, false);
				spillPaths.push(String(res.parsed.spill_path));
			}

			const remaining = readdirSync(harness.spillDir);
			assert.equal(remaining.length, 50);
			// Oldest 5 pruned, newest 50 preserved
			for (let i = 0; i < 5; i++) {
				assert.equal(existsSync(spillPaths[i]), false, `Expected old spill #${i + 1} to be pruned`);
			}
			for (let i = 5; i < 55; i++) {
				assert.equal(existsSync(spillPaths[i]), true, `Expected recent spill #${i + 1} to remain`);
			}
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("In-memory 60s dedup (256-entry FIFO), no_cache bypass, and 2-strike failure circuit breaker", async (t) => {
	await t.test("dedups identical canonical calls with cached:true and bypasses on no_cache:true", async () => {
		const harness = await startFakeUpstreams();
		let upstreamCalls = 0;
		harness.ags.onToolCall = (_tool, args) => {
			upstreamCalls += 1;
			return { json: { call_num: upstreamCalls, args } };
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const first = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { b: 2, a: 1 },
				}),
			);
			assert.equal(first.isError, false);
			assert.equal(first.parsed.cached, false);
			assert.equal((first.parsed.result as { call_num: number }).call_num, 1);
			assert.equal(upstreamCalls, 1);

			// Reversed key order must hit the exact same canonical cache entry with 0 upstream calls
			const second = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { a: 1, b: 2 },
				}),
			);
			assert.equal(second.isError, false);
			assert.equal(second.parsed.cached, true);
			assert.equal((second.parsed.result as { call_num: number }).call_num, 1);
			assert.equal(upstreamCalls, 1);

			// no_cache: true forces fresh upstream fetch and updates cache
			const refreshed = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { a: 1, b: 2 },
					no_cache: true,
				}),
			);
			assert.equal(refreshed.isError, false);
			assert.equal(refreshed.parsed.cached, false);
			assert.equal((refreshed.parsed.result as { call_num: number }).call_num, 2);
			assert.equal(upstreamCalls, 2);

			// Subsequent call sees the refreshed cached value
			const afterRefresh = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { a: 1, b: 2 },
				}),
			);
			assert.equal(afterRefresh.parsed.cached, true);
			assert.equal((afterRefresh.parsed.result as { call_num: number }).call_num, 2);
			assert.equal(upstreamCalls, 2);

			// Also verify list_tools & read_resource honor 60s dedup and no_cache
			const r1 = parseToolText(
				await client.callTool("read_resource", { uri: "skill://triage-playbook" }),
			);
			assert.equal(r1.parsed.cached, false);
			const reqsAfterR1 = harness.ags.requests.length;
			const r2 = parseToolText(
				await client.callTool("read_resource", { uri: "skill://triage-playbook" }),
			);
			assert.equal(r2.parsed.cached, true);
			assert.equal(harness.ags.requests.length, reqsAfterR1);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("evicts oldest entry at 256-entry FIFO boundary", async () => {
		const harness = await startFakeUpstreams();
		let calls = 0;
		harness.ags.onToolCall = (_tool, args) => {
			calls += 1;
			return { json: { k: args.k, calls } };
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			for (let i = 1; i <= 257; i++) {
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "list_data_sources",
						arguments: { k: i },
					}),
				);
				assert.equal(res.isError, false);
			}
			assert.equal(calls, 257);

			// Entry #2 must still be cached (FIFO evicted #1)
			const hit2 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { k: 2 },
				}),
			);
			assert.equal(hit2.parsed.cached, true);
			assert.equal(calls, 257);

			// Entry #1 was evicted so it must re-fetch from upstream
			const miss1 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { k: 1 },
				}),
			);
			assert.equal(miss1.parsed.cached, false);
			assert.equal(calls, 258);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("opens circuit locally on 3rd consecutive identical failure with REPEATED_FAILURE_CIRCUIT_OPEN", async () => {
		const harness = await startFakeUpstreams();
		let calls = 0;
		harness.ags.onToolCall = (_tool, args) => {
			calls += 1;
			if (args.fail === true) {
				return { httpStatus: 500, httpBody: '{"error":"upstream boom"}' };
			}
			return { json: { ok: true, args } };
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const fail1 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { fail: true, q: "same" },
				}),
			);
			assert.equal(fail1.isError, true);
			assert.equal(
				(fail1.parsed.error as { code?: string })?.code,
				"UPSTREAM_HTTP_ERROR",
			);
			assert.equal(calls, 1);

			const fail2 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { q: "same", fail: true },
				}),
			);
			assert.equal(fail2.isError, true);
			assert.equal(
				(fail2.parsed.error as { code?: string })?.code,
				"UPSTREAM_HTTP_ERROR",
			);
			assert.equal(calls, 2);

			// 3rd identical call within 60s must short-circuit locally with 0 upstream calls
			const circuit = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { fail: true, q: "same" },
				}),
			);
			assert.equal(circuit.isError, true);
			assert.equal(
				(circuit.parsed.error as { code?: string })?.code,
				"REPEATED_FAILURE_CIRCUIT_OPEN",
			);
			assert.equal(calls, 2);

			// Modified arguments are NOT blocked by the open circuit
			const modified = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { fail: false, q: "different" },
				}),
			);
			assert.equal(modified.isError, false);
			assert.equal(calls, 3);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("resets consecutive failure counter after a succeeding call", async () => {
		const harness = await startFakeUpstreams();
		let attempt = 0;
		harness.ags.onToolCall = () => {
			attempt += 1;
			if (attempt === 1 || attempt === 3) {
				return { httpStatus: 500, httpBody: '{"error":"transient"}' };
			}
			return { json: { ok: true, attempt } };
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const r1 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { retry: 1 },
				}),
			);
			assert.equal(r1.isError, true);

			// Attempt 2 succeeds -> resets consecutive failure count
			const r2 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { retry: 1 },
				}),
			);
			assert.equal(r2.isError, false);

			// Attempt 3 with no_cache fails (count=1, NOT circuit open)
			const r3 = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { retry: 1 },
					no_cache: true,
				}),
			);
			assert.equal(r3.isError, true);
			assert.equal(
				(r3.parsed.error as { code?: string })?.code,
				"UPSTREAM_HTTP_ERROR",
			);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("Credential validation & zero secret leakage across stdout, stderr, errors, and spill files", async (t) => {
	const invalidCredCases: Array<{
		label: string;
		content: string | null;
		leakedTokens: string[];
	}> = [
		{ label: "missing credential file", content: null, leakedTokens: [] },
		{ label: "empty credential file", content: "", leakedTokens: [] },
		{
			label: "whitespace-only credential file",
			content: "   \t \n",
			leakedTokens: [],
		},
		{
			label: "embedded newline between two lines",
			content: "secret-line-alpha\nsecret-line-beta",
			leakedTokens: ["secret-line-alpha", "secret-line-beta"],
		},
		{
			label: "double trailing newline",
			content: "secret-double-nl\n\n",
			leakedTokens: ["secret-double-nl"],
		},
		{
			label: "leading newline before token",
			content: "\nsecret-leading-nl",
			leakedTokens: ["secret-leading-nl"],
		},
		{
			label: "Bearer prefix included in token file",
			content: "Bearer secret-prefixed-token\n",
			leakedTokens: ["secret-prefixed-token"],
		},
	];

	for (const tc of invalidCredCases) {
		await t.test(`rejects ${tc.label} with CREDENTIAL_ERROR, 0 upstream calls, and no token echo`, async () => {
			const harness = await startFakeUpstreams();
			try {
				const tokenPath =
					tc.content === null
						? path.join(harness.tempDir, "does-not-exist.token")
						: path.join(harness.tempDir, "bad.token");
				if (tc.content !== null) {
					writeFileSync(tokenPath, tc.content, { mode: 0o600 });
					chmodSync(tokenPath, 0o600);
				}

				const cli = await runCli(["call", "ags", "list_data_sources"], {
					env: { ...harness.env, AGS_QUERY_AGS_TOKEN_FILE: tokenPath },
				});
				assert.notEqual(cli.code, 0);
				assert.equal(cli.stdout, "");
				const err = JSON.parse(cli.stderr) as {
					error?: { code?: string; message?: string };
				};
				assert.equal(err.error?.code, "CREDENTIAL_ERROR");
				assert.equal(harness.ags.requests.length, 0);
				for (const secret of tc.leakedTokens) {
					assert.equal(cli.stderr.includes(secret), false);
					assert.equal(cli.stdout.includes(secret), false);
				}
			} finally {
				await harness.close();
			}
		});
	}

	await t.test("redacts echoed token and Authorization headers in upstream errors and >8KB spill files", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.onToolCall = (_tool, args, ctx) => {
			const authHeader = String(ctx.request.headers.authorization ?? "");
			if (args.mode === "error") {
				return {
					httpStatus: 500,
					httpBody: JSON.stringify({
						error: `Upstream failed with Authorization: ${authHeader} and raw=${harness.agsToken}`,
					}),
				};
			}
			// Oversized payload > 8KB embedding both raw token and Authorization header
			return {
				text: JSON.stringify({
					debug_header: `Authorization: ${authHeader}`,
					leaked_token: harness.agsToken,
					Authorization: authHeader,
					filler: "Z".repeat(9000),
				}),
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const errRes = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { mode: "error" },
				}),
			);
			assert.equal(errRes.isError, true);
			assert.equal(errRes.text.includes(harness.agsToken), false);
			assert.equal(/authorization\s*[:=]\s*["']?bearer/i.test(errRes.text), false);

			const bigRes = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "search_logs",
					arguments: { mode: "big" },
				}),
			);
			assert.equal(bigRes.isError, false);
			assert.equal(bigRes.parsed.truncated, true);
			assert.equal(bigRes.text.includes(harness.agsToken), false);
			assert.equal(/authorization\s*[:=]\s*["']?bearer/i.test(bigRes.text), false);

			const spillPath = String(bigRes.parsed.spill_path);
			const spilled = readFileSync(spillPath, "utf8");
			assert.equal(spilled.includes(harness.agsToken), false);
			assert.equal(
				/authorization["']?\s*[:=]\s*["']?bearer/i.test(spilled),
				false,
			);

			// Also verify CLI error path redacts stderr completely
			const cliErr = await runCli(
				["call", "ags", "search_logs", '{"mode":"error"}'],
				{ env: harness.env },
			);
			assert.notEqual(cliErr.code, 0);
			assert.equal(cliErr.stderr.includes(harness.agsToken), false);
			assert.equal(cliErr.stdout.includes(harness.agsToken), false);
			assert.equal(
				/authorization\s*[:=]\s*["']?bearer/i.test(cliErr.stderr),
				false,
			);
		} finally {
			const exit = await client.close();
			await harness.close();
			assert.equal(exit.stderr.includes(harness.agsToken), false);
		}
	});

	await t.test("resolves AGS URL lazily from AGS_QUERY_AGS_URL_FILE and fails with MISSING_UPSTREAM_URL when unconfigured", async () => {
		const harness = await startFakeUpstreams();
		try {
			const missingUrlFile = path.join(harness.tempDir, "does-not-exist.url");
			const baseEnv = {
				...harness.env,
				AGS_QUERY_AGS_URL: "",
				AGS_QUERY_AGS_URL_FILE: missingUrlFile,
			};

			// Zhiyan calls must NOT require AGS URL to be configured
			const zyCli = await runCli(["call", "zhiyan", "GetProject", "{}"], {
				env: baseEnv,
			});
			assert.equal(zyCli.code, 0, zyCli.stderr);
			assert.equal(harness.ags.requests.length, 0);

			// Calling ags upstream without AGS_QUERY_AGS_URL or readable URL file fails clearly with MISSING_UPSTREAM_URL
			const missingCases: Array<{ label: string; content: string | null }> = [
				{ label: "missing URL file", content: null },
				{ label: "empty URL file", content: "  \n" },
				{ label: "multiline URL file", content: `${harness.agsUrl}\nextra` },
				{ label: "non-HTTP URL file", content: "not-a-valid-url" },
			];
			for (const tc of missingCases) {
				const urlPath =
					tc.content === null
						? missingUrlFile
						: path.join(harness.tempDir, "bad.url");
				if (tc.content !== null) {
					writeFileSync(urlPath, tc.content, { mode: 0o600 });
					chmodSync(urlPath, 0o600);
				}
				const errCli = await runCli(["call", "ags", "list_data_sources"], {
					env: {
						...harness.env,
						AGS_QUERY_AGS_URL: "",
						AGS_QUERY_AGS_URL_FILE: urlPath,
					},
				});
				assert.notEqual(errCli.code, 0, tc.label);
				assert.equal(errCli.stdout, "", tc.label);
				const errJson = JSON.parse(errCli.stderr) as {
					error?: { code?: string };
				};
				assert.equal(errJson.error?.code, "MISSING_UPSTREAM_URL", tc.label);
			}
			assert.equal(harness.ags.requests.length, 0);

			// Valid URL file resolves AGS upstream without AGS_QUERY_AGS_URL
			const validUrlFile = path.join(harness.tempDir, "ags.url");
			writeFileSync(validUrlFile, `${harness.agsUrl}\n`, { mode: 0o600 });
			chmodSync(validUrlFile, 0o600);
			const okCli = await runCli(["call", "ags", "list_data_sources"], {
				env: {
					...harness.env,
					AGS_QUERY_AGS_URL: "",
					AGS_QUERY_AGS_URL_FILE: validUrlFile,
				},
			});
			assert.equal(okCli.code, 0, okCli.stderr);
			assert.ok(harness.ags.requests.length > 0);
		} finally {
			await harness.close();
		}
	});

	await t.test("rejects malformed JSON array flags with structured INVALID_ARGS (not INTERNAL_ERROR)", async () => {
		const harness = await startFakeUpstreams();
		try {
			const badFlagCases: Array<{ label: string; args: string[] }> = [
				{
					label: "malformed --regions JSON array",
					args: ["sql", "SELECT 1", "--regions", "[bad"],
				},
				{
					label: "malformed --index-name-list JSON array",
					args: ["zhiyan", "--index-name-list", "[bad", "--query", "err", "--last", "10m"],
				},
			];
			for (const tc of badFlagCases) {
				const cli = await runCli(tc.args, { env: harness.env });
				assert.notEqual(cli.code, 0, tc.label);
				const err = JSON.parse(cli.stderr) as { error?: { code?: string } };
				assert.equal(err.error?.code, "INVALID_ARGS", `${tc.label}: ${cli.stderr}`);
			}
			assert.equal(harness.ags.requests.length, 0);
			assert.equal(harness.zhiyan.requests.length, 0);
		} finally {
			await harness.close();
		}
	});

	await t.test("coalesces concurrent first calls to a single lazy initialize handshake", async () => {
		const harness = await startFakeUpstreams();
		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const [r1, r2, r3] = await Promise.all([
				client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { i: 1 },
				}),
				client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { i: 2 },
				}),
				client.callTool("call_tool", {
					source: "ags",
					tool: "list_data_sources",
					arguments: { i: 3 },
				}),
			]);
			assert.equal(parseToolText(r1).isError, false);
			assert.equal(parseToolText(r2).isError, false);
			assert.equal(parseToolText(r3).isError, false);

			const initCalls = harness.ags.requests.filter(
				(r) => r.rpcMethod === "initialize",
			);
			assert.equal(initCalls.length, 1);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("CLI subcommands support --help, --schema (boolean & tool filter), flag aliases, and reject unknown flags locally", async () => {
		const harness = await startFakeUpstreams();
		try {
			// Subcommand --help prints usage and exits 0 with 0 upstream calls
			for (const sub of [
				"list-tools",
				"call",
				"read-resource",
				"sql",
				"zhiyan",
				"snapshot",
			]) {
				const res = await runCli([sub, "--help"], { env: harness.env });
				assert.equal(res.code, 0, `${sub} --help stderr: ${res.stderr}`);
				assert.match(res.stdout, new RegExp(`ags-query ${sub}`));
			}
			assert.equal(harness.ags.requests.length, 0);
			assert.equal(harness.zhiyan.requests.length, 0);

			// Unknown flags fail fast with INVALID_ARGS instead of silently running unfiltered
			const badFlag = await runCli(
				["zhiyan", "--region", "sh", "--bogus-flag", "abc", "--last", "10m"],
				{ env: harness.env },
			);
			assert.notEqual(badFlag.code, 0);
			const badErr = JSON.parse(badFlag.stderr) as {
				error?: { code?: string; message?: string };
			};
			assert.equal(badErr.error?.code, "INVALID_ARGS");
			assert.match(badErr.error?.message ?? "", /--bogus-flag/);
			assert.equal(harness.zhiyan.requests.length, 0);

			// list-tools --schema works both as boolean and as tool-name filter
			const schemaBool = await runCli(
				["list-tools", "--source", "ags", "--schema"],
				{ env: harness.env },
			);
			assert.equal(schemaBool.code, 0, schemaBool.stderr);
			const boolPayload = JSON.parse(schemaBool.stdout) as {
				tools: Array<{ name: string; inputSchema?: unknown }>;
			};
			assert.ok(boolPayload.tools.length > 0);
			assert.ok(boolPayload.tools.every((tool) => tool.inputSchema !== undefined));

			const schemaNamed = await runCli(
				["list-tools", "--source", "ags", "--schema", "query_log_histogram"],
				{ env: harness.env },
			);
			assert.equal(schemaNamed.code, 0, schemaNamed.stderr);
			const namedPayload = JSON.parse(schemaNamed.stdout) as {
				tools: Array<{ name: string; inputSchema?: unknown }>;
			};
			assert.equal(namedPayload.tools.length, 1);
			assert.equal(namedPayload.tools[0].name, "query_log_histogram");
			assert.ok(namedPayload.tools[0].inputSchema !== undefined);

			// zhiyan accepts --start / --end / --query-string aliases and forwards them properly
			let seenStart = "";
			let seenEnd = "";
			let seenBody = "";
			harness.zhiyan.onToolCall = (name, args) => {
				if (name === "SearchLog") {
					seenStart = String(args.start_time ?? "");
					seenEnd = String(args.end_time ?? "");
					seenBody = String(args.json_content ?? "");
				}
				return { json: { hits: { total: { value: 1, relation: "eq" }, hits: [] } } };
			};
			const aliasRes = await runCli(
				[
					"zhiyan",
					"--region",
					"sh",
					"--start",
					"2026-12-05T01:30:00+08:00",
					"--end",
					"2026-12-05T01:45:00+08:00",
					"--query-string",
					"level:warn",
				],
				{ env: harness.env },
			);
			assert.equal(aliasRes.code, 0, aliasRes.stderr);
			assert.equal(seenStart, "2026-12-05T01:30:00+08:00");
			assert.equal(seenEnd, "2026-12-05T01:45:00+08:00");
			assert.match(seenBody, /level:warn/);
		} finally {
			await harness.close();
		}
	});
});
