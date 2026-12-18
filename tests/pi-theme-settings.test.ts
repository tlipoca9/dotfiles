import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const theme = JSON.parse(
	readFileSync(
		new URL("../home/dot_pi/private_agent/themes/atom-one-dark.json", import.meta.url),
		"utf8",
	),
) as { name: string; colors: Record<string, string> };

test("renders the managed Pi appearance settings and clears removed plugin keys", () => {
	const settingsTemplate = new URL(
		"../home/dot_pi/private_agent/modify_settings.json.tmpl",
		import.meta.url,
	);
	const result = spawnSync("python3", [settingsTemplate.pathname], {
		encoding: "utf8",
		input: JSON.stringify({
			subagents: { defaultThinking: "medium" },
			"observational-memory": { showWorkerNotifications: false },
			extensionChangelogVersions: { old: "1.0.0" },
		}),
	});

	assert.equal(result.status, 0, result.stderr);
	const settings = JSON.parse(result.stdout) as {
		theme?: string;
		packages?: string[];
		subagents?: unknown;
		"observational-memory"?: unknown;
		extensionChangelogVersions?: unknown;
	};
	assert.equal(settings.theme, theme.name);
	assert.equal(theme.colors.thinkingHigh, "focus");
	assert.deepEqual(settings.packages, [
		"npm:pi-lens@4.6.2",
		"npm:pi-cursor-sdk@0.5.67",
	]);
	assert.equal(settings.subagents, undefined);
	assert.equal(settings["observational-memory"], undefined);
	assert.equal(settings.extensionChangelogVersions, undefined);
});
