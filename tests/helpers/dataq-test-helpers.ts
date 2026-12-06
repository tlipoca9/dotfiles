import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN_PATH = new URL(
	"../../home/dot_local/bin/executable_dataq",
	import.meta.url,
).pathname;

export type RunResult = {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
};

export function runDataq(
	args: string[],
	options: {
		input?: string | Buffer;
		env?: NodeJS.ProcessEnv;
	} = {},
): RunResult {
	const result = spawnSync(BIN_PATH, args, {
		encoding: "utf8",
		input: options.input,
		env: options.env ?? process.env,
		maxBuffer: 10 * 1024 * 1024,
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		error: result.error,
	};
}

export function parseStderrError(result: RunResult): {
	code: string;
	message: string;
	hint?: string;
	availableKeys?: string[];
	[key: string]: unknown;
} {
	assert.notEqual(
		result.stderr.trim(),
		"",
		`expected structured error on stderr, got empty stderr (stdout=${result.stdout})`,
	);
	const parsed = JSON.parse(result.stderr) as {
		error?: {
			code: string;
			message: string;
			hint?: string;
			availableKeys?: string[];
			[key: string]: unknown;
		};
	};
	assert.ok(parsed.error, `expected {"error": ...} payload, got: ${result.stderr}`);
	return parsed.error;
}

export function withTempDir(fn: (dir: string) => void, prefix = "dataq-test-"): void {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
