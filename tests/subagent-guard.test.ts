import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const GUARD_SCRIPT = path.join(
	REPO_ROOT,
	"home/dot_agents/exact_scripts/executable_subagent-guard.mjs",
);

function runGuard(
	mode: string,
	payload: unknown,
	envOverrides: Record<string, string | undefined> = {},
): Record<string, unknown> {
	const input =
		typeof payload === "string" ? payload : JSON.stringify(payload);
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.PASEO_SUBAGENT_GUARD;
	delete env.PASEO_SUBAGENT_DEPTH;
	delete env.PASEO_SUBAGENT_LEVEL;
	delete env.PASEO_SUBAGENT_MAX_LEVELS;
	delete env.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER;
	for (const [k, v] of Object.entries(envOverrides)) {
		if (v === undefined) {
			delete env[k];
		} else {
			env[k] = v;
		}
	}

	const result = spawnSync(process.execPath, [GUARD_SCRIPT, mode], {
		input,
		encoding: "utf8",
		env,
	});
	assert.equal(
		result.status,
		0,
		`subagent-guard exited ${result.status} for mode=${mode}: ${result.stderr}`,
	);
	return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
}

test("Fails open outside Paseo when PASEO_SUBAGENT_GUARD is unset", () => {
	assert.deepEqual(
		runGuard("cursor/pre-tool-use", { tool_name: "Task", tool_input: {} }),
		{},
	);
	assert.deepEqual(
		runGuard("cursor/subagent-start", { subagent_type: "generalPurpose" }),
		{},
	);
	assert.deepEqual(
		runGuard("agy/pre-tool-use", {
			hookEventName: "PreToolUse",
			toolCall: { name: "invoke_subagent", args: {} },
		}),
		{ decision: "allow" },
	);
	assert.deepEqual(
		runGuard("agy/pre-tool-use", {
			hookEventName: "PreToolUse",
			toolCall: { name: "browser_subagent", args: {} },
		}),
		{ decision: "allow" },
	);
});

test("Cursor preToolUse and subagentStart deny native subagents inside Paseo", () => {
	const env = {
		PASEO_SUBAGENT_GUARD: "1",
		PASEO_SUBAGENT_LEVEL: "1",
		PASEO_SUBAGENT_MAX_LEVELS: "3",
	};

	for (const toolName of ["Task", "Agent"]) {
		const res = runGuard("cursor/pre-tool-use", { tool_name: toolName }, env);
		assert.equal(res.permission, "deny");
		assert.match(String(res.agent_message), /create_agent/);
		assert.match(String(res.agent_message), /level 1\/3/);
	}

	assert.deepEqual(
		runGuard("cursor/pre-tool-use", { tool_name: "Read" }, env),
		{},
	);

	const startRes = runGuard(
		"cursor/subagent-start",
		{ subagent_type: "generalPurpose" },
		env,
	);
	assert.equal(startRes.permission, "deny");
	assert.match(String(startRes.user_message), /create_agent/);
});

test("Antigravity PreToolUse blocks native coding subagents and native browser tools by default, directing to Paseo browser_*", () => {
	const baseEnv = {
		PASEO_SUBAGENT_GUARD: "1",
		PASEO_SUBAGENT_LEVEL: "2",
		PASEO_SUBAGENT_MAX_LEVELS: "3",
	};

	for (const toolName of [
		"invoke_subagent",
		"define_subagent",
		"manage_subagents",
	]) {
		const res = runGuard(
			"agy/pre-tool-use",
			{ hookEventName: "PreToolUse", toolCall: { name: toolName, args: {} } },
			baseEnv,
		);
		assert.equal(res.decision, "deny");
		assert.match(String(res.reason), /call_tool.*create_agent/);
		assert.match(String(res.reason), /level 2\/3/);
	}

	// Native browser tools are blocked by default inside Paseo and directed to Paseo browser_* tools
	for (const browserTool of [
		"browser_subagent",
		"open_browser_url",
		"read_browser_page",
		"browser_scroll",
	]) {
		const res = runGuard(
			"agy/pre-tool-use",
			{ hookEventName: "PreToolUse", toolCall: { name: browserTool, args: {} } },
			baseEnv,
		);
		assert.equal(res.decision, "deny");
		assert.match(String(res.reason), /browser_\*/);
		assert.match(String(res.reason), /list_tools.*group: "browser"/);
		assert.doesNotMatch(String(res.reason), /create_agent/);
	}

	// Paseo's own MCP tools (compact or full exposure) are never blocked
	for (const paseoTool of [
		"mcp_paseo_list_tools",
		"mcp_paseo_call_tool",
		"mcp_paseo_browser_scroll",
		"mcp_paseo_browser_new_tab",
	]) {
		assert.deepEqual(
			runGuard(
				"agy/pre-tool-use",
				{ hookEventName: "PreToolUse", toolCall: { name: paseoTool, args: {} } },
				baseEnv,
			),
			{ decision: "allow" },
		);
	}

	// Browser tools are allowed when explicitly opted out via PASEO_SUBAGENT_GUARD_BLOCK_BROWSER=0
	for (const browserTool of ["browser_subagent", "open_browser_url"]) {
		assert.deepEqual(
			runGuard(
				"agy/pre-tool-use",
				{
					hookEventName: "PreToolUse",
					toolCall: { name: browserTool, args: {} },
				},
				{ ...baseEnv, PASEO_SUBAGENT_GUARD_BLOCK_BROWSER: "0" },
			),
			{ decision: "allow" },
		);
	}
});

test("At max nesting depth (level 3/3), subagent deny blocks spawning while browser deny still redirects to Paseo browser_*", () => {
	const maxEnv = {
		PASEO_SUBAGENT_GUARD: "1",
		PASEO_SUBAGENT_LEVEL: "3",
		PASEO_SUBAGENT_MAX_LEVELS: "3",
	};

	const cursorRes = runGuard(
		"cursor/pre-tool-use",
		{ tool_name: "Task" },
		maxEnv,
	);
	assert.equal(cursorRes.permission, "deny");
	assert.match(String(cursorRes.agent_message), /maximum nesting depth \(level 3\/3\)/);
	assert.match(String(cursorRes.agent_message), /Do NOT spawn any further subagents/);

	const agyRes = runGuard(
		"agy/pre-tool-use",
		{ hookEventName: "PreToolUse", toolCall: { name: "invoke_subagent" } },
		maxEnv,
	);
	assert.equal(agyRes.decision, "deny");
	assert.match(String(agyRes.reason), /maximum nesting depth \(level 3\/3\)/);

	const agyBrowserRes = runGuard(
		"agy/pre-tool-use",
		{ hookEventName: "PreToolUse", toolCall: { name: "browser_subagent" } },
		maxEnv,
	);
	assert.equal(agyBrowserRes.decision, "deny");
	assert.match(String(agyBrowserRes.reason), /browser_\*/);
	assert.doesNotMatch(String(agyBrowserRes.reason), /maximum nesting depth/);
});

test("Fails open on malformed JSON and unknown modes", () => {
	const env = { PASEO_SUBAGENT_GUARD: "1" };
	assert.deepEqual(runGuard("cursor/pre-tool-use", "{bad json", env), {});
	assert.deepEqual(runGuard("agy/pre-tool-use", "{bad json", env), {
		decision: "allow",
	});
	assert.deepEqual(runGuard("unknown/mode", { tool_name: "Task" }, env), {});
});
