import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import test from "node:test";

import {
	runCli,
	spawnMcpClient,
	startFakeUpstreams,
	wrapLiveMultiRegionSql,
	wrapLiveSearchLog,
} from "./helpers/fake-mcp-upstreams.ts";

const LIVE_AGS_LOG_SOURCES = new Set([
	"agr",
	"agr-billing-worker",
	"agr-control-gateway",
	"agr-data-gateway",
	"cube",
]);

function assertLiveAgsLogArgs(
	tool: string,
	args: Record<string, unknown>,
): void {
	assert.equal("start_time" in args, false, `${tool} must NEVER send start_time`);
	assert.equal("end_time" in args, false, `${tool} must NEVER send end_time`);
	assert.equal("query" in args, false, `${tool} must NEVER send query`);
	assert.equal(typeof args.from, "string", `${tool} must send 'from'`);
	assert.equal(typeof args.to, "string", `${tool} must send 'to'`);
	assert.equal(
		LIVE_AGS_LOG_SOURCES.has(String(args.source ?? "")),
		true,
		`${tool} sent non-live source "${String(args.source)}"`,
	);
	assert.notEqual(
		args.region,
		"domestic",
		`${tool} must use region_group instead of region:"domestic"`,
	);
	assert.notEqual(
		args.region,
		"overseas",
		`${tool} must use region_group instead of region:"overseas"`,
	);
}

function extractMcpText(res: {
	result?: Record<string, unknown>;
	error?: unknown;
}): { text: string; isError: boolean } {
	assert.equal(
		res.error,
		undefined,
		`Unexpected JSON-RPC error: ${JSON.stringify(res.error)}`,
	);
	const content = (res.result?.content ?? []) as Array<{
		type: string;
		text: string;
	}>;
	assert.ok(content.length > 0, "Expected non-empty MCP content");
	return {
		text: content[0].text,
		isError: Boolean(res.result?.isError),
	};
}

function extractSpillPath(markdown: string): string {
	const match = markdown.match(/Full output:\s*(\S+)\s*$/);
	assert.ok(match, `Expected "Full output: <path>" footer in:\n${markdown}`);
	return match[1];
}

test("snapshot validates mode, trace-id identifiers, and time windows locally with 0 upstream calls", async (t) => {
	const invalidCases: Array<{
		label: string;
		mcpArgs: Record<string, unknown>;
		cliArgs: string[];
		expectedCode: string;
	}> = [
		{
			label: "missing mode",
			mcpArgs: { region: "sh" },
			cliArgs: ["snapshot", "--region", "sh"],
			expectedCode: "INVALID_ARGS",
		},
		{
			label: "unknown mode",
			mcpArgs: { mode: "disk-full", region: "sh" },
			cliArgs: ["snapshot", "disk-full", "--region", "sh"],
			expectedCode: "INVALID_ARGS",
		},
		{
			label: "trace-id without instance_id, request_id, or trace_id",
			mcpArgs: { mode: "trace-id", region: "sh" },
			cliArgs: ["snapshot", "trace-id", "--region", "sh"],
			expectedCode: "INVALID_ARGS",
		},
		{
			label: "trace-id with whitespace-only identifiers",
			mcpArgs: {
				mode: "trace-id",
				region: "sh",
				instance_id: "   ",
				request_id: "",
				trace_id: "\t",
			},
			cliArgs: ["snapshot", "trace-id", "--region", "sh", "--trace-id", "  "],
			expectedCode: "INVALID_ARGS",
		},
		{
			label: "invalid time window (start_time >= end_time)",
			mcpArgs: {
				mode: "create-drop",
				region: "sh",
				start_time: "2026-12-06T12:00:00+08:00",
				end_time: "2026-12-06T11:00:00+08:00",
			},
			cliArgs: [
				"snapshot",
				"create-drop",
				"--region",
				"sh",
				"--start-time",
				"2026-12-06T12:00:00+08:00",
				"--end-time",
				"2026-12-06T11:00:00+08:00",
			],
			expectedCode: "INVALID_TIME_WINDOW",
		},
	];

	for (const tc of invalidCases) {
		await t.test(`rejects ${tc.label} in both MCP and CLI with 0 upstream requests`, async () => {
			const harness = await startFakeUpstreams();
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const mcpOut = extractMcpText(
					await client.callTool("snapshot", tc.mcpArgs),
				);
				assert.equal(mcpOut.isError, true);
				const mcpErr = JSON.parse(mcpOut.text) as {
					error?: { code?: string };
				};
				assert.equal(mcpErr.error?.code, tc.expectedCode);

				const cliOut = await runCli(tc.cliArgs, { env: harness.env });
				assert.notEqual(cliOut.code, 0);
				assert.equal(cliOut.stdout, "");
				const cliErr = JSON.parse(cliOut.stderr) as {
					error?: { code?: string };
				};
				assert.equal(cliErr.error?.code, tc.expectedCode);

				assert.equal(harness.ags.requests.length, 0);
				assert.equal(harness.zhiyan.requests.length, 0);
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}
});

test("snapshot create-drop fans out concurrently across ags + zhiyan, anchors service_version on line 1, runs EXPLAIN-guarded SQL, and spills 0600 JSON", async (t) => {
	await t.test("MCP and CLI create-drop with app_id/tool_id run concurrently and enforce SQL EXPLAIN + MAX_EXECUTION_TIME", async () => {
		const harness = await startFakeUpstreams();
		let inFlight = 0;
		let maxInFlight = 0;
		const agsCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const zyCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

		const trackConcurrency = async () => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 120));
			inFlight -= 1;
		};

		harness.ags.onToolCall = async (tool, args) => {
			agsCalls.push({ tool, args });
			if (tool === "query_log_histogram" || tool === "search_logs") {
				assertLiveAgsLogArgs(tool, args);
				await trackConcurrency();
			}
			if (tool === "query_log_histogram") {
				return {
					json: {
						total: 42,
						buckets: [
							{ start_ms: Date.parse("2026-12-06T10:05:00+08:00"), count: 12 },
							{ start_ms: Date.parse("2026-12-06T10:06:00+08:00"), count: 30 },
						],
					},
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						total: 42,
						logs: [
							{
								timestamp: "2026-12-06T10:06:11+08:00",
								fields: {
									level: "ERROR",
									request_id: "req-create-01",
									message: "CubeProvider.CreateSandboxInstance timeout after 10s",
								},
							},
						],
					},
				};
			}
			if (tool === "execute_sql") {
				const sql = String(args.sql ?? "");
				if (/@@session\.time_zone/i.test(sql)) {
					return {
						json: {
							columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
							returned: 1,
							rows: [
								{
									sess_tz: "+08:00",
									sys_tz: "CST",
									db_now: "2026-12-06 10:30:00",
									utc_now: "2026-12-06 02:30:00",
								},
							],
						},
					};
				}
				if (/^\s*EXPLAIN\b/i.test(sql)) {
					return {
						json: {
							columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
							returned: 1,
							rows: [
								{
									id: 1,
									select_type: "SIMPLE",
									table: "sandbox_instances",
									type: "ref",
									key: "idx_app_tool_created",
									rows: 320,
									Extra: "Using where",
								},
							],
						},
					};
				}
				await trackConcurrency();
				return {
					json: {
						columns: ["status", "cnt"],
						returned: 2,
						rows: [
							{ status: "RUNNING", cnt: 180 },
							{ status: "FAILED", cnt: 42 },
						],
					},
				};
			}
			return { json: { ok: true } };
		};

		harness.zhiyan.onToolCall = async (tool, args) => {
			zyCalls.push({ tool, args });
			await trackConcurrency();
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: wrapLiveSearchLog({
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_index: "apm_18826_sh_c9fb_log",
									_source: {
										"@timestamp": 1796519700000,
										service_name: "sandhub",
										service_version: "v20261206.3",
										"@message": "Telemetry system initialized",
									},
								},
							],
						},
					}),
				};
			}
			return {
				json: wrapLiveSearchLog({
					hits: {
						total: { value: 37, relation: "eq" },
						hits: [
							{
								_index: "apm_18826_sh_c9fb_log",
								_id: "err-1",
								_score: 1.0,
								_source: {
									"@timestamp": 1796522772000,
									level: "ERROR",
									service_name: "sandhub",
									request_id: "req-create-01",
									"@message": "create sandbox failed: cube quota exceeded",
									kubernetes: { pod_name: "should-be-stripped" },
								},
							},
						],
					},
					aggregations: {
						by_error: {
							buckets: [
								{ key: "CubeQuotaExceeded", doc_count: 28 },
								{ key: "Timeout", doc_count: 9 },
							],
						},
					},
				}),
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const t0 = Date.now();
			const mcpOut = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
					app_id: "app-123",
					tool_id: "tool-456",
				}),
			);
			const elapsedMs = Date.now() - t0;

			assert.equal(mcpOut.isError, false, mcpOut.text);
			assert.ok(
				Buffer.byteLength(mcpOut.text, "utf8") <= 4096,
				`Expected <= 4096 UTF-8 bytes, got ${Buffer.byteLength(mcpOut.text, "utf8")}`,
			);

			// Concurrency check: multiple subqueries ran concurrently across upstreams
			assert.ok(
				maxInFlight >= 2,
				`Expected concurrent in-flight subqueries >= 2, got ${maxInFlight}`,
			);
			// 5 tasks each delayed 120ms = 600ms serial; parallel should be well under 550ms
			assert.ok(
				elapsedMs < 550,
				`Expected parallel fan-out faster than serial, elapsed=${elapsedMs}ms`,
			);

			// Line 1 MUST anchor service_version
			const firstLine = mcpOut.text.split("\n")[0];
			assert.match(firstLine, /^service_version:\s*v20261206\.3\b/);

			// Summary includes all collected sections (including start_ms formatted bucket & live @message)
			assert.match(mcpOut.text, /2026-12-06T10:05:00\+08:00/);
			assert.match(mcpOut.text, /CubeQuotaExceeded/);
			assert.match(mcpOut.text, /create sandbox failed: cube quota exceeded/);
			assert.match(mcpOut.text, /CubeProvider\.CreateSandboxInstance timeout/);
			assert.match(mcpOut.text, /RUNNING/);
			assert.match(mcpOut.text, /FAILED/);

			// Verify SQL went through EXPLAIN preflight + MAX_EXECUTION_TIME(10000)
			const sqlCalls = agsCalls.filter((c) => c.tool === "execute_sql");
			const explainCall = sqlCalls.find((c) =>
				/^\s*EXPLAIN\b/i.test(String(c.args.sql ?? "")),
			);
			const mainSqlCall = sqlCalls.find(
				(c) =>
					/SELECT\s+\/\*\+\s*MAX_EXECUTION_TIME\(10000\)\s*\*\//i.test(
						String(c.args.sql ?? ""),
					) && /sandbox_instances/i.test(String(c.args.sql ?? "")),
			);
			assert.ok(explainCall, "Expected EXPLAIN preflight for create-drop SQL");
			assert.ok(
				mainSqlCall,
				"Expected guarded SELECT with MAX_EXECUTION_TIME(10000) for create-drop SQL",
			);
			assert.equal(mainSqlCall.args.region, "ap-shanghai");
			assert.equal(mainSqlCall.args.database, "sandhub");

			// Verify Zhiyan used built-in Shanghai log index with 0 discovery calls
			assert.equal(
				zyCalls.every((c) => c.tool === "SearchLog"),
				true,
			);
			assert.deepEqual(zyCalls[0]?.args.index_name_list, [
				"apm_18826_sh_c9fb_log",
			]);

			// Verify 0600 spill file in 0700 spill dir
			const spillPath = extractSpillPath(mcpOut.text);
			assert.ok(spillPath.startsWith(harness.spillDir));
			assert.equal(existsSync(spillPath), true);
			assert.equal(statSync(harness.spillDir).mode & 0o777, 0o700);
			assert.equal(statSync(spillPath).mode & 0o777, 0o600);
			const spilled = JSON.parse(readFileSync(spillPath, "utf8")) as Record<
				string,
				unknown
			>;
			assert.equal(spilled.mode, "create-drop");

			// CLI parity check (including trailing newline <= 4096 bytes)
			const cliRes = await runCli(
				[
					"snapshot",
					"create-drop",
					"--region",
					"sh",
					"--last",
					"30m",
					"--app-id",
					"app-123",
				],
				{ env: harness.env },
			);
			assert.equal(cliRes.code, 0, cliRes.stderr);
			assert.ok(Buffer.byteLength(cliRes.stdout, "utf8") <= 4096);
			assert.match(cliRes.stdout.split("\n")[0], /^service_version:\s*v20261206\.3\b/);
			const cliSpill = extractSpillPath(cliRes.stdout.trimEnd());
			assert.equal(statSync(cliSpill).mode & 0o777, 0o600);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("create-drop on overseas UTC DB (sg) probes DB timezone and formats SQL timestamps in +00:00 without TIMEZONE_MISMATCH_WARNING", async () => {
		const harness = await startFakeUpstreams();
		const executedSqls: string[] = [];

		harness.ags.onToolCall = (tool, args) => {
			if (tool === "query_log_histogram" || tool === "search_logs") {
				assertLiveAgsLogArgs(tool, args);
				return { json: { total: 0, buckets: [], logs: [] } };
			}
			if (tool === "execute_sql") {
				const sql = String(args.sql ?? "");
				if (/@@session\.time_zone/i.test(sql)) {
					return {
						json: {
							columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
							returned: 1,
							rows: [
								{
									sess_tz: "+00:00",
									sys_tz: "UTC",
									db_now: "2026-12-06 02:30:00",
									utc_now: "2026-12-06 02:30:00",
								},
							],
						},
					};
				}
				if (/^\s*EXPLAIN\b/i.test(sql)) {
					return {
						json: {
							columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
							returned: 1,
							rows: [
								{
									id: 1,
									select_type: "SIMPLE",
									table: "sandbox_instances",
									type: "ref",
									key: "idx_app_created",
									rows: 50,
									Extra: null,
								},
							],
						},
					};
				}
				executedSqls.push(sql);
				return {
					json: {
						columns: ["status", "cnt"],
						returned: 1,
						rows: [{ status: "RUNNING", cnt: 12 }],
					},
				};
			}
			return { json: { ok: true } };
		};

		harness.zhiyan.onToolCall = () => ({
			json: wrapLiveSearchLog({
				hits: { total: { value: 0, relation: "eq" }, hits: [] },
			}),
		});

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			// Window 10:00..10:30 +08:00 == 02:00..02:30 UTC
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sg",
					app_id: "app-sg-utc",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.equal(executedSqls.length, 1);
			assert.match(executedSqls[0], /created_at >= '2026-12-06 02:00:00'/);
			assert.match(executedSqls[0], /created_at <= '2026-12-06 02:30:00'/);
			assert.equal(
				out.text.includes("TIMEZONE_MISMATCH_WARNING"),
				false,
				`Overseas UTC DB must not emit TIMEZONE_MISMATCH_WARNING:\n${out.text}`,
			);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("snapshot latency-cpu collects Zhiyan 1m/slow/background-scan aggs, AGS agr & agr-billing-worker histograms, Barad daily baseline, and CLS image_name fallback", async (t) => {
	await t.test("latency-cpu with app_id and around+window_min collects all 5 sources concurrently and skips Barad when app_id is absent", async () => {
		const harness = await startFakeUpstreams();
		const agsCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const zyCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

		harness.ags.onToolCall = (tool, args) => {
			agsCalls.push({ tool, args });
			if (tool === "query_log_histogram" || tool === "search_logs") {
				assertLiveAgsLogArgs(tool, args);
			}
			if (tool === "query_log_histogram" && args.source === "agr") {
				return {
					json: {
						total: 1200,
						buckets: [
							{ start_ms: Date.parse("2026-12-06T14:00:00+08:00"), count: 400 },
							{ start_ms: Date.parse("2026-12-06T14:01:00+08:00"), count: 800 },
						],
					},
				};
			}
			if (
				tool === "query_log_histogram" &&
				args.source === "agr-billing-worker"
			) {
				return {
					json: {
						total: 350,
						buckets: [
							{ start_ms: Date.parse("2026-12-06T14:00:00+08:00"), count: 50 },
							{ start_ms: Date.parse("2026-12-06T14:01:00+08:00"), count: 300 },
						],
					},
				};
			}
			if (tool === "query_app_resource_metrics") {
				assert.equal("app_id" in args, false, "Barad must send app_ids, not app_id");
				assert.equal("region" in args, false, "Barad must send regions, not region");
				assert.equal("start_time" in args, false, "Barad must send start_date, not start_time");
				assert.equal("end_time" in args, false, "Barad must send end_date, not end_time");
				return {
					json: {
						metrics: [
							{
								name: "cpu_utilization",
								unit: "%",
								min: 18.2,
								avg: 41.5,
								max: 94.8,
								latest: 88.1,
							},
							{
								name: "mem_utilization",
								unit: "%",
								min: 52.0,
								avg: 61.3,
								max: 73.4,
								latest: 70.2,
							},
						],
					},
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T14:01:00+08:00",
								fields: {
									__TAG__: {
										image_name:
											"mirrors.tencent.com:5000/ags/sandhub-server:v20261206.9@sha256:abcdef123456",
									},
									message: "API request completed",
								},
							},
						],
					},
				};
			}
			return { json: { ok: true } };
		};

		let zhiyanVersionReturnsEmpty = false;
		harness.zhiyan.onToolCall = (tool, args) => {
			zyCalls.push({ tool, args });
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				if (zhiyanVersionReturnsEmpty) {
					return {
						json: { hits: { total: { value: 0, relation: "eq" }, hits: [] } },
					};
				}
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										"@timestamp": "2026-12-06T12:00:00+08:00",
										service_name: "sandhub",
										service_version: "v20261206.8",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			return {
				json: {
					hits: { total: { value: 9420, relation: "eq" }, hits: [] },
					aggregations: {
						log_volume_1m: {
							buckets: [
								{ key_as_string: "2026-12-06T14:00:00+08:00", doc_count: 2100 },
								{ key_as_string: "2026-12-06T14:01:00+08:00", doc_count: 7320 },
							],
						},
						slow_calls: {
							doc_count: 64,
							per_minute: {
								buckets: [
									{ key_as_string: "2026-12-06T14:01:00+08:00", doc_count: 58 },
								],
							},
						},
						background_scans: {
							doc_count: 1450,
							per_minute: {
								buckets: [
									{ key_as_string: "2026-12-06T14:01:00+08:00", doc_count: 1400 },
								],
							},
						},
					},
				},
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "latency-cpu",
					region: "gz",
					around: "2026-12-06 14:05:00",
					window_min: 10,
					app_id: "app-cpu-01",
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.match(out.text.split("\n")[0], /^service_version:\s*v20261206\.8\b/);
			// around 14:05 +/- 10m -> 13:55:00+08:00 to 14:15:00+08:00
			assert.match(out.text, /2026-12-06T13:55:00\+08:00/);
			assert.match(out.text, /2026-12-06T14:15:00\+08:00/);
			assert.match(out.text, /agr-billing-worker/i);
			assert.match(out.text, /cpu_utilization/);
			assert.match(out.text, /94\.8/);
			assert.match(out.text, /background_scans|slow_calls/i);

			// Verify Barad call used live { app_ids, regions, start_date, end_date } schema in +08:00
			const baradCall = agsCalls.find(
				(c) => c.tool === "query_app_resource_metrics",
			);
			assert.ok(baradCall, "Expected Barad query_app_resource_metrics call");
			assert.deepEqual(baradCall.args.app_ids, ["app-cpu-01"]);
			assert.deepEqual(baradCall.args.regions, ["ap-guangzhou"]);
			assert.equal(baradCall.args.start_date, "2026-12-05");
			assert.equal(baradCall.args.end_date, "2026-12-06");

			// Verify Zhiyan used gz built-in index and 1m wave aggs
			const waveCall = zyCalls.find(
				(c) => !String(c.args.json_content ?? "").includes("Telemetry system initialized"),
			);
			assert.ok(waveCall, "Expected Zhiyan sandhub waves search");
			assert.deepEqual(waveCall.args.index_name_list, ["apm_18826_gz_e1b1_log"]);
			const parsedWaveBody = JSON.parse(String(waveCall.args.json_content)) as {
				size?: number;
				aggs?: Record<string, unknown>;
			};
			assert.equal(parsedWaveBody.size, 0);
			assert.ok(parsedWaveBody.aggs?.log_volume_1m);
			assert.ok(parsedWaveBody.aggs?.slow_calls);
			assert.ok(parsedWaveBody.aggs?.background_scans);

			// Now test without app_id + Zhiyan startup log empty -> skips Barad and falls back to CLS image_name
			agsCalls.length = 0;
			zhiyanVersionReturnsEmpty = true;
			const fallbackOut = extractMcpText(
				await client.callTool("snapshot", {
					mode: "latency-cpu",
					region: "gz",
					start_time: "2026-12-06T14:00:00+08:00",
					end_time: "2026-12-06T14:30:00+08:00",
				}),
			);
			assert.equal(fallbackOut.isError, false, fallbackOut.text);
			assert.equal(
				agsCalls.some((c) => c.tool === "query_app_resource_metrics"),
				false,
				"Barad should not be called when app_id is omitted",
			);
			assert.match(
				fallbackOut.text.split("\n")[0],
				/^service_version:\s*v20261206\.9\b/,
				`Expected CLS image_name tag v20261206.9 on line 1, got: ${fallbackOut.text.split("\n")[0]}`,
			);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("snapshot gateway-502 collects agr-control-gateway/agr-data-gateway/agr 5xx histograms & samples plus Zhiyan startup versions & upstream errors", async (t) => {
	await t.test("gateway-502 surfaces multi-version rollout on line 1, startup events, gateway 5xx, and Zhiyan upstream errors", async () => {
		const harness = await startFakeUpstreams();
		const agsCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const zyCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

		harness.ags.onToolCall = (tool, args) => {
			agsCalls.push({ tool, args });
			if (tool === "query_log_histogram" || tool === "search_logs") {
				assertLiveAgsLogArgs(tool, args);
			}
			const src = String(args.source ?? "");
			if (tool === "query_log_histogram") {
				const counts: Record<string, number> = {
					"agr-control-gateway": 15,
					"agr-data-gateway": 88,
					agr: 12,
				};
				return {
					json: {
						total: counts[src] ?? 0,
						buckets: [
							{ start_ms: Date.parse("2026-12-06T16:10:00+08:00"), count: counts[src] ?? 0 },
						],
					},
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T16:10:05+08:00",
								status_code: 502,
								request_id: `req-${src}-502`,
								message: `${src}: upstream bad gateway reset by peer`,
							},
						],
					},
				};
			}
			return { json: { ok: true } };
		};

		harness.zhiyan.onToolCall = (tool, args) => {
			zyCalls.push({ tool, args });
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: {
						hits: {
							total: { value: 2, relation: "eq" },
							hits: [
								{
									_source: {
										"@timestamp": "2026-12-06T16:09:50+08:00",
										service_name: "sandhub",
										service_version: "v20261206.10",
										message: "Telemetry system initialized",
									},
								},
								{
									_source: {
										"@timestamp": "2026-12-06T15:00:00+08:00",
										service_name: "sandhub",
										service_version: "v20261206.9",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			return {
				json: {
					hits: {
						total: { value: 74, relation: "eq" },
						hits: [
							{
								_source: {
									"@timestamp": "2026-12-06T16:10:06+08:00",
									level: "ERROR",
									status_code: 502,
									service_name: "sandhub",
									message: "upstream connection refused during pod cutover",
								},
							},
						],
					},
					aggregations: {
						by_status: {
							buckets: [
								{ key: "502", doc_count: 64 },
								{ key: "503", doc_count: 10 },
							],
						},
					},
				},
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "gateway-502",
					region: "sg",
					start_time: "2026-12-06T16:00:00+08:00",
					end_time: "2026-12-06T16:30:00+08:00",
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.ok(Buffer.byteLength(out.text, "utf8") <= 4096);

			const firstLine = out.text.split("\n")[0];
			assert.match(firstLine, /^service_version:\s*v20261206\.10,\s*v20261206\.9\b/);

			// Verify all 3 real live AGS sources queried for histograms & samples
			const histSources = new Set(
				agsCalls
					.filter((c) => c.tool === "query_log_histogram")
					.map((c) => c.args.source),
			);
			assert.deepEqual(
				histSources,
				new Set(["agr-control-gateway", "agr-data-gateway", "agr"]),
			);
			const sampleSources = new Set(
				agsCalls
					.filter((c) => c.tool === "search_logs")
					.map((c) => c.args.source),
			);
			assert.deepEqual(
				sampleSources,
				new Set(["agr-control-gateway", "agr-data-gateway", "agr"]),
			);

			// Verify Zhiyan used Singapore log index
			assert.equal(
				zyCalls.every(
					(c) =>
						Array.isArray(c.args.index_name_list) &&
						(c.args.index_name_list as string[])[0] === "apm_18826_sg_8218_log",
				),
				true,
			);

			assert.match(out.text, /agr-control-gateway/i);
			assert.match(out.text, /agr-data-gateway/i);
			assert.match(out.text, /upstream bad gateway reset by peer/);
			assert.match(out.text, /upstream connection refused during pod cutover/);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("snapshot trace-id collects DB instance record (EXPLAIN-guarded), AGS agr/gateway/cube logs, Zhiyan logs & trace spans (direct and two-hop)", async (t) => {
	await t.test("direct instance_id + trace_id collects all sources concurrently with guarded uk_instance_id SQL", async () => {
		const harness = await startFakeUpstreams();
		const agsCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const zyCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

		harness.ags.onToolCall = (tool, args) => {
			agsCalls.push({ tool, args });
			if (tool === "execute_sql") {
				const sql = String(args.sql ?? "");
				if (/@@session\.time_zone/i.test(sql)) {
					return {
						json: {
							columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
							returned: 1,
							rows: [
								{
									sess_tz: "+08:00",
									sys_tz: "CST",
									db_now: "2026-12-06 18:00:00",
									utc_now: "2026-12-06 10:00:00",
								},
							],
						},
					};
				}
				if (/^\s*EXPLAIN\b/i.test(sql)) {
					return {
						json: {
							columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
							returned: 1,
							rows: [
								{
									id: 1,
									select_type: "SIMPLE",
									table: "sandbox_instances",
									type: "const",
									key: "uk_instance_id",
									rows: 1,
									Extra: null,
								},
							],
						},
					};
				}
				return {
					json: {
						columns: ["instance_id", "app_id", "tool_id", "status", "created_at"],
						returned: 1,
						rows: [
							{
								instance_id: "inst-abc-999",
								app_id: "app-77",
								tool_id: "tool-88",
								status: "FAILED",
								created_at: "2026-12-06 17:55:01",
							},
						],
					},
				};
			}
			if (tool === "search_logs") {
				assertLiveAgsLogArgs(tool, args);
				assert.equal(args.instance_id, "inst-abc-999");
				assert.equal(args.trace_id, "tr-direct-001");
				const src = String(args.source ?? "");
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T17:55:02+08:00",
								instance_id: "inst-abc-999",
								trace_id: "tr-direct-001",
								message: `${src} handled inst-abc-999`,
							},
						],
					},
				};
			}
			return { json: { ok: true } };
		};

		harness.zhiyan.onToolCall = (tool, args) => {
			zyCalls.push({ tool, args });
			const idx = (args.index_name_list as string[])[0];
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										service_name: "sandhub",
										service_version: "v20261206.11",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			if (idx === "apm_18826_sh_c9fb_trace") {
				return {
					json: wrapLiveSearchLog({
						hits: {
							total: { value: 3, relation: "eq" },
							hits: [
								{
									_source: {
										traceID: "tr-direct-001",
										serviceName: "sandhub",
										spanName: "AuthCheck",
										duration: 450,
										status: "OK",
									},
								},
								{
									_source: {
										traceID: "tr-direct-001",
										serviceName: "sandhub",
										spanName: "InstanceManager.CreateInstance",
										duration: 142500,
										status: "OK",
									},
								},
								{
									_source: {
										traceID: "tr-direct-001",
										serviceName: "sandhub",
										spanName: "CubeClient.HTTP",
										duration: 10012000,
										status: "ERROR",
										error: "context deadline exceeded",
									},
								},
							],
						},
					}),
				};
			}
			return {
				json: {
					hits: {
						total: { value: 1, relation: "eq" },
						hits: [
							{
								_source: {
									"@timestamp": "2026-12-06T17:55:02+08:00",
									level: "ERROR",
									service_name: "sandhub",
									instance_id: "inst-abc-999",
									trace_id: "tr-direct-001",
									message: "sandhub create failed on CubeClient.HTTP",
								},
							},
						],
					},
				},
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "trace-id",
					region: "sh",
					instance_id: "inst-abc-999",
					trace_id: "tr-direct-001",
					start_time: "2026-12-06T17:40:00+08:00",
					end_time: "2026-12-06T18:10:00+08:00",
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.match(out.text.split("\n")[0], /^service_version:\s*v20261206\.11\b/);

			// Verify EXPLAIN + MAX_EXECUTION_TIME(10000) ran on sandbox_instances WHERE instance_id
			const sqlCalls = agsCalls.filter((c) => c.tool === "execute_sql");
			assert.ok(
				sqlCalls.some((c) => /^\s*EXPLAIN\b/i.test(String(c.args.sql ?? ""))),
				"Expected EXPLAIN preflight on trace-id DB query",
			);
			assert.ok(
				sqlCalls.some(
					(c) =>
						/MAX_EXECUTION_TIME\(10000\)/i.test(String(c.args.sql ?? "")) &&
						/instance_id\s*=\s*'inst-abc-999'/i.test(String(c.args.sql ?? "")),
				),
				"Expected guarded uk_instance_id SELECT",
			);

			// Verify live AGS agr, agr-control-gateway, agr-data-gateway, cube logs were all queried
			const logSources = new Set(
				agsCalls
					.filter((c) => c.tool === "search_logs")
					.map((c) => c.args.source),
			);
			assert.deepEqual(
				logSources,
				new Set(["agr", "agr-control-gateway", "agr-data-gateway", "cube"]),
			);

			// Verify both _log and _trace indexes queried on Zhiyan
			const zyIndexes = new Set(
				zyCalls.map((c) => (c.args.index_name_list as string[])[0]),
			);
			assert.equal(zyIndexes.has("apm_18826_sh_c9fb_log"), true);
			assert.equal(zyIndexes.has("apm_18826_sh_c9fb_trace"), true);

			assert.match(out.text, /inst-abc-999/);
			assert.match(out.text, /AuthCheck.*450us/);
			assert.match(out.text, /InstanceManager\.CreateInstance.*142\.5ms/);
			assert.match(out.text, /CubeClient\.HTTP.*10\.01s/);
			assert.match(out.text, /cube handled inst-abc-999/);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("two-hop resolution: request_id without trace_id discovers trace_id from logs and fetches apm_18826_*_trace spans", async () => {
		const harness = await startFakeUpstreams();
		const zyCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

		harness.ags.onToolCall = (tool, args) => {
			if (tool === "search_logs") {
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T18:01:00+08:00",
								request_id: "req-twohop-42",
								message: `${String(args.source)} processed req-twohop-42`,
							},
						],
					},
				};
			}
			return { json: { ok: true } };
		};

		harness.zhiyan.onToolCall = (tool, args) => {
			zyCalls.push({ tool, args });
			const idx = (args.index_name_list as string[])[0];
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										service_name: "sandhub",
										service_version: "v20261206.12",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			if (idx === "apm_18826_bj_bbd5_trace") {
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										traceID: "tr-discovered-8888",
										serviceName: "sandhub",
										spanName: "Scheduler.Schedule",
										duration_ms: 485,
										status: "OK",
									},
								},
							],
						},
					},
				};
			}
			return {
				json: {
					hits: {
						total: { value: 1, relation: "eq" },
						hits: [
							{
								_source: {
									"@timestamp": "2026-12-06T18:01:01+08:00",
									service_name: "sandhub",
									request_id: "req-twohop-42",
									trace_id: "tr-discovered-8888",
									message: "StartSandboxInstance dispatched",
								},
							},
						],
					},
				},
			};
		};

		const cliOut = await runCli(
			[
				"snapshot",
				"trace-id",
				"--region",
				"bj",
				"--request-id",
				"req-twohop-42",
				"--start-time",
				"2026-12-06T17:50:00+08:00",
				"--end-time",
				"2026-12-06T18:20:00+08:00",
			],
			{ env: harness.env },
		);

		try {
			assert.equal(cliOut.code, 0, cliOut.stderr);
			assert.match(cliOut.stdout.split("\n")[0], /^service_version:\s*v20261206\.12\b/);

			const traceCall = zyCalls.find(
				(c) => (c.args.index_name_list as string[])[0] === "apm_18826_bj_bbd5_trace",
			);
			assert.ok(
				traceCall,
				"Expected two-hop follow-up SearchLog against apm_18826_bj_bbd5_trace",
			);
			assert.match(String(traceCall.args.json_content), /tr-discovered-8888/);
			assert.match(cliOut.stdout, /tr-discovered-8888/);
			assert.match(cliOut.stdout, /Scheduler\.Schedule/);
		} finally {
			await harness.close();
		}
	});
});

test("snapshot Chongqing auto-routing, domestic group multi-region SQL, and unknown region dynamic discovery", async (t) => {
	const cqModes: Array<{
		label: string;
		region: string;
		args: Record<string, unknown>;
	}> = [
		{
			label: "create-drop on cq",
			region: "cq",
			args: { mode: "create-drop", region: "cq", app_id: "app-cq-1" },
		},
		{
			label: "latency-cpu on ap-chongqing",
			region: "ap-chongqing",
			args: { mode: "latency-cpu", region: "ap-chongqing" },
		},
		{
			label: "gateway-502 on cq",
			region: "cq",
			args: { mode: "gateway-502", region: "cq" },
		},
		{
			label: "trace-id on ap-chongqing",
			region: "ap-chongqing",
			args: {
				mode: "trace-id",
				region: "ap-chongqing",
				instance_id: "inst-cq-1",
				trace_id: "tr-cq-1",
			},
		},
	];

	for (const tc of cqModes) {
		await t.test(`skips CLS agr and routes via apm_18826_cq_9caf_log for ${tc.label}`, async () => {
			const harness = await startFakeUpstreams();
			const agsCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
			const zyCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

			harness.ags.onToolCall = (tool, args) => {
				agsCalls.push({ tool, args });
				if (tool === "execute_sql") {
					const sql = String(args.sql ?? "");
					if (/@@session\.time_zone/i.test(sql)) {
						return {
							json: {
								columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
								returned: 1,
								rows: [
									{
										sess_tz: "+08:00",
										sys_tz: "CST",
										db_now: "2026-12-06 12:00:00",
										utc_now: "2026-12-06 04:00:00",
									},
								],
							},
						};
					}
					if (/^\s*EXPLAIN\b/i.test(sql)) {
						return {
							json: {
								columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
								returned: 1,
								rows: [
									{
										id: 1,
										select_type: "SIMPLE",
										table: "sandbox_instances",
										type: "ref",
										key: "idx_app_id",
										rows: 10,
										Extra: null,
									},
								],
							},
						};
					}
					return {
						json: {
							columns: ["status", "cnt"],
							returned: 1,
							rows: [{ status: "RUNNING", cnt: 5 }],
						},
					};
				}
				return { json: { total: 3, buckets: [], logs: [] } };
			};

			harness.zhiyan.onToolCall = (tool, args) => {
				zyCalls.push({ tool, args });
				const jsonContent = String(args.json_content ?? "");
				if (jsonContent.includes("Telemetry system initialized")) {
					return {
						json: {
							hits: {
								total: { value: 1, relation: "eq" },
								hits: [
									{
										_source: {
											service_name: "sandhub",
											service_version: "v20261206.cq1",
											message: "Telemetry system initialized",
										},
									},
								],
							},
						},
					};
				}
				return {
					json: {
						hits: {
							total: { value: 4, relation: "eq" },
							hits: [
								{
									_source: {
										"@timestamp": "2026-12-06T11:50:00+08:00",
										level: "ERROR",
										service_name: "sandhub",
										message: "cq zhiyan incident evidence",
									},
								},
							],
						},
					},
				};
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const out = extractMcpText(
					await client.callTool("snapshot", {
						...tc.args,
						start_time: "2026-12-06T11:30:00+08:00",
						end_time: "2026-12-06T12:00:00+08:00",
					}),
				);
				assert.equal(out.isError, false, out.text);
				assert.match(out.text.split("\n")[0], /^service_version:\s*v20261206\.cq1\b/);

				// Zero AGS CLS agr calls on Chongqing
				const agrCalls = agsCalls.filter(
					(c) =>
						(c.tool === "query_log_histogram" || c.tool === "search_logs") &&
						c.args.source === "agr",
				);
				assert.deepEqual(
					agrCalls,
					[],
					`Expected 0 AGS CLS agr calls on Chongqing, got ${JSON.stringify(agrCalls)}`,
				);

				// Zhiyan routed to apm_18826_cq_9caf_log
				assert.ok(
					zyCalls.some(
						(c) =>
							Array.isArray(c.args.index_name_list) &&
							(c.args.index_name_list as string[]).includes("apm_18826_cq_9caf_log"),
					),
					"Expected Zhiyan query against apm_18826_cq_9caf_log",
				);

				// Explicit Chongqing routing note in summary
				assert.match(out.text, /重庆/);
				assert.match(out.text, /无 CLS/);
				assert.match(out.text, /apm_18826_cq_9caf_log/);

				// SQL still runs on ap-chongqing when applicable
				if (tc.args.app_id || tc.args.instance_id) {
					assert.ok(
						agsCalls.some(
							(c) => c.tool === "execute_sql" && c.args.region === "ap-chongqing",
						),
						"Expected SandHub SQL to still execute against ap-chongqing",
					);
				}
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}

	await t.test("domestic group uses region_group:'domestic', parses live array multi-region SQL results + upstream failed_regions, and discovers unknown region via live dataflowName envelope", async () => {
		const harness = await startFakeUpstreams();
		let discoveryCalls = 0;
		const agsLogArgs: Array<Record<string, unknown>> = [];

		harness.ags.onToolCall = (tool, args) => {
			if (tool === "query_log_histogram" || tool === "search_logs") {
				assertLiveAgsLogArgs(tool, args);
				agsLogArgs.push(args);
				return { json: { total: 5, buckets: [], logs: [] } };
			}
			if (tool === "execute_sql") {
				const sql = String(args.sql ?? "");
				if (/@@session\.time_zone/i.test(sql)) {
					return {
						json: {
							columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
							returned: 1,
							rows: [
								{
									sess_tz: "+08:00",
									sys_tz: "CST",
									db_now: "2026-12-06 12:00:00",
									utc_now: "2026-12-06 04:00:00",
								},
							],
						},
					};
				}
				if (/^\s*EXPLAIN\b/i.test(sql)) {
					if (args.region === "ap-beijing") {
						return {
							json: {
								columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
								returned: 1,
								rows: [
									{
										id: 1,
										select_type: "SIMPLE",
										table: "sandbox_instances",
										type: "ALL",
										key: null,
										rows: 9_500_000,
										Extra: "Using where",
									},
								],
							},
						};
					}
					return {
						json: {
							columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
							returned: 1,
							rows: [
								{
									id: 1,
									select_type: "SIMPLE",
									table: "sandbox_instances",
									type: "ref",
									key: "idx_app_id",
									rows: 40,
									Extra: null,
								},
							],
						},
					};
				}
				if (/^\s*SHOW\s+INDEX/i.test(sql)) {
					return {
						json: {
							columns: ["Key_name", "Non_unique", "Seq_in_index", "Column_name", "Cardinality"],
							returned: 1,
							rows: [
								{
									Key_name: "idx_created_at",
									Non_unique: 1,
									Seq_in_index: 1,
									Column_name: "created_at",
									Cardinality: 500000,
								},
							],
						},
					};
				}
			}
			if (tool === "execute_sql_multi_region") {
				return {
					json: wrapLiveMultiRegionSql(
						[
							{
								region: "ap-shanghai",
								result: {
									columns: ["status", "cnt"],
									rows: [{ status: "RUNNING", cnt: 99 }],
								},
							},
							{
								region: "ap-guangzhou",
								result: {
									columns: ["status", "cnt"],
									rows: [{ status: "FAILED", cnt: 7 }],
								},
							},
						],
						[{ region: "ap-nanjing", error: "replica read timeout" }],
					),
				};
			}
			return { json: { total: 5, buckets: [], logs: [] } };
		};

		harness.zhiyan.onToolCall = (tool, args) => {
			if (tool === "GetDataflowListByProjectId") {
				discoveryCalls += 1;
				assert.equal(args.projectId, 18826);
				return {
					json: {
						dataflowName: [
							"apm_18826_qy_77aa_log",
							"apm_18826_qy_77aa_trace",
						],
					},
				};
			}
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: wrapLiveSearchLog({
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										service_name: "sandhub",
										service_version: "v20261206.grp",
										"@message": "Telemetry system initialized",
									},
								},
							],
						},
					}),
				};
			}
			return {
				json: wrapLiveSearchLog({
					hits: { total: { value: 3, relation: "eq" }, hits: [] },
				}),
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const groupOut = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "domestic",
					app_id: "app-dom-1",
					start_time: "2026-12-06T11:30:00+08:00",
					end_time: "2026-12-06T12:00:00+08:00",
				}),
			);
			assert.equal(groupOut.isError, false, groupOut.text);
			assert.ok(
				agsLogArgs.length > 0 &&
					agsLogArgs.every((a) => a.region_group === "domestic" && a.region === undefined),
				`Expected region_group:'domestic' without region, got ${JSON.stringify(agsLogArgs)}`,
			);
			assert.match(groupOut.text, /Failed \/ Timed-Out Sources/);
			assert.match(groupOut.text, /ap-beijing/);
			assert.match(groupOut.text, /EXPLAIN_GATE_BLOCKED/);
			assert.match(groupOut.text, /ap-nanjing/);
			assert.match(groupOut.text, /replica read timeout/);
			assert.match(groupOut.text, /ap-shanghai/);
			assert.match(groupOut.text, /RUNNING/);
			assert.match(groupOut.text, /重庆/);

			// Unknown region ap-qingyuan triggers dynamic discovery once
			const dynOut = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "ap-qingyuan",
					start_time: "2026-12-06T11:30:00+08:00",
					end_time: "2026-12-06T12:00:00+08:00",
				}),
			);
			assert.equal(dynOut.isError, false, dynOut.text);
			assert.equal(discoveryCalls, 1);
			assert.match(dynOut.text.split("\n")[0], /^service_version:\s*v20261206\.grp\b/);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("snapshot graceful partial degradation (timeout, HTTP 500, EXPLAIN block, two-hop failure), <=4096 UTF-8 budget, secret redaction, and 60s dedup", async (t) => {
	await t.test("preserves healthy AGS data and CLS image_name version when Zhiyan times out, never rendering Zhiyan as 0", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.onToolCall = (tool) => {
			if (tool === "query_log_histogram") {
				return {
					json: {
						total: 19,
						buckets: [{ time: "2026-12-06T10:10:00+08:00", count: 19 }],
					},
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T10:10:03+08:00",
								fields: {
									level: "ERROR",
									__TAG__: {
										image_name: "mirrors.tencent.com/ags/sandhub-server:v20261206.cls7",
									},
									message: "healthy AGS error sample during zhiyan timeout",
								},
							},
						],
					},
				};
			}
			return { json: { ok: true } };
		};
		harness.zhiyan.onToolCall = () => ({
			delayMs: 700,
			json: { hits: { total: { value: 99, relation: "eq" }, hits: [] } },
		});

		const client = spawnMcpClient({
			env: { ...harness.env, AGS_QUERY_TIMEOUT_MS: "200" },
		});
		try {
			await client.initialize();
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(out.isError, false, out.text);
			// CLS image_name fallback populates line 1 even while Zhiyan timed out!
			assert.match(
				out.text.split("\n")[0],
				/^service_version:\s*v20261206\.cls7\b/,
			);
			// Dedicated Failed / Timed-Out Sources section near top
			const failIdx = out.text.indexOf("## Failed / Timed-Out Sources");
			const healthyIdx = out.text.indexOf("### AGS agr Error Histogram");
			assert.ok(failIdx > 0, "Expected Failed / Timed-Out Sources section");
			assert.ok(
				healthyIdx > failIdx,
				"Expected Failed / Timed-Out Sources before healthy sections",
			);
			assert.match(out.text, /UPSTREAM_TIMEOUT/);
			assert.match(out.text, /healthy AGS error sample during zhiyan timeout/);
			// Never render failed Zhiyan source as 0 hits
			assert.equal(out.text.includes("### Zhiyan sandhub Error Aggs"), false);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("treats top-level error_code in parsed AGS JSON payloads as a failed source (never rendering as 0)", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.onToolCall = (tool) => {
			if (tool === "query_log_histogram") {
				return {
					json: {
						error_code: "INVALID_QUERY_PARAM",
						message: "unsupported source or region_group",
					},
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T10:12:00+08:00",
								fields: {
									level: "ERROR",
									message: "healthy sample while histogram returned error_code",
								},
							},
						],
					},
				};
			}
			return { json: { ok: true } };
		};
		harness.zhiyan.onToolCall = () => ({
			json: wrapLiveSearchLog({
				hits: { total: { value: 2, relation: "eq" }, hits: [] },
			}),
		});

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.match(out.text, /## Failed \/ Timed-Out Sources/);
			assert.match(out.text, /INVALID_QUERY_PARAM/);
			assert.match(out.text, /unsupported source or region_group/);
			assert.equal(
				out.text.includes("### AGS agr Error Histogram"),
				false,
				"AGS payload with top-level error_code must NOT render as a healthy 0-count section",
			);
			assert.match(out.text, /healthy sample while histogram returned error_code/);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("preserves healthy Zhiyan data on AGS HTTP 500 + SQL EXPLAIN block, redacts leaked tokens, and handles two-hop trace timeout", async () => {
		const harness = await startFakeUpstreams();
		harness.ags.onToolCall = (tool, args, ctx) => {
			if (tool === "query_log_histogram") {
				return {
					httpStatus: 500,
					httpBody: JSON.stringify({
						error: `AGS backend 500 Authorization: ${String(ctx.request.headers.authorization ?? "")} token=${harness.agsToken}`,
					}),
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						logs: [
							{
								timestamp: "2026-12-06T10:15:00+08:00",
								level: "ERROR",
								request_id: "req-err-500",
								message: "surviving AGS sample",
							},
						],
					},
				};
			}
			if (tool === "execute_sql") {
				const sql = String(args.sql ?? "");
				if (/^\s*EXPLAIN\b/i.test(sql)) {
					return {
						json: {
							columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
							returned: 1,
							rows: [
								{
									id: 1,
									select_type: "SIMPLE",
									table: "sandbox_instances",
									type: "ALL",
									key: null,
									rows: 12_000_000,
									Extra: "Using where",
								},
							],
						},
					};
				}
				if (/^\s*SHOW\s+INDEX/i.test(sql)) {
					return {
						json: {
							columns: ["Key_name", "Non_unique", "Seq_in_index", "Column_name", "Cardinality"],
							returned: 1,
							rows: [
								{
									Key_name: "uk_instance_id",
									Non_unique: 0,
									Seq_in_index: 1,
									Column_name: "instance_id",
									Cardinality: 12_000_000,
								},
							],
						},
					};
				}
			}
			return { json: { ok: true } };
		};

		harness.zhiyan.onToolCall = (_tool, args) => {
			const idx = (args.index_name_list as string[])[0];
			const jsonContent = String(args.json_content ?? "");
			if (idx.endsWith("_trace")) {
				return { httpStatus: 500, httpBody: '{"error":"trace cluster unavailable"}' };
			}
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										service_name: "sandhub",
										service_version: "v20261206.safe",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			return {
				json: {
					hits: {
						total: { value: 11, relation: "eq" },
						hits: [
							{
								_source: {
									"@timestamp": "2026-12-06T10:15:01+08:00",
									level: "ERROR",
									request_id: "req-twohop-fail",
									trace_id: "tr-will-fail-500",
									message: `healthy zhiyan log with echoed ${harness.zhiyanToken}`,
								},
							},
						],
					},
				},
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					app_id: "app-blocked-sql",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.match(out.text.split("\n")[0], /^service_version:\s*v20261206\.safe\b/);
			assert.match(out.text, /## Failed \/ Timed-Out Sources/);
			assert.match(out.text, /UPSTREAM_HTTP_ERROR/);
			assert.match(out.text, /EXPLAIN_GATE_BLOCKED/);
			assert.match(out.text, /healthy zhiyan log/);
			assert.match(out.text, /surviving AGS sample/);
			assert.equal(out.text.includes("### AGS agr Error Histogram"), false);
			assert.equal(out.text.includes("### SandHub Instance Status (SQL)"), false);

			// Zero token leakage in Markdown or spill file
			assert.equal(out.text.includes(harness.agsToken), false);
			assert.equal(out.text.includes(harness.zhiyanToken), false);
			const spillPath = extractSpillPath(out.text);
			const spilledText = readFileSync(spillPath, "utf8");
			assert.equal(spilledText.includes(harness.agsToken), false);
			assert.equal(spilledText.includes(harness.zhiyanToken), false);

			// Two-hop trace failure degrades cleanly while preserving batch-1 logs
			const twoHopOut = extractMcpText(
				await client.callTool("snapshot", {
					mode: "trace-id",
					region: "sh",
					request_id: "req-twohop-fail",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(twoHopOut.isError, false, twoHopOut.text);
			assert.match(twoHopOut.text, /## Failed \/ Timed-Out Sources/);
			assert.match(twoHopOut.text, /Zhiyan Trace Spans/);
			assert.match(twoHopOut.text, /healthy zhiyan log/);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("enforces <=4096 UTF-8 bytes on huge multi-byte payloads without starving later sections, spills 0600 JSON, and honors 60s dedup + no_cache", async () => {
		const harness = await startFakeUpstreams();
		let upstreamCalls = 0;

		harness.ags.onToolCall = (tool, args) => {
			upstreamCalls += 1;
			if (tool === "query_log_histogram") {
				return {
					json: {
						total: 9999,
						buckets: Array.from({ length: 40 }, (_, i) => ({
							time: `2026-12-06T10:${String(i).padStart(2, "0")}:00+08:00`,
							count: 250 + i,
						})),
					},
				};
			}
			if (tool === "search_logs") {
				return {
					json: {
						logs: Array.from({ length: 30 }, (_, i) => ({
							timestamp: `2026-12-06T10:12:${String(i).padStart(2, "0")}+08:00`,
							level: "ERROR",
							request_id: `req-huge-${i}`,
							message: `沙箱创建失败长日志样本-${i}-` + "中文故障堆栈详情信息".repeat(30),
						})),
					},
				};
			}
			if (tool === "execute_sql") {
				const sql = String(args.sql ?? "");
				if (/@@session\.time_zone/i.test(sql)) {
					return {
						json: {
							columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
							returned: 1,
							rows: [
								{
									sess_tz: "+08:00",
									sys_tz: "CST",
									db_now: "2026-12-06 10:30:00",
									utc_now: "2026-12-06 02:30:00",
								},
							],
						},
					};
				}
				if (/^\s*EXPLAIN\b/i.test(sql)) {
					return {
						json: {
							columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
							returned: 1,
							rows: [
								{
									id: 1,
									select_type: "SIMPLE",
									table: "sandbox_instances",
									type: "ref",
									key: "idx_app_id",
									rows: 500,
									Extra: null,
								},
							],
						},
					};
				}
			}
			return {
				json: {
					columns: ["status", "cnt"],
					returned: 2,
					rows: [
						{ status: "RUNNING", cnt: 500 },
						{ status: "FAILED", cnt: 123 },
					],
				},
			};
		};

		harness.zhiyan.onToolCall = (_tool, args) => {
			upstreamCalls += 1;
			const jsonContent = String(args.json_content ?? "");
			if (jsonContent.includes("Telemetry system initialized")) {
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										service_name: "sandhub",
										service_version: "v20261206.big",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			return {
				json: {
					hits: {
						total: { value: 5000, relation: "eq" },
						hits: Array.from({ length: 20 }, (_, i) => ({
							_source: {
								"@timestamp": `2026-12-06T10:15:${String(i).padStart(2, "0")}+08:00`,
								level: "ERROR",
								message: `智研大响应样本-${i}-` + "详细错误上下文说明".repeat(30),
							},
						})),
					},
					aggregations: {
						by_minute: {
							buckets: Array.from({ length: 30 }, (_, i) => ({
								key_as_string: `2026-12-06T10:${String(i).padStart(2, "0")}:00+08:00`,
								doc_count: 100 + i,
							})),
						},
						by_error: {
							buckets: Array.from({ length: 25 }, (_, i) => ({
								key: `超长错误类型名称_ErrorCategory_${i}_${"异常详情".repeat(6)}`,
								doc_count: 500 - i,
							})),
						},
						by_action: {
							buckets: Array.from({ length: 20 }, (_, i) => ({
								key: `StartSandboxInstanceVariant_${i}`,
								doc_count: 200 - i,
							})),
						},
					},
				},
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();

			const first = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					app_id: "app-big",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(first.isError, false, first.text);
			assert.ok(
				Buffer.byteLength(first.text, "utf8") <= 4096,
				`Expected <= 4096 UTF-8 bytes, got ${Buffer.byteLength(first.text, "utf8")}`,
			);
			assert.match(first.text.split("\n")[0], /^service_version:\s*v20261206\.big\b/);
			// Later section (SQL) was NOT starved by huge Zhiyan agg tables!
			assert.match(first.text, /SandHub Instance Status \(SQL\)/);

			const spillPath = extractSpillPath(first.text);
			assert.equal(statSync(harness.spillDir).mode & 0o777, 0o700);
			assert.equal(statSync(spillPath).mode & 0o777, 0o600);
			const spilled = JSON.parse(readFileSync(spillPath, "utf8")) as {
				sources: Record<string, unknown>;
			};
			assert.ok(spilled.sources.zhiyan_sandhub_errors);
			assert.ok(spilled.sources.ags_agr_error_samples);
			assert.ok(spilled.sources.sandhub_instance_status_sql);

			// 60s dedup: identical call uses 0 additional upstream calls and marks cached: true
			const callsAfterFirst = upstreamCalls;
			const second = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					app_id: "app-big",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
				}),
			);
			assert.equal(second.isError, false);
			assert.equal(upstreamCalls, callsAfterFirst);
			assert.match(second.text.split("\n")[0], /cached:\s*true/);
			assert.ok(Buffer.byteLength(second.text, "utf8") <= 4096);

			// no_cache: true forces fresh upstream fetch
			const third = extractMcpText(
				await client.callTool("snapshot", {
					mode: "create-drop",
					region: "sh",
					app_id: "app-big",
					start_time: "2026-12-06T10:00:00+08:00",
					end_time: "2026-12-06T10:30:00+08:00",
					no_cache: true,
				}),
			);
			assert.equal(third.isError, false);
			assert.ok(upstreamCalls > callsAfterFirst);
			assert.equal(third.text.split("\n")[0].includes("cached: true"), false);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("single-region snapshot attaches region_group for agr* sources (not cube) and merges 41m latency-cpu waves into CST wide table preserving anchor + slow peak + cross-service slow SQL", async () => {
		const harness = await startFakeUpstreams();
		const agsLogCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const startMs = Date.parse("2026-12-04T17:20:00.000Z"); // 2026-12-05 01:20 CST

		harness.ags.onToolCall = (tool, args) => {
			if (tool === "query_log_histogram" || tool === "search_logs") {
				agsLogCalls.push({ tool, args });
				assertLiveAgsLogArgs(tool, args);
			}
			if (tool === "query_log_histogram") {
				return {
					json: {
						total_count: 150,
						buckets: [
							{ start_ms: Date.parse("2026-12-05T01:40:00+08:00"), count: 150 },
						],
					},
				};
			}
			return { json: { logs: [] } };
		};

		harness.zhiyan.onToolCall = (_tool, args) => {
			const body = String(args.json_content ?? "");
			if (body.includes("Telemetry system initialized")) {
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										"@timestamp": "2026-12-04T23:24:52+08:00",
										service_name: "sandhub",
										service_version: "v20261204.1",
										message: "Telemetry system initialized",
									},
								},
							],
						},
					},
				};
			}
			if (body.includes("by_service")) {
				return {
					json: {
						hits: { total: { value: 10000, relation: "gte" }, hits: [] },
						aggregations: {
							by_service: {
								buckets: [
									{ key: "apikey-service", doc_count: 9473 },
									{ key: "sandhub", doc_count: 3558 },
									{ key: "billing-worker", doc_count: 60 },
								],
							},
							by_file: {
								buckets: [
									{
										key: "/data/orange-ci/workspace/sandhub/internal/component/billing/cursor.go",
										doc_count: 1454,
									},
								],
							},
						},
					},
				};
			}
			// 41-minute series with peak at 01:40 (index 20)
			const volBuckets = Array.from({ length: 41 }, (_, i) => ({
				key_as_string: new Date(startMs + i * 60_000).toISOString(),
				doc_count: i === 6 ? 2245964 : 1800000,
			}));
			const slowBuckets = Array.from({ length: 41 }, (_, i) => ({
				key_as_string: new Date(startMs + i * 60_000).toISOString(),
				doc_count: i === 20 ? 3558 : 15,
			}));
			const bgBuckets = Array.from({ length: 41 }, (_, i) => ({
				key_as_string: new Date(startMs + i * 60_000).toISOString(),
				doc_count: i === 0 ? 19820 : 10000,
			}));
			return {
				json: {
					hits: { total: { value: 10000, relation: "gte" }, hits: [] },
					aggregations: {
						log_volume_1m: { buckets: volBuckets },
						slow_calls: {
							doc_count: 4158,
							per_minute: { buckets: slowBuckets },
							by_file: {
								buckets: [
									{
										key: "/data/orange-ci/workspace/sandhub/internal/component/billing/cursor.go",
										doc_count: 1454,
									},
									{
										key: "/data/orange-ci/workspace/sandhub/internal/repository/asyncdb/worker.go",
										doc_count: 778,
									},
								],
							},
						},
						background_scans: {
							doc_count: 419820,
							per_minute: { buckets: bgBuckets },
						},
					},
				},
			};
		};

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const out = extractMcpText(
				await client.callTool("snapshot", {
					mode: "latency-cpu",
					region: "sh",
					around: "2026-12-05 01:40:00",
					window_min: 20,
				}),
			);
			assert.equal(out.isError, false, out.text);
			assert.ok(Buffer.byteLength(out.text, "utf8") <= 4096);

			// agr* log calls must send both region and region_group:"domestic"
			assert.ok(agsLogCalls.length >= 2);
			for (const c of agsLogCalls) {
				assert.equal(c.args.region, "ap-shanghai");
				assert.equal(c.args.region_group, "domestic");
			}

			// Merged CST wide-table preserves 01:40 anchor & peak slow_calls, top files, and cross-service slow SQL
			assert.match(out.text, /\| CST \| log_volume \| slow_calls \| background_scans \|/);
			assert.match(out.text, /\| 12-05 01:40 \| 1800000 \| 3558 \| 10000 \|/);
			assert.match(out.text, /billing\/cursor\.go \(1454\)/);
			assert.match(out.text, /Zhiyan Cross-Service Slow SQL/);
			assert.match(out.text, /`apikey-service` \(9473\)/);
			assert.match(out.text, /AGS agr-billing-worker Log Histogram/);

			// trace-id on single region must NOT attach region_group to cube source
			agsLogCalls.length = 0;
			const traceOut = extractMcpText(
				await client.callTool("snapshot", {
					mode: "trace-id",
					region: "sh",
					request_id: "req-cube-check",
					last: "15m",
				}),
			);
			assert.equal(traceOut.isError, false, traceOut.text);
			const cubeCall = agsLogCalls.find((c) => c.args.source === "cube");
			assert.ok(cubeCall, "Expected cube search_logs call");
			assert.equal(cubeCall.args.region, "ap-shanghai");
			assert.equal("region_group" in cubeCall.args, false);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});
