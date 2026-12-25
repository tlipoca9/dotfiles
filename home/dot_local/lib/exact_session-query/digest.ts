import fs from "node:fs";
import path from "node:path";

import {
	AGENT_LIMIT,
	CMD_LIMIT,
	OUTPUT_LIMIT,
	SessionQueryError,
	USER_LIMIT,
	clip,
	formatDateTime,
	formatShortTime,
	parseTime,
} from "./clean.ts";
import {
	formatHarnessError,
	loadAllHarnesses,
	parseCliFlags,
	parseHarnesses,
	parseOutputFormat,
} from "./runtime.ts";
import type {
	CommandContext,
	HarnessError,
	HarnessName,
	SessionRecord,
	UserEvent,
} from "./types.ts";

const DIGEST_USAGE = `Usage:
  session-query digest --out <DIR> [options]

Options:
  --out <dir>            Output directory for <harness>/index.md and <harness>/<id>.md (required)
  --since <time>         Start of window: <n>d, <n>h, now, or ISO date/datetime (default: 7d)
  --until <time>         End of window (default: now)
  --harness <name>       all | antigravity | codex | cursor (comma-separated, default: all)
  --include-background   Include background sessions (e.g. om_worker)
  --format <text|json>   Summary output format on stdout (default: text)
  -h, --help             Show this help
`;

interface RenderedSessionDigest {
	content: string;
	row: string;
}

interface DigestHarnessResult {
	status: "ok" | "error";
	sessions: number;
	counts_by_kind: Record<string, number>;
	skipped_background: number;
	index_path: string | null;
	error?: string;
}

function getErrnoCode(err: unknown): string | undefined {
	if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
		return err.code;
	}
	return undefined;
}

function capitalizeHarness(harness: HarnessName): string {
	if (harness === "antigravity") return "Antigravity";
	if (harness === "codex") return "Codex";
	if (harness === "cursor") return "Cursor";
	return harness;
}

function sanitizeFileId(id: string): string {
	return String(id || "unknown").replace(/[/\\]/g, "_");
}

function sanitizeTableCell(text: unknown): string {
	return String(text ?? "")
		.replace(/\r?\n/g, " ")
		.replaceAll("|", "/");
}

function sortedSkills(session: SessionRecord): string[] {
	return [...(session.skills ?? [])].sort();
}

function sortSessionsChronologically(sessions: readonly SessionRecord[]): SessionRecord[] {
	return [...sessions].sort((a, b) => {
		const aFirst = a.first ? a.first.getTime() : -Infinity;
		const bFirst = b.first ? b.first.getTime() : -Infinity;
		if (aFirst !== bFirst) {
			return aFirst - bFirst;
		}
		return String(a.id).localeCompare(String(b.id));
	});
}

function appendPaseoHeader(header: string[], session: SessionRecord): void {
	if (session.paseoId) {
		const arch = session.paseoArchived ? " (archived)" : "";
		header.push(`- paseo agent: ${session.paseoId}${arch}`);
	}
}

function formatDigestUserBlock(
	ev: UserEvent,
	{ includeBtwNote = false, includeHistoryNote = false } = {},
): string {
	const when = formatShortTime(ev.timestamp);
	const parts: string[] = [];
	if (includeHistoryNote && ev.historyOmitted) {
		parts.push(`[inherited history: ${ev.historyOmitted} chars omitted]`);
	}
	if (includeBtwNote && ev.btwOmitted) {
		parts.push(`[btw main-session context: ${ev.btwOmitted} chars omitted]`);
	}
	if (ev.body) {
		parts.push(clip(ev.body, USER_LIMIT));
	}
	const quoted = (parts.join("\n") || "(empty)").replace(/\r?\n/g, "\n> ");
	return `\n**${ev.speaker}** ${when}\n> ${quoted}\n`;
}

function renderAntigravityKind(session: SessionRecord): { kindShort: string; kindLong: string } {
	if (session.kind === "om_worker") {
		return { kindShort: "om_worker", kindLong: "om_worker" };
	}
	if (session.kind === "btw") {
		return {
			kindShort: "btw",
			kindLong: session.parent ? `btw of ${session.parent}` : "btw",
		};
	}
	if (session.kind === "schedule") {
		return { kindShort: "schedule", kindLong: "schedule" };
	}
	if (session.kind === "subagent") {
		return {
			kindShort: "sub",
			kindLong: session.parent ? `subagent of ${session.parent}` : "subagent",
		};
	}
	return { kindShort: "root", kindLong: "root" };
}

function renderAntigravityEntries(session: SessionRecord): string[] {
	const entries: string[] = [];
	for (const ev of session.events ?? []) {
		if (ev.type === "user") {
			entries.push(formatDigestUserBlock(ev, { includeHistoryNote: true, includeBtwNote: true }));
		} else if (ev.type === "tool_call") {
			entries.push(ev.summaryLine);
		} else if (ev.type === "agent") {
			entries.push(`- agent: ${clip(ev.text, AGENT_LIMIT)}`);
		} else if (ev.type === "interrupt") {
			entries.push(`- ⚠ ${clip(ev.text, OUTPUT_LIMIT)}`);
		} else if (ev.type === "subagent_started") {
			entries.push(`- subagent started: ${ev.childId ?? ""}`);
		} else if (ev.type === "failure") {
			const tail = String(ev.text ?? "")
				.trim()
				.slice(-OUTPUT_LIMIT)
				.replace(/\r?\n/g, " ");
			if (ev.failureKind === "command_exit") {
				entries.push(`- ✗ command exit ${ev.exitCode}: ${tail}`);
			} else {
				entries.push(`- ✗ tool error: ${tail}`);
			}
		}
	}
	return entries;
}

function renderAntigravityDigest(
	session: SessionRecord,
	digestPath: string,
): RenderedSessionDigest {
	const { kindShort, kindLong } = renderAntigravityKind(session);
	const skills = sortedSkills(session);
	const header = [`# Antigravity session ${session.id}`, "", `- source: ${session.path}`];
	appendPaseoHeader(header, session);
	header.push(
		`- cwd: ${session.cwd || ""}`,
		`- kind: ${kindLong}`,
		`- active: ${formatDateTime(session.first)} – ${formatDateTime(session.last)}`,
		`- user-level skills referenced: ${skills.join(", ") || "none"}`,
	);

	const entries = renderAntigravityEntries(session);
	const content = `${header.join("\n")}\n\n${entries.join("\n")}\n`;
	const firstUser = sanitizeTableCell(session.firstUser || session.firstFallback || "");
	const row = `| ${digestPath} | ${kindShort} | ${sanitizeTableCell(session.cwd)} | ${formatDateTime(session.first)} | ${formatDateTime(session.last)} | ${session.userMessages ?? 0} | ${session.interrupts ?? 0} | ${session.failures ?? 0} | ${skills.join(", ")} | ${firstUser} |`;
	return { content, row };
}

function renderCodexEntries(session: SessionRecord): string[] {
	const entries: string[] = [];
	for (const ev of session.events ?? []) {
		if (ev.type === "skill_invoked") {
			entries.push(`- skill invoked: \`${ev.name}\` (${ev.path})`);
		} else if (ev.type === "user") {
			entries.push(formatDigestUserBlock(ev, { includeHistoryNote: true }));
		} else if (ev.type === "agent") {
			const prefix = ev.phase ? `- agent (${ev.phase}):` : "- agent:";
			entries.push(`${prefix} ${clip(ev.text, AGENT_LIMIT)}`);
		} else if (ev.type === "command") {
			const cmdLine = `\`$ ${clip(ev.command, CMD_LIMIT)}\``.replace(/\r?\n/g, " ");
			entries.push(`- ${cmdLine}`);
		} else if (ev.type === "command_failure") {
			const cmdLine = `\`$ ${clip(ev.command, CMD_LIMIT)}\``.replace(/\r?\n/g, " ");
			const tail = String(ev.output ?? "")
				.trim()
				.slice(-OUTPUT_LIMIT)
				.replace(/\r?\n/g, " ");
			entries.push(`- ✗ ${cmdLine} → exit ${ev.exitCode}: ${tail}`);
		} else if (ev.type === "file_change") {
			entries.push(`- ${ev.changeType} ${ev.path}`);
		} else if (ev.type === "mcp_call") {
			entries.push(`- mcp ${ev.server}.${ev.tool}`);
		} else if (ev.type === "mcp_failure") {
			entries.push(`- ✗ mcp ${ev.server}.${ev.tool} failed`);
		} else if (ev.type === "extension") {
			entries.push(`- ${ev.extKind}: ${clip(ev.query, CMD_LIMIT).replace(/\r?\n/g, " ")}`);
		} else if (ev.type === "subagent_started") {
			entries.push(`- subagent started: ${ev.agentPath ?? ""} (${ev.agentThreadId ?? ""})`);
		} else if (ev.type === "context_compaction") {
			entries.push("- context compacted");
		} else if (ev.type === "interrupt") {
			entries.push(`- ⚠ ${ev.text}`);
		} else if (ev.type === "segment_boundary") {
			entries.push(`\n- [segment: ${ev.filename}]`);
		}
	}
	return entries;
}

function renderCodexDigest(session: SessionRecord, digestPath: string): RenderedSessionDigest {
	const sources =
		Array.isArray(session.sources) && session.sources.length > 0 ? session.sources : [session.path];
	const skills = sortedSkills(session);
	const isOm = session.kind === "om_worker";
	const kindShort = isOm ? "om_worker" : session.parent ? "sub" : "root";
	const kindLong = isOm
		? "om_worker"
		: session.parent
			? session.agentPath
				? `subagent ${session.agentPath} of ${session.parent}`
				: `subagent of ${session.parent}`
			: "root";

	const header = [`# Codex session ${session.id}`, ""];
	if (sources.length === 1) {
		header.push(`- source: ${sources[0]}`);
	} else {
		header.push(`- sources (${sources.length}): ${sources.join(", ")}`);
	}
	appendPaseoHeader(header, session);
	header.push(`- cwd: ${session.cwd || ""}`, `- kind: ${kindLong}`);
	if (session.forkedFrom) {
		const ordSuffix =
			session.forkedOrdinal !== null && session.forkedOrdinal !== undefined
				? ` (ordinal ${session.forkedOrdinal})`
				: "";
		header.push(`- forked from: ${session.forkedFrom}${ordSuffix}`);
	}
	header.push(
		`- active: ${formatDateTime(session.first)} – ${formatDateTime(session.last)}`,
		`- user-level skills referenced: ${skills.join(", ") || "none"}`,
	);

	const entries = renderCodexEntries(session);
	const content = `${header.join("\n")}\n\n${entries.join("\n")}\n`;
	const firstUser = sanitizeTableCell(session.firstUser || session.firstFallback || "");
	const row = `| ${digestPath} | ${kindShort} | ${sanitizeTableCell(session.cwd)} | ${formatDateTime(session.first)} | ${formatDateTime(session.last)} | ${session.userMessages ?? 0} | ${session.interrupts ?? 0} | ${session.failures ?? 0} | ${skills.join(", ")} | ${firstUser} |`;
	return { content, row };
}

function renderCursorEntries(session: SessionRecord): string[] {
	const entries: string[] = [];
	for (const ev of session.events ?? []) {
		if (ev.type === "skill_attached") {
			entries.push(`- skill attached: \`${ev.name}\` (${ev.path})`);
		} else if (ev.type === "user") {
			entries.push(formatDigestUserBlock(ev));
		} else if (ev.type === "agent") {
			entries.push(`- agent: ${clip(ev.text, AGENT_LIMIT)}`);
		} else if (ev.type === "tool_call") {
			entries.push(`- ${ev.summaryLine}`);
		} else if (ev.type === "interrupt") {
			entries.push(`- ⚠ ${ev.text}`);
		}
	}
	return entries;
}

function renderCursorDigest(session: SessionRecord, digestPath: string): RenderedSessionDigest {
	const skills = sortedSkills(session);
	const isOm = session.kind === "om_worker";
	const isPiBridge = session.kind === "pi_bridge";
	const kindShort = isOm ? "om_worker" : isPiBridge ? "pi_bridge" : session.parent ? "sub" : "root";
	const kindLong = isOm
		? "om_worker"
		: isPiBridge
			? "pi_bridge"
			: session.parent
				? `subagent of ${session.parent}`
				: "root";

	const header = [`# Cursor session ${session.id}`, "", `- source: ${session.path}`];
	appendPaseoHeader(header, session);
	header.push(
		`- project: ${session.project || ""}`,
		`- kind: ${kindLong}`,
		`- active: ${formatDateTime(session.first)} – ${formatDateTime(session.last)}`,
		`- user-level skills referenced: ${skills.join(", ") || "none"}`,
	);

	const entries = renderCursorEntries(session);
	const content = `${header.join("\n")}\n\n${entries.join("\n")}\n`;
	const firstUser = sanitizeTableCell(session.firstUser || session.firstFallback || "");
	const row = `| ${digestPath} | ${kindShort} | ${sanitizeTableCell(session.project)} | ${formatDateTime(session.first)} | ${formatDateTime(session.last)} | ${session.userMessages ?? 0} | ${session.interrupts ?? 0} | ${skills.join(", ")} | ${firstUser} |`;
	return { content, row };
}

function countByKind(sessions: readonly SessionRecord[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const s of sessions) {
		const k = s.kindShort || s.kind || "root";
		counts[k] = (counts[k] ?? 0) + 1;
	}
	return counts;
}

function formatKindBreakdown(counts: Record<string, number>): string {
	const order = ["root", "sub", "btw", "schedule", "pi_bridge", "om_worker"];
	const parts: string[] = [];
	const seen = new Set<string>();
	for (const k of order) {
		if (counts[k]) {
			parts.push(`${k}: ${counts[k]}`);
			seen.add(k);
		}
	}
	for (const [k, v] of Object.entries(counts)) {
		if (!seen.has(k) && v) {
			parts.push(`${k}: ${v}`);
		}
	}
	return parts.join(", ");
}

function renderIndex(
	harness: HarnessName,
	{
		since,
		until,
		sessions,
		skippedBackground,
		includeBackground,
		rows,
	}: {
		since: Date;
		until: Date;
		sessions: readonly SessionRecord[];
		skippedBackground: number;
		includeBackground: boolean;
		rows: readonly string[];
	},
): string {
	const title = capitalizeHarness(harness);
	const lines = [
		`# ${title} sessions ${formatDateTime(since)} – ${formatDateTime(until)}: ${sessions.length}`,
	];
	const showBackgroundNote =
		harness === "antigravity" ||
		skippedBackground > 0 ||
		(includeBackground && sessions.some((s) => s.kind === "om_worker"));
	if (showBackgroundNote) {
		lines.push("");
		if (includeBackground) {
			lines.push(`- skipped background: ${skippedBackground} (included via --include-background)`);
		} else if (skippedBackground > 0) {
			lines.push(
				`- skipped background: ${skippedBackground} (om_worker; pass --include-background to include)`,
			);
		} else {
			lines.push("- skipped background: 0");
		}
	}
	lines.push("");
	if (harness === "cursor") {
		lines.push(
			"| digest | kind | project | start | end | user msgs | interrupts | skills | first user message |",
		);
		lines.push("|---|---|---|---|---|---|---|---|---|");
	} else {
		lines.push(
			"| digest | kind | cwd | start | end | user msgs | interrupts | failed calls | skills | first user message |",
		);
		lines.push("|---|---|---|---|---|---|---|---|---|---|");
	}
	if (rows.length > 0) {
		lines.push(...rows);
	}
	return `${lines.join("\n")}\n`;
}

function renderSessionDigest(
	harness: HarnessName,
	session: SessionRecord,
	digestPath: string,
): RenderedSessionDigest | null {
	if (harness === "antigravity") {
		return renderAntigravityDigest(session, digestPath);
	}
	if (harness === "codex") {
		return renderCodexDigest(session, digestPath);
	}
	if (harness === "cursor") {
		return renderCursorDigest(session, digestPath);
	}
	return null;
}

function formatTextSummary({
	since,
	until,
	outDir,
	totalSessions,
	skippedBackground,
	harnesses,
	results,
	errors,
}: {
	since: Date;
	until: Date;
	outDir: string;
	totalSessions: number;
	skippedBackground: number;
	harnesses: readonly HarnessName[];
	results: Partial<Record<HarnessName, DigestHarnessResult>>;
	errors: readonly HarnessError[];
}): string {
	const headerParts = [
		`Digest ${formatDateTime(since)} – ${formatDateTime(until)}`,
		`out: ${outDir}`,
		`total: ${totalSessions}`,
		`skipped background: ${skippedBackground}`,
	];
	if (errors.length > 0) {
		headerParts.push(`failed: ${errors.length} (${errors.map((e) => e.harness).join(", ")})`);
	}
	const lines = [headerParts.join(" | ")];
	for (const harness of harnesses) {
		const info = results[harness];
		if (!info) {
			continue;
		}
		if (info.status === "error") {
			lines.push(`- ${harness}: FAILED (unscanned) — ${info.error ?? "unknown error"}`);
			continue;
		}
		const breakdown = formatKindBreakdown(info.counts_by_kind);
		const breakdownStr = breakdown ? ` (${breakdown})` : "";
		const skipStr =
			harness === "antigravity" || info.skipped_background > 0
				? `, skipped background: ${info.skipped_background}`
				: "";
		lines.push(
			`- ${harness}: ${info.sessions} sessions${breakdownStr}${skipStr} -> ${info.index_path ?? ""}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

export async function handleDigest(
	argv: string[],
	{ paths, stdout, stderr }: CommandContext,
): Promise<number> {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--out": "",
			"--since": "7d",
			"--until": "now",
			"--harness": "all",
			"--include-background": false,
			"--format": "text",
			help: false,
		},
		booleans: ["--include-background"],
		values: ["--out", "--since", "--until", "--harness", "--format"],
	});

	if (opts.help) {
		stdout.write(DIGEST_USAGE);
		return 0;
	}
	if (positionals.length > 0) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Unexpected positional argument(s) for digest: ${positionals.join(" ")}`,
			{ exitCode: 2 },
		);
	}

	const outDir = String(opts["--out"] ?? "").trim();
	if (!outDir) {
		throw new SessionQueryError("INVALID_ARGUMENT", "Missing required option: --out <DIR>", {
			exitCode: 2,
		});
	}

	const format = parseOutputFormat(opts["--format"]);

	try {
		const outStat = fs.statSync(outDir);
		if (!outStat.isDirectory()) {
			throw new SessionQueryError("INVALID_ARGUMENT", `--out path is not a directory: ${outDir}`, {
				exitCode: 2,
			});
		}
	} catch (err) {
		if (err instanceof SessionQueryError) {
			throw err;
		}
		if (getErrnoCode(err) !== "ENOENT") {
			throw err;
		}
	}

	const now = new Date();
	const since = parseTime(opts["--since"], now);
	const until = parseTime(opts["--until"], now);
	const harnesses = parseHarnesses(opts["--harness"]);
	const includeBackground = Boolean(opts["--include-background"]);

	const loaded = loadAllHarnesses({
		paths,
		harnesses,
		since,
		until,
		includeBackground,
	});

	const results: Partial<Record<HarnessName, DigestHarnessResult>> = {};
	const errors: HarnessError[] = [];
	let totalSessions = 0;
	let totalSkippedBackground = 0;

	for (const harness of harnesses) {
		const hInfo = loaded.byHarness[harness] ?? { sessions: [], skippedBackground: 0 };
		if (hInfo.error) {
			errors.push({ harness, message: hInfo.error });
			results[harness] = {
				status: "error",
				sessions: 0,
				counts_by_kind: {},
				skipped_background: 0,
				index_path: null,
				error: hInfo.error,
			};
			stderr.write(formatHarnessError(harness, hInfo.error));
			continue;
		}

		try {
			const sessions = sortSessionsChronologically(hInfo.sessions ?? []);
			const skippedBackground = hInfo.skippedBackground ?? 0;

			const harnessDir = path.join(outDir, harness);
			fs.mkdirSync(harnessDir, { recursive: true });

			const rows: string[] = [];
			for (const s of sessions) {
				const digestPath = path.join(harnessDir, `${sanitizeFileId(s.id)}.md`);
				const rendered = renderSessionDigest(harness, s, digestPath);
				if (rendered) {
					fs.writeFileSync(digestPath, rendered.content, "utf8");
					rows.push(rendered.row);
				}
			}

			const indexPath = path.join(harnessDir, "index.md");
			const indexContent = renderIndex(harness, {
				since,
				until,
				sessions,
				skippedBackground,
				includeBackground,
				rows,
			});
			fs.writeFileSync(indexPath, indexContent, "utf8");

			totalSessions += sessions.length;
			totalSkippedBackground += skippedBackground;
			results[harness] = {
				status: "ok",
				sessions: sessions.length,
				counts_by_kind: countByKind(sessions),
				skipped_background: skippedBackground,
				index_path: indexPath,
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			errors.push({ harness, message });
			results[harness] = {
				status: "error",
				sessions: 0,
				counts_by_kind: {},
				skipped_background: 0,
				index_path: null,
				error: message,
			};
			stderr.write(formatHarnessError(harness, message));
		}
	}

	if (format === "json") {
		const payload = {
			window: {
				since: since.toISOString(),
				until: until.toISOString(),
			},
			out: outDir,
			include_background: includeBackground,
			total_sessions: totalSessions,
			skipped_background: totalSkippedBackground,
			harnesses: results,
			errors,
		};
		stdout.write(`${JSON.stringify(payload)}\n`);
	} else {
		stdout.write(
			formatTextSummary({
				since,
				until,
				outDir,
				totalSessions,
				skippedBackground: totalSkippedBackground,
				harnesses,
				results,
				errors,
			}),
		);
	}

	return errors.length > 0 ? 1 : 0;
}
