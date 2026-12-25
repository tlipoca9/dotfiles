#!/usr/bin/env node
/**
 * Sync vendored sub-skills listed in sources.json into a router skill directory.
 *
 * Hand-written: SKILL.md, sources.json, local sub-skills.
 * Generated (overwritten on every sync): references/<sub-skill>/,
 * scripts/<sub-skill>/, assets/<sub-skill>/, upstream.lock.json.
 *
 * A sub-skill's SKILL.md becomes references/<name>/INSTRUCTIONS.md, other .md
 * files keep their place under references/<name>/, its assets/ go to
 * assets/<name>/, and every other file goes to scripts/<name>/. Paths in the
 * docs are rewritten to the new locations.
 *
 * sources.json lists upstream repos and the skill folders to vendor from each:
 *   {"sources": [{"repo": "https://github.com/<owner>/<repo>.git",
 *                 "ref": "HEAD", "skills": ["path/to/skill-folder"]}]}
 * In place of "skills", "manifest": "<path>.json" reads the folder list from
 * that upstream file's "skills" array (e.g. .claude-plugin/plugin.json).
 * Each sub-skill keeps its upstream folder name, or becomes
 * <owner>-<repo>-<folder> when the source sets "prefix": true. A skill at the
 * repository root is listed as "." and takes the repo name in place of its
 * folder name. Names must be unique. Hidden folders, upstream agent instruction
 * files (AGENTS.md, CLAUDE.md), and any top-level subdirectories named in a
 * source's "skip_dirs" are not vendored.
 *
 * A top-level "local": ["<name>"] lists hand-written sub-skills with no
 * upstream; sync keeps their references/, scripts/ and assets/ folders as they
 * are. "sources" may be empty when every sub-skill is local.
 *
 * Usage:
 *   node sync-router-skill.ts [skill-dir]          sync every source to its ref
 *   node sync-router-skill.ts [skill-dir] --check  exit 1 if any source moved past the lock
 *   node sync-router-skill.ts [skill-dir] --lint   only check SKILL.md against the lock
 *
 * Exit codes: 0 ok, 1 upstream ahead (--check), 2 SKILL.md routing out of sync,
 * 3 error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const ENTRY = "INSTRUCTIONS.md";
const SKIP_DIRS = new Set(["agents"]);
const SKIP_FILES = new Set(["AGENTS.md", "CLAUDE.md", ".DS_Store"]);
const OUTPUT_DIRS = ["references", "scripts", "assets"] as const;
const LICENSE_NAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"] as const;
const LICENSE_NAME_SET = new Set<string>(LICENSE_NAMES);

export type RouterSourceDiscovery =
	| { readonly kind: "manifest"; readonly manifest: string }
	| { readonly kind: "skills"; readonly skills: readonly string[] };

export interface RouterSource {
	readonly repo: string;
	readonly ref: string;
	readonly prefix: boolean;
	readonly skipDirs: readonly string[];
	readonly discovery: RouterSourceDiscovery;
}

export interface RouterSourcesConfig {
	readonly sources: readonly RouterSource[];
	readonly local: readonly string[];
}

export interface LockSubSkill {
	readonly path: string;
	readonly name: string;
}

export interface LockSource {
	readonly repo: string;
	readonly ref: string;
	readonly commit: string;
	readonly committed_at: string;
	readonly skills: readonly LockSubSkill[];
}

export class UpdateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UpdateError";
	}
}

function compareCodePoints(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function isDirectory(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function toPosix(filePath: string): string {
	return filePath.split(path.sep).join("/");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function copyFilePreservingMeta(srcFile: string, dstFile: string): void {
	fs.mkdirSync(path.dirname(dstFile), { recursive: true });
	fs.copyFileSync(srcFile, dstFile);
	const stat = fs.statSync(srcFile);
	fs.chmodSync(dstFile, stat.mode);
	fs.utimesSync(dstFile, stat.atime, stat.mtime);
}

function movePath(src: string, dst: string): void {
	try {
		fs.renameSync(src, dst);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? (err as NodeJS.ErrnoException).code : "";
		if (code !== "EXDEV") {
			throw err;
		}
		fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true });
		fs.rmSync(src, { recursive: true, force: true });
	}
}

function git(args: readonly string[], cwd?: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
	});
	if (result.error) {
		throw new UpdateError(`git ${args.join(" ")}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		const detail = (result.stderr ?? "").trim() || `exited with code ${result.status ?? "unknown"}`;
		throw new UpdateError(`git ${args.join(" ")}: ${detail}`);
	}
	return (result.stdout ?? "").trim();
}

function readJsonFile(filePath: string): unknown {
	if (!fs.existsSync(filePath)) {
		return {};
	}
	try {
		return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new UpdateError(`invalid JSON in ${filePath}: ${msg}`);
	}
}

function requireString(obj: Record<string, unknown>, key: string, context: string): string {
	const value = obj[key];
	if (typeof value !== "string" || value.length === 0) {
		throw new UpdateError(`${context}: missing or invalid string field ${JSON.stringify(key)}`);
	}
	return value;
}

function requireStringArray(obj: Record<string, unknown>, key: string, context: string): string[] {
	const value = obj[key];
	if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
		throw new UpdateError(`${context}: field ${JSON.stringify(key)} must be an array of strings`);
	}
	return value;
}

export function parseSourcesConfig(raw: unknown, filePath: string): RouterSourcesConfig {
	if (!isRecord(raw)) {
		throw new UpdateError(`${filePath}: expected JSON object`);
	}
	const rawSources = raw.sources ?? [];
	if (!Array.isArray(rawSources)) {
		throw new UpdateError(`${filePath}: "sources" must be an array`);
	}
	const local = raw.local === undefined ? [] : requireStringArray(raw, "local", filePath);

	const sources: RouterSource[] = [];
	for (let i = 0; i < rawSources.length; i += 1) {
		const item = rawSources[i];
		const ctx = `${filePath}: sources[${i}]`;
		if (!isRecord(item)) {
			throw new UpdateError(`${ctx}: expected object`);
		}
		const repo = requireString(item, "repo", ctx);
		const refVal = item.ref;
		if (refVal !== undefined && (typeof refVal !== "string" || refVal.length === 0)) {
			throw new UpdateError(`${ctx}: "ref" must be a non-empty string`);
		}
		const ref = refVal ?? "HEAD";
		const prefixVal = item.prefix;
		if (prefixVal !== undefined && typeof prefixVal !== "boolean") {
			throw new UpdateError(`${ctx}: "prefix" must be a boolean`);
		}
		const prefix = prefixVal ?? false;
		const skipDirs = item.skip_dirs === undefined ? [] : requireStringArray(item, "skip_dirs", ctx);

		const hasManifest = item.manifest !== undefined;
		const hasSkills = item.skills !== undefined;
		if (hasManifest === hasSkills) {
			throw new UpdateError(`${ctx}: must set exactly one of "manifest" or "skills"`);
		}
		const discovery: RouterSourceDiscovery = hasManifest
			? { kind: "manifest", manifest: requireString(item, "manifest", ctx) }
			: { kind: "skills", skills: requireStringArray(item, "skills", ctx) };

		sources.push({ repo, ref, prefix, skipDirs, discovery });
	}

	return { sources, local };
}

export function parseLockConfig(raw: unknown, filePath: string): LockSource[] {
	if (!isRecord(raw)) {
		throw new UpdateError(`${filePath}: expected JSON object`);
	}
	const rawSources = raw.sources ?? [];
	if (!Array.isArray(rawSources)) {
		throw new UpdateError(`${filePath}: "sources" must be an array`);
	}
	const sources: LockSource[] = [];
	for (let i = 0; i < rawSources.length; i += 1) {
		const item = rawSources[i];
		const ctx = `${filePath}: sources[${i}]`;
		if (!isRecord(item)) {
			throw new UpdateError(`${ctx}: expected object`);
		}
		const repo = requireString(item, "repo", ctx);
		const ref = typeof item.ref === "string" && item.ref.length > 0 ? item.ref : "HEAD";
		const commit = requireString(item, "commit", ctx);
		const committedAt = typeof item.committed_at === "string" ? item.committed_at : "";
		const rawSkills = item.skills;
		if (!Array.isArray(rawSkills)) {
			throw new UpdateError(`${ctx}: "skills" must be an array`);
		}
		const skills: LockSubSkill[] = [];
		for (let j = 0; j < rawSkills.length; j += 1) {
			const entry = rawSkills[j];
			if (!isRecord(entry)) {
				throw new UpdateError(`${ctx}.skills[${j}]: expected object`);
			}
			skills.push({
				path: requireString(entry, "path", `${ctx}.skills[${j}]`),
				name: requireString(entry, "name", `${ctx}.skills[${j}]`),
			});
		}
		sources.push({ repo, ref, commit, committed_at: committedAt, skills });
	}
	return sources;
}

export function subSkillName(
	source: Pick<RouterSource, "repo" | "prefix">,
	folder: string,
): string {
	const normalized = path.posix.normalize(folder.replaceAll("\\", "/"));
	const folderName =
		normalized === "." || normalized === "/" ? "" : path.posix.basename(normalized);
	if (folderName.length > 0 && !source.prefix) {
		return folderName;
	}
	const match = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(source.repo);
	if (!match) {
		throw new UpdateError(`cannot parse owner/repo from ${JSON.stringify(source.repo)}`);
	}
	const owner = match[1] ?? "";
	const repoName = match[2] ?? "";
	const parts = source.prefix ? [owner, repoName] : [repoName];
	const raw = [...parts, folderName].join("-").toLowerCase();
	return raw
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function parseFrontmatter(text: string): Record<string, string> {
	const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
	const fields: Record<string, string> = {};
	if (!match) {
		return fields;
	}
	for (const line of (match[1] ?? "").split(/\r?\n/)) {
		if (line.startsWith(" ") || line.startsWith("\t")) {
			continue;
		}
		const idx = line.indexOf(":");
		if (idx === -1) {
			continue;
		}
		const key = line.slice(0, idx).trim();
		const value = line
			.slice(idx + 1)
			.trim()
			.replace(/^["']+|["']+$/g, "");
		fields[key] = value;
	}
	return fields;
}

export function lintRouterSkill(rootDir: string, names: readonly string[]): string[] {
	const skillMd = path.join(rootDir, "SKILL.md");
	if (!isFile(skillMd)) {
		return ["SKILL.md not found"];
	}
	const text = fs.readFileSync(skillMd, "utf8");
	const problems: string[] = [];
	const fm = parseFrontmatter(text);
	const folderName = path.basename(rootDir);
	if (fm.name !== folderName) {
		problems.push(
			`frontmatter name ${JSON.stringify(fm.name ?? null)} != folder ${JSON.stringify(folderName)}`,
		);
	}
	const description = fm.description ?? "";
	if (description.length === 0 || description.length > 1024) {
		problems.push("frontmatter description must be 1-1024 characters");
	}
	const lineCount = (text.match(/\n/g) ?? []).length;
	if (lineCount > 500) {
		problems.push(`SKILL.md has ${lineCount} lines; keep it under 500`);
	}

	const routePattern = new RegExp(`references/([a-z0-9-]+)/${escapeRegExp(ENTRY)}`, "g");
	const routed = new Set<string>();
	for (const match of text.matchAll(routePattern)) {
		if (match[1]) {
			routed.add(match[1]);
		}
	}
	const expected = new Set(names);
	for (const name of [...expected].filter((n) => !routed.has(n)).sort(compareCodePoints)) {
		problems.push(`missing route: references/${name}/${ENTRY}`);
	}
	for (const name of [...routed].filter((n) => !expected.has(n)).sort(compareCodePoints)) {
		problems.push(`stale route: references/${name}/${ENTRY}`);
	}
	return problems;
}

function reportLint(rootDir: string, names: readonly string[]): number {
	const problems = lintRouterSkill(rootDir, names);
	for (const problem of problems) {
		console.error(`SKILL.md: ${problem}`);
	}
	return problems.length > 0 ? 2 : 0;
}

function fetchRepo(repo: string, ref: string, dest: string): string {
	git(["init", "-q", dest]);
	git(["remote", "add", "origin", repo], dest);
	git(["fetch", "-q", "--depth", "1", "origin", ref], dest);
	git(["checkout", "-q", "FETCH_HEAD"], dest);
	return git(["rev-parse", "HEAD"], dest);
}

export function rewritePathToken(
	text: string,
	oldPath: string,
	newPath: string,
	rooted: boolean,
): string {
	if (rooted) {
		let out = text;
		for (const sep of ["/", "\\"]) {
			out = out.replaceAll(
				`<skill-dir>${sep}${oldPath.replaceAll("/", sep)}`,
				`<skill-dir>${sep}${newPath.replaceAll("/", sep)}`,
			);
		}
		return out;
	}
	const pattern = new RegExp(
		`(?<![\\w/.<>-])(\\./)?${escapeRegExp(oldPath)}(?![\\w/-])`,
		"g",
	);
	return text.replace(pattern, () => newPath);
}

function listFilesRecursive(dir: string): string[] {
	const results: string[] = [];
	const walk = (currentDir: string): void => {
		const entries = fs.readdirSync(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(currentDir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				results.push(full);
			} else if (entry.isSymbolicLink()) {
				if (isDirectory(full)) {
					walk(full);
				} else if (isFile(full)) {
					results.push(full);
				}
			}
		}
	};
	walk(dir);
	return results.sort(compareCodePoints);
}

export function vendorSkill(
	src: string,
	name: string,
	repoRoot: string,
	stage: string,
	skipDirs: ReadonlySet<string> = new Set(),
): void {
	const refDir = path.join(stage, "references", name);
	const scriptDir = path.join(stage, "scripts", name);
	const assetDir = path.join(stage, "assets", name);
	const docs: Array<{ readonly orig: string; readonly dest: string }> = [];
	const moved = new Map<string, string>();
	const ignoredDirs = new Set([...SKIP_DIRS, ...skipDirs]);

	for (const filePath of listFilesRecursive(src)) {
		const relPosix = toPosix(path.relative(src, filePath));
		const relParts = relPosix.split("/");
		const fileName = relParts[relParts.length - 1] ?? "";
		if (
			(relParts.length > 1 && ignoredDirs.has(relParts[0] ?? "")) ||
			relParts.slice(0, -1).some((part) => part.startsWith(".")) ||
			SKIP_FILES.has(fileName) ||
			LICENSE_NAME_SET.has(relPosix)
		) {
			continue;
		}
		let dest: string;
		if (path.extname(fileName) === ".md") {
			dest = path.join(refDir, relPosix === "SKILL.md" ? ENTRY : relPosix);
			docs.push({ orig: filePath, dest });
		} else if (relParts[0] === "assets") {
			dest = path.join(assetDir, ...relParts.slice(1));
			moved.set(filePath, dest);
		} else {
			const parts = relParts[0] === "scripts" ? relParts.slice(1) : relParts;
			dest = path.join(scriptDir, ...parts);
			moved.set(filePath, dest);
		}
		copyFilePreservingMeta(filePath, dest);
	}

	for (const candidate of LICENSE_NAMES) {
		for (const where of [src, repoRoot]) {
			const licSrc = path.join(where, candidate);
			const licDst = path.join(refDir, "LICENSE");
			if (isFile(licSrc) && !fs.existsSync(licDst)) {
				copyFilePreservingMeta(licSrc, licDst);
			}
		}
	}

	for (const { orig, dest } of docs) {
		let text = fs.readFileSync(dest, "utf8");
		const origDir = path.dirname(orig);
		const destDir = path.dirname(dest);
		const oldEntry = toPosix(path.relative(origDir, path.join(src, "SKILL.md")));
		const newEntry = toPosix(path.relative(destDir, path.join(refDir, ENTRY)));

		const entryLinkWithText = new RegExp(
			`\\[(\`?)SKILL\\.md\\1\\]\\((\\./)?${escapeRegExp(oldEntry)}\\)`,
			"g",
		);
		text = text.replace(
			entryLinkWithText,
			(_match, tick: string) => `[${tick}${ENTRY}${tick}](${newEntry})`,
		);
		const entryLinkPlain = new RegExp(`\\]\\((\\./)?${escapeRegExp(oldEntry)}\\)`, "g");
		text = text.replace(entryLinkPlain, () => `](${newEntry})`);

		for (const [oldFile, newFile] of moved) {
			text = rewritePathToken(
				text,
				toPosix(path.relative(src, oldFile)),
				toPosix(path.relative(stage, newFile)),
				true,
			);
			text = rewritePathToken(
				text,
				toPosix(path.relative(origDir, oldFile)),
				toPosix(path.relative(destDir, newFile)),
				false,
			);
			if (origDir !== src) {
				text = rewritePathToken(
					text,
					toPosix(path.relative(src, oldFile)),
					`<skill-dir>/${toPosix(path.relative(stage, newFile))}`,
					false,
				);
			}
		}
		fs.writeFileSync(dest, text, "utf8");
	}
}

function syncRouterSkill(rootDir: string): number {
	const sourcesPath = path.join(rootDir, "sources.json");
	const lockPath = path.join(rootDir, "upstream.lock.json");
	const cfg = parseSourcesConfig(readJsonFile(sourcesPath), sourcesPath);
	const { sources: config, local } = cfg;

	if (config.length === 0 && local.length === 0) {
		throw new UpdateError(`no sources or local sub-skills in ${path.basename(sourcesPath)}`);
	}
	for (const name of local) {
		if (!isFile(path.join(rootDir, "references", name, ENTRY))) {
			throw new UpdateError(`local sub-skill references/${name}/${ENTRY} not found`);
		}
	}

	const prevLock = parseLockConfig(readJsonFile(lockPath), lockPath);
	const oldNames = new Set(prevLock.flatMap((src) => src.skills.map((s) => s.name)));
	const oldCommits = new Map(prevLock.map((src) => [src.repo, src.commit]));
	const localSet = new Set(local);

	const lockSources: LockSource[] = [];
	const info = new Map<string, string>();

	const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sync-router-skill-")));
	try {
		const stage = path.join(tmpDir, "stage");
		fs.mkdirSync(stage, { recursive: true });

		for (let i = 0; i < config.length; i += 1) {
			const source = config[i];
			if (!source) {
				continue;
			}
			const clone = path.join(tmpDir, `clone-${i}`);
			const commit = fetchRepo(source.repo, source.ref, clone);

			let folders: readonly string[];
			if (source.discovery.kind === "manifest") {
				const manifestPath = path.join(clone, source.discovery.manifest);
				if (!isFile(manifestPath)) {
					throw new UpdateError(`${source.repo}: manifest not found: ${source.discovery.manifest}`);
				}
				const manifestData = readJsonFile(manifestPath);
				if (!isRecord(manifestData)) {
					throw new UpdateError(
						`${source.repo}: manifest must be a JSON object: ${source.discovery.manifest}`,
					);
				}
				const rawSkills = requireStringArray(manifestData, "skills", source.discovery.manifest);
				folders = rawSkills.map((p) => path.posix.normalize(p.replaceAll("\\", "/")));
			} else {
				folders = source.discovery.skills;
			}

			const skills: LockSubSkill[] = [];
			for (const folder of folders) {
				const src = path.join(clone, folder);
				const srcSkillMd = path.join(src, "SKILL.md");
				if (!isFile(srcSkillMd)) {
					throw new UpdateError(`${source.repo}: ${folder} has no SKILL.md`);
				}
				const name = subSkillName(source, folder);
				if (info.has(name) || localSet.has(name)) {
					throw new UpdateError(`duplicate sub-skill name ${name}`);
				}
				vendorSkill(src, name, clone, stage, new Set(source.skipDirs));
				const fm = parseFrontmatter(fs.readFileSync(srcSkillMd, "utf8"));
				const kind =
					fm["disable-model-invocation"] === "true" ? "user-invoked" : "model-invoked";
				info.set(name, `[${kind}] ${fm.description ?? ""}`);
				skills.push({ path: folder, name });
			}

			lockSources.push({
				repo: source.repo,
				ref: source.ref,
				commit,
				committed_at: git(["log", "-1", "--format=%cI"], clone),
				skills,
			});
			const oldCommit = oldCommits.get(source.repo) ?? "none";
			console.log(`${source.repo} ${oldCommit.slice(0, 7)} -> ${commit.slice(0, 7)}`);
		}

		fs.writeFileSync(
			path.join(stage, "upstream.lock.json"),
			`${JSON.stringify({ sources: lockSources }, null, 2)}\n`,
			"utf8",
		);

		for (const name of local) {
			for (const kind of OUTPUT_DIRS) {
				const localSrc = path.join(rootDir, kind, name);
				if (isDirectory(localSrc)) {
					const localDst = path.join(stage, kind, name);
					fs.mkdirSync(path.dirname(localDst), { recursive: true });
					fs.cpSync(localSrc, localDst, { recursive: true, preserveTimestamps: true });
				}
			}
		}

		for (const kind of OUTPUT_DIRS) {
			const out = path.join(rootDir, kind);
			if (isDirectory(out)) {
				for (const entry of fs.readdirSync(out, { withFileTypes: true })) {
					const childPath = path.join(out, entry.name);
					if (entry.isDirectory()) {
						fs.rmSync(childPath, { recursive: true, force: true });
					}
				}
				if (fs.readdirSync(out).length === 0) {
					fs.rmdirSync(out);
				}
			}
		}

		for (const entry of fs.readdirSync(stage, { withFileTypes: true })) {
			const childPath = path.join(stage, entry.name);
			const destPath = path.join(rootDir, entry.name);
			if (entry.isDirectory() && fs.existsSync(destPath)) {
				for (const sub of fs.readdirSync(childPath)) {
					movePath(path.join(childPath, sub), path.join(destPath, sub));
				}
			} else {
				if (fs.existsSync(destPath)) {
					fs.rmSync(destPath, { recursive: true, force: true });
				}
				movePath(childPath, destPath);
			}
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	const newNames = new Set(info.keys());
	for (const name of [...newNames].filter((n) => !oldNames.has(n)).sort(compareCodePoints)) {
		console.log(`  added ${name}: ${info.get(name) ?? ""}`);
	}
	for (const name of [...oldNames].filter((n) => !newNames.has(n)).sort(compareCodePoints)) {
		console.log(`  removed ${name}`);
	}
	return reportLint(rootDir, [...info.keys(), ...local]);
}

function checkRouterSkill(rootDir: string): number {
	const sourcesPath = path.join(rootDir, "sources.json");
	const lockPath = path.join(rootDir, "upstream.lock.json");
	const cfg = parseSourcesConfig(readJsonFile(sourcesPath), sourcesPath);
	const lockedList = parseLockConfig(readJsonFile(lockPath), lockPath);
	const locked = new Map(lockedList.map((src) => [src.repo, src]));

	let behind = 0;
	for (const source of cfg.sources) {
		const out = git(["ls-remote", source.repo, source.ref])
			.split(/\s+/)
			.filter((token) => token.length > 0);
		if (out.length === 0) {
			throw new UpdateError(`ref ${JSON.stringify(source.ref)} not found on ${source.repo}`);
		}
		const remoteHead = out[0] ?? "";
		const lockedEntry = locked.get(source.repo);
		const have = lockedEntry?.commit ?? "none";
		if (remoteHead === have && lockedEntry?.ref === source.ref) {
			console.log(`${source.repo}: up to date at ${have.slice(0, 7)}`);
		} else {
			console.log(
				`${source.repo}: ${source.ref} is at ${remoteHead.slice(0, 7)}; lock is ${have.slice(0, 7)}`,
			);
			behind = 1;
		}
	}
	return behind;
}

const USAGE = `Usage: node sync-router-skill.ts [skill-dir] [--check | --lint] [-h | --help]

Sync vendored sub-skills listed in sources.json into a router skill directory.
Defaults to the current working directory when [skill-dir] is omitted.

Options:
  --check     Exit 1 if any source moved past upstream.lock.json
  --lint      Only check SKILL.md routing table against upstream.lock.json and local sub-skills
  -h, --help  Show this help message

Exit codes: 0 ok, 1 upstream ahead (--check), 2 SKILL.md routing out of sync, 3 error.`;

export function runCli(argv: readonly string[], cwd: string = process.cwd()): number {
	let parsed: {
		values: {
			check?: boolean;
			lint?: boolean;
			help?: boolean;
		};
		positionals: string[];
	};
	try {
		parsed = parseArgs({
			args: [...argv],
			options: {
				check: { type: "boolean", default: false },
				lint: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
			strict: true,
			allowPositionals: true,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new UpdateError(msg);
	}

	if (parsed.values.help) {
		console.log(USAGE);
		return 0;
	}

	if (parsed.values.check && parsed.values.lint) {
		throw new UpdateError("--check and --lint are mutually exclusive");
	}
	if (parsed.positionals.length > 1) {
		throw new UpdateError(`expected at most one [skill-dir] argument, got ${parsed.positionals.length}`);
	}

	const rawTarget = parsed.positionals[0];
	const rootDir = rawTarget !== undefined ? path.resolve(cwd, rawTarget) : path.resolve(cwd);
	if (!isDirectory(rootDir)) {
		throw new UpdateError(`skill directory not found: ${rootDir}`);
	}

	if (parsed.values.check) {
		return checkRouterSkill(rootDir);
	}
	if (parsed.values.lint) {
		const sourcesPath = path.join(rootDir, "sources.json");
		const lockPath = path.join(rootDir, "upstream.lock.json");
		const cfg = parseSourcesConfig(readJsonFile(sourcesPath), sourcesPath);
		const lockSources = parseLockConfig(readJsonFile(lockPath), lockPath);
		const lockedNames = lockSources.flatMap((src) => src.skills.map((s) => s.name));
		return reportLint(rootDir, [...lockedNames, ...cfg.local]);
	}
	return syncRouterSkill(rootDir);
}

function isDirectEntrypoint(importMetaUrl: string): boolean {
	const argvEntry = process.argv[1];
	if (argvEntry === undefined) {
		return false;
	}
	try {
		return fs.realpathSync(argvEntry) === fs.realpathSync(fileURLToPath(importMetaUrl));
	} catch {
		return path.resolve(argvEntry) === path.resolve(fileURLToPath(importMetaUrl));
	}
}

if (isDirectEntrypoint(import.meta.url)) {
	try {
		process.exitCode = runCli(process.argv.slice(2));
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`error: ${msg}`);
		process.exitCode = 3;
	}
}
