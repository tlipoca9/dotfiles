import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildZshPlugins, parseZshPluginsArgs } from "../../lib/lifecycle/src/zsh-plugins.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPT_PATH = path.join(REPO_ROOT, "lib/lifecycle/src/zsh-plugins.ts");

function createFakeAntidote(dir: string): string {
	const scriptPath = path.join(dir, "antidote.zsh");
	writeFileSync(
		scriptPath,
		[
			"antidote() {",
			'  if [[ "$1" != "bundle" ]]; then',
			'    print -ru2 -- "unexpected antidote subcommand: $1"',
			"    return 1",
			"  fi",
			'  if [[ "${ANTIDOTE_CONFIG:-}" != "/dev/null" ]]; then',
			'    print -ru2 -- "ANTIDOTE_CONFIG must be /dev/null"',
			"    return 1",
			"  fi",
			'  if [[ -z "${ANTIDOTE_HOME:-}" ]]; then',
			'    print -ru2 -- "ANTIDOTE_HOME must be set"',
			"    return 1",
			"  fi",
			"  local line",
			"  while IFS= read -r line; do",
			'    if [[ "$line" == "FAIL_BUNDLE" ]]; then',
			'      print -ru2 -- "simulated antidote compilation failure"',
			"      return 42",
			"    fi",
			'    print -r -- "# compiled:${ANTIDOTE_HOME}:${line}"',
			"  done",
			"}",
			"",
		].join("\n"),
		"utf8",
	);
	chmodSync(scriptPath, 0o644);
	return scriptPath;
}

test("parseZshPluginsArgs validates required flags and rejects duplicates or unknown flags", () => {
	const parsed = parseZshPluginsArgs([
		"--pre",
		"/tmp/pre.txt",
		"--post=/tmp/post.txt",
		"--home-dir",
		"/tmp/home",
		"--antidote-script=/tmp/antidote.zsh",
	]);
	assert.equal(parsed.preManifestPath, "/tmp/pre.txt");
	assert.equal(parsed.postManifestPath, "/tmp/post.txt");
	assert.equal(parsed.homeDir, "/tmp/home");
	assert.equal(parsed.antidoteScript, "/tmp/antidote.zsh");

	assert.throws(() => parseZshPluginsArgs(["--pre", "/tmp/pre.txt"]), /Both --pre and --post/);
	assert.throws(
		() => parseZshPluginsArgs(["--pre", "/a", "--pre", "/b", "--post", "/c"]),
		/Duplicate --pre/,
	);
	assert.throws(
		() => parseZshPluginsArgs(["--pre", "/a", "--post", "/b", "--bogus"]),
		/Unknown CLI argument/,
	);
});

test("buildZshPlugins publishes generations atomically with 0700/0600 modes and swaps current symlink", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-zsh-plugins-"));
	try {
		const fakeHome = path.join(tmpRoot, "home");
		const antidoteScript = createFakeAntidote(tmpRoot);
		const preManifest = path.join(tmpRoot, "pre.txt");
		const postManifest = path.join(tmpRoot, "post.txt");
		writeFileSync(preManifest, "org/pre-plugin-v1\n", "utf8");
		writeFileSync(postManifest, "org/post-plugin-v1\n", "utf8");

		const first = buildZshPlugins({
			preManifestPath: preManifest,
			postManifestPath: postManifest,
			homeDir: fakeHome,
			antidoteScript,
			env: { PATH: process.env.PATH },
		});

		const bundleRoot = path.join(fakeHome, ".cache/zsh/antidote");
		assert.equal(lstatSync(first.currentLink).isSymbolicLink(), true);
		assert.equal(readlinkSync(first.currentLink), `generations/${first.generationId}`);
		assert.equal(statSync(first.generationDir).mode & 0o777, 0o700);
		assert.equal(statSync(first.preBundlePath).mode & 0o777, 0o600);
		assert.equal(statSync(first.postBundlePath).mode & 0o777, 0o600);

		const expectedAntidoteHome = path.join(fakeHome, ".cache/antidote");
		assert.equal(
			readFileSync(first.preBundlePath, "utf8"),
			`# compiled:${expectedAntidoteHome}:org/pre-plugin-v1\n`,
		);
		assert.equal(
			readFileSync(first.postBundlePath, "utf8"),
			`# compiled:${expectedAntidoteHome}:org/post-plugin-v1\n`,
		);

		// Second build must atomically replace `current` without nesting links inside generation 1.
		writeFileSync(preManifest, "org/pre-plugin-v2\n", "utf8");
		writeFileSync(postManifest, "org/post-plugin-v2\n", "utf8");

		const second = buildZshPlugins({
			preManifestPath: preManifest,
			postManifestPath: postManifest,
			homeDir: fakeHome,
			antidoteScript,
			env: { PATH: process.env.PATH },
		});

		assert.notEqual(second.generationId, first.generationId);
		assert.equal(readlinkSync(second.currentLink), `generations/${second.generationId}`);
		assert.equal(
			readFileSync(path.join(second.currentLink, "pre.zsh"), "utf8"),
			`# compiled:${expectedAntidoteHome}:org/pre-plugin-v2\n`,
		);
		assert.deepEqual(readdirSync(first.generationDir).sort(), ["post.zsh", "pre.zsh"]);
		assert.deepEqual(
			readdirSync(bundleRoot).filter((name) => name.startsWith(".")),
			[],
			"no leftover staging or temp symlink entries should remain",
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("buildZshPlugins cleans staging dir and preserves current generation when post bundle fails", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-zsh-fail-"));
	try {
		const cacheHome = path.join(tmpRoot, "xdg-cache");
		const antidoteScript = createFakeAntidote(tmpRoot);
		const preManifest = path.join(tmpRoot, "pre.txt");
		const postManifest = path.join(tmpRoot, "post.txt");
		writeFileSync(preManifest, "org/pre-good\n", "utf8");
		writeFileSync(postManifest, "org/post-good\n", "utf8");

		const baseline = buildZshPlugins({
			preManifestPath: preManifest,
			postManifestPath: postManifest,
			cacheHome,
			antidoteScript,
			env: { PATH: process.env.PATH },
		});

		writeFileSync(postManifest, "FAIL_BUNDLE\n", "utf8");
		assert.throws(
			() =>
				buildZshPlugins({
					preManifestPath: preManifest,
					postManifestPath: postManifest,
					cacheHome,
					antidoteScript,
					env: { PATH: process.env.PATH },
				}),
			/cannot build the post Antidote bundle.*simulated antidote compilation failure/,
		);

		const bundleRoot = path.join(cacheHome, "zsh/antidote");
		assert.equal(
			readlinkSync(path.join(bundleRoot, "current")),
			`generations/${baseline.generationId}`,
			"existing current symlink must stay intact on failed build",
		);
		assert.deepEqual(
			readdirSync(bundleRoot).filter((name) => name.startsWith(".")),
			[],
			"staging directory must be removed on failure",
		);
		assert.deepEqual(
			readdirSync(path.join(bundleRoot, "generations")),
			[baseline.generationId],
			"failed generation must not be published into generations/",
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("buildZshPlugins resolves antidote.zsh via brew --prefix antidote and fails closed when brew fails", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-zsh-brew-"));
	try {
		const fakeBin = path.join(tmpRoot, "bin");
		const fakeHome = path.join(tmpRoot, "home");
		const fakePrefix = path.join(tmpRoot, "opt/antidote");
		const antidoteDir = path.join(fakePrefix, "share/antidote");
		mkdirSync(fakeBin, { recursive: true });
		mkdirSync(antidoteDir, { recursive: true });
		createFakeAntidote(antidoteDir);

		const preManifest = path.join(tmpRoot, "pre.txt");
		const postManifest = path.join(tmpRoot, "post.txt");
		writeFileSync(preManifest, "org/brew-pre\n", "utf8");
		writeFileSync(postManifest, "org/brew-post\n", "utf8");

		const fakeBrew = path.join(fakeBin, "brew");
		writeFileSync(
			fakeBrew,
			[
				"#!/bin/sh",
				"set -eu",
				'[ "${HOMEBREW_NO_AUTO_UPDATE:-}" = "1" ] || exit 11',
				'[ "${HOMEBREW_NO_INSTALL_CLEANUP:-}" = "1" ] || exit 12',
				'[ "${1:-}" = "--prefix" ] && [ "${2:-}" = "antidote" ] || exit 13',
				`printf '%s\\n' ${JSON.stringify(fakePrefix)}`,
				"",
			].join("\n"),
			"utf8",
		);
		chmodSync(fakeBrew, 0o755);

		const result = buildZshPlugins({
			preManifestPath: preManifest,
			postManifestPath: postManifest,
			homeDir: fakeHome,
			env: { PATH: fakeBin },
		});
		assert.match(readFileSync(result.preBundlePath, "utf8"), /org\/brew-pre/);
		assert.match(readFileSync(result.postBundlePath, "utf8"), /org\/brew-post/);

		writeFileSync(fakeBrew, '#!/bin/sh\necho "formula not installed" >&2\nexit 1\n', "utf8");
		chmodSync(fakeBrew, 0o755);
		assert.throws(
			() =>
				buildZshPlugins({
					preManifestPath: preManifest,
					postManifestPath: postManifest,
					homeDir: fakeHome,
					env: { PATH: fakeBin },
				}),
			/brew --prefix antidote exited with code 1: formula not installed/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("buildZshPlugins fails closed when brew or antidote entrypoint is missing", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-zsh-missing-"));
	try {
		const preManifest = path.join(tmpRoot, "pre.txt");
		const postManifest = path.join(tmpRoot, "post.txt");
		writeFileSync(preManifest, "org/pre\n", "utf8");
		writeFileSync(postManifest, "org/post\n", "utf8");

		assert.throws(
			() =>
				buildZshPlugins({
					preManifestPath: preManifest,
					postManifestPath: postManifest,
					homeDir: tmpRoot,
					env: { PATH: tmpRoot },
				}),
			/Homebrew is unavailable/,
		);

		assert.throws(
			() =>
				buildZshPlugins({
					preManifestPath: preManifest,
					postManifestPath: postManifest,
					homeDir: tmpRoot,
					antidoteScript: path.join(tmpRoot, "missing-antidote.zsh"),
					env: { PATH: process.env.PATH },
				}),
			/Antidote entrypoint is unavailable/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("zsh-plugins.ts CLI entrypoint runs end-to-end", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-zsh-cli-"));
	try {
		const fakeHome = path.join(tmpRoot, "home");
		const antidoteScript = createFakeAntidote(tmpRoot);
		const preManifest = path.join(tmpRoot, "pre.txt");
		const postManifest = path.join(tmpRoot, "post.txt");
		writeFileSync(preManifest, "org/cli-pre\n", "utf8");
		writeFileSync(postManifest, "org/cli-post\n", "utf8");

		const res = spawnSync(
			process.execPath,
			[
				SCRIPT_PATH,
				"--pre",
				preManifest,
				"--post",
				postManifest,
				"--home-dir",
				fakeHome,
				"--antidote-script",
				antidoteScript,
			],
			{ encoding: "utf8", env: { PATH: process.env.PATH, HOME: fakeHome } },
		);
		assert.equal(res.status, 0, res.stderr);
		const currentPre = path.join(fakeHome, ".cache/zsh/antidote/current/pre.zsh");
		assert.match(readFileSync(currentPre, "utf8"), /org\/cli-pre/);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});
