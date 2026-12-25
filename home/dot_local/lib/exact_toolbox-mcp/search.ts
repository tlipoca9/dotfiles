import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SearchQueryKind = "files" | "grep" | "git";

export interface SearchQuery {
	kind: SearchQueryKind;
	query: string;
	path?: string;
	glob?: string;
	maxResults?: number;
	caseSensitive?: boolean;
	filesOnly?: boolean;
}

export interface SearchOutcome {
	query: SearchQuery;
	ok: boolean;
	matchCount: number;
	output: string;
}

export interface BatchSearchResult {
	outcomes: SearchOutcome[];
	text: string;
}

export type GitArgsValidation = { ok: true; args: string[] } | { ok: false; error: string };

const MAX_OUTPUT_CHARS_PER_QUERY = 4000;
const DEFAULT_MAX_RESULTS = 20;
const ALLOWED_GIT_SUBCOMMANDS = new Set([
	"status",
	"log",
	"diff",
	"show",
	"branch",
	"rev-parse",
	"ls-files",
	"blame",
	"tag",
	"describe",
]);
const DISALLOWED_GIT_FLAGS = new Set([
	"-d",
	"-D",
	"-m",
	"-M",
	"--delete",
	"--force",
	"-f",
	"--set-upstream-to",
	"--unset-upstream",
]);

function resolveBinary(envVar: string, candidates: readonly string[], fallback: string): string {
	const fromEnv = process.env[envVar]?.trim();
	if (fromEnv) return fromEnv;
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return fallback;
}

function resolveRgBinary(): string {
	return resolveBinary("RG_BIN", ["/opt/homebrew/bin/rg", "/usr/local/bin/rg"], "rg");
}

function resolveGitBinary(): string {
	return resolveBinary(
		"GIT_BIN",
		["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"],
		"git",
	);
}

export function expandHomePath(inputPath: string): string {
	if (typeof inputPath !== "string") return "";
	const trimmed = inputPath.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
	return trimmed;
}

function splitShellWords(input: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < input.length; i += 1) {
		const ch = input[i];
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				words.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) words.push(current);
	return words;
}

export function scoreFuzzyPath(filePath: string, terms: readonly string[]): number {
	const lowerPath = filePath.toLowerCase();
	const baseName = path.basename(lowerPath);
	let total = 0;

	for (const term of terms) {
		if (!term) continue;
		const baseIdx = baseName.indexOf(term);
		if (baseIdx !== -1) {
			total += baseIdx === 0 ? 40 : 25;
			if (baseName === term || baseName.startsWith(`${term}.`)) total += 20;
			continue;
		}
		const pathIdx = lowerPath.indexOf(term);
		if (pathIdx !== -1) {
			total += 12;
			continue;
		}
		let ti = 0;
		for (let i = 0; i < lowerPath.length && ti < term.length; i += 1) {
			if (lowerPath[i] === term[ti]) ti += 1;
		}
		if (ti === term.length) {
			total += 5;
		} else {
			return 0;
		}
	}

	const depthPenalty = Math.min(10, filePath.split(/[\\/]/).length);
	return Math.max(1, total - depthPenalty * 0.25);
}

async function runFilesQuery(q: SearchQuery, cwd: string): Promise<SearchOutcome> {
	const limit = Math.max(1, Math.min(q.maxResults ?? DEFAULT_MAX_RESULTS, 100));
	const args = ["--files", "--hidden", "--glob", "!.git"];
	if (q.glob) {
		args.push("--glob", q.glob);
	}
	if (q.path) {
		args.push(expandHomePath(q.path));
	}

	try {
		const { stdout } = await execFileAsync(resolveRgBinary(), args, {
			cwd,
			maxBuffer: 16 * 1024 * 1024,
			timeout: 15_000,
		});
		const allFiles = stdout.split(/\r?\n/).filter((line) => line.length > 0);
		const terms = q.query
			.trim()
			.toLowerCase()
			.split(/\s+/)
			.filter((t) => t.length > 0 && t !== "*");

		const ranked =
			terms.length === 0
				? allFiles.slice(0, limit)
				: allFiles
						.map((file) => ({ file, score: scoreFuzzyPath(file, terms) }))
						.filter((entry) => entry.score > 0)
						.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
						.slice(0, limit)
						.map((entry) => entry.file);

		return {
			query: q,
			ok: true,
			matchCount: ranked.length,
			output: ranked.length > 0 ? ranked.join("\n") : "(no matching files)",
		};
	} catch (error) {
		return {
			query: q,
			ok: false,
			matchCount: 0,
			output: `files search failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function runGrepQuery(q: SearchQuery, cwd: string): Promise<SearchOutcome> {
	const limit = Math.max(1, Math.min(q.maxResults ?? DEFAULT_MAX_RESULTS, 100));
	const args = ["--no-heading", "--color=never"];
	if (q.filesOnly) {
		args.push("--files-with-matches");
	} else {
		args.push("--line-number", "--max-count", String(Math.min(limit, 20)));
	}
	if (q.caseSensitive) {
		args.push("--case-sensitive");
	} else {
		args.push("--smart-case");
	}
	if (q.glob) {
		args.push("--glob", q.glob);
	}
	args.push("--", q.query, q.path ? expandHomePath(q.path) : ".");

	try {
		const { stdout } = await execFileAsync(resolveRgBinary(), args, {
			cwd,
			maxBuffer: 8 * 1024 * 1024,
			timeout: 15_000,
		});
		const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
		const clipped = lines.slice(0, limit);
		let body = clipped.join("\n");
		if (body.length > MAX_OUTPUT_CHARS_PER_QUERY) {
			body = `${body.slice(0, MAX_OUTPUT_CHARS_PER_QUERY)}\n... (truncated)`;
		} else if (lines.length > limit) {
			body += `\n... (${lines.length - limit} more matches omitted)`;
		}
		return {
			query: q,
			ok: true,
			matchCount: clipped.length,
			output: body || "(no matches)",
		};
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === 1) {
			return { query: q, ok: true, matchCount: 0, output: "(no matches)" };
		}
		return {
			query: q,
			ok: false,
			matchCount: 0,
			output: `grep failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export function validateReadOnlyGitArgs(rawQuery: string): GitArgsValidation {
	const args = splitShellWords(rawQuery.trim());
	const sub = args[0];
	if (!sub || !ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
		return {
			ok: false,
			error: `Disallowed git subcommand "${sub ?? ""}". Allowed read-only subcommands: ${[...ALLOWED_GIT_SUBCOMMANDS].join(", ")}.`,
		};
	}
	if (sub === "branch" || sub === "tag") {
		for (const token of args.slice(1)) {
			if (DISALLOWED_GIT_FLAGS.has(token)) {
				return { ok: false, error: `Mutating git flag "${token}" is not allowed in fast_search.` };
			}
		}
	}
	return { ok: true, args };
}

async function runGitQuery(q: SearchQuery, cwd: string): Promise<SearchOutcome> {
	const validated = validateReadOnlyGitArgs(q.query);
	if (!validated.ok) {
		return { query: q, ok: false, matchCount: 0, output: validated.error };
	}
	try {
		const { stdout } = await execFileAsync(resolveGitBinary(), validated.args, {
			cwd,
			maxBuffer: 4 * 1024 * 1024,
			timeout: 15_000,
		});
		const text = stdout.trimEnd();
		const lines = text ? text.split(/\r?\n/) : [];
		const output =
			text.length > MAX_OUTPUT_CHARS_PER_QUERY
				? `${text.slice(0, MAX_OUTPUT_CHARS_PER_QUERY)}\n... (truncated)`
				: text || "(empty)";
		return { query: q, ok: true, matchCount: lines.length, output };
	} catch (error) {
		return {
			query: q,
			ok: false,
			matchCount: 0,
			output: `git failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export async function runBatchSearch(
	queries: readonly SearchQuery[],
	cwd: string,
): Promise<BatchSearchResult> {
	const outcomes = await Promise.all(
		queries.map((q) => {
			if (q.kind === "files") return runFilesQuery(q, cwd);
			if (q.kind === "git") return runGitQuery(q, cwd);
			return runGrepQuery(q, cwd);
		}),
	);

	const blocks = outcomes.map((item, idx) => {
		const scope = item.query.path ? ` in ${item.query.path}` : "";
		const header = `=== [${idx + 1}] ${item.query.kind}: ${item.query.query}${scope} (${item.matchCount}) ===`;
		return `${header}\n${item.output}`;
	});

	return { outcomes, text: blocks.join("\n\n") };
}
