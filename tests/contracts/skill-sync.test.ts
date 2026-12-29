import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const HOME_DIR = path.join(REPO_ROOT, "home");
const ROUTER_SYNC_SCRIPT = path.join(
	HOME_DIR,
	"dot_agents/exact_scripts/executable_sync-router-skill.ts",
);
const VENDOR_SYNC_SCRIPT = path.join(HOME_DIR, "dot_agents/vendor/executable_sync.ts");
const VENDOR_HOOK_TEMPLATE = path.join(
	HOME_DIR,
	".chezmoiscripts/run_onchange_after_50-sync-agent-vendor.sh.tmpl",
);

const ROUTER_SKILLS = [
	"context-local-env",
	"guide-frontend",
	"guide-git",
	"guide-golang",
	"guide-python",
	"tool-wecom",
] as const;

interface ExecResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

function runNode(scriptPath: string, args: readonly string[], cwd?: string): ExecResult {
	const result = spawnSync(process.execPath, [scriptPath, ...args], {
		cwd,
		encoding: "utf8",
	});
	if (result.error) {
		throw result.error;
	}
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function runGit(args: readonly string[], cwd: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test Author",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test Author",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.error) {
		throw result.error;
	}
	assert.equal(
		result.status,
		0,
		`git ${args.join(" ")} failed: ${(result.stderr ?? "").trim()}`,
	);
	return (result.stdout ?? "").trim();
}

function withTempDir(prefix: string, fn: (tmpDir: string) => void): void {
	const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	try {
		fn(tmpDir);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function initLocalRepo(repoDir: string, files: Record<string, string>): string {
	fs.mkdirSync(repoDir, { recursive: true });
	runGit(["init", "-q", "-b", "main"], repoDir);
	for (const [relPath, content] of Object.entries(files)) {
		const full = path.join(repoDir, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	runGit(["add", "."], repoDir);
	runGit(["commit", "-q", "-m", "initial"], repoDir);
	return runGit(["rev-parse", "HEAD"], repoDir);
}

test("sync-router-skill.ts --lint exits 0 for all 6 real router skills", () => {
	for (const skill of ROUTER_SKILLS) {
		const skillDir = path.join(HOME_DIR, "dot_agents/skills", skill);
		const res = runNode(ROUTER_SYNC_SCRIPT, [skillDir, "--lint"]);
		assert.equal(
			res.status,
			0,
			`${skill} --lint failed (exit ${res.status}): ${res.stderr}`,
		);
	}

	// Verify omitting [skill-dir] defaults to process.cwd().
	const cwdSkillDir = path.join(HOME_DIR, "dot_agents/skills", "guide-frontend");
	const cwdRes = runNode(ROUTER_SYNC_SCRIPT, ["--lint"], cwdSkillDir);
	assert.equal(
		cwdRes.status,
		0,
		`cwd --lint failed (exit ${cwdRes.status}): ${cwdRes.stderr}`,
	);
});

test("sync-router-skill.ts --lint returns exit code 2 on routing table mismatch", () => {
	withTempDir("router-lint-mismatch-", (tmpDir) => {
		const skillDir = path.join(tmpDir, "demo-router");
		fs.mkdirSync(path.join(skillDir, "references", "alpha"), { recursive: true });
		fs.writeFileSync(
			path.join(skillDir, "sources.json"),
			JSON.stringify({ sources: [], local: ["alpha"] }, null, 2),
			"utf8",
		);
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			[
				"---",
				"name: demo-router",
				"description: Demo router skill for lint test.",
				"---",
				"",
				"| Sub-skill | Trigger |",
				"|---|---|",
				"| [`stale`](references/stale/INSTRUCTIONS.md) | Stale entry |",
				"",
			].join("\n"),
			"utf8",
		);

		const res = runNode(ROUTER_SYNC_SCRIPT, [skillDir, "--lint"]);
		assert.equal(res.status, 2);
		assert.match(res.stderr, /missing route: references\/alpha\/INSTRUCTIONS\.md/);
		assert.match(res.stderr, /stale route: references\/stale\/INSTRUCTIONS\.md/);
	});
});

test("sync-router-skill.ts CLI help and fail-closed invalid arguments", () => {
	const help = runNode(ROUTER_SYNC_SCRIPT, ["--help"]);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /Usage: node sync-router-skill\.ts/);

	const mutual = runNode(ROUTER_SYNC_SCRIPT, ["--check", "--lint"]);
	assert.equal(mutual.status, 3);
	assert.match(mutual.stderr, /mutually exclusive/);

	const badFlag = runNode(ROUTER_SYNC_SCRIPT, ["--unknown-flag"]);
	assert.equal(badFlag.status, 3);
	assert.match(badFlag.stderr, /error:/);

	const missingDir = runNode(ROUTER_SYNC_SCRIPT, ["/nonexistent/router-skill-path", "--lint"]);
	assert.equal(missingDir.status, 3);
	assert.match(missingDir.stderr, /skill directory not found/);
});

test("sync-router-skill.ts syncs, rewrites paths, respects skip_dirs and root files, and checks drift locally", () => {
	withTempDir("router-sync-e2e-", (tmpDir) => {
		const upstreamRepo = path.join(tmpDir, "acme", "ui-kit.git");
		initLocalRepo(upstreamRepo, {
			LICENSE: "MIT License\n",
			"skills/design/SKILL.md": [
				"---",
				"name: design",
				"description: Design tokens helper.",
				"---",
				"",
				"Run `<skill-dir>/scripts/tool.sh` or ./scripts/tool.sh.",
				"See [guide](nested/guide.md) and asset assets/logo.svg.",
				"",
			].join("\n"),
			"skills/design/nested/guide.md": [
				"# Guide",
				"Back to [`SKILL.md`](../SKILL.md) and run scripts/tool.sh.",
				"",
			].join("\n"),
			"skills/design/scripts/tool.sh": "#!/bin/sh\necho ok\n",
			"skills/design/assets/logo.svg": "<svg></svg>\n",
			"skills/design/guides/bundled.md": "should be skipped via skip_dirs\n",
			"skills/design/notes": "root file with same name as skip_dirs entry must be kept\n",
			"skills/design/agents/internal.md": "should be skipped via default SKIP_DIRS\n",
			"skills/design/AGENTS.md": "should be skipped via SKIP_FILES\n",
		});

		const routerDir = path.join(tmpDir, "demo-router");
		fs.mkdirSync(path.join(routerDir, "references", "local-note"), { recursive: true });
		fs.writeFileSync(
			path.join(routerDir, "references", "local-note", "INSTRUCTIONS.md"),
			"# Local Note\n",
			"utf8",
		);
		fs.writeFileSync(
			path.join(routerDir, "sources.json"),
			JSON.stringify(
				{
					sources: [
						{
							repo: upstreamRepo,
							ref: "HEAD",
							prefix: true,
							skip_dirs: ["guides", "notes"],
							skills: ["skills/design"],
						},
					],
					local: ["local-note"],
				},
				null,
				2,
			),
			"utf8",
		);
		fs.writeFileSync(
			path.join(routerDir, "SKILL.md"),
			[
				"---",
				"name: demo-router",
				"description: Router over local and vendored demo skills.",
				"---",
				"",
				"| Sub-skill | Trigger |",
				"|---|---|",
				"| [`acme-ui-kit-design`](references/acme-ui-kit-design/INSTRUCTIONS.md) | Design |",
				"| [`local-note`](references/local-note/INSTRUCTIONS.md) | Local |",
				"",
			].join("\n"),
			"utf8",
		);

		const syncRes = runNode(ROUTER_SYNC_SCRIPT, [routerDir]);
		assert.equal(syncRes.status, 0, `sync failed: ${syncRes.stderr}`);

		const vendoredName = "acme-ui-kit-design";
		const entryPath = path.join(routerDir, "references", vendoredName, "INSTRUCTIONS.md");
		const nestedPath = path.join(routerDir, "references", vendoredName, "nested", "guide.md");
		assert.ok(fs.existsSync(entryPath), "INSTRUCTIONS.md missing");
		assert.ok(fs.existsSync(path.join(routerDir, "references", vendoredName, "LICENSE")));
		assert.ok(fs.existsSync(path.join(routerDir, "scripts", vendoredName, "tool.sh")));
		assert.ok(fs.existsSync(path.join(routerDir, "assets", vendoredName, "logo.svg")));
		assert.ok(
			fs.existsSync(path.join(routerDir, "scripts", vendoredName, "notes")),
			"root-level file sharing a name with skip_dirs must not be skipped (len(rel.parts) > 1)",
		);
		assert.equal(
			fs.existsSync(path.join(routerDir, "references", vendoredName, "guides", "bundled.md")),
			false,
			"skip_dirs subdirectory must be excluded",
		);
		assert.equal(
			fs.existsSync(path.join(routerDir, "references", vendoredName, "agents", "internal.md")),
			false,
			"default SKIP_DIRS subdirectory must be excluded",
		);
		assert.equal(
			fs.existsSync(path.join(routerDir, "references", vendoredName, "AGENTS.md")),
			false,
			"SKIP_FILES entry must be excluded",
		);
		assert.ok(
			fs.existsSync(path.join(routerDir, "references", "local-note", "INSTRUCTIONS.md")),
			"local sub-skill must be preserved",
		);

		const entryText = fs.readFileSync(entryPath, "utf8");
		assert.match(entryText, new RegExp(`<skill-dir>/scripts/${vendoredName}/tool\\.sh`));
		assert.match(entryText, new RegExp(`\\.\\./\\.\\./scripts/${vendoredName}/tool\\.sh`));
		assert.match(entryText, new RegExp(`\\.\\./\\.\\./assets/${vendoredName}/logo\\.svg`));

		const nestedText = fs.readFileSync(nestedPath, "utf8");
		assert.match(nestedText, /\[`INSTRUCTIONS\.md`\]\(\.\.\/INSTRUCTIONS\.md\)/);
		assert.match(nestedText, new RegExp(`<skill-dir>/scripts/${vendoredName}/tool\\.sh`));

		// --check exits 0 when locked commit matches HEAD.
		const checkOk = runNode(ROUTER_SYNC_SCRIPT, [routerDir, "--check"]);
		assert.equal(checkOk.status, 0, checkOk.stderr);

		// Advance upstream commit -> --check exits 1.
		fs.writeFileSync(path.join(upstreamRepo, "skills/design/scripts/tool.sh"), "#!/bin/sh\necho v2\n", "utf8");
		runGit(["add", "."], upstreamRepo);
		runGit(["commit", "-q", "-m", "v2"], upstreamRepo);

		const checkBehind = runNode(ROUTER_SYNC_SCRIPT, [routerDir, "--check"]);
		assert.equal(checkBehind.status, 1);
	});
});

test("vendor/executable_sync.ts CLI help, fail-closed args, and zero-network locked idempotency", () => {
	const help = runNode(VENDOR_SYNC_SCRIPT, ["--help"]);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /Usage: node sync\.ts/);

	const mutual = runNode(VENDOR_SYNC_SCRIPT, ["--check", "--locked"]);
	assert.equal(mutual.status, 3);
	assert.match(mutual.stderr, /mutually exclusive/);

	const badFlag = runNode(VENDOR_SYNC_SCRIPT, ["--nonexistent"]);
	assert.equal(badFlag.status, 3);
	assert.match(badFlag.stderr, /error:/);

	const extraPositional = runNode(VENDOR_SYNC_SCRIPT, ["unexpected-arg"]);
	assert.equal(extraPositional.status, 3);
	assert.match(extraPositional.stderr, /error:/);

	withTempDir("vendor-locked-idempotent-", (tmpDir) => {
		const localScript = path.join(tmpDir, "sync.ts");
		fs.copyFileSync(VENDOR_SYNC_SCRIPT, localScript);

		const pinnedCommit = "1111111111111111111111111111111111111111";
		fs.writeFileSync(
			path.join(tmpDir, "sources.json"),
			JSON.stringify(
				{
					packs: [
						{
							name: "offline-pack",
							repo: "https://example.invalid/never-fetched.git",
							ref: "HEAD",
							skills: ["alpha"],
						},
					],
				},
				null,
				2,
			),
			"utf8",
		);
		fs.writeFileSync(
			path.join(tmpDir, "upstream.lock.json"),
			JSON.stringify(
				{
					packs: [
						{
							name: "offline-pack",
							repo: "https://example.invalid/never-fetched.git",
							ref: "HEAD",
							commit: pinnedCommit,
							committed_at: "2026-01-01T00:00:00Z",
							skills: [{ name: "alpha", path: "alpha" }],
						},
					],
				},
				null,
				2,
			),
			"utf8",
		);
		fs.mkdirSync(path.join(tmpDir, "offline-pack", "references", "alpha"), { recursive: true });
		fs.writeFileSync(path.join(tmpDir, "offline-pack", ".synced-commit"), `${pinnedCommit}\n`, "utf8");

		const res = runNode(localScript, ["--locked"]);
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /\[offline-pack\] locked commit already synced \(1111111111\)/);

		const unknownPack = runNode(localScript, ["--locked", "--pack", "does-not-exist"]);
		assert.equal(unknownPack.status, 3);
		assert.match(unknownPack.stderr, /unknown pack: does-not-exist/);
	});
});

test("vendor/executable_sync.ts supports manifest, skillsDir, and skills modes against local repos", () => {
	withTempDir("vendor-local-e2e-", (tmpDir) => {
		const vendorDir = path.join(tmpDir, "vendor");
		fs.mkdirSync(vendorDir, { recursive: true });
		const localScript = path.join(vendorDir, "sync.ts");
		fs.copyFileSync(VENDOR_SYNC_SCRIPT, localScript);

		const manifestRepo = path.join(tmpDir, "manifest-repo");
		const commit1 = initLocalRepo(manifestRepo, {
			LICENSE: "Apache-2.0\n",
			".claude-plugin/plugin.json": JSON.stringify({ skills: ["skills/one"] }),
			"skills/one/SKILL.md": "# One\n",
			"skills/one/AGENTS.md": "skip me\n",
		});

		const dirRepo = path.join(tmpDir, "dir-repo");
		initLocalRepo(dirRepo, {
			"pack/skills/beta/SKILL.md": "# Beta\n",
			"pack/skills/alpha/SKILL.md": "# Alpha\n",
			"pack/skills/not-a-skill/README.md": "ignored\n",
		});

		const explicitRepo = path.join(tmpDir, "explicit-repo");
		initLocalRepo(explicitRepo, {
			"tool-a/SKILL.md": "# Tool A\n",
			"tool-a/sub/extra.txt": "extra\n",
		});

		fs.writeFileSync(
			path.join(vendorDir, "sources.json"),
			JSON.stringify(
				{
					packs: [
						{ name: "mpack", repo: manifestRepo, ref: "HEAD", manifest: ".claude-plugin/plugin.json" },
						{ name: "dpack", repo: dirRepo, ref: "HEAD", skillsDir: "pack/skills" },
						{ name: "epack", repo: explicitRepo, ref: "HEAD", skills: ["tool-a"] },
					],
				},
				null,
				2,
			),
			"utf8",
		);

		const syncRes = runNode(localScript, []);
		assert.equal(syncRes.status, 0, syncRes.stderr);

		assert.ok(fs.existsSync(path.join(vendorDir, "mpack/references/one/INSTRUCTIONS.md")));
		assert.ok(fs.existsSync(path.join(vendorDir, "mpack/references/one/LICENSE")));
		assert.equal(fs.existsSync(path.join(vendorDir, "mpack/references/one/AGENTS.md")), false);
		assert.equal(
			fs.readFileSync(path.join(vendorDir, "mpack/.synced-commit"), "utf8").trim(),
			commit1,
		);
		assert.ok(fs.existsSync(path.join(vendorDir, "dpack/references/alpha/INSTRUCTIONS.md")));
		assert.ok(fs.existsSync(path.join(vendorDir, "dpack/references/beta/INSTRUCTIONS.md")));
		assert.equal(fs.existsSync(path.join(vendorDir, "dpack/references/not-a-skill")), false);
		assert.ok(fs.existsSync(path.join(vendorDir, "epack/references/tool-a/INSTRUCTIONS.md")));
		assert.ok(fs.existsSync(path.join(vendorDir, "epack/references/tool-a/sub/extra.txt")));

		const checkOk = runNode(localScript, ["--check"]);
		assert.equal(checkOk.status, 0, checkOk.stderr);

		// Wipe mpack references and marker, advance upstream, and verify --locked restores commit1.
		fs.writeFileSync(path.join(manifestRepo, "skills/one/SKILL.md"), "# One v2\n", "utf8");
		runGit(["add", "."], manifestRepo);
		runGit(["commit", "-q", "-m", "v2"], manifestRepo);

		const checkAhead = runNode(localScript, ["--check", "--pack", "mpack"]);
		assert.equal(checkAhead.status, 1);

		fs.rmSync(path.join(vendorDir, "mpack"), { recursive: true, force: true });
		const lockedRes = runNode(localScript, ["--locked", "--pack", "mpack"]);
		assert.equal(lockedRes.status, 0, lockedRes.stderr);
		assert.equal(
			fs.readFileSync(path.join(vendorDir, "mpack/references/one/INSTRUCTIONS.md"), "utf8"),
			"# One\n",
		);
		assert.equal(
			fs.readFileSync(path.join(vendorDir, "mpack/.synced-commit"), "utf8").trim(),
			commit1,
		);
	});
});

test("run_onchange_after_50-sync-agent-vendor.sh.tmpl renders cleanly and passes sh -n", () => {
	const templateSource = fs.readFileSync(VENDOR_HOOK_TEMPLATE, "utf8");
	const rendered = spawnSync(
		"chezmoi",
		["execute-template", "--source", REPO_ROOT],
		{
			input: templateSource,
			encoding: "utf8",
		},
	);
	if (rendered.error) {
		throw rendered.error;
	}
	assert.equal(
		rendered.status,
		0,
		`chezmoi execute-template failed: ${(rendered.stderr ?? "").trim()}`,
	);

	const script = rendered.stdout ?? "";
	assert.match(script, /# Managed vendor manifest checksum: [0-9a-f]{64}/);
	assert.match(script, /# Managed vendor lock checksum: [0-9a-f]{64}/);
	assert.match(script, /# Managed vendor sync script checksum: [0-9a-f]{64}/);
	assert.match(
		script,
		/export PATH="\/opt\/homebrew\/bin:\/usr\/local\/bin:\$\{PATH:-\/usr\/bin:\/bin\}"/,
	);
	assert.match(script, /exec node "\$HOME\/\.agents\/vendor\/sync\.ts" --locked/);
	assert.doesNotMatch(script, /\buv\b/);

	const syntax = spawnSync("sh", ["-n"], {
		input: script,
		encoding: "utf8",
	});
	if (syntax.error) {
		throw syntax.error;
	}
	assert.equal(
		syntax.status,
		0,
		`sh -n failed: ${(syntax.stderr ?? "").trim()}`,
	);
});
