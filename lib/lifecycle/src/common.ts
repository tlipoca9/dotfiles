import type { SpawnSyncReturns } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function isExecutableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) {
			return false;
		}
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function isReadableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) {
			return false;
		}
		accessSync(filePath, constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

export function findExecutable(
	command: string,
	pathEnv: string | undefined,
): string | undefined {
	if (command.trim() === "") {
		return undefined;
	}
	if (command.includes("/")) {
		return isExecutableFile(command) ? command : undefined;
	}
	if (!pathEnv) {
		return undefined;
	}
	for (const entry of pathEnv.split(path.delimiter)) {
		if (entry === "") {
			continue;
		}
		const candidate = path.join(entry, command);
		if (isExecutableFile(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

export function formatCommandFailure(
	label: string,
	result: SpawnSyncReturns<string>,
): string {
	if (result.error) {
		return `${label} failed to launch: ${result.error.message}`;
	}
	const stderr = result.stderr.trim();
	const detail = stderr !== "" ? `: ${stderr}` : "";
	if (result.signal) {
		return `${label} terminated by signal ${result.signal}${detail}`;
	}
	return `${label} exited with code ${result.status ?? "unknown"}${detail}`;
}

export function normalizeAbsoluteDir(rawDir: string, flagName: string): string {
	const trimmed = rawDir.trim();
	if (trimmed === "" || !path.isAbsolute(trimmed)) {
		throw new Error(`${flagName} must be an absolute path (got ${JSON.stringify(rawDir)})`);
	}
	return path.resolve(trimmed);
}

export function isDirectEntrypoint(importMetaUrl: string): boolean {
	const argvEntry = process.argv[1];
	if (argvEntry === undefined) {
		return false;
	}
	const modulePath = fileURLToPath(importMetaUrl);
	try {
		return realpathSync(argvEntry) === realpathSync(modulePath);
	} catch {
		return path.resolve(argvEntry) === modulePath;
	}
}

export function runCli(fn: () => void): void {
	try {
		fn();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`dotfiles: ${message}\n`);
		process.exit(1);
	}
}
