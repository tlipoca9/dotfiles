#!/usr/bin/env node
/**
 * Sync vendored upstream skill packs listed in sources.json into ~/.agents/vendor/.
 *
 * Tracked in dotfiles: sources.json, upstream.lock.json, sync.ts.
 * Generated locally (not committed to dotfiles): <pack>/references/<skill>/,
 * <pack>/.synced-commit.
 *
 * Each upstream skill's SKILL.md is copied as INSTRUCTIONS.md under
 * <pack>/references/<skill>/ so harnesses never auto-register vendored packs as
 * top-level skills. Add a new author/pack by appending one entry to sources.json.
 *
 * Discovery modes per pack entry (set exactly one):
 *   - "manifest": path to JSON with a "skills" array (e.g. .claude-plugin/plugin.json)
 *   - "skillsDir": directory whose immediate child folders containing SKILL.md are synced
 *   - "skills": explicit list of skill folder paths in the repo
 *
 * Usage:
 *   node sync.ts                sync all packs to latest upstream and update upstream.lock.json
 *   node sync.ts --locked       sync local packs to exact commits pinned in upstream.lock.json
 *   node sync.ts --check        exit 1 if any pack's upstream moved past upstream.lock.json
 *   node sync.ts --pack <name>  sync or check only the named pack
 *
 * Exit codes: 0 ok, 1 upstream ahead (--check), 3 error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const ENTRY = "INSTRUCTIONS.md";
export const SYNCED_MARKER = ".synced-commit";
const SKIP_FILES = new Set(["AGENTS.md", "CLAUDE.md", ".DS_Store"]);
const LICENSE_NAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"] as const;

export type PackDiscovery =
	| { readonly kind: "manifest"; readonly manifest: string }
	| { readonly kind: "skillsDir"; readonly skillsDir: string }
	| { readonly kind: "skills"; readonly skills: readonly string[] };

export interface PackConfig {
	readonly name: string;
	readonly repo: string;
	readonly ref: string;
	readonly discovery: PackDiscovery;
}

export interface LockSkillEntry {
	readonly name: string;
	readonly path: string;
}

export interface LockPack {
	readonly name: string;
	readonly repo: string;
	readonly ref: string;
	readonly commit: string;
	readonly committed_at: string;
	readonly skills: readonly LockSkillEntry[];
}

export interface DiscoveredSkill {
	readonly name: string;
	readonly folder: string;
}

export class SyncError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SyncError";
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

function copyFilePreservingMeta(srcFile: string, dstFile: string): void {
	fs.mkdirSync(path.dirname(dstFile), { recursive: true });
	fs.copyFileSync(srcFile, dstFile);
	const stat = fs.statSync(srcFile);
	fs.chmodSync(dstFile, stat.mode);
	fs.utimesSync(dstFile, stat.atime, stat.mtime);
}

function git(args: readonly string[], cwd?: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
	});
	if (result.error) {
		throw new SyncError(`git ${args.join(" ")}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		const detail = (result.stderr ?? "").trim() || `exited with code ${result.status ?? "unknown"}`;
		throw new SyncError(`git ${args.join(" ")}: ${detail}`);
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
		throw new SyncError(`invalid JSON in ${filePath}: ${msg}`);
	}
}

function requireString(obj: Record<string, unknown>, key: string, context: string): string {
	const value = obj[key];
	if (typeof value !== "string" || value.length === 0) {
		throw new SyncError(`${context}: missing or invalid string field ${JSON.stringify(key)}`);
	}
	return value;
}

function requireStringArray(obj: Record<string, unknown>, key: string, context: string): string[] {
	const value = obj[key];
	if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
		throw new SyncError(`${context}: field ${JSON.stringify(key)} must be an array of strings`);
	}
	return value;
}

export function parseSourcesConfig(raw: unknown, sourcePath: string): PackConfig[] {
	if (!isRecord(raw)) {
		throw new SyncError(`${sourcePath}: expected JSON object`);
	}
	const rawPacks = raw.packs ?? [];
	if (!Array.isArray(rawPacks)) {
		throw new SyncError(`${sourcePath}: "packs" must be an array`);
	}
	const packs: PackConfig[] = [];
	for (let i = 0; i < rawPacks.length; i += 1) {
		const item = rawPacks[i];
		const ctx = `${sourcePath}: packs[${i}]`;
		if (!isRecord(item)) {
			throw new SyncError(`${ctx}: expected object`);
		}
		const name = requireString(item, "name", ctx);
		const repo = requireString(item, "repo", ctx);
		const refVal = item.ref;
		if (refVal !== undefined && (typeof refVal !== "string" || refVal.length === 0)) {
			throw new SyncError(`${ctx}: "ref" must be a non-empty string`);
		}
		const ref = refVal ?? "HEAD";

		const modeKeys = (["manifest", "skillsDir", "skills"] as const).filter(
			(k) => item[k] !== undefined,
		);
		if (modeKeys.length !== 1) {
			throw new SyncError(
				`pack ${JSON.stringify(name)} must set exactly one of manifest/skillsDir/skills`,
			);
		}
		let discovery: PackDiscovery;
		const mode = modeKeys[0];
		if (mode === "manifest") {
			discovery = { kind: "manifest", manifest: requireString(item, "manifest", ctx) };
		} else if (mode === "skillsDir") {
			discovery = { kind: "skillsDir", skillsDir: requireString(item, "skillsDir", ctx) };
		} else {
			discovery = { kind: "skills", skills: requireStringArray(item, "skills", ctx) };
		}
		packs.push({ name, repo, ref, discovery });
	}
	return packs;
}

export function parseLockConfig(raw: unknown, lockPath: string): Map<string, LockPack> {
	if (!isRecord(raw)) {
		throw new SyncError(`${lockPath}: expected JSON object`);
	}
	const rawPacks = raw.packs ?? [];
	if (!Array.isArray(rawPacks)) {
		throw new SyncError(`${lockPath}: "packs" must be an array`);
	}
	const byName = new Map<string, LockPack>();
	for (let i = 0; i < rawPacks.length; i += 1) {
		const item = rawPacks[i];
		const ctx = `${lockPath}: packs[${i}]`;
		if (!isRecord(item)) {
			throw new SyncError(`${ctx}: expected object`);
		}
		const name = requireString(item, "name", ctx);
		const repo = requireString(item, "repo", ctx);
		const ref = typeof item.ref === "string" && item.ref.length > 0 ? item.ref : "HEAD";
		const commit = requireString(item, "commit", ctx);
		const committedAt = typeof item.committed_at === "string" ? item.committed_at : "";
		const rawSkills = item.skills ?? [];
		if (!Array.isArray(rawSkills)) {
			throw new SyncError(`${ctx}: "skills" must be an array`);
		}
		const skills: LockSkillEntry[] = [];
		for (let j = 0; j < rawSkills.length; j += 1) {
			const entry = rawSkills[j];
			if (!isRecord(entry)) {
				throw new SyncError(`${ctx}.skills[${j}]: expected object`);
			}
			skills.push({
				name: requireString(entry, "name", `${ctx}.skills[${j}]`),
				path: requireString(entry, "path", `${ctx}.skills[${j}]`),
			});
		}
		byName.set(name, {
			name,
			repo,
			ref,
			commit,
			committed_at: committedAt,
			skills,
		});
	}
	return byName;
}

function remoteCommit(repo: string, ref: string): string {
	const out = git(["ls-remote", repo, ref]);
	if (out.length === 0) {
		throw new SyncError(`cannot resolve ${JSON.stringify(ref)} in ${repo}`);
	}
	const firstLine = out.split(/\r?\n/)[0] ?? "";
	const commit = firstLine.trim().split(/\s+/)[0] ?? "";
	if (commit.length === 0) {
		throw new SyncError(`cannot resolve ${JSON.stringify(ref)} in ${repo}`);
	}
	return commit;
}

export function discoverSkills(repoDir: string, pack: PackConfig): DiscoveredSkill[] {
	const folders: string[] = [];
	if (pack.discovery.kind === "manifest") {
		const manifestPath = path.join(repoDir, pack.discovery.manifest);
		if (!isFile(manifestPath)) {
			throw new SyncError(`manifest not found: ${pack.discovery.manifest}`);
		}
		const data = readJsonFile(manifestPath);
		if (!isRecord(data)) {
			throw new SyncError(`manifest must be a JSON object: ${pack.discovery.manifest}`);
		}
		const rels =
			data.skills === undefined
				? []
				: requireStringArray(data, "skills", pack.discovery.manifest);
		for (const rel of rels) {
			folders.push(path.resolve(repoDir, rel));
		}
	} else if (pack.discovery.kind === "skillsDir") {
		const base = path.resolve(repoDir, pack.discovery.skillsDir);
		if (!isDirectory(base)) {
			throw new SyncError(`skillsDir not found: ${pack.discovery.skillsDir}`);
		}
		const entries = fs.readdirSync(base).sort(compareCodePoints);
		for (const entryName of entries) {
			if (entryName.startsWith(".")) {
				continue;
			}
			const child = path.join(base, entryName);
			if (isDirectory(child) && isFile(path.join(child, "SKILL.md"))) {
				folders.push(child);
			}
		}
	} else {
		for (const rel of pack.discovery.skills) {
			folders.push(path.resolve(repoDir, rel));
		}
	}

	const result: DiscoveredSkill[] = [];
	const seen = new Set<string>();
	for (const folder of folders) {
		if (!isFile(path.join(folder, "SKILL.md"))) {
			throw new SyncError(`missing SKILL.md in ${folder}`);
		}
		const name = path.basename(folder);
		if (seen.has(name)) {
			throw new SyncError(
				`duplicate skill name ${JSON.stringify(name)} in pack ${JSON.stringify(pack.name)}`,
			);
		}
		seen.add(name);
		result.push({ name, folder });
	}
	return result;
}

export function copySkill(src: string, dst: string, repoRoot: string): void {
	fs.mkdirSync(dst, { recursive: true });
	const walk = (currentDir: string): void => {
		const entries = fs.readdirSync(currentDir, { withFileTypes: true });
		const dirs: string[] = [];
		const files: string[] = [];
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!entry.name.startsWith(".") && entry.name !== "__pycache__") {
					dirs.push(entry.name);
				}
			} else if (entry.isFile()) {
				files.push(entry.name);
			} else if (entry.isSymbolicLink()) {
				const full = path.join(currentDir, entry.name);
				if (isDirectory(full)) {
					if (!entry.name.startsWith(".") && entry.name !== "__pycache__") {
						dirs.push(entry.name);
					}
				} else if (isFile(full)) {
					files.push(entry.name);
				}
			}
		}
		dirs.sort(compareCodePoints);
		files.sort(compareCodePoints);

		const relRoot = path.relative(src, currentDir);
		for (const fname of files) {
			if (fname.startsWith(".") || SKIP_FILES.has(fname)) {
				continue;
			}
			const srcFile = path.join(currentDir, fname);
			const outName = relRoot === "" && fname === "SKILL.md" ? ENTRY : fname;
			const outFile = path.join(dst, relRoot, outName);
			copyFilePreservingMeta(srcFile, outFile);
		}
		for (const dirName of dirs) {
			walk(path.join(currentDir, dirName));
		}
	};
	walk(src);

	const hasLicense = LICENSE_NAMES.some((lic) => fs.existsSync(path.join(dst, lic)));
	if (!hasLicense) {
		let cur = path.resolve(src);
		const resolvedRoot = path.resolve(repoRoot);
		while (true) {
			const found = LICENSE_NAMES.map((lic) => path.join(cur, lic)).find((p) => isFile(p));
			if (found !== undefined) {
				copyFilePreservingMeta(found, path.join(dst, "LICENSE"));
				break;
			}
			const parent = path.dirname(cur);
			if (cur === resolvedRoot || parent === cur) {
				break;
			}
			cur = parent;
		}
	}
}

function cloneAt(repo: string, targetRef: string, repoDir: string, isCommit: boolean): void {
	if (isCommit) {
		fs.mkdirSync(repoDir, { recursive: true });
		git(["init", "-q"], repoDir);
		git(["remote", "add", "origin", repo], repoDir);
		git(["fetch", "--depth", "1", "origin", targetRef], repoDir);
		git(["checkout", "-q", "FETCH_HEAD"], repoDir);
		return;
	}

	git(["clone", "--depth", "1", repo, repoDir]);
	if (targetRef !== "HEAD") {
		git(["fetch", "--depth", "1", "origin", targetRef], repoDir);
		git(["checkout", "-q", "FETCH_HEAD"], repoDir);
	}
}

export function syncPack(
	rootDir: string,
	pack: PackConfig,
	prevLock: LockPack | undefined,
	locked: boolean,
): LockPack {
	const packDir = path.join(rootDir, pack.name);
	const refsDir = path.join(packDir, "references");
	const marker = path.join(packDir, SYNCED_MARKER);
	const lockPath = path.join(rootDir, "upstream.lock.json");

	const targetCommit = locked ? prevLock?.commit : undefined;
	if (locked) {
		if (!targetCommit || !prevLock) {
			throw new SyncError(`pack ${JSON.stringify(pack.name)} has no pinned commit in ${lockPath}`);
		}
		if (
			isFile(marker) &&
			fs.readFileSync(marker, "utf8").trim() === targetCommit &&
			isDirectory(refsDir)
		) {
			console.log(`[${pack.name}] locked commit already synced (${targetCommit.slice(0, 10)})`);
			return prevLock;
		}
	}

	const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `vendor-${pack.name}-`)));
	try {
		const repoDir = path.resolve(tmpDir, "repo");
		if (targetCommit) {
			cloneAt(pack.repo, targetCommit, repoDir, true);
		} else {
			cloneAt(pack.repo, pack.ref, repoDir, false);
		}

		const commit = git(["rev-parse", "HEAD"], repoDir);
		const committedAt = git(["show", "-s", "--format=%cI", "HEAD"], repoDir);
		const skills = discoverSkills(repoDir, pack);

		if (fs.existsSync(refsDir)) {
			fs.rmSync(refsDir, { recursive: true, force: true });
		}
		fs.mkdirSync(refsDir, { recursive: true });

		const skillEntries: LockSkillEntry[] = [];
		for (const skill of skills) {
			copySkill(skill.folder, path.join(refsDir, skill.name), repoDir);
			const rel = toPosix(path.relative(repoDir, skill.folder));
			skillEntries.push({ name: skill.name, path: rel });
		}

		fs.writeFileSync(marker, `${commit}\n`, "utf8");

		const prevCommit = prevLock?.commit ?? "<none>";
		const prevNames = new Set((prevLock?.skills ?? []).map((s) => s.name));
		const currNames = new Set(skillEntries.map((s) => s.name));
		const added = [...currNames].filter((n) => !prevNames.has(n)).sort(compareCodePoints);
		const removed = [...prevNames].filter((n) => !currNames.has(n)).sort(compareCodePoints);

		const modeTag = locked ? "locked " : "";
		console.log(
			`[${pack.name}] ${modeTag}${prevCommit.slice(0, 10)} -> ${commit.slice(0, 10)} (${skillEntries.length} skills)`,
		);
		if (added.length > 0) {
			const suffix = added.length > 10 ? " ..." : "";
			console.log(`  + added (${added.length}): ${added.slice(0, 10).join(", ")}${suffix}`);
		}
		if (removed.length > 0) {
			const suffix = removed.length > 10 ? " ..." : "";
			console.log(`  - removed (${removed.length}): ${removed.slice(0, 10).join(", ")}${suffix}`);
		}

		return {
			name: pack.name,
			repo: pack.repo,
			ref: pack.ref,
			commit,
			committed_at: committedAt,
			skills: skillEntries,
		};
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function checkPacks(packs: readonly PackConfig[], lockByName: ReadonlyMap<string, LockPack>): number {
	let ahead = false;
	for (const pack of packs) {
		const lockedCommit = lockByName.get(pack.name)?.commit;
		const latest = remoteCommit(pack.repo, pack.ref);
		if (lockedCommit !== latest) {
			console.log(
				`[${pack.name}] OUT OF DATE: locked=${(lockedCommit ?? "<none>").slice(0, 10)} remote=${latest.slice(0, 10)}`,
			);
			ahead = true;
		} else {
			console.log(`[${pack.name}] up to date (${latest.slice(0, 10)})`);
		}
	}
	return ahead ? 1 : 0;
}

const USAGE = `Usage: node sync.ts [--check | --locked] [--pack <name>] [-h | --help]

Sync vendored upstream skill packs listed in sources.json.

Options:
  --check        Exit 1 if any pack's upstream moved past upstream.lock.json
  --locked       Sync local directories to exact commits in upstream.lock.json
  --pack <name>  Sync or check only the named pack
  -h, --help     Show this help message

Exit codes: 0 ok, 1 upstream ahead (--check), 3 error.`;

export function runCli(argv: readonly string[], rootDir: string): number {
	let parsed: {
		values: {
			check?: boolean;
			locked?: boolean;
			pack?: string;
			help?: boolean;
		};
	};
	try {
		parsed = parseArgs({
			args: [...argv],
			options: {
				check: { type: "boolean", default: false },
				locked: { type: "boolean", default: false },
				pack: { type: "string" },
				help: { type: "boolean", short: "h", default: false },
			},
			strict: true,
			allowPositionals: false,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new SyncError(msg);
	}

	if (parsed.values.help) {
		console.log(USAGE);
		return 0;
	}

	const check = Boolean(parsed.values.check);
	const locked = Boolean(parsed.values.locked);
	const packFilter = parsed.values.pack;

	if (check && locked) {
		throw new SyncError("--check and --locked are mutually exclusive");
	}
	if (packFilter !== undefined && packFilter.trim() === "") {
		throw new SyncError("--pack requires a non-empty pack name");
	}

	const sourcesPath = path.join(rootDir, "sources.json");
	const lockPath = path.join(rootDir, "upstream.lock.json");

	if (!isFile(sourcesPath)) {
		throw new SyncError(`missing ${sourcesPath}`);
	}

	const allPacks = parseSourcesConfig(readJsonFile(sourcesPath), sourcesPath);
	const packs =
		packFilter !== undefined ? allPacks.filter((p) => p.name === packFilter) : allPacks;
	if (packFilter !== undefined && packs.length === 0) {
		throw new SyncError(`unknown pack: ${packFilter}`);
	}

	const lockByName = parseLockConfig(readJsonFile(lockPath), lockPath);

	if (check) {
		return checkPacks(packs, lockByName);
	}

	for (const pack of packs) {
		lockByName.set(pack.name, syncPack(rootDir, pack, lockByName.get(pack.name), locked));
	}

	if (!locked) {
		const ordered = allPacks
			.map((p) => lockByName.get(p.name))
			.filter((entry): entry is LockPack => entry !== undefined);
		fs.writeFileSync(lockPath, `${JSON.stringify({ packs: ordered }, null, 2)}\n`, "utf8");
	}
	return 0;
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
		const rootDir = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
		process.exitCode = runCli(process.argv.slice(2), rootDir);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`error: ${msg}`);
		process.exitCode = 3;
	}
}
