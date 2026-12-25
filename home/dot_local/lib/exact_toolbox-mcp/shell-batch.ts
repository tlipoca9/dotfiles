import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { expandHomePath } from "./search.ts";

export type ShellBatchOutputMode = "compact" | "full";

export interface ShellBatchCommand {
	label?: string;
	command: string;
	cwd?: string;
}

export interface ShellBatchOptions {
	cwd: string;
	timeoutSeconds?: number;
	outputMode?: ShellBatchOutputMode;
	signal?: AbortSignal;
}

export interface ShellBatchCommandResult {
	label: string;
	command: string;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	output: string;
	truncated: boolean;
}

export interface ShellBatchResult {
	results: ShellBatchCommandResult[];
	anyFailed: boolean;
	text: string;
}

const DEFAULT_BATCH_TIMEOUT_SEC = 60;
const MAX_BATCH_OUTPUT_BYTES = 32 * 1024;

function defaultShell(): string {
	return process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
}

function terminateProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
	if (!child || child.pid === undefined) return;
	try {
		process.kill(-child.pid, sig);
	} catch {
		try {
			child.kill(sig);
		} catch {
			// Process already exited.
		}
	}
}

function runOneBatchCommand(
	item: ShellBatchCommand,
	index: number,
	defaultCwd: string,
	timeoutMs: number,
	env: NodeJS.ProcessEnv,
	abortSignal?: AbortSignal,
): Promise<ShellBatchCommandResult> {
	const label = item.label?.trim() || `cmd-${index + 1}`;
	const expandedCwd = item.cwd ? expandHomePath(item.cwd) : "";
	const cwd = expandedCwd
		? path.isAbsolute(expandedCwd)
			? expandedCwd
			: path.resolve(defaultCwd, expandedCwd)
		: defaultCwd;
	const startedAt = Date.now();

	return new Promise((resolve) => {
		const child = spawn(defaultShell(), ["-c", item.command], {
			cwd,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let timedOut = false;

		const appendChunk = (chunk: Buffer): void => {
			if (totalBytes >= MAX_BATCH_OUTPUT_BYTES) {
				truncated = true;
				return;
			}
			const remaining = MAX_BATCH_OUTPUT_BYTES - totalBytes;
			if (chunk.length > remaining) {
				chunks.push(chunk.subarray(0, remaining));
				totalBytes += remaining;
				truncated = true;
			} else {
				chunks.push(chunk);
				totalBytes += chunk.length;
			}
		};

		child.stdout?.on("data", appendChunk);
		child.stderr?.on("data", appendChunk);

		const timer = setTimeout(() => {
			timedOut = true;
			terminateProcessTree(child, "SIGTERM");
			setTimeout(() => terminateProcessTree(child, "SIGKILL"), 2000).unref();
		}, timeoutMs);
		timer.unref();

		const onAbort = (): void => {
			terminateProcessTree(child, "SIGTERM");
		};
		abortSignal?.addEventListener("abort", onAbort, { once: true });

		const finish = (exitCode: number | null): void => {
			clearTimeout(timer);
			abortSignal?.removeEventListener("abort", onAbort);
			resolve({
				label,
				command: item.command,
				exitCode,
				timedOut,
				durationMs: Date.now() - startedAt,
				output: Buffer.concat(chunks).toString("utf8").trimEnd(),
				truncated,
			});
		};

		child.on("error", (err) => {
			chunks.push(Buffer.from(`spawn error: ${err.message}`, "utf8"));
			finish(1);
		});
		child.on("close", (code) => {
			finish(code);
		});
	});
}

export async function runShellBatch(
	commands: readonly ShellBatchCommand[],
	options: ShellBatchOptions,
): Promise<ShellBatchResult> {
	const timeoutSec = Math.max(1, Math.min(options.timeoutSeconds ?? DEFAULT_BATCH_TIMEOUT_SEC, 300));
	const timeoutMs = timeoutSec * 1000;
	const outputMode: ShellBatchOutputMode = options.outputMode === "full" ? "full" : "compact";
	const env = { ...process.env };

	const results = await Promise.all(
		commands.map((cmd, idx) =>
			runOneBatchCommand(cmd, idx, options.cwd, timeoutMs, env, options.signal),
		),
	);
	const anyFailed = results.some((r) => r.timedOut || r.exitCode !== 0);

	const sections = results.map((res) => {
		const status = res.timedOut
			? "TIMEOUT"
			: res.exitCode === 0
				? "OK"
				: `FAIL (exit ${res.exitCode})`;
		const header = `=== [${res.label}] ${status} (${res.durationMs}ms) ===`;
		if (!res.output) {
			return `${header}\n(no output)`;
		}
		if (outputMode === "compact" && !res.timedOut && res.exitCode === 0) {
			const lines = res.output.split(/\r?\n/).filter((l) => l.trim().length > 0);
			const tail = lines.slice(-5).join("\n");
			const note = lines.length > 5 ? `(${lines.length - 5} earlier lines omitted)\n` : "";
			return `${header}\n${note}${tail}`;
		}
		const suffix = res.truncated ? "\n... (output truncated at 32KB)" : "";
		return `${header}\n${res.output}${suffix}`;
	});

	return {
		results,
		anyFailed,
		text: sections.join("\n\n"),
	};
}
