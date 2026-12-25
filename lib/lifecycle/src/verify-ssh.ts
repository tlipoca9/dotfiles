import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	findExecutable,
	formatCommandFailure,
	isDirectEntrypoint,
	normalizeAbsoluteDir,
	runCli,
} from "./common.ts";

const EXPECTED_PRIVATE_KEY_MODE = 0o600;
const EXPECTED_PUBLIC_KEY_MODE = 0o644;

export interface PublicKeyIdentity {
	readonly keyType: string;
	readonly keyBlob: string;
}

export interface VerifySshOptions {
	readonly homeDir?: string;
	readonly privateKeyPath?: string;
	readonly publicKeyPath?: string;
	readonly sshKeygenBin?: string;
	readonly env?: NodeJS.ProcessEnv;
}

export interface VerifySshResult {
	readonly privateKeyPath: string;
	readonly publicKeyPath: string;
	readonly keyType: string;
	readonly keyBlob: string;
}

const USAGE = [
	"Usage:",
	"  node verify-ssh.ts [--home-dir <abs-dir>]",
].join("\n");

function formatOctalMode(mode: number): string {
	return `0${mode.toString(8).padStart(3, "0")}`;
}

function assertRegularFileMode(
	filePath: string,
	label: string,
	expectedMode: number,
): void {
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(filePath);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error
				? String((error as NodeJS.ErrnoException).code)
				: undefined;
		if (code === "ENOENT") {
			throw new Error(`managed ${label} is missing at ${filePath}`);
		}
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`cannot inspect ${label} at ${filePath}: ${detail}`);
	}

	if (!stats.isFile()) {
		throw new Error(`managed ${label} is not a regular file at ${filePath}`);
	}

	const actualMode = stats.mode & 0o7777;
	if (actualMode !== expectedMode) {
		throw new Error(
			`${label} at ${filePath} must have mode ${formatOctalMode(expectedMode)} (got ${formatOctalMode(actualMode)})`,
		);
	}
}

export function extractPublicKeyIdentity(
	rawText: string,
	label: string,
): PublicKeyIdentity {
	const lines = rawText
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");

	if (lines.length === 0) {
		throw new Error(`${label} is empty`);
	}
	if (lines.length > 1) {
		throw new Error(
			`${label} must contain a single public key line (found ${lines.length})`,
		);
	}

	const fields = lines[0].split(/\s+/);
	if (fields.length < 2 || fields[0] === "" || fields[1] === "") {
		throw new Error(
			`${label} must contain key type and base64 key blob fields`,
		);
	}

	return {
		keyType: fields[0],
		keyBlob: fields[1],
	};
}

export function verifySshKeypair(
	options: VerifySshOptions = {},
): VerifySshResult {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
	const privateKeyPath =
		options.privateKeyPath ?? path.join(homeDir, ".ssh", "id_ed25519");
	const publicKeyPath =
		options.publicKeyPath ?? path.join(homeDir, ".ssh", "id_ed25519.pub");

	assertRegularFileMode(
		privateKeyPath,
		"SSH private key",
		EXPECTED_PRIVATE_KEY_MODE,
	);
	assertRegularFileMode(
		publicKeyPath,
		"SSH public key",
		EXPECTED_PUBLIC_KEY_MODE,
	);

	const sshKeygenPath = findExecutable(
		options.sshKeygenBin ?? "ssh-keygen",
		env.PATH,
	);
	if (sshKeygenPath === undefined) {
		throw new Error("ssh-keygen is unavailable");
	}

	const deriveResult = spawnSync(
		sshKeygenPath,
		["-y", "-P", "", "-f", privateKeyPath],
		{
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	if (deriveResult.error || deriveResult.signal || deriveResult.status !== 0) {
		throw new Error(
			`failed to derive public key from ${privateKeyPath}: ${formatCommandFailure("ssh-keygen -y", deriveResult)}`,
		);
	}

	const derived = extractPublicKeyIdentity(
		deriveResult.stdout,
		`derived public key from ${privateKeyPath}`,
	);
	const declaredRaw = readFileSync(publicKeyPath, "utf8");
	const declared = extractPublicKeyIdentity(
		declaredRaw,
		`declared SSH public key at ${publicKeyPath}`,
	);

	if (
		derived.keyType !== declared.keyType ||
		derived.keyBlob !== declared.keyBlob
	) {
		throw new Error(
			`SSH private and public keys do not match (${privateKeyPath} derived ${derived.keyType}, ${publicKeyPath} declared ${declared.keyType})`,
		);
	}

	return {
		privateKeyPath,
		publicKeyPath,
		keyType: derived.keyType,
		keyBlob: derived.keyBlob,
	};
}

export function parseVerifySshArgs(argv: readonly string[]): {
	readonly homeDir?: string;
} {
	let homeDir: string | undefined;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--home-dir") {
			if (homeDir !== undefined) {
				throw new Error(`Duplicate --home-dir flag.\n${USAGE}`);
			}
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				throw new Error(`Missing value for --home-dir.\n${USAGE}`);
			}
			homeDir = normalizeAbsoluteDir(next, "--home-dir");
			i += 1;
			continue;
		}
		if (arg.startsWith("--home-dir=")) {
			if (homeDir !== undefined) {
				throw new Error(`Duplicate --home-dir flag.\n${USAGE}`);
			}
			homeDir = normalizeAbsoluteDir(arg.slice("--home-dir=".length), "--home-dir");
			continue;
		}
		throw new Error(`Unknown CLI argument ${JSON.stringify(arg)}.\n${USAGE}`);
	}

	return { homeDir };
}

function main(): void {
	const args = parseVerifySshArgs(process.argv.slice(2));
	verifySshKeypair({ homeDir: args.homeDir });
}

if (isDirectEntrypoint(import.meta.url)) {
	runCli(main);
}
