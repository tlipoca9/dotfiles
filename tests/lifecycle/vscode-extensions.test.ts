import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	diffMissingExtensions,
	parseExtensionsJson,
	resolveCodeCli,
	syncVscodeExtensions,
} from "../../lib/lifecycle/src/vscode-extensions.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPT_PATH = path.join(REPO_ROOT, "lib/lifecycle/src/vscode-extensions.ts");

function createFakeCodeCli(
	binPath: string,
	options: {
		installed: string[];
		logPath: string;
		failOnList?: boolean;
		failOnInstallExt?: string;
	},
): void {
	const script = [
		"#!/bin/sh",
		"set -eu",
		`printf '%s\\n' "$*" >> ${JSON.stringify(options.logPath)}`,
		'if [ "${1:-}" = "--list-extensions" ]; then',
		options.failOnList
			? '  echo "list failure" >&2; exit 2'
			: `  printf '%s\\n' ${options.installed.map((s) => JSON.stringify(s)).join(" ") || '""'}`,
		"  exit 0",
		"fi",
		'if [ "${1:-}" = "--install-extension" ]; then',
		options.failOnInstallExt
			? `  if [ "\${2:-}" = ${JSON.stringify(options.failOnInstallExt)} ]; then echo "install failed" >&2; exit 3; fi`
			: "  :",
		'  printf "installed %s\\n" "${2:-}"',
		"  exit 0",
		"fi",
		'echo "unexpected args: $*" >&2',
		"exit 1",
		"",
	].join("\n");
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
}

test("parseExtensionsJson validates strict JSON array of non-empty strings", () => {
	assert.deepEqual(
		parseExtensionsJson('["Catppuccin.catppuccin-vsc", "  esbenp.prettier-vscode  "]'),
		["Catppuccin.catppuccin-vsc", "esbenp.prettier-vscode"],
	);
	assert.deepEqual(parseExtensionsJson("[]"), []);
	assert.throws(() => parseExtensionsJson(""), /empty/);
	assert.throws(() => parseExtensionsJson("{invalid"), /not valid JSON/);
	assert.throws(() => parseExtensionsJson('{"extensions":[]}'), /must be an array/);
	assert.throws(() => parseExtensionsJson('[""]'), /non-empty string/);
	assert.throws(() => parseExtensionsJson("[123]"), /non-empty string/);
});

test("diffMissingExtensions matches installed extensions case-insensitively and deduplicates", () => {
	const diff = diffMissingExtensions(
		[
			"Catppuccin.catppuccin-vsc",
			"dbaeumer.vscode-eslint",
			"DBAEUMER.VSCODE-ESLINT",
			"golang.Go",
		],
		["catppuccin.catppuccin-vsc", "ms-python.python"],
	);
	assert.deepEqual(diff.alreadyInstalled, [
		"Catppuccin.catppuccin-vsc",
		"DBAEUMER.VSCODE-ESLINT",
	]);
	assert.deepEqual(diff.toInstall, ["dbaeumer.vscode-eslint", "golang.Go"]);
});

test("syncVscodeExtensions installs only missing extensions using PATH code CLI", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-vscode-"));
	try {
		const logPath = path.join(tmpRoot, "calls.log");
		const fakeCode = path.join(tmpRoot, "code");
		createFakeCodeCli(fakeCode, {
			installed: ["catppuccin.catppuccin-vsc"],
			logPath,
		});

		const stdoutChunks: string[] = [];
		const result = syncVscodeExtensions({
			declaredExtensions: [
				"Catppuccin.catppuccin-vsc",
				"golang.Go",
				"rust-lang.rust-analyzer",
			],
			env: { PATH: tmpRoot },
			fallbackCliPath: path.join(tmpRoot, "nonexistent-fallback"),
			writeStdout: (text) => stdoutChunks.push(text),
			writeStderr: () => {},
		});

		assert.equal(result.cliPath, fakeCode);
		assert.deepEqual(result.alreadyInstalled, ["Catppuccin.catppuccin-vsc"]);
		assert.deepEqual(result.installed, ["golang.Go", "rust-lang.rust-analyzer"]);
		assert.match(
			stdoutChunks.join(""),
			/VS Code extension Catppuccin\.catppuccin-vsc is already installed/,
		);
		assert.deepEqual(
			readFileSync(logPath, "utf8").trim().split("\n"),
			[
				"--list-extensions",
				"--install-extension golang.Go",
				"--install-extension rust-lang.rust-analyzer",
			],
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("resolveCodeCli falls back to macOS app bundle CLI and fails closed when unavailable", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-vscode-fallback-"));
	try {
		const fallbackPath = path.join(tmpRoot, "fallback-code");
		writeFileSync(fallbackPath, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(fallbackPath, 0o755);

		const resolved = resolveCodeCli({
			env: { PATH: path.join(tmpRoot, "empty-path") },
			fallbackCliPath: fallbackPath,
		});
		assert.equal(resolved, fallbackPath);

		assert.throws(
			() =>
				resolveCodeCli({
					env: { PATH: path.join(tmpRoot, "empty-path") },
					fallbackCliPath: path.join(tmpRoot, "missing-code"),
				}),
			/Visual Studio Code CLI is unavailable/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("syncVscodeExtensions fails closed on --list-extensions or --install-extension errors", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-vscode-err-"));
	try {
		const logPath = path.join(tmpRoot, "calls.log");
		const fakeCode = path.join(tmpRoot, "code");

		createFakeCodeCli(fakeCode, {
			installed: [],
			logPath,
			failOnList: true,
		});
		assert.throws(
			() =>
				syncVscodeExtensions({
					declaredExtensions: ["golang.Go"],
					env: { PATH: tmpRoot },
					fallbackCliPath: path.join(tmpRoot, "none"),
				}),
			/code --list-extensions exited with code 2: list failure/,
		);

		createFakeCodeCli(fakeCode, {
			installed: [],
			logPath,
			failOnInstallExt: "broken.ext",
		});
		assert.throws(
			() =>
				syncVscodeExtensions({
					declaredExtensions: ["broken.ext"],
					env: { PATH: tmpRoot },
					fallbackCliPath: path.join(tmpRoot, "none"),
					writeStdout: () => {},
					writeStderr: () => {},
				}),
			/code --install-extension broken\.ext exited with code 3: install failed/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("vscode-extensions.ts CLI entrypoint consumes JSON from stdin", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-vscode-cli-"));
	try {
		const logPath = path.join(tmpRoot, "calls.log");
		const fakeCode = path.join(tmpRoot, "code");
		createFakeCodeCli(fakeCode, {
			installed: ["Catppuccin.catppuccin-vsc"],
			logPath,
		});

		const res = spawnSync(process.execPath, [SCRIPT_PATH], {
			input: JSON.stringify(["Catppuccin.catppuccin-vsc", "ms-vscode.makefile-tools"]),
			encoding: "utf8",
			env: { PATH: `${tmpRoot}:/usr/bin:/bin` },
		});
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /Catppuccin\.catppuccin-vsc is already installed/);
		assert.deepEqual(
			readFileSync(logPath, "utf8").trim().split("\n"),
			["--list-extensions", "--install-extension ms-vscode.makefile-tools"],
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});
