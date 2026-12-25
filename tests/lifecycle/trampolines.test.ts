import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function sha256File(relPath: string): string {
	const content = readFileSync(path.join(REPO_ROOT, relPath));
	return createHash("sha256").update(content).digest("hex");
}

function renderTrampoline(relPath: string): string {
	const template = readFileSync(path.join(REPO_ROOT, relPath));
	const overrideData = JSON.stringify({
		chezmoi: {
			os: "darwin",
			homeDir: "/mock/home",
			destDir: "/mock/home",
			workingTree: REPO_ROOT,
		},
	});
	const res = spawnSync(
		"chezmoi",
		[
			"--source",
			REPO_ROOT,
			"execute-template",
			"--override-data",
			overrideData,
		],
		{ input: template, encoding: "utf8" },
	);
	assert.equal(
		res.status,
		0,
		`chezmoi execute-template failed for ${relPath}: ${res.stderr}`,
	);
	return res.stdout;
}

function assertValidPosixShell(script: string, label: string): void {
	const check = spawnSync("/bin/sh", ["-n"], {
		input: script,
		encoding: "utf8",
	});
	assert.equal(
		check.status,
		0,
		`sh -n failed for ${label}: ${check.stderr}`,
	);
}

test("all four run_onchange_after_*.sh.tmpl trampolines render cleanly, pass sh -n, and hash their TS sources and manifests", () => {
	const cases: Array<{
		template: string;
		scriptPath: string;
		hashedFiles: string[];
		extraAssertions: (rendered: string) => void;
	}> = [
		{
			template: "home/.chezmoiscripts/run_onchange_after_20-build-zsh-plugins.sh.tmpl",
			scriptPath: "lib/lifecycle/src/zsh-plugins.ts",
			hashedFiles: [
				"home/dot_zsh_plugins_pre.txt",
				"home/dot_zsh_plugins_post.txt",
				"lib/lifecycle/src/zsh-plugins.ts",
				"lib/lifecycle/src/common.ts",
			],
			extraAssertions: (rendered) => {
				assert.match(rendered, /--pre/);
				assert.match(rendered, /--post/);
				assert.match(rendered, /--home-dir/);
			},
		},
		{
			template: "home/.chezmoiscripts/run_onchange_after_30-install-vscode-extensions.sh.tmpl",
			scriptPath: "lib/lifecycle/src/vscode-extensions.ts",
			hashedFiles: [
				"home/.chezmoidata/vscode.toml",
				"lib/lifecycle/src/vscode-extensions.ts",
				"lib/lifecycle/src/common.ts",
			],
			extraAssertions: (rendered) => {
				assert.match(rendered, /\["Catppuccin\.catppuccin-vsc"\]/);
			},
		},
		{
			template: "home/.chezmoiscripts/run_onchange_after_40-install-pi-extensions.sh.tmpl",
			scriptPath: "lib/lifecycle/src/pi-extensions.ts",
			hashedFiles: [
				"lib/projector/src/pi-settings.ts",
				"lib/lifecycle/src/pi-extensions.ts",
				"lib/lifecycle/src/common.ts",
			],
			extraAssertions: () => {},
		},
		{
			template: "home/.chezmoiscripts/run_onchange_after_90-verify-ssh.sh.tmpl",
			scriptPath: "lib/lifecycle/src/verify-ssh.ts",
			hashedFiles: [
				"home/private_dot_ssh/encrypted_private_id_ed25519.age",
				"home/private_dot_ssh/id_ed25519.pub",
				"lib/lifecycle/src/verify-ssh.ts",
				"lib/lifecycle/src/common.ts",
			],
			extraAssertions: (rendered) => {
				assert.match(rendered, /--home-dir/);
			},
		},
	];

	for (const item of cases) {
		const rendered = renderTrampoline(item.template);
		assertValidPosixShell(rendered, item.template);
		assert.match(
			rendered,
			/PATH="\/opt\/homebrew\/bin:\/usr\/local\/bin:\$PATH"/,
			`${item.template} must prepend Homebrew PATH`,
		);
		assert.ok(
			rendered.includes(path.join(REPO_ROOT, item.scriptPath)),
			`${item.template} must invoke ${item.scriptPath}`,
		);
		for (const file of item.hashedFiles) {
			const expectedHash = sha256File(file);
			assert.ok(
				rendered.includes(expectedHash),
				`${item.template} must include sha256 of ${file} (${expectedHash})`,
			);
		}
		item.extraAssertions(rendered);
	}
});
