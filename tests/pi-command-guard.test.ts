import assert from "node:assert/strict";
import test from "node:test";
import { evaluateCommandLine } from "../home/dot_agents/scripts/executable_command-guard.mjs";
import { handleBashToolCall } from "../home/dot_pi/private_agent/extensions/command-guard.ts";

test("Pi command-guard blocks destructive git commands and allows safe ones", async () => {
	const denied = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git reset --hard" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(denied?.block, true);
	assert.match(denied?.reason ?? "", /reset --hard/i);

	const allowed = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git status" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(allowed, undefined);

	const nonBash = await handleBashToolCall(
		{ toolName: "read", input: { command: "git reset --hard" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(nonBash, undefined);
});

test("Pi command-guard handles force push with interactive confirm and headless block", async () => {
	const headless = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git push --force origin main" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(headless?.block, true);
	assert.match(headless?.reason ?? "", /--force-with-lease/);

	const approved = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git push --force origin main" } },
		{ hasUI: true, ui: { confirm: async () => true } },
		evaluateCommandLine,
	);
	assert.equal(approved, undefined);

	const rejected = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git push --force origin main" } },
		{ hasUI: true, ui: { confirm: async () => false } },
		evaluateCommandLine,
	);
	assert.equal(rejected?.block, true);
});
