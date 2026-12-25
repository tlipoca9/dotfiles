#!/usr/bin/env node
/**
 * Hard structural checks for Markdown deliverables (zero prose heuristics).
 *
 * Checks:
 *   1. unclosed-fence          Unclosed fenced code blocks (``` or ~~~)
 *   2. malformed-table         Markdown table rows with mismatched column counts
 *   3. broken-link / anchor    Missing local files, images, or #heading anchors
 *   4. unresolved-placeholder  Unfinished TODO/TBD/FIXME/XXX/[PLACEHOLDER] markers
 *
 * Usage:
 *   node check.ts FILE...    check files (pass - for stdin)
 *   node check.ts < doc.md   check stdin
 *
 * Exit codes: 0 clean, 1 hard error(s) found, 2 usage/IO error.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type CheckRule =
	| "unclosed-fence"
	| "malformed-table"
	| "broken-link"
	| "broken-anchor"
	| "unresolved-placeholder";

export interface CheckFinding {
	readonly file: string;
	readonly line: number;
	readonly rule: CheckRule;
	readonly message: string;
}

interface FenceState {
	readonly char: "`" | "~";
	readonly length: number;
	readonly startLine: number;
}

const USAGE_TEXT = `Hard structural checks for Markdown deliverables (zero prose heuristics).

Checks:
  1. unclosed-fence          Unclosed fenced code blocks (\`\`\` or ~~~)
  2. malformed-table         Markdown table rows with mismatched column counts
  3. broken-link / anchor    Missing local files, images, or #heading anchors
  4. unresolved-placeholder  Unfinished TODO/TBD/FIXME/XXX/[PLACEHOLDER] markers

Usage:
  node check.ts FILE...    check files (pass - for stdin)
  node check.ts < doc.md   check stdin

Exit codes: 0 clean, 1 hard error(s) found, 2 usage/IO error.`;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_CANDIDATE = /^ {0,3}(`+|~+)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HTML_ANCHOR =
	/<(?:a|h[1-6]|div|span|section)\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi;
const INLINE_CODE = /(`+)([^`\n]+?)\1/g;
const MD_LINK =
	/!?\[(?:[^\]\\]|\\.)*\]\((<[^>\n]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const UNESCAPED_PIPE = /(?<!\\)\|/;
const UNICODE_LETTER_OR_NUMBER = /^[\p{L}\p{N}]$/u;

// First branch matches bracketed markers case-insensitively without relying on
// ES2025 inline modifiers so strict ES2024 typechecking succeeds cleanly.
const PLACEHOLDER =
	/\[(?:[Tt][Oo][Dd][Oo]|[Tt][Bb][Dd]|[Ff][Ii][Xx][Mm][Ee]|[Xx][Xx][Xx]|[Pp][Ll][Aa][Cc][Ee][Hh][Oo][Ll][Dd][Ee][Rr]|[Ww][Ii][Pp])\b[^\]]*\](?!\()|\b(?:TBD|FIXME|XXX)\b|(?:^|[\s|(\[-])TODO(?=\s*(?:[:)|-]|](?!\())|$)|^\s*(?:[-*+>]\s+)?TODO\b/g;

function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split(/\r\n|\n|\r/);
	if (text.endsWith("\r\n") || text.endsWith("\n") || text.endsWith("\r")) {
		lines.pop();
	}
	return lines;
}

function safeDecodeUriComponent(value: string): string {
	return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
		try {
			return decodeURIComponent(seq);
		} catch {
			return seq;
		}
	});
}

function tryOpenFence(line: string, lineno: number): FenceState | null {
	const match = FENCE_OPEN.exec(line);
	if (!match) return null;
	const marker = match[1];
	const info = match[2];
	const char = marker[0] as "`" | "~";
	if (char === "`" && info.includes("`")) return null;
	return { char, length: marker.length, startLine: lineno };
}

function isFenceClose(line: string, fence: FenceState): boolean {
	const match = FENCE_CLOSE_CANDIDATE.exec(line);
	return (
		match !== null &&
		match[1][0] === fence.char &&
		match[1].length >= fence.length
	);
}

function statOrNull(targetPath: string): fs.Stats | null {
	try {
		return fs.statSync(targetPath);
	} catch {
		return null;
	}
}

export function stripInlineCode(line: string): string {
	return line.replace(INLINE_CODE, (match) => " ".repeat(match.length));
}

export function githubSlug(title: string): string {
	const withoutLinks = title.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
	const normalized = withoutLinks.replace(/[`*_~]/g, "").trim().toLowerCase();
	let out = "";
	for (const ch of normalized) {
		if (ch === " ") {
			out += "-";
		} else if (ch === "-" || ch === "_" || UNICODE_LETTER_OR_NUMBER.test(ch)) {
			out += ch;
		}
	}
	return out;
}

export function collectAnchors(text: string): Set<string> {
	const anchors = new Set<string>();
	const counts = new Map<string, number>();
	let fence: FenceState | null = null;

	for (const line of splitLines(text)) {
		if (fence === null) {
			const opened = tryOpenFence(line, 0);
			if (opened !== null) {
				fence = opened;
				continue;
			}
		} else {
			if (isFenceClose(line, fence)) {
				fence = null;
			}
			continue;
		}

		const headingMatch = HEADING.exec(line);
		if (headingMatch) {
			const base = githubSlug(headingMatch[2]);
			if (base) {
				const count = counts.get(base) ?? 0;
				anchors.add(count === 0 ? base : `${base}-${count}`);
				counts.set(base, count + 1);
			}
		}

		for (const anchorMatch of line.matchAll(HTML_ANCHOR)) {
			anchors.add(anchorMatch[1].toLowerCase());
		}
	}

	return anchors;
}

export function countTableCols(line: string): number {
	let s = line.trim();
	if (s.startsWith("|")) {
		s = s.slice(1);
	}
	if (s.endsWith("|") && !s.endsWith("\\|")) {
		s = s.slice(0, -1);
	}
	// Strip inline code after removing outer table borders so a leading or
	// trailing inline-code cell (e.g. "`x|y` | z") never loses its boundary.
	s = stripInlineCode(s);
	let cols = 1;
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\" && i + 1 < s.length) {
			i++;
			continue;
		}
		if (s[i] === "|") {
			cols++;
		}
	}
	return cols;
}

export function isTableSep(line: string): boolean {
	const s = line.trim();
	return s.includes("|") && TABLE_SEP.test(s);
}

export function hasUnescapedPipe(line: string): boolean {
	return UNESCAPED_PIPE.test(line);
}

export function formatFinding(finding: CheckFinding): string {
	return `${finding.file}:${finding.line}: ${finding.rule}: ${finding.message}`;
}

export function checkMarkdown(
	name: string,
	text: string,
	baseDir: string | null,
	anchorCache: Map<string, Set<string>> = new Map(),
): CheckFinding[] {
	const findings: CheckFinding[] = [];
	const lines = splitLines(text);
	const ownAnchors = collectAnchors(text);

	let fence: FenceState | null = null;
	let inTableCols: number | null = null;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx];
		const lineno = idx + 1;

		// 1. Fenced code block tracking
		if (fence === null) {
			const opened = tryOpenFence(line, lineno);
			if (opened !== null) {
				fence = opened;
				inTableCols = null;
				continue;
			}
		} else {
			if (isFenceClose(line, fence)) {
				fence = null;
			}
			continue;
		}

		const stripped = line.trim();
		const clean = stripInlineCode(line);

		// 2. Markdown table column consistency
		if (inTableCols !== null) {
			if (!stripped || HEADING.test(line) || !hasUnescapedPipe(clean)) {
				inTableCols = null;
			} else {
				const cols = countTableCols(line);
				if (cols !== inTableCols) {
					findings.push({
						file: name,
						line: lineno,
						rule: "malformed-table",
						message: `expected ${inTableCols} columns, got ${cols}`,
					});
				}
			}
		} else if (
			idx + 1 < lines.length &&
			hasUnescapedPipe(clean) &&
			isTableSep(lines[idx + 1])
		) {
			const sepCols = countTableCols(lines[idx + 1]);
			const hdrCols = countTableCols(line);
			if (hdrCols !== sepCols) {
				findings.push({
					file: name,
					line: lineno,
					rule: "malformed-table",
					message: `header has ${hdrCols} columns, separator has ${sepCols}`,
				});
			}
			inTableCols = sepCols;
		}

		// Skip separator row itself from further checks
		if (inTableCols !== null && isTableSep(line)) {
			continue;
		}

		// 3. Local links, images, and heading anchors
		for (const linkMatch of clean.matchAll(MD_LINK)) {
			let raw = linkMatch[1].trim();
			if (raw.startsWith("<") && raw.endsWith(">")) {
				raw = raw.slice(1, -1).trim();
			}
			if (!raw || SCHEME.test(raw)) {
				continue;
			}

			if (raw.startsWith("#")) {
				const frag = safeDecodeUriComponent(raw.slice(1)).toLowerCase();
				if (frag && !ownAnchors.has(frag)) {
					findings.push({
						file: name,
						line: lineno,
						rule: "broken-anchor",
						message: `#${frag}`,
					});
				}
				continue;
			}

			if (baseDir === null) {
				continue;
			}

			const hashIdx = raw.indexOf("#");
			const pathRaw = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
			const fragPart = hashIdx === -1 ? "" : raw.slice(hashIdx + 1);
			const queryIdx = pathRaw.indexOf("?");
			const pathPart = queryIdx === -1 ? pathRaw : pathRaw.slice(0, queryIdx);
			const rel = safeDecodeUriComponent(pathPart);
			if (!rel || rel.startsWith("/")) {
				continue;
			}

			const target = path.resolve(baseDir, rel);
			const targetStat = statOrNull(target);
			if (targetStat === null) {
				findings.push({
					file: name,
					line: lineno,
					rule: "broken-link",
					message: raw,
				});
				continue;
			}

			const ext = path.extname(target).toLowerCase();
			if (
				fragPart &&
				targetStat.isFile() &&
				(ext === ".md" || ext === ".markdown")
			) {
				const frag = safeDecodeUriComponent(fragPart).toLowerCase();
				let targetAnchors = anchorCache.get(target);
				if (!targetAnchors) {
					targetAnchors = collectAnchors(fs.readFileSync(target, "utf8"));
					anchorCache.set(target, targetAnchors);
				}
				if (!targetAnchors.has(frag)) {
					findings.push({
						file: name,
						line: lineno,
						rule: "broken-anchor",
						message: raw,
					});
				}
			}
		}

		// 4. Unresolved placeholders
		for (const phMatch of clean.matchAll(PLACEHOLDER)) {
			findings.push({
				file: name,
				line: lineno,
				rule: "unresolved-placeholder",
				message: phMatch[0].trim(),
			});
		}
	}

	if (fence !== null) {
		findings.push({
			file: name,
			line: fence.startLine,
			rule: "unclosed-fence",
			message: "code fence opened here is never closed",
		});
	}

	return findings;
}

function main(argv: readonly string[]): number {
	if (argv.some((arg) => arg === "-h" || arg === "--help")) {
		process.stdout.write(`${USAGE_TEXT}\n`);
		return 0;
	}

	const anchorCache = new Map<string, Set<string>>();
	let totalErrors = 0;

	const emitFindings = (findings: readonly CheckFinding[]): void => {
		for (const finding of findings) {
			process.stdout.write(`${formatFinding(finding)}\n`);
		}
		totalErrors += findings.length;
	};

	try {
		if (argv.length === 0) {
			const stdinText = fs.readFileSync(0, "utf8");
			emitFindings(checkMarkdown("<stdin>", stdinText, null, anchorCache));
		} else {
			let stdinText: string | null = null;
			for (const arg of argv) {
				if (arg === "-") {
					if (stdinText === null) {
						stdinText = fs.readFileSync(0, "utf8");
					}
					emitFindings(checkMarkdown("<stdin>", stdinText, null, anchorCache));
				} else {
					const content = fs.readFileSync(arg, "utf8");
					const baseDir = path.dirname(path.resolve(arg));
					emitFindings(checkMarkdown(arg, content, baseDir, anchorCache));
				}
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`error: ${message}\n`);
		return 2;
	}

	return totalErrors > 0 ? 1 : 0;
}

function isDirectExecution(): boolean {
	if (!process.argv[1]) return false;
	try {
		return (
			fs.realpathSync(fileURLToPath(import.meta.url)) ===
			fs.realpathSync(process.argv[1])
		);
	} catch {
		return (
			import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
		);
	}
}

if (isDirectExecution()) {
	process.exitCode = main(process.argv.slice(2));
}
