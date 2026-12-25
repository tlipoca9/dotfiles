import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadGatewayConfigFile } from "./config.ts";
import { runLazyGatewayServer } from "./lazy-server.ts";
import { runPassthroughBridge } from "./passthrough.ts";
import { GatewayError, formatErrorPayload } from "./shared.ts";

const USAGE = `Usage:
  mcp-gateway --passthrough --url <url> --token-file <path> [--timeout-ms <ms>]
  mcp-gateway --config <path>
`;

type ParsedCli =
	| { mode: "help" }
	| {
			mode: "passthrough";
			url: string;
			tokenFile: string;
			timeoutMs?: number;
	  }
	| {
			mode: "config";
			configPath: string;
	  };

function parsePositiveInt(raw: string, flag: string): number {
	if (!/^\d+$/.test(raw.trim())) {
		throw new GatewayError(
			"INVALID_ARGS",
			`Flag ${flag} must be a positive integer, got "${raw}".`,
			{ tripCircuit: false },
		);
	}
	const num = Number(raw.trim());
	if (!Number.isSafeInteger(num) || num <= 0) {
		throw new GatewayError(
			"INVALID_ARGS",
			`Flag ${flag} must be a positive integer, got "${raw}".`,
			{ tripCircuit: false },
		);
	}
	return num;
}

export function parseCliArgs(argv: readonly string[]): ParsedCli {
	if (argv.length === 0) {
		throw new GatewayError(
			"INVALID_ARGS",
			"Missing required mode. Specify --passthrough or --config <path>.",
			{ tripCircuit: false },
		);
	}

	let passthrough = false;
	let url: string | undefined;
	let tokenFile: string | undefined;
	let timeoutMs: number | undefined;
	let configPath: string | undefined;

	let i = 0;
	while (i < argv.length) {
		const raw = argv[i];
		if (raw === "-h" || raw === "--help") {
			return { mode: "help" };
		}

		let flag = raw;
		let inlineValue: string | undefined;
		const eqIdx = raw.indexOf("=");
		if (raw.startsWith("--") && eqIdx !== -1) {
			flag = raw.slice(0, eqIdx);
			inlineValue = raw.slice(eqIdx + 1);
		}

		const consumeValue = (): string => {
			if (inlineValue !== undefined) {
				return inlineValue;
			}
			if (i + 1 >= argv.length) {
				throw new GatewayError(
					"INVALID_ARGS",
					`Flag ${flag} requires a value.`,
					{ tripCircuit: false },
				);
			}
			i += 1;
			return argv[i];
		};

		if (flag === "--passthrough") {
			if (inlineValue !== undefined) {
				throw new GatewayError(
					"INVALID_ARGS",
					"Flag --passthrough does not take a value.",
					{ tripCircuit: false },
				);
			}
			passthrough = true;
		} else if (flag === "--url") {
			url = consumeValue();
		} else if (flag === "--token-file") {
			tokenFile = consumeValue();
		} else if (flag === "--timeout-ms") {
			timeoutMs = parsePositiveInt(consumeValue(), "--timeout-ms");
		} else if (flag === "--config") {
			configPath = consumeValue();
		} else {
			throw new GatewayError(
				"INVALID_ARGS",
				`Unknown argument "${raw}".`,
				{ tripCircuit: false },
			);
		}

		i += 1;
	}

	if (passthrough && configPath !== undefined) {
		throw new GatewayError(
			"INVALID_ARGS",
			"Flags --passthrough and --config are mutually exclusive.",
			{ tripCircuit: false },
		);
	}

	if (passthrough) {
		if (!url || !url.trim()) {
			throw new GatewayError(
				"INVALID_ARGS",
				"Passthrough mode requires --url <url>.",
				{ tripCircuit: false },
			);
		}
		if (!tokenFile || !tokenFile.trim()) {
			throw new GatewayError(
				"INVALID_ARGS",
				"Passthrough mode requires --token-file <path>.",
				{ tripCircuit: false },
			);
		}
		return {
			mode: "passthrough",
			url: url.trim(),
			tokenFile: tokenFile.trim(),
			timeoutMs,
		};
	}

	if (configPath !== undefined) {
		if (url !== undefined || tokenFile !== undefined || timeoutMs !== undefined) {
			throw new GatewayError(
				"INVALID_ARGS",
				"Flags --url, --token-file, and --timeout-ms are only valid with --passthrough.",
				{ tripCircuit: false },
			);
		}
		if (!configPath.trim()) {
			throw new GatewayError(
				"INVALID_ARGS",
				"Flag --config requires a non-empty file path.",
				{ tripCircuit: false },
			);
		}
		return { mode: "config", configPath: configPath.trim() };
	}

	throw new GatewayError(
		"INVALID_ARGS",
		"Missing required mode. Specify --passthrough or --config <path>.",
		{ tripCircuit: false },
	);
}

export async function runMain(
	argv: readonly string[],
	options: {
		env?: NodeJS.ProcessEnv;
		stdin?: NodeJS.ReadableStream;
		stdout?: NodeJS.WritableStream;
		stderr?: NodeJS.WritableStream;
		registerSignalHandlers?: boolean;
	} = {},
): Promise<number> {
	const env = options.env ?? process.env;
	const stdin = options.stdin ?? process.stdin;
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const secrets = new Set<string>();

	try {
		const parsed = parseCliArgs(argv);
		if (parsed.mode === "help") {
			stdout.write(USAGE);
			return 0;
		}
		if (parsed.mode === "passthrough") {
			return await runPassthroughBridge({
				url: parsed.url,
				tokenFile: parsed.tokenFile,
				timeoutMs: parsed.timeoutMs,
				env,
				stdin,
				stdout,
				stderr,
				registerSignalHandlers: options.registerSignalHandlers,
			});
		}

		const config = loadGatewayConfigFile(parsed.configPath, { env, secrets });
		return await runLazyGatewayServer({
			config,
			secrets,
			env,
			stdin,
			stdout,
			registerSignalHandlers: options.registerSignalHandlers,
		});
	} catch (err) {
		const payload = formatErrorPayload(err, secrets);
		stderr.write(`${JSON.stringify(payload)}\n`);
		return 1;
	}
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return (
			realpathSync(path.resolve(entry)) ===
			realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return path.resolve(entry) === fileURLToPath(import.meta.url);
	}
}

if (isMainModule()) {
	const code = await runMain(process.argv.slice(2));
	if (code !== 0) {
		process.exitCode = code;
	}
}
