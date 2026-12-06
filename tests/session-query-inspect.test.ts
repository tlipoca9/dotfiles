import assert from "node:assert/strict";
import test from "node:test";

import { createSessionQueryFixture } from "./helpers/session-query-fixtures.ts";

test("show: resolves Paseo agentId, Antigravity/Codex/Cursor IDs, unique prefixes, and errors on missing or ambiguous IDs", () => {
	const fx = createSessionQueryFixture();
	try {
		const agCid = "11111111-aaaa-4111-8111-111111111111";
		const agPrefixCollisionA = "abcdef01-1111-4111-8111-111111111111";
		const agPrefixCollisionB = "abcdef02-2222-4222-8222-222222222222";
		const omCid = "99999999-9999-4999-8999-999999999999";
		const codexId = "codex-inspect-001";
		const cursorId = "cursor-inspect-001";

		// Old session (> 30 days ago) should still resolve by ID!
		const oldTs = "2025-01-15T10:00:00.000Z";
		const recentTs = "2026-12-05T10:00:00.000Z";

		fx.addPaseoAgent({
			id: "paseo-ag-root-42",
			provider: "antigravity",
			cwd: "/Users/dev/code/service-alpha",
			title: "Alpha root",
			sessionId: agCid,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addAntigravitySession({
			cid: agCid,
			mtime: new Date(oldTs),
			records: [
				{
					type: "USER_INPUT",
					created_at: oldTs,
					content: "Investigate slow query in alpha",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2025-01-15T10:01:00.000Z",
					content: "Checked the index plan.",
					tool_calls: [{ name: "read_file", arguments: JSON.stringify({ Path: "/Users/dev/code/service-alpha/db.go" }) }],
				},
			],
		});

		// Background om_worker should still be resolvable when targeted directly by ID
		fx.addPaseoAgent({
			id: "paseo-om-worker-9",
			provider: "antigravity",
			cwd: "/Users/dev/code/service-alpha",
			labels: { "observational-memory.worker": "true" },
			sessionId: omCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: omCid,
			mtime: new Date(recentTs),
			records: [
				{
					type: "USER_INPUT",
					created_at: recentTs,
					content: "Archive observations",
				},
			],
		});

		// Two sessions sharing prefix "abcdef"
		fx.addAntigravitySession({
			cid: agPrefixCollisionA,
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [{ type: "USER_INPUT", created_at: "2026-12-05T11:00:00.000Z", content: "Collision A task" }],
		});
		fx.addAntigravitySession({
			cid: agPrefixCollisionB,
			mtime: new Date("2026-12-05T11:05:00.000Z"),
			records: [{ type: "USER_INPUT", created_at: "2026-12-05T11:05:00.000Z", content: "Collision B task" }],
		});

		// Codex session with Paseo agent link
		fx.addPaseoAgent({
			id: "paseo-cx-77",
			provider: "codex",
			cwd: "/Users/dev/code/service-beta",
			sessionId: codexId,
			sessionIdStyle: "rawUuid",
		});
		fx.addCodexSession({
			filename: "rollout-2026-12-05-inspect.jsonl",
			mtime: new Date(recentTs),
			records: [
				{
					timestamp: recentTs,
					type: "session_meta",
					payload: { id: codexId, cwd: "/Users/dev/code/service-beta" },
				},
				{
					timestamp: "2026-12-05T10:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Fix Codex retry bug" }] },
					},
				},
				{
					timestamp: "2026-12-05T10:02:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "AgentMessage", content: [{ type: "text", text: "Added exponential backoff." }] },
					},
				},
			],
		});

		// Cursor session
		fx.addCursorSession({
			project: "Users-dev-code-ui",
			id: cursorId,
			mtime: new Date(recentTs),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 06:00 PM (UTC+8)</timestamp>\n<user_query>Align sidebar spacing</user_query>",
							},
						],
					},
				},
				{
					role: "assistant",
					message: { content: [{ type: "text", text: "Updated CSS padding tokens." }] },
				},
			],
		});

		// Table-driven resolution across all ID styles and unique prefixes
		const resolveCases = [
			{ name: "full Paseo agentId (Antigravity)", query: "paseo-ag-root-42", expectedId: agCid, expectedHarness: "antigravity" },
			{ name: "unique prefix of Paseo agentId", query: "paseo-ag-root", expectedId: agCid, expectedHarness: "antigravity" },
			{ name: "full Antigravity cid", query: agCid, expectedId: agCid, expectedHarness: "antigravity" },
			{ name: "unique prefix of Antigravity cid", query: "11111111-aa", expectedId: agCid, expectedHarness: "antigravity" },
			{ name: "background om_worker targeted directly by Paseo ID", query: "paseo-om-worker-9", expectedId: omCid, expectedHarness: "antigravity" },
			{ name: "full Codex ID", query: codexId, expectedId: codexId, expectedHarness: "codex" },
			{ name: "unique prefix of Codex ID", query: "codex-insp", expectedId: codexId, expectedHarness: "codex" },
			{ name: "Paseo agentId pointing to Codex session", query: "paseo-cx-77", expectedId: codexId, expectedHarness: "codex" },
			{ name: "full Cursor ID", query: cursorId, expectedId: cursorId, expectedHarness: "cursor" },
			{ name: "unique prefix of Cursor ID", query: "cursor-insp", expectedId: cursorId, expectedHarness: "cursor" },
		];

		for (const tc of resolveCases) {
			const res = fx.runCli(["show", tc.query, "--format", "json"]);
			assert.equal(res.status, 0, `${tc.name}: ${res.stderr}`);
			const data = res.json as { session: { id: string; harness: string } };
			assert.equal(data.session.id, tc.expectedId, tc.name);
			assert.equal(data.session.harness, tc.expectedHarness, tc.name);
		}

		// Not found -> SESSION_NOT_FOUND
		const missing = fx.runCli(["show", "does-not-exist-999"]);
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /SESSION_NOT_FOUND/);

		// Ambiguous prefix -> AMBIGUOUS_SESSION_ID listing both candidates
		const ambiguous = fx.runCli(["show", "abcdef"]);
		assert.notEqual(ambiguous.status, 0);
		assert.match(ambiguous.stderr, /AMBIGUOUS_SESSION_ID/);
		assert.match(ambiguous.stderr, new RegExp(agPrefixCollisionA));
		assert.match(ambiguous.stderr, new RegExp(agPrefixCollisionB));
		assert.match(ambiguous.stderr, /Collision A task/);
		assert.match(ambiguous.stderr, /Collision B task/);
	} finally {
		fx.cleanup();
	}
});

test("show: strips nested/truncated wrappers, computes tool stats, and enforces 4 KB UTF-8 budget in text and JSON", () => {
	const fx = createSessionQueryFixture();
	try {
		const noisyCid = "22222222-bbbb-4222-8222-222222222222";
		const hugeCid = "33333333-cccc-4333-8333-333333333333";

		fx.addAntigravitySession({
			cid: noisyCid,
			mtime: new Date("2026-12-05T12:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:00:00.000Z",
					content: [
						"<ADDITIONAL_METADATA>client-meta-secret</ADDITIONAL_METADATA>",
						"<USER_SETTINGS_CHANGE>settings-noise</USER_SETTINGS_CHANGE>",
						"<observational-memory>om-block-noise</observational-memory>",
						"<main_session_context>btw-parent-noise</main_session_context>",
						"<USER_REQUEST>",
						"<chat-history-summary>outer-hist <chat-history-summary>inner-hist</chat-history-summary> tail-hist</chat-history-summary>",
						"<paseo-system kind=\"reminder\">inline-paseo-noise</paseo-system>",
						"Clean turn one request",
						"</USER_REQUEST>",
					].join("\n"),
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T12:01:00.000Z",
					content: "Investigated turn one.",
					tool_calls: [
						{ name: "read_file", arguments: JSON.stringify({ Path: "/code/a.ts" }) },
						{ name: "read_file", arguments: JSON.stringify({ Path: "/code/b.ts" }) },
						{ name: "run_command", arguments: JSON.stringify({ CommandLine: "npm test" }) },
					],
				},
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:02:00.000Z",
					content:
						"<chat-history-summary>outer <chat-history-summary>inner</chat-history-summary> cut off <truncated 512 bytes> Clean turn two after truncated nested history",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T12:03:00.000Z",
					content: "Finished turn two.",
					tool_calls: [{ name: "edit_file", arguments: JSON.stringify({ Path: "/code/a.ts" }) }],
				},
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:04:00.000Z",
					content: '<paseo-system kind="schedule">Nightly maintenance task</paseo-system>',
				},
			],
		});

		const textRes = fx.runCli(["show", noisyCid]);
		assert.equal(textRes.status, 0, textRes.stderr);
		assert.ok(Buffer.byteLength(textRes.stdout, "utf8") <= 4096);
		// Must show clean user turns & tool stats
		assert.match(textRes.stdout, /Clean turn one request/);
		assert.match(textRes.stdout, /Clean turn two after truncated nested history/);
		assert.match(textRes.stdout, /Nightly maintenance task/);
		assert.match(textRes.stdout, /read_file=2/);
		assert.match(textRes.stdout, /run_command=1/);
		assert.match(textRes.stdout, /edit_file=1/);
		// Must NOT leak any wrapper or stripped content
		assert.doesNotMatch(
			textRes.stdout,
			/client-meta-secret|settings-noise|om-block-noise|btw-parent-noise|outer-hist|inner-hist|inline-paseo-noise|cut off|<chat-history-summary|<paseo-system|<observational-memory|<main_session_context/,
		);

		const jsonRes = fx.runCli(["show", noisyCid, "--format", "json"]);
		assert.equal(jsonRes.status, 0, jsonRes.stderr);
		const jsonData = jsonRes.json as {
			tool_stats: Record<string, number>;
			total_tool_calls: number;
			total_turns: number;
			turns: Array<{ turn: number; user: string; agent: string; speaker: string }>;
		};
		assert.equal(jsonData.total_tool_calls, 4);
		assert.deepEqual(jsonData.tool_stats, { read_file: 2, edit_file: 1, run_command: 1 });
		assert.equal(jsonData.total_turns, 3);
		assert.equal(jsonData.turns[0].user, "Clean turn one request");
		assert.equal(jsonData.turns[0].agent, "Investigated turn one.");
		assert.equal(jsonData.turns[1].user, "Clean turn two after truncated nested history");
		assert.equal(jsonData.turns[2].speaker, "Paseo schedule");
		assert.equal(jsonData.turns[2].user, "Nightly maintenance task");

		// Large multi-byte UTF-8 session must respect 4 KB default and smaller --max-bytes
		const manyRecords: unknown[] = [];
		for (let i = 1; i <= 40; i += 1) {
			manyRecords.push({
				type: "USER_INPUT",
				created_at: new Date(Date.UTC(2026, 11, 5, 10, i, 0)).toISOString(),
				content: `第 ${i} 轮排障问题：排查分布式配置同步与缓存失效导致的延迟抖动问题（详情编号 #${i}）`,
			});
			manyRecords.push({
				type: "PLANNER_RESPONSE",
				created_at: new Date(Date.UTC(2026, 11, 5, 10, i, 30)).toISOString(),
				content: `第 ${i} 轮处理结论：已核对日志时间线并确认下游重试策略符合预期，继续检查下一批节点。`,
				tool_calls: [{ name: "run_command", arguments: JSON.stringify({ CommandLine: `echo step-${i}` }) }],
			});
		}
		fx.addAntigravitySession({
			cid: hugeCid,
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: manyRecords,
		});

		const hugeText = fx.runCli(["show", hugeCid]);
		assert.equal(hugeText.status, 0, hugeText.stderr);
		assert.ok(Buffer.byteLength(hugeText.stdout, "utf8") <= 4096);
		assert.match(hugeText.stdout, /more turns omitted/);
		assert.match(hugeText.stdout, /session-query turns/);

		const hugeJson = fx.runCli(["show", hugeCid, "--format", "json", "--max-bytes", "1200"]);
		assert.equal(hugeJson.status, 0, hugeJson.stderr);
		assert.ok(Buffer.byteLength(hugeJson.stdout, "utf8") <= 1200);
		const hugeData = hugeJson.json as { truncated: boolean; shown: number; total_turns: number };
		assert.equal(hugeData.truncated, true);
		assert.ok(hugeData.shown > 0 && hugeData.shown < hugeData.total_turns);

		// Cross-harness prefix disambiguation via --harness
		const sharedPrefix = "sharedpfx-";
		fx.addCodexSession({
			filename: "rollout-shared.jsonl",
			mtime: new Date("2026-12-05T13:00:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T13:00:00.000Z", type: "session_meta", payload: { id: `${sharedPrefix}codex` } },
			],
		});
		fx.addCursorSession({
			project: "proj-shared",
			id: `${sharedPrefix}cursor`,
			mtime: new Date("2026-12-05T13:01:00.000Z"),
			records: [{ role: "user", message: { content: [{ type: "text", text: "Shared cursor" }] } }],
		});

		const crossAmbig = fx.runCli(["show", sharedPrefix]);
		assert.notEqual(crossAmbig.status, 0);
		assert.match(crossAmbig.stderr, /AMBIGUOUS_SESSION_ID/);

		const disambig = fx.runCli(["show", sharedPrefix, "--harness", "codex", "--format", "json"]);
		assert.equal(disambig.status, 0, disambig.stderr);
		assert.equal((disambig.json as { session: { id: string } }).session.id, `${sharedPrefix}codex`);
	} finally {
		fx.cleanup();
	}
});

test("search: table-driven single-session, cross-harness window, literal vs --regex, --role filtering, and byte budget", () => {
	const fx = createSessionQueryFixture();
	try {
		const agCid = "44444444-dddd-4444-8444-444444444444";
		const codexId = "codex-search-001";
		const cursorId = "cursor-search-001";

		fx.addPaseoAgent({
			id: "paseo-search-ag",
			provider: "antigravity",
			cwd: "/code/billing",
			sessionId: agCid,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addAntigravitySession({
			cid: agCid,
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content: "<observational-memory>IGNORED_NEEDLE_IN_OM</observational-memory>\nCheck timeout in billing-worker",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:01:00.000Z",
					content: "Found connection reset on shard-07 during billing-worker retry.",
					tool_calls: [
						{
							name: "run_command",
							arguments: JSON.stringify({ CommandLine: "grep -n shard-07 /var/log/billing.log" }),
						},
					],
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:02:00.000Z",
					content: "Created At: 2026-12-05\nCompleted At: 2026-12-05\nCommand exited with code 1.\nERR_SHARD_07_TIMEOUT",
				},
			],
		});

		fx.addCodexSession({
			filename: "rollout-search-cx.jsonl",
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [
				{
					timestamp: "2026-12-05T11:00:00.000Z",
					type: "session_meta",
					payload: { id: codexId, cwd: "/code/gateway" },
				},
				{
					timestamp: "2026-12-05T11:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Debug shard-09 timeout" }] },
					},
				},
				{
					timestamp: "2026-12-05T11:02:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "CommandExecution",
							command: ["zsh", "-lc", "curl -s http://shard-09/health"],
							exit_code: 0,
							aggregated_output: "ok",
						},
					},
				},
			],
		});

		fx.addCursorSession({
			project: "Users-dev-code-dashboard",
			id: cursorId,
			mtime: new Date("2026-12-05T12:00:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 11:30 AM (UTC+0)</timestamp>\n<user_query>Render timeout banner</user_query>",
							},
						],
					},
				},
				{
					role: "assistant",
					message: {
						content: [
							{ type: "text", text: "Added timeout toast notification for shard-12." },
							{ type: "tool_use", name: "Edit", input: { path: "src/timeout-banner.tsx" } },
						],
					},
				},
			],
		});

		const cases = [
			{
				name: "cross-harness literal search finds Antigravity, Codex, and Cursor",
				args: ["search", "timeout", "--since", "2026-12-01", "--until", "2026-12-06", "--format", "json"],
				check(data: { matched: number; hits: Array<{ harness: string; role: string; turn: number; line: number }> }) {
					const harnesses = new Set(data.hits.map((h) => h.harness));
					assert.deepEqual([...harnesses].sort(), ["antigravity", "codex", "cursor"]);
					assert.ok(data.hits.every((h) => h.turn >= 1 && h.line >= 1));
				},
			},
			{
				name: "single-session search via Paseo agentId restricts hits to that session",
				args: ["search", "timeout", "--id", "paseo-search-ag", "--format", "json"],
				check(data: { matched: number; hits: Array<{ session_id: string; role: string }> }) {
					assert.equal(data.matched, 2); // user input + generic failure
					assert.ok(data.hits.every((h) => h.session_id === agCid));
				},
			},
			{
				name: "--role user only returns user hits",
				args: ["search", "timeout", "--since", "2026-12-01", "--until", "2026-12-06", "--role", "user", "--format", "json"],
				check(data: { hits: Array<{ role: string }> }) {
					assert.equal(data.hits.length, 3);
					assert.ok(data.hits.every((h) => h.role === "user"));
				},
			},
			{
				name: "--role agent only returns agent hits",
				args: ["search", "shard-", "--since", "2026-12-01", "--until", "2026-12-06", "--role", "agent", "--format", "json"],
				check(data: { hits: Array<{ role: string; harness: string }> }) {
					assert.equal(data.hits.length, 2);
					assert.ok(data.hits.every((h) => h.role === "agent"));
				},
			},
			{
				name: "--role tool only returns tool call/result/command hits",
				args: ["search", "shard-", "--since", "2026-12-01", "--until", "2026-12-06", "--role", "tool", "--format", "json"],
				check(data: { hits: Array<{ role: string }> }) {
					assert.equal(data.hits.length, 2); // AG run_command + Codex CommandExecution
					assert.ok(data.hits.every((h) => h.role === "tool"));
				},
			},
			{
				name: "--regex matches pattern across harnesses",
				args: ["search", "shard-0[79]", "--regex", "--since", "2026-12-01", "--until", "2026-12-06", "--format", "json"],
				check(data: { hits: Array<{ session_id: string }> }) {
					const ids = new Set(data.hits.map((h) => h.session_id));
					assert.deepEqual([...ids].sort(), [agCid, codexId].sort());
				},
			},
			{
				name: "stripped noise wrapper content does not produce false-positive hits",
				args: ["search", "IGNORED_NEEDLE_IN_OM", "--id", agCid, "--format", "json"],
				check(data: { matched: number; hits: unknown[] }) {
					assert.equal(data.matched, 0);
					assert.deepEqual(data.hits, []);
				},
			},
		];

		for (const tc of cases) {
			const res = fx.runCli(tc.args);
			assert.equal(res.status, 0, `${tc.name}: ${res.stderr}`);
			tc.check(res.json as never);
		}

		// Text output contains session id, line/turn, and stays within budget
		const textRes = fx.runCli([
			"search",
			"timeout",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--max-bytes",
			"600",
		]);
		assert.equal(textRes.status, 0, textRes.stderr);
		assert.ok(Buffer.byteLength(textRes.stdout, "utf8") <= 600);
		assert.match(textRes.stdout, /turn=\d+\s+line=\d+/);

		// Invalid regex exits non-zero
		const badRegex = fx.runCli(["search", "[unclosed", "--regex", "--id", agCid]);
		assert.notEqual(badRegex.status, 0);
		assert.match(badRegex.stderr, /INVALID_REGEX/);

		// Invalid role exits non-zero
		const badRole = fx.runCli(["search", "timeout", "--role", "bogus"]);
		assert.notEqual(badRole.status, 0);
		assert.match(badRole.stderr, /INVALID_ARGUMENT/);

		// Missing --id session returns SESSION_NOT_FOUND
		const badId = fx.runCli(["search", "timeout", "--id", "no-such-session"]);
		assert.notEqual(badId.status, 0);
		assert.match(badId.stderr, /SESSION_NOT_FOUND/);
	} finally {
		fx.cleanup();
	}
});

test("search: hydrates truncated Antigravity lines from transcript_full.jsonl and falls back with full_unavailable=true when missing or short", () => {
	const fx = createSessionQueryFixture();
	try {
		const hydratedCid = "55555555-eeee-4555-8555-555555555555";
		const missingFullCid = "66666666-ffff-4666-8666-666666666666";
		const shortFullCid = "77777777-aaaa-4777-8777-777777777777";
		const unrelatedCid = "88888888-bbbb-4888-8888-888888888888";

		// 1. Session with complete transcript_full.jsonl (truncated content + truncated tool_calls)
		fx.addAntigravitySession({
			cid: hydratedCid,
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content: "Inspect full output of deployment check",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:01:00.000Z",
					content: "Running deploy probe.",
					tool_calls: [
						{
							name: "run_command",
							arguments: '{"CommandLine":"deploy-probe <truncated 300 bytes>',
						},
					],
					truncated_fields: ["tool_calls"],
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:02:00.000Z",
					content: "DEPLOY_CHECK_HEADER\n<truncated 4096 bytes>\nDEPLOY_CHECK_FOOTER",
					truncated_fields: ["content"],
				},
			],
			fullRecords: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content: "Inspect full output of deployment check",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:01:00.000Z",
					content: "Running deploy probe.",
					tool_calls: [
						{
							name: "run_command",
							arguments: JSON.stringify({
								CommandLine: "deploy-probe --cluster=prod-ap-guangzhou --token-check=FULL_ARG_901",
							}),
						},
					],
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:02:00.000Z",
					content: "DEPLOY_CHECK_HEADER\nUNCLIPPED_MIDDLE_SECRET_888: replica lag=14ms\nDEPLOY_CHECK_FOOTER",
				},
			],
		});

		// 2. Unrelated session whose transcript_full.jsonl is MISSING (has truncated_fields, should NOT pollute unrelated searches)
		fx.addAntigravitySession({
			cid: unrelatedCid,
			mtime: new Date("2026-12-05T10:05:00.000Z"),
			records: [
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:05:00.000Z",
					content: "UNRELATED_LOG <truncated 1000 bytes>",
					truncated_fields: ["content"],
				},
			],
		});

		// 3. Session with truncated_fields and NO transcript_full.jsonl
		fx.addAntigravitySession({
			cid: missingFullCid,
			mtime: new Date("2026-12-05T10:10:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:10:00.000Z",
					content: "Check missing full fallback",
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:11:00.000Z",
					content: "MISSING_FULL_MARKER <truncated 2048 bytes> compact tail",
					truncated_fields: ["content"],
				},
			],
		});

		// 4. Session whose transcript_full.jsonl has FEWER lines than compact transcript.jsonl
		fx.addAntigravitySession({
			cid: shortFullCid,
			mtime: new Date("2026-12-05T10:20:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:20:00.000Z",
					content: "Check short full fallback",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:21:00.000Z",
					content: "Step two.",
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:22:00.000Z",
					content: "SHORT_FULL_MARKER <truncated 1024 bytes> compact line 3",
					truncated_fields: ["content"],
				},
			],
			fullRecords: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:20:00.000Z",
					content: "Check short full fallback",
				},
			],
		});

		// Cross-session hit on truncated content line hydrates full content and does NOT get tainted by unrelatedCid
		const crossContent = fx.runCli([
			"search",
			"DEPLOY_CHECK_HEADER",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--format",
			"json",
		]);
		assert.equal(crossContent.status, 0, crossContent.stderr);
		const ccData = crossContent.json as {
			full_unavailable: boolean;
			hits: Array<{ line: number; snippet: string; hydrated: boolean; full_unavailable: boolean }>;
		};
		assert.equal(ccData.full_unavailable, false);
		assert.equal(ccData.hits.length, 1);
		assert.equal(ccData.hits[0].line, 3);
		assert.equal(ccData.hits[0].hydrated, true);
		assert.equal(ccData.hits[0].full_unavailable, false);
		assert.match(ccData.hits[0].snippet, /UNCLIPPED_MIDDLE_SECRET_888/);

		// Cross-session hit on truncated tool_calls hydrates full arguments
		const crossTool = fx.runCli([
			"search",
			"deploy-probe",
			"--role",
			"tool",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--format",
			"json",
		]);
		assert.equal(crossTool.status, 0, crossTool.stderr);
		const ctData = crossTool.json as {
			hits: Array<{ line: number; snippet: string; hydrated: boolean }>;
		};
		assert.equal(ctData.hits.length, 1);
		assert.equal(ctData.hits[0].line, 2);
		assert.equal(ctData.hits[0].hydrated, true);
		assert.match(ctData.hits[0].snippet, /FULL_ARG_901/);

		// Single-session search finds needle present ONLY in the truncated middle of transcript_full.jsonl
		const middleOnly = fx.runCli([
			"search",
			"UNCLIPPED_MIDDLE_SECRET_888",
			"--id",
			hydratedCid,
			"--format",
			"json",
		]);
		assert.equal(middleOnly.status, 0, middleOnly.stderr);
		const moData = middleOnly.json as {
			full_unavailable: boolean;
			hits: Array<{ line: number; hydrated: boolean; snippet: string }>;
		};
		assert.equal(moData.full_unavailable, false);
		assert.equal(moData.hits.length, 1);
		assert.equal(moData.hits[0].line, 3);
		assert.equal(moData.hits[0].hydrated, true);
		assert.match(moData.hits[0].snippet, /replica lag=14ms/);

		// Missing transcript_full.jsonl -> graceful fallback to compact + full_unavailable: true
		const missingRes = fx.runCli([
			"search",
			"MISSING_FULL_MARKER",
			"--id",
			missingFullCid,
			"--format",
			"json",
		]);
		assert.equal(missingRes.status, 0, missingRes.stderr);
		const missData = missingRes.json as {
			full_unavailable: boolean;
			hits: Array<{ snippet: string; hydrated: boolean; full_unavailable: boolean }>;
		};
		assert.equal(missData.full_unavailable, true);
		assert.equal(missData.hits.length, 1);
		assert.equal(missData.hits[0].hydrated, false);
		assert.equal(missData.hits[0].full_unavailable, true);
		assert.match(missData.hits[0].snippet, /compact tail/);

		// Text output also surfaces full_unavailable: true
		const missingText = fx.runCli(["search", "MISSING_FULL_MARKER", "--id", missingFullCid]);
		assert.equal(missingText.status, 0, missingText.stderr);
		assert.match(missingText.stdout, /full_unavailable:\s*true/);

		// Short transcript_full.jsonl (fewer lines than line 3) -> graceful fallback + full_unavailable: true
		const shortRes = fx.runCli([
			"search",
			"SHORT_FULL_MARKER",
			"--id",
			shortFullCid,
			"--format",
			"json",
		]);
		assert.equal(shortRes.status, 0, shortRes.stderr);
		const shortData = shortRes.json as {
			full_unavailable: boolean;
			hits: Array<{ line: number; snippet: string; hydrated: boolean; full_unavailable: boolean }>;
		};
		assert.equal(shortData.full_unavailable, true);
		assert.equal(shortData.hits.length, 1);
		assert.equal(shortData.hits[0].line, 3);
		assert.equal(shortData.hits[0].hydrated, false);
		assert.equal(shortData.hits[0].full_unavailable, true);
		assert.match(shortData.hits[0].snippet, /compact line 3/);
	} finally {
		fx.cleanup();
	}
});

test("turns: paginates --range and --lines with continuation cursors, hydrates transcript_full.jsonl, handles fallbacks and oversized turns", () => {
	const fx = createSessionQueryFixture();
	try {
		const multiCid = "99999999-aaaa-4999-8999-111111111111";
		const missingCid = "99999999-bbbb-4999-8999-222222222222";
		const shortCid = "99999999-cccc-4999-8999-333333333333";
		const bigSingleCid = "99999999-dddd-4999-8999-444444444444";
		const codexId = "codex-turns-001";

		// 1. Multi-turn Antigravity session with Paseo link + truncated line 3 hydrated from full
		fx.addPaseoAgent({
			id: "paseo-turns-ag",
			provider: "antigravity",
			cwd: "/code/core",
			sessionId: multiCid,
			sessionIdStyle: "pluginMetadata",
		});

		const compactRecs: unknown[] = [
			{
				type: "USER_INPUT",
				created_at: "2026-12-05T10:00:00.000Z",
				content: "<observational-memory>skip-me</observational-memory>\nTurn 1: check config migration",
			},
			{
				type: "PLANNER_RESPONSE",
				created_at: "2026-12-05T10:00:10.000Z",
				content: "Reading migration script and running dry-run.",
				tool_calls: [
					{
						name: "run_command",
						arguments: JSON.stringify({
							CommandLine: "node scripts/migrate.mjs --dry-run --target=prod-cluster-2",
							WaitMsBeforeAsync: 5000,
						}),
					},
				],
			},
			{
				type: "GENERIC",
				created_at: "2026-12-05T10:00:20.000Z",
				content: "MIGRATION_OUT_HEAD <truncated 3000 bytes> MIGRATION_OUT_TAIL",
				truncated_fields: ["content"],
			},
		];
		const fullRecs: unknown[] = [
			compactRecs[0],
			compactRecs[1],
			{
				type: "GENERIC",
				created_at: "2026-12-05T10:00:20.000Z",
				content: "MIGRATION_OUT_HEAD FULL_HYDRATED_BODY_4242: 18 tables verified MIGRATION_OUT_TAIL",
			},
		];

		for (let t = 2; t <= 6; t += 1) {
			const uRec = {
				type: "USER_INPUT",
				created_at: new Date(Date.UTC(2026, 11, 5, 10, t, 0)).toISOString(),
				content: `第 ${t} 轮请求：验证回滚脚本并打印详细审计信息（批次 BATCH-${t}，附带长上下文以触发分页游标检查 ${"甲乙丙丁".repeat(20)}）`,
			};
			const aRec = {
				type: "PLANNER_RESPONSE",
				created_at: new Date(Date.UTC(2026, 11, 5, 10, t, 30)).toISOString(),
				content: `第 ${t} 轮结论：批次 BATCH-${t} 已完成校验，状态正常。`,
			};
			compactRecs.push(uRec, aRec);
			fullRecs.push(uRec, aRec);
		}

		fx.addAntigravitySession({
			cid: multiCid,
			mtime: new Date("2026-12-05T10:10:00.000Z"),
			records: compactRecs,
			fullRecords: fullRecs,
		});

		// Turn 1 via Paseo ID: hydrates truncated line 3 and shows full tool arguments
		const turn1Res = fx.runCli(["turns", "paseo-turns-ag", "--range", "1:1", "--format", "json"]);
		assert.equal(turn1Res.status, 0, turn1Res.stderr);
		const turn1Data = turn1Res.json as {
			mode: string;
			total_turns: number;
			shown: number;
			truncated: boolean;
			full_unavailable: boolean;
			next_turn: number | null;
			next_cursor: string | null;
			turns: Array<{
				turn: number;
				events: Array<{
					type: string;
					line: number;
					text?: string;
					args?: Record<string, unknown>;
					hydrated?: boolean;
				}>;
			}>;
		};
		assert.equal(turn1Data.mode, "turns");
		assert.equal(turn1Data.total_turns, 6);
		assert.equal(turn1Data.shown, 1);
		assert.equal(turn1Data.truncated, false);
		assert.equal(turn1Data.full_unavailable, false);
		assert.equal(turn1Data.next_turn, 2);
		assert.equal(turn1Data.next_cursor, "--range 2:6");
		const line3Ev = turn1Data.turns[0].events.find((e) => e.line === 3);
		assert.ok(line3Ev);
		assert.equal(line3Ev.hydrated, true);
		assert.match(line3Ev.text ?? "", /FULL_HYDRATED_BODY_4242/);
		const toolEv = turn1Data.turns[0].events.find((e) => e.type === "tool_call");
		assert.ok(toolEv);
		assert.equal(toolEv.args?.CommandLine, "node scripts/migrate.mjs --dry-run --target=prod-cluster-2");

		// Paginate through all 6 turns under tight 1400B budget using returned next_turn cursor
		const collectedTurns: number[] = [];
		let nextRange = "1:6";
		let pages = 0;
		while (pages < 10) {
			pages += 1;
			const pageRes = fx.runCli([
				"turns",
				multiCid,
				"--range",
				nextRange,
				"--format",
				"json",
				"--max-bytes",
				"1400",
			]);
			assert.equal(pageRes.status, 0, pageRes.stderr);
			assert.ok(Buffer.byteLength(pageRes.stdout, "utf8") <= 1400);
			const pageData = pageRes.json as {
				truncated: boolean;
				next_turn: number | null;
				next_cursor: string | null;
				turns: Array<{ turn: number }>;
			};
			assert.ok(pageData.turns.length > 0, `page ${pages} returned zero turns`);
			for (const t of pageData.turns) {
				collectedTurns.push(t.turn);
			}
			if (pageData.next_turn === null) {
				break;
			}
			assert.equal(pageData.next_cursor, `--range ${pageData.next_turn}:6`);
			nextRange = `${pageData.next_turn}:6`;
		}
		assert.deepEqual(collectedTurns, [1, 2, 3, 4, 5, 6]);
		assert.ok(pages >= 2, "expected multiple pages under 1400B budget");

		// Text pagination footer includes continuation command with --range
		const textPaged = fx.runCli(["turns", multiCid, "--range", "1:6", "--max-bytes", "1400"]);
		assert.equal(textPaged.status, 0, textPaged.stderr);
		assert.ok(Buffer.byteLength(textPaged.stdout, "utf8") <= 1400);
		assert.match(textPaged.stdout, /--range \d+:6/);
		assert.match(textPaged.stdout, /FULL_HYDRATED_BODY_4242/);

		// --lines pagination mode: exact line range + hydration + continuation cursor
		const linesRes = fx.runCli(["turns", multiCid, "--lines", "2:3", "--format", "json"]);
		assert.equal(linesRes.status, 0, linesRes.stderr);
		const linesData = linesRes.json as {
			mode: string;
			shown: number;
			full_unavailable: boolean;
			next_line: number | null;
			next_cursor: string | null;
			lines: Array<{ line: number; hydrated: boolean; events: Array<{ text?: string }> }>;
		};
		assert.equal(linesData.mode, "lines");
		assert.equal(linesData.full_unavailable, false);
		assert.deepEqual(
			linesData.lines.map((l) => l.line),
			[2, 3],
		);
		assert.equal(linesData.lines[1].hydrated, true);
		assert.match(linesData.lines[1].events[0].text ?? "", /FULL_HYDRATED_BODY_4242/);
		assert.equal(linesData.next_line, 4);
		assert.match(linesData.next_cursor ?? "", /^--lines 4:\d+$/);

		// 2. Missing transcript_full.jsonl -> graceful compact fallback + full_unavailable: true
		fx.addAntigravitySession({
			cid: missingCid,
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T11:00:00.000Z",
					content: "Inspect missing full file in turns",
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T11:01:00.000Z",
					content: "COMPACT_ONLY_LINE_2 <truncated 4000 bytes>",
					truncated_fields: ["content"],
				},
			],
		});

		const missTurnsJson = fx.runCli(["turns", missingCid, "--range", "1:1", "--format", "json"]);
		assert.equal(missTurnsJson.status, 0, missTurnsJson.stderr);
		const missTurnsData = missTurnsJson.json as {
			full_unavailable: boolean;
			turns: Array<{ events: Array<{ line: number; text?: string; full_unavailable?: boolean }> }>;
		};
		assert.equal(missTurnsData.full_unavailable, true);
		const missEv = missTurnsData.turns[0].events.find((e) => e.line === 2);
		assert.ok(missEv);
		assert.equal(missEv.full_unavailable, true);
		assert.match(missEv.text ?? "", /COMPACT_ONLY_LINE_2/);

		const missTurnsText = fx.runCli(["turns", missingCid, "--lines", "1:2"]);
		assert.equal(missTurnsText.status, 0, missTurnsText.stderr);
		assert.match(missTurnsText.stdout, /full_unavailable:\s*true/);
		assert.match(missTurnsText.stdout, /COMPACT_ONLY_LINE_2/);

		// 3. Short transcript_full.jsonl -> graceful fallback + full_unavailable: true
		fx.addAntigravitySession({
			cid: shortCid,
			mtime: new Date("2026-12-05T11:05:00.000Z"),
			records: [
				{ type: "USER_INPUT", created_at: "2026-12-05T11:05:00.000Z", content: "Line 1" },
				{ type: "PLANNER_RESPONSE", created_at: "2026-12-05T11:05:10.000Z", content: "Line 2" },
				{
					type: "GENERIC",
					created_at: "2026-12-05T11:05:20.000Z",
					content: "SHORT_COMPACT_LINE_3 <truncated 900 bytes>",
					truncated_fields: ["content"],
				},
			],
			fullRecords: [{ type: "USER_INPUT", created_at: "2026-12-05T11:05:00.000Z", content: "Line 1" }],
		});

		const shortLinesRes = fx.runCli(["turns", shortCid, "--lines", "3:3", "--format", "json"]);
		assert.equal(shortLinesRes.status, 0, shortLinesRes.stderr);
		const shortLinesData = shortLinesRes.json as {
			full_unavailable: boolean;
			lines: Array<{ full_unavailable: boolean; events: Array<{ text?: string }> }>;
		};
		assert.equal(shortLinesData.full_unavailable, true);
		assert.equal(shortLinesData.lines[0].full_unavailable, true);
		assert.match(shortLinesData.lines[0].events[0].text ?? "", /SHORT_COMPACT_LINE_3/);

		// 4. Oversized single hydrated turn (> 4 KB) still returns bounded partial output + valid JSON
		fx.addAntigravitySession({
			cid: bigSingleCid,
			mtime: new Date("2026-12-05T11:10:00.000Z"),
			records: [
				{ type: "USER_INPUT", created_at: "2026-12-05T11:10:00.000Z", content: "Dump big log" },
				{
					type: "GENERIC",
					created_at: "2026-12-05T11:10:05.000Z",
					content: "BIG_START <truncated 9000 bytes>",
					truncated_fields: ["content"],
				},
			],
			fullRecords: [
				{ type: "USER_INPUT", created_at: "2026-12-05T11:10:00.000Z", content: "Dump big log" },
				{
					type: "GENERIC",
					created_at: "2026-12-05T11:10:05.000Z",
					content: `BIG_START HYDRATED_BIG_PAYLOAD_${"X".repeat(8000)}_BIG_END`,
				},
			],
		});

		const bigText = fx.runCli(["turns", bigSingleCid, "--range", "1:1"]);
		assert.equal(bigText.status, 0, bigText.stderr);
		assert.ok(Buffer.byteLength(bigText.stdout, "utf8") <= 4096);
		assert.match(bigText.stdout, /HYDRATED_BIG_PAYLOAD_/);

		const bigJson = fx.runCli(["turns", bigSingleCid, "--range", "1:1", "--format", "json"]);
		assert.equal(bigJson.status, 0, bigJson.stderr);
		assert.ok(Buffer.byteLength(bigJson.stdout, "utf8") <= 4096);
		const bigData = bigJson.json as {
			shown: number;
			truncated: boolean;
			turns: Array<{ events: Array<{ text?: string }> }>;
		};
		assert.equal(bigData.shown, 1);
		assert.equal(bigData.truncated, true);
		assert.match(bigData.turns[0].events[1].text ?? "", /HYDRATED_BIG_PAYLOAD_/);

		// 5. Codex session turns expose full command + output + file changes
		fx.addCodexSession({
			filename: "rollout-turns-cx.jsonl",
			mtime: new Date("2026-12-05T12:00:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T12:00:00.000Z", type: "session_meta", payload: { id: codexId, cwd: "/code/api" } },
				{
					timestamp: "2026-12-05T12:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Run unit tests" }] },
					},
				},
				{
					timestamp: "2026-12-05T12:01:10.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "CommandExecution",
							command: ["zsh", "-lc", "go test ./pkg/auth"],
							exit_code: 0,
							aggregated_output: "ok  example.com/pkg/auth  0.42s",
						},
					},
				},
			],
		});

		const cxTurns = fx.runCli(["turns", codexId, "--range", "1:1"]);
		assert.equal(cxTurns.status, 0, cxTurns.stderr);
		assert.match(cxTurns.stdout, /go test \.\/pkg\/auth/);
		assert.match(cxTurns.stdout, /ok\s+example\.com\/pkg\/auth/);

		// --raw preserves user wrapper tags; default strips them
		const rawTurns = fx.runCli(["turns", multiCid, "--range", "1:1", "--raw"]);
		assert.equal(rawTurns.status, 0, rawTurns.stderr);
		assert.match(rawTurns.stdout, /<observational-memory>skip-me<\/observational-memory>/);

		const cleanTurns = fx.runCli(["turns", multiCid, "--range", "1:1"]);
		assert.equal(cleanTurns.status, 0, cleanTurns.stderr);
		assert.doesNotMatch(cleanTurns.stdout, /skip-me/);

		// --help exits 0 for show, search, and turns
		for (const cmd of ["show", "search", "turns"]) {
			const h = fx.runCli([cmd, "--help"]);
			assert.equal(h.status, 0, `${cmd} --help`);
			assert.match(h.stdout, new RegExp(`session-query ${cmd}`));
		}

		// 6. Validation errors
		const bothFlags = fx.runCli(["turns", multiCid, "--range", "1:2", "--lines", "1:3"]);
		assert.notEqual(bothFlags.status, 0);
		assert.match(bothFlags.stderr, /INVALID_ARGUMENT/);

		const badRange = fx.runCli(["turns", multiCid, "--range", "5:2"]);
		assert.notEqual(badRange.status, 0);
		assert.match(badRange.stderr, /INVALID_ARGUMENT/);

		const missingSession = fx.runCli(["turns", "unknown-id-xyz"]);
		assert.notEqual(missingSession.status, 0);
		assert.match(missingSession.stderr, /SESSION_NOT_FOUND/);
	} finally {
		fx.cleanup();
	}
});

test("inspect regressions: multi-Paseo IDs, show JSON metadata fallback, search --id full_unavailable accuracy, multi-segment Codex --lines, out-of-bounds range, and many-event turn JSON pagination", () => {
	const fx = createSessionQueryFixture();
	try {
		const multiPaseoCid = "cccc1111-1111-4111-8111-111111111111";
		const manyToolsCid = "cccc2222-2222-4222-8222-222222222222";
		const searchFullCid = "cccc3333-3333-4333-8333-333333333333";
		const codexMultiId = "codex-multiseg-lines-001";

		// 1. Multiple Paseo agents wrapping one Antigravity session -> BOTH IDs resolve cleanly
		fx.addPaseoAgent({
			id: "paseo-wrap-archived",
			provider: "antigravity",
			cwd: "/code/old",
			archivedAt: "2026-12-04T00:00:00.000Z",
			sessionId: multiPaseoCid,
		});
		fx.addPaseoAgent({
			id: "paseo-wrap-active",
			provider: "antigravity",
			cwd: "/code/active",
			sessionId: multiPaseoCid,
		});
		fx.addAntigravitySession({
			cid: multiPaseoCid,
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{ type: "USER_INPUT", created_at: "2026-12-05T10:00:00.000Z", content: "Turn 1" },
				{ type: "PLANNER_RESPONSE", created_at: "2026-12-05T10:00:10.000Z", content: "Reply 1" },
				{ type: "USER_INPUT", created_at: "2026-12-05T10:01:00.000Z", content: "Turn 2" },
				{ type: "PLANNER_RESPONSE", created_at: "2026-12-05T10:01:10.000Z", content: "Reply 2" },
			],
		});

		for (const q of ["paseo-wrap-active", "paseo-wrap-archived", "paseo-wrap-"]) {
			const res = fx.runCli(["show", q, "--format", "json"]);
			assert.equal(res.status, 0, `${q}: ${res.stderr}`);
			const data = res.json as { session: { id: string; paseo_id: string } };
			assert.equal(data.session.id, multiPaseoCid, q);
			assert.equal(data.session.paseo_id, "paseo-wrap-active", q);
		}

		// 2. show --format json preserves essential session identity when session + tool_stats exceed maxBytes
		//    AND turns --format json drops trailing events in a 40-event turn instead of returning shown: 0
		const manyCalls = [];
		for (let i = 0; i < 40; i += 1) {
			manyCalls.push({
				name: `mcp_custom_server_long_tool_name_${String(i).padStart(2, "0")}`,
				arguments: JSON.stringify({ Path: `/very/long/workspace/path/file_${i}.ts` }),
			});
		}
		fx.addPaseoAgent({
			id: "paseo-many-tools",
			provider: "antigravity",
			cwd: "/code/many-tools",
			sessionId: manyToolsCid,
		});
		fx.addAntigravitySession({
			cid: manyToolsCid,
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [
				{ type: "USER_INPUT", created_at: "2026-12-05T11:00:00.000Z", content: "Run 40 tools" },
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T11:00:10.000Z",
					content: "All 40 tools dispatched.",
					tool_calls: manyCalls,
				},
				{ type: "USER_INPUT", created_at: "2026-12-05T11:01:00.000Z", content: "Follow-up turn 2" },
				{ type: "PLANNER_RESPONSE", created_at: "2026-12-05T11:01:10.000Z", content: "Done turn 2." },
			],
		});

		const tightShow = fx.runCli(["show", manyToolsCid, "--format", "json", "--max-bytes", "650"]);
		assert.equal(tightShow.status, 0, tightShow.stderr);
		assert.ok(Buffer.byteLength(tightShow.stdout, "utf8") <= 650);
		const tightShowData = tightShow.json as {
			session?: { id: string; harness: string; paseo_id: string; kind: string };
			truncated: boolean;
			total_turns: number;
		};
		assert.ok(tightShowData.session, "show JSON must preserve session identity metadata");
		assert.equal(tightShowData.session.id, manyToolsCid);
		assert.equal(tightShowData.session.harness, "antigravity");
		assert.equal(tightShowData.session.paseo_id, "paseo-many-tools");
		assert.equal(tightShowData.truncated, true);

		const manyEvTurns = fx.runCli([
			"turns",
			manyToolsCid,
			"--range",
			"1:2",
			"--format",
			"json",
			"--max-bytes",
			"1400",
		]);
		assert.equal(manyEvTurns.status, 0, manyEvTurns.stderr);
		assert.ok(Buffer.byteLength(manyEvTurns.stdout, "utf8") <= 1400);
		const manyEvData = manyEvTurns.json as {
			shown: number;
			truncated: boolean;
			next_turn: number | null;
			next_cursor: string | null;
			turns: Array<{ turn: number; events: unknown[]; events_omitted?: number }>;
		};
		assert.equal(manyEvData.shown, 1, "must return partial turn 1 instead of shown: 0");
		assert.equal(manyEvData.truncated, true);
		assert.equal(manyEvData.turns[0].turn, 1);
		assert.ok((manyEvData.turns[0].events_omitted ?? 0) > 0, "must record events_omitted");
		assert.equal(manyEvData.next_turn, 2, "cursor must advance to turn 2, never self-loop on turn 1");
		assert.equal(manyEvData.next_cursor, "--range 2:2");

		// 3. search --id full_unavailable accuracy
		fx.addAntigravitySession({
			cid: searchFullCid,
			mtime: new Date("2026-12-05T12:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:00:00.000Z",
					content: "NON_TRUNCATED_NEEDLE_ALPHA",
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T12:00:10.000Z",
					content: "TRUNCATED_TOOL_LINE_BETA <truncated 2048 bytes>",
					truncated_fields: ["content"],
				},
			],
		});

		// Match on non-truncated line -> full_unavailable MUST be false
		const cleanHit = fx.runCli([
			"search",
			"NON_TRUNCATED_NEEDLE_ALPHA",
			"--id",
			searchFullCid,
			"--format",
			"json",
		]);
		assert.equal(cleanHit.status, 0, cleanHit.stderr);
		const cleanHitData = cleanHit.json as { matched: number; full_unavailable: boolean };
		assert.equal(cleanHitData.matched, 1);
		assert.equal(cleanHitData.full_unavailable, false);

		// Match on truncated line without transcript_full.jsonl -> full_unavailable MUST be true
		const truncHit = fx.runCli([
			"search",
			"TRUNCATED_TOOL_LINE_BETA",
			"--id",
			searchFullCid,
			"--format",
			"json",
		]);
		assert.equal(truncHit.status, 0, truncHit.stderr);
		const truncHitData = truncHit.json as { matched: number; full_unavailable: boolean };
		assert.equal(truncHitData.matched, 1);
		assert.equal(truncHitData.full_unavailable, true);

		// Zero hits when truncated candidates lacked transcript_full.jsonl -> full_unavailable MUST be true
		const zeroHit = fx.runCli([
			"search",
			"ABSENT_NEEDLE_GAMMA",
			"--id",
			searchFullCid,
			"--format",
			"json",
		]);
		assert.equal(zeroHit.status, 0, zeroHit.stderr);
		const zeroHitData = zeroHit.json as { matched: number; full_unavailable: boolean };
		assert.equal(zeroHitData.matched, 0);
		assert.equal(zeroHitData.full_unavailable, true);

		// 4. Multi-segment Codex --lines pagination uses monotonic virtual lines and never loops
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-00-00-seg1.jsonl",
			mtime: new Date("2026-12-05T10:05:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T10:00:00.000Z", type: "session_meta", payload: { id: codexMultiId, cwd: "/code/cx" } },
				{
					timestamp: "2026-12-05T10:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Segment one prompt " + "A".repeat(120) }] },
					},
				},
				{
					timestamp: "2026-12-05T10:02:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "AgentMessage", content: [{ type: "text", text: "Segment one reply " + "B".repeat(120) }] },
					},
				},
			],
		});
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-30-00-seg2.jsonl.zst",
			archived: true,
			compressZstd: true,
			mtime: new Date("2026-12-05T10:35:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T10:30:00.000Z", type: "session_meta", payload: { id: codexMultiId, cwd: "/code/cx" } },
				{
					timestamp: "2026-12-05T10:31:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Segment two prompt " + "C".repeat(120) }] },
					},
				},
				{
					timestamp: "2026-12-05T10:32:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "AgentMessage", content: [{ type: "text", text: "Segment two reply " + "D".repeat(120) }] },
					},
				},
			],
		});

		const seenLines: number[] = [];
		const seenSourceLines: Array<number | undefined> = [];
		let lineSpec = "1:6";
		let pages = 0;
		while (pages < 10) {
			pages += 1;
			const pageRes = fx.runCli([
				"turns",
				codexMultiId,
				"--lines",
				lineSpec,
				"--format",
				"json",
				"--max-bytes",
				"750",
			]);
			assert.equal(pageRes.status, 0, pageRes.stderr);
			assert.ok(Buffer.byteLength(pageRes.stdout, "utf8") <= 750);
			const pageData = pageRes.json as {
				total_lines: number;
				next_line: number | null;
				next_cursor: string | null;
				lines: Array<{ line: number; events: Array<{ source_line?: number }> }>;
			};
			assert.equal(pageData.total_lines, 6);
			assert.ok(pageData.lines.length > 0, `page ${pages} returned zero lines`);
			for (const entry of pageData.lines) {
				seenLines.push(entry.line);
				seenSourceLines.push(entry.events[0]?.source_line);
			}
			if (pageData.next_line === null) {
				break;
			}
			assert.ok(pageData.next_line > seenLines[seenLines.length - 1], "next_line must strictly advance");
			lineSpec = `${pageData.next_line}:6`;
		}
		assert.deepEqual(seenLines, [2, 3, 5, 6]);
		assert.deepEqual(seenSourceLines, [undefined, undefined, 2, 3]);
		assert.ok(pages >= 2 && pages < 10, "expected finite multi-page traversal");

		// 5. start > total in --range and --lines returns empty slice without bogus range or cursor
		for (const tc of [
			{ args: ["turns", multiPaseoCid, "--range", "99:120", "--format", "json"], key: "turns", req: "99:120", totalKey: "total_turns", total: 2, nextKey: "next_turn" },
			{ args: ["turns", multiPaseoCid, "--range", "99:", "--format", "json"], key: "turns", req: "99:", totalKey: "total_turns", total: 2, nextKey: "next_turn" },
			{ args: ["turns", multiPaseoCid, "--lines", "99:120", "--format", "json"], key: "lines", req: "99:120", totalKey: "total_lines", total: 4, nextKey: "next_line" },
			{ args: ["turns", multiPaseoCid, "--lines", "99:", "--format", "json"], key: "lines", req: "99:", totalKey: "total_lines", total: 4, nextKey: "next_line" },
		]) {
			const res = fx.runCli(tc.args);
			assert.equal(res.status, 0, res.stderr);
			const data = res.json as Record<string, unknown>;
			assert.equal(data.requested, tc.req);
			assert.equal(data[tc.totalKey], tc.total);
			assert.equal(data.shown, 0);
			assert.equal(data.truncated, false);
			assert.equal(data[tc.nextKey], null);
			assert.equal(data.next_cursor, null);
			assert.deepEqual(data[tc.key], []);
		}
		const oobText = fx.runCli(["turns", multiPaseoCid, "--range", "99:120"]);
		assert.equal(oobText.status, 0, oobText.stderr);
		assert.match(oobText.stdout, /turns 99:120 of 2/);
		assert.doesNotMatch(oobText.stdout, /99:2/);
	} finally {
		fx.cleanup();
	}
});
