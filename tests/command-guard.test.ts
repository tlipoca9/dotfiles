import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateCommandLine } from "../home/dot_agents/exact_scripts/executable_command-guard.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const GUARD_SCRIPT = path.join(
	REPO_ROOT,
	"home/dot_agents/exact_scripts/executable_command-guard.ts",
);

function runGuard(mode: string, payload: unknown): {
	status: number | null;
	stdout: Record<string, unknown>;
	stderr: string;
} {
	const input =
		typeof payload === "string" ? payload : JSON.stringify(payload);
	const result = spawnSync(process.execPath, [GUARD_SCRIPT, mode], {
		input,
		encoding: "utf8",
	});
	assert.equal(
		result.status,
		0,
		`guard exited ${result.status} for mode=${mode}: ${result.stderr}`,
	);
	const parsed = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
	return { status: result.status, stdout: parsed, stderr: result.stderr };
}

function agyRunCommand(commandLine: string) {
	return {
		hookEventName: "PreToolUse",
		toolCall: {
			id: "toolu_01",
			name: "run_command",
			args: { CommandLine: commandLine },
		},
	};
}

function codexBash(command: string) {
	return {
		hook_event_name: "PreToolUse",
		tool_name: "Bash",
		tool_input: { command },
		cwd: "/tmp/repo",
	};
}

test("Antigravity PreToolUse denies repo-wide destructive git and blanket staging", () => {
	const deniedCommands = [
		"git reset --hard",
		"git reset --hard HEAD~1",
		"git -C /tmp/repo reset --hard",
		"cd /tmp/repo && git reset --hard",
		"git checkout -- .",
		"git checkout .",
		"git checkout HEAD -- .",
		"git restore .",
		"git restore --worktree .",
		"git restore --staged --worktree .",
		"git clean -fd",
		"git clean -f",
		"git clean --force",
		"git clean -xfd",
		"git stash",
		"git stash push -m wip",
		"git stash save wip",
		"git stash drop",
		"git stash clear",
		"git stash pop",
		"git stash apply",
		"git add .",
		"git add ./",
		"git add -A",
		"git add --all",
		"git add -u",
		"git add --update",
		"git status; git add -A",
		"echo ok | git reset --hard",
		"false || git clean -fd",
		"FOO=1 git add .",
	];

	for (const cmd of deniedCommands) {
		const res = runGuard("agy", agyRunCommand(cmd));
		assert.equal(
			res.stdout.decision,
			"deny",
			`expected deny for Antigravity command: ${cmd}`,
		);
		assert.equal(
			typeof res.stdout.reason,
			"string",
			`expected reason string for: ${cmd}`,
		);
		assert.ok(
			(res.stdout.reason as string).length > 0,
			`expected non-empty reason for: ${cmd}`,
		);
	}
});

test("Codex PreToolUse denies destructive git and blanket staging with wire contract", () => {
	const deniedCommands = [
		"git reset --hard",
		"cd /tmp/repo && git checkout -- .",
		"git -C /tmp/repo restore .",
		"git clean -fd",
		"git stash",
		"git add -A",
	];

	for (const cmd of deniedCommands) {
		const res = runGuard("codex", codexBash(cmd));
		const hso = res.stdout.hookSpecificOutput as
			| Record<string, unknown>
			| undefined;
		assert.ok(hso, `expected hookSpecificOutput for Codex command: ${cmd}`);
		assert.equal(hso.hookEventName, "PreToolUse");
		assert.equal(hso.permissionDecision, "deny");
		assert.equal(typeof hso.permissionDecisionReason, "string");
		assert.ok((hso.permissionDecisionReason as string).length > 0);
	}
});

function agyShellBatch(commands: Array<{ label?: string; command: string }>) {
	return {
		hookEventName: "PreToolUse",
		toolCall: {
			id: "toolu_02",
			name: "mcp_toolbox_shell_batch",
			args: { commands },
		},
	};
}

test("Antigravity shell_batch inspects every command and prioritizes deny over ask", () => {
	const safe = runGuard(
		"agy",
		agyShellBatch([
			{ label: "status", command: "git status" },
			{ label: "diff", command: "git diff --stat" },
		]),
	);
	assert.deepEqual(safe.stdout, { decision: "allow" });

	const askOnly = runGuard(
		"agy",
		agyShellBatch([
			{ label: "status", command: "git status" },
			{ label: "push", command: "git push --force origin feat" },
		]),
	);
	assert.equal(askOnly.stdout.decision, "ask");

	const mixed = runGuard(
		"agy",
		agyShellBatch([
			{ label: "push", command: "git push -f origin feat" },
			{ label: "clean", command: "git clean -fd" },
		]),
	);
	assert.equal(mixed.stdout.decision, "deny");
});

test("Force push policy: ask on Antigravity, deny on Codex, allow --force-with-lease", () => {
	const forceCmds = [
		"git push --force",
		"git push -f origin main",
		"git push origin main -uf",
		"git push --force-with-lease --force origin feat",
	];

	for (const cmd of forceCmds) {
		const agy = runGuard("agy", agyRunCommand(cmd));
		assert.equal(agy.stdout.decision, "ask", `expected ask on agy for: ${cmd}`);

		const cdx = runGuard("codex", codexBash(cmd));
		const hso = cdx.stdout.hookSpecificOutput as Record<string, unknown>;
		assert.equal(hso.permissionDecision, "deny", `expected deny on codex for: ${cmd}`);
		assert.match(String(hso.permissionDecisionReason), /--force-with-lease/);
	}

	const leaseCmds = [
		"git push --force-with-lease",
		"git push --force-with-lease=refs/heads/main origin main",
	];
	for (const cmd of leaseCmds) {
		assert.deepEqual(
			runGuard("agy", agyRunCommand(cmd)).stdout,
			{ decision: "allow" },
			`agy allow: ${cmd}`,
		);
		assert.deepEqual(runGuard("codex", codexBash(cmd)).stdout, {}, `codex allow: ${cmd}`);
	}
});

test("Safe git operations and non-executing quoted text are allowed", () => {
	const allowed = [
		"git status",
		"git diff --stat",
		"git reset --soft HEAD~1",
		"git reset HEAD README.md",
		"git checkout -b feat/new-branch",
		"git checkout main",
		"git checkout -- README.md",
		"git restore README.md",
		"git restore --staged README.md",
		"git clean -n",
		"git clean -nd",
		"git clean --dry-run -f",
		"git stash list",
		"git stash show -p stash@{0}",
		"git add README.md tests/command-guard.test.ts",
		'git commit -m "avoid git reset --hard and git add -A"',
		"git commit --amend --no-edit",
		"git rebase main",
		"git push origin main",
		'echo "git clean -fd && git reset --hard"',
		"# git reset --hard\ngit status",
	];

	for (const cmd of allowed) {
		assert.deepEqual(
			runGuard("agy", agyRunCommand(cmd)).stdout,
			{ decision: "allow" },
			`expected agy allow for: ${cmd}`,
		);
		assert.deepEqual(
			runGuard("codex", codexBash(cmd)).stdout,
			{},
			`expected codex allow for: ${cmd}`,
		);
	}
});

test("Global git flags and exotic blanket pathspecs are caught", () => {
	const denied = [
		"git -c color.ui=false reset --hard",
		"git add :",
		"git add :(top)",
		"git restore --source=HEAD .",
	];
	for (const cmd of denied) {
		assert.equal(
			runGuard("agy", agyRunCommand(cmd)).stdout.decision,
			"deny",
			`expected deny for: ${cmd}`,
		);
	}
});

test("Guard fails open on empty input, malformed JSON, unknown mode, or non-shell tools", () => {
	assert.deepEqual(runGuard("agy", "").stdout, { decision: "allow" });
	assert.deepEqual(runGuard("agy", "{not json").stdout, { decision: "allow" });
	assert.deepEqual(runGuard("codex", "").stdout, {});
	assert.deepEqual(runGuard("codex", "{not json").stdout, {});
	assert.deepEqual(runGuard("unknown", agyRunCommand("git reset --hard")).stdout, {});
	assert.deepEqual(
		runGuard("agy", {
			hookEventName: "PreToolUse",
			toolCall: { name: "read_file", args: { Path: "/tmp/a" } },
		}).stdout,
		{ decision: "allow" },
	);
	assert.deepEqual(
		runGuard("codex", {
			hook_event_name: "PreToolUse",
			tool_name: "Read",
			tool_input: { command: "git reset --hard" },
		}).stdout,
		{},
	);
	assert.deepEqual(
		runGuard("agy", {
			hookEventName: "PreToolUse",
			toolCall: { name: "run_command", args: {} },
		}).stdout,
		{ decision: "allow" },
	);
});

test("Cursor PreToolUse handles deny, ask, allow, and non-shell tools", () => {
	const cursorShell = (command: string) => ({
		hook_event_name: "preToolUse",
		tool_name: "Shell",
		tool_input: { command },
	});

	const denied = runGuard("cursor", cursorShell("git reset --hard")).stdout;
	assert.equal(denied.permission, "deny");
	assert.equal(typeof denied.user_message, "string");
	assert.equal(typeof denied.agent_message, "string");

	const asked = runGuard("cursor", cursorShell("git push --force origin main")).stdout;
	assert.equal(asked.permission, "ask");

	assert.deepEqual(runGuard("cursor", cursorShell("git status")).stdout, {});
	assert.deepEqual(
		runGuard("cursor", {
			hook_event_name: "preToolUse",
			tool_name: "Read",
			tool_input: { command: "git reset --hard" },
		}).stdout,
		{},
	);
	assert.deepEqual(runGuard("cursor", "").stdout, {});
});

test("Direct TypeScript import of evaluateCommandLine matches guard decisions", () => {
	assert.equal(evaluateCommandLine("git status").action, "allow");
	assert.equal(evaluateCommandLine("git push --force origin feat").action, "ask");
	const denied = evaluateCommandLine("git reset --hard");
	assert.equal(denied.action, "deny");
	assert.match(denied.reason, /reset --hard/);
});
