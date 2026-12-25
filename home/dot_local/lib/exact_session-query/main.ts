import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	DEFAULT_MAX_BYTES,
	SessionQueryError,
	clip,
	collapseWs,
	formatDateTime,
	formatJsonWithinBudget,
	formatTextWithinBudget,
	parseTime,
} from "./clean.ts";
import { handleDigest } from "./digest.ts";
import { resolvePaths } from "./env.ts";
import { handleSearch, handleShow, handleTurns } from "./inspect.ts";
import { handleDb } from "./paseo-db.ts";
import {
	filterAndSortSessions,
	loadAllHarnesses,
	parseCliFlags,
	parseHarnesses,
	parseOutputFormat,
	parsePositiveInt,
	writeHarnessErrors,
} from "./runtime.ts";
import type { CommandContext, SessionRecord, WritableOutput } from "./types.ts";

const USAGE = `session-query — read-only multi-harness AI session & Paseo query CLI

Usage:
  session-query <command> [options]

Commands:
  list      List recent sessions across Antigravity, Codex, and Cursor
  show      Show a session overview and turn skeleton
  search    Search across one session or a time window
  turns     Read full turn/line ranges with pagination
  db        Query Paseo SQLite timeline database read-only
  digest    Export retro Markdown indexes and digests

Run "session-query <command> --help" for command options.
`;

const LIST_USAGE = `Usage:
  session-query list [options]

Options:
  --since <time>         Start of window: <n>d, <n>h, now, or ISO date/datetime (default: 7d)
  --until <time>         End of window (default: now)
  --harness <name>       all | antigravity | codex | cursor (comma-separated, default: all)
  --cwd <substring>      Filter by working directory or Cursor project substring
  --limit <n>            Maximum sessions to display (default: 50)
  --include-background   Include background sessions (e.g. om_worker)
  --format <text|json>   Output format (default: text)
  --max-bytes <n>        Maximum UTF-8 output bytes (default: 4096)
  -h, --help             Show this help
`;

function serializeSessionSummary(s: SessionRecord) {
	return {
		harness: s.harness,
		id: s.id,
		paseo_id: s.paseoId || null,
		kind: s.kind,
		parent: s.parent || null,
		cwd: s.cwd || null,
		project: s.project || null,
		start: s.first ? s.first.toISOString() : null,
		end: s.last ? s.last.toISOString() : null,
		user_messages: s.userMessages ?? 0,
		interrupts: s.interrupts ?? 0,
		failures: s.failures ?? 0,
		skills: [...(s.skills ?? [])].sort(),
		forked_from: s.forkedFrom || null,
		forked_ordinal: s.forkedOrdinal ?? null,
		sources_count: Array.isArray(s.sources) ? s.sources.length : 1,
		first_message: s.firstUser || s.firstFallback || "",
	};
}

function formatSessionListLine(s: SessionRecord): string {
	const parts = [`[${s.harness}]`, s.id];
	if (s.paseoId) {
		parts.push(`paseo=${s.paseoId}`);
	}
	parts.push(`kind=${s.kind}`);
	if (s.parent) {
		parts.push(`parent=${s.parent}`);
	}
	parts.push(`${formatDateTime(s.first)}..${formatDateTime(s.last)}`);
	parts.push(`cwd=${s.cwd || s.project || "-"}`);
	parts.push(`msgs=${s.userMessages ?? 0}`);
	if ((s.failures ?? 0) > 0 || (s.interrupts ?? 0) > 0) {
		parts.push(`fail=${s.failures ?? 0}/int=${s.interrupts ?? 0}`);
	}
	const preview = clip(collapseWs(s.firstUser || s.firstFallback || ""), 80);
	if (preview) {
		parts.push(`"${preview}"`);
	}
	return parts.join(" | ");
}

async function handleList(
	argv: string[],
	{ paths, stdout, stderr }: CommandContext,
): Promise<number> {
	const { opts, positionals } = parseCliFlags(argv, {
		defaults: {
			"--since": "7d",
			"--until": "now",
			"--harness": "all",
			"--cwd": "",
			"--limit": "50",
			"--include-background": false,
			"--format": "text",
			"--max-bytes": String(DEFAULT_MAX_BYTES),
			help: false,
		},
		booleans: ["--include-background"],
		values: ["--since", "--until", "--harness", "--cwd", "--limit", "--format", "--max-bytes"],
	});

	if (opts.help) {
		stdout.write(LIST_USAGE);
		return 0;
	}
	if (positionals.length > 0) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Unexpected positional argument(s) for list: ${positionals.join(" ")}`,
			{ exitCode: 2 },
		);
	}

	const format = parseOutputFormat(opts["--format"]);
	const now = new Date();
	const since = parseTime(opts["--since"], now);
	const until = parseTime(opts["--until"], now);
	const harnesses = parseHarnesses(opts["--harness"]);
	const limit = parsePositiveInt("--limit", opts["--limit"]);
	const maxBytes = parsePositiveInt("--max-bytes", opts["--max-bytes"]);
	const cwdFilter = String(opts["--cwd"] ?? "");
	const includeBackground = Boolean(opts["--include-background"]);

	const loaded = loadAllHarnesses({
		paths,
		harnesses,
		since,
		until,
		includeBackground,
	});
	writeHarnessErrors(stderr, loaded.errors);

	const filtered = filterAndSortSessions(loaded.sessions, { cwdFilter });
	const matched = filtered.length;
	const limited = filtered.slice(0, limit);
	const limitOmitted = matched - limited.length;

	if (format === "json") {
		const payload: Record<string, unknown> = {
			window: {
				since: since.toISOString(),
				until: until.toISOString(),
			},
			matched,
			shown: limited.length,
			skipped_background: loaded.skippedBackground,
			truncated: limitOmitted > 0,
			errors: loaded.errors,
			sessions: limited.map(serializeSessionSummary),
		};
		const { text } = formatJsonWithinBudget(payload, "sessions", maxBytes);
		stdout.write(text);
	} else {
		const header = [
			`Sessions ${formatDateTime(since)} – ${formatDateTime(until)} | matched: ${matched} | skipped background: ${loaded.skippedBackground}`,
		];
		const lines = limited.map(formatSessionListLine);
		const { text } = formatTextWithinBudget(
			header,
			lines,
			maxBytes,
			({ omitted }) =>
				omitted > 0 ? `... (+${omitted} more sessions omitted; use --limit or --max-bytes)` : "",
			{ extraOmitted: limitOmitted },
		);
		stdout.write(text);
	}

	return loaded.errors.length > 0 ? 1 : 0;
}

type CommandHandler = (argv: string[], ctx: CommandContext) => Promise<number>;

const COMMANDS: Readonly<Record<string, CommandHandler>> = Object.freeze({
	list: handleList,
	show: handleShow,
	search: handleSearch,
	turns: handleTurns,
	db: handleDb,
	digest: handleDigest,
});

export interface RunMainOptions {
	env?: NodeJS.ProcessEnv;
	stdout?: WritableOutput;
	stderr?: WritableOutput;
}

export async function runMain(
	argv: string[],
	{ env = process.env, stdout = process.stdout, stderr = process.stderr }: RunMainOptions = {},
): Promise<number> {
	if (!argv.length || argv[0] === "-h" || argv[0] === "--help") {
		stdout.write(USAGE);
		return 0;
	}

	const [command, ...rest] = argv;
	const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
	if (!handler) {
		stderr.write(
			`ERROR [UNKNOWN_COMMAND]: Unknown command "${command}". Run "session-query --help".\n`,
		);
		return 2;
	}

	const paths = resolvePaths(env);
	try {
		return await handler(rest, { paths, stdout, stderr });
	} catch (err) {
		if (err instanceof SessionQueryError) {
			stderr.write(`ERROR [${err.code}]: ${err.message}\n`);
			return err.exitCode;
		}
		const message = err instanceof Error ? err.message : String(err);
		stderr.write(`ERROR [INTERNAL]: ${message}\n`);
		return 1;
	}
}

function isDirectExecution(): boolean {
	const argvPath = process.argv[1];
	if (!argvPath) {
		return false;
	}
	const selfPath = fileURLToPath(import.meta.url);
	try {
		return fs.realpathSync(argvPath) === fs.realpathSync(selfPath);
	} catch {
		return path.resolve(argvPath) === path.resolve(selfPath);
	}
}

if (isDirectExecution()) {
	process.exitCode = await runMain(process.argv.slice(2));
}
