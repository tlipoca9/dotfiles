import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import test from "node:test";

import { createSessionQueryFixture } from "./helpers/session-query-fixtures.ts";

test("db CLI validation & read-only open: --help, bad args, DB_NOT_FOUND without creating file, and corrupt DB", () => {
	const fx = createSessionQueryFixture();
	try {
		// --help succeeds
		const help = fx.runCli(["db", "--help"]);
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /session-query db/i);
		assert.match(help.stdout, /--scope/);
		assert.match(help.stdout, /--include-retired/);
		assert.match(help.stdout, /--limit/);

		// Argument validation errors
		const badArgCases = [
			{ name: "missing agent-id", args: ["db"], expectedCode: /INVALID_ARGUMENT/ },
			{ name: "extra positional", args: ["db", "agent-1", "extra"], expectedCode: /INVALID_ARGUMENT/ },
			{ name: "unknown flag", args: ["db", "agent-1", "--bogus"], expectedCode: /UNKNOWN_FLAG/ },
			{ name: "non-numeric --limit", args: ["db", "agent-1", "--limit", "abc"], expectedCode: /INVALID_ARGUMENT/ },
			{ name: "zero --limit", args: ["db", "agent-1", "--limit", "0"], expectedCode: /INVALID_ARGUMENT/ },
			{ name: "non-numeric --scope", args: ["db", "agent-1", "--scope", "abc"], expectedCode: /INVALID_ARGUMENT/ },
			{ name: "invalid --format", args: ["db", "agent-1", "--format", "yaml"], expectedCode: /INVALID_ARGUMENT/ },
		];
		for (const tc of badArgCases) {
			const res = fx.runCli(tc.args);
			assert.equal(res.status, 2, `${tc.name}: expected exit 2, got ${res.status} (${res.stderr})`);
			assert.match(res.stderr, tc.expectedCode, tc.name);
		}

		// Missing database returns DB_NOT_FOUND and NEVER creates paseo.db
		assert.equal(existsSync(fx.paseoDbPath), false);
		const missing = fx.runCli(["db", "agent-missing"]);
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /DB_NOT_FOUND/);
		assert.equal(existsSync(fx.paseoDbPath), false, "db command must never create paseo.db when missing");

		// Corrupt database returns DB_ERROR
		mkdirSync(fx.paseoDir, { recursive: true });
		writeFileSync(fx.paseoDbPath, "not-a-valid-sqlite-database", "utf8");
		const corrupt = fx.runCli(["db", "agent-corrupt"]);
		assert.notEqual(corrupt.status, 0);
		assert.match(corrupt.stderr, /DB_ERROR/);
	} finally {
		fx.cleanup();
	}
});

test("db ID resolution & strict read-only permissions: exact agentId, unique prefix, sessionId lookup, ambiguous & not-found", () => {
	const fx = createSessionQueryFixture();
	try {
		const agCidAlpha = "11111111-aaaa-bbbb-cccc-111111111111";
		const agCidBeta = "22222222-aaaa-bbbb-cccc-222222222222";

		fx.addPaseoAgent({
			id: "agent-alpha-001",
			provider: "antigravity",
			cwd: "/code/alpha",
			title: "Alpha service fix",
			sessionId: agCidAlpha,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addPaseoAgent({
			id: "agent-alpha-002",
			provider: "antigravity",
			cwd: "/code/beta",
			title: "Beta service fix",
			sessionId: agCidBeta,
			sessionIdStyle: "pluginPrefix",
		});

		fx.createPaseoDb({
			scopes: [
				{ id: 1, agent_id: "agent-alpha-001", epoch: "ep-a", active_count: 1, active_max_seq_end: 1 },
				{ id: 2, agent_id: "agent-alpha-002", epoch: "ep-b", active_count: 1, active_max_seq_end: 1 },
				{ id: 3, agent_id: "agent-gamma-999", epoch: "ep-g", active_count: 1, active_max_seq_end: 1 },
			],
			rows: [
				{
					scope_id: 1,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T10:00:00.000Z",
					summary: "Hello alpha",
				},
				{
					scope_id: 2,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T10:05:00.000Z",
					summary: "Hello beta",
				},
				{
					scope_id: 3,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T10:10:00.000Z",
					summary: "Hello gamma",
				},
			],
		});

		// Make paseo.db and paseoDir read-only to prove DatabaseSync opens strictly read-only
		chmodSync(fx.paseoDbPath, 0o444);
		chmodSync(fx.paseoDir, 0o555);

		const matchCases = [
			{
				name: "exact agentId",
				query: "agent-alpha-001",
				expectedAgentId: "agent-alpha-001",
				expectedSessionId: agCidAlpha,
				expectedCwd: "/code/alpha",
			},
			{
				name: "unique agentId prefix",
				query: "agent-gamma",
				expectedAgentId: "agent-gamma-999",
				expectedSessionId: null,
				expectedCwd: null,
			},
			{
				name: "exact Antigravity sessionId resolved via Paseo metadata",
				query: agCidBeta,
				expectedAgentId: "agent-alpha-002",
				expectedSessionId: agCidBeta,
				expectedCwd: "/code/beta",
			},
			{
				name: "unique Antigravity sessionId prefix resolved via Paseo metadata",
				query: "11111111-aaaa",
				expectedAgentId: "agent-alpha-001",
				expectedSessionId: agCidAlpha,
				expectedCwd: "/code/alpha",
			},
		];

		for (const tc of matchCases) {
			const res = fx.runCli(["db", tc.query, "--format", "json"]);
			assert.equal(res.status, 0, `${tc.name}: ${res.stderr}`);
			const data = res.json as {
				agent_id: string;
				session_id: string | null;
				cwd: string | null;
				scope: { id: number };
			};
			assert.equal(data.agent_id, tc.expectedAgentId, tc.name);
			assert.equal(data.session_id, tc.expectedSessionId, tc.name);
			assert.equal(data.cwd, tc.expectedCwd, tc.name);
		}

		// Not found
		const notFound = fx.runCli(["db", "agent-nonexistent"]);
		assert.notEqual(notFound.status, 0);
		assert.match(notFound.stderr, /SESSION_NOT_FOUND/);

		// Ambiguous prefix lists all matching candidates
		const ambiguous = fx.runCli(["db", "agent-alpha-"]);
		assert.notEqual(ambiguous.status, 0);
		assert.match(ambiguous.stderr, /AMBIGUOUS_SESSION_ID/);
		assert.match(ambiguous.stderr, /agent-alpha-001/);
		assert.match(ambiguous.stderr, /agent-alpha-002/);
	} finally {
		try {
			chmodSync(fx.paseoDir, 0o700);
			chmodSync(fx.paseoDbPath, 0o600);
		} catch {
			// ignore
		}
		fx.cleanup();
	}
});

test("db multi-scope handling: defaults to latest active primary scope, lists alternates, supports --scope switching", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.createPaseoDb({
			scopes: [
				// Older primary epoch (id=10)
				{
					id: 10,
					agent_id: "agent-multi-1",
					subagent_id: null,
					epoch: "epoch-old",
					active_count: 2,
					active_max_seq_end: 2,
				},
				// Newer active primary epoch (id=11) -> MUST be selected by default
				{
					id: 11,
					agent_id: "agent-multi-1",
					subagent_id: null,
					epoch: "epoch-latest",
					active_count: 1,
					active_max_seq_end: 5,
				},
				// Higher-id subagent scope with even newer timestamp (id=12) -> MUST NOT override primary!
				{
					id: 12,
					agent_id: "agent-multi-1",
					subagent_id: "subagent-research-01",
					epoch: "epoch-sub",
					active_count: 3,
					active_max_seq_end: 9,
				},
				// Empty / fully retired primary scope with higher id (id=13) -> inactive, should lose to active id=11
				{
					id: 13,
					agent_id: "agent-multi-1",
					subagent_id: null,
					epoch: "epoch-empty-retired",
					active_count: 0,
					active_max_seq_end: 0,
					retirement_count: 1,
				},
				// Scope belonging to a different agent (id=20)
				{
					id: 20,
					agent_id: "agent-other-2",
					subagent_id: null,
					epoch: "epoch-other",
					active_count: 1,
					active_max_seq_end: 1,
				},
			],
			rows: [
				{
					scope_id: 10,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-04T09:00:00.000Z",
					summary: "Old epoch msg",
				},
				{
					scope_id: 11,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T09:00:00.000Z",
					summary: "Latest primary msg",
				},
				{
					scope_id: 12,
					seq_start: 1,
					item_type: "assistant_message",
					timestamp: "2026-12-05T12:00:00.000Z",
					summary: "Subagent newer msg",
				},
				{
					scope_id: 13,
					seq_start: 1,
					retired_by: 2,
					item_type: "user_message",
					timestamp: "2026-12-05T13:00:00.000Z",
					summary: "Retired only scope msg",
				},
				{
					scope_id: 20,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T14:00:00.000Z",
					summary: "Other agent msg",
				},
			],
		});

		// Default selects latest active primary scope (id=11) and lists 10, 12, 13 as alternate scopes
		const defJson = fx.runCli(["db", "agent-multi-1", "--format", "json"]);
		assert.equal(defJson.status, 0, defJson.stderr);
		const data = defJson.json as {
			scope: { id: number; subagent_id: string | null; is_primary: boolean; epoch: string };
			other_scopes: Array<{ id: number; subagent_id: string | null; is_primary: boolean }>;
		};
		assert.equal(data.scope.id, 11);
		assert.equal(data.scope.subagent_id, null);
		assert.equal(data.scope.is_primary, true);
		assert.equal(data.scope.epoch, "epoch-latest");
		assert.deepEqual(
			data.other_scopes.map((s) => s.id).sort((a, b) => a - b),
			[10, 12, 13],
		);

		// Text output header lists other scopes & --scope switching hint
		const defText = fx.runCli(["db", "agent-multi-1"]);
		assert.equal(defText.status, 0, defText.stderr);
		assert.match(defText.stdout, /scope=11\b/);
		assert.match(defText.stdout, /--scope/);
		assert.match(defText.stdout, /\b10\b/);
		assert.match(defText.stdout, /\b12\b/);
		assert.match(defText.stdout, /subagent-research-01/);
		assert.match(defText.stdout, /\b13\b/);

		// --scope switches to subagent scope (id=12)
		const subRes = fx.runCli(["db", "agent-multi-1", "--scope", "12", "--format", "json"]);
		assert.equal(subRes.status, 0, subRes.stderr);
		const subData = subRes.json as {
			scope: { id: number; subagent_id: string | null; is_primary: boolean };
			other_scopes: Array<{ id: number }>;
		};
		assert.equal(subData.scope.id, 12);
		assert.equal(subData.scope.subagent_id, "subagent-research-01");
		assert.equal(subData.scope.is_primary, false);
		assert.deepEqual(
			subData.other_scopes.map((s) => s.id).sort((a, b) => a - b),
			[10, 11, 13],
		);

		// --scope referencing another agent's scope or nonexistent scope fails with SCOPE_NOT_FOUND
		for (const badScope of ["20", "9999"]) {
			const badRes = fx.runCli(["db", "agent-multi-1", "--scope", badScope]);
			assert.notEqual(badRes.status, 0);
			assert.match(badRes.stderr, /SCOPE_NOT_FOUND/);
		}
	} finally {
		fx.cleanup();
	}
});

test("db timeline rows: retired filtering, timeline_text chunk joining, inline_payload, blob metadata + turns hint, and --limit 30 default", () => {
	const fx = createSessionQueryFixture();
	try {
		const blobHash = "0008c9953a6f0ef85b1fcb06c95b15008d0077b7a70618e3cd5577da00e1073f";
		fx.createPaseoDb({
			scopes: [
				{
					id: 1,
					agent_id: "agent-rows-1",
					subagent_id: null,
					epoch: "epoch-rows",
					min_seq: 1,
					next_seq: 10,
					active_count: 3,
					active_max_seq_end: 8,
					retirement_count: 1,
				},
				{
					id: 2,
					agent_id: "agent-many-45",
					subagent_id: null,
					epoch: "epoch-many",
					min_seq: 1,
					next_seq: 46,
					active_count: 45,
					active_max_seq_end: 45,
				},
			],
			rows: [
				// 1. Live user_message with multi-chunk timeline_text
				{
					scope_id: 1,
					seq_start: 1,
					seq_end: 2,
					turn_id: "turn-001",
					item_type: "user_message",
					timestamp: "2026-12-05T10:00:00.000Z",
					summary: "Check daemon",
					row: JSON.stringify({ v: 3, p: "antigravity" }),
				},
				// 2. Retired row (must be filtered by default, included with --include-retired)
				{
					scope_id: 1,
					seq_start: 3,
					seq_end: 3,
					retired_by: 4,
					turn_id: "turn-001",
					item_type: "assistant_message",
					timestamp: "2026-12-05T10:01:00.000Z",
					summary: "Draft response retracted",
					inline_payload: JSON.stringify({ text: "This retracted draft should stay hidden by default" }),
				},
				// 3. Live tool_call with inline_payload
				{
					scope_id: 1,
					seq_start: 4,
					seq_end: 5,
					turn_id: "turn-001",
					item_type: "tool_call",
					timestamp: "2026-12-05T10:02:00.000Z",
					summary: "Search retry config",
					row: JSON.stringify({ v: 3, p: "antigravity", n: "search", s: "completed" }),
					payload_raw_bytes: 128,
					inline_payload: JSON.stringify({ detail: { query: "retry_backoff_ms" } }),
				},
				// 4. Live tool_call backed by private zstd-dict blob in timeline_blobs
				{
					scope_id: 1,
					seq_start: 6,
					seq_end: 8,
					turn_id: "turn-002",
					item_type: "tool_call",
					timestamp: "2026-12-05T10:03:00.000Z",
					summary: "Write RFC_DESIGN.md",
					row: JSON.stringify({ v: 3, p: "antigravity", n: "write_file", s: "completed" }),
					payload_raw_bytes: 22416,
					payload_blob_hash: blobHash,
				},
				// 45 rows for agent-many-45 to verify default --limit 30 & custom --limit
				...Array.from({ length: 45 }, (_, i) => ({
					scope_id: 2,
					seq_start: i + 1,
					seq_end: i + 1,
					turn_id: `t-${i + 1}`,
					item_type: "user_message",
					timestamp: new Date(Date.UTC(2026, 11, 5, 10, 0, i)).toISOString(),
					summary: `Row ${i + 1}`,
				})),
			],
			texts: [
				{ scope_id: 1, seq_start: 1, seq: 1, text_json: JSON.stringify("Check daemon ") },
				{ scope_id: 1, seq_start: 1, seq: 2, text_json: JSON.stringify("logs for crash") },
			],
			blobs: [
				{
					hash: blobHash,
					encoding: "zstd_dict",
					dict_version: 1,
					// Opaque invalid-UTF8 bytes simulating private-dictionary zstd frame (must NEVER be decoded!)
					payload: Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xfe, 0x00, 0x81]),
				},
			],
		});

		// Default JSON query hides retired row, joins multi-chunk text, surfaces inline_payload & blob metadata + turns hint
		const defJson = fx.runCli(["db", "agent-rows-1", "--format", "json"]);
		assert.equal(defJson.status, 0, defJson.stderr);
		const data = defJson.json as {
			include_retired: boolean;
			total_rows: number;
			retired_rows: number;
			shown: number;
			blob_rows: number;
			hint: string | null;
			rows: Array<{
				seq_start: number;
				seq_end: number;
				retired_by: number | null;
				turn_id: string | null;
				item_type: string;
				timestamp: string | null;
				summary: string | null;
				tool_name: string | null;
				tool_status: string | null;
				text: string | null;
				inline_payload: string | null;
				payload_raw_bytes: number;
				payload_blob_hash: string | null;
				plaintext_hint: string | null;
			}>;
		};
		assert.equal(data.include_retired, false);
		assert.equal(data.total_rows, 3);
		assert.equal(data.retired_rows, 1);
		assert.equal(data.shown, 3);
		assert.equal(data.blob_rows, 1);
		assert.match(data.hint ?? "", /session-query turns agent-rows-1/);
		assert.deepEqual(
			data.rows.map((r) => r.seq_start),
			[1, 4, 6],
		);

		// Multi-chunk timeline_text joined in seq ASC order
		assert.equal(data.rows[0].text, "Check daemon logs for crash");
		assert.equal(data.rows[0].turn_id, "turn-001");

		// Inline payload & row metadata extracted
		assert.equal(data.rows[1].tool_name, "search");
		assert.equal(data.rows[1].tool_status, "completed");
		assert.match(data.rows[1].inline_payload ?? "", /retry_backoff_ms/);

		// Private-dict blob row outputs raw bytes + hash + turns hint without decoding binary payload
		assert.equal(data.rows[2].tool_name, "write_file");
		assert.equal(data.rows[2].payload_raw_bytes, 22416);
		assert.equal(data.rows[2].payload_blob_hash, blobHash);
		assert.equal(data.rows[2].plaintext_hint, "session-query turns agent-rows-1");

		// Text output checks: hidden retired row absent, multi-chunk text present, blob metadata + turns hint present
		const defText = fx.runCli(["db", "agent-rows-1"]);
		assert.equal(defText.status, 0, defText.stderr);
		assert.doesNotMatch(defText.stdout, /Draft response retracted/);
		assert.match(defText.stdout, /Check daemon logs for crash/);
		assert.match(defText.stdout, /retry_backoff_ms/);
		assert.match(defText.stdout, /22416/);
		assert.match(defText.stdout, new RegExp(blobHash));
		assert.match(defText.stdout, /session-query turns agent-rows-1/);

		// --include-retired surfaces retired row (seq_start=3, retired_by=4)
		const withRetiredJson = fx.runCli(["db", "agent-rows-1", "--include-retired", "--format", "json"]);
		assert.equal(withRetiredJson.status, 0, withRetiredJson.stderr);
		const retData = withRetiredJson.json as {
			include_retired: boolean;
			total_rows: number;
			rows: Array<{ seq_start: number; retired_by: number | null; summary: string | null }>;
		};
		assert.equal(retData.include_retired, true);
		assert.equal(retData.total_rows, 4);
		assert.deepEqual(
			retData.rows.map((r) => r.seq_start),
			[1, 3, 4, 6],
		);
		assert.equal(retData.rows[1].retired_by, 4);
		assert.equal(retData.rows[1].summary, "Draft response retracted");

		const withRetiredText = fx.runCli(["db", "agent-rows-1", "--include-retired"]);
		assert.equal(withRetiredText.status, 0, withRetiredText.stderr);
		assert.match(withRetiredText.stdout, /retired_by=4/);
		assert.match(withRetiredText.stdout, /Draft response retracted/);

		// Default --limit is 30 and returns the 30 most recent rows (16..45) in chronological order
		const manyDefault = fx.runCli(["db", "agent-many-45", "--format", "json", "--max-bytes", "32768"]);
		assert.equal(manyDefault.status, 0, manyDefault.stderr);
		const manyData = manyDefault.json as {
			total_rows: number;
			shown: number;
			truncated: boolean;
			rows: Array<{ seq_start: number }>;
		};
		assert.equal(manyData.total_rows, 45);
		assert.equal(manyData.shown, 30);
		assert.equal(manyData.truncated, true);
		assert.equal(manyData.rows[0].seq_start, 16);
		assert.equal(manyData.rows[29].seq_start, 45);

		// Explicit --limit 5 returns the 5 most recent rows (41..45)
		const manyLimit5 = fx.runCli(["db", "agent-many-45", "--limit", "5", "--format", "json"]);
		assert.equal(manyLimit5.status, 0, manyLimit5.stderr);
		const limit5Data = manyLimit5.json as {
			total_rows: number;
			shown: number;
			truncated: boolean;
			rows: Array<{ seq_start: number }>;
		};
		assert.equal(limit5Data.total_rows, 45);
		assert.equal(limit5Data.shown, 5);
		assert.equal(limit5Data.truncated, true);
		assert.deepEqual(
			limit5Data.rows.map((r) => r.seq_start),
			[41, 42, 43, 44, 45],
		);
	} finally {
		fx.cleanup();
	}
});

test("db UTF-8 byte budget & empty scope: enforces 4KB default and --max-bytes while preserving newest rows", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.createPaseoDb({
			scopes: [
				{
					id: 1,
					agent_id: "agent-budget-cjk",
					subagent_id: null,
					epoch: "epoch-budget",
					min_seq: 1,
					next_seq: 31,
					active_count: 30,
					active_max_seq_end: 30,
				},
				{
					id: 2,
					agent_id: "agent-empty-scope",
					subagent_id: null,
					epoch: "epoch-empty",
					min_seq: 1,
					next_seq: 1,
					active_count: 0,
					active_max_seq_end: 0,
				},
			],
			rows: Array.from({ length: 30 }, (_, i) => ({
				scope_id: 1,
				seq_start: i + 1,
				seq_end: i + 1,
				turn_id: `turn-cjk-${String(i + 1).padStart(2, "0")}`,
				item_type: "assistant_message",
				timestamp: new Date(Date.UTC(2026, 11, 5, 12, 0, i)).toISOString(),
				summary: `中文时间线摘要第 ${i + 1} 条：排查 Paseo 本地时间线数据库高并发写入与字节截断预算边界行为`,
			})),
			texts: Array.from({ length: 30 }, (_, i) => ({
				scope_id: 1,
				seq_start: i + 1,
				seq: i + 1,
				text_json: JSON.stringify(
					`详细中文说明 #${i + 1}：验证多字节 UTF-8 输出严格不超过 4096 字节上限，同时截断时保留最新时间线记录。`,
				),
			})),
		});

		// Default 4 KB UTF-8 budget in text mode preserves newest row (seq=30) and reports omitted older rows
		const text4k = fx.runCli(["db", "agent-budget-cjk"]);
		assert.equal(text4k.status, 0, text4k.stderr);
		assert.ok(
			Buffer.byteLength(text4k.stdout, "utf8") <= 4096,
			`Expected <= 4096 UTF-8 bytes, got ${Buffer.byteLength(text4k.stdout, "utf8")}`,
		);
		assert.match(text4k.stdout, /seq=30\b/);
		assert.match(text4k.stdout, /older rows omitted/);

		// Default 4 KB UTF-8 budget in JSON mode is valid JSON <= 4096 bytes and keeps newest rows in ASC order
		const json4k = fx.runCli(["db", "agent-budget-cjk", "--format", "json"]);
		assert.equal(json4k.status, 0, json4k.stderr);
		assert.ok(Buffer.byteLength(json4k.stdout, "utf8") <= 4096);
		const data4k = json4k.json as {
			total_rows: number;
			shown: number;
			truncated: boolean;
			rows: Array<{ seq_start: number }>;
		};
		assert.equal(data4k.total_rows, 30);
		assert.equal(data4k.truncated, true);
		assert.ok(data4k.shown > 0 && data4k.shown < 30);
		assert.equal(data4k.rows[data4k.rows.length - 1].seq_start, 30, "newest row must be kept");
		for (let i = 1; i < data4k.rows.length; i += 1) {
			assert.ok(data4k.rows[i].seq_start > data4k.rows[i - 1].seq_start, "rows must remain seq_start ASC");
		}

		// Tight --max-bytes 1024 in both text and json
		const text1k = fx.runCli(["db", "agent-budget-cjk", "--max-bytes", "1024"]);
		assert.equal(text1k.status, 0, text1k.stderr);
		assert.ok(Buffer.byteLength(text1k.stdout, "utf8") <= 1024);
		assert.match(text1k.stdout, /seq=30\b/);

		const json1k = fx.runCli(["db", "agent-budget-cjk", "--format", "json", "--max-bytes", "1024"]);
		assert.equal(json1k.status, 0, json1k.stderr);
		assert.ok(Buffer.byteLength(json1k.stdout, "utf8") <= 1024);
		assert.ok(json1k.json && typeof json1k.json === "object");
		const data1k = json1k.json as { truncated: boolean; shown: number; rows: Array<{ seq_start: number }> };
		assert.equal(data1k.truncated, true);
		assert.ok(data1k.shown < data4k.shown);
		if (data1k.rows.length > 0) {
			assert.equal(data1k.rows[data1k.rows.length - 1].seq_start, 30);
		}

		// Empty scope renders cleanly in both formats
		const emptyText = fx.runCli(["db", "agent-empty-scope"]);
		assert.equal(emptyText.status, 0, emptyText.stderr);
		assert.match(emptyText.stdout, /no timeline rows/i);

		const emptyJson = fx.runCli(["db", "agent-empty-scope", "--format", "json"]);
		assert.equal(emptyJson.status, 0, emptyJson.stderr);
		const emptyData = emptyJson.json as { total_rows: number; shown: number; truncated: boolean; rows: unknown[] };
		assert.equal(emptyData.total_rows, 0);
		assert.equal(emptyData.shown, 0);
		assert.equal(emptyData.truncated, false);
		assert.deepEqual(emptyData.rows, []);
	} finally {
		fx.cleanup();
	}
});

test("db regression: non-Antigravity plugin sessionId extraction and case-insensitive UUID prefix lookup", () => {
	const fx = createSessionQueryFixture();
	try {
		const cxSessionUuid = "a1b2c3d4-1111-4111-8111-999999999999";
		const cuSessionUuid = "f0e1d2c3-2222-4222-8222-888888888888";

		fx.addPaseoAgent({
			id: "agent-cx-plugin-db",
			provider: "codex",
			cwd: "/code/cx-db",
			sessionId: cxSessionUuid,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addPaseoAgent({
			id: "agent-cu-plugin-db",
			provider: "cursor",
			cwd: "/code/cu-db",
			sessionId: cuSessionUuid,
			sessionIdStyle: "pluginPrefix",
		});

		fx.createPaseoDb({
			scopes: [
				{ id: 1, agent_id: "agent-cx-plugin-db", epoch: "e1", active_count: 1, active_max_seq_end: 1 },
				{ id: 2, agent_id: "agent-cu-plugin-db", epoch: "e1", active_count: 1, active_max_seq_end: 1 },
			],
			rows: [
				{
					scope_id: 1,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T10:00:00.000Z",
					summary: "Codex plugin turn",
				},
				{
					scope_id: 2,
					seq_start: 1,
					item_type: "user_message",
					timestamp: "2026-12-05T10:05:00.000Z",
					summary: "Cursor plugin turn",
				},
			],
		});

		// Uppercase full UUID + uppercase prefix resolve case-insensitively across plugin styles
		const cases = [
			{ query: cxSessionUuid.toUpperCase(), expectedAgent: "agent-cx-plugin-db", expectedSession: cxSessionUuid },
			{ query: "A1B2C3D4-1111", expectedAgent: "agent-cx-plugin-db", expectedSession: cxSessionUuid },
			{ query: "F0E1D2C3-2222", expectedAgent: "agent-cu-plugin-db", expectedSession: cuSessionUuid },
			{ query: "AGENT-CX-PLUGIN", expectedAgent: "agent-cx-plugin-db", expectedSession: cxSessionUuid },
		];

		for (const tc of cases) {
			const res = fx.runCli(["db", tc.query, "--format", "json"]);
			assert.equal(res.status, 0, `${tc.query}: ${res.stderr}`);
			const data = res.json as { agent_id: string; session_id: string };
			assert.equal(data.agent_id, tc.expectedAgent, tc.query);
			assert.equal(data.session_id, tc.expectedSession, tc.query);
		}
	} finally {
		fx.cleanup();
	}
});
