import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function runPiSettingsTrampoline(homeDir: string, existingJson: string): string {
	const templateBytes = readFileSync(
		path.join(REPO_ROOT, "home/dot_pi/private_agent/modify_settings.json.tmpl"),
	);
	const overrideData = JSON.stringify({
		work: false,
		chezmoi: {
			os: "darwin",
			homeDir,
			workingTree: REPO_ROOT,
		},
	});
	const rendered = spawnSync(
		"chezmoi",
		[
			"--config",
			path.join(homeDir, ".config/chezmoi/chezmoi.toml"),
			"--source",
			REPO_ROOT,
			"execute-template",
			"--override-data",
			overrideData,
		],
		{
			input: templateBytes,
			encoding: "utf8",
		},
	);
	assert.equal(rendered.status, 0, rendered.stderr);

	const scriptDir = mkdtempSync(path.join(os.tmpdir(), "dotfiles-pi-settings-"));
	try {
		const scriptPath = path.join(scriptDir, "modify-settings.sh");
		writeFileSync(scriptPath, rendered.stdout, "utf8");
		chmodSync(scriptPath, 0o700);
		const result = spawnSync(scriptPath, [], {
			input: existingJson,
			encoding: "utf8",
			env: { ...process.env, HOME: homeDir },
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	} finally {
		rmSync(scriptDir, { recursive: true, force: true });
	}
}

test("Pi settings trampoline merges managed defaults, omits retired pi-lens, and gates local cursor SDK on disk presence", () => {
	const coldHome = mkdtempSync(path.join(os.tmpdir(), "dotfiles-pi-cold-"));
	const warmHome = mkdtempSync(path.join(os.tmpdir(), "dotfiles-pi-warm-"));
	try {
		const localSdkPath = path.join(
			warmHome,
			"code/github.com/tlipoca9/pi-cursor-sdk",
		);
		mkdirSync(localSdkPath, { recursive: true });

		const existingInput = JSON.stringify({
			lastChangelogVersion: "1.10.0",
			packages: [{ source: "npm:pi-lens@4.6.2" }],
		});

		const coldOut = runPiSettingsTrampoline(coldHome, existingInput);
		assert.equal(runPiSettingsTrampoline(coldHome, coldOut), coldOut);
		const coldSettings = JSON.parse(coldOut) as {
			lastChangelogVersion?: string;
			defaultProvider?: string;
			defaultModel?: string;
			defaultThinkingLevel?: string;
			enableInstallTelemetry?: boolean;
			packages?: unknown[];
		};
		assert.equal(coldSettings.lastChangelogVersion, "1.10.0");
		assert.equal(coldSettings.defaultProvider, "openai-codex");
		assert.equal(coldSettings.defaultModel, "gpt-5.6-sol");
		assert.equal(coldSettings.defaultThinkingLevel, "high");
		assert.equal(coldSettings.enableInstallTelemetry, false);
		assert.deepEqual(coldSettings.packages, []);

		const warmOut = runPiSettingsTrampoline(warmHome, existingInput);
		assert.equal(runPiSettingsTrampoline(warmHome, warmOut), warmOut);
		const warmSettings = JSON.parse(warmOut) as { packages?: unknown[] };
		assert.deepEqual(warmSettings.packages, [localSdkPath]);

		assert.equal(
			existsSync(
				path.join(REPO_ROOT, "home/dot_pi/private_agent/themes/atom-one-dark.json"),
			),
			false,
		);
	} finally {
		rmSync(coldHome, { recursive: true, force: true });
		rmSync(warmHome, { recursive: true, force: true });
	}
});
