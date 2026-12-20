import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("renders managed Pi settings and clears retired plugin and TUI override keys", () => {
	const settingsTemplate = new URL(
		"../home/dot_pi/private_agent/modify_settings.json.tmpl",
		import.meta.url,
	);
	const result = spawnSync("python3", [settingsTemplate.pathname], {
		encoding: "utf8",
		input: JSON.stringify({
			lastChangelogVersion: "1.10.0",
			enabledModels: ["openai-codex/*"],
			subagents: { defaultThinking: "medium" },
			"observational-memory": { showWorkerNotifications: false },
			extensionChangelogVersions: { old: "1.0.0" },
			tuiMode: "fullscreen",
			quietStartup: true,
			theme: "atom-one-dark",
			hideThinkingBlock: false,
		}),
	});

	assert.equal(result.status, 0, result.stderr);
	const settings = JSON.parse(result.stdout) as {
		lastChangelogVersion?: string;
		defaultProvider?: string;
		defaultModel?: string;
		defaultThinkingLevel?: string;
		enableInstallTelemetry?: boolean;
		packages?: Array<string | { source: string; skills?: string[] }>;
		enabledModels?: unknown;
		subagents?: unknown;
		"observational-memory"?: unknown;
		extensionChangelogVersions?: unknown;
		tuiMode?: unknown;
		quietStartup?: unknown;
		theme?: unknown;
		hideThinkingBlock?: unknown;
	};
	assert.equal(settings.lastChangelogVersion, "1.10.0");
	assert.equal(settings.defaultProvider, "openai-codex");
	assert.equal(settings.defaultModel, "gpt-5.6-sol");
	assert.equal(settings.defaultThinkingLevel, "high");
	assert.equal(settings.enableInstallTelemetry, false);
	assert.deepEqual(settings.packages, [
		{
			source: "npm:pi-lens@4.6.2",
			skills: [
				"skills/pi-lens-ast-grep",
				"skills/pi-lens-lsp-navigation",
			],
		},
		join(homedir(), "code/github.com/tlipoca9/pi-cursor-sdk"),
	]);
	for (const key of [
		"enabledModels",
		"subagents",
		"observational-memory",
		"extensionChangelogVersions",
		"tuiMode",
		"quietStartup",
		"theme",
		"hideThinkingBlock",
	] as const) {
		assert.equal(settings[key], undefined, `expected ${key} to be cleared`);
	}
	assert.equal(
		existsSync(
			new URL("../home/dot_pi/private_agent/themes/atom-one-dark.json", import.meta.url),
		),
		false,
	);
});
