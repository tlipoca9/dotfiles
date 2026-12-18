#!/usr/bin/env node
/**
 * Stateless PreToolUse command guard for Antigravity, Codex, Cursor, and Pi.
 *
 * Usage:
 *   node command-guard.mjs <agy|codex|cursor>
 *
 * Pure decision core inspects shell command segments for repo-wide destructive
 * git operations, blanket git staging, and force pushes without lease. Fails
 * open (`{"decision":"allow"}` on Antigravity, `{}` on Codex/Cursor) on empty
 * input, malformed JSON, or non-command tools.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const GIT_GLOBAL_OPTS_WITH_ARG = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--exec-path",
]);

const GIT_RESTORE_OPTS_WITH_ARG = new Set(["-s", "--source", "--conflict"]);
const GIT_ADD_OPTS_WITH_ARG = new Set(["--chmod", "--pathspec-from-file"]);
const BLANKET_PATHSPECS = new Set([".", "./", ":", ":(top)"]);
const READ_ONLY_STASH_SUBCOMMANDS = new Set(["list", "show"]);

const SEVERITY = { allow: 0, ask: 1, deny: 2 };
const ALLOW = Object.freeze({ action: "allow" });

function pickMoreSevere(current, candidate) {
	return SEVERITY[candidate.action] > SEVERITY[current.action] ? candidate : current;
}

function splitCommandSegments(input) {
	const segments = [];
	let tokens = [];
	let current = "";
	let hasToken = false;
	let quote = null;

	const pushToken = () => {
		if (hasToken) {
			tokens.push(current);
			current = "";
			hasToken = false;
		}
	};

	const pushSegment = () => {
		pushToken();
		if (tokens.length > 0) {
			segments.push(tokens);
			tokens = [];
		}
	};

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];

		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}

		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && i + 1 < input.length) {
				const next = input[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					current += next;
					i++;
				} else {
					current += ch;
				}
			} else {
				current += ch;
			}
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}

		if (ch === "\\" && i + 1 < input.length) {
			const next = input[i + 1];
			if (next !== "\n") {
				current += next;
				hasToken = true;
			}
			i++;
			continue;
		}

		if (ch === "#" && !hasToken) {
			while (i < input.length && input[i] !== "\n") i++;
			pushSegment();
			continue;
		}

		if (ch === "\n" || ch === ";") {
			pushSegment();
			continue;
		}

		if (ch === "&" || ch === "|") {
			if (input[i + 1] === ch) i++;
			pushSegment();
			continue;
		}

		if (ch === " " || ch === "\t" || ch === "\r") {
			pushToken();
			continue;
		}

		current += ch;
		hasToken = true;
	}

	pushSegment();
	return segments;
}

function isEnvAssignment(token) {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function stripLeadingEnvAssignments(tokens) {
	let idx = 0;
	while (idx < tokens.length && isEnvAssignment(tokens[idx])) idx++;
	return tokens.slice(idx);
}

function hasShortFlag(token, flagChar) {
	return token.length >= 2 && token[0] === "-" && token[1] !== "-" && token.slice(1).includes(flagChar);
}

function parseGitInvocation(tokens) {
	if (tokens.length === 0 || path.basename(tokens[0]) !== "git") return null;

	let idx = 1;
	while (idx < tokens.length) {
		const tok = tokens[idx];
		if (tok === "--") return null;
		if (!tok.startsWith("-")) {
			return { subcommand: tok.toLowerCase(), args: tokens.slice(idx + 1) };
		}
		const eqIdx = tok.indexOf("=");
		const flagName = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
		idx += GIT_GLOBAL_OPTS_WITH_ARG.has(flagName) && eqIdx === -1 ? 2 : 1;
	}
	return null;
}

function scanSubcommandArgs(args, optsWithArg) {
	const flags = [];
	const targets = [];
	let afterDashDash = false;
	for (let i = 0; i < args.length; i++) {
		const tok = args[i];
		if (afterDashDash) {
			targets.push(tok);
			continue;
		}
		if (tok === "--") {
			afterDashDash = true;
			continue;
		}
		if (tok.startsWith("-")) {
			flags.push(tok);
			const eqIdx = tok.indexOf("=");
			const flagName = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
			if (optsWithArg.has(flagName) && eqIdx === -1) i++;
			continue;
		}
		targets.push(tok);
	}
	return { flags, targets };
}

function evaluateGitCommand(subcommand, args) {
	if (subcommand === "reset") {
		for (const tok of args) {
			if (tok === "--") break;
			if (tok === "--hard") {
				return {
					action: "deny",
					reason:
						"Blocked repo-wide destructive `git reset --hard`. Preserve working-tree changes or inspect diffs instead.",
				};
			}
		}
		return ALLOW;
	}

	if (subcommand === "checkout") {
		const ddIdx = args.indexOf("--");
		const before = ddIdx === -1 ? args : args.slice(0, ddIdx);
		const after = ddIdx === -1 ? [] : args.slice(ddIdx + 1);
		const isBranchCreate = before.some(
			(tok) => tok === "-b" || tok === "-B" || tok === "--orphan",
		);
		if (after.some((tok) => BLANKET_PATHSPECS.has(tok))) {
			return {
				action: "deny",
				reason:
					"Blocked repo-wide `git checkout -- .`. Target only a specific file if reverting your own edit.",
			};
		}
		if (!isBranchCreate && ddIdx === -1 && before.some((tok) => BLANKET_PATHSPECS.has(tok))) {
			return {
				action: "deny",
				reason:
					"Blocked repo-wide `git checkout .`. Target only a specific file if reverting your own edit.",
			};
		}
		return ALLOW;
	}

	if (subcommand === "restore") {
		const { targets } = scanSubcommandArgs(args, GIT_RESTORE_OPTS_WITH_ARG);
		if (targets.some((tok) => BLANKET_PATHSPECS.has(tok))) {
			return {
				action: "deny",
				reason:
					"Blocked repo-wide `git restore .`. Pass an explicit file path instead of restoring the whole tree.",
			};
		}
		return ALLOW;
	}

	if (subcommand === "clean") {
		let dryRun = false;
		let force = false;
		for (const tok of args) {
			if (tok === "--") break;
			if (tok === "--dry-run" || hasShortFlag(tok, "n")) dryRun = true;
			if (tok === "--force" || hasShortFlag(tok, "f")) force = true;
		}
		if (force && !dryRun) {
			return {
				action: "deny",
				reason:
					"Blocked destructive `git clean`. Use `git status` or `git clean -n` to inspect untracked files safely.",
			};
		}
		return ALLOW;
	}

	if (subcommand === "stash") {
		const first = args[0]?.toLowerCase();
		if (first && READ_ONLY_STASH_SUBCOMMANDS.has(first)) {
			return ALLOW;
		}
		return {
			action: "deny",
			reason:
				"Blocked mutating `git stash`. Leave unrelated working-tree changes untouched; `git stash list` and `git stash show` remain allowed.",
		};
	}

	if (subcommand === "add") {
		const { flags, targets } = scanSubcommandArgs(args, GIT_ADD_OPTS_WITH_ARG);
		if (
			flags.some(
				(tok) =>
					tok === "--all" ||
					tok === "--update" ||
					hasShortFlag(tok, "A") ||
					hasShortFlag(tok, "u"),
			)
		) {
			return {
				action: "deny",
				reason:
					"Blocked blanket `git add`. Stage only the specific task files by explicit path.",
			};
		}
		if (targets.some((tok) => BLANKET_PATHSPECS.has(tok))) {
			return {
				action: "deny",
				reason:
					"Blocked blanket `git add .`. Stage only the specific task files by explicit path.",
			};
		}
		return ALLOW;
	}

	if (subcommand === "push") {
		for (const tok of args) {
			if (tok === "--") break;
			if (tok === "--force" || hasShortFlag(tok, "f")) {
				return {
					action: "ask",
					reason:
						"Force push (`git push --force`) can overwrite remote history. Prefer `git push --force-with-lease` or confirm explicitly.",
				};
			}
		}
		return ALLOW;
	}

	return ALLOW;
}

export function evaluateCommandLine(commandLine) {
	if (typeof commandLine !== "string" || !commandLine.trim()) return ALLOW;
	let worst = ALLOW;
	for (const rawTokens of splitCommandSegments(commandLine)) {
		const git = parseGitInvocation(stripLeadingEnvAssignments(rawTokens));
		if (!git) continue;
		worst = pickMoreSevere(worst, evaluateGitCommand(git.subcommand, git.args));
		if (worst.action === "deny") return worst;
	}
	return worst;
}

const HARNESS_ADAPTERS = {
	agy: {
		extract(payload) {
			const toolCall = payload?.toolCall;
			const args = toolCall?.args;
			if (!toolCall || !args || typeof args !== "object") return [];
			if (toolCall.name === "run_command" && typeof args.CommandLine === "string") {
				return [args.CommandLine];
			}
			if (toolCall.name === "mcp_agy-fast_fast_run_checks" && Array.isArray(args.commands)) {
				return args.commands
					.map((entry) => (entry && typeof entry.command === "string" ? entry.command : ""))
					.filter(Boolean);
			}
			return [];
		},
		format(result) {
			return result.action === "allow"
				? { decision: "allow" }
				: { decision: result.action, reason: result.reason };
		},
	},
	codex: {
		extract(payload) {
			if (payload?.tool_name !== "Bash") return [];
			const cmd = payload?.tool_input?.command;
			return typeof cmd === "string" ? [cmd] : [];
		},
		format(result) {
			if (result.action === "allow") return {};
			const reason =
				result.action === "ask"
					? `${result.reason} (Codex PreToolUse does not support interactive ask; use --force-with-lease or run git push --force directly in your terminal.)`
					: result.reason;
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			};
		},
	},
	cursor: {
		extract(payload) {
			const toolName = String(payload?.tool_name ?? payload?.toolName ?? "").trim();
			if (toolName && !/^(?:shell|bash)$/i.test(toolName)) return [];
			const input = payload?.tool_input ?? payload?.toolInput;
			const cmd =
				typeof input?.command === "string"
					? input.command
					: typeof payload?.command === "string"
						? payload.command
						: "";
			return cmd ? [cmd] : [];
		},
		format(result) {
			if (result.action === "allow") return {};
			return {
				permission: result.action,
				user_message: result.reason,
				agent_message: result.reason,
			};
		},
	},
};

function main() {
	const adapter = HARNESS_ADAPTERS[process.argv[2]?.trim()];
	if (!adapter) {
		process.stdout.write("{}\n");
		return;
	}

	const failOpen = () => {
		process.stdout.write(`${JSON.stringify(adapter.format(ALLOW))}\n`);
	};

	let payload;
	try {
		const raw = fs.readFileSync(0, "utf8").trim();
		if (!raw) {
			failOpen();
			return;
		}
		payload = JSON.parse(raw);
	} catch {
		failOpen();
		return;
	}

	let worst = ALLOW;
	for (const cmd of adapter.extract(payload)) {
		worst = pickMoreSevere(worst, evaluateCommandLine(cmd));
		if (worst.action === "deny") break;
	}

	process.stdout.write(`${JSON.stringify(adapter.format(worst))}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main();
}
