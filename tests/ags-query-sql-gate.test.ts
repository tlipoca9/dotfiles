import assert from "node:assert/strict";
import test from "node:test";

import {
	runCli,
	spawnMcpClient,
	startFakeUpstreams,
	type FakeUpstreamsHarness,
	type ToolCallDirective,
} from "./helpers/fake-mcp-upstreams.ts";

function parseToolText(res: {
	result?: Record<string, unknown>;
	error?: unknown;
}): { parsed: Record<string, unknown>; text: string; isError: boolean } {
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
	const text = content[0].text;
	return {
		parsed: JSON.parse(text) as Record<string, unknown>,
		text,
		isError: Boolean(res.result?.isError),
	};
}

interface RecordedSqlCall {
	tool: string;
	sql: string;
	database?: string;
	region?: string;
	regions?: string[];
	limit?: number;
	rawArgs: Record<string, unknown>;
}

interface FakeSqlBehavior {
	defaultTz?: {
		sess_tz: string;
		sys_tz: string;
		db_now: string;
		utc_now: string;
	};
	tzByKey?: Record<
		string,
		{ sess_tz: string; sys_tz: string; db_now: string; utc_now: string }
	>;
	explain?: (
		sql: string,
		ctx: { database?: string; region?: string },
	) => ToolCallDirective | Record<string, unknown>[] | undefined;
	showIndex?: (
		table: string,
		ctx: { database?: string; region?: string },
	) => ToolCallDirective | Record<string, unknown>[] | undefined;
	query?: (
		tool: string,
		args: Record<string, unknown>,
	) => ToolCallDirective | undefined;
}

function attachFakeSqlUpstream(
	harness: FakeUpstreamsHarness,
	behavior: FakeSqlBehavior = {},
): RecordedSqlCall[] {
	const calls: RecordedSqlCall[] = [];
	const defaultTz = behavior.defaultTz ?? {
		sess_tz: "+08:00",
		sys_tz: "CST",
		db_now: "2026-12-06 12:00:00",
		utc_now: "2026-12-06 04:00:00",
	};

	harness.ags.onToolCall = (tool, args) => {
		const sql = typeof args.sql === "string" ? args.sql : "";
		calls.push({
			tool,
			sql,
			database: typeof args.database === "string" ? args.database : undefined,
			region: typeof args.region === "string" ? args.region : undefined,
			regions: Array.isArray(args.regions)
				? (args.regions as string[])
				: undefined,
			limit: typeof args.limit === "number" ? args.limit : undefined,
			rawArgs: { ...args },
		});

		if (tool === "execute_sql") {
			// Timezone probe detection
			if (/@@session\.time_zone/i.test(sql) && /NOW\(\)/i.test(sql)) {
				const key = `${String(args.database ?? "default")}::${String(args.region ?? "default")}`;
				const tz = behavior.tzByKey?.[key] ?? defaultTz;
				return {
					json: {
						columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
						returned: 1,
						truncated: false,
						execution_ms: 8,
						rows: [tz],
					},
				};
			}

			// SHOW INDEX detection
			const showIdxMatch = sql.match(
				/^\s*SHOW\s+INDEX\s+FROM\s+(?:`?[^`.\s]+`?\.)?`?([^`\s;]+)`?/i,
			);
			if (showIdxMatch && behavior.showIndex) {
				const out = behavior.showIndex(showIdxMatch[1], {
					database:
						typeof args.database === "string" ? args.database : undefined,
					region: typeof args.region === "string" ? args.region : undefined,
				});
				if (out !== undefined) {
					if (Array.isArray(out)) {
						return {
							json: {
								columns: [
									"Table",
									"Non_unique",
									"Key_name",
									"Seq_in_index",
									"Column_name",
									"Cardinality",
								],
								returned: out.length,
								truncated: false,
								execution_ms: 15,
								rows: out,
							},
						};
					}
					return out;
				}
			}

			// EXPLAIN detection
			if (/^\s*EXPLAIN\b/i.test(sql) && behavior.explain) {
				const out = behavior.explain(sql, {
					database:
						typeof args.database === "string" ? args.database : undefined,
					region: typeof args.region === "string" ? args.region : undefined,
				});
				if (out !== undefined) {
					if (Array.isArray(out)) {
						return {
							json: {
								columns: [
									"id",
									"select_type",
									"table",
									"type",
									"possible_keys",
									"key",
									"rows",
									"Extra",
								],
								returned: out.length,
								truncated: false,
								execution_ms: 35,
								rows: out,
							},
						};
					}
					return out;
				}
			}
		}

		if (behavior.query) {
			const out = behavior.query(tool, args);
			if (out !== undefined) return out;
		}

		if (tool === "execute_sql_multi_region") {
			const regions = Array.isArray(args.regions)
				? (args.regions as string[])
				: [];
			return {
				json: {
					data_complete: true,
					failed_regions: [],
					results: regions.map((region) => ({
						region,
						result: {
							columns: ["ok"],
							returned: 1,
							truncated: false,
							execution_ms: 12,
							rows: [{ ok: 1 }],
						},
					})),
					echo_sql: sql,
					echo_regions: regions,
				},
			};
		}

		return {
			json: {
				columns: ["ok"],
				returned: 1,
				truncated: false,
				execution_ms: 12,
				rows: [{ ok: 1 }],
				echo_sql: sql,
				echo_region: args.region,
				echo_regions: args.regions,
			},
		};
	};

	return calls;
}

test("SQL normalization & statement classification (passthrough, multi-statement, EXPLAIN ANALYZE, read-only)", async (t) => {
	const passthroughCases: Array<{ label: string; sql: string }> = [
		{ label: "SHOW TABLES", sql: "SHOW TABLES" },
		{
			label: "SHOW with leading comments and trailing semicolon",
			sql: "  -- check tables\n/* block */\n# hash\nSHOW CREATE TABLE sandbox_instances;  -- tail",
		},
		{ label: "DESC table", sql: "DESC sandbox_instances" },
		{ label: "DESCRIBE table", sql: "  DESCRIBE sandbox_instances;" },
		{
			label: "ordinary EXPLAIN",
			sql: "EXPLAIN SELECT * FROM sandbox_instances WHERE id = 1",
		},
		{
			label: "EXPLAIN FORMAT=JSON without ANALYZE",
			sql: "EXPLAIN FORMAT=JSON SELECT * FROM sandbox_instances WHERE id = 1",
		},
		{
			label: "EXPLAIN selecting from table named analyze",
			sql: "EXPLAIN SELECT * FROM analyze WHERE id = 1",
		},
		{
			label: "SHOW with semicolon inside string literal",
			sql: "SHOW TABLES LIKE 'foo;bar'",
		},
	];

	for (const tc of passthroughCases) {
		await t.test(
			`passes through ${tc.label} directly with 1 upstream call (no extra EXPLAIN/TZ)`,
			async () => {
				const harness = await startFakeUpstreams();
				const calls = attachFakeSqlUpstream(harness);
				const client = spawnMcpClient({ env: harness.env });
				try {
					await client.initialize();
					const res = parseToolText(
						await client.callTool("call_tool", {
							source: "ags",
							tool: "execute_sql",
							arguments: {
								sql: tc.sql,
								database: "sandhub",
								region: "ap-shanghai",
							},
						}),
					);
					assert.equal(res.isError, false, res.text);
					assert.equal(calls.length, 1);
					assert.equal(calls[0].tool, "execute_sql");
				} finally {
					await client.close();
					await harness.close();
				}
			},
		);
	}

	const rejectedCases: Array<{
		label: string;
		sql: string;
		expectedCode: string;
	}> = [
		{
			label: "multi-statement SELECT; SELECT",
			sql: "SELECT 1; SELECT 2",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "multi-statement SELECT; DROP TABLE",
			sql: "SELECT 1; DROP TABLE sandbox_instances",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "multi-statement SHOW; DROP TABLE",
			sql: "SHOW TABLES; DROP TABLE sandbox_instances",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "double trailing semicolon",
			sql: "SELECT 1;;",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "EXPLAIN ANALYZE",
			sql: "EXPLAIN ANALYZE SELECT * FROM sandbox_instances",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "EXPLAIN FORMAT=TREE ANALYZE",
			sql: "EXPLAIN FORMAT=TREE ANALYZE SELECT * FROM sandbox_instances",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "EXPLAIN FORMAT = JSON ANALYZE",
			sql: "EXPLAIN FORMAT = JSON ANALYZE SELECT 1",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "EXPLAIN ANALYZE FORMAT=TREE",
			sql: "EXPLAIN ANALYZE FORMAT=TREE SELECT 1",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "comment-padded EXPLAIN ANALYZE",
			sql: "/* lead */ EXPLAIN /* mid */ ANALYZE SELECT 1",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "DESCRIBE ANALYZE SELECT",
			sql: "DESCRIBE ANALYZE SELECT 1",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "INSERT statement",
			sql: "INSERT INTO sandbox_instances VALUES (1)",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "UPDATE statement",
			sql: "UPDATE sandbox_instances SET status = 'stopped'",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "DELETE statement with leading comments",
			sql: "-- bypass attempt\n/* block */\n# hash\nDELETE FROM sandbox_instances WHERE id = 1",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "DROP TABLE statement",
			sql: "DROP TABLE sandbox_instances",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "ALTER TABLE statement",
			sql: "ALTER TABLE sandbox_instances ADD COLUMN x INT",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "TRUNCATE TABLE statement",
			sql: "TRUNCATE TABLE sandbox_instances",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "SET session variable",
			sql: "SET SESSION max_execution_time = 0",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "MySQL conditional executable comment",
			sql: "/*!50000 DROP TABLE sandbox_instances */",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "WITH CTE followed by DELETE",
			sql: "WITH cte AS (SELECT id FROM sandbox_instances) DELETE FROM sandbox_instances",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "comment-only input",
			sql: "/* nothing here */ -- still nothing",
			expectedCode: "READ_ONLY_VIOLATION",
		},
	];

	for (const tc of rejectedCases) {
		await t.test(
			`rejects ${tc.label} with ${tc.expectedCode} and 0 upstream calls (MCP + CLI)`,
			async () => {
				const harness = await startFakeUpstreams();
				const calls = attachFakeSqlUpstream(harness);
				const client = spawnMcpClient({ env: harness.env });
				try {
					await client.initialize();
					const mcpRes = parseToolText(
						await client.callTool("call_tool", {
							source: "ags",
							tool: "execute_sql",
							arguments: {
								sql: tc.sql,
								database: "sandhub",
								region: "ap-shanghai",
							},
						}),
					);
					assert.equal(mcpRes.isError, true);
					assert.equal(
						(mcpRes.parsed.error as { code?: string })?.code,
						tc.expectedCode,
					);
					assert.equal(calls.length, 0);
					assert.equal(harness.ags.requests.length, 0);

					// CLI sql must enforce the exact same classification even with --allow-full-scan
					const cliRes = await runCli(
						[
							"sql",
							tc.sql,
							"--database",
							"sandhub",
							"--region",
							"ap-shanghai",
							"--allow-full-scan",
						],
						{ env: harness.env },
					);
					assert.notEqual(cliRes.code, 0);
					const cliErr = JSON.parse(cliRes.stderr) as {
						error?: { code?: string };
					};
					assert.equal(cliErr.error?.code, tc.expectedCode);
					assert.equal(calls.length, 0);
				} finally {
					await client.close();
					await harness.close();
				}
			},
		);
	}
});

test("EXPLAIN preflight red-line gate (allow vs block on SELECT & WITH)", async (t) => {
	const allowedCases: Array<{
		label: string;
		sql: string;
		explainRows: Record<string, unknown>[];
	}> = [
		{
			label: "No tables used (constant folding)",
			sql: "SELECT 1",
			explainRows: [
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
		},
		{
			label: "no matching row in const table",
			sql: "SELECT * FROM sandbox_instances WHERE id = 999999999",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: null,
					type: null,
					key: null,
					rows: null,
					Extra: "no matching row in const table",
				},
			],
		},
		{
			label: "Impossible WHERE",
			sql: "SELECT * FROM sandbox_instances WHERE 1 = 0",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: null,
					type: null,
					key: null,
					rows: null,
					Extra: "Impossible WHERE",
				},
			],
		},
		{
			label: "Select tables optimized away",
			sql: "SELECT MAX(id) FROM sandbox_instances",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: null,
					type: null,
					key: null,
					rows: null,
					Extra: "Select tables optimized away",
				},
			],
		},
		{
			label: "system table point lookup",
			sql: "SELECT * FROM sys_cfg",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "sys_cfg",
					type: "system",
					key: null,
					rows: 1,
					Extra: null,
				},
			],
		},
		{
			label: "const unique point lookup",
			sql: "SELECT * FROM apps WHERE id = 42",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "apps",
					type: "const",
					key: "PRIMARY",
					rows: 1,
					Extra: null,
				},
			],
		},
		{
			label: "eq_ref join point lookup",
			sql: "SELECT * FROM apps a JOIN tools t ON a.tool_id = t.id WHERE a.id = 42",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "a",
					type: "const",
					key: "PRIMARY",
					rows: 1,
					Extra: null,
				},
				{
					id: 1,
					select_type: "SIMPLE",
					table: "t",
					type: "eq_ref",
					key: "PRIMARY",
					rows: 1,
					Extra: null,
				},
			],
		},
		{
			label: "small config table exemption (rows=50000 even with ALL/null key/filesort/temp)",
			sql: "SELECT * FROM config_table ORDER BY name",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "config_table",
					type: "ALL",
					key: null,
					rows: 50000,
					Extra: "Using filesort; Using temporary",
				},
			],
		},
		{
			label: "string-encoded small rows <= 50000",
			sql: "SELECT * FROM small_meta",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "small_meta",
					type: "ALL",
					key: null,
					rows: "45000",
					Extra: "Using where",
				},
			],
		},
		{
			label: "indexed ref scan (rows=100000)",
			sql: "SELECT id FROM events WHERE app_id = 'app-1'",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ref",
					key: "idx_app_id",
					rows: 100000,
					Extra: "Using where",
				},
			],
		},
		{
			label: "indexed range scan at exact 200000 boundary",
			sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 11:00:00'",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "range",
					key: "idx_created_at",
					rows: 200000,
					Extra: "Using index condition",
				},
			],
		},
		{
			label: "leading comments + WITH CTE SELECT runs EXPLAIN first and passes",
			sql: "-- check\n/* block */\nWITH active AS (SELECT id FROM events WHERE app_id = 'app-1') SELECT * FROM active;",
			explainRows: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ref",
					key: "idx_app_id",
					rows: 120,
					Extra: "Using where",
				},
			],
		},
	];

	for (const tc of allowedCases) {
		await t.test(`allows ${tc.label} after running EXPLAIN`, async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				explain: () => tc.explainRows,
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: tc.sql,
							database: "sandhub",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(res.isError, false, res.text);
				const explainCalls = calls.filter((c) => /^\s*EXPLAIN\b/i.test(c.sql));
				assert.equal(explainCalls.length, 1, "Expected exactly 1 EXPLAIN preflight call");
				const queryCalls = calls.filter(
					(c) =>
						!/^\s*EXPLAIN\b/i.test(c.sql) &&
						!/@@session\.time_zone/i.test(c.sql),
				);
				assert.equal(queryCalls.length, 1, "Expected original query to execute after EXPLAIN passed");
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}

	const blockedCases: Array<{
		label: string;
		sql: string;
		explainResult: ToolCallDirective | Record<string, unknown>[];
	}> = [
		{
			label: "missing key (null) with rows=50001",
			sql: "SELECT * FROM events WHERE payload LIKE '%timeout%'",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ref",
					key: null,
					rows: 50001,
					Extra: "Using where",
				},
			],
		},
		{
			label: "empty string key with rows=60000",
			sql: "SELECT * FROM events WHERE status = 'err'",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "range",
					key: "",
					rows: 60000,
					Extra: "Using where",
				},
			],
		},
		{
			label: "type=ALL full table scan with rows=50001",
			sql: "SELECT * FROM events WHERE status = 'err'",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ALL",
					key: null,
					rows: 50001,
					Extra: "Using where",
				},
			],
		},
		{
			label: "type=index full index scan with rows=60000 even when key is present",
			sql: "SELECT app_id FROM events GROUP BY app_id",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "index",
					key: "idx_app_id",
					rows: 60000,
					Extra: "Using index",
				},
			],
		},
		{
			label: "rows=200001 exceeds 200000 cap even with valid key and range type",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-01 00:00:00'",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "range",
					key: "idx_created_at",
					rows: 200001,
					Extra: "Using index condition",
				},
			],
		},
		{
			label: "rows=null without constant folding",
			sql: "SELECT * FROM events WHERE app_id = 'x'",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ref",
					key: "idx_app_id",
					rows: null,
					Extra: "Using where",
				},
			],
		},
		{
			label: "Using filesort on >50000 rows with valid index",
			sql: "SELECT * FROM events WHERE app_id = 'x' ORDER BY updated_at DESC",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ref",
					key: "idx_app_id",
					rows: 50001,
					Extra: "Using where; Using filesort",
				},
			],
		},
		{
			label: "Using temporary on >50000 rows with valid index",
			sql: "SELECT status, COUNT(*) FROM events WHERE app_id = 'x' GROUP BY status",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "ref",
					key: "idx_app_id",
					rows: 80000,
					Extra: "Using where; Using temporary",
				},
			],
		},
		{
			label: "multi-row plan where 2nd row violates red line",
			sql: "SELECT * FROM apps a JOIN events e ON a.id = e.app_id WHERE a.id = 1",
			explainResult: [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "a",
					type: "const",
					key: "PRIMARY",
					rows: 1,
					Extra: null,
				},
				{
					id: 1,
					select_type: "SIMPLE",
					table: "e",
					type: "ALL",
					key: null,
					rows: 500000,
					Extra: "Using where",
				},
			],
		},
		{
			label: "empty EXPLAIN rows fails closed",
			sql: "SELECT * FROM events WHERE id = 1",
			explainResult: [],
		},
		{
			label: "malformed EXPLAIN payload without rows array fails closed",
			sql: "SELECT * FROM events WHERE id = 1",
			explainResult: { json: { unexpected: true } },
		},
	];

	for (const tc of blockedCases) {
		await t.test(
			`blocks ${tc.label} with EXPLAIN_GATE_BLOCKED and never executes original SQL`,
			async () => {
				const harness = await startFakeUpstreams();
				const calls = attachFakeSqlUpstream(harness, {
					explain: () => tc.explainResult,
					showIndex: () => [],
				});
				const client = spawnMcpClient({ env: harness.env });
				try {
					await client.initialize();
					const res = parseToolText(
						await client.callTool("call_tool", {
							source: "ags",
							tool: "execute_sql",
							arguments: {
								sql: tc.sql,
								database: "sandhub",
								region: "ap-shanghai",
							},
						}),
					);
					assert.equal(res.isError, true, `Expected block for ${tc.label}`);
					const errObj = res.parsed.error as Record<string, unknown>;
					assert.equal(errObj.code, "EXPLAIN_GATE_BLOCKED");

					const executedOriginal = calls.filter(
						(c) =>
							!/^\s*EXPLAIN\b/i.test(c.sql) &&
							!/^\s*SHOW\s+INDEX\b/i.test(c.sql) &&
							!/@@session\.time_zone/i.test(c.sql),
					);
					assert.equal(
						executedOriginal.length,
						0,
						`Original SQL must NOT execute when blocked: ${JSON.stringify(executedOriginal)}`,
					);
				} finally {
					await client.close();
					await harness.close();
				}
			},
		);
	}
});

test("SHOW INDEX self-healing enrichment on EXPLAIN block (alias resolution, ordering, 3-table cap, graceful error)", async (t) => {
	await t.test(
		"resolves table alias, runs SHOW INDEX, and returns violating rows + structured unique/ordered columns/cardinality",
		async () => {
			const harness = await startFakeUpstreams();
			const showIndexTables: string[] = [];
			attachFakeSqlUpstream(harness, {
				explain: () => [
					{
						id: 1,
						select_type: "SIMPLE",
						table: "si",
						type: "ALL",
						key: null,
						rows: 20_000_000,
						Extra: "Using where",
					},
				],
				showIndex: (table) => {
					showIndexTables.push(table);
					// Intentionally return composite index columns out of Seq_in_index order to verify sorting
					return [
						{
							Table: table,
							Non_unique: 1,
							Key_name: "idx_app_created",
							Seq_in_index: 2,
							Column_name: "created_at",
							Cardinality: 18_500_000,
						},
						{
							Table: table,
							Non_unique: 0,
							Key_name: "PRIMARY",
							Seq_in_index: 1,
							Column_name: "id",
							Cardinality: 20_000_000,
						},
						{
							Table: table,
							Non_unique: 1,
							Key_name: "idx_app_created",
							Seq_in_index: 1,
							Column_name: "app_id",
							Cardinality: 500,
						},
						{
							Table: table,
							Non_unique: 0,
							Key_name: "uk_instance_id",
							Seq_in_index: 1,
							Column_name: "instance_id",
							Cardinality: 20_000_000,
						},
					];
				},
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT si.id FROM sandhub.sandbox_instances AS si WHERE si.status = 'failed'",
							database: "sandhub",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(res.isError, true);
				const errObj = res.parsed.error as {
					code?: string;
					violations?: Array<{ table?: string; rows?: number; reasons?: string[] }>;
					table_indexes?: Array<{
						table: string;
						indexes: Array<{
							name: string;
							unique: boolean;
							columns: string[];
							cardinality: number | null;
						}>;
					}>;
				};
				assert.equal(errObj.code, "EXPLAIN_GATE_BLOCKED");
				assert.equal(errObj.violations?.length, 1);
				assert.equal(errObj.violations?.[0].rows, 20_000_000);
				assert.deepEqual(showIndexTables, ["sandbox_instances"]);

				assert.equal(errObj.table_indexes?.length, 1);
				assert.equal(errObj.table_indexes?.[0].table, "sandbox_instances");
				assert.deepEqual(errObj.table_indexes?.[0].indexes, [
					{
						name: "idx_app_created",
						unique: false,
						columns: ["app_id", "created_at"],
						cardinality: 18_500_000,
					},
					{
						name: "PRIMARY",
						unique: true,
						columns: ["id"],
						cardinality: 20_000_000,
					},
					{
						name: "uk_instance_id",
						unique: true,
						columns: ["instance_id"],
						cardinality: 20_000_000,
					},
				]);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"skips <derived*> synthetic tables, deduplicates tables, caps SHOW INDEX at 3 tables, and degrades gracefully if one SHOW INDEX fails",
		async () => {
			const harness = await startFakeUpstreams();
			const showIndexTables: string[] = [];
			attachFakeSqlUpstream(harness, {
				explain: () => [
					{
						id: 1,
						select_type: "PRIMARY",
						table: "<derived2>",
						type: "ALL",
						key: null,
						rows: 100_000,
						Extra: null,
					},
					{
						id: 1,
						select_type: "SIMPLE",
						table: "t1",
						type: "ALL",
						key: null,
						rows: 100_000,
						Extra: null,
					},
					{
						id: 1,
						select_type: "SIMPLE",
						table: "t1",
						type: "ALL",
						key: null,
						rows: 120_000,
						Extra: null,
					},
					{
						id: 1,
						select_type: "SIMPLE",
						table: "t2",
						type: "ALL",
						key: null,
						rows: 130_000,
						Extra: null,
					},
					{
						id: 1,
						select_type: "SIMPLE",
						table: "t3",
						type: "ALL",
						key: null,
						rows: 140_000,
						Extra: null,
					},
					{
						id: 1,
						select_type: "SIMPLE",
						table: "t4",
						type: "ALL",
						key: null,
						rows: 150_000,
						Extra: null,
					},
				],
				showIndex: (table) => {
					showIndexTables.push(table);
					if (table === "table_two") {
						return { isError: true, text: "SHOW INDEX denied on view" };
					}
					return [
						{
							Table: table,
							Non_unique: 0,
							Key_name: "PRIMARY",
							Seq_in_index: 1,
							Column_name: "id",
							Cardinality: 99999,
						},
					];
				},
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT * FROM table_one t1 JOIN table_two t2 ON t1.id=t2.id JOIN table_three t3 ON t2.id=t3.id JOIN table_four t4 ON t3.id=t4.id",
							database: "sandhub",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(res.isError, true);
				const errObj = res.parsed.error as {
					code?: string;
					table_indexes?: Array<{
						table: string;
						indexes?: unknown[];
						error?: string;
					}>;
				};
				assert.equal(errObj.code, "EXPLAIN_GATE_BLOCKED");
				assert.equal(showIndexTables.length, 3, "Must cap SHOW INDEX at 3 distinct real tables");
				assert.deepEqual(showIndexTables, [
					"table_one",
					"table_two",
					"table_three",
				]);
				assert.equal(errObj.table_indexes?.length, 3);
				assert.equal(errObj.table_indexes?.[0].indexes?.length, 1);
				assert.ok(errObj.table_indexes?.[1].error, "Expected error noted for failed SHOW INDEX");
				assert.equal(errObj.table_indexes?.[2].indexes?.length, 1);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

const EXPECTED_SANDHUB_REGIONS = [
	"ap-beijing",
	"ap-chongqing",
	"ap-guangzhou",
	"ap-hongkong",
	"ap-johorbahru",
	"ap-nanjing",
	"ap-qingyuan",
	"ap-shanghai",
	"ap-singapore",
	"ap-tokyo",
	"eu-frankfurt",
	"me-saudi-arabia",
	"na-ashburn",
];

test("execute_sql_multi_region expands 13 regions and isolates per-region EXPLAIN, blocked_regions, failed_regions", async (t) => {
	await t.test(
		"omitting regions expands to all 13 SandHub production regions and runs independent EXPLAIN on every region",
		async () => {
			const harness = await startFakeUpstreams();
			const explainedRegions: string[] = [];
			const calls = attachFakeSqlUpstream(harness, {
				explain: (_sql, ctx) => {
					if (ctx.region) explainedRegions.push(ctx.region);
					return [
						{
							id: 1,
							select_type: "SIMPLE",
							table: "events",
							type: "ref",
							key: "idx_app",
							rows: 500,
							Extra: "Using where",
						},
					];
				},
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql_multi_region",
						arguments: {
							sql: "SELECT id FROM events WHERE app_id = 'app-1'",
							limit: 20,
						},
					}),
				);
				assert.equal(res.isError, false, res.text);
				assert.deepEqual(
					[...explainedRegions].sort(),
					[...EXPECTED_SANDHUB_REGIONS].sort(),
				);
				const execCalls = calls.filter(
					(c) => c.tool === "execute_sql_multi_region",
				);
				assert.equal(execCalls.length, 1);
				assert.deepEqual(
					[...(execCalls[0].regions ?? [])].sort(),
					[...EXPECTED_SANDHUB_REGIONS].sort(),
				);
				assert.equal(execCalls[0].limit, 20);
				const payload = res.parsed.result as Record<string, unknown>;
				assert.deepEqual(payload.blocked_regions, []);
				assert.deepEqual(payload.failed_regions, []);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"executes only on regions passing EXPLAIN while reporting blocked_regions (with SHOW INDEX) and failed_regions separately",
		async () => {
			const harness = await startFakeUpstreams();
			const showIndexCalls: Array<{ table: string; region?: string }> = [];
			const calls = attachFakeSqlUpstream(harness, {
				explain: (_sql, ctx) => {
					if (ctx.region === "ap-shanghai") {
						return [
							{
								id: 1,
								select_type: "SIMPLE",
								table: "events",
								type: "ref",
								key: "idx_app",
								rows: 1200,
								Extra: "Using where",
							},
						];
					}
					if (ctx.region === "ap-beijing") {
						return [
							{
								id: 1,
								select_type: "SIMPLE",
								table: "events",
								type: "ALL",
								key: null,
								rows: 15_000_000,
								Extra: "Using where",
							},
						];
					}
					return { httpStatus: 500, httpBody: '{"error":"gz db unreachable"}' };
				},
				showIndex: (table, ctx) => {
					showIndexCalls.push({ table, region: ctx.region });
					return [
						{
							Table: table,
							Non_unique: 0,
							Key_name: "PRIMARY",
							Seq_in_index: 1,
							Column_name: "id",
							Cardinality: 15_000_000,
						},
					];
				},
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql_multi_region",
						arguments: {
							sql: "SELECT id FROM events WHERE app_id = 'app-1'",
							regions: ["ap-shanghai", "ap-beijing", "ap-guangzhou"],
						},
					}),
				);
				assert.equal(res.isError, false, res.text);

				// Only ap-shanghai must receive the actual execution call
				const execCalls = calls.filter(
					(c) => c.tool === "execute_sql_multi_region",
				);
				assert.equal(execCalls.length, 1);
				assert.deepEqual(execCalls[0].regions, ["ap-shanghai"]);

				// SHOW INDEX must run specifically in ap-beijing
				assert.deepEqual(showIndexCalls, [
					{ table: "events", region: "ap-beijing" },
				]);

				const payload = res.parsed.result as {
					executed_regions?: string[];
					blocked_regions?: Array<{
						region: string;
						code: string;
						violations: unknown[];
						table_indexes: Array<{ table: string; indexes: unknown[] }>;
					}>;
					failed_regions?: Array<{
						region: string;
						code: string;
						message: string;
					}>;
				};
				assert.deepEqual(payload.executed_regions, ["ap-shanghai"]);
				assert.equal(payload.blocked_regions?.length, 1);
				assert.equal(payload.blocked_regions?.[0].region, "ap-beijing");
				assert.equal(payload.blocked_regions?.[0].code, "EXPLAIN_GATE_BLOCKED");
				assert.equal(payload.blocked_regions?.[0].violations.length, 1);
				assert.equal(
					payload.blocked_regions?.[0].table_indexes[0].table,
					"events",
				);
				assert.equal(payload.failed_regions?.length, 1);
				assert.equal(payload.failed_regions?.[0].region, "ap-guangzhou");
				assert.match(payload.failed_regions?.[0].message ?? "", /500|unreachable/i);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"merges upstream execution failed_regions with preflight failed_regions instead of overwriting",
		async () => {
			const harness = await startFakeUpstreams();
			attachFakeSqlUpstream(harness, {
				explain: (_sql, ctx) => {
					if (ctx.region === "ap-guangzhou") {
						return { httpStatus: 500, httpBody: '{"error":"gz preflight boom"}' };
					}
					if (ctx.region === "ap-beijing") {
						return [
							{
								id: 1,
								select_type: "SIMPLE",
								table: "events",
								type: "ALL",
								key: null,
								rows: 10_000_000,
								Extra: "Using where",
							},
						];
					}
					return [
						{
							id: 1,
							select_type: "SIMPLE",
							table: "events",
							type: "ref",
							key: "idx_app",
							rows: 200,
							Extra: "Using where",
						},
					];
				},
				showIndex: () => [],
				query: (tool) => {
					if (tool === "execute_sql_multi_region") {
						return {
							json: {
								data_complete: false,
								failed_regions: [
									{
										region: "ap-nanjing",
										error: "upstream execution timeout",
									},
								],
								results: [
									{
										region: "ap-shanghai",
										result: {
											columns: ["id"],
											returned: 1,
											truncated: false,
											rows: [{ id: 101 }],
										},
									},
								],
							},
						};
					}
					return undefined;
				},
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql_multi_region",
						arguments: {
							sql: "SELECT id FROM events WHERE app_id = 'app-merge'",
							regions: ["ap-shanghai", "ap-nanjing", "ap-beijing", "ap-guangzhou"],
						},
					}),
				);
				assert.equal(res.isError, false, res.text);
				const payload = res.parsed.result as {
					data_complete?: boolean;
					executed_regions?: string[];
					blocked_regions?: Array<{ region: string }>;
					failed_regions?: Array<{ region: string; message?: string; error?: string }>;
					results?: Array<{ region: string; result: { rows: Array<{ id: number }> } }>;
				};
				assert.equal(payload.data_complete, false);
				assert.deepEqual(payload.executed_regions, ["ap-shanghai", "ap-nanjing"]);
				assert.deepEqual(
					payload.blocked_regions?.map((b) => b.region),
					["ap-beijing"],
				);
				const failedRegionNames = (payload.failed_regions ?? []).map(
					(f) => f.region,
				);
				assert.equal(
					failedRegionNames.includes("ap-guangzhou"),
					true,
					`Expected preflight failure ap-guangzhou in ${JSON.stringify(payload.failed_regions)}`,
				);
				assert.equal(
					failedRegionNames.includes("ap-nanjing"),
					true,
					`Expected upstream execution failure ap-nanjing merged into ${JSON.stringify(payload.failed_regions)}`,
				);
				assert.equal(payload.results?.[0]?.region, "ap-shanghai");
				assert.equal(payload.results?.[0]?.result.rows[0]?.id, 101);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"when all regions fail or are blocked, never executes original SQL and returns EXPLAIN_GATE_BLOCKED with blocked_regions and failed_regions",
		async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				explain: (_sql, ctx) => {
					if (ctx.region === "ap-beijing") {
						return [
							{
								id: 1,
								select_type: "SIMPLE",
								table: "events",
								type: "ALL",
								key: null,
								rows: 10_000_000,
								Extra: "Using where",
							},
						];
					}
					return { httpStatus: 503, httpBody: '{"error":"unavailable"}' };
				},
				showIndex: () => [],
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql_multi_region",
						arguments: {
							sql: "SELECT * FROM events WHERE payload LIKE '%x%'",
							regions: ["ap-beijing", "ap-guangzhou"],
						},
					}),
				);
				assert.equal(res.isError, true);
				const errObj = res.parsed.error as {
					code?: string;
					executed_regions?: string[];
					blocked_regions?: Array<{ region: string }>;
					failed_regions?: Array<{ region: string }>;
				};
				assert.equal(errObj.code, "EXPLAIN_GATE_BLOCKED");
				assert.deepEqual(errObj.executed_regions, []);
				assert.equal(errObj.blocked_regions?.length, 1);
				assert.equal(errObj.blocked_regions?.[0].region, "ap-beijing");
				assert.equal(errObj.failed_regions?.length, 1);
				assert.equal(errObj.failed_regions?.[0].region, "ap-guangzhou");

				const execCalls = calls.filter(
					(c) => c.tool === "execute_sql_multi_region",
				);
				assert.equal(execCalls.length, 0);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

test("MAX_EXECUTION_TIME(10000) optimizer hint injection (SELECT, WITH ... SELECT, existing hints, CLI override)", async (t) => {
	const injectionCases: Array<{
		label: string;
		sql: string;
		expectedSql: string;
	}> = [
		{
			label: "plain top-level SELECT",
			sql: "SELECT id FROM events WHERE id = 1",
			expectedSql: "SELECT /*+ MAX_EXECUTION_TIME(10000) */ id FROM events WHERE id = 1",
		},
		{
			label: "SELECT with leading comments",
			sql: "/* lead */\n-- line\nSELECT DISTINCT id FROM events WHERE id = 1",
			expectedSql:
				"/* lead */\n-- line\nSELECT /*+ MAX_EXECUTION_TIME(10000) */ DISTINCT id FROM events WHERE id = 1",
		},
		{
			label: "WITH cte AS (...) SELECT injects after outermost main SELECT",
			sql: "WITH cte AS (SELECT id FROM events WHERE id = 1) SELECT * FROM cte",
			expectedSql:
				"WITH cte AS (SELECT id FROM events WHERE id = 1) SELECT /*+ MAX_EXECUTION_TIME(10000) */ * FROM cte",
		},
		{
			label: "WITH RECURSIVE multiple CTEs with nested subquery & string containing SELECT",
			sql: "WITH RECURSIVE a(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM a WHERE n < 5), b AS (SELECT 'SELECT )' AS txt FROM (SELECT 1) s) SELECT * FROM a JOIN b",
			expectedSql:
				"WITH RECURSIVE a(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM a WHERE n < 5), b AS (SELECT 'SELECT )' AS txt FROM (SELECT 1) s) SELECT /*+ MAX_EXECUTION_TIME(10000) */ * FROM a JOIN b",
		},
		{
			label: "preserves existing MAX_EXECUTION_TIME hint without duplicating",
			sql: "SELECT /*+ MAX_EXECUTION_TIME(5000) */ id FROM events WHERE id = 1",
			expectedSql:
				"SELECT /*+ MAX_EXECUTION_TIME(5000) */ id FROM events WHERE id = 1",
		},
		{
			label: "preserves existing MAX_EXECUTION_TIME hint in WITH ... SELECT",
			sql: "WITH c AS (SELECT 1) SELECT /*+ MAX_EXECUTION_TIME(2500) */ * FROM c",
			expectedSql:
				"WITH c AS (SELECT 1) SELECT /*+ MAX_EXECUTION_TIME(2500) */ * FROM c",
		},
		{
			label: "ignores MAX_EXECUTION_TIME text inside string literal and still injects",
			sql: "SELECT id FROM events WHERE msg = 'MAX_EXECUTION_TIME(500)'",
			expectedSql:
				"SELECT /*+ MAX_EXECUTION_TIME(10000) */ id FROM events WHERE msg = 'MAX_EXECUTION_TIME(500)'",
		},
		{
			label: "merges into existing non-timeout optimizer hint block",
			sql: "SELECT /*+ BKA(events) */ id FROM events WHERE id = 1",
			expectedSql:
				"SELECT /*+ MAX_EXECUTION_TIME(10000) BKA(events) */ id FROM events WHERE id = 1",
		},
	];

	for (const tc of injectionCases) {
		await t.test(`injects correctly for ${tc.label}`, async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				explain: () => [
					{
						id: 1,
						select_type: "SIMPLE",
						table: "events",
						type: "const",
						key: "PRIMARY",
						rows: 1,
						Extra: null,
					},
				],
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: tc.sql,
							database: "sandhub",
							region: "ap-shanghai",
							// MCP must ignore attempt to override max_execution_time_ms
							max_execution_time_ms: 999999,
						},
					}),
				);
				assert.equal(res.isError, false, res.text);
				const execCall = calls.find(
					(c) =>
						c.tool === "execute_sql" &&
						!/^\s*EXPLAIN\b/i.test(c.sql) &&
						!/@@session\.time_zone/i.test(c.sql),
				);
				assert.ok(execCall, "Expected executed query call");
				assert.equal(execCall.sql, tc.expectedSql);
				assert.equal("max_execution_time_ms" in execCall.rawArgs, false);
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}

	await t.test(
		"CLI --max-execution-time-ms overrides timeout and rejects invalid <=0 values",
		async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				explain: () => [
					{
						id: 1,
						select_type: "SIMPLE",
						table: "events",
						type: "const",
						key: "PRIMARY",
						rows: 1,
						Extra: null,
					},
				],
			});
			try {
				const okCli = await runCli(
					[
						"sql",
						"WITH c AS (SELECT id FROM events WHERE id = 1) SELECT * FROM c",
						"--database",
						"sandhub",
						"--region",
						"ap-shanghai",
						"--max-execution-time-ms",
						"3500",
					],
					{ env: harness.env },
				);
				assert.equal(okCli.code, 0, okCli.stderr);
				const execCall = calls.find(
					(c) =>
						c.tool === "execute_sql" &&
						!/^\s*EXPLAIN\b/i.test(c.sql) &&
						!/@@session\.time_zone/i.test(c.sql),
				);
				assert.equal(
					execCall?.sql,
					"WITH c AS (SELECT id FROM events WHERE id = 1) SELECT /*+ MAX_EXECUTION_TIME(3500) */ * FROM c",
				);

				const callsBeforeInvalid = calls.length;
				for (const badVal of ["0", "-500"]) {
					const badCli = await runCli(
						[
							"sql",
							"SELECT 1",
							"--database",
							"sandhub",
							"--region",
							"ap-shanghai",
							"--max-execution-time-ms",
							badVal,
						],
						{ env: harness.env },
					);
					assert.notEqual(badCli.code, 0);
					const errObj = JSON.parse(badCli.stderr) as {
						error?: { code?: string };
					};
					assert.equal(errObj.error?.code, "INVALID_ARGS");
				}
				assert.equal(calls.length, callsBeforeInvalid);
			} finally {
				await harness.close();
			}
		},
	);

	await t.test("injects MAX_EXECUTION_TIME(10000) for execute_sql_multi_region", async () => {
		const harness = await startFakeUpstreams();
		const calls = attachFakeSqlUpstream(harness, {
			explain: () => [
				{
					id: 1,
					select_type: "SIMPLE",
					table: "events",
					type: "const",
					key: "PRIMARY",
					rows: 1,
					Extra: null,
				},
			],
		});
		const client = spawnMcpClient({ env: harness.env });
		try {
			await client.initialize();
			const res = parseToolText(
				await client.callTool("call_tool", {
					source: "ags",
					tool: "execute_sql_multi_region",
					arguments: {
						sql: "SELECT id FROM events WHERE id = 1",
						regions: ["ap-shanghai"],
					},
				}),
			);
			assert.equal(res.isError, false, res.text);
			const multiCall = calls.find((c) => c.tool === "execute_sql_multi_region");
			assert.equal(
				multiCall?.sql,
				"SELECT /*+ MAX_EXECUTION_TIME(10000) */ id FROM events WHERE id = 1",
			);
		} finally {
			await client.close();
			await harness.close();
		}
	});
});

test("Timezone auto-probe/cache per (database, region), INVALID_DATETIME_LITERAL, and db_now + 10m mismatch warning", async (t) => {
	await t.test(
		"probes and caches timezone once per (database, region) and attaches timezone anchor to results",
		async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				tzByKey: {
					"sandhub::ap-shanghai": {
						sess_tz: "+08:00",
						sys_tz: "CST",
						db_now: "2026-12-06 12:00:00",
						utc_now: "2026-12-06 04:00:00",
					},
					"sandhub::ap-singapore": {
						sess_tz: "SYSTEM",
						sys_tz: "UTC",
						db_now: "2026-12-06 04:00:00",
						utc_now: "2026-12-06 04:00:00",
					},
					"billing::ap-shanghai": {
						sess_tz: "+08:00",
						sys_tz: "CST",
						db_now: "2026-12-06 12:00:00",
						utc_now: "2026-12-06 04:00:00",
					},
				},
				explain: () => [
					{
						id: 1,
						select_type: "SIMPLE",
						table: "events",
						type: "const",
						key: "PRIMARY",
						rows: 1,
						Extra: null,
					},
				],
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				const tzProbes = () =>
					calls.filter((c) => /@@session\.time_zone/i.test(c.sql));

				// 1st query on (sandhub, ap-shanghai) -> triggers 1st TZ probe
				const r1 = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE id = 1",
							database: "sandhub",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(r1.isError, false, r1.text);
				assert.equal(tzProbes().length, 1);
				const tz1 = (r1.parsed.result as { timezone?: Record<string, unknown> })
					.timezone;
				assert.equal(tz1?.session_time_zone, "+08:00");
				assert.equal(tz1?.system_time_zone, "CST");
				assert.equal(tz1?.offset, "+08:00");
				assert.equal(tz1?.db_now, "2026-12-06 12:00:00");

				// 2nd distinct SQL on SAME (sandhub, ap-shanghai) -> 0 additional TZ probes
				const r2 = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE id = 2",
							database: "sandhub",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(r2.isError, false, r2.text);
				assert.equal(tzProbes().length, 1, "Expected cached timezone for same (database, region)");
				const tz2 = (r2.parsed.result as { timezone?: Record<string, unknown> })
					.timezone;
				assert.equal(tz2?.db_now, "2026-12-06 12:00:00");

				// 3rd query on DIFFERENT region (sandhub, ap-singapore) -> triggers 2nd TZ probe
				const r3 = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE id = 3",
							database: "sandhub",
							region: "ap-singapore",
						},
					}),
				);
				assert.equal(r3.isError, false, r3.text);
				assert.equal(tzProbes().length, 2);
				const tz3 = (r3.parsed.result as { timezone?: Record<string, unknown> })
					.timezone;
				assert.equal(tz3?.session_time_zone, "SYSTEM");
				assert.equal(tz3?.system_time_zone, "UTC");
				assert.equal(tz3?.offset, "+00:00");
				assert.equal(tz3?.db_now, "2026-12-06 04:00:00");

				// 4th query on DIFFERENT database (billing, ap-shanghai) -> triggers 3rd TZ probe
				const r4 = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE id = 4",
							database: "billing",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(r4.isError, false, r4.text);
				assert.equal(tzProbes().length, 3);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	const invalidLiteralCases: Array<{ label: string; sql: string }> = [
		{
			label: "RFC3339 Z suffix",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-06T10:00:00Z'",
		},
		{
			label: "RFC3339 fractional seconds + Z",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-06T10:00:00.123Z'",
		},
		{
			label: "space separator + lowercase z",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-06 10:00:00z'",
		},
		{
			label: "RFC3339 +08:00 suffix",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-06T10:00:00+08:00'",
		},
		{
			label: "space separator +08:00 suffix",
			sql: "SELECT * FROM events WHERE created_at BETWEEN '2026-12-06 09:00:00+08:00' AND '2026-12-06 10:00:00'",
		},
		{
			label: "negative -05:00 suffix",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-06T10:00:00-05:00'",
		},
		{
			label: "compact +0800 offset suffix",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-06T10:00:00+0800'",
		},
	];

	for (const tc of invalidLiteralCases) {
		await t.test(
			`rejects ${tc.label} with INVALID_DATETIME_LITERAL and 0 upstream calls`,
			async () => {
				const harness = await startFakeUpstreams();
				const calls = attachFakeSqlUpstream(harness);
				const client = spawnMcpClient({ env: harness.env });
				try {
					await client.initialize();
					const res = parseToolText(
						await client.callTool("call_tool", {
							source: "ags",
							tool: "execute_sql",
							arguments: {
								sql: tc.sql,
								database: "sandhub",
								region: "ap-shanghai",
							},
						}),
					);
					assert.equal(res.isError, true);
					assert.equal(
						(res.parsed.error as { code?: string })?.code,
						"INVALID_DATETIME_LITERAL",
					);
					assert.equal(calls.length, 0);

					// CLI --allow-full-scan must still reject invalid datetime literals
					const cliRes = await runCli(
						[
							"sql",
							tc.sql,
							"--database",
							"sandhub",
							"--region",
							"ap-shanghai",
							"--allow-full-scan",
						],
						{ env: harness.env },
					);
					assert.notEqual(cliRes.code, 0);
					assert.equal(
						(JSON.parse(cliRes.stderr) as { error?: { code?: string } }).error
							?.code,
						"INVALID_DATETIME_LITERAL",
					);
					assert.equal(calls.length, 0);
				} finally {
					await client.close();
					await harness.close();
				}
			},
		);
	}

	await t.test(
		"allows plain DATETIME and CONVERT_TZ offset strings, and emits mismatch warning iff literal > db_now + 10m",
		async () => {
			const harness = await startFakeUpstreams();
			attachFakeSqlUpstream(harness, {
				defaultTz: {
					sess_tz: "+00:00",
					sys_tz: "UTC",
					db_now: "2026-12-06 04:00:00",
					utc_now: "2026-12-06 04:00:00",
				},
				explain: () => [
					{
						id: 1,
						select_type: "SIMPLE",
						table: "events",
						type: "range",
						key: "idx_created",
						rows: 100,
						Extra: "Using index condition",
					},
				],
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();

				// CONVERT_TZ with '+00:00', '+08:00' and past DATETIME -> allowed, no warning
				const okPast = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT CONVERT_TZ(created_at, '+00:00', '+08:00') FROM events WHERE created_at >= '2026-12-06 03:30:00'",
							database: "sandhub",
							region: "ap-singapore",
						},
					}),
				);
				assert.equal(okPast.isError, false, okPast.text);
				assert.equal(
					(okPast.parsed.result as { warnings?: unknown[] }).warnings,
					undefined,
				);

				// Exact +10m boundary ('04:10:00' vs db_now '04:00:00') -> no warning
				const exactBoundary = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 04:10:00'",
							database: "sandhub",
							region: "ap-singapore",
						},
					}),
				);
				assert.equal(exactBoundary.isError, false, exactBoundary.text);
				assert.equal(
					(exactBoundary.parsed.result as { warnings?: unknown[] }).warnings,
					undefined,
				);

				// +10m01s -> triggers prominent timezone mismatch warning
				const slightlyFuture = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 04:10:01'",
							database: "sandhub",
							region: "ap-singapore",
						},
					}),
				);
				assert.equal(slightlyFuture.isError, false, slightlyFuture.text);
				const warn1 = (slightlyFuture.parsed.result as { warnings?: string[] })
					.warnings;
				assert.ok(Array.isArray(warn1) && warn1.length > 0, "Expected warning at db_now + 10m01s");
				assert.match(warn1[0], /TIMEZONE_MISMATCH/i);
				assert.match(warn1[0], /2026-12-06 04:10:01/);

				// Classic UTC vs CST +8h mismatch -> triggers prominent warning
				const cstOnUtc = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 12:00:00'",
							database: "sandhub",
							region: "ap-singapore",
						},
					}),
				);
				assert.equal(cstOnUtc.isError, false, cstOnUtc.text);
				const warn2 = (cstOnUtc.parsed.result as { warnings?: string[] })
					.warnings;
				assert.ok(Array.isArray(warn2) && warn2.length > 0, "Expected warning for +8h mismatch");
				assert.match(warn2[0], /2026-12-06 12:00:00/);
				assert.match(warn2[0], /2026-12-06 04:00:00/);
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);
});

test("Cold/hot partition footer reminder for sandbox_instances and billing_stat", async (t) => {
	const cases: Array<{
		label: string;
		sql: string;
		expectSandboxNote: boolean;
		expectBillingNote: boolean;
	}> = [
		{
			label: "sandbox_instances filtered before today",
			sql: "SELECT id FROM sandbox_instances WHERE created_at >= '2026-12-05 00:00:00'",
			expectSandboxNote: true,
			expectBillingNote: false,
		},
		{
			label: "sandbox_instances with INTERVAL 3 DAY relative lookback",
			sql: "SELECT si.id FROM sandhub.sandbox_instances si WHERE si.created_at >= DATE_SUB(NOW(), INTERVAL 3 DAY)",
			expectSandboxNote: true,
			expectBillingNote: false,
		},
		{
			label: "sandbox_instances without time filter or archive union",
			sql: "SELECT id FROM sandbox_instances WHERE app_id = 'app-1'",
			expectSandboxNote: true,
			expectBillingNote: false,
		},
		{
			label: "billing_stat filtered before today",
			sql: "SELECT id FROM billing_stat WHERE created_at >= '2026-11-15 00:00:00'",
			expectSandboxNote: false,
			expectBillingNote: true,
		},
		{
			label: "billing_stat without time filter or archive union",
			sql: "SELECT id FROM billing_stat WHERE app_id = 'app-1'",
			expectSandboxNote: false,
			expectBillingNote: true,
		},
		{
			label: "joining historical sandbox_instances + billing_stat emits both notes",
			sql: "SELECT s.id FROM sandbox_instances s JOIN billing_stat b ON s.instance_id = b.instance_id WHERE s.created_at >= '2026-12-01 00:00:00'",
			expectSandboxNote: true,
			expectBillingNote: true,
		},
		{
			label: "sandbox_instances strictly scoped to today omits note",
			sql: "SELECT id FROM sandbox_instances WHERE created_at >= '2026-12-06 08:00:00'",
			expectSandboxNote: false,
			expectBillingNote: false,
		},
		{
			label: "sandbox_instances already unioned with daily archive omits note",
			sql: "SELECT instance_id FROM sandbox_instances WHERE created_at >= '2026-12-05 00:00:00' UNION ALL SELECT instance_id FROM sandbox_instances_20261205 WHERE created_at >= '2026-12-05 00:00:00'",
			expectSandboxNote: false,
			expectBillingNote: false,
		},
		{
			label: "billing_stat strictly scoped to today omits note",
			sql: "SELECT id FROM billing_stat WHERE created_at >= '2026-12-06 09:00:00'",
			expectSandboxNote: false,
			expectBillingNote: false,
		},
		{
			label: "billing_stat already unioned with monthly archive omits note",
			sql: "SELECT id FROM billing_stat WHERE created_at >= '2026-11-20 00:00:00' UNION ALL SELECT id FROM billing_stat_archive_202611 WHERE created_at >= '2026-11-20 00:00:00'",
			expectSandboxNote: false,
			expectBillingNote: false,
		},
		{
			label: "unrelated table filtered before today omits note",
			sql: "SELECT id FROM apps WHERE created_at >= '2026-11-01 00:00:00'",
			expectSandboxNote: false,
			expectBillingNote: false,
		},
	];

	for (const tc of cases) {
		await t.test(tc.label, async () => {
			const harness = await startFakeUpstreams();
			attachFakeSqlUpstream(harness, {
				defaultTz: {
					sess_tz: "+08:00",
					sys_tz: "CST",
					db_now: "2026-12-06 12:00:00",
					utc_now: "2026-12-06 04:00:00",
				},
				explain: () => [
					{
						id: 1,
						select_type: "SIMPLE",
						table: "sandbox_instances",
						type: "range",
						key: "idx_app_created",
						rows: 1000,
						Extra: "Using where",
					},
				],
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: tc.sql,
							database: "sandhub",
							region: "ap-shanghai",
						},
					}),
				);
				assert.equal(res.isError, false, res.text);
				const payload = res.parsed.result as Record<string, unknown>;
				const notes = (payload.partition_notes ?? []) as string[];
				const expectedCount =
					(tc.expectSandboxNote ? 1 : 0) + (tc.expectBillingNote ? 1 : 0);
				assert.equal(notes.length, expectedCount, `Notes: ${JSON.stringify(notes)}`);

				if (expectedCount > 0) {
					// Footer position: partition_notes must be the final key in the result payload
					const keys = Object.keys(payload);
					assert.equal(keys[keys.length - 1], "partition_notes");
				}
				if (tc.expectSandboxNote) {
					const sNote = notes.find((n) => /sandbox_instances/i.test(n));
					assert.ok(sNote, "Expected sandbox_instances partition note");
					assert.match(sNote, /stopped_at/i);
					assert.match(sNote, /instance_id/i);
				}
				if (tc.expectBillingNote) {
					const bNote = notes.find((n) => /billing_stat/i.test(n));
					assert.ok(bNote, "Expected billing_stat partition note");
					assert.match(bNote, /push_version/i);
					assert.match(bNote, /billing_stat_archive_YYYYMM/);
				}
			} finally {
				await client.close();
				await harness.close();
			}
		});
	}
});

test("MCP exposes no EXPLAIN bypass; only CLI `sql --allow-full-scan` skips EXPLAIN", async (t) => {
	const fullScanSql = "SELECT * FROM sandbox_instances WHERE status = 'error'";
	const blockingExplain = [
		{
			id: 1,
			select_type: "SIMPLE",
			table: "sandbox_instances",
			type: "ALL",
			key: null,
			rows: 20_000_000,
			Extra: "Using where",
		},
	];

	await t.test(
		"MCP strips all bypass flags before circuit hashing: blocks each bypass flag and trips REPEATED_FAILURE_CIRCUIT_OPEN on 3rd identical blocked SQL even with varying bypass keys",
		async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				explain: () => blockingExplain,
				showIndex: () => [],
			});
			const client = spawnMcpClient({ env: harness.env });
			try {
				await client.initialize();
				// 1. Distinct queries with different bypass flags all get stripped & blocked
				const distinctBypassAttempts: Array<Record<string, unknown>> = [
					{
						source: "ags",
						tool: "execute_sql",
						allow_full_scan: true,
						arguments: {
							sql: "SELECT * FROM sandbox_instances WHERE status = 'err_a'",
							database: "sandhub",
							region: "ap-shanghai",
						},
					},
					{
						source: "ags",
						tool: "execute_sql",
						allowFullScan: true,
						arguments: {
							sql: "SELECT * FROM sandbox_instances WHERE status = 'err_b'",
							database: "sandhub",
							region: "ap-shanghai",
							allow_full_scan: true,
						},
					},
					{
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: "SELECT * FROM sandbox_instances WHERE status = 'err_c'",
							database: "sandhub",
							region: "ap-shanghai",
							allowFullScan: true,
							skip_explain: true,
							bypass_explain: true,
						},
					},
				];

				for (const attempt of distinctBypassAttempts) {
					const res = parseToolText(
						await client.callTool("call_tool", attempt),
					);
					assert.equal(res.isError, true);
					assert.equal(
						(res.parsed.error as { code?: string })?.code,
						"EXPLAIN_GATE_BLOCKED",
					);
				}

				// 2. Repeating the SAME blocked SQL with varying bypass keys MUST trip 2-strike circuit on attempt #3 with 0 upstream calls
				const repeatedAttempts: Array<Record<string, unknown>> = [
					{
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: fullScanSql,
							database: "sandhub",
							region: "ap-shanghai",
							skip_explain: true,
						},
					},
					{
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: fullScanSql,
							database: "sandhub",
							region: "ap-shanghai",
							bypass_explain: true,
						},
					},
					{
						source: "ags",
						tool: "execute_sql",
						arguments: {
							sql: fullScanSql,
							database: "sandhub",
							region: "ap-shanghai",
							no_explain: true,
							bypass_gate: true,
						},
					},
				];

				const r1 = parseToolText(
					await client.callTool("call_tool", repeatedAttempts[0]),
				);
				assert.equal(r1.isError, true);
				assert.equal(
					(r1.parsed.error as { code?: string })?.code,
					"EXPLAIN_GATE_BLOCKED",
				);

				const r2 = parseToolText(
					await client.callTool("call_tool", repeatedAttempts[1]),
				);
				assert.equal(r2.isError, true);
				assert.equal(
					(r2.parsed.error as { code?: string })?.code,
					"EXPLAIN_GATE_BLOCKED",
				);

				const callsBeforeThird = calls.length;
				const r3 = parseToolText(
					await client.callTool("call_tool", repeatedAttempts[2]),
				);
				assert.equal(r3.isError, true);
				assert.equal(
					(r3.parsed.error as { code?: string })?.code,
					"REPEATED_FAILURE_CIRCUIT_OPEN",
				);
				assert.equal(
					calls.length,
					callsBeforeThird,
					"3rd repeated EXPLAIN_GATE_BLOCKED must short-circuit locally with 0 upstream calls",
				);

				// 3. Multi-region EXPLAIN_GATE_BLOCKED also participates in the 2-strike circuit breaker
				const multiReq = {
					source: "ags",
					tool: "execute_sql_multi_region",
					arguments: {
						sql: fullScanSql,
						regions: ["ap-shanghai"],
					},
				};
				const m1 = parseToolText(await client.callTool("call_tool", multiReq));
				assert.equal((m1.parsed.error as { code?: string })?.code, "EXPLAIN_GATE_BLOCKED");
				const m2 = parseToolText(await client.callTool("call_tool", multiReq));
				assert.equal((m2.parsed.error as { code?: string })?.code, "EXPLAIN_GATE_BLOCKED");
				const callsBeforeMultiThird = calls.length;
				const m3 = parseToolText(await client.callTool("call_tool", multiReq));
				assert.equal(
					(m3.parsed.error as { code?: string })?.code,
					"REPEATED_FAILURE_CIRCUIT_OPEN",
				);
				assert.equal(calls.length, callsBeforeMultiThird);

				const executedOriginal = calls.filter(
					(c) =>
						!/^\s*EXPLAIN\b/i.test(c.sql) &&
						!/^\s*SHOW\s+INDEX\b/i.test(c.sql) &&
						!/@@session\.time_zone/i.test(c.sql),
				);
				assert.equal(executedOriginal.length, 0);
				for (const c of calls) {
					assert.equal("allow_full_scan" in c.rawArgs, false);
					assert.equal("allowFullScan" in c.rawArgs, false);
					assert.equal("skip_explain" in c.rawArgs, false);
					assert.equal("bypass_explain" in c.rawArgs, false);
					assert.equal("no_explain" in c.rawArgs, false);
					assert.equal("bypass_gate" in c.rawArgs, false);
				}
			} finally {
				await client.close();
				await harness.close();
			}
		},
	);

	await t.test(
		"CLI `call` cannot bypass via JSON arg, CLI `sql` without flag blocks, and CLI `sql --allow-full-scan` skips EXPLAIN (single & multi-region)",
		async () => {
			const harness = await startFakeUpstreams();
			const calls = attachFakeSqlUpstream(harness, {
				explain: () => blockingExplain,
				showIndex: () => [],
			});
			try {
				// CLI `call` with allow_full_scan in JSON must still block
				const cliCallAttempt = await runCli(
					[
						"call",
						"ags",
						"execute_sql",
						JSON.stringify({
							sql: fullScanSql,
							database: "sandhub",
							region: "ap-shanghai",
							allow_full_scan: true,
						}),
					],
					{ env: harness.env },
				);
				assert.notEqual(cliCallAttempt.code, 0);
				assert.equal(
					(JSON.parse(cliCallAttempt.stderr) as { error?: { code?: string } })
						.error?.code,
					"EXPLAIN_GATE_BLOCKED",
				);

				// CLI `sql` without --allow-full-scan must block
				const cliSqlNoFlag = await runCli(
					[
						"sql",
						fullScanSql,
						"--database",
						"sandhub",
						"--region",
						"ap-shanghai",
					],
					{ env: harness.env },
				);
				assert.notEqual(cliSqlNoFlag.code, 0);
				assert.equal(
					(JSON.parse(cliSqlNoFlag.stderr) as { error?: { code?: string } })
						.error?.code,
					"EXPLAIN_GATE_BLOCKED",
				);

				// CLI `sql --allow-full-scan` skips EXPLAIN, still injects MAX_EXECUTION_TIME, TZ, and partition_notes
				const beforeBypass = calls.length;
				const cliSqlBypass = await runCli(
					[
						"sql",
						fullScanSql,
						"--database",
						"sandhub",
						"--region",
						"ap-shanghai",
						"--allow-full-scan",
					],
					{ env: harness.env },
				);
				assert.equal(cliSqlBypass.code, 0, cliSqlBypass.stderr);
				const bypassCalls = calls.slice(beforeBypass);
				assert.equal(
					bypassCalls.filter((c) => /^\s*EXPLAIN\b/i.test(c.sql)).length,
					0,
					"Expected 0 EXPLAIN calls when --allow-full-scan is set",
				);
				const execCall = bypassCalls.find(
					(c) => !/@@session\.time_zone/i.test(c.sql),
				);
				assert.equal(
					execCall?.sql,
					"SELECT /*+ MAX_EXECUTION_TIME(10000) */ * FROM sandbox_instances WHERE status = 'error'",
				);
				const parsedOut = JSON.parse(cliSqlBypass.stdout) as {
					result?: {
						timezone?: { db_now?: string };
						partition_notes?: string[];
					};
				};
				assert.equal(parsedOut.result?.timezone?.db_now, "2026-12-06 12:00:00");
				assert.equal(parsedOut.result?.partition_notes?.length, 1);

				// CLI `sql --multi-region --regions ... --allow-full-scan` skips EXPLAIN on multi-region
				const beforeMultiBypass = calls.length;
				const cliMultiBypass = await runCli(
					[
						"sql",
						fullScanSql,
						"--regions",
						"ap-shanghai,ap-beijing",
						"--allow-full-scan",
					],
					{ env: harness.env },
				);
				assert.equal(cliMultiBypass.code, 0, cliMultiBypass.stderr);
				const multiBypassCalls = calls.slice(beforeMultiBypass);
				assert.equal(
					multiBypassCalls.filter((c) => /^\s*EXPLAIN\b/i.test(c.sql)).length,
					0,
				);
				const multiExec = multiBypassCalls.find(
					(c) => c.tool === "execute_sql_multi_region",
				);
				assert.deepEqual(multiExec?.regions, ["ap-shanghai", "ap-beijing"]);
				assert.equal(
					multiExec?.sql,
					"SELECT /*+ MAX_EXECUTION_TIME(10000) */ * FROM sandbox_instances WHERE status = 'error'",
				);
			} finally {
				await harness.close();
			}
		},
	);
});







