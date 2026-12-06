import assert from "node:assert/strict";
import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";

import {
	runCli,
	spawnMcpClient,
	startFakeUpstreams,
	wrapLiveSearchLog,
} from "./helpers/fake-mcp-upstreams.ts";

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

const BUILTIN_REGION_CASES: Array<{
	shortCode: string;
	cloudRegion: string;
	prefix: string;
}> = [
	{ shortCode: "gz", cloudRegion: "ap-guangzhou", prefix: "apm_18826_gz_e1b1" },
	{ shortCode: "sh", cloudRegion: "ap-shanghai", prefix: "apm_18826_sh_c9fb" },
	{ shortCode: "nj", cloudRegion: "ap-nanjing", prefix: "apm_18826_nj_6172" },
	{ shortCode: "bj", cloudRegion: "ap-beijing", prefix: "apm_18826_bj_bbd5" },
	{ shortCode: "cq", cloudRegion: "ap-chongqing", prefix: "apm_18826_cq_9caf" },
	{ shortCode: "sg", cloudRegion: "ap-singapore", prefix: "apm_18826_sg_8218" },
	{ shortCode: "hk", cloudRegion: "ap-hongkong", prefix: "apm_18826_hk_289e" },
	{ shortCode: "jp", cloudRegion: "ap-tokyo", prefix: "apm_18826_jp_3deb" },
	{ shortCode: "jb", cloudRegion: "ap-johorbahru", prefix: "apm_18826_jb_5b77" },
	{ shortCode: "use", cloudRegion: "na-ashburn", prefix: "apm_18826_use_386c" },
	{ shortCode: "de", cloudRegion: "eu-frankfurt", prefix: "apm_18826_de_484d" },
	{
		shortCode: "sa",
		cloudRegion: "me-saudi-arabia",
		prefix: "apm_18826_sa_d7a2",
	},
];

test("zhiyan_search resolves all 12 built-in regions (short & cloud codes, log & trace) with 0 metadata calls, and passes through custom index_name_list", async (t) => {
	await t.test(
		"resolves all 12 built-in regions via short codes and cloud codes for log & trace with 0 GetDataflowListByProjectId calls",
		async () => {
			const harness = await startFakeUpstreams();
			const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
			harness.zhiyan.onToolCall = (tool, args) => {
				calls.push({ tool, args });
				return {
					json: wrapLiveSearchLog({
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_index: (args.index_name_list as string[])[0],
									_id: "doc-1",
									_score: 1.0,
									_source: {
										"@timestamp": 1796488020382,
										level: "ERROR",
										"@message": "sandbox create timeout via live @message",
									},
								},
							],
						},
					}),
				};
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				for (const tc of BUILTIN_REGION_CASES) {
					// Short code -> _log
					const logRes = extractMcpText(
						await client.callTool("zhiyan_search", {
							region: tc.shortCode,
							query: `level:ERROR AND region:${tc.shortCode}`,
							start_time: "2026-12-06T10:00:00+08:00",
							end_time: "2026-12-06T10:30:00+08:00",
						}),
					);
					assert.equal(logRes.isError, false, logRes.text);
					assert.match(logRes.text, /sandbox create timeout via live @message/);
					assert.equal(calls.at(-1)?.args.raw_json, true);
					assert.deepEqual(calls.at(-1)?.args.index_name_list, [
						`${tc.prefix}_log`,
					]);

					// Cloud region -> _trace
					const traceRes = extractMcpText(
						await client.callTool("zhiyan_search", {
							region: tc.cloudRegion,
							index_type: "trace",
							query: `trace_id:tr-${tc.shortCode}`,
							start_time: "2026-12-06T10:00:00+08:00",
							end_time: "2026-12-06T10:30:00+08:00",
						}),
					);
					assert.equal(traceRes.isError, false, traceRes.text);
					assert.deepEqual(calls.at(-1)?.args.index_name_list, [
						`${tc.prefix}_trace`,
					]);
				}

				// Zero metadata discovery calls
				const discoveryCalls = calls.filter(
					(c) => c.tool !== "SearchLog",
				);
				assert.deepEqual(discoveryCalls, []);
				assert.equal(calls.length, BUILTIN_REGION_CASES.length * 2);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"passes through custom index_name_list bypassing project 18826 mapping in both MCP and CLI",
		async () => {
			const harness = await startFakeUpstreams();
			const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
			harness.zhiyan.onToolCall = (tool, args) => {
				calls.push({ tool, args });
				return {
					json: {
						hits: {
							total: { value: 2, relation: "eq" },
							hits: [
								{
									_index: "custom_proj_9999_log",
									_source: {
										"@timestamp": "2026-12-06T10:01:00+08:00",
										message: "custom project log entry",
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
				const mcpRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						index_name_list: ["custom_proj_9999_log", "custom_proj_9999_extra"],
						query: "status:500",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:30:00+08:00",
					}),
				);
				assert.equal(mcpRes.isError, false, mcpRes.text);
				assert.deepEqual(calls[0]?.args.index_name_list, [
					"custom_proj_9999_log",
					"custom_proj_9999_extra",
				]);

				const cliRes = await runCli(
					[
						"zhiyan",
						"--index-name-list",
						"other_proj_42_log",
						"--query",
						"timeout",
						"--start-time",
						"2026-12-06T10:00:00+08:00",
						"--end-time",
						"2026-12-06T10:30:00+08:00",
					],
					{ env: harness.env },
				);
				assert.equal(cliRes.code, 0, cliRes.stderr);
				assert.deepEqual(calls[1]?.args.index_name_list, ["other_proj_42_log"]);
				assert.equal(
					calls.every((c) => c.tool === "SearchLog"),
					true,
				);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

test("zhiyan_search discovers unknown regions via GetDataflowListByProjectId(18826) with 24h atomic cache", async (t) => {
	await t.test(
		"discovers unknown region once, writes atomic 0600 cache, reuses across processes within 24h, and refreshes after 24h TTL",
		async () => {
			const harness = await startFakeUpstreams();
			let discoveryCalls = 0;
			let discoveryVersion = 1;
			const searchIndexes: string[][] = [];

			harness.zhiyan.onToolCall = (tool, args) => {
				if (tool === "GetDataflowListByProjectId") {
					discoveryCalls += 1;
					assert.equal(args.projectId, 18826);
					assert.equal(args.project_id, undefined);
					const suffix = discoveryVersion === 1 ? "ab12" : "cd34";
					return {
						json: {
							dataflowName: [
								`apm_18826_qy_${suffix}_log`,
								`apm_18826_qy_${suffix}_trace`,
							],
						},
					};
				}
				searchIndexes.push(args.index_name_list as string[]);
				return {
					json: wrapLiveSearchLog({
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [
								{
									_source: {
										"@timestamp": 1796488120000,
										"@message": "qy log hit",
									},
								},
							],
						},
					}),
				};
			};

			try {
				// 1st call (CLI #1): unknown region "ap-qingyuan" triggers 1 discovery call
				const r1 = await runCli(
					[
						"zhiyan",
						"--region",
						"ap-qingyuan",
						"--query",
						"level:ERROR",
						"--start-time",
						"2026-12-06T10:00:00+08:00",
						"--end-time",
						"2026-12-06T10:30:00+08:00",
					],
					{ env: harness.env },
				);
				assert.equal(r1.code, 0, r1.stderr);
				assert.equal(discoveryCalls, 1);
				assert.deepEqual(searchIndexes[0], ["apm_18826_qy_ab12_log"]);

				// Verify atomic cache file exists with 0700 dir / 0600 file and zero leftover .tmp files
				assert.equal(statSync(harness.cacheDir).mode & 0o777, 0o700);
				const cacheFiles = readdirSync(harness.cacheDir);
				assert.equal(
					cacheFiles.some((f) => f.endsWith(".tmp")),
					false,
					`Expected no leftover .tmp files, got ${cacheFiles.join(", ")}`,
				);
				const cacheFile = path.join(harness.cacheDir, "zhiyan-region-map.json");
				assert.equal(existsSync(cacheFile), true);
				assert.equal(statSync(cacheFile).mode & 0o777, 0o600);

				// 2nd call (separate process, short code "qy" + trace): hits 24h disk cache with 0 discovery calls
				const r2 = await runCli(
					[
						"zhiyan",
						"--region",
						"qy",
						"--index-type",
						"trace",
						"--query",
						"trace_id:abc",
						"--start-time",
						"2026-12-06T10:00:00+08:00",
						"--end-time",
						"2026-12-06T10:30:00+08:00",
					],
					{ env: harness.env },
				);
				assert.equal(r2.code, 0, r2.stderr);
				assert.equal(discoveryCalls, 1);
				assert.deepEqual(searchIndexes[1], ["apm_18826_qy_ab12_trace"]);

				// Expire cache by backdating cachedAt > 24h
				const cacheJson = JSON.parse(readFileSync(cacheFile, "utf8")) as {
					entries: Record<string, { cachedAt: number }>;
				};
				const staleTs = Date.now() - 25 * 60 * 60 * 1000;
				for (const entry of Object.values(cacheJson.entries)) {
					entry.cachedAt = staleTs;
				}
				writeFileSync(cacheFile, JSON.stringify(cacheJson), { mode: 0o600 });

				// 3rd call: expired TTL triggers fresh discovery and picks up updated index
				discoveryVersion = 2;
				const r3 = await runCli(
					[
						"zhiyan",
						"--region",
						"ap-qingyuan",
						"--query",
						"level:WARN",
						"--start-time",
						"2026-12-06T10:00:00+08:00",
						"--end-time",
						"2026-12-06T10:30:00+08:00",
					],
					{ env: harness.env },
				);
				assert.equal(r3.code, 0, r3.stderr);
				assert.equal(discoveryCalls, 2);
				assert.deepEqual(searchIndexes[2], ["apm_18826_qy_cd34_log"]);
			} finally {
				await harness.close();
			}
		},
	);

	await t.test(
		"returns UNKNOWN_REGION when discovery finds no matching dataflow for an unmapped region",
		async () => {
			const harness = await startFakeUpstreams();
			let discoveryCalls = 0;
			harness.zhiyan.onToolCall = (tool) => {
				if (tool === "GetDataflowListByProjectId") {
					discoveryCalls += 1;
					return {
						json: [{ index_name: "apm_18826_sh_c9fb_log", region: "ap-shanghai" }],
					};
				}
				return { json: { hits: { total: 0, hits: [] } } };
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "ap-mars-9",
						query: "error",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:30:00+08:00",
					}),
				);
				assert.equal(res.isError, true);
				assert.equal(discoveryCalls, 1);
				const err = JSON.parse(res.text) as { error?: { code?: string } };
				assert.equal(err.error?.code, "UNKNOWN_REGION");
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

test("zhiyan_search expands relative/anchor time windows (+08:00 RFC3339) and auto-rewrites ES aggs queries", async (t) => {
	await t.test(
		"expands last (30m, 2h) and around + window_min (naive & RFC3339) to +08:00 RFC3339",
		async () => {
			const harness = await startFakeUpstreams();
			const captured: Array<Record<string, unknown>> = [];
			harness.zhiyan.onToolCall = (_tool, args) => {
				captured.push(args);
				return {
					json: {
						hits: {
							total: { value: 1, relation: "eq" },
							hits: [{ _source: { message: "ok" } }],
						},
					},
				};
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				// Table-driven `last` cases
				const lastCases: Array<{ last: string; expectedMs: number }> = [
					{ last: "30m", expectedMs: 30 * 60 * 1000 },
					{ last: "2h", expectedMs: 2 * 60 * 60 * 1000 },
					{ last: "90s", expectedMs: 90 * 1000 },
				];
				for (const tc of lastCases) {
					const before = Date.now();
					const res = extractMcpText(
						await client.callTool("zhiyan_search", {
							region: "sh",
							query: `level:ERROR AND tc:${tc.last}`,
							last: tc.last,
						}),
					);
					const after = Date.now();
					assert.equal(res.isError, false, res.text);
					const sent = captured.at(-1)!;
					const startStr = String(sent.start_time);
					const endStr = String(sent.end_time);
					assert.match(startStr, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
					assert.match(endStr, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
					const startMs = Date.parse(startStr);
					const endMs = Date.parse(endStr);
					assert.equal(endMs - startMs, tc.expectedMs);
					assert.ok(endMs >= before - 2000 && endMs <= after + 2000);
				}

				// Table-driven `around` + `window_min` cases
				const aroundCases: Array<{
					label: string;
					around: string;
					window_min?: number;
					expectedStart: string;
					expectedEnd: string;
				}> = [
					{
						label: "naive datetime defaults to +08:00 with window_min=10",
						around: "2026-12-06 14:30:00",
						window_min: 10,
						expectedStart: "2026-12-06T14:20:00+08:00",
						expectedEnd: "2026-12-06T14:40:00+08:00",
					},
					{
						label: "RFC3339 UTC Z anchor expands to +08:00 with default window_min=15",
						around: "2026-12-06T06:30:00Z",
						expectedStart: "2026-12-06T14:15:00+08:00",
						expectedEnd: "2026-12-06T14:45:00+08:00",
					},
					{
						label: "RFC3339 +08:00 anchor with window_min=5",
						around: "2026-12-06T00:02:00+08:00",
						window_min: 5,
						expectedStart: "2026-12-05T23:57:00+08:00",
						expectedEnd: "2026-12-06T00:07:00+08:00",
					},
				];
				for (const tc of aroundCases) {
					const args: Record<string, unknown> = {
						region: "gz",
						query: `around_case:"${tc.label}"`,
						around: tc.around,
					};
					if (tc.window_min !== undefined) args.window_min = tc.window_min;
					const res = extractMcpText(
						await client.callTool("zhiyan_search", args),
					);
					assert.equal(res.isError, false, `${tc.label}: ${res.text}`);
					const sent = captured.at(-1)!;
					assert.equal(sent.start_time, tc.expectedStart, tc.label);
					assert.equal(sent.end_time, tc.expectedEnd, tc.label);
				}
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"auto-sets size:0 and always enforces raw_json:true for aggs and default searches (allowing raw_json:false only when explicit without aggs)",
		async () => {
			const harness = await startFakeUpstreams();
			const captured: Array<Record<string, unknown>> = [];
			harness.zhiyan.onToolCall = (_tool, args) => {
				captured.push(args);
				return {
					json: wrapLiveSearchLog({
						hits: { total: { value: 42, relation: "eq" }, hits: [] },
						aggregations: {
							by_code: {
								buckets: [{ key: "502", doc_count: 42 }],
							},
						},
					}),
				};
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				const aggCases: Array<{
					label: string;
					params: Record<string, unknown>;
					expectedSize: number;
					expectedRawJson: boolean;
				}> = [
					{
						label: "aggs without size -> auto size:0 & raw_json:true",
						params: {
							region: "sh",
							last: "1h",
							json_content: JSON.stringify({
								query: { match_all: {} },
								aggs: { by_code: { terms: { field: "status" } } },
							}),
						},
						expectedSize: 0,
						expectedRawJson: true,
					},
					{
						label: "aggregations key without size -> auto size:0 & raw_json:true",
						params: {
							region: "sh",
							last: "1h",
							json_content: JSON.stringify({
								query: { term: { service_name: "sandhub" } },
								aggregations: { by_code: { terms: { field: "status" } } },
							}),
						},
						expectedSize: 0,
						expectedRawJson: true,
					},
					{
						label: "aggs with explicit size:0 still forces raw_json:true",
						params: {
							region: "sh",
							last: "1h",
							json_content: JSON.stringify({
								size: 0,
								query: { match_all: {} },
								aggs: { by_code: { terms: { field: "status" } } },
							}),
						},
						expectedSize: 0,
						expectedRawJson: true,
					},
					{
						label: "aggs with explicit size inside json_content preserves size and sends raw_json:true",
						params: {
							region: "sh",
							last: "10m",
							json_content: JSON.stringify({
								size: 5,
								query: { term: { service_name: "sandhub" } },
								aggs: { by_code: { terms: { field: "status" } } },
							}),
						},
						expectedSize: 5,
						expectedRawJson: true,
					},
					{
						label: "aggs with explicit raw_json:false still forces raw_json:true",
						params: {
							region: "sh",
							last: "10m",
							size: 3,
							raw_json: false,
							json_content: JSON.stringify({
								query: { term: { service_name: "sandhub" } },
								aggs: { by_code: { terms: { field: "status" } } },
							}),
						},
						expectedSize: 3,
						expectedRawJson: true,
					},
					{
						label: "plain non-agg search without raw_json defaults to raw_json:true",
						params: {
							region: "sh",
							last: "10m",
							query: "level:ERROR",
						},
						expectedSize: 20,
						expectedRawJson: true,
					},
					{
						label: "plain non-agg search with explicit raw_json:false honors raw_json:false",
						params: {
							region: "sh",
							last: "10m",
							query: "level:WARN",
							raw_json: false,
						},
						expectedSize: 20,
						expectedRawJson: false,
					},
				];

				for (const tc of aggCases) {
					const res = extractMcpText(
						await client.callTool("zhiyan_search", tc.params),
					);
					assert.equal(res.isError, false, `${tc.label}: ${res.text}`);
					const sent = captured.at(-1)!;
					const sentBody = JSON.parse(String(sent.json_content)) as {
						size?: number;
					};
					assert.equal(sentBody.size, tc.expectedSize, tc.label);
					assert.equal(sent.raw_json, tc.expectedRawJson, tc.label);
				}
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

test("zhiyan_search rejects invalid time windows and overly wide scans locally with 0 upstream calls", async (t) => {
	const rejectCases: Array<{
		label: string;
		params: Record<string, unknown>;
		expectedCode: string;
	}> = [
		{
			label: "start_time equal to end_time",
			params: {
				region: "sh",
				query: "level:ERROR",
				start_time: "2026-12-06T10:00:00+08:00",
				end_time: "2026-12-06T10:00:00+08:00",
			},
			expectedCode: "INVALID_TIME_WINDOW",
		},
		{
			label: "start_time after end_time",
			params: {
				region: "sh",
				query: "level:ERROR",
				start_time: "2026-12-06T11:00:00+08:00",
				end_time: "2026-12-06T10:00:00+08:00",
			},
			expectedCode: "INVALID_TIME_WINDOW",
		},
		{
			label: "unfiltered empty query > 15m",
			params: {
				region: "sh",
				last: "16m",
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
		{
			label: "unfiltered '*' query > 15m",
			params: {
				region: "sh",
				query: "*",
				last: "30m",
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
		{
			label: "unfiltered '*:*' query > 15m",
			params: {
				region: "sh",
				query: "*:*",
				last: "20m",
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
		{
			label: "unfiltered match_all json_content > 15m",
			params: {
				region: "sh",
				last: "16m",
				json_content: JSON.stringify({ query: { match_all: {} } }),
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
		{
			label: "unfiltered aggs with explicit size > 0 (non-pure-agg) > 15m",
			params: {
				region: "sh",
				last: "20m",
				json_content: JSON.stringify({
					size: 10,
					query: { match_all: {} },
					aggs: { by_lvl: { terms: { field: "level" } } },
				}),
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
		{
			label: "filtered raw log search > 6h",
			params: {
				region: "sh",
				query: "level:ERROR",
				start_time: "2026-12-06T00:00:00+08:00",
				end_time: "2026-12-06T06:00:01+08:00",
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
		{
			label: "pure aggregation (auto size:0) > 24h",
			params: {
				region: "sh",
				start_time: "2026-12-05T00:00:00+08:00",
				end_time: "2026-12-06T00:00:01+08:00",
				json_content: JSON.stringify({
					query: { match_all: {} },
					aggs: { by_code: { terms: { field: "status" } } },
				}),
			},
			expectedCode: "QUERY_WINDOW_TOO_WIDE",
		},
	];

	await t.test("rejects every violating case with 0 upstream HTTP calls", async () => {
		const harness = await startFakeUpstreams();
		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			for (const tc of rejectCases) {
				const res = extractMcpText(
					await client.callTool("zhiyan_search", tc.params),
				);
				assert.equal(res.isError, true, `Expected error for: ${tc.label}`);
				const parsed = JSON.parse(res.text) as { error?: { code?: string } };
				assert.equal(parsed.error?.code, tc.expectedCode, tc.label);
			}
			assert.equal(harness.zhiyan.requests.length, 0);
		} finally {
			await client.close();
			await harness.close();
		}
	});

	await t.test("allows exact boundary windows (15m unfiltered, 6h filtered raw, 24h pure agg)", async () => {
		const harness = await startFakeUpstreams();
		harness.zhiyan.onToolCall = () => ({
			json: {
				hits: {
					total: { value: 1, relation: "eq" },
					hits: [{ _source: { message: "boundary ok" } }],
				},
			},
		});

		const allowCases: Array<{ label: string; params: Record<string, unknown> }> =
			[
				{
					label: "unfiltered '*' at exact 15m",
					params: {
						region: "sh",
						query: "*",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:15:00+08:00",
					},
				},
				{
					label: "filtered raw logs at exact 6h",
					params: {
						region: "sh",
						query: "level:ERROR",
						start_time: "2026-12-06T04:00:00+08:00",
						end_time: "2026-12-06T10:00:00+08:00",
					},
				},
				{
					label: "service_name filtered raw logs at 1h",
					params: {
						region: "sh",
						service_name: "sandhub",
						last: "1h",
					},
				},
				{
					label: "unfiltered pure agg (auto size:0) at exact 24h",
					params: {
						region: "sh",
						start_time: "2026-12-05T10:00:00+08:00",
						end_time: "2026-12-06T10:00:00+08:00",
						json_content: JSON.stringify({
							query: { match_all: {} },
							aggs: { by_code: { terms: { field: "status" } } },
						}),
					},
				},
			];

		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			for (const tc of allowCases) {
				const res = extractMcpText(
					await client.callTool("zhiyan_search", tc.params),
				);
				assert.equal(res.isError, false, `${tc.label}: ${res.text}`);
			}
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("zhiyan_search runs automatic 0-hit match_all (size:0) probe to distinguish empty window vs filter mismatch", async (t) => {
	await t.test(
		"reports empty window vs non-empty filter mismatch and skips probe when hits > 0",
		async () => {
			const harness = await startFakeUpstreams();
			let probeBehavior: "empty" | "has_logs" | "probe_error" = "empty";
			const searchCalls: Array<Record<string, unknown>> = [];

			harness.zhiyan.onToolCall = (_tool, args) => {
				searchCalls.push(args);
				const body = JSON.parse(String(args.json_content)) as {
					size?: number;
					query?: Record<string, unknown>;
				};
				const isMatchAllProbe =
					body.size === 0 &&
					Boolean(body.query && "match_all" in body.query);

				if (isMatchAllProbe) {
					if (probeBehavior === "probe_error") {
						return { httpStatus: 500, httpBody: '{"error":"probe boom"}' };
					}
					if (probeBehavior === "empty") {
						return {
							json: {
								hits: { total: { value: 0, relation: "eq" }, hits: [] },
							},
						};
					}
					return {
						json: {
							hits: { total: { value: 12345, relation: "gte" }, hits: [] },
						},
					};
				}

				const queryText = JSON.stringify(body.query ?? {});
				if (queryText.includes("HIT_ME")) {
					return {
						json: {
							hits: {
								total: { value: 3, relation: "eq" },
								hits: [{ _source: { message: "HIT_ME ok" } }],
							},
						},
					};
				}
				return {
					json: {
						hits: { total: { value: 0, relation: "eq" }, hits: [] },
					},
				};
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				// Case 1: 0 hits + match_all returns 0 -> window has no logs reported
				probeBehavior = "empty";
				searchCalls.length = 0;
				const emptyRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "wrong_field:abc",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:30:00+08:00",
					}),
				);
				assert.equal(emptyRes.isError, false, emptyRes.text);
				assert.equal(searchCalls.length, 2);
				assert.deepEqual(searchCalls[1].index_name_list, searchCalls[0].index_name_list);
				assert.equal(searchCalls[1].start_time, searchCalls[0].start_time);
				assert.equal(searchCalls[1].end_time, searchCalls[0].end_time);
				assert.equal(searchCalls[1].raw_json, true);
				assert.deepEqual(JSON.parse(String(searchCalls[1].json_content)), {
					size: 0,
					query: { match_all: {} },
				});
				assert.match(emptyRes.text, /窗口内无日志上报/);

				// Case 2: 0 hits + match_all returns 12345+ -> filter mismatch diagnosis
				probeBehavior = "has_logs";
				searchCalls.length = 0;
				const mismatchRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "bad_field_name:xyz",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:30:00+08:00",
					}),
				);
				assert.equal(mismatchRes.isError, false, mismatchRes.text);
				assert.equal(searchCalls.length, 2);
				assert.match(mismatchRes.text, /12345\+/);
				assert.match(mismatchRes.text, /过滤条件未命中/);
				assert.match(mismatchRes.text, /字段名|全文检索/);

				// Case 3: hits > 0 -> NO probe fired
				searchCalls.length = 0;
				const hitRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "HIT_ME",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:30:00+08:00",
					}),
				);
				assert.equal(hitRes.isError, false, hitRes.text);
				assert.equal(searchCalls.length, 1);

				// Case 4: probe itself fails -> primary 0-hit result still returns gracefully
				probeBehavior = "probe_error";
				searchCalls.length = 0;
				const degradedRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "probe_degrade_case",
						start_time: "2026-12-06T10:00:00+08:00",
						end_time: "2026-12-06T10:30:00+08:00",
					}),
				);
				assert.equal(degradedRes.isError, false, degradedRes.text);
				assert.equal(searchCalls.length, 2);
				assert.match(degradedRes.text, /0-hit probe failed/i);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

test("zhiyan_search emits Chongqing no-CLS routing note and routes to apm_18826_cq_9caf_log", async () => {
	const harness = await startFakeUpstreams();
	const captured: Array<Record<string, unknown>> = [];
	harness.zhiyan.onToolCall = (_tool, args) => {
		captured.push(args);
		return {
			json: {
				hits: {
					total: { value: 2, relation: "eq" },
					hits: [
						{
							_source: {
								"@timestamp": "2026-12-06T10:05:00+08:00",
								service_name: "sandhub",
								message: "cq log line",
							},
						},
					],
				},
			},
		};
	};

	const cases: Array<{
		label: string;
		params: Record<string, unknown>;
		expectedIndex: string;
		expectNoClsNote: boolean;
		expectNoServiceNameFilter?: boolean;
	}> = [
		{
			label: "cq + source=agr + query (must NOT inject service_name=agr into ES DSL)",
			params: {
				region: "cq",
				source: "agr",
				query: "CreateSandbox",
				last: "30m",
			},
			expectedIndex: "apm_18826_cq_9caf_log",
			expectNoClsNote: true,
			expectNoServiceNameFilter: true,
		},
		{
			label: "ap-chongqing + source=sandhub within 10m without extra query (must NOT inject service_name)",
			params: {
				region: "ap-chongqing",
				source: "sandhub",
				last: "10m",
			},
			expectedIndex: "apm_18826_cq_9caf_log",
			expectNoClsNote: true,
			expectNoServiceNameFilter: true,
		},
		{
			label: "ap-chongqing + service_name=sandhub",
			params: {
				region: "ap-chongqing",
				service_name: "sandhub",
				last: "30m",
			},
			expectedIndex: "apm_18826_cq_9caf_log",
			expectNoClsNote: true,
		},
		{
			label: "cq + plain query",
			params: {
				region: "cq",
				query: "timeout",
				last: "30m",
			},
			expectedIndex: "apm_18826_cq_9caf_log",
			expectNoClsNote: true,
		},
		{
			label: "sh + source=agr should NOT show Chongqing note or inject service_name",
			params: {
				region: "sh",
				source: "agr",
				query: "timeout",
				last: "30m",
			},
			expectedIndex: "apm_18826_sh_c9fb_log",
			expectNoClsNote: false,
			expectNoServiceNameFilter: true,
		},
	];

	const client = spawnMcpClient({ env: harness.env });
	try {
		await client.initialize();

		for (const tc of cases) {
			const res = extractMcpText(
				await client.callTool("zhiyan_search", tc.params),
			);
			assert.equal(res.isError, false, `${tc.label}: ${res.text}`);
			assert.deepEqual(
				captured.at(-1)?.index_name_list,
				[tc.expectedIndex],
				tc.label,
			);
			if (tc.expectNoServiceNameFilter) {
				const dsl = String(captured.at(-1)?.json_content ?? "");
				assert.equal(
					dsl.includes("service_name"),
					false,
					`${tc.label}: source hint must NOT inject service_name filter into ES DSL: ${dsl}`,
				);
			}
			assert.equal(
				res.text.includes("重庆无 CLS 投递"),
				tc.expectNoClsNote,
				`${tc.label}: ${res.text}`,
			);
			if (tc.expectNoClsNote) {
				assert.match(res.text, /apm_18826_cq_9caf_log/, tc.label);
			}
		}

		// CLI --source parity
		const cliRes = await runCli(
			[
				"zhiyan",
				"--region",
				"ap-chongqing",
				"--source",
				"agr",
				"--query",
				"timeout",
				"--last",
				"30m",
			],
			{ env: harness.env },
		);
		assert.equal(cliRes.code, 0, cliRes.stderr);
		assert.deepEqual(captured.at(-1)?.index_name_list, [
			"apm_18826_cq_9caf_log",
		]);
		assert.match(cliRes.stdout, /重庆无 CLS 投递/);
		assert.match(cliRes.stdout, /apm_18826_cq_9caf_log/);
	} finally {
		await client.close();
		await harness.close();
	}
});

test("zhiyan_search compacts ES aggregations into Markdown tables, strips ES metadata, enforces <=4096 UTF-8 bytes + 0600 spill, and honors 60s dedup/circuit breaker", async (t) => {
	await t.test(
		"renders bucket aggs (with metric/nested sub-aggs), keyed filters, and metric aggs as Markdown tables",
		async () => {
			const harness = await startFakeUpstreams();
			const rawEsPayload = {
				took: 18,
				hits: { total: { value: 350, relation: "eq" }, hits: [] },
				aggregations: {
					by_status: {
						doc_count_error_upper_bound: 0,
						sum_other_doc_count: 15,
						buckets: [
							{
								key: "502",
								doc_count: 210,
								avg_latency: { value: 412.5 },
								top_err: {
									buckets: [
										{ key: "upstream_reset", doc_count: 190 },
										{ key: "dial_timeout", doc_count: 20 },
									],
								},
							},
							{
								key: "504",
								doc_count: 125,
								avg_latency: { value: 10002.1 },
								top_err: {
									buckets: [{ key: "gateway_timeout", doc_count: 125 }],
								},
							},
						],
					},
					by_bucket_filters: {
						buckets: {
							create_fail: { doc_count: 88 },
							pool_exhausted: { doc_count: 12 },
						},
					},
					unique_instances: { value: 74 },
				},
			};

			harness.zhiyan.onToolCall = () => ({ json: rawEsPayload });

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						last: "1h",
						json_content: JSON.stringify({
							query: { match_all: {} },
							aggs: { by_status: { terms: { field: "status" } } },
						}),
					}),
				);
				assert.equal(res.isError, false, res.text);
				assert.ok(Buffer.byteLength(res.text, "utf8") <= 4096);

				// Markdown table headers & values for bucket agg + sub-aggs + keyed filters + scalar metric
				assert.match(res.text, /\|.*Key.*\|.*Count.*\|/);
				assert.match(res.text, /\| 502 \| 210 \|/);
				assert.match(res.text, /412\.5/);
				assert.match(res.text, /upstream_reset\(190\)/);
				assert.match(res.text, /\| create_fail \| 88 \|/);
				assert.match(res.text, /unique_instances.*74/);

				// Spill file exists with 0600 perms and contains untouched full raw JSON
				const spillMatch = res.text.match(/Full output:\s*(\S+)/);
				assert.ok(spillMatch, `Expected spill path in output:\n${res.text}`);
				const spillPath = spillMatch[1];
				assert.equal(statSync(harness.spillDir).mode & 0o777, 0o700);
				assert.equal(statSync(spillPath).mode & 0o777, 0o600);
				assert.deepEqual(
					JSON.parse(readFileSync(spillPath, "utf8")),
					rawEsPayload,
				);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"strips redundant ES metadata from hit samples, enforces <=4096 UTF-8 bytes on huge multi-byte responses, spills complete raw JSON, and redacts secrets",
		async () => {
			const harness = await startFakeUpstreams();
			const hugeResponse = {
				took: 42,
				hits: {
					total: { value: 120, relation: "eq" },
					hits: Array.from({ length: 40 }, (_, i) => ({
						_index: "apm_18826_sh_c9fb_log",
						_type: "_doc",
						_id: `es-internal-doc-id-${i}`,
						_score: 9.8765,
						_shard: "[apm_18826_sh_c9fb_log][0]",
						_node: "es-node-internal-99",
						_seq_no: 99000 + i,
						_primary_term: 3,
						sort: [1765000000000 + i],
						_source: {
							"@timestamp": `2026-12-06T10:00:${String(i % 60).padStart(2, "0")}+08:00`,
							"@version": "1",
							level: "ERROR",
							service_name: "sandhub",
							service_version: "v2.4.19",
							request_id: `req-${i}`,
							message: `线上沙箱创建失败样本-${i}：数据库连接超时与重试详情 ${"中".repeat(80)} secret=${harness.zhiyanToken}`,
							kubernetes: {
								pod: { name: `sandhub-pod-secret-noise-${i}` },
								namespace: "ags-prod",
								labels: { app: "sandhub", extra: "X".repeat(200) },
							},
							ecs: { version: "8.11.0" },
							agent: { name: "filebeat-noise", version: "8.11.0" },
							host: { name: "node-noise-hostname" },
						},
					})),
				},
			};
			assert.ok(
				Buffer.byteLength(JSON.stringify(hugeResponse), "utf8") > 20_000,
			);

			harness.zhiyan.onToolCall = () => ({ json: hugeResponse });

			try {
				const cli = await runCli(
					[
						"zhiyan",
						"--region",
						"sh",
						"--query",
						"level:ERROR",
						"--start-time",
						"2026-12-06T10:00:00+08:00",
						"--end-time",
						"2026-12-06T10:30:00+08:00",
					],
					{ env: harness.env },
				);
				assert.equal(cli.code, 0, cli.stderr);
				const rawStdoutBytes = Buffer.byteLength(cli.stdout, "utf8");
				assert.ok(
					rawStdoutBytes <= 4096,
					`Expected CLI stdout <= 4096 UTF-8 bytes, got ${rawStdoutBytes}`,
				);

				// High-signal hit content is present
				assert.match(cli.stdout, /sandhub/);
				assert.match(cli.stdout, /req-0/);
				assert.match(cli.stdout, /线上沙箱创建失败样本-0/);

				// Redundant ES envelope & infra metadata are stripped from compact output
				assert.equal(cli.stdout.includes("es-internal-doc-id-0"), false);
				assert.equal(cli.stdout.includes("es-node-internal-99"), false);
				assert.equal(cli.stdout.includes("filebeat-noise"), false);
				assert.equal(cli.stdout.includes("sandhub-pod-secret-noise-0"), false);

				// Zero secret leakage in stdout, stderr, AND spill file
				assert.equal(cli.stdout.includes(harness.zhiyanToken), false);
				assert.equal(cli.stderr.includes(harness.zhiyanToken), false);

				const spillMatch = cli.stdout.match(/Full output:\s*(\S+)/);
				assert.ok(
					spillMatch,
					`Expected spill path in CLI output:\n${cli.stdout}`,
				);
				const spillPath = spillMatch[1];
				assert.equal(statSync(spillPath).mode & 0o777, 0o600);
				const spilledText = readFileSync(spillPath, "utf8");
				assert.equal(spilledText.includes(harness.zhiyanToken), false);
				// Raw spill preserves full ES structure (all 40 hits + original _id/kubernetes fields)
				const spilledJson = JSON.parse(spilledText) as {
					hits: { hits: Array<{ _id: string }> };
				};
				assert.equal(spilledJson.hits.hits.length, 40);
				assert.equal(spilledJson.hits.hits[0]._id, "es-internal-doc-id-0");
			} finally {
				await harness.close();
			}
		},
	);

	await t.test(
		"honors 60s dedup, no_cache bypass, and 2-strike repeated failure circuit breaker",
		async () => {
			const harness = await startFakeUpstreams();
			let upstreamCalls = 0;
			harness.zhiyan.onToolCall = (_tool, args) => {
				upstreamCalls += 1;
				if (String(args.json_content).includes("TRIGGER_500")) {
					return { httpStatus: 500, httpBody: '{"error":"zhiyan es 500"}' };
				}
				return {
					json: {
						hits: {
							total: { value: upstreamCalls, relation: "eq" },
							hits: [{ _source: { message: `call-${upstreamCalls}` } }],
						},
					},
				};
			};

			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				const r1 = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "dedup_me",
						last: "30m",
					}),
				);
				assert.equal(r1.isError, false, r1.text);
				assert.equal(upstreamCalls, 1);
				assert.match(r1.text, /call-1/);

				// Identical call within 60s hits memory cache -> 0 new upstream calls
				const r2 = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "dedup_me",
						last: "30m",
					}),
				);
				assert.equal(r2.isError, false, r2.text);
				assert.equal(upstreamCalls, 1);
				assert.match(r2.text, /cached/i);

				// no_cache: true forces fresh fetch
				const r3 = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "dedup_me",
						last: "30m",
						no_cache: true,
					}),
				);
				assert.equal(r3.isError, false, r3.text);
				assert.equal(upstreamCalls, 2);
				assert.match(r3.text, /call-2/);

				// 2 consecutive identical failures -> 3rd short-circuits locally
				const f1 = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "TRIGGER_500",
						last: "30m",
					}),
				);
				assert.equal(f1.isError, true);
				assert.equal(upstreamCalls, 3);

				const f2 = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "TRIGGER_500",
						last: "30m",
					}),
				);
				assert.equal(f2.isError, true);
				assert.equal(upstreamCalls, 4);

				const f3 = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						query: "TRIGGER_500",
						last: "30m",
					}),
				);
				assert.equal(f3.isError, true);
				assert.equal(upstreamCalls, 4);
				const err = JSON.parse(f3.text) as { error?: { code?: string } };
				assert.equal(err.error?.code, "REPEATED_FAILURE_CIRCUIT_OPEN");
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"surfaces nested ES parse errors inside live { code: 0, data: [{ code: 230000, error }] } envelope",
		async () => {
			const harness = await startFakeUpstreams();
			harness.zhiyan.onToolCall = (name) => {
				if (name !== "SearchLog") return { json: {} };
				return {
					json: {
						code: 0,
						data: [
							{
								code: 230000,
								error: "ElasticSearch 查询失败 [response.code=400, parse_exception]",
								index: "apm_18826_gz_e1b1_log",
							},
						],
					},
				};
			};
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "gz",
						query: "bad:syntax:[",
						last: "15m",
					}),
				);
				assert.equal(res.isError, true);
				const payload = JSON.parse(res.text) as {
					error?: { code?: string; message?: string };
				};
				assert.equal(payload.error?.code, "UPSTREAM_TOOL_ERROR");
				assert.match(payload.error?.message ?? "", /parse_exception/);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"formats UTC date_histogram buckets as CST and surfaces late peaks + stats when >25 buckets",
		async () => {
			const harness = await startFakeUpstreams();
			const startMs = Date.parse("2026-12-04T17:00:00.000Z"); // 2026-12-05 01:00 CST
			const buckets = Array.from({ length: 60 }, (_, i) => ({
				key_as_string: new Date(startMs + i * 60_000).toISOString(),
				doc_count: i === 40 ? 9876 : 100 + (i % 5),
			}));
			harness.zhiyan.onToolCall = (name) => {
				if (name !== "SearchLog") return { json: {} };
				return {
					json: {
						hits: { total: { value: 10000, relation: "gte" }, hits: [] },
						aggregations: {
							by_1m: { buckets },
						},
					},
				};
			};
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						start_time: "2026-12-05T01:00:00+08:00",
						end_time: "2026-12-05T02:00:00+08:00",
						json_content: JSON.stringify({
							aggs: {
								by_1m: {
									date_histogram: { field: "@timestamp", fixed_interval: "1m" },
								},
							},
						}),
					}),
				);
				assert.equal(res.isError, false, res.text);
				assert.match(res.text, /\| CST \| Count \|/);
				assert.match(res.text, /Stats \(all 60 buckets\):.*max=9876 \(peak 12-05 01:40\)/);
				assert.match(res.text, /\| 12-05 01:40 \| 9876 \|/);
				// Boundary buckets are also preserved in CST
				assert.match(res.text, /\| 12-05 01:00 \|/);
				assert.match(res.text, /\| 12-05 01:59 \|/);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"renders nested bucket scalar metrics with readable _ns durations and formats _trace spans",
		async () => {
			const harness = await startFakeUpstreams();
			let callCount = 0;
			harness.zhiyan.onToolCall = (name) => {
				if (name !== "SearchLog") return { json: {} };
				callCount += 1;
				if (callCount === 1) {
					return {
						json: {
							hits: { total: { value: 10000, relation: "gte" }, hits: [] },
							aggregations: {
								per_2m: {
									buckets: [
										{
											key_as_string: "2026-12-04T17:40:00.000Z",
											doc_count: 793939,
											sum_dur_ns: { value: 12719570577521 },
											p99_ns: { values: { "99.0": 412699870.731 } },
											by_svc: {
												buckets: [
													{
														key: "service-a",
														doc_count: 585271,
														sum_dur_ns: { value: 4146000000000 },
													},
													{
														key: "service-b",
														doc_count: 195523,
														sum_dur_ns: { value: 8491000000000 },
													},
												],
											},
										},
									],
								},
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
										"@timestamp": 1796535792439,
										serviceName: "service-a",
										spanName: "HandleUnifiedAPI",
										traceID: "0123456789abcdef0123456789abcdef",
										duration: 19338433,
										errorCode: "0",
										message: "-",
										attributes: [
											{ key: "action", type: "string", value: "DescribeResourceList" },
											{ key: "service.version", type: "string", value: "v1.0.0" },
											{ key: "app_id", type: "int64", value: "1000000001" },
											{ key: "tps.tenant.id", type: "string", value: "ignored-noise" },
										],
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
				const aggRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						index_type: "trace",
						start_time: "2026-12-05T01:40:00+08:00",
						end_time: "2026-12-05T01:46:00+08:00",
						json_content: JSON.stringify({
							aggs: {
								per_2m: {
									date_histogram: { field: "@timestamp", fixed_interval: "2m" },
								},
							},
						}),
					}),
				);
				assert.equal(aggRes.isError, false, aggRes.text);
				assert.match(aggRes.text, /12719\.6s/);
				assert.match(aggRes.text, /p99=412\.7ms/);
				assert.match(
					aggRes.text,
					/service-a\(585271, sum_dur_ns=4146s\), service-b\(195523, sum_dur_ns=8491s\)/,
				);

				const spanRes = extractMcpText(
					await client.callTool("zhiyan_search", {
						region: "sh",
						index_type: "trace",
						last: "15m",
						size: 1,
						query: "serviceName:service-a",
					}),
				);
				assert.equal(spanRes.isError, false, spanRes.text);
				assert.match(spanRes.text, /service-a@v1\.0\.0/);
				assert.match(spanRes.text, /19\.3ms/);
				assert.match(spanRes.text, /trace=0123456789abcdef0123456789abcdef/);
				assert.match(spanRes.text, /HandleUnifiedAPI/);
				assert.match(spanRes.text, /action=DescribeResourceList/);
				assert.doesNotMatch(spanRes.text, /ignored-noise/);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});
