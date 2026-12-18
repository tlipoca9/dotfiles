import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const SETTINGS_TEMPLATE = new URL(
	"../home/dot_gemini/antigravity-cli/modify_private_settings.json.tmpl",
	import.meta.url,
);

function runModifier(input: string) {
	return spawnSync("python3", [SETTINGS_TEMPLATE.pathname], {
		encoding: "utf8",
		input,
	});
}

test("renders empty object on empty settings", () => {
	const result = runModifier("");
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {});
});

test("prunes retired agy-fast MCP allow rules while preserving runtime keys and custom rules", () => {
	const existing = {
		trustedWorkspaces: ["/Users/example/repo"],
		agentMode: "auto",
		permissions: {
			allow: [
				"command(git status)",
				"mcp(agy-fast_fast/batch_search)",
				"mcp(agy-fast_fast/quick_outline)",
			],
			ask: ["command(rm -i)"],
			deny: ["command(rm -rf)"],
		},
	};
	const result = runModifier(`${JSON.stringify(existing, null, 2)}\n`);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		trustedWorkspaces: ["/Users/example/repo"],
		agentMode: "auto",
		permissions: {
			allow: ["command(git status)"],
			ask: ["command(rm -i)"],
			deny: ["command(rm -rf)"],
		},
	});
});

test("fails cleanly on invalid JSON input", () => {
	const result = runModifier("{not-json");
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /not valid JSON/);
});
