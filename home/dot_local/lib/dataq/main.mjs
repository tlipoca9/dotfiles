import {
	DataqError,
	DEFAULT_OUTLINE_MAX_BYTES,
	formatErrorJson,
} from "./budget.mjs";
import {
	parseCliArgs,
	parseInputFormat,
	parseMaxBytes,
	parseOutputFormat,
	requireSinglePositional,
} from "./cli.mjs";
import { loadInput } from "./input.mjs";
import { renderOutline } from "./outline.mjs";
import { runQueryCommand } from "./query.mjs";
import { runSqliteCommand } from "./sqlite.mjs";

const USAGE_TEXT = `dataq - local read-only structured data query CLI

Usage:
  dataq outline <file|-> [options]
  dataq query <file|-> [options]
  dataq sqlite <db-file> [options]

Commands:
  outline   Inspect structure, field types, nested json-string fields, and samples (<= 3 KB)
  query     Declarative path, unwrap, filter, regex, sort, group-by, and --batch queries
  sqlite    Read-only SQLite schema outline and allowlisted SQL queries

Run \`dataq <command> --help\` for command options.
`;

const OUTLINE_USAGE = `Usage: dataq outline <file|-> [options]

Options:
  --input-format <fmt>  Input format: auto (default), json, jsonl, yaml, text, sqlite
  --max-bytes <n>       Maximum output size in UTF-8 bytes (default: ${DEFAULT_OUTLINE_MAX_BYTES})
  --format <fmt>        Output format: text (default), json
  -h, --help            Show this help message
`;

async function runOutlineCommand(argv, io) {
	const { values, positionals } = parseCliArgs(argv, {
		"--input-format": { type: "string" },
		"--max-bytes": { type: "string" },
		"--format": { type: "string" },
	});

	if (values.help) {
		io.stdout.write(OUTLINE_USAGE);
		return 0;
	}

	const inputSource = requireSinglePositional(positionals, "outline", {
		missingMsg: "outline requires an input path or '-' for stdin",
		extraNoun: "input path",
		hint: "Usage: dataq outline <file|-> [--input-format auto] [--max-bytes 3072]",
	});
	const inputFormat = parseInputFormat(values["--input-format"]);
	const maxBytes = parseMaxBytes(values["--max-bytes"], DEFAULT_OUTLINE_MAX_BYTES);
	const outputFormat = parseOutputFormat(values["--format"], {
		allowed: ["text", "json"],
		defaultFormat: "text",
		cmdName: "outline",
	});

	const normalized = await loadInput(inputSource, {
		inputFormat,
		stdin: io.stdin,
	});
	const output = renderOutline(normalized, { maxBytes, format: outputFormat });
	io.stdout.write(output);
	return 0;
}

const COMMANDS = {
	outline: runOutlineCommand,
	query: runQueryCommand,
	sqlite: runSqliteCommand,
};

export async function runMain(
	argv,
	io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
) {
	try {
		if (argv.length === 0) {
			throw new DataqError(
				"MISSING_COMMAND",
				"No subcommand provided",
				{ hint: "Available subcommands: outline, query, sqlite. Run `dataq --help` for usage." },
				2,
			);
		}

		const [cmd, ...rest] = argv;
		if (cmd === "-h" || cmd === "--help" || cmd === "help") {
			io.stdout.write(USAGE_TEXT);
			return 0;
		}

		const handler = COMMANDS[cmd];
		if (!handler) {
			throw new DataqError(
				"UNKNOWN_COMMAND",
				`Unknown subcommand: ${cmd}`,
				{ command: cmd, available: Object.keys(COMMANDS) },
				2,
			);
		}

		return await handler(rest, io);
	} catch (err) {
		io.stderr.write(formatErrorJson(err));
		return err instanceof DataqError ? err.exitCode : 1;
	}
}
