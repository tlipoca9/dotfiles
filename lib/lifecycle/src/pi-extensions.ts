import { spawnSync } from "node:child_process";
import {
	findExecutable,
	formatCommandFailure,
	isDirectEntrypoint,
	runCli,
} from "./common.ts";

export interface SyncPiExtensionsOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly piBin?: string;
	readonly writeStdout?: (text: string) => void;
	readonly writeStderr?: (text: string) => void;
}

export interface SyncPiExtensionsResult {
	readonly piPath: string;
	readonly updateOutput: string;
	readonly listOutput: string;
}

export function resolvePiCli(options: {
	env?: NodeJS.ProcessEnv;
	piBin?: string;
} = {}): string {
	const env = options.env ?? process.env;
	const command = options.piBin ?? "pi";
	const resolved = findExecutable(command, env.PATH);
	if (resolved === undefined) {
		throw new Error("Pi CLI is unavailable after package installation");
	}
	return resolved;
}

export function syncPiExtensions(
	options: SyncPiExtensionsOptions = {},
): SyncPiExtensionsResult {
	const env = options.env ?? process.env;
	const writeStdout =
		options.writeStdout ?? ((text: string) => process.stdout.write(text));
	const writeStderr =
		options.writeStderr ?? ((text: string) => process.stderr.write(text));

	const piPath = resolvePiCli({ env, piBin: options.piBin });

	const updateResult = spawnSync(piPath, ["update", "--extensions"], {
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (updateResult.stdout !== "") {
		writeStdout(updateResult.stdout);
	}
	if (updateResult.stderr !== "") {
		writeStderr(updateResult.stderr);
	}
	if (updateResult.error || updateResult.signal || updateResult.status !== 0) {
		throw new Error(formatCommandFailure("pi update --extensions", updateResult));
	}

	const listResult = spawnSync(piPath, ["list"], {
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (listResult.error || listResult.signal || listResult.status !== 0) {
		throw new Error(
			`Pi extension health check failed (${formatCommandFailure("pi list", listResult)})`,
		);
	}

	return {
		piPath,
		updateOutput: updateResult.stdout,
		listOutput: listResult.stdout,
	};
}

function main(): void {
	if (process.argv.length > 2) {
		throw new Error(
			`Unexpected CLI arguments: ${process.argv.slice(2).join(" ")}`,
		);
	}
	syncPiExtensions();
}

if (isDirectEntrypoint(import.meta.url)) {
	runCli(main);
}
