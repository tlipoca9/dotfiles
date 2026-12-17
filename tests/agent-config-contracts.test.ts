import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOME_DIR = path.join(REPO_ROOT, "home");
const MOCK_HOME = "/mock/home";

type TargetOs = "darwin" | "linux";

const BUDGETS = {
	globalAgentsMaxLines: 60,
	globalAgentsMaxChars: 2_600,
	agyFastRuleMaxChars: 2_800,
	autoSkillDescMaxChars: 240,
	manualSkillDescMaxChars: 120,
} as const;

function renderTemplate(relPath: string, os: TargetOs = "darwin"): string {
	const templateBytes = readFileSync(path.join(REPO_ROOT, relPath));
	const overrideData = JSON.stringify({
		chezmoi: {
			os,
			homeDir: MOCK_HOME,
		},
	});
	const result = spawnSync(
		"chezmoi",
		["--source", REPO_ROOT, "execute-template", "--override-data", overrideData],
		{
			input: templateBytes,
			encoding: "utf8",
		},
	);
	assert.equal(
		result.status,
		0,
		`chezmoi execute-template failed for ${relPath} (${os}): ${result.stderr}`,
	);
	return result.stdout;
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

test("Global AGENTS.md templates render cleanly for darwin and linux within context budget", () => {
	const templates = [
		"home/dot_agents/AGENTS.md.tmpl",
		"home/dot_codex/AGENTS.md.tmpl",
		"home/dot_gemini/config/rules/AGENTS.md.tmpl",
		"home/dot_pi/private_agent/AGENTS.md.tmpl",
	];

	for (const os of ["darwin", "linux"] as const) {
		for (const tmpl of templates) {
			const rendered = renderTemplate(tmpl, os);
			const lines = rendered.trimEnd().split(/\r?\n/).length;
			assert.ok(
				lines <= BUDGETS.globalAgentsMaxLines,
				`${tmpl} (${os}) has ${lines} lines > budget ${BUDGETS.globalAgentsMaxLines}`,
			);
			assert.ok(
				rendered.length <= BUDGETS.globalAgentsMaxChars,
				`${tmpl} (${os}) has ${rendered.length} chars > budget ${BUDGETS.globalAgentsMaxChars}`,
			);
		}
	}
});

test("agy-fast rule stays within budget and discloses Swarm reference outside rules/", () => {
	const rulePath = path.join(
		HOME_DIR,
		"dot_gemini/config/plugins/agy-fast/rules/AGENTS.md",
	);
	const ruleText = readFileSync(rulePath, "utf8");
	assert.ok(
		ruleText.length <= BUDGETS.agyFastRuleMaxChars,
		`agy-fast rules/AGENTS.md is ${ruleText.length} chars > budget ${BUDGETS.agyFastRuleMaxChars}`,
	);

	// Ensure no extra auto-loaded files sit beside AGENTS.md in rules/.
	const rulesDirEntries = readdirSync(path.dirname(rulePath));
	assert.deepEqual(rulesDirEntries, ["AGENTS.md"]);

	// Verify every disclosed reference path mentioned in agy-fast rules exists outside rules/.
	const refs = [
		...ruleText.matchAll(/~\/\.gemini\/config\/plugins\/agy-fast\/([A-Za-z0-9._/-]+)/g),
	];
	assert.ok(refs.length >= 1, "expected at least one disclosed agy-fast reference pointer");
	for (const [, relRef] of refs) {
		assert.equal(
			relRef.startsWith("rules/"),
			false,
			`disclosed reference ${relRef} must live outside rules/ to prevent auto-loading`,
		);
		const sourceRef = path.join(HOME_DIR, "dot_gemini/config/plugins/agy-fast", relRef);
		assert.ok(existsSync(sourceRef), `missing disclosed reference source: ${sourceRef}`);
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

test("Global AGENTS.md skill and CLI references resolve to real dotfiles sources", () => {
	for (const os of ["darwin", "linux"] as const) {
		const rendered = renderTemplate("home/dot_agents/AGENTS.md.tmpl", os);
		const skillRefs = [
			...rendered.matchAll(/~\/\.agents\/skills\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._/-]+)/g),
		];
		assert.ok(skillRefs.length >= 1, `expected skill references in AGENTS.md (${os})`);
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
				`AGENTS.md (${os}) references missing skill file: ${skillName}/${relFile}`,
			);
		}

		// Dynamically extract local CLIs referenced in the Skill and tool pointers section.
		const pointersSection = rendered.split("## Skill and tool pointers")[1] ?? "";
		const cliNames = new Set<string>();
		for (const m of pointersSection.matchAll(/(?:with|use)\s+`([a-z][a-z0-9-]+)(?:\s+[^`]+)?`/g)) {
			cliNames.add(m[1]);
		}
		assert.ok(
			cliNames.size >= 2,
			`expected >=2 local CLIs extracted from AGENTS.md (${os}), got ${[...cliNames].join(", ")}`,
		);
		for (const cli of cliNames) {
			const binSource = path.join(HOME_DIR, "dot_local/bin", `executable_${cli}`);
			assert.ok(existsSync(binSource), `AGENTS.md (${os}) references missing CLI source: ${binSource}`);
		}
	}
});

test("Agent hook and skill JSON templates render validly across OSes and point to existing scripts", () => {
	const jsonTemplates = [
		"home/dot_gemini/config/hooks.json.tmpl",
		"home/dot_codex/hooks.json.tmpl",
		"home/dot_cursor/hooks.json.tmpl",
		"home/dot_gemini/config/skills.json.tmpl",
	];

	for (const os of ["darwin", "linux"] as const) {
		for (const tmpl of jsonTemplates) {
			const rendered = renderTemplate(tmpl, os);
			let parsed: unknown;
			assert.doesNotThrow(() => {
				parsed = JSON.parse(rendered);
			}, `${tmpl} (${os}) did not render valid JSON`);
			assert.ok(parsed && typeof parsed === "object");

			const scriptMatches = [
				...rendered.matchAll(
					new RegExp(`${MOCK_HOME.replace(/\//g, "\\/")}/\\.agents/scripts/([A-Za-z0-9._-]+)`, "g"),
				),
			];
			for (const [, scriptName] of scriptMatches) {
				const scriptSource = path.join(
					HOME_DIR,
					"dot_agents/scripts",
					`executable_${scriptName}`,
				);
				assert.ok(
					existsSync(scriptSource),
					`${tmpl} (${os}) references missing script source: ${scriptSource}`,
				);
			}
		}
	}

	// Verify Antigravity and Codex both wire command-guard.mjs into PreToolUse.
	const agyHooks = JSON.parse(
		renderTemplate("home/dot_gemini/config/hooks.json.tmpl", "darwin"),
	) as Record<string, { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> }>;
	const agyPre = agyHooks["dotfiles-command-guard"]?.PreToolUse?.[0];
	assert.ok(agyPre, "Antigravity hooks.json missing dotfiles-command-guard PreToolUse");
	assert.match(String(agyPre.matcher), /run_command/);
	assert.match(String(agyPre.matcher), /mcp_agy-fast_fast_run_checks/);
	assert.match(String(agyPre.hooks?.[0]?.command), /command-guard\.mjs agy/);

	const codexHooks = JSON.parse(
		renderTemplate("home/dot_codex/hooks.json.tmpl", "darwin"),
	) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> } };
	const codexPre = codexHooks.hooks?.PreToolUse?.[0];
	assert.ok(codexPre, "Codex hooks.json missing PreToolUse");
	assert.equal(codexPre.matcher, "^Bash$");
	assert.match(String(codexPre.hooks?.[0]?.command), /command-guard\.mjs codex/);
});

test("Linux .chezmoiignore allowlist covers all cross-platform agent configs and scripts", () => {
	const renderedIgnore = renderTemplate("home/.chezmoiignore", "linux");
	const requiredLinuxTargets = [
		".agents/AGENTS.md",
		".agents/scripts/command-guard.mjs",
		".agents/scripts/paseo-om-hook.mjs",
		".codex/AGENTS.md",
		".codex/hooks.json",
		".gemini/antigravity-cli/settings.json",
		".gemini/config/hooks.json",
		".gemini/config/rules/AGENTS.md",
		".gemini/config/skills.json",
		".gemini/config/plugins/agy-fast/rules/AGENTS.md",
		".gemini/config/plugins/agy-fast/references",
		".gemini/config/plugins/agy-fast/references/swarm-workers.md",
	];
	for (const target of requiredLinuxTargets) {
		assert.equal(
			chezmoiIgnoreAllows(renderedIgnore, target),
			true,
			`Linux .chezmoiignore does not allow required target: ${target}`,
		);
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
	assert.match(readme, /command-guard\.mjs/);
});
