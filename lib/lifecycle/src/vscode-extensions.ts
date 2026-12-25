import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	findExecutable,
	formatCommandFailure,
	isDirectEntrypoint,
	isExecutableFile,
	runCli,
} from "./common.ts";

export const DEFAULT_MACOS_VSCODE_CLI =
	"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";

export interface SyncVscodeExtensionsOptions {
	readonly declaredExtensions: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly fallbackCliPath?: string;
	readonly writeStdout?: (text: string) => void;
	readonly writeStderr?: (text: string) => void;
}

export interface SyncVscodeExtensionsResult {
	readonly cliPath: string;
	readonly alreadyInstalled: readonly string[];
	readonly installed: readonly string[];
}

export interface ExtensionDiff {
	readonly alreadyInstalled: readonly string[];
	readonly toInstall: readonly string[];
}

const USAGE = [
	"Usage:",
	"  node vscode-extensions.ts [--extensions-json <json>]  (reads JSON array from stdin when flag is omitted)",
].join("\n");

export function parseExtensionsJson(rawJson: string): string[] {
	if (rawJson.trim() === "") {
		throw new Error("VS Code extensions JSON input is empty");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`VS Code extensions input is not valid JSON: ${detail}`);
	}
	if (!Array.isArray(parsed)) {
		throw new Error("VS Code extensions JSON must be an array of extension IDs");
	}

	const result: string[] = [];
	for (let i = 0; i < parsed.length; i += 1) {
		const item: unknown = parsed[i];
		if (typeof item !== "string" || item.trim() === "") {
			throw new Error(
				`VS Code extension entry at index ${i} must be a non-empty string`,
			);
		}
		result.push(item.trim());
	}
	return result;
}

export function diffMissingExtensions(
	declared: readonly string[],
	installed: readonly string[],
): ExtensionDiff {
	const seenLower = new Set<string>();
	for (const ext of installed) {
		const normalized = ext.trim().toLowerCase();
		if (normalized !== "") {
			seenLower.add(normalized);
		}
	}

	const alreadyInstalled: string[] = [];
	const toInstall: string[] = [];
	for (const ext of declared) {
		const trimmed = ext.trim();
		const lower = trimmed.toLowerCase();
		if (seenLower.has(lower)) {
			alreadyInstalled.push(trimmed);
		} else {
			seenLower.add(lower);
			toInstall.push(trimmed);
		}
	}

	return { alreadyInstalled, toInstall };
}

export function resolveCodeCli(options: {
	env?: NodeJS.ProcessEnv;
	fallbackCliPath?: string;
} = {}): string {
	const env = options.env ?? process.env;
	const fromPath = findExecutable("code", env.PATH);
	if (fromPath !== undefined) {
		return fromPath;
	}
	const fallback = options.fallbackCliPath ?? DEFAULT_MACOS_VSCODE_CLI;
	if (isExecutableFile(fallback)) {
		return fallback;
	}
	throw new Error(
		`Visual Studio Code CLI is unavailable (checked 'code' in PATH and ${fallback})`,
	);
}

export function syncVscodeExtensions(
	options: SyncVscodeExtensionsOptions,
): SyncVscodeExtensionsResult {
	const env = options.env ?? process.env;
	const writeStdout =
		options.writeStdout ?? ((text: string) => process.stdout.write(text));
	const writeStderr =
		options.writeStderr ?? ((text: string) => process.stderr.write(text));

	const cliPath = resolveCodeCli({
		env,
		fallbackCliPath: options.fallbackCliPath,
	});

	const listResult = spawnSync(cliPath, ["--list-extensions"], {
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (listResult.error || listResult.signal || listResult.status !== 0) {
		throw new Error(formatCommandFailure("code --list-extensions", listResult));
	}

	const installedList = listResult.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");

	const { alreadyInstalled, toInstall } = diffMissingExtensions(
		options.declaredExtensions,
		installedList,
	);

	for (const extension of alreadyInstalled) {
		writeStdout(`dotfiles: VS Code extension ${extension} is already installed\n`);
	}

	const newlyInstalled: string[] = [];
	for (const extension of toInstall) {
		const installResult = spawnSync(cliPath, ["--install-extension", extension], {
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (installResult.stdout !== "") {
			writeStdout(installResult.stdout);
		}
		if (installResult.stderr !== "") {
			writeStderr(installResult.stderr);
		}
		if (
			installResult.error ||
			installResult.signal ||
			installResult.status !== 0
		) {
			throw new Error(
				formatCommandFailure(
					`code --install-extension ${extension}`,
					installResult,
				),
			);
		}
		newlyInstalled.push(extension);
	}

	return {
		cliPath,
		alreadyInstalled,
		installed: newlyInstalled,
	};
}

export function parseVscodeCliArgs(argv: readonly string[]): {
	readonly extensionsJson?: string;
} {
	let extensionsJson: string | undefined;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--extensions-json") {
			if (extensionsJson !== undefined) {
				throw new Error(`Duplicate --extensions-json flag.\n${USAGE}`);
			}
			const next = argv[i + 1];
			if (next === undefined) {
				throw new Error(`Missing value for --extensions-json.\n${USAGE}`);
			}
			extensionsJson = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--extensions-json=")) {
			if (extensionsJson !== undefined) {
				throw new Error(`Duplicate --extensions-json flag.\n${USAGE}`);
			}
			extensionsJson = arg.slice("--extensions-json=".length);
			continue;
		}
		throw new Error(`Unknown CLI argument ${JSON.stringify(arg)}.\n${USAGE}`);
	}

	return { extensionsJson };
}

function main(): void {
	const args = parseVscodeCliArgs(process.argv.slice(2));
	const rawJson = args.extensionsJson ?? readFileSync(0, "utf8");
	const declaredExtensions = parseExtensionsJson(rawJson);
	syncVscodeExtensions({ declaredExtensions });
}

if (isDirectEntrypoint(import.meta.url)) {
	runCli(main);
}
