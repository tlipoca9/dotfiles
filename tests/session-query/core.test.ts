import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
	REPO_ROOT,
	SESSION_QUERY_BIN,
	SESSION_QUERY_LIB_DIR,
	createSessionQueryFixture,
} from "./fixtures.ts";

test("CLI skeleton: isolated empty home returns zero sessions and never leaks host data", () => {
	const fx = createSessionQueryFixture();
	try {
		const res = fx.runCli(["list", "--since", "30d", "--format", "json"]);
		assert.equal(res.status, 0, res.stderr);
		const data = res.json as {
			matched: number;
			shown: number;
			skipped_background: number;
			sessions: unknown[];
			errors: unknown[];
		};
		assert.equal(data.matched, 0);
		assert.equal(data.shown, 0);
		assert.equal(data.skipped_background, 0);
		assert.deepEqual(data.sessions, []);
		assert.deepEqual(data.errors, []);

		const textRes = fx.runCli(["list", "--since", "7d"]);
		assert.equal(textRes.status, 0, textRes.stderr);
		assert.match(textRes.stdout, /matched:\s*0/);
		assert.match(textRes.stdout, /skipped background:\s*0/);
	} finally {
		fx.cleanup();
	}
});

test("CLI skeleton: --help succeeds and invalid time or unknown flags exit non-zero", () => {
	const fx = createSessionQueryFixture();
	try {
		const help = fx.runCli(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /session-query/);
		assert.match(help.stdout, /\blist\b/);

		const badTime = fx.runCli(["list", "--since", "not-a-time"]);
		assert.notEqual(badTime.status, 0);
		assert.match(badTime.stderr, /Invalid time/i);

		const badCmd = fx.runCli(["nonexistent"]);
		assert.notEqual(badCmd.status, 0);
		assert.match(badCmd.stderr, /Unknown command/i);
	} finally {
		fx.cleanup();
	}
});

test("Antigravity + Paseo: classifies root, om_worker, btw, schedule, and subagents with parent/cwd inheritance", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("writing-skills");
		fx.addSkill("mattpocock-skills", ["tdd"]);

		const now = new Date();
		const ts = (offsetMins: number) => new Date(now.getTime() - offsetMins * 60_000).toISOString();

		const rootCid = "11111111-1111-1111-1111-111111111111";
		const btwCid = "22222222-2222-2222-2222-222222222222";
		const schedCid = "33333333-3333-3333-3333-333333333333";
		const omCid = "44444444-4444-4444-4444-444444444444";
		const subInvokeCid = "55555555-5555-5555-5555-555555555555";
		const subPaseoCid = "66666666-6666-6666-6666-666666666666";
		const subSysOnlyCid = "77777777-7777-7777-7777-777777777777";

		// 1. Root session with pluginMetadata style Paseo link, wrappers, skills, invoke_subagent, and failure
		fx.addPaseoAgent({
			id: "agent-root-1",
			provider: "antigravity",
			cwd: "/Users/dev/workspace/alpha",
			title: "Alpha root",
			sessionId: rootCid,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addAntigravitySession({
			cid: rootCid,
			records: [
				{
					type: "USER_INPUT",
					created_at: ts(30),
					content: [
						"<ADDITIONAL_METADATA>meta noise</ADDITIONAL_METADATA>",
						"<observational-memory>old observations</observational-memory>",
						"<USER_REQUEST>",
						"<chat-history-summary>outer <chat-history-summary>nested</chat-history-summary> tail</chat-history-summary>",
						`Please review ~/.agents/skills/writing-skills/SKILL.md and ${fx.home}/.agents/skills/ghost-skill/SKILL.md`,
						"</USER_REQUEST>",
					].join("\n"),
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: ts(29),
					content: "Spawning a researcher subagent.",
					tool_calls: [
						{
							name: "read_file",
							arguments: JSON.stringify({
								Path: `${fx.home}/.agents/skills/mattpocock-skills/references/tdd/INSTRUCTIONS.md`,
							}),
						},
						{
							name: "invoke_subagent",
							arguments: { Role: "Researcher", Prompt: "Check logs" },
						},
					],
				},
				{
					type: "GENERIC",
					created_at: ts(28),
					content: JSON.stringify({ conversationId: subInvokeCid, status: "started" }),
				},
				{
					type: "GENERIC",
					created_at: ts(27),
					content: "Created At: 2026-12-05\nCompleted At: 2026-12-05\nCommand exited with code 2.\nboom",
				},
			],
		});

		// 2. BTW session via plugin: prefix persistence.sessionId, no own cwd -> inherits from root via lumenMainAgent
		fx.addPaseoAgent({
			id: "agent-btw-1",
			provider: "antigravity",
			cwd: "",
			labels: { lumenBtw: true, lumenMainAgent: "agent-root-1" },
			sessionId: btwCid,
			sessionIdStyle: "pluginPrefix",
		});
		fx.addAntigravitySession({
			cid: btwCid,
			records: [
				{
					type: "USER_INPUT",
					created_at: ts(25),
					content:
						"<main_session_context>huge parent context</main_session_context><side_question>Quick check on API?</side_question>",
				},
			],
		});

		// 3. Schedule run via bare UUID in runtimeInfo.sessionId
		fx.addPaseoAgent({
			id: "agent-sched-1",
			provider: "antigravity",
			cwd: "/Users/dev/workspace/cron",
			labels: { "paseo.schedule-run": "nightly-sync" },
			sessionId: schedCid,
			sessionIdStyle: "runtimeInfo",
		});
		fx.addAntigravitySession({
			cid: schedCid,
			records: [
				{
					type: "USER_INPUT",
					created_at: ts(20),
					content: '<paseo-system kind="schedule">Run nightly sync job</paseo-system>',
				},
			],
		});

		// 4. Background observational-memory worker (filtered by default)
		fx.addPaseoAgent({
			id: "agent-om-1",
			provider: "antigravity",
			cwd: "/Users/dev/workspace/alpha",
			labels: { "observational-memory.worker": "true" },
			sessionId: omCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: omCid,
			records: [
				{
					type: "USER_INPUT",
					created_at: ts(15),
					content: "Compress observations",
				},
			],
		});

		// 5. Subagent spawned via invoke_subagent (no Paseo meta, no own cwd -> inherits root's cwd!)
		fx.addAntigravitySession({
			cid: subInvokeCid,
			records: [
				{
					type: "SYSTEM_MESSAGE",
					created_at: ts(28),
					content: "<SYSTEM_MESSAGE>The following is a message.\nCheck logs for timeout</SYSTEM_MESSAGE>",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: ts(26),
					content: "Found timeout.",
				},
			],
		});

		// 6. Subagent linked via paseo.parent-agent-id
		fx.addPaseoAgent({
			id: "agent-sub-paseo",
			provider: "antigravity",
			cwd: "",
			labels: { "paseo.parent-agent-id": "agent-root-1" },
			sessionId: subPaseoCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: subPaseoCid,
			records: [
				{
					type: "USER_INPUT",
					created_at: ts(18),
					content: "<chat-history-summary>partially cut off <truncated 512 bytes> Run targeted check",
				},
			],
		});

		// 7. System-message-only subagent without parent link
		fx.addAntigravitySession({
			cid: subSysOnlyCid,
			records: [
				{
					type: "SYSTEM_MESSAGE",
					created_at: ts(10),
					content: "Active Workspaces:\n  - /Users/dev/workspace/beta\nDo background analysis",
				},
			],
		});

		// Default list skips om_worker and reports skipped_background: 1
		const res = fx.runCli(["list", "--harness", "antigravity", "--since", "24h", "--format", "json"]);
		assert.equal(res.status, 0, res.stderr);
		const data = res.json as {
			matched: number;
			skipped_background: number;
			sessions: Array<Record<string, unknown>>;
		};
		assert.equal(data.skipped_background, 1);
		assert.equal(data.matched, 6);

		const byId = new Map(data.sessions.map((s) => [s.id as string, s]));
		assert.equal(byId.has(omCid), false);

		const root = byId.get(rootCid)!;
		assert.equal(root.paseo_id, "agent-root-1");
		assert.equal(root.kind, "root");
		assert.equal(root.cwd, "/Users/dev/workspace/alpha");
		assert.equal(root.user_messages, 1);
		assert.equal(root.failures, 1);
		assert.match(root.first_message as string, /^Please review ~\/\.agents\/skills\/writing-skills/);
		assert.doesNotMatch(root.first_message as string, /ADDITIONAL_METADATA|observational-memory|chat-history-summary/);
		assert.deepEqual(root.skills, [
			"ghost-skill (not installed)",
			"mattpocock-skills/tdd",
			"writing-skills",
		]);

		const btw = byId.get(btwCid)!;
		assert.equal(btw.paseo_id, "agent-btw-1");
		assert.equal(btw.kind, "btw");
		assert.equal(btw.parent, rootCid);
		assert.equal(btw.cwd, "/Users/dev/workspace/alpha");
		assert.equal(btw.first_message, "Quick check on API?");

		const sched = byId.get(schedCid)!;
		assert.equal(sched.paseo_id, "agent-sched-1");
		assert.equal(sched.kind, "schedule");
		assert.equal(sched.user_messages, 0);
		assert.match(sched.first_message as string, /\[Paseo schedule\] Run nightly sync job/);

		const subInvoke = byId.get(subInvokeCid)!;
		assert.equal(subInvoke.kind, "subagent");
		assert.equal(subInvoke.parent, rootCid);
		assert.equal(subInvoke.cwd, "/Users/dev/workspace/alpha");

		const subPaseo = byId.get(subPaseoCid)!;
		assert.equal(subPaseo.kind, "subagent");
		assert.equal(subPaseo.parent, rootCid);
		assert.equal(subPaseo.cwd, "/Users/dev/workspace/alpha");
		assert.equal(subPaseo.first_message, "Run targeted check");

		const subSys = byId.get(subSysOnlyCid)!;
		assert.equal(subSys.kind, "subagent");
		assert.equal(subSys.cwd, "/Users/dev/workspace/beta");

		// Text output header shows skipped background count
		const textRes = fx.runCli(["list", "--harness", "antigravity", "--since", "24h"]);
		assert.equal(textRes.status, 0, textRes.stderr);
		assert.match(textRes.stdout, /skipped background:\s*1/);
		assert.match(textRes.stdout, /paseo=agent-root-1/);

		// --include-background includes om_worker and reports skipped_background: 0
		const withBg = fx.runCli([
			"list",
			"--harness",
			"antigravity",
			"--since",
			"24h",
			"--include-background",
			"--format",
			"json",
		]);
		assert.equal(withBg.status, 0, withBg.stderr);
		const bgData = withBg.json as {
			matched: number;
			skipped_background: number;
			sessions: Array<Record<string, unknown>>;
		};
		assert.equal(bgData.skipped_background, 0);
		assert.equal(bgData.matched, 7);
		const om = bgData.sessions.find((s) => s.id === omCid);
		assert.ok(om);
		assert.equal(om.kind, "om_worker");
		assert.equal(om.paseo_id, "agent-om-1");
	} finally {
		fx.cleanup();
	}
});

test("Codex: decompresses .jsonl.zst archives, deduplicates stems, merges multi-segment sessions, and preserves fork metadata", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("golang-skills");
		fx.addSkill("git-skills", ["gh-cli"]);

		const now = new Date();
		const ts = (offsetMins: number) => new Date(now.getTime() - offsetMins * 60_000).toISOString();

		const mergedId = "codex-session-merged-001";
		const subId = "codex-subagent-002";

		// Older archived duplicate with same stem as live segment 1 (fewer events)
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-00-00-seg1.jsonl.zst",
			archived: true,
			compressZstd: true,
			records: [
				{
					timestamp: ts(60),
					type: "session_meta",
					payload: {
						id: mergedId,
						cwd: "/Users/dev/code/service-a",
						forked_from_id: "parent-fork-id-99",
						forked_from_ordinal_exclusive: 12,
					},
				},
				{
					timestamp: ts(59),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [{ type: "text", text: "Fix the retry loop" }],
						},
					},
				},
			],
		});

		// Live segment 1 (same stem, newer last timestamp & more events -> wins dedup)
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-00-00-seg1.jsonl",
			subdir: "2026/12/05",
			records: [
				{
					timestamp: ts(60),
					type: "session_meta",
					payload: {
						id: mergedId,
						cwd: "/Users/dev/code/service-a",
						forked_from_id: "parent-fork-id-99",
						forked_from_ordinal_exclusive: 12,
					},
				},
				{
					timestamp: ts(59),
					type: "response_item",
					payload: {
						role: "user",
						content: [
							{
								type: "input_text",
								text: `<skill><name>golang-skills</name><path>${fx.home}/.agents/skills/golang-skills/SKILL.md</path></skill>`,
							},
						],
					},
				},
				{
					timestamp: ts(58),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [
								{
									type: "text",
									text: "<chat-history-summary>old turn</chat-history-summary>\nFix the retry loop",
								},
							],
						},
					},
				},
				{
					timestamp: ts(57),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "CommandExecution",
							command: ["zsh", "-lc", "go test ./..."],
							exit_code: 1,
							aggregated_output: "FAIL pkg/retry",
						},
					},
				},
			],
		});

		// Complementary segment 2 in archived_sessions as .jsonl.zst (different stem, same session_meta.id)
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-30-00-seg2.jsonl.zst",
			archived: true,
			compressZstd: true,
			records: [
				{
					timestamp: ts(30),
					type: "session_meta",
					payload: {
						id: mergedId,
						cwd: "/Users/dev/code/service-a",
					},
				},
				{
					timestamp: ts(29),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [
								{
									type: "text",
									text: '<paseo-system kind="heartbeat">status check</paseo-system>',
								},
							],
						},
					},
				},
				{
					timestamp: ts(28),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [
								{
									type: "text",
									text: `Now inspect ~/.agents/skills/git-skills/references/gh-cli/SKILL.md`,
								},
							],
						},
					},
				},
				{
					timestamp: ts(27),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "McpToolCall",
							server: "github",
							tool: "get_pr",
							error: "timeout",
						},
					},
				},
				{
					timestamp: ts(25),
					type: "event_msg",
					payload: {
						type: "turn_aborted",
					},
				},
			],
		});

		// Subagent using history_base fork fields
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-40-00-sub.jsonl",
			records: [
				{
					timestamp: ts(20),
					type: "session_meta",
					payload: {
						id: subId,
						cwd: "/Users/dev/code/service-a",
						parent_thread_id: mergedId,
						agent_path: "worker/reviewer",
						history_base: {
							thread_id: "base-thread-77",
							end_ordinal_exclusive: 5,
						},
					},
				},
				{
					timestamp: ts(19),
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [{ type: "text", text: "Audit diff for race conditions" }],
						},
					},
				},
			],
		});

		const res = fx.runCli(["list", "--harness", "codex", "--since", "24h", "--format", "json"]);
		assert.equal(res.status, 0, res.stderr);
		const data = res.json as {
			matched: number;
			sessions: Array<Record<string, unknown>>;
		};
		assert.equal(data.matched, 2);

		const byId = new Map(data.sessions.map((s) => [s.id as string, s]));
		const merged = byId.get(mergedId)!;
		assert.equal(merged.harness, "codex");
		assert.equal(merged.kind, "root");
		assert.equal(merged.cwd, "/Users/dev/code/service-a");
		assert.equal(merged.sources_count, 2);
		assert.equal(merged.user_messages, 2); // 1 from live seg1 + 1 human from seg2 (paseo heartbeat excluded; archived seg1 deduped)
		assert.equal(merged.failures, 2); // 1 non-zero cmd + 1 failed mcp
		assert.equal(merged.interrupts, 1); // 1 turn_aborted
		assert.equal(merged.forked_from, "parent-fork-id-99");
		assert.equal(merged.forked_ordinal, 12);
		assert.equal(merged.first_message, "Fix the retry loop");
		assert.deepEqual(merged.skills, ["git-skills/gh-cli", "golang-skills"]);
		assert.equal(merged.start, ts(60));
		assert.equal(merged.end, ts(25));

		const sub = byId.get(subId)!;
		assert.equal(sub.kind, "subagent");
		assert.equal(sub.parent, mergedId);
		assert.equal(sub.user_messages, 0); // parent prompt, not direct human
		assert.equal(sub.forked_from, "base-thread-77");
		assert.equal(sub.forked_ordinal, 5);
		assert.equal(sub.first_message, "Audit diff for race conditions");
	} finally {
		fx.cleanup();
	}
});

test("Cursor: discovers regular sessions, deduplicated subagents, and orphan subagents/*.jsonl with parent links and timestamps", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("frontend-skills");

		const mtimeRecent = new Date("2026-12-05T07:00:00.000Z");
		const mtimeOlder = new Date("2026-12-05T06:40:00.000Z");
		const mtimeNewer = new Date("2026-12-05T07:10:00.000Z");

		const mainId = "cursor-main-001";
		const dupSubId = "cursor-sub-dup-002";
		const orphanParentId = "cursor-orphan-parent-999";
		const orphanSubId = "cursor-orphan-sub-003";

		// 1. Main session with explicit <timestamp> tag (UTC+8) and attached skill + turn_ended failure
		fx.addCursorSession({
			project: "Users-dev-code-web",
			id: mainId,
			mtime: mtimeRecent,
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: [
									"<timestamp>Saturday, Dec 05, 2026, 02:30 PM (UTC+8)</timestamp>",
									"Skill Name: frontend-skills",
									`Path: ${fx.home}/.agents/skills/frontend-skills/SKILL.md`,
									"<user_query>Refactor dialog layout</user_query>",
								].join("\n"),
							},
						],
					},
				},
				{
					role: "assistant",
					message: {
						content: [
							{ type: "text", text: "[REDACTED] Updating modal component." },
							{
								type: "tool_use",
								name: "Read",
								input: { path: "~/.agents/skills/old-removed-skill/SKILL.md" },
							},
						],
					},
				},
				{
					type: "turn_ended",
					status: "aborted",
					error: "User cancelled",
				},
			],
		});

		// 2. Subagent under mainId/subagents/ (older) AND duplicated at top-level (newer)
		fx.addCursorSession({
			project: "Users-dev-code-web",
			id: dupSubId,
			parentId: mainId,
			mtime: mtimeOlder,
			records: [
				{
					role: "user",
					message: { content: [{ type: "text", text: "Stale subagent copy" }] },
				},
			],
		});
		fx.addCursorSession({
			project: "Users-dev-code-web",
			id: dupSubId,
			mtime: mtimeNewer,
			records: [
				{
					role: "user",
					message: { content: [{ type: "text", text: "Fresh subagent copy" }] },
				},
			],
		});

		// 3. Orphan subagent whose parent directory has NO <orphanParentId>.jsonl file
		fx.addCursorSession({
			project: "Users-dev-code-web",
			id: orphanSubId,
			parentId: orphanParentId,
			mtime: mtimeRecent,
			records: [
				{
					role: "user",
					message: {
						content: [{ type: "text", text: "<user_query>Investigate orphan subagent</user_query>" }],
					},
				},
			],
		});

		const res = fx.runCli([
			"list",
			"--harness",
			"cursor",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--format",
			"json",
		]);
		assert.equal(res.status, 0, res.stderr);
		const data = res.json as {
			matched: number;
			sessions: Array<Record<string, unknown>>;
		};
		assert.equal(data.matched, 3);

		const byId = new Map(data.sessions.map((s) => [s.id as string, s]));

		const main = byId.get(mainId)!;
		assert.equal(main.harness, "cursor");
		assert.equal(main.kind, "root");
		assert.equal(main.project, "Users-dev-code-web");
		assert.equal(main.user_messages, 1);
		assert.equal(main.interrupts, 1);
		assert.equal(main.start, "2026-12-05T06:30:00.000Z"); // 2026-12-05 14:30 UTC+8 -> 06:30Z
		assert.equal(main.first_message, "Refactor dialog layout");
		assert.deepEqual(main.skills, ["frontend-skills", "old-removed-skill (not installed)"]);

		const dupSub = byId.get(dupSubId)!;
		assert.equal(dupSub.kind, "subagent");
		assert.equal(dupSub.parent, mainId);
		assert.equal(dupSub.user_messages, 0);
		assert.equal(dupSub.first_message, "Fresh subagent copy");

		const orphanSub = byId.get(orphanSubId)!;
		assert.equal(orphanSub.kind, "subagent");
		assert.equal(orphanSub.parent, orphanParentId);
		assert.equal(orphanSub.project, "Users-dev-code-web");
		assert.equal(orphanSub.first_message, "Investigate orphan subagent");
		assert.ok(orphanSub.start);
		assert.ok(orphanSub.end);
	} finally {
		fx.cleanup();
	}
});

test("list filtering: table-driven harness, cwd, time-window, limit, and byte-budget enforcement", () => {
	const fx = createSessionQueryFixture();
	try {
		// Create 3 sessions across harnesses on 2026-12-03, 2026-12-04, 2026-12-05
		fx.addAntigravitySession({
			cid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
			mtime: new Date("2026-12-03T10:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-03T10:00:00.000Z",
					content: "Active Workspaces:\n  - /code/payments\nFix billing retry",
				},
			],
		});

		fx.addCodexSession({
			filename: "rollout-2026-12-04.jsonl",
			mtime: new Date("2026-12-04T12:00:00.000Z"),
			records: [
				{
					timestamp: "2026-12-04T12:00:00.000Z",
					type: "session_meta",
					payload: { id: "codex-dec-04", cwd: "/code/payments-api" },
				},
				{
					timestamp: "2026-12-04T12:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [{ type: "text", text: "Add idempotency key" }],
						},
					},
				},
			],
		});

		fx.addCursorSession({
			project: "Users-dev-code-frontend",
			id: "cursor-dec-05",
			mtime: new Date("2026-12-05T15:00:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 02:00 PM (UTC+0)</timestamp>\n<user_query>Tune CSS tokens</user_query>",
							},
						],
					},
				},
			],
		});

		const cases = [
			{
				name: "all harnesses in full window sorted newest-first",
				args: ["list", "--since", "2026-12-01", "--until", "2026-12-06", "--format", "json"],
				expectedIds: ["cursor-dec-05", "codex-dec-04", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"],
				expectedTruncated: false,
			},
			{
				name: "narrow ISO datetime window picks only middle session",
				args: [
					"list",
					"--since",
					"2026-12-04T00:00:00Z",
					"--until",
					"2026-12-04T23:59:59Z",
					"--format",
					"json",
				],
				expectedIds: ["codex-dec-04"],
				expectedTruncated: false,
			},
			{
				name: "comma-separated harness filter",
				args: [
					"list",
					"--harness",
					"antigravity,cursor",
					"--since",
					"2026-12-01",
					"--until",
					"2026-12-06",
					"--format",
					"json",
				],
				expectedIds: ["cursor-dec-05", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"],
				expectedTruncated: false,
			},
			{
				name: "cwd substring matches Antigravity and Codex",
				args: [
					"list",
					"--cwd",
					"payments",
					"--since",
					"2026-12-01",
					"--until",
					"2026-12-06",
					"--format",
					"json",
				],
				expectedIds: ["codex-dec-04", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"],
				expectedTruncated: false,
			},
			{
				name: "cwd substring also matches Cursor project name",
				args: [
					"list",
					"--cwd",
					"frontend",
					"--since",
					"2026-12-01",
					"--until",
					"2026-12-06",
					"--format",
					"json",
				],
				expectedIds: ["cursor-dec-05"],
				expectedTruncated: false,
			},
			{
				name: "--limit caps results and marks truncated=true",
				args: [
					"list",
					"--limit",
					"1",
					"--since",
					"2026-12-01",
					"--until",
					"2026-12-06",
					"--format",
					"json",
				],
				expectedIds: ["cursor-dec-05"],
				expectedTruncated: true,
			},
		];

		for (const tc of cases) {
			const res = fx.runCli(tc.args);
			assert.equal(res.status, 0, `${tc.name}: ${res.stderr}`);
			const data = res.json as {
				truncated: boolean;
				sessions: Array<{ id: string }>;
			};
			assert.deepEqual(
				data.sessions.map((s) => s.id),
				tc.expectedIds,
				tc.name,
			);
			assert.equal(data.truncated, tc.expectedTruncated, tc.name);
		}

		// Text mode --limit shows exact omitted count
		const limitedText = fx.runCli([
			"list",
			"--limit",
			"1",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
		]);
		assert.equal(limitedText.status, 0, limitedText.stderr);
		assert.match(limitedText.stdout, /\+2 more sessions omitted/);

		// Budget cap on many sessions: both default 4096B and explicit --max-bytes stay within UTF-8 byte budget
		for (let i = 0; i < 40; i += 1) {
			fx.addCodexSession({
				filename: `rollout-bulk-${String(i).padStart(2, "0")}.jsonl`,
				mtime: new Date("2026-12-05T10:00:00.000Z"),
				records: [
					{
						timestamp: "2026-12-05T10:00:00.000Z",
						type: "session_meta",
						payload: {
							id: `codex-bulk-session-${String(i).padStart(2, "0")}`,
							cwd: `/Users/developer/workspace/monorepo/service-${i}`,
						},
					},
					{
						timestamp: "2026-12-05T10:01:00.000Z",
						type: "event_msg",
						payload: {
							type: "item_completed",
							item: {
								type: "UserMessage",
								content: [
									{
										type: "text",
										text: `中文测试任务 ${i}：排查分布式事务日志并验证多端截断预算是否严格受控`,
									},
								],
							},
						},
					},
				],
			});
		}

		const defaultText = fx.runCli(["list", "--since", "2026-12-01", "--until", "2026-12-06"]);
		assert.equal(defaultText.status, 0, defaultText.stderr);
		assert.ok(Buffer.byteLength(defaultText.stdout, "utf8") <= 4096);
		assert.match(defaultText.stdout, /more sessions omitted/);

		const smallJson = fx.runCli([
			"list",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--format",
			"json",
			"--max-bytes",
			"1024",
		]);
		assert.equal(smallJson.status, 0, smallJson.stderr);
		assert.ok(Buffer.byteLength(smallJson.stdout, "utf8") <= 1024);
		assert.ok(smallJson.json && typeof smallJson.json === "object");
		const smallData = smallJson.json as { truncated: boolean; shown: number; matched: number };
		assert.equal(smallData.truncated, true);
		assert.ok(smallData.shown < smallData.matched);
	} finally {
		fx.cleanup();
	}
});

test("env override precedence and per-harness error isolation", () => {
	const fx1 = createSessionQueryFixture();
	const fx2 = createSessionQueryFixture();
	try {
		// Put Antigravity in fx1, Codex in fx2, skills in fx2
		fx2.addSkill("override-skill");
		fx1.addAntigravitySession({
			cid: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content: "Use ~/.agents/skills/override-skill/SKILL.md",
				},
			],
		});
		fx2.addCodexSession({
			filename: "rollout-fx2.jsonl",
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [
				{
					timestamp: "2026-12-05T11:00:00.000Z",
					type: "session_meta",
					payload: { id: "codex-from-override", cwd: "/code/override" },
				},
			],
		});

		// Per-source overrides take precedence over SESSION_QUERY_HOME (which points to fx1.home)
		const overridden = fx1.runCli(
			["list", "--since", "2026-12-01", "--until", "2026-12-06", "--format", "json"],
			{
				SESSION_QUERY_CODEX_DIR: fx2.codexDir,
				SESSION_QUERY_SKILLS_DIR: fx2.skillsDir,
			},
		);
		assert.equal(overridden.status, 0, overridden.stderr);
		const overData = overridden.json as {
			sessions: Array<{ id: string; skills: string[] }>;
		};
		const ag = overData.sessions.find((s) => s.id === "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee");
		const cx = overData.sessions.find((s) => s.id === "codex-from-override");
		assert.ok(ag);
		assert.deepEqual(ag.skills, ["override-skill"]);
		assert.ok(cx);

		// Error isolation: point SESSION_QUERY_CODEX_DIR to a regular file -> non-zero exit + stderr,
		// while Antigravity session is still returned on stdout!
		const dbFile = fx1.createPaseoDb({
			scopes: [{ id: 1, agent_id: "agent-db-1" }],
			rows: [{ scope_id: 1, seq_start: 1, item_type: "user_message", summary: "hi" }],
		});
		const isolated = fx1.runCli(
			["list", "--since", "2026-12-01", "--until", "2026-12-06", "--format", "json"],
			{
				SESSION_QUERY_CODEX_DIR: dbFile,
			},
		);
		assert.notEqual(isolated.status, 0);
		assert.match(isolated.stderr, /HARNESS_CODEX/i);
		const isoData = isolated.json as {
			errors: Array<{ harness: string; message: string }>;
			sessions: Array<{ id: string }>;
		};
		assert.equal(isoData.errors.length, 1);
		assert.equal(isoData.errors[0].harness, "codex");
		assert.deepEqual(
			isoData.sessions.map((s) => s.id),
			["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"],
		);
	} finally {
		fx1.cleanup();
		fx2.cleanup();
	}
});

test("regression: nested truncated history stripping, schedule-id, multi-Paseo IDs, subagent Parent prompt, and Codex/Cursor om_worker filtering", () => {
	const fx = createSessionQueryFixture();
	try {
		const rootCid = "aaaa1111-1111-4111-8111-111111111111";
		const schedByIdCid = "aaaa2222-2222-4222-8222-222222222222";
		const subPaseoCid = "aaaa3333-3333-4333-8333-333333333333";
		const cxOmId = "codex-om-worker-001";
		const cxPluginId = "codex-plugin-session-002";
		const cuOmId = "cursor-om-worker-001";

		// Multiple Paseo agents wrapping the same Antigravity session (one archived, one live)
		fx.addPaseoAgent({
			id: "agent-ag-archived",
			provider: "antigravity",
			cwd: "/code/old",
			archivedAt: "2026-12-04T00:00:00.000Z",
			sessionId: rootCid,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addPaseoAgent({
			id: "agent-ag-live",
			provider: "antigravity",
			cwd: "/code/live",
			sessionId: rootCid,
			sessionIdStyle: "pluginPrefix",
		});
		fx.addAntigravitySession({
			cid: rootCid,
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content:
						"<chat-history-summary>OUTER_HIST <chat-history-summary>INNER_HIST</chat-history-summary> OUTER_TAIL_LEAK <truncated 512 bytes> Real root request",
				},
			],
		});

		// Schedule identified via paseo.schedule-id (not just paseo.schedule-run)
		fx.addPaseoAgent({
			id: "agent-sched-by-id",
			provider: "antigravity",
			cwd: "/code/cron",
			labels: { "paseo.schedule-id": "sched-daily-01" },
			sessionId: schedByIdCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: schedByIdCid,
			mtime: new Date("2026-12-05T10:10:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:10:00.000Z",
					content: '<paseo-system kind="schedule">Daily digest check</paseo-system>',
				},
			],
		});

		// Subagent linked via paseo.parent-agent-id: USER_INPUT is Parent prompt (isHuman: false, user_messages: 0)
		fx.addPaseoAgent({
			id: "agent-sub-parent",
			provider: "antigravity",
			labels: { "paseo.parent-agent-id": "agent-ag-archived" },
			sessionId: subPaseoCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: subPaseoCid,
			mtime: new Date("2026-12-05T10:20:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:20:00.000Z",
					content: "Audit retry pipeline",
				},
			],
		});

		// Codex om_worker linked via pluginProviderPersistence + healthy Codex via plugin: prefix
		fx.addPaseoAgent({
			id: "agent-cx-om",
			provider: "codex",
			cwd: "/code/cx",
			labels: { "observational-memory.worker": "true" },
			sessionId: cxOmId,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addCodexSession({
			filename: "rollout-cx-om.jsonl",
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T11:00:00.000Z", type: "session_meta", payload: { id: cxOmId, cwd: "/code/cx" } },
				{
					timestamp: "2026-12-05T11:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Compress Codex memory" }] },
					},
				},
			],
		});
		fx.addPaseoAgent({
			id: "agent-cx-plugin",
			provider: "codex",
			cwd: "/code/cx-plugin",
			sessionId: cxPluginId,
			sessionIdStyle: "pluginPrefix",
		});
		fx.addCodexSession({
			filename: "rollout-cx-plugin.jsonl",
			mtime: new Date("2026-12-05T11:10:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T11:10:00.000Z", type: "session_meta", payload: { id: cxPluginId } },
				{
					timestamp: "2026-12-05T11:11:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Hello via plugin prefix" }] },
					},
				},
			],
		});

		// Cursor om_worker linked via Paseo metadata
		fx.addPaseoAgent({
			id: "agent-cu-om",
			provider: "cursor",
			cwd: "/code/cu",
			labels: { "observational-memory.worker": true },
			sessionId: cuOmId,
			sessionIdStyle: "pluginMetadata",
		});
		fx.addCursorSession({
			project: "Users-dev-code-cu",
			id: cuOmId,
			mtime: new Date("2026-12-05T11:20:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 11:20 AM (UTC+0)</timestamp>\n<user_query>Compress Cursor memory</user_query>",
							},
						],
					},
				},
			],
		});

		// Default list skips Codex and Cursor om_workers (skipped_background === 2)
		const listRes = fx.runCli([
			"list",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--format",
			"json",
		]);
		assert.equal(listRes.status, 0, listRes.stderr);
		const data = listRes.json as {
			skipped_background: number;
			sessions: Array<Record<string, unknown>>;
		};
		assert.equal(data.skipped_background, 2);
		const byId = new Map(data.sessions.map((s) => [s.id as string, s]));
		assert.equal(byId.has(cxOmId), false);
		assert.equal(byId.has(cuOmId), false);

		const root = byId.get(rootCid)!;
		assert.equal(root.paseo_id, "agent-ag-live");
		assert.equal(root.first_message, "Real root request");
		assert.doesNotMatch(root.first_message as string, /OUTER_HIST|INNER_HIST|OUTER_TAIL_LEAK|truncated/);

		const sched = byId.get(schedByIdCid)!;
		assert.equal(sched.kind, "schedule");

		const sub = byId.get(subPaseoCid)!;
		assert.equal(sub.kind, "subagent");
		assert.equal(sub.parent, rootCid);
		assert.equal(sub.user_messages, 0);
		assert.equal(sub.first_message, "Audit retry pipeline");

		const cxPlugin = byId.get(cxPluginId)!;
		assert.equal(cxPlugin.paseo_id, "agent-cx-plugin");
		assert.equal(cxPlugin.cwd, "/code/cx-plugin");

		// --include-background exposes Codex and Cursor om_workers with kind=om_worker
		const bgRes = fx.runCli([
			"list",
			"--since",
			"2026-12-01",
			"--until",
			"2026-12-06",
			"--include-background",
			"--format",
			"json",
		]);
		assert.equal(bgRes.status, 0, bgRes.stderr);
		const bgData = bgRes.json as {
			skipped_background: number;
			sessions: Array<Record<string, unknown>>;
		};
		assert.equal(bgData.skipped_background, 0);
		const bgById = new Map(bgData.sessions.map((s) => [s.id as string, s]));
		assert.equal(bgById.get(cxOmId)?.kind, "om_worker");
		assert.equal(bgById.get(cuOmId)?.kind, "om_worker");
	} finally {
		fx.cleanup();
	}
});

test("PATH-safe POSIX launcher executes deployed ~/.local/lib/session-query/main.ts under minimal PATH", () => {
	const fx = createSessionQueryFixture();
	try {
		const stat = statSync(SESSION_QUERY_BIN);
		assert.notEqual(stat.mode & 0o111, 0, "executable_session-query must keep executable mode");

		const deployedLibParent = join(fx.home, ".local", "lib");
		mkdirSync(deployedLibParent, { recursive: true });
		symlinkSync(SESSION_QUERY_LIB_DIR, join(deployedLibParent, "session-query"));

		const minimalEnv: NodeJS.ProcessEnv = {
			HOME: fx.home,
			PATH: "/usr/bin:/bin",
			SESSION_QUERY_HOME: fx.home,
		};

		const help = spawnSync(SESSION_QUERY_BIN, ["--help"], {
			env: minimalEnv,
			encoding: "utf8",
		});
		assert.equal(help.error, undefined);
		assert.equal(help.status, 0, help.stderr);
		assert.equal(help.stderr, "");
		assert.match(help.stdout, /session-query/);

		const list = spawnSync(SESSION_QUERY_BIN, ["list", "--format", "json"], {
			env: minimalEnv,
			encoding: "utf8",
		});
		assert.equal(list.error, undefined);
		assert.equal(list.status, 0, list.stderr);
		assert.equal(list.stderr, "");
		const data = JSON.parse(list.stdout) as { matched: number; sessions: unknown[] };
		assert.equal(data.matched, 0);
		assert.deepEqual(data.sessions, []);
	} finally {
		fx.cleanup();
	}
});

test("chezmoi manages session-query CLI and strict TypeScript modules on macOS", () => {
	const fx = createSessionQueryFixture();
	try {
		const requiredTargets = [
			".local/bin/session-query",
			".local/lib/session-query",
			".local/lib/session-query/antigravity.ts",
			".local/lib/session-query/clean.ts",
			".local/lib/session-query/codex.ts",
			".local/lib/session-query/cursor.ts",
			".local/lib/session-query/digest.ts",
			".local/lib/session-query/env.ts",
			".local/lib/session-query/inspect.ts",
			".local/lib/session-query/main.ts",
			".local/lib/session-query/paseo-db.ts",
			".local/lib/session-query/runtime.ts",
			".local/lib/session-query/types.ts",
			".agents/skills/tlipoca9-retro/SKILL.md",
			".agents/skills/tlipoca9-retro/references/session-audit.md",
			".agents/skills/tool-session-query/SKILL.md",
		];
		const managed = spawnSync(
			"chezmoi",
			[
				"--source",
				REPO_ROOT,
				"--destination",
				fx.home,
				"managed",
				"--exclude=scripts,externals",
				"--override-data",
				JSON.stringify({ work: false }),
			],
			{
				env: { ...process.env, HOME: fx.home },
				encoding: "utf8",
			},
		);
		assert.equal(managed.status, 0, managed.stderr);
		const managedSet = new Set(
			managed.stdout
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean),
		);
		for (const target of requiredTargets) {
			assert.equal(managedSet.has(target), true, `Expected ${target} to be managed on darwin`);
		}
		for (const entry of managedSet) {
			if (entry.startsWith(".local/lib/session-query/")) {
				assert.equal(entry.endsWith(".mjs"), false, `Unexpected legacy .mjs module managed: ${entry}`);
			}
		}
	} finally {
		fx.cleanup();
	}
});
