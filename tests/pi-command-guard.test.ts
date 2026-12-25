import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateCommandLine } from "../home/dot_agents/exact_scripts/executable_command-guard.ts";
import {
	handleBashToolCall,
	loadEvaluator,
} from "../home/dot_pi/private_agent/extensions/command-guard.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const GUARD_SCRIPT = path.join(
	REPO_ROOT,
	"home/dot_agents/exact_scripts/executable_command-guard.ts",
);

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

test("Pi command-guard loadEvaluator loads .ts script and emits stderr warning on load failure", async () => {
	const loaded = await loadEvaluator(GUARD_SCRIPT);
	assert.equal(typeof loaded, "function");
	assert.equal(loaded?.("git reset --hard").action, "deny");

	const missingPath = path.join(REPO_ROOT, "home/dot_agents/exact_scripts/does-not-exist.ts");
	let stderrOutput = "";
	const origWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderrOutput += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stderr.write;

	try {
		const missing = await loadEvaluator(missingPath);
		assert.equal(missing, null);
	} finally {
		process.stderr.write = origWrite;
	}
	assert.match(stderrOutput, /\[command-guard\] failed open:/);
	assert.match(stderrOutput, /does-not-exist\.ts/);
});
