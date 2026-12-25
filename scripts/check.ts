import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runColdStartMatrixGate } from "./gates/cold-start-matrix.ts";
import { runPublicLeakGate } from "./gates/public-leak.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOME_DIR = path.join(REPO_ROOT, "home");

interface Gate {
	id: string;
	name: string;
	run: () => void;
}

function walkFiles(rootDir: string, predicate: (fileName: string) => boolean): string[] {
	const results: string[] = [];
	const visit = (dir: string): void => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				visit(fullPath);
			} else if (entry.isFile() && predicate(entry.name)) {
				results.push(fullPath);
			}
		}
	};
	if (existsSync(rootDir)) {
		visit(rootDir);
	}
	return results.sort();
}

function collectTestFiles(): string[] {
	return walkFiles(path.join(REPO_ROOT, "tests"), (name) => name.endsWith(".test.ts"));
}

function collectSelfAuthoredSkillMarkdownFiles(): string[] {
	const skillsRoot = path.join(HOME_DIR, "dot_agents/skills");
	const externalTomlPath = existsSync(path.join(skillsRoot, ".chezmoiexternal.toml.tmpl"))
		? path.join(skillsRoot, ".chezmoiexternal.toml.tmpl")
		: path.join(skillsRoot, ".chezmoiexternal.toml");
	const externalSkills = new Set<string>();
	if (existsSync(externalTomlPath)) {
		const raw = readFileSync(externalTomlPath, "utf8");
		for (const match of raw.matchAll(/^\[["']([^"']+)["']\]/gm)) {
			externalSkills.add(match[1]);
		}
	}

	const files: string[] = [];
	const entries = readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	for (const entry of entries) {
		if (!entry.isDirectory() || externalSkills.has(entry.name)) {
			continue;
		}
		const skillDir = path.join(skillsRoot, entry.name);
		const skillMd = path.join(skillDir, "SKILL.md");
		if (existsSync(skillMd)) {
			files.push(skillMd);
		}

		const refsDir = path.join(skillDir, "references");
		if (!existsSync(refsDir)) {
			continue;
		}
		const sourcesPath = path.join(skillDir, "sources.json");
		if (!existsSync(sourcesPath)) {
			files.push(...walkFiles(refsDir, (name) => name.endsWith(".md")));
			continue;
		}

		const sources = JSON.parse(readFileSync(sourcesPath, "utf8")) as {
			local?: string[] | Record<string, unknown>;
		};
		const localNames = Array.isArray(sources.local)
			? sources.local
			: Object.keys(sources.local ?? {});
		for (const localName of localNames) {
			const localPath = path.join(refsDir, localName);
			if (!existsSync(localPath)) {
				continue;
			}
			const stat = statSync(localPath);
			if (stat.isDirectory()) {
				files.push(...walkFiles(localPath, (name) => name.endsWith(".md")));
			} else if (stat.isFile() && localPath.endsWith(".md")) {
				files.push(localPath);
			}
		}
	}
	return files.sort();
}

function collectMarkdownFiles(): string[] {
	const repoDocs = ["AGENTS.md", "README.md"]
		.map((rel) => path.join(REPO_ROOT, rel))
		.filter((filePath) => existsSync(filePath));
	const standards = walkFiles(path.join(HOME_DIR, "dot_agents/standards"), (name) =>
		name.endsWith(".md"),
	);
	const skills = collectSelfAuthoredSkillMarkdownFiles();
	return [...new Set([...repoDocs, ...standards, ...skills])].sort();
}

function runCommand(label: string, command: string, args: string[]): void {
	const result = spawnSync(command, args, {
		cwd: REPO_ROOT,
		stdio: "inherit",
	});
	if (result.error) {
		throw new Error(`${label} failed to launch "${command}": ${result.error.message}`);
	}
	if (result.signal) {
		throw new Error(`${label} terminated by signal ${result.signal}`);
	}
	if (result.status !== 0) {
		throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}`);
	}
}

const GATES: readonly Gate[] = [
	{
		id: "gate-1",
		name: "Typecheck (tsc --noEmit)",
		run: () => {
			const tscBin = path.join(REPO_ROOT, "node_modules/.bin/tsc");
			if (!existsSync(tscBin)) {
				throw new Error(
					`TypeScript compiler not found at ${path.relative(REPO_ROOT, tscBin)}. Run "npm install" in the repository root first.`,
				);
			}
			runCommand("Gate 1 (Typecheck)", tscBin, ["--noEmit"]);
		},
	},
	{
		id: "gate-2",
		name: "Unit & Behavior Tests (node --test)",
		run: () => {
			const testFiles = collectTestFiles();
			if (testFiles.length === 0) {
				throw new Error("Gate 2 (Tests) found zero tests/**/*.test.ts files.");
			}
			console.log(`Discovered ${testFiles.length} test file(s) under tests/`);
			runCommand("Gate 2 (Tests)", process.execPath, ["--test", ...testFiles]);
		},
	},
	{
		id: "gate-3",
		name: "Markdown Structural Gate (node executable_check.ts)",
		run: () => {
			const checkScript = path.join(
				HOME_DIR,
				"dot_agents/skills/tlipoca9-write/scripts/executable_check.ts",
			);
			if (!existsSync(checkScript)) {
				throw new Error(
					`Markdown checker not found at ${path.relative(REPO_ROOT, checkScript)}.`,
				);
			}
			const markdownFiles = collectMarkdownFiles();
			if (markdownFiles.length === 0) {
				throw new Error("Gate 3 (Markdown) found zero managed Markdown files to verify.");
			}
			console.log(`Checking ${markdownFiles.length} Markdown file(s) with node`);
			runCommand("Gate 3 (Markdown)", process.execPath, [checkScript, ...markdownFiles]);
		},
	},
	{
		id: "gate-4",
		name: "Public Leak Gate (git ls-files & .chezmoiignore invariant)",
		run: () => {
			runPublicLeakGate(REPO_ROOT);
		},
	},
	{
		id: "gate-5",
		name: "Offline Cold-Start & 3-Profile Matrix Gate",
		run: () => {
			runColdStartMatrixGate(REPO_ROOT);
		},
	},
];

function main(): void {
	for (const gate of GATES) {
		console.log(`\n==> [${gate.id}] ${gate.name}`);
		gate.run();
	}
	console.log(`\n==> All ${GATES.length} dotfiles gates passed`);
}

try {
	main();
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`\nCheck failed: ${message}`);
	process.exit(1);
}
