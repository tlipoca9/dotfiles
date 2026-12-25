import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	findExecutable,
	formatCommandFailure,
	isDirectEntrypoint,
	isReadableFile,
	normalizeAbsoluteDir,
	runCli,
} from "./common.ts";

const ZSH_BIN_DEFAULT = "/bin/zsh";
const ZSH_BUNDLE_COMMAND =
	'emulate -L zsh; setopt errexit pipefail; source "$1"; antidote bundle <"$2"';
const MAX_BUNDLE_BUFFER_BYTES = 16 * 1024 * 1024;

export interface BuildZshPluginsOptions {
	readonly preManifestPath: string;
	readonly postManifestPath: string;
	readonly homeDir?: string;
	readonly cacheHome?: string;
	readonly antidoteScript?: string;
	readonly zshBin?: string;
	readonly env?: NodeJS.ProcessEnv;
}

export interface BuildZshPluginsResult {
	readonly generationId: string;
	readonly generationDir: string;
	readonly currentLink: string;
	readonly preBundlePath: string;
	readonly postBundlePath: string;
}

export interface ParsedZshPluginsArgs {
	readonly preManifestPath: string;
	readonly postManifestPath: string;
	readonly homeDir?: string;
	readonly antidoteScript?: string;
}

const USAGE = [
	"Usage:",
	"  node zsh-plugins.ts --pre <manifest> --post <manifest> [--home-dir <abs-dir>] [--antidote-script <path>]",
].join("\n");

export function parseZshPluginsArgs(argv: readonly string[]): ParsedZshPluginsArgs {
	let preManifestPath: string | undefined;
	let postManifestPath: string | undefined;
	let homeDir: string | undefined;
	let antidoteScript: string | undefined;

	const takeValue = (flag: string, index: number): string => {
		const next = argv[index + 1];
		if (next === undefined || next.startsWith("--")) {
			throw new Error(`Missing value for ${flag}.\n${USAGE}`);
		}
		return next;
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--pre") {
			if (preManifestPath !== undefined) {
				throw new Error(`Duplicate --pre flag.\n${USAGE}`);
			}
			preManifestPath = takeValue("--pre", i);
			i += 1;
			continue;
		}
		if (arg.startsWith("--pre=")) {
			if (preManifestPath !== undefined) {
				throw new Error(`Duplicate --pre flag.\n${USAGE}`);
			}
			preManifestPath = arg.slice("--pre=".length);
			continue;
		}
		if (arg === "--post") {
			if (postManifestPath !== undefined) {
				throw new Error(`Duplicate --post flag.\n${USAGE}`);
			}
			postManifestPath = takeValue("--post", i);
			i += 1;
			continue;
		}
		if (arg.startsWith("--post=")) {
			if (postManifestPath !== undefined) {
				throw new Error(`Duplicate --post flag.\n${USAGE}`);
			}
			postManifestPath = arg.slice("--post=".length);
			continue;
		}
		if (arg === "--home-dir") {
			if (homeDir !== undefined) {
				throw new Error(`Duplicate --home-dir flag.\n${USAGE}`);
			}
			homeDir = normalizeAbsoluteDir(takeValue("--home-dir", i), "--home-dir");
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
		if (arg === "--antidote-script") {
			if (antidoteScript !== undefined) {
				throw new Error(`Duplicate --antidote-script flag.\n${USAGE}`);
			}
			antidoteScript = takeValue("--antidote-script", i);
			i += 1;
			continue;
		}
		if (arg.startsWith("--antidote-script=")) {
			if (antidoteScript !== undefined) {
				throw new Error(`Duplicate --antidote-script flag.\n${USAGE}`);
			}
			antidoteScript = arg.slice("--antidote-script=".length);
			continue;
		}
		throw new Error(`Unknown CLI argument ${JSON.stringify(arg)}.\n${USAGE}`);
	}

	if (!preManifestPath || !postManifestPath) {
		throw new Error(`Both --pre and --post manifests are required.\n${USAGE}`);
	}

	return {
		preManifestPath,
		postManifestPath,
		homeDir,
		antidoteScript,
	};
}

export function resolveAntidoteScript(env: NodeJS.ProcessEnv): string {
	const brewPath = findExecutable("brew", env.PATH);
	if (!brewPath) {
		throw new Error(
			"Homebrew is unavailable; run 'chezmoi apply' after Homebrew installation completes",
		);
	}
	const brewEnv: NodeJS.ProcessEnv = {
		...env,
		HOMEBREW_NO_AUTO_UPDATE: "1",
		HOMEBREW_NO_INSTALL_CLEANUP: "1",
	};
	const result = spawnSync(brewPath, ["--prefix", "antidote"], {
		env: brewEnv,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error || result.signal || result.status !== 0) {
		throw new Error(formatCommandFailure("brew --prefix antidote", result));
	}
	const prefix = result.stdout.trim();
	if (prefix === "") {
		throw new Error("brew --prefix antidote returned an empty prefix");
	}
	return path.join(prefix, "share", "antidote", "antidote.zsh");
}

function resolveCacheHome(options: BuildZshPluginsOptions, env: NodeJS.ProcessEnv): string {
	if (options.cacheHome && options.cacheHome.trim() !== "") {
		return path.resolve(options.cacheHome);
	}
	const xdgCache = env.XDG_CACHE_HOME;
	if (xdgCache && xdgCache.trim() !== "") {
		return path.resolve(xdgCache);
	}
	const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
	return path.join(path.resolve(homeDir), ".cache");
}

function compileBundlePhase(params: {
	phase: "pre" | "post";
	manifestPath: string;
	outputPath: string;
	antidoteScript: string;
	antidoteHome: string;
	zshBin: string;
	env: NodeJS.ProcessEnv;
}): void {
	const bundleEnv: NodeJS.ProcessEnv = {
		...params.env,
		ANTIDOTE_CONFIG: "/dev/null",
		ANTIDOTE_HOME: params.antidoteHome,
	};
	const result = spawnSync(
		params.zshBin,
		[
			"-f",
			"-c",
			ZSH_BUNDLE_COMMAND,
			"dotfiles-zsh-bundle",
			params.antidoteScript,
			params.manifestPath,
		],
		{
			env: bundleEnv,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: MAX_BUNDLE_BUFFER_BYTES,
		},
	);
	if (result.error || result.signal || result.status !== 0) {
		throw new Error(
			`cannot build the ${params.phase} Antidote bundle: ${formatCommandFailure(params.zshBin, result)}`,
		);
	}
	writeFileSync(params.outputPath, result.stdout, { encoding: "utf8", mode: 0o600 });
	chmodSync(params.outputPath, 0o600);
}

export function buildZshPlugins(options: BuildZshPluginsOptions): BuildZshPluginsResult {
	const env = options.env ?? process.env;
	const zshBin = options.zshBin ?? ZSH_BIN_DEFAULT;

	if (!isReadableFile(options.preManifestPath)) {
		throw new Error(`Zsh pre plugin manifest is unreadable at ${options.preManifestPath}`);
	}
	if (!isReadableFile(options.postManifestPath)) {
		throw new Error(`Zsh post plugin manifest is unreadable at ${options.postManifestPath}`);
	}

	const antidoteScript = options.antidoteScript ?? resolveAntidoteScript(env);
	if (!isReadableFile(antidoteScript)) {
		throw new Error(`Antidote entrypoint is unavailable at ${antidoteScript}`);
	}

	const cacheHome = resolveCacheHome(options, env);
	const bundleRoot = path.join(cacheHome, "zsh", "antidote");
	const generationsDir = path.join(bundleRoot, "generations");
	const antidoteHome = path.join(cacheHome, "antidote");

	mkdirSync(generationsDir, { recursive: true });
	const stagingDir = mkdtempSync(path.join(bundleRoot, ".staging."));
	let stagingMoved = false;
	let finalDir: string | undefined;
	let pointerTmp: string | undefined;

	try {
		chmodSync(stagingDir, 0o700);

		// Publish only after both halves of one generation compile successfully.
		compileBundlePhase({
			phase: "pre",
			manifestPath: options.preManifestPath,
			outputPath: path.join(stagingDir, "pre.zsh"),
			antidoteScript,
			antidoteHome,
			zshBin,
			env,
		});
		compileBundlePhase({
			phase: "post",
			manifestPath: options.postManifestPath,
			outputPath: path.join(stagingDir, "post.zsh"),
			antidoteScript,
			antidoteHome,
			zshBin,
			env,
		});

		const generationId = path.basename(stagingDir).replace(/^\.staging\./, "");
		if (generationId === "") {
			throw new Error(`Invalid staging directory name: ${stagingDir}`);
		}

		finalDir = path.join(generationsDir, generationId);
		renameSync(stagingDir, finalDir);
		stagingMoved = true;

		pointerTmp = path.join(bundleRoot, `.current.${generationId}`);
		const currentLink = path.join(bundleRoot, "current");
		symlinkSync(`generations/${generationId}`, pointerTmp);
		renameSync(pointerTmp, currentLink);
		pointerTmp = undefined;

		return {
			generationId,
			generationDir: finalDir,
			currentLink,
			preBundlePath: path.join(finalDir, "pre.zsh"),
			postBundlePath: path.join(finalDir, "post.zsh"),
		};
	} catch (error) {
		if (!stagingMoved) {
			rmSync(stagingDir, { recursive: true, force: true });
		}
		if (pointerTmp !== undefined) {
			rmSync(pointerTmp, { force: true });
		}
		if (stagingMoved && finalDir !== undefined) {
			rmSync(finalDir, { recursive: true, force: true });
		}
		throw error;
	}
}

function main(): void {
	const args = parseZshPluginsArgs(process.argv.slice(2));
	buildZshPlugins({
		preManifestPath: args.preManifestPath,
		postManifestPath: args.postManifestPath,
		homeDir: args.homeDir,
		antidoteScript: args.antidoteScript,
	});
}

if (isDirectEntrypoint(import.meta.url)) {
	runCli(main);
}
