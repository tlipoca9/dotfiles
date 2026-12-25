import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOME_DIR = path.join(REPO_ROOT, "home");
const MOCK_HOME = "/mock/home";

const BUDGETS = {
	globalAgentsMaxLines: 25,
	globalAgentsMaxChars: 1_200,
	autoSkillDescMaxChars: 240,
	manualSkillDescMaxChars: 120,
} as const;

function walkMarkdownFiles(rootDir: string): string[] {
	const files: string[] = [];
	const visit = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				visit(full);
			} else if (entry.isFile() && entry.name.endsWith(".md")) {
				files.push(full);
			}
		}
	};
	if (existsSync(rootDir)) visit(rootDir);
	return files.sort();
}

function collectSelfAuthoredSkillMarkdownFiles(): string[] {
	const skillsRoot = path.join(HOME_DIR, "dot_agents/skills");
	const externalTomlPath = existsSync(path.join(skillsRoot, ".chezmoiexternal.toml.tmpl"))
		? path.join(skillsRoot, ".chezmoiexternal.toml.tmpl")
		: path.join(skillsRoot, ".chezmoiexternal.toml");
	const externalSkills = new Set<string>();
	if (existsSync(externalTomlPath)) {
		const raw = readFileSync(externalTomlPath, "utf8");
		for (const m of raw.matchAll(/^\[["']([^"']+)["']\]/gm)) {
			externalSkills.add(m[1]);
		}
	}

	const files: string[] = [];
	for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory() || externalSkills.has(entry.name)) continue;
		const skillDir = path.join(skillsRoot, entry.name);
		const skillMd = path.join(skillDir, "SKILL.md");
		if (existsSync(skillMd)) files.push(skillMd);

		const sourcesPath = path.join(skillDir, "sources.json");
		const refsDir = path.join(skillDir, "references");
		if (!existsSync(refsDir)) continue;
		if (!existsSync(sourcesPath)) {
			files.push(...walkMarkdownFiles(refsDir));
			continue;
		}
		const sources = JSON.parse(readFileSync(sourcesPath, "utf8")) as {
			local?: string[] | Record<string, unknown>;
		};
		const localNames = Array.isArray(sources.local)
			? sources.local
			: Object.keys(sources.local ?? {});
		for (const localName of localNames) {
			files.push(...walkMarkdownFiles(path.join(refsDir, localName)));
		}
	}
	return files.sort();
}

function renderTemplate(
	relPath: string,
	options: {
		os?: string;
		homeDir?: string;
		extraData?: Record<string, unknown>;
		init?: boolean;
		env?: NodeJS.ProcessEnv;
	} = {},
): string {
	const result = tryRenderTemplate(relPath, options);
	assert.equal(
		result.status,
		0,
		`chezmoi execute-template failed for ${relPath}: ${result.stderr}`,
	);
	return result.stdout;
}

function tryRenderTemplate(
	relPath: string,
	options: {
		os?: string;
		homeDir?: string;
		extraData?: Record<string, unknown>;
		init?: boolean;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	const homeDir = options.homeDir ?? MOCK_HOME;
	const templateBytes = readFileSync(path.join(REPO_ROOT, relPath));
	const overrideData = JSON.stringify({
		...options.extraData,
		chezmoi: {
			os: options.os ?? "darwin",
			homeDir,
			workingTree: REPO_ROOT,
		},
	});
	const args = [
		"--config",
		path.join(homeDir, ".config/chezmoi/chezmoi.toml"),
		"--source",
		REPO_ROOT,
		"execute-template",
	];
	if (options.init) args.push("--init");
	args.push("--override-data", overrideData);
	return spawnSync("chezmoi", args, {
		input: templateBytes,
		encoding: "utf8",
		env: options.env ?? process.env,
	});
}

function parseSkillFrontmatter(text: string): {
	name: string;
	description: string;
	disableModelInvocation: boolean;
} {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	assert.ok(match, "SKILL.md must begin with YAML frontmatter");
	const fm = match[1];
	const nameMatch = fm.match(/^name:\s*(.+)$/m);
	const descMatch = fm.match(/^description:\s*(.+)$/m);
	assert.ok(nameMatch, "SKILL.md frontmatter missing name");
	assert.ok(descMatch, "SKILL.md frontmatter missing description");
	const unquote = (raw: string) => raw.trim().replace(/^["']|["']$/g, "");
	return {
		name: unquote(nameMatch[1]),
		description: unquote(descMatch[1]),
		disableModelInvocation: /^disable-model-invocation:\s*true\b/m.test(fm),
	};
}

function chezmoiIgnoreAllows(renderedIgnore: string, relTarget: string): boolean {
	const patterns = renderedIgnore
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));

	const matchesPattern = (pattern: string, candidate: string): boolean => {
		const escaped = pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "__GLOBSTAR__")
			.replace(/\*/g, "[^/]*")
			.replace(/__GLOBSTAR__/g, ".*");
		return new RegExp(`^${escaped}$`).test(candidate);
	};

	const evaluatePath = (candidate: string): boolean => {
		let ignored = false;
		for (const line of patterns) {
			if (line.startsWith("!")) {
				if (matchesPattern(line.slice(1), candidate)) ignored = false;
			} else if (matchesPattern(line, candidate)) {
				ignored = true;
			}
		}
		return !ignored;
	};

	// chezmoi stops descending into an ignored ancestor directory, so every prefix must be allowed.
	const parts = relTarget.split("/");
	for (let i = 1; i <= parts.length; i++) {
		if (!evaluatePath(parts.slice(0, i).join("/"))) return false;
	}
	return true;
}

test("Global AGENTS.md templates render cleanly within context budget", () => {
	const templates = [
		"home/dot_agents/AGENTS.md.tmpl",
		"home/dot_codex/AGENTS.md.tmpl",
		"home/dot_config/pi/AGENTS.md.tmpl",
		"home/dot_gemini/config/rules/AGENTS.md.tmpl",
		"home/dot_pi/private_agent/AGENTS.md.tmpl",
	];

	for (const tmpl of templates) {
		const rendered = renderTemplate(tmpl);
		const lines = rendered.trimEnd().split(/\r?\n/).length;
		assert.ok(
			lines <= BUDGETS.globalAgentsMaxLines,
			`${tmpl} has ${lines} lines > budget ${BUDGETS.globalAgentsMaxLines}`,
		);
		assert.ok(
			rendered.length <= BUDGETS.globalAgentsMaxChars,
			`${tmpl} has ${rendered.length} chars > budget ${BUDGETS.globalAgentsMaxChars}`,
		);
	}
});

test("Managed plaintext skill descriptions stay within per-skill context budgets", () => {
	const skillsRoot = path.join(HOME_DIR, "dot_agents/skills");
	const dirs = readdirSync(skillsRoot, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name)
		.sort();

	let checkedPlaintext = 0;
	for (const dirName of dirs) {
		const skillDir = path.join(skillsRoot, dirName);
		const plainSkill = path.join(skillDir, "SKILL.md");
		const encSkill = path.join(skillDir, "encrypted_SKILL.md.age");
		if (!existsSync(plainSkill)) {
			assert.ok(
				existsSync(encSkill),
				`managed skill ${dirName} has neither SKILL.md nor encrypted_SKILL.md.age`,
			);
			continue;
		}
		checkedPlaintext++;
		const meta = parseSkillFrontmatter(readFileSync(plainSkill, "utf8"));
		assert.equal(meta.name, dirName, `skill frontmatter name mismatch in ${dirName}`);
		const limit = meta.disableModelInvocation
			? BUDGETS.manualSkillDescMaxChars
			: BUDGETS.autoSkillDescMaxChars;
		assert.ok(
			meta.description.length <= limit,
			`skill ${dirName} (${meta.disableModelInvocation ? "manual" : "auto"}) description is ${meta.description.length} chars > ${limit}`,
		);
	}
	assert.ok(checkedPlaintext >= 14, `expected >=14 plaintext managed skills, got ${checkedPlaintext}`);
});

test("Global AGENTS.md stays lean and managed tool skills/vendor sources resolve cleanly", () => {
	const rendered = renderTemplate("home/dot_agents/AGENTS.md.tmpl");
	assert.doesNotMatch(
		rendered,
		/\[archify explainer:/,
		"AGENTS.md should not carry third-party archify flags",
	);
	const skillRefs = [
		...rendered.matchAll(/~\/\.agents\/skills\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._/-]+)/g),
	];
	for (const [, skillName, relFile] of skillRefs) {
		const plain = path.join(HOME_DIR, "dot_agents/skills", skillName, relFile);
		const enc = path.join(
			HOME_DIR,
			"dot_agents/skills",
			skillName,
			`encrypted_${relFile}.age`,
		);
		assert.ok(
			existsSync(plain) || existsSync(enc),
			`AGENTS.md references missing skill file: ${skillName}/${relFile}`,
		);
	}
	assert.match(
		rendered,
		/~\/\.agents\/standards\/engineering-principles\.md/,
		"AGENTS.md must reference ~/.agents/standards/engineering-principles.md",
	);
	assert.match(
		rendered,
		/~\/\.agents\/standards\/review-gates\.md/,
		"AGENTS.md must reference ~/.agents/standards/review-gates.md",
	);
	const stdRefs = [
		...rendered.matchAll(/~\/\.agents\/standards\/([A-Za-z0-9._/-]+)/g),
	];
	for (const [, stdRel] of stdRefs) {
		assert.ok(
			existsSync(path.join(HOME_DIR, "dot_agents/standards", stdRel)),
			`AGENTS.md references missing standard: ${stdRel}`,
		);
	}

	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/standards/engineering-principles.md")),
		"shared standard engineering-principles.md missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/standards/review-gates.md")),
		"shared standard review-gates.md missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/skills/tlipoca9-write/SKILL.md")),
		"tlipoca9-write skill missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/skills/tlipoca9-write/references/shapes.md")),
		"tlipoca9-write references/shapes.md missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/skills/tlipoca9-write/scripts/executable_check.ts")),
		"tlipoca9-write scripts/executable_check.ts missing",
	);
	const skillsRoot = path.join(HOME_DIR, "dot_agents/skills");
	for (const dir of readdirSync(skillsRoot, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const plainSkill = path.join(skillsRoot, dir.name, "SKILL.md");
		if (!existsSync(plainSkill)) continue;
		const content = readFileSync(plainSkill, "utf8");
		for (const [, stdRel] of content.matchAll(/~\/\.agents\/standards\/([A-Za-z0-9._/-]+)/g)) {
			assert.ok(
				existsSync(path.join(HOME_DIR, "dot_agents/standards", stdRel)),
				`skill ${dir.name} references missing standard: ${stdRel}`,
			);
		}
	}
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/skills/tool-session-query/SKILL.md")),
		"tool-session-query skill missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_local/bin/executable_session-query")),
		"session-query CLI source missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/vendor/sources.json")),
		"vendor sources.json missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/vendor/upstream.lock.json")),
		"vendor upstream.lock.json missing",
	);
	assert.ok(
		existsSync(path.join(HOME_DIR, "dot_agents/vendor/executable_sync.ts")),
		"vendor executable_sync.ts missing",
	);
	const packagesToml = readFileSync(
		path.join(HOME_DIR, ".chezmoidata/packages.toml"),
		"utf8",
	);
	assert.match(packagesToml, /\[packages\.duckdb\]/, "packages.toml must declare duckdb");
});

test("Agent hook and skill JSON templates render validly and point to existing scripts", () => {
	const jsonTemplates = [
		"home/dot_gemini/config/hooks.json.tmpl",
		"home/dot_codex/hooks.json.tmpl",
		"home/dot_cursor/hooks.json.tmpl",
		"home/dot_gemini/config/skills.json.tmpl",
	];

	for (const tmpl of jsonTemplates) {
		const rendered = renderTemplate(tmpl);
		let parsed: unknown;
		assert.doesNotThrow(() => {
			parsed = JSON.parse(rendered);
		}, `${tmpl} did not render valid JSON`);
		assert.ok(parsed && typeof parsed === "object");

		const scriptMatches = [
			...rendered.matchAll(
				new RegExp(`${MOCK_HOME.replace(/\//g, "\\/")}/\\.agents/scripts/([A-Za-z0-9._-]+)`, "g"),
			),
		];
		for (const [, scriptName] of scriptMatches) {
			const scriptSource = path.join(
				HOME_DIR,
				"dot_agents/exact_scripts",
				`executable_${scriptName}`,
			);
			assert.ok(
				existsSync(scriptSource),
				`${tmpl} references missing script source: ${scriptSource}`,
			);
		}
	}

	const pathPrefix = 'PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" ';

	// Verify Antigravity, Codex, and Cursor wire command-guard.ts (and retained subagent-guard.mjs) with PATH-safe commands.
	const agyHooks = JSON.parse(
		renderTemplate("home/dot_gemini/config/hooks.json.tmpl"),
	) as Record<string, { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> }>;
	const agyPre = agyHooks["dotfiles-command-guard"]?.PreToolUse?.[0];
	assert.ok(agyPre, "Antigravity hooks.json missing dotfiles-command-guard PreToolUse");
	assert.match(String(agyPre.matcher), /run_command/);
	assert.match(String(agyPre.matcher), /mcp_toolbox_shell_batch/);
	const agyGuardCmd = String(agyPre.hooks?.[0]?.command ?? "");
	assert.ok(agyGuardCmd.startsWith(pathPrefix), `Antigravity command-guard missing PATH prefix: ${agyGuardCmd}`);
	assert.match(agyGuardCmd, /command-guard\.ts agy/);
	const agySubagentCmd = String(agyHooks["paseo-subagent-guard"]?.PreToolUse?.[0]?.hooks?.[0]?.command ?? "");
	assert.ok(agySubagentCmd.startsWith(pathPrefix), `Antigravity subagent-guard missing PATH prefix: ${agySubagentCmd}`);
	assert.match(agySubagentCmd, /subagent-guard\.mjs agy\/pre-tool-use/);

	const codexHooks = JSON.parse(
		renderTemplate("home/dot_codex/hooks.json.tmpl"),
	) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> } };
	const codexPre = codexHooks.hooks?.PreToolUse?.[0];
	assert.ok(codexPre, "Codex hooks.json missing PreToolUse");
	assert.equal(codexPre.matcher, "^Bash$");
	const codexGuardCmd = String(codexPre.hooks?.[0]?.command ?? "");
	assert.ok(codexGuardCmd.startsWith(pathPrefix), `Codex command-guard missing PATH prefix: ${codexGuardCmd}`);
	assert.match(codexGuardCmd, /command-guard\.ts codex/);

	const cursorHooks = JSON.parse(
		renderTemplate("home/dot_cursor/hooks.json.tmpl"),
	) as { hooks?: { preToolUse?: Array<{ command?: string }>; subagentStart?: Array<{ command?: string }> } };
	const cursorPreCmds = (cursorHooks.hooks?.preToolUse ?? []).map((h) => String(h.command ?? ""));
	const cursorSubagentStartCmds = (cursorHooks.hooks?.subagentStart ?? []).map((h) => String(h.command ?? ""));
	assert.equal(cursorPreCmds.length, 2);
	assert.equal(cursorSubagentStartCmds.length, 1);
	for (const cmd of [...cursorPreCmds, ...cursorSubagentStartCmds]) {
		assert.ok(cmd.startsWith(pathPrefix), `Cursor hook missing PATH prefix: ${cmd}`);
	}
	assert.match(cursorPreCmds[0], /command-guard\.ts cursor/);
	assert.match(cursorPreCmds[1], /subagent-guard\.mjs cursor\/pre-tool-use/);
	assert.match(cursorSubagentStartCmds[0], /subagent-guard\.mjs cursor\/subagent-start/);
});

test("macOS-only chezmoi config and ignore templates enforce fail-closed three-profile gating", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-profile-contract-"));
	try {
		const homeNoKey = path.join(tmpRoot, "no-key");
		const homeWithKey = path.join(tmpRoot, "with-key");
		mkdirSync(homeNoKey, { recursive: true });
		mkdirSync(path.join(homeWithKey, ".config/chezmoi"), { recursive: true });
		writeFileSync(path.join(homeWithKey, ".config/chezmoi/age.txt"), "dummy-age-identity\n");

		// .chezmoi.toml.tmpl fails closed on non-macOS hosts.
		const nonDarwin = tryRenderTemplate("home/.chezmoi.toml.tmpl", {
			os: "linux",
			homeDir: homeNoKey,
			init: true,
		});
		assert.notEqual(nonDarwin.status, 0);
		assert.match(nonDarwin.stderr, /macOS \(darwin\) only/);

		// .chezmoi.toml.tmpl fails closed on invalid DOTFILES_WORK.
		const invalidEnv = tryRenderTemplate("home/.chezmoi.toml.tmpl", {
			homeDir: homeNoKey,
			init: true,
			env: { ...process.env, DOTFILES_WORK: "bogus" },
		});
		assert.notEqual(invalidEnv.status, 0);
		assert.match(invalidEnv.stderr, /invalid DOTFILES_WORK/);

		// .chezmoi.toml.tmpl fails closed on work=true without age.txt.
		const workWithoutKey = tryRenderTemplate("home/.chezmoi.toml.tmpl", {
			homeDir: homeNoKey,
			init: true,
			env: { ...process.env, DOTFILES_WORK: "1" },
		});
		assert.notEqual(workWithoutKey.status, 0);
		assert.match(workWithoutKey.stderr, /work=true requires/);

		// .chezmoi.toml.tmpl renders cleanly with no age key (work = false) and never caches hasAgeKey.
		const envUnset = { ...process.env };
		delete envUnset.DOTFILES_WORK;
		const renderedNoKeyToml = renderTemplate("home/.chezmoi.toml.tmpl", {
			homeDir: homeNoKey,
			init: true,
			env: envUnset,
		});
		assert.match(renderedNoKeyToml, /encryption = "age"/);
		assert.match(renderedNoKeyToml, /\[data\]\n  work = false/);
		assert.doesNotMatch(renderedNoKeyToml, /hasAgeKey/);

		// .chezmoiignore fails closed when [data].work is missing.
		const missingWork = tryRenderTemplate("home/.chezmoiignore", {
			homeDir: homeNoKey,
			extraData: {},
		});
		assert.notEqual(missingWork.status, 0);
		assert.match(missingWork.stderr, /missing chezmoi data key 'work'/);

		// .chezmoiignore fails closed when work=true and age.txt is absent.
		const ignoreWorkNoKey = tryRenderTemplate("home/.chezmoiignore", {
			homeDir: homeNoKey,
			extraData: { work: true },
		});
		assert.notEqual(ignoreWorkNoKey.status, 0);
		assert.match(ignoreWorkNoKey.stderr, /work=true requires/);

		// Profile 1 (no age key, work=false): hides personal secrets, 90-verify-ssh.sh, .work, and work targets.
		const ignoreProfile1 = renderTemplate("home/.chezmoiignore", {
			homeDir: homeNoKey,
			extraData: { work: false },
		});
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".work/mcp.toml.age"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".ssh/id_ed25519"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".config/firecrawl/api-key"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".chezmoiscripts/90-verify-ssh.sh"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".config/mcphub/config.json"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".agents/skills/context-agentruntime/SKILL.md"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile1, ".agents/AGENTS.md"), true);

		// Profile 2 (age key, work=false): allows personal secrets & 90-verify-ssh.sh, hides work targets.
		const ignoreProfile2 = renderTemplate("home/.chezmoiignore", {
			homeDir: homeWithKey,
			extraData: { work: false },
		});
		assert.equal(chezmoiIgnoreAllows(ignoreProfile2, ".work/mcp.toml.age"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile2, ".ssh/id_ed25519"), true);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile2, ".config/firecrawl/api-key"), true);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile2, ".chezmoiscripts/90-verify-ssh.sh"), true);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile2, ".config/mcphub/config.json"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile2, ".agents/skills/context-agentruntime/SKILL.md"), false);

		// Profile 3 (age key, work=true): allows work targets while keeping .work/** ignored.
		const ignoreProfile3 = renderTemplate("home/.chezmoiignore", {
			homeDir: homeWithKey,
			extraData: { work: true },
		});
		assert.equal(chezmoiIgnoreAllows(ignoreProfile3, ".work/mcp.toml.age"), false);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile3, ".chezmoiscripts/90-verify-ssh.sh"), true);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile3, ".config/mcphub/config.json"), true);
		assert.equal(chezmoiIgnoreAllows(ignoreProfile3, ".agents/skills/context-agentruntime/SKILL.md"), true);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("README home/.chezmoi* paths and command guard reference match the repository", () => {
	const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
	const chezmoiPaths = [...readme.matchAll(/`(home\/\.chezmoi[a-zA-Z0-9._/-]*)`/g)];
	for (const [, relPath] of chezmoiPaths) {
		assert.ok(
			existsSync(path.join(REPO_ROOT, relPath)),
			`README.md references nonexistent path: ${relPath}`,
		);
	}
	assert.match(readme, /command-guard\.ts/);
});

test("Shell-executing toolbox MCP tools stay wired to Antigravity hooks and command-guard", () => {
	const mcpToml = readFileSync(path.join(HOME_DIR, ".chezmoidata/mcp.toml"), "utf8");
	assert.match(mcpToml, /\[mcp\.servers\.toolbox\]/);
	assert.match(mcpToml, /"shell_batch"/);

	const agyHooks = JSON.parse(
		renderTemplate("home/dot_gemini/config/hooks.json.tmpl"),
	) as Record<string, { PreToolUse?: Array<{ matcher?: string }> }>;
	const matcher = agyHooks["dotfiles-command-guard"]?.PreToolUse?.[0]?.matcher ?? "";
	const matcherRe = new RegExp(matcher);
	assert.equal(matcherRe.test("run_command"), true, "command-guard matcher must cover run_command");
	assert.equal(
		matcherRe.test("mcp_toolbox_shell_batch"),
		true,
		"command-guard matcher must cover mcp_toolbox_shell_batch",
	);

	const guardScript = path.join(HOME_DIR, "dot_agents/exact_scripts/executable_command-guard.ts");
	const res = spawnSync("node", [guardScript, "agy"], {
		input: JSON.stringify({
			toolCall: {
				name: "mcp_toolbox_shell_batch",
				args: { commands: [{ command: "git reset --hard HEAD~1" }] },
			},
		}),
		encoding: "utf8",
	});
	assert.equal(res.status, 0, res.stderr);
	const out = JSON.parse(res.stdout) as { decision?: string };
	assert.equal(out.decision, "deny", "command-guard must block destructive git via mcp_toolbox_shell_batch");
});

test("Retired tool and skill names stay absent from managed configs, skills, and repo docs", () => {
	const retiredPatterns: Array<{ label: string; re: RegExp }> = [
		{ label: "mcp_agy-fast", re: /\bmcp_agy-fast\b/ },
		{ label: "agy-fast", re: /\bagy-fast\b/ },
		{ label: "pi-lens", re: /\bpi-lens\b/ },
		{ label: "mcp-http-bearer-bridge", re: /\bmcp-http-bearer-bridge\b/ },
		{ label: "terminal-convergence", re: /\bterminal-convergence\b/ },
		{ label: "skill-retro", re: /\bskill-retro\b/ },
		{ label: "deliverable-convergence", re: /\bdeliverable-convergence\b/ },
		{ label: "dataq", re: /\bdataq\b/ },
		{ label: "docs/agents/issue-tracker", re: /docs\/agents\/issue-tracker/ },
		{ label: "GLOSSARY.md", re: /\bGLOSSARY\.md\b/ },
	];

	const filesToScan = [
		path.join(REPO_ROOT, "AGENTS.md"),
		path.join(REPO_ROOT, "README.md"),
		path.join(HOME_DIR, "dot_gemini/config/hooks.json.tmpl"),
		path.join(HOME_DIR, "dot_agents/exact_scripts/executable_command-guard.ts"),
		...collectSelfAuthoredSkillMarkdownFiles(),
		...walkMarkdownFiles(path.join(HOME_DIR, "dot_agents/standards")),
	];

	for (const file of filesToScan) {
		const text = readFileSync(file, "utf8");
		const rel = path.relative(REPO_ROOT, file);
		for (const { label, re } of retiredPatterns) {
			assert.doesNotMatch(text, re, `retired symbol "${label}" found in ${rel}`);
		}
	}
});

test("Vendor references resolve cleanly and executable_check.ts enforces Markdown structure", () => {
	const sources = JSON.parse(
		readFileSync(path.join(HOME_DIR, "dot_agents/vendor/sources.json"), "utf8"),
	) as { packs: Array<{ name: string }> };
	const declaredPacks = new Set(sources.packs.map((p) => p.name));
	const deployedVendorRoot = path.join(os.homedir(), ".agents/vendor");

	const mdFiles = [
		...collectSelfAuthoredSkillMarkdownFiles(),
		...walkMarkdownFiles(path.join(HOME_DIR, "dot_agents/standards")),
	];

	let checkedRefs = 0;
	for (const file of mdFiles) {
		const text = readFileSync(file, "utf8");
		const relFile = path.relative(REPO_ROOT, file);
		for (const m of text.matchAll(/~\/\.agents\/vendor\/([A-Za-z0-9._/-]+)/g)) {
			const relVendor = m[1].replace(/[.,);:`'"]+$/, "");
			if (!relVendor.includes("/")) {
				const topFile = path.join(HOME_DIR, "dot_agents/vendor", relVendor);
				const execFile = path.join(HOME_DIR, "dot_agents/vendor", `executable_${relVendor}`);
				assert.ok(
					existsSync(topFile) || existsSync(execFile),
					`${relFile} references missing top-level vendor file: ~/.agents/vendor/${relVendor}`,
				);
				checkedRefs++;
				continue;
			}
			const pack = relVendor.split("/")[0];
			assert.ok(
				declaredPacks.has(pack),
				`${relFile} references undeclared vendor pack "${pack}" (${relVendor})`,
			);
			checkedRefs++;
			if (existsSync(path.join(deployedVendorRoot, pack))) {
				assert.ok(
					existsSync(path.join(deployedVendorRoot, relVendor)),
					`${relFile} references missing vendor path: ~/.agents/vendor/${relVendor}`,
				);
			}
		}
	}
	assert.ok(checkedRefs >= 30, `expected >=30 vendor references, got ${checkedRefs}`);

	const checkScript = path.join(
		HOME_DIR,
		"dot_agents/skills/tlipoca9-write/scripts/executable_check.ts",
	);
	const gateRes = spawnSync(
		process.execPath,
		[checkScript, path.join(REPO_ROOT, "AGENTS.md"), path.join(REPO_ROOT, "README.md"), ...mdFiles],
		{ encoding: "utf8" },
	);
	assert.equal(gateRes.status, 0, `executable_check.ts failed:\n${gateRes.stdout}${gateRes.stderr}`);

	const inlinePipeOk = spawnSync(process.execPath, [checkScript, "-"], {
		input: "| Key | Value |\n| --- | --- |\n| expr | `a|b|c` |\n",
		encoding: "utf8",
	});
	assert.equal(
		inlinePipeOk.status,
		0,
		`executable_check.ts should allow pipes inside inline code:\n${inlinePipeOk.stdout}${inlinePipeOk.stderr}`,
	);

	const badTable = spawnSync(process.execPath, [checkScript, "-"], {
		input: "| A | B |\n| --- | --- |\n| only-one |\n",
		encoding: "utf8",
	});
	assert.equal(badTable.status, 1, "executable_check.ts must fail on malformed table row");
});
