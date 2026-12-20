import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createSessionQueryFixture } from "./helpers/session-query-fixtures.ts";

test("digest CLI: --help succeeds, missing --out exits non-zero, and empty home writes empty indexes with compact stdout", () => {
	const fx = createSessionQueryFixture();
	try {
		const help = fx.runCli(["digest", "--help"]);
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /--out/);
		assert.match(help.stdout, /--since/);
		assert.match(help.stdout, /--until/);
		assert.match(help.stdout, /--harness/);
		assert.match(help.stdout, /--include-background/);
		assert.match(help.stdout, /--format/);

		const missingOut = fx.runCli(["digest", "--since", "7d"]);
		assert.equal(missingOut.status, 2);
		assert.match(missingOut.stderr, /--out/);

		const badFormat = fx.runCli(["digest", "--out", join(fx.root, "out-bad"), "--format", "yaml"]);
		assert.equal(badFormat.status, 2);
		assert.match(badFormat.stderr, /--format/);

		const outDir = join(fx.root, "out-empty");
		const res = fx.runCli(["digest", "--out", outDir, "--since", "2026-12-01", "--until", "2026-12-06"], {
			TZ: "UTC",
		});
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stderr, "");

		// All three index.md files exist even when empty
		const agIndexPath = join(outDir, "antigravity", "index.md");
		const cxIndexPath = join(outDir, "codex", "index.md");
		const cuIndexPath = join(outDir, "cursor", "index.md");
		assert.equal(existsSync(agIndexPath), true);
		assert.equal(existsSync(cxIndexPath), true);
		assert.equal(existsSync(cuIndexPath), true);

		assert.match(
			readFileSync(agIndexPath, "utf8"),
			/^# Antigravity sessions 2026-12-01 00:00 – 2026-12-06 00:00: 0\n/,
		);
		assert.match(
			readFileSync(cxIndexPath, "utf8"),
			/^# Codex sessions 2026-12-01 00:00 – 2026-12-06 00:00: 0\n/,
		);
		assert.match(
			readFileSync(cuIndexPath, "utf8"),
			/^# Cursor sessions 2026-12-01 00:00 – 2026-12-06 00:00: 0\n/,
		);

		// Compact stdout lists index paths and does NOT dump markdown tables
		assert.ok(res.stdout.includes(agIndexPath));
		assert.ok(res.stdout.includes(cxIndexPath));
		assert.ok(res.stdout.includes(cuIndexPath));
		assert.doesNotMatch(res.stdout, /\| digest \| kind \|/);

		// JSON format returns structured summary
		const outJsonDir = join(fx.root, "out-empty-json");
		const jsonRes = fx.runCli(
			["digest", "--out", outJsonDir, "--since", "2026-12-01", "--until", "2026-12-06", "--format", "json"],
			{ TZ: "UTC" },
		);
		assert.equal(jsonRes.status, 0, jsonRes.stderr);
		const data = jsonRes.json as {
			out: string;
			total_sessions: number;
			skipped_background: number;
			errors: unknown[];
			harnesses: Record<string, { status: string; sessions: number; index_path: string }>;
		};
		assert.equal(data.out, outJsonDir);
		assert.equal(data.total_sessions, 0);
		assert.equal(data.skipped_background, 0);
		assert.deepEqual(data.errors, []);
		assert.equal(data.harnesses.antigravity.status, "ok");
		assert.equal(data.harnesses.antigravity.index_path, join(outJsonDir, "antigravity", "index.md"));
		assert.equal(data.harnesses.codex.status, "ok");
		assert.equal(data.harnesses.cursor.status, "ok");
	} finally {
		fx.cleanup();
	}
});

test("digest Antigravity: faithfully renders digest markers, filters om_worker by default, and labels schedule separately from root", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("writing-skills");
		fx.addSkill("mattpocock-skills", ["tdd"]);

		const rootCid = "11111111-1111-1111-1111-111111111111";
		const btwCid = "22222222-2222-2222-2222-222222222222";
		const schedCid = "33333333-3333-3333-3333-333333333333";
		const subCid = "44444444-4444-4444-4444-444444444444";
		const omCid = "55555555-5555-5555-5555-555555555555";

		fx.addPaseoAgent({
			id: "agent-ag-root",
			provider: "antigravity",
			cwd: "/Users/dev/workspace/alpha",
			archivedAt: "2026-12-05T18:00:00.000Z",
			sessionId: rootCid,
			sessionIdStyle: "pluginMetadata",
		});
		const rootFiles = fx.addAntigravitySession({
			cid: rootCid,
			mtime: new Date("2026-12-05T10:30:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content: [
						"<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
						"<observational-memory>old mem ~/.agents/skills/om-only-skill/SKILL.md</observational-memory>",
						"<USER_REQUEST>",
						"<chat-history-summary>inherited ~/.agents/skills/history-only-skill/SKILL.md</chat-history-summary>",
						`Review a | b with ~/.agents/skills/writing-skills/SKILL.md and ${fx.home}/.agents/skills/ghost-skill/SKILL.md`,
						"</USER_REQUEST>",
					].join("\n"),
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:02:00.000Z",
					content: "Running checks and spawning researcher.",
					tool_calls: [
						{ name: "run_command", arguments: JSON.stringify({ CommandLine: "git status\n--short" }) },
						{
							name: "call_mcp_tool",
							arguments: JSON.stringify({ ServerName: "github", ToolName: "list_prs" }),
						},
						{
							name: "read_file",
							arguments: JSON.stringify({
								Path: `${fx.home}/.agents/skills/mattpocock-skills/references/tdd/INSTRUCTIONS.md`,
							}),
						},
						{ name: "invoke_subagent", arguments: { Role: "Researcher", Prompt: "Inspect logs" } },
					],
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:03:00.000Z",
					content: JSON.stringify({ conversationId: subCid, status: "started" }),
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:04:00.000Z",
					content: "Plain non-error tool output that should not appear in digest",
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:05:00.000Z",
					content: "Created At: 2026-12-05\nCompleted At: 2026-12-05\nCommand exited with code 2.\nbuild failed",
				},
				{
					type: "GENERIC",
					created_at: "2026-12-05T10:06:00.000Z",
					status: "ERROR",
					content: "permission denied",
				},
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:07:00.000Z",
					content: '<paseo-system kind="agent-notification">Subagent completed</paseo-system>',
				},
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:08:00.000Z",
					content: '<paseo-system kind="user-message">Please retry now</paseo-system>',
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:09:00.000Z",
					status: "ERROR",
					content: "The prompt could not be submitted due to Prohibited Use policy",
				},
				{
					type: "SYSTEM_MESSAGE",
					created_at: "2026-12-05T10:10:00.000Z",
					content: "user force cancellation",
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-ag-btw",
			provider: "antigravity",
			cwd: "",
			labels: { lumenBtw: true, lumenMainAgent: "agent-ag-root" },
			sessionId: btwCid,
			sessionIdStyle: "pluginPrefix",
		});
		fx.addAntigravitySession({
			cid: btwCid,
			mtime: new Date("2026-12-05T11:10:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T11:00:00.000Z",
					content:
						"<main_session_context>parent context ~/.agents/skills/btw-hidden/SKILL.md</main_session_context><side_question>Quick check?</side_question>",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T11:01:00.000Z",
					content: "Looks good.",
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-ag-sched",
			provider: "antigravity",
			cwd: "/Users/dev/workspace/cron",
			labels: { "paseo.schedule-run": "nightly" },
			sessionId: schedCid,
			sessionIdStyle: "runtimeInfo",
		});
		fx.addAntigravitySession({
			cid: schedCid,
			mtime: new Date("2026-12-05T12:10:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:00:00.000Z",
					content: '<paseo-system kind="schedule">Run nightly sync</paseo-system>',
				},
			],
		});

		fx.addAntigravitySession({
			cid: subCid,
			mtime: new Date("2026-12-05T10:15:00.000Z"),
			records: [
				{
					type: "SYSTEM_MESSAGE",
					created_at: "2026-12-05T10:03:30.000Z",
					content: "<SYSTEM_MESSAGE>The following is a message.\nInspect logs for errors</SYSTEM_MESSAGE>",
				},
				{
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-05T10:04:00.000Z",
					content: "Done inspecting.",
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-ag-om",
			provider: "antigravity",
			cwd: "/Users/dev/workspace/alpha",
			labels: { "observational-memory.worker": "true" },
			sessionId: omCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: omCid,
			mtime: new Date("2026-12-05T13:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T13:00:00.000Z",
					content: "Compress observations",
				},
			],
		});

		const outDefault = join(fx.root, "out-ag-default");
		const res = fx.runCli(
			[
				"digest",
				"--out",
				outDefault,
				"--harness",
				"antigravity",
				"--since",
				"2026-12-01",
				"--until",
				"2026-12-06",
			],
			{ TZ: "UTC" },
		);
		assert.equal(res.status, 0, res.stderr);

		// om_worker skipped by default
		assert.equal(existsSync(join(outDefault, "antigravity", `${omCid}.md`)), false);
		const indexMd = readFileSync(join(outDefault, "antigravity", "index.md"), "utf8");
		assert.match(indexMd, /^# Antigravity sessions 2026-12-01 00:00 – 2026-12-06 00:00: 4\n/);
		assert.match(indexMd, /skipped background:\s*1/);
		assert.match(
			indexMd,
			/\| digest \| kind \| cwd \| start \| end \| user msgs \| interrupts \| failed calls \| skills \| first user message \|/,
		);
		assert.doesNotMatch(indexMd, new RegExp(omCid));

		// Chronological order: root (10:00) -> sub (10:03:30) -> btw (11:00) -> schedule (12:00)
		const dataRows = indexMd
			.split("\n")
			.filter((ln) => ln.startsWith("| ") && !ln.startsWith("| digest "));
		assert.equal(dataRows.length, 4);
		assert.ok(dataRows[0].includes(`${rootCid}.md`));
		assert.ok(dataRows[0].includes("| root |"));
		assert.ok(dataRows[0].includes("| 2 | 2 | 2 |")); // 2 human msgs, 2 interrupts, 2 failures
		assert.ok(dataRows[0].includes("Review a / b")); // pipe escaped
		assert.ok(dataRows[1].includes(`${subCid}.md`));
		assert.ok(dataRows[1].includes("| sub | /Users/dev/workspace/alpha |"));
		assert.ok(dataRows[2].includes(`${btwCid}.md`));
		assert.ok(dataRows[2].includes("| btw | /Users/dev/workspace/alpha |"));
		assert.ok(dataRows[3].includes(`${schedCid}.md`));
		assert.ok(dataRows[3].includes("| schedule | /Users/dev/workspace/cron |"));

		// Verify root digest markdown contract
		const rootMd = readFileSync(join(outDefault, "antigravity", `${rootCid}.md`), "utf8");
		assert.match(rootMd, new RegExp(`^# Antigravity session ${rootCid}\\n`));
		assert.ok(rootMd.includes(`- source: ${rootFiles.compactPath}`));
		assert.ok(rootMd.includes("- paseo agent: agent-ag-root (archived)"));
		assert.ok(rootMd.includes("- cwd: /Users/dev/workspace/alpha"));
		assert.ok(rootMd.includes("- kind: root"));
		assert.ok(rootMd.includes("- active: 2026-12-05 10:00 – 2026-12-05 10:10"));
		assert.ok(
			rootMd.includes(
				"- user-level skills referenced: ghost-skill (not installed), mattpocock-skills/tdd, writing-skills",
			),
		);
		assert.doesNotMatch(rootMd, /history-only-skill|om-only-skill/);
		assert.ok(rootMd.includes("**User** 12-05 10:00"));
		assert.match(rootMd, /> \[inherited history: \d+ chars omitted\]/);
		assert.ok(rootMd.includes("- `$ git status --short`"));
		assert.ok(rootMd.includes("- mcp github.list_prs"));
		assert.ok(rootMd.includes("- read_file: "));
		assert.ok(rootMd.includes("- invoke_subagent: Researcher"));
		assert.ok(rootMd.includes("- agent: Running checks and spawning researcher."));
		assert.ok(rootMd.includes(`- subagent started: ${subCid}`));
		assert.doesNotMatch(rootMd, /Plain non-error tool output/);
		assert.ok(rootMd.includes("- ✗ command exit 2: "));
		assert.ok(rootMd.includes("- ✗ tool error: permission denied"));
		assert.ok(rootMd.includes("**Paseo agent-notification** 12-05 10:07"));
		assert.ok(rootMd.includes("**User** 12-05 10:08\n> Please retry now"));
		assert.ok(rootMd.includes("- ⚠ The prompt could not be submitted due to Prohibited Use policy"));
		assert.ok(rootMd.includes("- ⚠ cancelled by user"));

		// Verify btw digest
		const btwMd = readFileSync(join(outDefault, "antigravity", `${btwCid}.md`), "utf8");
		assert.ok(btwMd.includes(`- kind: btw of ${rootCid}`));
		assert.ok(btwMd.includes("- cwd: /Users/dev/workspace/alpha"));
		assert.ok(btwMd.includes("- user-level skills referenced: none"));
		assert.ok(btwMd.includes("**User (btw)** 12-05 11:00"));
		assert.match(btwMd, /> \[btw main-session context: \d+ chars omitted\]/);
		assert.ok(btwMd.includes("> Quick check?"));

		// Verify schedule digest
		const schedMd = readFileSync(join(outDefault, "antigravity", `${schedCid}.md`), "utf8");
		assert.ok(schedMd.includes("- kind: schedule"));
		assert.ok(schedMd.includes("**Paseo schedule** 12-05 12:00"));

		// Verify subagent digest
		const subMd = readFileSync(join(outDefault, "antigravity", `${subCid}.md`), "utf8");
		assert.ok(subMd.includes(`- kind: subagent of ${rootCid}`));
		assert.ok(subMd.includes("- cwd: /Users/dev/workspace/alpha"));

		// --include-background includes om_worker
		const outWithBg = join(fx.root, "out-ag-bg");
		const resBg = fx.runCli(
			[
				"digest",
				"--out",
				outWithBg,
				"--harness",
				"antigravity",
				"--since",
				"2026-12-01",
				"--until",
				"2026-12-06",
				"--include-background",
			],
			{ TZ: "UTC" },
		);
		assert.equal(resBg.status, 0, resBg.stderr);
		assert.equal(existsSync(join(outWithBg, "antigravity", `${omCid}.md`)), true);
		const omMd = readFileSync(join(outWithBg, "antigravity", `${omCid}.md`), "utf8");
		assert.ok(omMd.includes("- kind: om_worker"));
		const indexBgMd = readFileSync(join(outWithBg, "antigravity", "index.md"), "utf8");
		assert.match(indexBgMd, /^# Antigravity sessions 2026-12-01 00:00 – 2026-12-06 00:00: 5\n/);
		assert.match(indexBgMd, /skipped background:\s*0/);
		assert.ok(indexBgMd.includes("| om_worker |"));
	} finally {
		fx.cleanup();
	}
});

test("digest Codex: faithfully renders multi-segment merges, zstd archives, fork metadata, parent prompts, and tool/failure/interrupt markers", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("golang-skills");
		fx.addSkill("git-skills", ["gh-cli"]);

		const mergedId = "codex-merged-001";
		const subId = "codex-sub-002";

		// Older archived duplicate of seg1 (should be deduplicated away)
		fx.addCodexSession({
			filename: "rollout-2026-12-05T10-00-00-seg1.jsonl.zst",
			archived: true,
			compressZstd: true,
			mtime: new Date("2026-12-05T10:01:00.000Z"),
			records: [
				{
					timestamp: "2026-12-05T10:00:00.000Z",
					type: "session_meta",
					payload: { id: mergedId, cwd: "/Users/dev/code/service-a" },
				},
			],
		});

		// Live seg1 (wins dedup)
		const liveSeg1 = fx.addCodexSession({
			filename: "rollout-2026-12-05T10-00-00-seg1.jsonl",
			subdir: "2026/12/05",
			mtime: new Date("2026-12-05T10:20:00.000Z"),
			records: [
				{
					timestamp: "2026-12-05T10:00:00.000Z",
					type: "session_meta",
					payload: {
						id: mergedId,
						cwd: "/Users/dev/code/service-a",
						forked_from_id: "parent-fork-99",
						forked_from_ordinal_exclusive: 12,
					},
				},
				{
					timestamp: "2026-12-05T10:01:00.000Z",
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
					timestamp: "2026-12-05T10:02:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [
								{
									type: "text",
									text: "<chat-history-summary>old ~/.agents/skills/ignored-old/SKILL.md</chat-history-summary>\nFix retry | backoff",
								},
							],
						},
					},
				},
				{
					timestamp: "2026-12-05T10:03:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "AgentMessage",
							phase: "commentary",
							content: [{ text: "Checking retry package." }],
						},
					},
				},
				{
					timestamp: "2026-12-05T10:04:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "CommandExecution",
							command: ["zsh", "-lc", "ls -la"],
							exit_code: 0,
						},
					},
				},
				{
					timestamp: "2026-12-05T10:05:00.000Z",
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
				{
					timestamp: "2026-12-05T10:06:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "FileChange",
							changes: { "/Users/dev/code/service-a/retry.go": { type: "update" } },
						},
					},
				},
				{
					timestamp: "2026-12-05T10:07:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "McpToolCall", server: "github", tool: "get_issue", result: { isError: false } },
					},
				},
				{
					timestamp: "2026-12-05T10:08:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "McpToolCall", server: "github", tool: "get_pr", error: "timeout" },
					},
				},
				{
					timestamp: "2026-12-05T10:09:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "Extension", kind: "web_search", query: "node zstd" },
					},
				},
				{
					timestamp: "2026-12-05T10:10:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "SubAgentActivity", kind: "started", agent_path: "worker/reviewer", agent_thread_id: subId },
					},
				},
				{
					timestamp: "2026-12-05T10:11:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "ContextCompaction" },
					},
				},
			],
		});

		// Complementary archived seg2 (.jsonl.zst)
		const archivedSeg2 = fx.addCodexSession({
			filename: "rollout-2026-12-05T10-30-00-seg2.jsonl.zst",
			archived: true,
			compressZstd: true,
			mtime: new Date("2026-12-05T10:36:00.000Z"),
			records: [
				{
					timestamp: "2026-12-05T10:30:00.000Z",
					type: "session_meta",
					payload: { id: mergedId, cwd: "/Users/dev/code/service-a" },
				},
				{
					timestamp: "2026-12-05T10:31:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [{ type: "text", text: '<paseo-system kind="heartbeat">status check</paseo-system>' }],
						},
					},
				},
				{
					timestamp: "2026-12-05T10:32:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [
								{
									type: "text",
									text: "Check ~/.agents/skills/git-skills/references/gh-cli/SKILL.md and ~/.agents/skills/old-skill/SKILL.md",
								},
							],
						},
					},
				},
				{
					timestamp: "2026-12-05T10:33:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "AgentMessage",
							content: [{ text: "All done." }],
						},
					},
				},
				{
					timestamp: "2026-12-05T10:34:00.000Z",
					type: "event_msg",
					payload: { type: "turn_aborted" },
				},
				{
					timestamp: "2026-12-05T10:35:00.000Z",
					type: "event_msg",
					payload: { type: "task_complete", error: { message: "rate limit" } },
				},
			],
		});

		// Subagent with history_base and Paseo agent link
		fx.addPaseoAgent({
			id: "agent-codex-sub",
			provider: "codex",
			cwd: "/Users/dev/code/service-a",
			sessionId: subId,
			sessionIdStyle: "rawUuid",
		});
		const subPath = fx.addCodexSession({
			filename: "rollout-2026-12-05T10-40-00-sub.jsonl",
			mtime: new Date("2026-12-05T10:45:00.000Z"),
			records: [
				{
					timestamp: "2026-12-05T10:40:00.000Z",
					type: "session_meta",
					payload: {
						id: subId,
						cwd: "/Users/dev/code/service-a",
						parent_thread_id: mergedId,
						agent_path: "worker/reviewer",
						history_base: { thread_id: "base-thread-77", end_ordinal_exclusive: 5 },
					},
				},
				{
					timestamp: "2026-12-05T10:41:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: {
							type: "UserMessage",
							content: [{ type: "text", text: "Audit retry diff" }],
						},
					},
				},
			],
		});

		const outDir = join(fx.root, "out-codex");
		const res = fx.runCli(
			["digest", "--out", outDir, "--harness", "codex", "--since", "2026-12-01", "--until", "2026-12-06"],
			{ TZ: "UTC" },
		);
		assert.equal(res.status, 0, res.stderr);

		const indexMd = readFileSync(join(outDir, "codex", "index.md"), "utf8");
		assert.match(indexMd, /^# Codex sessions 2026-12-01 00:00 – 2026-12-06 00:00: 2\n/);
		assert.match(
			indexMd,
			/\| digest \| kind \| cwd \| start \| end \| user msgs \| interrupts \| failed calls \| skills \| first user message \|/,
		);
		const dataRows = indexMd
			.split("\n")
			.filter((ln) => ln.startsWith("| ") && !ln.startsWith("| digest "));
		assert.equal(dataRows.length, 2);
		assert.ok(dataRows[0].includes(`${mergedId}.md`));
		assert.ok(dataRows[0].includes("| root |"));
		assert.ok(dataRows[0].includes("| 2 | 2 | 2 |")); // 2 human msgs, 2 interrupts, 2 failures
		assert.ok(dataRows[0].includes("Fix retry / backoff"));
		assert.ok(dataRows[1].includes(`${subId}.md`));
		assert.ok(dataRows[1].includes("| sub |"));
		assert.ok(dataRows[1].includes("| 0 | 0 | 0 |"));

		const mergedMd = readFileSync(join(outDir, "codex", `${mergedId}.md`), "utf8");
		assert.match(mergedMd, new RegExp(`^# Codex session ${mergedId}\\n`));
		assert.ok(mergedMd.includes(`- sources (2): ${liveSeg1}, ${archivedSeg2}`));
		assert.doesNotMatch(mergedMd, /- paseo agent:/);
		assert.ok(mergedMd.includes("- cwd: /Users/dev/code/service-a"));
		assert.ok(mergedMd.includes("- kind: root"));
		assert.ok(mergedMd.includes("- forked from: parent-fork-99 (ordinal 12)"));
		assert.ok(mergedMd.includes("- active: 2026-12-05 10:00 – 2026-12-05 10:35"));
		assert.ok(
			mergedMd.includes(
				"- user-level skills referenced: git-skills/gh-cli, golang-skills, old-skill (not installed)",
			),
		);
		assert.doesNotMatch(mergedMd, /ignored-old/);
		assert.ok(
			mergedMd.includes(
				`- skill invoked: \`golang-skills\` (${fx.home}/.agents/skills/golang-skills/SKILL.md)`,
			),
		);
		assert.ok(mergedMd.includes("**User** 12-05 10:02"));
		assert.match(mergedMd, /> \[inherited history: \d+ chars omitted\]/);
		assert.ok(mergedMd.includes("- agent (commentary): Checking retry package."));
		assert.ok(mergedMd.includes("- `$ ls -la`"));
		assert.ok(mergedMd.includes("- ✗ `$ go test ./...` → exit 1: FAIL pkg/retry"));
		assert.ok(mergedMd.includes("- update /Users/dev/code/service-a/retry.go"));
		assert.ok(mergedMd.includes("- mcp github.get_issue"));
		assert.ok(mergedMd.includes("- ✗ mcp github.get_pr failed"));
		assert.ok(mergedMd.includes("- web_search: node zstd"));
		assert.ok(mergedMd.includes(`- subagent started: worker/reviewer (${subId})`));
		assert.ok(mergedMd.includes("- context compacted"));
		assert.ok(mergedMd.includes("- [segment: rollout-2026-12-05T10-30-00-seg2.jsonl.zst]"));
		assert.ok(mergedMd.includes("**Paseo heartbeat** 12-05 10:31"));
		assert.ok(mergedMd.includes("- agent: All done."));
		assert.ok(mergedMd.includes("- ⚠ turn aborted by user"));
		assert.ok(mergedMd.includes("- ⚠ turn failed: rate limit"));

		const subMd = readFileSync(join(outDir, "codex", `${subId}.md`), "utf8");
		assert.ok(subMd.includes(`- source: ${subPath}`));
		assert.ok(subMd.includes("- paseo agent: agent-codex-sub"));
		assert.ok(subMd.includes(`- kind: subagent worker/reviewer of ${mergedId}`));
		assert.ok(subMd.includes("- forked from: base-thread-77 (ordinal 5)"));
		assert.ok(subMd.includes("**Parent prompt** 12-05 10:41\n> Audit retry diff"));
	} finally {
		fx.cleanup();
	}
});

test("digest Cursor: faithfully renders 9-column index, attached skills, deduplicated subagents, and orphan subagents/*.jsonl", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("frontend-skills");

		const mainId = "cursor-main-001";
		const dupSubId = "cursor-sub-dup-002";
		const orphanParentId = "cursor-orphan-parent-999";
		const orphanSubId = "cursor-orphan-sub-003";

		const mainPath = fx.addCursorSession({
			project: "Users-dev-code-web",
			id: mainId,
			mtime: new Date("2026-12-05T07:00:00.000Z"),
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
									"<user_query>Refactor modal | dialog</user_query>",
								].join("\n"),
							},
						],
					},
				},
				{
					role: "assistant",
					message: {
						content: [
							{ type: "text", text: "[REDACTED] Updating dialog layout." },
							{
								type: "tool_use",
								name: "Read",
								input: { path: "~/.agents/skills/old-removed/SKILL.md" },
							},
							{
								type: "tool_use",
								name: "CallDynamicTool",
								input: { namespace: "paseo", toolName: "list_agents" },
							},
						],
					},
				},
				{ type: "turn_ended", status: "aborted", error: "User cancelled" },
				{ type: "error", error: "connection reset" },
			],
		});

		// Subagent under mainId/subagents (older) AND duplicated at top-level (newer)
		fx.addCursorSession({
			project: "Users-dev-code-web",
			id: dupSubId,
			parentId: mainId,
			mtime: new Date("2026-12-05T06:40:00.000Z"),
			records: [
				{
					role: "user",
					message: { content: [{ type: "text", text: "Stale subagent copy" }] },
				},
			],
		});
		const freshDupPath = fx.addCursorSession({
			project: "Users-dev-code-web",
			id: dupSubId,
			mtime: new Date("2026-12-05T07:10:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 02:50 PM (UTC+8)</timestamp>\n<user_query>Fresh subagent copy</user_query>",
							},
						],
					},
				},
			],
		});

		// Orphan subagent whose parent directory has NO <orphanParentId>.jsonl file
		const orphanPath = fx.addCursorSession({
			project: "Users-dev-code-web",
			id: orphanSubId,
			parentId: orphanParentId,
			mtime: new Date("2026-12-05T07:20:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 03:00 PM (UTC+8)</timestamp>\n<user_query>Investigate orphan subagent</user_query>",
							},
						],
					},
				},
				{
					role: "assistant",
					message: {
						content: [{ type: "text", text: "Found orphan cause." }],
					},
				},
			],
		});

		const outDir = join(fx.root, "out-cursor");
		const res = fx.runCli(
			["digest", "--out", outDir, "--harness", "cursor", "--since", "2026-12-01", "--until", "2026-12-06"],
			{ TZ: "UTC" },
		);
		assert.equal(res.status, 0, res.stderr);

		const indexMd = readFileSync(join(outDir, "cursor", "index.md"), "utf8");
		assert.match(indexMd, /^# Cursor sessions 2026-12-01 00:00 – 2026-12-06 00:00: 3\n/);
		assert.match(
			indexMd,
			/\| digest \| kind \| project \| start \| end \| user msgs \| interrupts \| skills \| first user message \|/,
		);
		assert.doesNotMatch(indexMd, /failed calls/);

		// Chronological order: main (06:30Z) -> dupSub (06:50Z) -> orphanSub (07:00Z)
		const dataRows = indexMd
			.split("\n")
			.filter((ln) => ln.startsWith("| ") && !ln.startsWith("| digest "));
		assert.equal(dataRows.length, 3);
		assert.ok(dataRows[0].includes(`${mainId}.md`));
		assert.ok(dataRows[0].includes("| root | Users-dev-code-web | 2026-12-05 06:30 | 2026-12-05 07:00 | 1 | 2 |"));
		assert.ok(dataRows[0].includes("Refactor modal / dialog"));
		assert.ok(dataRows[1].includes(`${dupSubId}.md`));
		assert.ok(dataRows[1].includes("| sub | Users-dev-code-web |"));
		assert.ok(dataRows[1].includes("Fresh subagent copy"));
		assert.ok(dataRows[2].includes(`${orphanSubId}.md`));
		assert.ok(dataRows[2].includes("| sub | Users-dev-code-web |"));
		assert.ok(dataRows[2].includes("Investigate orphan subagent"));

		// Verify main digest
		const mainMd = readFileSync(join(outDir, "cursor", `${mainId}.md`), "utf8");
		assert.match(mainMd, new RegExp(`^# Cursor session ${mainId}\\n`));
		assert.ok(mainMd.includes(`- source: ${mainPath}`));
		assert.ok(mainMd.includes("- project: Users-dev-code-web"));
		assert.ok(mainMd.includes("- kind: root"));
		assert.ok(mainMd.includes("- active: 2026-12-05 06:30 – 2026-12-05 07:00"));
		assert.ok(
			mainMd.includes("- user-level skills referenced: frontend-skills, old-removed (not installed)"),
		);
		assert.ok(
			mainMd.includes(
				`- skill attached: \`frontend-skills\` (${fx.home}/.agents/skills/frontend-skills/SKILL.md)`,
			),
		);
		assert.ok(mainMd.includes("**User** 12-05 06:30\n> Refactor modal | dialog"));
		assert.ok(mainMd.includes("- agent: Updating dialog layout."));
		assert.ok(mainMd.includes("- Read: ~/.agents/skills/old-removed/SKILL.md"));
		assert.ok(mainMd.includes("- CallDynamicTool: paseo.list_agents"));
		assert.ok(mainMd.includes("- ⚠ turn aborted: User cancelled"));
		assert.ok(mainMd.includes("- ⚠ error: connection reset"));

		// Verify deduplicated subagent digest keeps newer copy & parent link
		const dupMd = readFileSync(join(outDir, "cursor", `${dupSubId}.md`), "utf8");
		assert.ok(dupMd.includes(`- source: ${freshDupPath}`));
		assert.ok(dupMd.includes(`- kind: subagent of ${mainId}`));
		assert.ok(dupMd.includes("**Parent prompt** 12-05 06:50\n> Fresh subagent copy"));

		// Verify orphan subagent digest is emitted with parent link
		const orphanMd = readFileSync(join(outDir, "cursor", `${orphanSubId}.md`), "utf8");
		assert.ok(orphanMd.includes(`- source: ${orphanPath}`));
		assert.ok(orphanMd.includes("- project: Users-dev-code-web"));
		assert.ok(orphanMd.includes(`- kind: subagent of ${orphanParentId}`));
		assert.ok(orphanMd.includes("**Parent prompt** 12-05 07:00\n> Investigate orphan subagent"));
		assert.ok(orphanMd.includes("- agent: Found orphan cause."));
	} finally {
		fx.cleanup();
	}
});

test("digest error isolation: corrupt or unreadable harness reports to stderr and exits non-zero while healthy harnesses still export", () => {
	const fx = createSessionQueryFixture();
	const unreadableDir = join(fx.root, "unreadable-dir");
	try {
		const agCid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
		const cxId = "codex-healthy-001";
		const cuId = "cursor-healthy-001";

		fx.addAntigravitySession({
			cid: agCid,
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{ type: "USER_INPUT", created_at: "2026-12-05T10:00:00.000Z", content: "Healthy AG session" },
			],
		});
		fx.addCodexSession({
			filename: "rollout-healthy.jsonl",
			mtime: new Date("2026-12-05T11:00:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T11:00:00.000Z", type: "session_meta", payload: { id: cxId, cwd: "/code/cx" } },
				{
					timestamp: "2026-12-05T11:01:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Healthy Codex session" }] },
					},
				},
			],
		});
		fx.addCursorSession({
			project: "Users-dev-code-cu",
			id: cuId,
			mtime: new Date("2026-12-05T12:00:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 12:00 PM (UTC+0)</timestamp>\n<user_query>Healthy Cursor session</user_query>",
							},
						],
					},
				},
			],
		});

		// Regular file to break directory-expecting env overrides
		const notADir = join(fx.root, "not-a-dir.txt");
		writeFileSync(notADir, "oops", "utf8");

		// Unreadable directory (chmod 000)
		mkdirSync(unreadableDir, { recursive: true });
		chmodSync(unreadableDir, 0o000);

		const cases = [
			{
				name: "Antigravity brain path is a regular file",
				env: { SESSION_QUERY_AG_BRAIN: notADir },
				failed: "antigravity",
				healthy: [
					{ harness: "codex", id: cxId },
					{ harness: "cursor", id: cuId },
				],
			},
			{
				name: "Codex dir path is a regular file",
				env: { SESSION_QUERY_CODEX_DIR: notADir },
				failed: "codex",
				healthy: [
					{ harness: "antigravity", id: agCid },
					{ harness: "cursor", id: cuId },
				],
			},
			{
				name: "Cursor projects path is a regular file",
				env: { SESSION_QUERY_CURSOR_PROJECTS: notADir },
				failed: "cursor",
				healthy: [
					{ harness: "antigravity", id: agCid },
					{ harness: "codex", id: cxId },
				],
			},
			{
				name: "Antigravity brain dir is unreadable (EACCES)",
				env: { SESSION_QUERY_AG_BRAIN: unreadableDir },
				failed: "antigravity",
				healthy: [
					{ harness: "codex", id: cxId },
					{ harness: "cursor", id: cuId },
				],
			},
		];

		for (let i = 0; i < cases.length; i += 1) {
			const tc = cases[i];
			const outText = join(fx.root, `out-iso-text-${i}`);
			const res = fx.runCli(
				["digest", "--out", outText, "--since", "2026-12-01", "--until", "2026-12-06"],
				{ TZ: "UTC", ...tc.env },
			);
			assert.equal(res.status, 1, `${tc.name}: expected exit 1`);
			assert.match(res.stderr, new RegExp(`HARNESS_${tc.failed.toUpperCase()}`), tc.name);
			assert.match(res.stdout, new RegExp(`failed: 1 \\(${tc.failed}\\)`), tc.name);
			assert.match(res.stdout, new RegExp(`- ${tc.failed}: FAILED \\(unscanned\\)`), tc.name);

			// Failed harness must NOT write a bogus empty index.md
			assert.equal(existsSync(join(outText, tc.failed, "index.md")), false, tc.name);

			// Healthy harnesses MUST still write index.md and per-session digest
			for (const h of tc.healthy) {
				const idxPath = join(outText, h.harness, "index.md");
				const digPath = join(outText, h.harness, `${h.id}.md`);
				assert.equal(existsSync(idxPath), true, `${tc.name}: missing ${idxPath}`);
				assert.equal(existsSync(digPath), true, `${tc.name}: missing ${digPath}`);
				assert.ok(res.stdout.includes(idxPath), `${tc.name}: stdout missing ${idxPath}`);
			}

			// Verify --format json reports isolated error alongside healthy harnesses
			const outJson = join(fx.root, `out-iso-json-${i}`);
			const jsonRes = fx.runCli(
				[
					"digest",
					"--out",
					outJson,
					"--since",
					"2026-12-01",
					"--until",
					"2026-12-06",
					"--format",
					"json",
				],
				{ TZ: "UTC", ...tc.env },
			);
			assert.equal(jsonRes.status, 1, `${tc.name} (json): expected exit 1`);
			const data = jsonRes.json as {
				total_sessions: number;
				errors: Array<{ harness: string; message: string }>;
				harnesses: Record<string, { status: string; index_path: string | null }>;
			};
			assert.equal(data.total_sessions, 2, tc.name);
			assert.equal(data.errors.length, 1, tc.name);
			assert.equal(data.errors[0].harness, tc.failed, tc.name);
			assert.equal(data.harnesses[tc.failed].status, "error", tc.name);
			assert.equal(data.harnesses[tc.failed].index_path, null, tc.name);
			for (const h of tc.healthy) {
				assert.equal(data.harnesses[h.harness].status, "ok", tc.name);
				assert.equal(data.harnesses[h.harness].index_path, join(outJson, h.harness, "index.md"), tc.name);
			}
		}

		// Corrupt .jsonl.zst inside Codex archived_sessions isolates failure to Codex
		const badArchiveDir = join(fx.codexDir, "archived_sessions");
		mkdirSync(badArchiveDir, { recursive: true });
		writeFileSync(join(badArchiveDir, "corrupt.jsonl.zst"), Buffer.from("not-valid-zstd-bytes"));
		const outCorruptZst = join(fx.root, "out-corrupt-zst");
		const zstRes = fx.runCli(
			["digest", "--out", outCorruptZst, "--since", "2026-12-01", "--until", "2026-12-06"],
			{ TZ: "UTC" },
		);
		assert.equal(zstRes.status, 1);
		assert.match(zstRes.stderr, /HARNESS_CODEX/);
		assert.equal(existsSync(join(outCorruptZst, "codex", "index.md")), false);
		assert.equal(existsSync(join(outCorruptZst, "antigravity", `${agCid}.md`)), true);
		assert.equal(existsSync(join(outCorruptZst, "cursor", `${cuId}.md`)), true);

		// --out pointing to an existing regular file exits 2
		const badOut = fx.runCli(["digest", "--out", notADir, "--since", "7d"]);
		assert.equal(badOut.status, 2);
		assert.match(badOut.stderr, /not a directory/i);
	} finally {
		try {
			chmodSync(unreadableDir, 0o700);
		} catch {
			// ignore
		}
		fx.cleanup();
	}
});

test("digest --harness subset and compact stdout under high session volume", () => {
	const fx = createSessionQueryFixture();
	try {
		for (let i = 0; i < 25; i += 1) {
			const sid = `codex-bulk-${String(i).padStart(2, "0")}`;
			fx.addCodexSession({
				filename: `rollout-bulk-${String(i).padStart(2, "0")}.jsonl`,
				mtime: new Date("2026-12-05T10:00:00.000Z"),
				records: [
					{
						timestamp: "2026-12-05T10:00:00.000Z",
						type: "session_meta",
						payload: { id: sid, cwd: `/Users/dev/workspace/service-${i}` },
					},
					{
						timestamp: "2026-12-05T10:01:00.000Z",
						type: "event_msg",
						payload: {
							type: "item_completed",
							item: {
								type: "UserMessage",
								content: [{ type: "text", text: `Long prompt description for service ${i} across monorepo` }],
							},
						},
					},
				],
			});
		}

		const outSubset = join(fx.root, "out-subset");
		const res = fx.runCli(
			["digest", "--out", outSubset, "--harness", "codex", "--since", "2026-12-01", "--until", "2026-12-06"],
			{ TZ: "UTC" },
		);
		assert.equal(res.status, 0, res.stderr);
		assert.equal(existsSync(join(outSubset, "codex", "index.md")), true);
		assert.equal(existsSync(join(outSubset, "antigravity")), false);
		assert.equal(existsSync(join(outSubset, "cursor")), false);
		assert.equal(existsSync(join(outSubset, "codex", "codex-bulk-24.md")), true);

		// Compact stdout stays tiny (2 lines) rather than dumping a 25-row Markdown table
		const outLines = res.stdout.trim().split("\n");
		assert.equal(outLines.length, 2);
		assert.ok(Buffer.byteLength(res.stdout, "utf8") < 512);
		assert.doesNotMatch(res.stdout, /codex-bulk-00/);
		assert.match(res.stdout, /codex: 25 sessions \(root: 25\)/);
	} finally {
		fx.cleanup();
	}
});

test("digest regression: nested truncated history has zero leak, Antigravity subagent uses Parent prompt, schedule-id recognized, and Codex/Cursor om_workers filtered", () => {
	const fx = createSessionQueryFixture();
	try {
		const rootCid = "dddd1111-1111-4111-8111-111111111111";
		const subCid = "dddd2222-2222-4222-8222-222222222222";
		const schedCid = "dddd3333-3333-4333-8333-333333333333";
		const cxOmId = "codex-digest-om-001";
		const cuOmId = "cursor-digest-om-001";

		fx.addPaseoAgent({
			id: "agent-dg-root",
			provider: "antigravity",
			cwd: "/code/root",
			sessionId: rootCid,
		});
		fx.addAntigravitySession({
			cid: rootCid,
			mtime: new Date("2026-12-05T10:00:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:00:00.000Z",
					content:
						"<chat-history-summary>OUTER_SECRET <chat-history-summary>INNER_SECRET</chat-history-summary> OUTER_TAIL_LEAK <truncated 768 bytes> Clean digest prompt",
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-dg-sub",
			provider: "antigravity",
			labels: { "paseo.parent-agent-id": "agent-dg-root" },
			sessionId: subCid,
		});
		fx.addAntigravitySession({
			cid: subCid,
			mtime: new Date("2026-12-05T10:05:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:05:00.000Z",
					content: "Subagent task from parent",
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-dg-sched",
			provider: "antigravity",
			cwd: "/code/cron",
			labels: { "paseo.schedule-id": "daily-job-99" },
			sessionId: schedCid,
		});
		fx.addAntigravitySession({
			cid: schedCid,
			mtime: new Date("2026-12-05T10:10:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T10:10:00.000Z",
					content: '<paseo-system kind="schedule">Nightly run</paseo-system>',
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-dg-cx-om",
			provider: "codex",
			cwd: "/code/cx",
			labels: { "observational-memory.worker": "1" },
			sessionId: cxOmId,
			sessionIdStyle: "rawUuid",
		});
		fx.addCodexSession({
			filename: "rollout-dg-cx-om.jsonl",
			mtime: new Date("2026-12-05T10:15:00.000Z"),
			records: [
				{ timestamp: "2026-12-05T10:15:00.000Z", type: "session_meta", payload: { id: cxOmId, cwd: "/code/cx" } },
				{
					timestamp: "2026-12-05T10:16:00.000Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "UserMessage", content: [{ type: "text", text: "Background codex om" }] },
					},
				},
			],
		});

		fx.addPaseoAgent({
			id: "agent-dg-cu-om",
			provider: "cursor",
			cwd: "/code/cu",
			labels: { "observational-memory.worker": "true" },
			sessionId: cuOmId,
			sessionIdStyle: "rawUuid",
		});
		fx.addCursorSession({
			project: "Users-dev-code-cu",
			id: cuOmId,
			mtime: new Date("2026-12-05T10:20:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: "<timestamp>Saturday, Dec 05, 2026, 10:20 AM (UTC+0)</timestamp>\n<user_query>Background cursor om</user_query>",
							},
						],
					},
				},
			],
		});

		const outDefault = join(fx.root, "out-reg-default");
		const res = fx.runCli(
			[
				"digest",
				"--out",
				outDefault,
				"--since",
				"2026-12-01",
				"--until",
				"2026-12-06",
				"--format",
				"json",
			],
			{ TZ: "UTC" },
		);
		assert.equal(res.status, 0, res.stderr);
		const summary = res.json as {
			skipped_background: number;
			harnesses: Record<string, { sessions: number; skipped_background: number }>;
		};
		assert.equal(summary.skipped_background, 2);
		assert.equal(summary.harnesses.codex.sessions, 0);
		assert.equal(summary.harnesses.codex.skipped_background, 1);
		assert.equal(summary.harnesses.cursor.sessions, 0);
		assert.equal(summary.harnesses.cursor.skipped_background, 1);

		const rootMd = readFileSync(join(outDefault, "antigravity", `${rootCid}.md`), "utf8");
		assert.ok(rootMd.includes("Clean digest prompt"));
		assert.match(rootMd, /> \[inherited history: \d+ chars omitted\]/);
		assert.doesNotMatch(rootMd, /OUTER_SECRET|INNER_SECRET|OUTER_TAIL_LEAK/);

		const subMd = readFileSync(join(outDefault, "antigravity", `${subCid}.md`), "utf8");
		assert.ok(subMd.includes("**Parent prompt** 12-05 10:05\n> Subagent task from parent"));
		assert.doesNotMatch(subMd, /\*\*User\*\*/);

		const agIndex = readFileSync(join(outDefault, "antigravity", "index.md"), "utf8");
		const subRow = agIndex.split("\n").find((ln) => ln.includes(`${subCid}.md`)) ?? "";
		assert.ok(subRow.includes("| sub | /code/root | 2026-12-05 10:05 | 2026-12-05 10:05 | 0 |"));
		const schedRow = agIndex.split("\n").find((ln) => ln.includes(`${schedCid}.md`)) ?? "";
		assert.ok(schedRow.includes("| schedule |"));

		// --include-background exports Codex and Cursor om_workers with kind: om_worker
		const outBg = join(fx.root, "out-reg-bg");
		const bgRes = fx.runCli(
			["digest", "--out", outBg, "--since", "2026-12-01", "--until", "2026-12-06", "--include-background"],
			{ TZ: "UTC" },
		);
		assert.equal(bgRes.status, 0, bgRes.stderr);
		assert.ok(readFileSync(join(outBg, "codex", `${cxOmId}.md`), "utf8").includes("- kind: om_worker"));
		assert.ok(readFileSync(join(outBg, "cursor", `${cuOmId}.md`), "utf8").includes("- kind: om_worker"));
	} finally {
		fx.cleanup();
	}
});

test("digest regression: trailing period stripped in skill refs, Cursor pi_bridge & project_instructions isolated, and subagent human follow-up preserved", () => {
	const fx = createSessionQueryFixture();
	try {
		fx.addSkill("tlipoca9-write");

		const subCid = "88888888-0000-4000-8000-000000000001";
		fx.addPaseoAgent({
			id: "agent-sub-human-followup",
			provider: "antigravity",
			cwd: "/code/sub",
			labels: { "paseo.parent-agent-id": "agent-parent-1" },
			sessionId: subCid,
			sessionIdStyle: "rawUuid",
		});
		fx.addAntigravitySession({
			cid: subCid,
			mtime: new Date("2026-12-05T12:15:00.000Z"),
			records: [
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:00:00.000Z",
					content:
						"Parent task: References are relative to ~/.agents/skills/tlipoca9-write. Also check ~/.agents/skills/legacy-pack.",
				},
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:05:00.000Z",
					content:
						'<USER_REQUEST>\nFollow up from parent\n<paseo-message kind="agent-message" source-agent-id="agent-parent-1"/>\n</USER_REQUEST>',
				},
				{
					type: "USER_INPUT",
					created_at: "2026-12-05T12:10:00.000Z",
					content: "<USER_REQUEST>\nDirect human correction in subagent tab\n</USER_REQUEST>",
				},
			],
		});

		const bridgeId = "agent-99999999-0000-4000-8000-000000000002";
		fx.addCursorSession({
			project: "proj-pi",
			id: bridgeId,
			mtime: new Date("2026-12-05T12:20:00.000Z"),
			records: [
				{
					role: "user",
					message: {
						content: [
							{
								type: "text",
								text: [
									"<timestamp>Fri, Dec 5, 2026, 12:20 PM (UTC+0)</timestamp>",
									"<user_query>",
									"Cursor SDK tool boundary:",
									'<project_instructions path="/mock/.pi/agent/AGENTS.md">read `~/.agents/skills/prod-db-safety/SKILL.md`</project_instructions>',
									"References are relative to ~/.agents/skills/tlipoca9-write.",
									"</user_query>",
								].join("\n"),
							},
						],
					},
				},
			],
		});

		const outDir = join(fx.root, "out-retro-bugs");
		const res = fx.runCli(
			[
				"digest",
				"--out",
				outDir,
				"--since",
				"2026-12-01",
				"--until",
				"2026-12-06",
				"--format",
				"json",
			],
			{ TZ: "UTC" },
		);
		assert.equal(res.status, 0, res.stderr);
		const summary = res.json as {
			harnesses: {
				cursor: { counts_by_kind: Record<string, number> };
			};
		};
		assert.equal(summary.harnesses.cursor.counts_by_kind.pi_bridge, 1);
		assert.equal(summary.harnesses.cursor.counts_by_kind.root ?? 0, 0);

		const subMd = readFileSync(join(outDir, "antigravity", `${subCid}.md`), "utf8");
		assert.ok(subMd.includes("**Parent prompt** 12-05 12:00\n> Parent task:"));
		assert.ok(subMd.includes("**Paseo agent-message** 12-05 12:05"));
		assert.ok(subMd.includes("**User** 12-05 12:10\n> Direct human correction in subagent tab"));
		const subSkillsLine =
			subMd.split("\n").find((ln) => ln.startsWith("- user-level skills referenced:")) ?? "";
		assert.equal(subSkillsLine, "- user-level skills referenced: legacy-pack (not installed), tlipoca9-write");

		const agIndex = readFileSync(join(outDir, "antigravity", "index.md"), "utf8");
		const subRow = agIndex.split("\n").find((ln) => ln.includes(`${subCid}.md`)) ?? "";
		assert.ok(subRow.includes("| sub | /code/sub | 2026-12-05 12:00 | 2026-12-05 12:10 | 1 |"));

		const cursorMd = readFileSync(join(outDir, "cursor", `${bridgeId}.md`), "utf8");
		assert.ok(cursorMd.includes("- kind: pi_bridge"));
		const cursorSkillsLine =
			cursorMd.split("\n").find((ln) => ln.startsWith("- user-level skills referenced:")) ?? "";
		assert.equal(cursorSkillsLine, "- user-level skills referenced: tlipoca9-write");
		const cuIndex = readFileSync(join(outDir, "cursor", "index.md"), "utf8");
		assert.ok(cuIndex.includes("| pi_bridge |"));
	} finally {
		fx.cleanup();
	}
});
