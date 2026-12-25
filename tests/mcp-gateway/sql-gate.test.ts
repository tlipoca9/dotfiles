import assert from "node:assert/strict";
import test from "node:test";

import {
	createTempWorkspace,
	parseToolText,
	spawnGatewayClient,
	startMockUpstream,
	type MockUpstream,
	type ToolCallDirective,
} from "./helpers.ts";

interface RecordedSqlCall {
	tool: string;
	sql: string;
	database?: string;
	region?: string;
	regions?: string[];
	target?: string;
	rawArgs: Record<string, unknown>;
}

interface FakeSqlBehavior {
	singleTool?: string;
	multiTool?: string;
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
		ctx: { database?: string; region?: string; target?: string; tool: string },
	) => ToolCallDirective | Record<string, unknown>[] | undefined;
	showIndex?: (
		table: string,
		ctx: { database?: string; region?: string; target?: string; tool: string },
	) => ToolCallDirective | Record<string, unknown>[] | undefined;
	query?: (
		tool: string,
		args: Record<string, unknown>,
	) => ToolCallDirective | undefined;
}

function buildSqlConfig(
	url: string,
	spillDir: string,
	sqlGateOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		upstream: {
			url,
			tokenFile: "~/.config/test-gateway.token",
			timeoutMs: 5000,
		},
		server: {
			name: "sql-test-gateway",
			version: "1.0.0",
		},
		sqlGate: {
			singleQueryTools: ["db_execute_sql"],
			multiRegionTools: [
				{ tool: "db_execute_sql_multi", preflightTool: "db_execute_sql" },
			],
			defaultDatabase: "analytics",
			defaultRegions: ["region-a", "region-b", "region-c"],
			maxExecutionTimeMs: 10_000,
			partitionNotes: [
				{
					table: "events",
					archiveRegex: "^events_(?:\\d{6,8}|archive)",
					note: "PARTITION_NOTE (events): events is archived daily (events_YYYYMMDD); union hot + daily archive tables and deduplicate by event_id.",
				},
				{
					table: "metrics",
					archiveRegex: "^metrics_(?:\\d{6,8}|archive)",
					note: "PARTITION_NOTE (metrics): metrics is archived monthly (metrics_archive_YYYYMM); union hot + monthly archive tables for historical totals.",
				},
			],
			...sqlGateOverrides,
		},
		spill: {
			dir: spillDir,
			thresholdBytes: 8192,
			maxFiles: 50,
		},
	};
}

function attachFakeSqlUpstream(
	upstream: MockUpstream,
	behavior: FakeSqlBehavior = {},
): RecordedSqlCall[] {
	const calls: RecordedSqlCall[] = [];
	const singleTool = behavior.singleTool ?? "db_execute_sql";
	const multiTool = behavior.multiTool ?? "db_execute_sql_multi";
	const defaultTz = behavior.defaultTz ?? {
		sess_tz: "+08:00",
		sys_tz: "CST",
		db_now: "2026-12-06 12:00:00",
		utc_now: "2026-12-06 04:00:00",
	};

	upstream.onToolCall = (tool, args) => {
		const sql = typeof args.sql === "string" ? args.sql : "";
		const database =
			typeof args.database === "string" ? args.database : undefined;
		const region = typeof args.region === "string" ? args.region : undefined;
		const target = typeof args.target === "string" ? args.target : undefined;

		calls.push({
			tool,
			sql,
			database,
			region,
			regions: Array.isArray(args.regions)
				? (args.regions as string[])
				: undefined,
			target,
			rawArgs: { ...args },
		});

		if (tool === singleTool) {
			if (/@@session\.time_zone/i.test(sql) && /NOW\(\)/i.test(sql)) {
				const targetKey = `${database ?? "default"}::${region ?? "default"}::${target ?? "default"}`;
				const baseKey = `${database ?? "default"}::${region ?? "default"}`;
				const tz =
					behavior.tzByKey?.[targetKey] ??
					behavior.tzByKey?.[baseKey] ??
					defaultTz;
				return {
					json: {
						columns: ["sess_tz", "sys_tz", "db_now", "utc_now"],
						returned: 1,
						rows: [tz],
					},
				};
			}

			const showIdxMatch = sql.match(
				/^\s*SHOW\s+INDEX\s+FROM\s+(?:`?[^`.\s]+`?\.)?`?([^`\s;]+)`?/i,
			);
			if (showIdxMatch && behavior.showIndex) {
				const out = behavior.showIndex(showIdxMatch[1], {
					database,
					region,
					target,
					tool,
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
								rows: out,
							},
						};
					}
					return out;
				}
			}

			if (/^\s*EXPLAIN\b/i.test(sql) && behavior.explain) {
				const out = behavior.explain(sql, { database, region, target, tool });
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

		if (tool === multiTool) {
			const regions = Array.isArray(args.regions)
				? (args.regions as string[])
				: [];
			return {
				json: {
					data_complete: true,
					failed_regions: [],
					results: regions.map((r) => ({
						region: r,
						result: { columns: ["ok"], returned: 1, rows: [{ ok: 1 }] },
					})),
					echo_sql: sql,
					echo_regions: regions,
					echo_target: target,
				},
			};
		}

		return {
			json: {
				columns: ["ok"],
				returned: 1,
				rows: [{ ok: 1 }],
				echo_sql: sql,
				echo_region: region,
				echo_target: target,
			},
		};
	};

	return calls;
}

test("SQL classification: metadata verb passthrough vs multi-statement, EXPLAIN ANALYZE, and read-only enforcement", async (t) => {
	const passthroughCases: Array<{ label: string; sql: string }> = [
		{ label: "SHOW TABLES", sql: "SHOW TABLES" },
		{ label: "SHOW TABLE STATUS", sql: "SHOW TABLE STATUS LIKE 'events'" },
		{
			label: "SHOW CREATE TABLE with comments and trailing semicolon",
			sql: "  -- check\n/* block */\n# hash\nSHOW CREATE TABLE events;  -- tail",
		},
		{ label: "DESC table", sql: "DESC events" },
		{ label: "DESCRIBE table", sql: "  DESCRIBE events;" },
		{ label: "plain EXPLAIN", sql: "EXPLAIN SELECT * FROM events WHERE id = 1" },
		{
			label: "EXPLAIN FORMAT=JSON",
			sql: "EXPLAIN FORMAT=JSON SELECT * FROM events WHERE id = 1",
		},
		{
			label: "EXPLAIN on table named analyze",
			sql: "EXPLAIN SELECT * FROM analyze WHERE id = 1",
		},
		{
			label: "SHOW with semicolon in string literal",
			sql: "SHOW TABLES LIKE 'foo;bar'",
		},
	];

	for (const tc of passthroughCases) {
		await t.test(
			`passes through ${tc.label} directly with 1 upstream call and forwards extra routing args`,
			async () => {
				const ws = createTempWorkspace();
				const upstream = await startMockUpstream();
				const calls = attachFakeSqlUpstream(upstream);
				const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
				const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
				try {
					await client.initialize();
					const res = parseToolText(
						await client.callTool("call_tool", {
							tool: "db_execute_sql",
							arguments: {
								sql: tc.sql,
								database: "analytics",
								region: "region-a",
								target: "replica_ro",
							},
						}),
					);
					assert.equal(res.isError, false, res.text);
					assert.equal(calls.length, 1);
					assert.equal(calls[0].target, "replica_ro");
				} finally {
					await client.close();
					await upstream.close();
					ws.cleanup();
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
			label: "multi-statement SHOW; DROP",
			sql: "SHOW TABLES; DROP TABLE events",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "double trailing semicolon",
			sql: "SELECT 1;;",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "semicolon in conditional executable comment",
			sql: "SELECT 1 /*!50000 ; DROP TABLE events */",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "MySQL non-comment --1 followed by semicolon",
			sql: "SELECT 1--1; DROP TABLE events",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "SHOW with MySQL non-comment --1 followed by semicolon",
			sql: "SHOW TABLES--1; DROP TABLE events",
			expectedCode: "MULTI_STATEMENT_BLOCKED",
		},
		{
			label: "EXPLAIN ANALYZE",
			sql: "EXPLAIN ANALYZE SELECT * FROM events",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "EXPLAIN FORMAT=TREE ANALYZE",
			sql: "EXPLAIN FORMAT=TREE ANALYZE SELECT * FROM events",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "DESCRIBE ANALYZE",
			sql: "DESCRIBE ANALYZE SELECT 1",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "EXPLAIN with MySQL conditional comment ANALYZE bypass",
			sql: "EXPLAIN /*!80018 ANALYZE */ SELECT * FROM events",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "DESCRIBE with MySQL conditional comment ANALYZE bypass",
			sql: "DESCRIBE /*!80018 ANALYZE */ SELECT * FROM events",
			expectedCode: "EXPLAIN_ANALYZE_BLOCKED",
		},
		{
			label: "INSERT",
			sql: "INSERT INTO events VALUES (1)",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "UPDATE",
			sql: "UPDATE events SET status = 'done'",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "DELETE with leading comments",
			sql: "-- bypass\n/* block */\n# hash\nDELETE FROM events WHERE id = 1",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "DROP TABLE",
			sql: "DROP TABLE events",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "SET variable",
			sql: "SET SESSION max_execution_time = 0",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "conditional executable comment",
			sql: "/*!50000 DROP TABLE events */",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "WITH CTE followed by DELETE",
			sql: "WITH cte AS (SELECT id FROM events) DELETE FROM events",
			expectedCode: "READ_ONLY_VIOLATION",
		},
		{
			label: "comment-only SQL",
			sql: "/* nothing */ -- still nothing",
			expectedCode: "READ_ONLY_VIOLATION",
		},
	];

	for (const tc of rejectedCases) {
		await t.test(
			`rejects ${tc.label} with ${tc.expectedCode} and 0 upstream calls`,
			async () => {
				const ws = createTempWorkspace();
				const upstream = await startMockUpstream();
				const calls = attachFakeSqlUpstream(upstream);
				const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
				const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
				try {
					await client.initialize();
					const res = parseToolText(
						await client.callTool("call_tool", {
							tool: "db_execute_sql",
							arguments: {
								sql: tc.sql,
								database: "analytics",
								region: "region-a",
							},
						}),
					);
					assert.equal(res.isError, true);
					assert.equal(
						(res.parsed.error as { code?: string })?.code,
						tc.expectedCode,
					);
					assert.equal(calls.length, 0);
				} finally {
					await client.close();
					await upstream.close();
					ws.cleanup();
				}
			},
		);
	}
});

test("EXPLAIN safety gate (allow vs block), SHOW INDEX enrichment, and extra routing param forwarding", async (t) => {
	const allowedCases: Array<{
		label: string;
		sql: string;
		explainRows: Record<string, unknown>[];
	}> = [
		{
			label: "No tables used",
			sql: "SELECT 1",
			explainRows: [
				{ id: 1, table: null, type: null, key: null, rows: null, Extra: "No tables used" },
			],
		},
		{
			label: "const point lookup",
			sql: "SELECT * FROM events WHERE id = 42",
			explainRows: [
				{ id: 1, table: "events", type: "const", key: "PRIMARY", rows: 1, Extra: null },
			],
		},
		{
			label: "small table exemption (rows=50000)",
			sql: "SELECT * FROM config_items ORDER BY name",
			explainRows: [
				{
					id: 1,
					table: "config_items",
					type: "ALL",
					key: null,
					rows: 50000,
					Extra: "Using filesort; Using temporary",
				},
			],
		},
		{
			label: "indexed range scan at 200000 boundary",
			sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 11:00:00'",
			explainRows: [
				{
					id: 1,
					table: "events",
					type: "range",
					key: "idx_created_at",
					rows: 200000,
					Extra: "Using index condition",
				},
			],
		},
		{
			label: "WITH CTE SELECT",
			sql: "-- lead\nWITH recent AS (SELECT id FROM events WHERE tenant_id = 't1') SELECT * FROM recent;",
			explainRows: [
				{
					id: 1,
					table: "events",
					type: "ref",
					key: "idx_tenant_id",
					rows: 120,
					Extra: "Using where",
				},
			],
		},
	];

	for (const tc of allowedCases) {
		await t.test(`allows ${tc.label} and forwards target to EXPLAIN, TZ probe, and execution`, async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const calls = attachFakeSqlUpstream(upstream, {
				explain: () => tc.explainRows,
			});
			const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: tc.sql,
							database: "analytics",
							region: "region-a",
							target: "replica_ro",
						},
					}),
				);
				assert.equal(res.isError, false, res.text);
				const explainCalls = calls.filter((c) => /^\s*EXPLAIN\b/i.test(c.sql));
				const tzCalls = calls.filter((c) => /@@session\.time_zone/i.test(c.sql));
				const execCalls = calls.filter(
					(c) =>
						!/^\s*EXPLAIN\b/i.test(c.sql) &&
						!/@@session\.time_zone/i.test(c.sql),
				);
				assert.equal(explainCalls.length, 1);
				assert.equal(tzCalls.length, 1);
				assert.equal(execCalls.length, 1);
				assert.equal(explainCalls[0].target, "replica_ro");
				assert.equal(tzCalls[0].target, "replica_ro");
				assert.equal(execCalls[0].target, "replica_ro");
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		});
	}

	const blockedCases: Array<{
		label: string;
		sql: string;
		explainResult: ToolCallDirective | Record<string, unknown>[];
	}> = [
		{
			label: "missing key with rows=50001",
			sql: "SELECT * FROM events WHERE payload LIKE '%err%'",
			explainResult: [
				{ id: 1, table: "events", type: "ref", key: null, rows: 50001, Extra: "Using where" },
			],
		},
		{
			label: "type=ALL full table scan",
			sql: "SELECT * FROM events WHERE status = 'err'",
			explainResult: [
				{ id: 1, table: "events", type: "ALL", key: null, rows: 100000, Extra: "Using where" },
			],
		},
		{
			label: "type=index full index scan",
			sql: "SELECT tenant_id FROM events GROUP BY tenant_id",
			explainResult: [
				{ id: 1, table: "events", type: "index", key: "idx_tenant", rows: 60000, Extra: "Using index" },
			],
		},
		{
			label: "rows=200001 exceeds cap",
			sql: "SELECT * FROM events WHERE created_at >= '2026-12-01 00:00:00'",
			explainResult: [
				{ id: 1, table: "events", type: "range", key: "idx_created", rows: 200001, Extra: "Using index condition" },
			],
		},
		{
			label: "rows=null without const fold",
			sql: "SELECT * FROM events WHERE tenant_id = 'x'",
			explainResult: [
				{ id: 1, table: "events", type: "ref", key: "idx_tenant", rows: null, Extra: "Using where" },
			],
		},
		{
			label: "Using filesort on >50k rows",
			sql: "SELECT * FROM events WHERE tenant_id = 'x' ORDER BY updated_at DESC",
			explainResult: [
				{ id: 1, table: "events", type: "ref", key: "idx_tenant", rows: 50001, Extra: "Using where; Using filesort" },
			],
		},
		{
			label: "Using temporary on >50k rows",
			sql: "SELECT status, COUNT(*) FROM events WHERE tenant_id = 'x' GROUP BY status",
			explainResult: [
				{ id: 1, table: "events", type: "ref", key: "idx_tenant", rows: 80000, Extra: "Using where; Using temporary" },
			],
		},
		{
			label: "empty EXPLAIN rows fails closed",
			sql: "SELECT * FROM events WHERE id = 1",
			explainResult: [],
		},
		{
			label: "malformed EXPLAIN payload fails closed",
			sql: "SELECT * FROM events WHERE id = 1",
			explainResult: { json: { unexpected: true } },
		},
	];

	for (const tc of blockedCases) {
		await t.test(`blocks ${tc.label} and never executes original SQL`, async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const calls = attachFakeSqlUpstream(upstream, {
				explain: () => tc.explainResult,
				showIndex: () => [],
			});
			const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: tc.sql,
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				assert.equal(res.isError, true);
				assert.equal(
					(res.parsed.error as { code?: string })?.code,
					"EXPLAIN_GATE_BLOCKED",
				);
				const executed = calls.filter(
					(c) =>
						!/^\s*EXPLAIN\b/i.test(c.sql) &&
						!/^\s*SHOW\s+INDEX\b/i.test(c.sql) &&
						!/@@session\.time_zone/i.test(c.sql),
				);
				assert.equal(executed.length, 0);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		});
	}

	await t.test(
		"resolves alias for SHOW INDEX, forwards target, orders composite columns, caps at 3 tables, and skips <derived*>",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const showCalls: Array<{ table: string; target?: string }> = [];
			attachFakeSqlUpstream(upstream, {
				explain: () => [
					{ id: 1, table: "<derived2>", type: "ALL", key: null, rows: 100_000, Extra: null },
					{ id: 1, table: "ev", type: "ALL", key: null, rows: 20_000_000, Extra: "Using where" },
					{ id: 1, table: "t2", type: "ALL", key: null, rows: 120_000, Extra: null },
					{ id: 1, table: "t3", type: "ALL", key: null, rows: 130_000, Extra: null },
					{ id: 1, table: "t4", type: "ALL", key: null, rows: 140_000, Extra: null },
				],
				showIndex: (table, ctx) => {
					showCalls.push({ table, target: ctx.target });
					if (table === "table_two") {
						return { isError: true, text: "SHOW INDEX denied" };
					}
					if (table === "events") {
						return [
							{ Non_unique: 1, Key_name: "idx_tenant_created", Seq_in_index: 2, Column_name: "created_at", Cardinality: 18_000_000 },
							{ Non_unique: 1, Key_name: "idx_tenant_created", Seq_in_index: 1, Column_name: "tenant_id", Cardinality: 400 },
							{ Non_unique: 0, Key_name: "PRIMARY", Seq_in_index: 1, Column_name: "id", Cardinality: 20_000_000 },
						];
					}
					return [
						{ Non_unique: 0, Key_name: "PRIMARY", Seq_in_index: 1, Column_name: "id", Cardinality: 10000 },
					];
				},
			});
			const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT ev.id FROM analytics.events AS ev JOIN table_two t2 ON ev.id=t2.id JOIN table_three t3 ON t2.id=t3.id JOIN table_four t4 ON t3.id=t4.id",
							database: "analytics",
							region: "region-a",
							target: "replica_ro",
						},
					}),
				);
				assert.equal(res.isError, true);
				assert.deepEqual(showCalls, [
					{ table: "events", target: "replica_ro" },
					{ table: "table_two", target: "replica_ro" },
					{ table: "table_three", target: "replica_ro" },
				]);
				const errObj = res.parsed.error as {
					table_indexes?: Array<{
						table: string;
						indexes: Array<{ name: string; unique: boolean; columns: string[]; cardinality: number | null }>;
						error?: string;
					}>;
				};
				assert.equal(errObj.table_indexes?.length, 3);
				assert.deepEqual(errObj.table_indexes?.[0].indexes, [
					{
						name: "idx_tenant_created",
						unique: false,
						columns: ["tenant_id", "created_at"],
						cardinality: 18_000_000,
					},
					{
						name: "PRIMARY",
						unique: true,
						columns: ["id"],
						cardinality: 20_000_000,
					},
				]);
				assert.ok(errObj.table_indexes?.[1].error);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);
});

test("MAX_EXECUTION_TIME injection, timezone probe & warnings, configurable partitionNotes, and bypass stripping", async (t) => {
	await t.test(
		"injects configured MAX_EXECUTION_TIME on SELECT, WITH RECURSIVE, and existing hints without duplicating",
		async () => {
			const cases = [
				{
					sql: "SELECT id FROM events WHERE id = 1",
					expected: "SELECT /*+ MAX_EXECUTION_TIME(7500) */ id FROM events WHERE id = 1",
				},
				{
					sql: "WITH RECURSIVE a(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM a WHERE n < 5), b AS (SELECT 'SELECT )' AS txt FROM (SELECT 1) s) SELECT * FROM a JOIN b",
					expected:
						"WITH RECURSIVE a(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM a WHERE n < 5), b AS (SELECT 'SELECT )' AS txt FROM (SELECT 1) s) SELECT /*+ MAX_EXECUTION_TIME(7500) */ * FROM a JOIN b",
				},
				{
					sql: "SELECT /*+ MAX_EXECUTION_TIME(2500) */ id FROM events WHERE id = 1",
					expected: "SELECT /*+ MAX_EXECUTION_TIME(2500) */ id FROM events WHERE id = 1",
				},
				{
					sql: "SELECT /*+ BKA(events) */ id FROM events WHERE id = 1",
					expected: "SELECT /*+ MAX_EXECUTION_TIME(7500) BKA(events) */ id FROM events WHERE id = 1",
				},
				{
					sql: "SELECT id FROM events WHERE msg = 'MAX_EXECUTION_TIME(500)'",
					expected: "SELECT /*+ MAX_EXECUTION_TIME(7500) */ id FROM events WHERE msg = 'MAX_EXECUTION_TIME(500)'",
				},
			];

			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const calls = attachFakeSqlUpstream(upstream, {
				explain: () => [
					{ id: 1, table: "events", type: "const", key: "PRIMARY", rows: 1, Extra: null },
				],
			});
			const cfgPath = ws.writeConfig(
				buildSqlConfig(upstream.url, ws.spillDir, { maxExecutionTimeMs: 7500 }),
			);
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				for (const tc of cases) {
					const before = calls.length;
					const res = parseToolText(
						await client.callTool("call_tool", {
							tool: "db_execute_sql",
							arguments: {
								sql: tc.sql,
								database: "analytics",
								region: "region-a",
								max_execution_time_ms: 999999,
							},
						}),
					);
					assert.equal(res.isError, false, res.text);
					const execCall = calls
						.slice(before)
						.find(
							(c) =>
								!/^\s*EXPLAIN\b/i.test(c.sql) &&
								!/@@session\.time_zone/i.test(c.sql),
						);
					assert.equal(execCall?.sql, tc.expected);
					assert.equal("max_execution_time_ms" in (execCall?.rawArgs ?? {}), false);
				}
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"rejects ISO-Z/offset datetime literals, caches TZ per (database, region, target), and warns on > db_now + 10m",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const calls = attachFakeSqlUpstream(upstream, {
				tzByKey: {
					"analytics::region-a::default": {
						sess_tz: "+00:00",
						sys_tz: "UTC",
						db_now: "2026-12-06 04:00:00",
						utc_now: "2026-12-06 04:00:00",
					},
					"analytics::region-a::replica_ro": {
						sess_tz: "+08:00",
						sys_tz: "CST",
						db_now: "2026-12-06 12:00:00",
						utc_now: "2026-12-06 04:00:00",
					},
				},
				explain: () => [
					{ id: 1, table: "events", type: "range", key: "idx_created", rows: 100, Extra: null },
				],
			});
			const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();

				// Invalid RFC3339 Z / offset literals rejected with 0 upstream calls.
				for (const badSql of [
					"SELECT * FROM events WHERE created_at >= '2026-12-06T03:00:00Z'",
					"SELECT * FROM events WHERE created_at >= '2026-12-06 03:00:00+08:00'",
					"SELECT * FROM events WHERE created_at >= '2026-12-06T03:00:00-05:00'",
				]) {
					const badRes = parseToolText(
						await client.callTool("call_tool", {
							tool: "db_execute_sql",
							arguments: { sql: badSql, database: "analytics", region: "region-a" },
						}),
					);
					assert.equal(badRes.isError, true);
					assert.equal(
						(badRes.parsed.error as { code?: string })?.code,
						"INVALID_DATETIME_LITERAL",
					);
				}
				assert.equal(calls.length, 0);

				// First query on default target (UTC 04:00:00) with +10m01s future literal -> warns.
				const futureRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 04:10:01'",
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				assert.equal(futureRes.isError, false);
				const warnings = (futureRes.parsed.result as { warnings?: string[] }).warnings;
				assert.ok(Array.isArray(warnings) && warnings.length === 1);
				assert.match(warnings[0], /TIMEZONE_MISMATCH_WARNING/);

				// Same (database, region, default) -> cached TZ, exact +10m boundary -> no warning.
				const tzCount1 = calls.filter((c) => /@@session\.time_zone/i.test(c.sql)).length;
				assert.equal(tzCount1, 1);
				const exactRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT CONVERT_TZ(created_at, '+00:00', '+08:00') FROM events WHERE created_at >= '2026-12-06 04:10:00'",
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				assert.equal(exactRes.isError, false);
				assert.equal((exactRes.parsed.result as { warnings?: unknown[] }).warnings, undefined);
				assert.equal(
					calls.filter((c) => /@@session\.time_zone/i.test(c.sql)).length,
					1,
				);

				// Different target ("replica_ro" at +08:00 12:00:00) MUST trigger its own TZ probe and NOT warn on 11:30:00!
				const replicaRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 11:30:00'",
							database: "analytics",
							region: "region-a",
							target: "replica_ro",
						},
					}),
				);
				assert.equal(replicaRes.isError, false);
				assert.equal(
					calls.filter((c) => /@@session\.time_zone/i.test(c.sql)).length,
					2,
				);
				assert.equal(
					(replicaRes.parsed.result as { timezone?: { offset?: string } }).timezone?.offset,
					"+08:00",
				);
				assert.equal(
					(replicaRes.parsed.result as { warnings?: unknown[] }).warnings,
					undefined,
				);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"emits configurable partitionNotes as footer on historical/unfiltered queries and omits when today-only or archive-unioned",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			attachFakeSqlUpstream(upstream, {
				explain: () => [
					{ id: 1, table: "events", type: "range", key: "idx_created", rows: 500, Extra: null },
				],
			});
			const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();

				// Join historical events + metrics -> both notes emitted in footer position
				const bothRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT e.id FROM events e JOIN metrics m ON e.id = m.event_id WHERE e.created_at >= '2026-12-01 00:00:00'",
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				const payload = bothRes.parsed.result as Record<string, unknown>;
				const notes = payload.partition_notes as string[];
				assert.equal(notes.length, 2);
				assert.equal(Object.keys(payload).at(-1), "partition_notes");

				// INTERVAL 3 DAY triggers note
				const intervalRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= DATE_SUB(NOW(), INTERVAL 3 DAY)",
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				assert.equal(
					((intervalRes.parsed.result as { partition_notes?: string[] }).partition_notes ?? []).length,
					1,
				);

				// Today-only omits note
				const todayRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-06 08:00:00'",
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				assert.equal(
					(todayRes.parsed.result as { partition_notes?: unknown }).partition_notes,
					undefined,
				);

				// Unioned with archive table omits note
				const unionRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: {
							sql: "SELECT id FROM events WHERE created_at >= '2026-12-05 00:00:00' UNION ALL SELECT id FROM events_20261205 WHERE created_at >= '2026-12-05 00:00:00'",
							database: "analytics",
							region: "region-a",
						},
					}),
				);
				assert.equal(
					(unionRes.parsed.result as { partition_notes?: unknown }).partition_notes,
					undefined,
				);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"strips bypass args before circuit hashing so 3rd repeated blocked SQL trips REPEATED_FAILURE_CIRCUIT_OPEN",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const calls = attachFakeSqlUpstream(upstream, {
				explain: () => [
					{ id: 1, table: "events", type: "ALL", key: null, rows: 10_000_000, Extra: "Using where" },
				],
				showIndex: () => [],
			});
			const cfgPath = ws.writeConfig(buildSqlConfig(upstream.url, ws.spillDir));
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				const fullScanSql = "SELECT * FROM events WHERE status = 'error'";

				const r1 = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: { sql: fullScanSql, database: "analytics", region: "region-a", skip_explain: true },
					}),
				);
				assert.equal((r1.parsed.error as { code?: string })?.code, "EXPLAIN_GATE_BLOCKED");

				const r2 = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: { sql: fullScanSql, database: "analytics", region: "region-a", allow_full_scan: true, bypass_gate: true },
					}),
				);
				assert.equal((r2.parsed.error as { code?: string })?.code, "EXPLAIN_GATE_BLOCKED");

				const callsBeforeThird = calls.length;
				const r3 = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql",
						arguments: { sql: fullScanSql, database: "analytics", region: "region-a", no_explain: true },
					}),
				);
				assert.equal(
					(r3.parsed.error as { code?: string })?.code,
					"REPEATED_FAILURE_CIRCUIT_OPEN",
				);
				assert.equal(calls.length, callsBeforeThird);
				for (const c of calls) {
					assert.equal("skip_explain" in c.rawArgs, false);
					assert.equal("allow_full_scan" in c.rawArgs, false);
					assert.equal("bypass_gate" in c.rawArgs, false);
					assert.equal("no_explain" in c.rawArgs, false);
				}
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);
});

test("Multi-region SQL fan-out: explicit preflightTool, target forwarding, fail-closed missing regions, and partial isolation", async (t) => {
	await t.test(
		"fails closed with INVALID_ARGS and 0 upstream calls when neither args.regions nor defaultRegions are provided",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream();
			const calls = attachFakeSqlUpstream(upstream);
			const cfgPath = ws.writeConfig(
				buildSqlConfig(upstream.url, ws.spillDir, { defaultRegions: [] }),
			);
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				const missingRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql_multi",
						arguments: { sql: "SELECT id FROM events WHERE id = 1" },
					}),
				);
				assert.equal(missingRes.isError, true);
				assert.equal(
					(missingRes.parsed.error as { code?: string })?.code,
					"INVALID_ARGS",
				);

				const emptyRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql_multi",
						arguments: { sql: "SELECT id FROM events WHERE id = 1", regions: [] },
					}),
				);
				assert.equal(emptyRes.isError, true);
				assert.equal(
					(emptyRes.parsed.error as { code?: string })?.code,
					"INVALID_ARGS",
				);

				const passthroughMissingRes = parseToolText(
					await client.callTool("call_tool", {
						tool: "db_execute_sql_multi",
						arguments: { sql: "SHOW TABLES" },
					}),
				);
				assert.equal(passthroughMissingRes.isError, true);
				assert.equal(
					(passthroughMissingRes.parsed.error as { code?: string })?.code,
					"INVALID_ARGS",
				);
				assert.equal(calls.length, 0);
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);

	await t.test(
		"uses explicit preflightTool, forwards target, expands defaultRegions, isolates blocked/failed regions, and merges upstream failed_regions",
		async () => {
			const ws = createTempWorkspace();
			const upstream = await startMockUpstream({
				tools: [
					{ name: "custom_sql_single", description: "single" },
					{ name: "custom_sql_multi", description: "multi" },
				],
			});
			const calls = attachFakeSqlUpstream(upstream, {
				singleTool: "custom_sql_single",
				multiTool: "custom_sql_multi",
				explain: (_sql, ctx) => {
					if (ctx.region === "region-b") {
						return [
							{ id: 1, table: "events", type: "ALL", key: null, rows: 12_000_000, Extra: "Using where" },
						];
					}
					if (ctx.region === "region-c") {
						return { httpStatus: 500, httpBody: '{"error":"region-c down"}' };
					}
					return [
						{ id: 1, table: "events", type: "ref", key: "idx_tenant", rows: 500, Extra: "Using where" },
					];
				},
				showIndex: (table) => [
					{ Table: table, Non_unique: 0, Key_name: "PRIMARY", Seq_in_index: 1, Column_name: "id", Cardinality: 12_000_000 },
				],
				query: (tool) => {
					if (tool === "custom_sql_multi") {
						return {
							json: {
								data_complete: false,
								failed_regions: [{ region: "region-d", error: "exec timeout" }],
								results: [
									{ region: "region-a", result: { rows: [{ id: 101 }] } },
								],
							},
						};
					}
					return undefined;
				},
			});

			const cfgPath = ws.writeConfig(
				buildSqlConfig(upstream.url, ws.spillDir, {
					singleQueryTools: ["custom_sql_single"],
					multiRegionTools: [
						{ tool: "custom_sql_multi", preflightTool: "custom_sql_single" },
					],
					defaultRegions: ["region-a", "region-b", "region-c"],
				}),
			);
			const client = spawnGatewayClient(["--config", cfgPath], { env: ws.env });
			try {
				await client.initialize();
				const res = parseToolText(
					await client.callTool("call_tool", {
						tool: "custom_sql_multi",
						arguments: {
							sql: "SELECT id FROM events WHERE tenant_id = 't1'",
							target: "replica_ro",
						},
					}),
				);
				assert.equal(res.isError, false, res.text);

				// Every preflight/SHOW INDEX/TZ call must use custom_sql_single and forward target="replica_ro"
				const preflightCalls = calls.filter((c) => c.tool === "custom_sql_single");
				assert.ok(preflightCalls.length >= 4);
				for (const c of preflightCalls) {
					assert.equal(c.target, "replica_ro");
				}

				// Multi-region call runs ONLY on passed region-a with injected timeout & forwarded target
				const multiCalls = calls.filter((c) => c.tool === "custom_sql_multi");
				assert.equal(multiCalls.length, 1);
				assert.deepEqual(multiCalls[0].regions, ["region-a"]);
				assert.equal(multiCalls[0].target, "replica_ro");
				assert.equal(
					multiCalls[0].sql,
					"SELECT /*+ MAX_EXECUTION_TIME(10000) */ id FROM events WHERE tenant_id = 't1'",
				);

				const payload = res.parsed.result as {
					executed_regions?: string[];
					blocked_regions?: Array<{ region: string; table_indexes: Array<{ table: string }> }>;
					failed_regions?: Array<{ region: string }>;
				};
				assert.deepEqual(payload.executed_regions, ["region-a"]);
				assert.equal(payload.blocked_regions?.length, 1);
				assert.equal(payload.blocked_regions?.[0].region, "region-b");
				assert.equal(payload.blocked_regions?.[0].table_indexes[0].table, "events");

				const failedNames = (payload.failed_regions ?? []).map((f) => f.region);
				assert.ok(failedNames.includes("region-c"));
				assert.ok(failedNames.includes("region-d"));
			} finally {
				await client.close();
				await upstream.close();
				ws.cleanup();
			}
		},
	);
});
