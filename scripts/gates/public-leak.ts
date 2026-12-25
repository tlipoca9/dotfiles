import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
	ALLOWLISTED_PUBLIC_IDENTIFIERS,
	BANNED_LEAK_PATTERNS,
	BEARER_LITERAL_REGEX,
	BEARER_OPAQUE_MIN_LENGTH,
	KNOWN_SECRET_TOKEN_PREFIX_REGEX,
	LEAK_PATTERN_FILE_REL,
	SYNTHETIC_BEARER_PLACEHOLDER_REGEX,
} from "./leak-patterns.ts";

export interface LeakFinding {
	readonly file: string;
	readonly line: number;
	readonly ruleId: string;
	readonly message: string;
}

export interface ChezmoiHomeEntry {
	readonly sourceRel: string;
	readonly targetRel: string;
	readonly isEncrypted: boolean;
}

export interface ParsedChezmoiIgnore {
	readonly workOnlyPathLines: ReadonlyMap<number, string>;
	readonly workTargets: readonly string[];
	readonly structuralErrors: readonly LeakFinding[];
}

export interface PublicLeakReport {
	readonly scannedFiles: number;
	readonly workIgnoredTargets: readonly string[];
	readonly findings: readonly LeakFinding[];
}

const CHEZMOIIGNORE_REL = "home/.chezmoiignore";
const WORK_BLOCK_OPEN_RE = /^\{\{-?\s*if\s+not\s+(?:\.work|\$work)\s*-?\}\}$/;
const TEMPLATE_IF_OPEN_RE = /^\{\{-?\s*(?:if|range|with|define|block)\b/;
const TEMPLATE_ELSE_RE = /^\{\{-?\s*else\b/;
const TEMPLATE_END_RE = /^\{\{-?\s*end\s*-?\}\}$/;
const TEMPLATE_DIRECTIVE_RE = /\{\{.*\}\}/;
const AGE_ARMOR_HEADER = "-----BEGIN AGE ENCRYPTED FILE-----";
const AGE_BINARY_HEADER = "age-encryption.org/v1";

const DIR_PREFIXES = [
	"remove_",
	"external_",
	"exact_",
	"readonly_",
	"private_",
	"empty_",
] as const;

const FILE_PREFIXES = [
	"create_",
	"modify_",
	"remove_",
	"symlink_",
	"encrypted_",
	"private_",
	"readonly_",
	"empty_",
	"executable_",
] as const;

function stripDirAttributes(segment: string): string {
	let rest = segment;
	let changed = true;
	while (changed) {
		changed = false;
		for (const prefix of DIR_PREFIXES) {
			if (rest.startsWith(prefix)) {
				rest = rest.slice(prefix.length);
				changed = true;
			}
		}
	}
	if (rest.startsWith("literal_")) {
		return rest.slice("literal_".length);
	}
	if (rest.startsWith("dot_")) {
		return `.${rest.slice("dot_".length)}`;
	}
	return rest;
}

/**
 * Decodes a tracked source path under `home/` (e.g.
 * `home/dot_config/private_mcphub/encrypted_private_config.json.age`) into its
 * deployed relative target path (`.config/mcphub/config.json`) and reports
 * whether the source file is an age-encrypted file (`encrypted_*.age`).
 *
 * Returns `null` for chezmoi control files (`.chezmoi*`) and `.work/**` sources
 * that are never deployed as normal targets.
 */
export function decodeChezmoiHomeFile(repoRelPath: string): ChezmoiHomeEntry | null {
	if (!repoRelPath.startsWith("home/")) {
		return null;
	}
	const underHome = repoRelPath.slice("home/".length);
	if (
		underHome.startsWith(".chezmoi") ||
		underHome === ".work" ||
		underHome.startsWith(".work/")
	) {
		return null;
	}

	const parts = underHome.split("/");
	const dirParts = parts.slice(0, -1).map(stripDirAttributes);
	let fileName = parts[parts.length - 1];

	let hasEncryptedPrefix = false;
	let changed = true;
	while (changed) {
		changed = false;
		for (const prefix of FILE_PREFIXES) {
			if (fileName.startsWith(prefix)) {
				if (prefix === "encrypted_") {
					hasEncryptedPrefix = true;
				}
				fileName = fileName.slice(prefix.length);
				changed = true;
			}
		}
	}

	if (fileName.startsWith("literal_")) {
		fileName = fileName.slice("literal_".length);
	} else if (fileName.startsWith("dot_")) {
		fileName = `.${fileName.slice("dot_".length)}`;
	}

	let hasAgeSuffix = false;
	if (fileName.endsWith(".age")) {
		hasAgeSuffix = true;
		fileName = fileName.slice(0, -".age".length);
	}
	if (fileName.endsWith(".tmpl")) {
		fileName = fileName.slice(0, -".tmpl".length);
	}

	const targetRel = [...dirParts, fileName].join("/");
	return {
		sourceRel: repoRelPath,
		targetRel,
		isEncrypted: hasEncryptedPrefix && hasAgeSuffix,
	};
}

/**
 * Parses `home/.chezmoiignore` to locate non-comment path lines inside the
 * `{{- if not .work }}` block. Comments, template directives, and all lines
 * outside that block remain subject to the full leak text scan.
 */
export function parseChezmoiIgnoreWorkBlock(
	content: string,
	filePath = CHEZMOIIGNORE_REL,
): ParsedChezmoiIgnore {
	const lines = content.split(/\r?\n/);
	const workOnlyPathLines = new Map<number, string>();
	const workTargets: string[] = [];
	const structuralErrors: LeakFinding[] = [];

	let insideWorkBlock = false;
	let nestedDepth = 0;

	for (let i = 0; i < lines.length; i++) {
		const lineNo = i + 1;
		const trimmed = lines[i].trim();

		if (!insideWorkBlock) {
			if (WORK_BLOCK_OPEN_RE.test(trimmed)) {
				insideWorkBlock = true;
				nestedDepth = 0;
			}
			continue;
		}

		if (TEMPLATE_END_RE.test(trimmed)) {
			if (nestedDepth === 0) {
				insideWorkBlock = false;
			} else {
				nestedDepth--;
			}
			continue;
		}

		if (TEMPLATE_ELSE_RE.test(trimmed)) {
			if (nestedDepth === 0) {
				insideWorkBlock = false;
			}
			continue;
		}

		if (TEMPLATE_IF_OPEN_RE.test(trimmed)) {
			nestedDepth++;
			continue;
		}

		// Empty lines, comments, and template directives inside `!work` are NOT
		// carved out as path lines; comments and directives still get text-scanned.
		if (trimmed === "" || trimmed.startsWith("#") || TEMPLATE_DIRECTIVE_RE.test(trimmed)) {
			continue;
		}

		// Reject inline comments or whitespace inside a carved-out path rule so
		// arbitrary prose cannot be smuggled onto an exempted path line.
		if (/\s|#/.test(trimmed)) {
			structuralErrors.push({
				file: filePath,
				line: lineNo,
				ruleId: "chezmoiignore-work-path-syntax",
				message: `Work-gated ignore path "${trimmed}" must be a plain path without whitespace or inline comments`,
			});
			continue;
		}

		workOnlyPathLines.set(lineNo, trimmed);
		const baseTarget = trimmed.endsWith("/**")
			? trimmed.slice(0, -"/**".length)
			: trimmed;
		if (!workTargets.includes(baseTarget)) {
			workTargets.push(baseTarget);
		}
	}

	if (insideWorkBlock) {
		structuralErrors.push({
			file: filePath,
			line: lines.length,
			ruleId: "chezmoiignore-unclosed-work-block",
			message: "Unclosed `if not .work` block in home/.chezmoiignore",
		});
	}

	return {
		workOnlyPathLines,
		workTargets,
		structuralErrors,
	};
}

/**
 * Validates the structural invariant for every carved-out `!work` ignore path:
 * every listed target (stripping trailing `/**`) must resolve to at least one
 * tracked file in `home/`, and 100% of matching files must be `encrypted_*.age`.
 */
export function validateChezmoiIgnoreWorkInvariant(
	parsed: ParsedChezmoiIgnore,
	trackedRepoFiles: readonly string[],
	filePath = CHEZMOIIGNORE_REL,
): LeakFinding[] {
	const findings: LeakFinding[] = [...parsed.structuralErrors];
	const homeEntries: ChezmoiHomeEntry[] = [];
	for (const rel of trackedRepoFiles) {
		const decoded = decodeChezmoiHomeFile(rel);
		if (decoded !== null) {
			homeEntries.push(decoded);
		}
	}

	for (const [lineNo, rawPattern] of parsed.workOnlyPathLines.entries()) {
		if (rawPattern.startsWith("!")) {
			findings.push({
				file: filePath,
				line: lineNo,
				ruleId: "chezmoiignore-work-negation",
				message: `Negated ignore pattern "${rawPattern}" is not allowed inside the !work block`,
			});
			continue;
		}

		const isDirGlob = rawPattern.endsWith("/**");
		const baseTarget = isDirGlob
			? rawPattern.slice(0, -"/**".length)
			: rawPattern;

		if (baseTarget.includes("*") || baseTarget.includes("?")) {
			findings.push({
				file: filePath,
				line: lineNo,
				ruleId: "chezmoiignore-work-wildcard",
				message: `Unsupported wildcard in !work ignore rule "${rawPattern}"; use exact paths or "<dir>/**"`,
			});
			continue;
		}

		const matches = homeEntries.filter((entry) =>
			isDirGlob
				? entry.targetRel.startsWith(`${baseTarget}/`)
				: entry.targetRel === baseTarget || entry.targetRel.startsWith(`${baseTarget}/`),
		);

		if (matches.length === 0) {
			findings.push({
				file: filePath,
				line: lineNo,
				ruleId: "chezmoiignore-work-unmatched-target",
				message: `Work-gated ignore rule "${rawPattern}" does not match any tracked file under home/`,
			});
			continue;
		}

		for (const match of matches) {
			if (!match.isEncrypted) {
				findings.push({
					file: filePath,
					line: lineNo,
					ruleId: "chezmoiignore-work-plaintext-file",
					message: `Work-gated ignore rule "${rawPattern}" covers plaintext source file "${match.sourceRel}"; every file behind !work must be encrypted_*.age`,
				});
			}
		}
	}

	return findings;
}

function redactAllowlistedIdentifiers(line: string): string {
	let sanitized = line;
	for (const allowed of ALLOWLISTED_PUBLIC_IDENTIFIERS) {
		if (sanitized.includes(allowed)) {
			sanitized = sanitized.split(allowed).join(" ".repeat(allowed.length));
		}
	}
	return sanitized;
}

function isSuspiciousBearerToken(token: string): boolean {
	if (KNOWN_SECRET_TOKEN_PREFIX_REGEX.test(token)) {
		return true;
	}
	if (token.length < BEARER_OPAQUE_MIN_LENGTH) {
		return false;
	}
	if (SYNTHETIC_BEARER_PLACEHOLDER_REGEX.test(token)) {
		return false;
	}
	return true;
}

/**
 * Scans a single text file line-by-line against all Gate 4 leak patterns.
 */
export function scanTextForLeaks(
	fileRelPath: string,
	content: string,
	exemptLines?: ReadonlySet<number>,
): LeakFinding[] {
	const findings: LeakFinding[] = [];
	const lines = content.split(/\r?\n/);

	for (let i = 0; i < lines.length; i++) {
		const lineNo = i + 1;
		if (exemptLines?.has(lineNo)) {
			continue;
		}
		const line = lines[i];
		const sanitized = redactAllowlistedIdentifiers(line);

		for (const pattern of BANNED_LEAK_PATTERNS) {
			if (pattern.regex.test(sanitized)) {
				findings.push({
					file: fileRelPath,
					line: lineNo,
					ruleId: pattern.id,
					message: `${pattern.description} matched on line ${lineNo}`,
				});
			}
		}

		BEARER_LITERAL_REGEX.lastIndex = 0;
		for (const match of sanitized.matchAll(BEARER_LITERAL_REGEX)) {
			const token = match[1];
			if (isSuspiciousBearerToken(token)) {
				findings.push({
					file: fileRelPath,
					line: lineNo,
					ruleId: "bearer-token-literal",
					message: `Non-placeholder Bearer token literal detected on line ${lineNo}`,
				});
			}
		}
	}

	return findings;
}

/**
 * Enumerates candidate files using `git ls-files --cached --others --exclude-standard`
 * minus working-tree deletions (`git ls-files --deleted`). Never traverses
 * `.gitignore`d directories such as `.local/age/` or `node_modules/`.
 */
export function listGitScanFiles(repoRoot: string): string[] {
	const lsAll = spawnSync(
		"git",
		["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
		{
			cwd: repoRoot,
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		},
	);
	if (lsAll.status !== 0) {
		throw new Error(
			`git ls-files failed in ${repoRoot}: ${lsAll.stderr?.trim() || `exit ${lsAll.status}`}`,
		);
	}

	const lsDeleted = spawnSync("git", ["ls-files", "--deleted", "-z"], {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	if (lsDeleted.status !== 0) {
		throw new Error(
			`git ls-files --deleted failed in ${repoRoot}: ${lsDeleted.stderr?.trim() || `exit ${lsDeleted.status}`}`,
		);
	}

	const deletedSet = new Set(
		lsDeleted.stdout.split("\0").filter((entry) => entry.length > 0),
	);
	const files = [
		...new Set(
			lsAll.stdout
				.split("\0")
				.filter((entry) => entry.length > 0 && !deletedSet.has(entry)),
		),
	].sort();

	if (files.length === 0) {
		throw new Error(`Gate 4 found zero files from git ls-files in ${repoRoot}`);
	}
	return files;
}

function hasValidAgeHeader(raw: Buffer): boolean {
	const head = raw.subarray(0, 64).toString("utf8");
	const firstLine = head.split(/\r?\n/, 1)[0];
	return firstLine === AGE_ARMOR_HEADER || firstLine === AGE_BINARY_HEADER;
}

/**
 * Runs Gate 4 (Public Leak Gate) against `repoRoot` and returns a structured
 * report with zero mutations.
 */
export function evaluatePublicLeakGate(repoRoot: string): PublicLeakReport {
	const allTrackedFiles = listGitScanFiles(repoRoot);
	const findings: LeakFinding[] = [];
	let workIgnoredTargets: readonly string[] = [];
	let scannedFiles = 0;

	for (const relPath of allTrackedFiles) {
		if (relPath === LEAK_PATTERN_FILE_REL) {
			continue;
		}
		const absPath = path.join(repoRoot, relPath);
		const stat = lstatSync(absPath);
		if (!stat.isFile()) {
			continue;
		}

		const raw = readFileSync(absPath);
		if (relPath.endsWith(".age")) {
			if (!hasValidAgeHeader(raw)) {
				findings.push({
					file: relPath,
					line: 1,
					ruleId: "invalid-age-ciphertext-header",
					message: `File "${relPath}" ends with .age but lacks a valid age ciphertext header`,
				});
			}
			continue;
		}
		if (raw.includes(0)) {
			continue;
		}
		const text = raw.toString("utf8");
		scannedFiles++;

		if (relPath === CHEZMOIIGNORE_REL) {
			const parsed = parseChezmoiIgnoreWorkBlock(text, relPath);
			workIgnoredTargets = parsed.workTargets;
			findings.push(
				...validateChezmoiIgnoreWorkInvariant(parsed, allTrackedFiles, relPath),
			);
			const exemptLines = new Set<number>(parsed.workOnlyPathLines.keys());
			findings.push(...scanTextForLeaks(relPath, text, exemptLines));
			continue;
		}

		findings.push(...scanTextForLeaks(relPath, text));
	}

	return {
		scannedFiles,
		workIgnoredTargets,
		findings,
	};
}

export function runPublicLeakGate(repoRoot: string): void {
	const report = evaluatePublicLeakGate(repoRoot);
	console.log(
		`Scanned ${report.scannedFiles} non-.age file(s); verified ${report.workIgnoredTargets.length} work-gated encrypted target(s) in ${CHEZMOIIGNORE_REL}`,
	);
	if (report.findings.length > 0) {
		const lines = report.findings.map(
			(f) => `  - ${f.file}:${f.line} [${f.ruleId}] ${f.message}`,
		);
		throw new Error(
			`Gate 4 (Public Leak Gate) found ${report.findings.length} violation(s):\n${lines.join("\n")}`,
		);
	}
}
