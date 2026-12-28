import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseMergedCatalog, projectMcpConfig } from "../../lib/projector/src/index.ts";
import {
	decodeChezmoiHomeFile,
	listGitScanFiles,
	parseChezmoiIgnoreWorkBlock,
} from "./public-leak.ts";

const AGE_PUBLIC_RECIPIENT =
	"age18m8lf7cktskvf0mn3mfk05slrvs3h8cancm8enuf4g9kf3dmz94sl563pa";

interface CommandResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

export interface WorkOverlayInventory {
	readonly ignoredTargets: readonly string[];
	readonly encryptedTargetFiles: readonly string[];
}

export function buildIsolatedEnv(
	homeDir: string,
	extraEnv: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
	const basePath = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? "/usr/bin:/bin"}`;
	const env: NodeJS.ProcessEnv = {
		PATH: basePath,
		HOME: homeDir,
		USER: process.env.USER ?? "coldstart",
		LOGNAME: process.env.LOGNAME ?? process.env.USER ?? "coldstart",
		TERM: "dumb",
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_DATA_HOME: path.join(homeDir, ".local/share"),
		XDG_CACHE_HOME: path.join(homeDir, ".cache"),
		XDG_STATE_HOME: path.join(homeDir, ".local/state"),
		DOTFILES_SKIP_EXTERNALS: "1",
		HTTP_PROXY: "http://127.0.0.1:1",
		HTTPS_PROXY: "http://127.0.0.1:1",
		ALL_PROXY: "http://127.0.0.1:1",
		http_proxy: "http://127.0.0.1:1",
		https_proxy: "http://127.0.0.1:1",
		all_proxy: "http://127.0.0.1:1",
		NO_PROXY: "",
		no_proxy: "",
	};
	for (const [key, value] of Object.entries(extraEnv)) {
		if (value === undefined) {
			delete env[key];
		} else {
			env[key] = value;
		}
	}
	return env;
}

function runChezmoi(
	args: string[],
	homeDir: string,
	extraEnv: Record<string, string | undefined> = {},
	input?: string | Buffer,
): CommandResult {
	const result = spawnSync("chezmoi", args, {
		input,
		encoding: "utf8",
		stdio: input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
		env: buildIsolatedEnv(homeDir, extraEnv),
	});
	if (result.error) {
		throw new Error(`Failed to execute chezmoi: ${result.error.message}`);
	}
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

const BUN_TOML_SCRIPT =
	'const fs = require("node:fs"); console.log(JSON.stringify(Bun.TOML.parse(fs.readFileSync(0, "utf8"))));';

export function parseTomlStrict(
	tomlText: string,
	label: string,
	options?: { readonly pathEnv?: string },
): Record<string, unknown> {
	const result = spawnSync("bun", ["-e", BUN_TOML_SCRIPT], {
		input: tomlText,
		encoding: "utf8",
		env: {
			PATH:
				options?.pathEnv ??
				`/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? "/usr/bin:/bin"}`,
		},
	});
	if (result.error) {
		throw new Error(
			`${label}: failed to execute bun (Bun.TOML.parse): ${result.error.message}. Ensure Homebrew bun is installed.`,
		);
	}
	if (result.status !== 0) {
		const stderr = (result.stderr ?? "").trim();
		const detail =
			stderr ||
			(result.signal
				? `bun terminated by signal ${result.signal}`
				: `bun exited with code ${String(result.status)}`);
		throw new Error(
			`${label}: invalid TOML (Bun.TOML exit ${String(result.status)}): ${detail}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout ?? "");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`${label}: Bun.TOML returned malformed JSON: ${detail}`);
	}
	assert.ok(
		parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
		`${label}: parsed TOML root must be a table`,
	);
	return parsed as Record<string, unknown>;
}

function parseJsonObject(filePath: string, label: string): Record<string, unknown> {
	const raw = readFileSync(filePath, "utf8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`${label} (${filePath}) is not valid JSON: ${detail}`);
	}
	assert.ok(
		parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
		`${label} (${filePath}) must contain a JSON object`,
	);
	return parsed as Record<string, unknown>;
}

/**
 * Derives the exact work-gated targets and their corresponding decrypted target
 * file paths directly from `home/.chezmoiignore` + tracked `home/` files
 * (Single Source of Truth, zero hardcoded work filenames).
 */
export function collectWorkOverlayInventory(repoRoot: string): WorkOverlayInventory {
	const ignoreText = readFileSync(path.join(repoRoot, "home/.chezmoiignore"), "utf8");
	const parsed = parseChezmoiIgnoreWorkBlock(ignoreText);
	assert.equal(
		parsed.structuralErrors.length,
		0,
		`home/.chezmoiignore has structural errors: ${parsed.structuralErrors.map((e) => e.message).join("; ")}`,
	);
	assert.ok(
		parsed.workTargets.length > 0,
		"Expected non-empty !work targets in home/.chezmoiignore",
	);

	const trackedFiles = listGitScanFiles(repoRoot);
	const encryptedTargetFiles = new Set<string>();
	for (const relPath of trackedFiles) {
		const decoded = decodeChezmoiHomeFile(relPath);
		if (decoded === null || !decoded.isEncrypted) {
			continue;
		}
		for (const target of parsed.workTargets) {
			if (
				decoded.targetRel === target ||
				decoded.targetRel.startsWith(`${target}/`)
			) {
				encryptedTargetFiles.add(decoded.targetRel);
			}
		}
	}

	assert.ok(
		encryptedTargetFiles.size > 0,
		"Expected at least one encrypted work target file under home/",
	);
	return {
		ignoredTargets: parsed.workTargets,
		encryptedTargetFiles: [...encryptedTargetFiles].sort(),
	};
}

function writeDummyAgeKey(homeDir: string): string {
	const chezmoiDir = path.join(homeDir, ".config/chezmoi");
	mkdirSync(chezmoiDir, { recursive: true, mode: 0o700 });
	const keyPath = path.join(chezmoiDir, "age.txt");
	writeFileSync(keyPath, "dummy-age-identity\n", { mode: 0o600 });
	return keyPath;
}

function writeChezmoiConfig(
	homeDir: string,
	repoRoot: string,
	options: { work?: boolean },
): string {
	const chezmoiDir = path.join(homeDir, ".config/chezmoi");
	mkdirSync(chezmoiDir, { recursive: true, mode: 0o700 });
	const configPath = path.join(chezmoiDir, "chezmoi.toml");
	const lines = [
		`sourceDir = ${JSON.stringify(repoRoot)}`,
		'encryption = "age"',
		"",
		"[age]",
		`identity = ${JSON.stringify(path.join(chezmoiDir, "age.txt"))}`,
		`recipient = ${JSON.stringify(AGE_PUBLIC_RECIPIENT)}`,
	];
	if (options.work !== undefined) {
		lines.push("", "[data]", `  work = ${options.work ? "true" : "false"}`);
	}
	lines.push("");
	writeFileSync(configPath, lines.join("\n"), { mode: 0o600 });
	return configPath;
}

function listManagedTargets(
	repoRoot: string,
	homeDir: string,
	work: boolean,
): Set<string> {
	const configPath = writeChezmoiConfig(homeDir, repoRoot, { work });
	const overrideData = JSON.stringify({
		work,
		chezmoi: {
			os: "darwin",
			homeDir,
			workingTree: repoRoot,
		},
	});
	const res = runChezmoi(
		[
			"--config",
			configPath,
			"--source",
			repoRoot,
			"--destination",
			homeDir,
			"managed",
			"--include=all",
			"--exclude=externals",
			"--override-data",
			overrideData,
		],
		homeDir,
	);
	assert.equal(
		res.status,
		0,
		`chezmoi managed (work=${work}) failed with exit ${res.status}: ${res.stderr}`,
	);
	return new Set(
		res.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean),
	);
}

function runModifierTrampoline(
	repoRoot: string,
	relTemplatePath: string,
	homeDir: string,
	existingText: string,
	work: boolean,
): string {
	const configPath = path.join(homeDir, ".config/chezmoi/chezmoi.toml");
	const templateBytes = readFileSync(path.join(repoRoot, relTemplatePath));
	const overrideData = JSON.stringify({
		work,
		chezmoi: {
			os: "darwin",
			homeDir,
			workingTree: repoRoot,
		},
	});
	const rendered = runChezmoi(
		[
			"--config",
			configPath,
			"--source",
			repoRoot,
			"execute-template",
			"--override-data",
			overrideData,
		],
		homeDir,
		{},
		templateBytes,
	);
	assert.equal(
		rendered.status,
		0,
		`execute-template failed for ${relTemplatePath}: ${rendered.stderr}`,
	);

	const scriptDir = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-mod-"));
	try {
		const scriptPath = path.join(scriptDir, "modifier.sh");
		writeFileSync(scriptPath, rendered.stdout, "utf8");
		chmodSync(scriptPath, 0o700);
		const execRes = spawnSync(scriptPath, [], {
			input: existingText,
			encoding: "utf8",
			env: buildIsolatedEnv(homeDir),
		});
		assert.equal(
			execRes.status,
			0,
			`Modifier trampoline ${relTemplatePath} failed (exit ${execRes.status}): ${execRes.stderr}`,
		);
		return execRes.stdout;
	} finally {
		rmSync(scriptDir, { recursive: true, force: true });
	}
}

function verifyProfile1ColdStartApply(
	repoRoot: string,
	workInventory: WorkOverlayInventory,
): void {
	const tempHome = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-p1-"));
	try {
		const res = runChezmoi(
			[
				"init",
				"--source",
				repoRoot,
				"--destination",
				tempHome,
				"--apply",
				"--exclude=scripts,externals",
			],
			tempHome,
		);
		assert.equal(
			res.status,
			0,
			`Profile 1 offline cold-start init --apply failed (exit ${res.status}):\n${res.stderr}`,
		);

		const renderedConfigPath = path.join(tempHome, ".config/chezmoi/chezmoi.toml");
		assert.equal(existsSync(renderedConfigPath), true, "chezmoi.toml must be created");
		const parsedChezmoiToml = parseTomlStrict(
			readFileSync(renderedConfigPath, "utf8"),
			"Profile 1 chezmoi.toml",
		);
		assert.equal(parsedChezmoiToml.encryption, "age");
		const data = parsedChezmoiToml.data as Record<string, unknown> | undefined;
		assert.equal(data?.work, false, "Profile 1 must initialize with [data].work = false");
		assert.equal("hasAgeKey" in (data ?? {}), false, "hasAgeKey must never be cached in chezmoi.toml");

		// Zero encrypted/personal-secret/work files or even empty work directories may exist.
		const forbiddenInProfile1 = [
			".work",
			".ssh/id_ed25519",
			".config/firecrawl",
			".config/mcphub",
			".config/zsh",
			...workInventory.ignoredTargets,
		];
		for (const rel of forbiddenInProfile1) {
			assert.equal(
				existsSync(path.join(tempHome, rel)),
				false,
				`Profile 1 must not deploy or create ${rel}`,
			);
		}

		// exact_* tools, launchers, command-guard, and 5-harness AGENTS.md must deploy.
		const requiredFiles = [
			".local/bin/toolbox-mcp",
			".local/bin/session-query",
			".local/bin/mcp-gateway",
			".local/bin/firecrawl-mcp",
			".local/bin/peekaboo-mcp",
			".local/lib/toolbox-mcp/main.ts",
			".local/lib/session-query/main.ts",
			".local/lib/mcp-gateway/main.ts",
			".agents/scripts/command-guard.ts",
			".agents/scripts/subagent-guard.mjs",
			".agents/AGENTS.md",
			".codex/AGENTS.md",
			".gemini/config/rules/AGENTS.md",
			".pi/agent/AGENTS.md",
			".config/pi/AGENTS.md",
			".ssh/id_ed25519.pub",
		];
		for (const rel of requiredFiles) {
			assert.equal(
				existsSync(path.join(tempHome, rel)),
				true,
				`Profile 1 missing expected deployed target: ${rel}`,
			);
		}

		// Validate all 5 harness configs (JSON + Codex TOML via Bun.TOML) and firecrawl omission.
		const agyMcp = parseJsonObject(
			path.join(tempHome, ".gemini/config/mcp_config.json"),
			"Profile 1 Antigravity mcp_config.json",
		);
		const agyServers = agyMcp.mcpServers as Record<string, unknown>;
		assert.ok(agyServers?.toolbox, "Antigravity missing toolbox MCP");
		assert.ok(agyServers?.peekaboo, "Antigravity missing peekaboo MCP");
		assert.equal("firecrawl" in agyServers, false, "Profile 1 Antigravity must omit firecrawl");
		parseJsonObject(path.join(tempHome, ".gemini/config/hooks.json"), "Antigravity hooks.json");
		parseJsonObject(path.join(tempHome, ".gemini/config/skills.json"), "Antigravity skills.json");

		const cursorMcp = parseJsonObject(
			path.join(tempHome, ".cursor/mcp.json"),
			"Profile 1 Cursor mcp.json",
		);
		const cursorServers = cursorMcp.mcpServers as Record<string, unknown>;
		assert.ok(cursorServers?.toolbox, "Cursor missing toolbox MCP");
		assert.ok(cursorServers?.peekaboo, "Cursor missing peekaboo MCP");
		assert.equal("firecrawl" in cursorServers, false, "Profile 1 Cursor must omit firecrawl");
		parseJsonObject(path.join(tempHome, ".cursor/hooks.json"), "Cursor hooks.json");

		const piCliMcp = parseJsonObject(
			path.join(tempHome, ".pi/agent/mcp.json"),
			"Profile 1 Pi CLI mcp.json",
		);
		const piCliServers = piCliMcp.mcpServers as Record<string, unknown>;
		assert.ok(piCliServers?.toolbox, "Pi CLI missing toolbox MCP");
		assert.ok(piCliServers?.peekaboo, "Pi CLI missing peekaboo MCP");
		assert.equal("firecrawl" in piCliServers, false, "Profile 1 Pi CLI must omit firecrawl");
		parseJsonObject(path.join(tempHome, ".pi/agent/settings.json"), "Pi CLI settings.json");

		const piRoamMcp = parseJsonObject(
			path.join(tempHome, ".config/pi/server/default/mcp.json"),
			"Profile 1 Pi Roam mcp.json",
		);
		const piRoamServers = piRoamMcp.mcpServers as Record<string, unknown>;
		assert.ok(piRoamServers?.toolbox, "Pi Roam missing toolbox MCP");
		assert.ok(piRoamServers?.peekaboo, "Pi Roam missing peekaboo MCP");
		assert.equal("firecrawl" in piRoamServers, false, "Profile 1 Pi Roam must omit firecrawl");

		const paseoMcpPath = path.join(tempHome, ".config/paseo-mcp/servers.json");
		assert.equal(
			statSync(paseoMcpPath).mode & 0o777,
			0o600,
			"Profile 1 Paseo MCP servers.json must have 0600 permissions",
		);
		const paseoMcp = parseJsonObject(
			paseoMcpPath,
			"Profile 1 Paseo MCP servers.json",
		);
		const paseoMcpServers = paseoMcp.mcpServers as Record<string, unknown>;
		assert.ok(paseoMcpServers?.toolbox, "Paseo MCP missing toolbox MCP");
		assert.ok(paseoMcpServers?.peekaboo, "Paseo MCP missing peekaboo MCP");
		assert.equal("firecrawl" in paseoMcpServers, false, "Profile 1 Paseo MCP must omit firecrawl");
		assert.deepEqual(
			paseoMcp.managedServers,
			["peekaboo", "toolbox"],
			"Profile 1 Paseo MCP must record managedServers ownership",
		);

		const codexToml = parseTomlStrict(
			readFileSync(path.join(tempHome, ".codex/config.toml"), "utf8"),
			"Profile 1 Codex config.toml",
		);
		const codexServers = codexToml.mcp_servers as Record<string, unknown>;
		assert.ok(codexServers?.toolbox, "Codex missing toolbox MCP");
		assert.ok(codexServers?.peekaboo, "Codex missing peekaboo MCP");
		assert.equal("firecrawl" in codexServers, false, "Profile 1 Codex must omit firecrawl");
		const codexFeatures = codexToml.features as Record<string, unknown>;
		assert.equal(codexFeatures?.multi_agent_v2, true, "Codex must enable multi_agent_v2");
		parseJsonObject(path.join(tempHome, ".codex/hooks.json"), "Codex hooks.json");
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
}

function verifyThreeProfileManagedMatrix(
	repoRoot: string,
	workInventory: WorkOverlayInventory,
): void {
	const homeNoKey = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-m-nokey-"));
	const homeWithKey = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-m-key-"));
	try {
		writeDummyAgeKey(homeWithKey);

		const profile1 = listManagedTargets(repoRoot, homeNoKey, false);
		const profile2 = listManagedTargets(repoRoot, homeWithKey, false);
		const profile3 = listManagedTargets(repoRoot, homeWithKey, true);

		// Script gating: 90-verify-ssh.sh absent in Profile 1, present in Profiles 2 & 3.
		assert.equal(
			profile1.has(".chezmoiscripts/90-verify-ssh.sh"),
			false,
			"Profile 1 must exclude .chezmoiscripts/90-verify-ssh.sh",
		);
		assert.equal(
			profile2.has(".chezmoiscripts/90-verify-ssh.sh"),
			true,
			"Profile 2 must include .chezmoiscripts/90-verify-ssh.sh",
		);
		assert.equal(
			profile3.has(".chezmoiscripts/90-verify-ssh.sh"),
			true,
			"Profile 3 must include .chezmoiscripts/90-verify-ssh.sh",
		);

		// Personal secrets: absent in Profile 1, present in Profiles 2 & 3.
		for (const secretTarget of [".ssh/id_ed25519", ".config/firecrawl/api-key"]) {
			assert.equal(profile1.has(secretTarget), false, `Profile 1 must exclude ${secretTarget}`);
			assert.equal(profile2.has(secretTarget), true, `Profile 2 must include ${secretTarget}`);
			assert.equal(profile3.has(secretTarget), true, `Profile 3 must include ${secretTarget}`);
		}

		// Work overlay encrypted files: absent in Profiles 1 & 2, present in Profile 3.
		for (const workFile of workInventory.encryptedTargetFiles) {
			assert.equal(profile1.has(workFile), false, `Profile 1 must exclude ${workFile}`);
			assert.equal(profile2.has(workFile), false, `Profile 2 must exclude ${workFile}`);
			assert.equal(profile3.has(workFile), true, `Profile 3 must include ${workFile}`);
		}

		// .work/** source overlay is never deployed in any profile.
		for (const set of [profile1, profile2, profile3]) {
			assert.equal(set.has(".work"), false);
			assert.equal(set.has(".work/mcp.toml.age"), false);
			assert.equal(set.has(".chezmoiscripts/10-install-packages.sh"), true);
			assert.equal(set.has(".chezmoiscripts/20-build-zsh-plugins.sh"), true);
		}
	} finally {
		rmSync(homeNoKey, { recursive: true, force: true });
		rmSync(homeWithKey, { recursive: true, force: true });
	}
}

function verifyProfile2McpProjection(repoRoot: string): void {
	const homeWithKey = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-p2-mcp-"));
	try {
		writeDummyAgeKey(homeWithKey);
		writeChezmoiConfig(homeWithKey, repoRoot, { work: false });

		const agyOut = runModifierTrampoline(
			repoRoot,
			"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
			homeWithKey,
			"{}",
			false,
		);
		const agyParsed = JSON.parse(agyOut) as { mcpServers: Record<string, { command?: string }> };
		assert.equal(
			agyParsed.mcpServers.firecrawl?.command,
			path.join(homeWithKey, ".local/bin/firecrawl-mcp"),
			"Profile 2 Antigravity must emit firecrawl",
		);

		const piRoamOut = runModifierTrampoline(
			repoRoot,
			"home/dot_config/pi/server/default/modify_private_mcp.json.tmpl",
			homeWithKey,
			"{}",
			false,
		);
		const piRoamParsed = JSON.parse(piRoamOut) as {
			mcpServers: Record<string, { command?: string }>;
		};
		assert.equal(
			piRoamParsed.mcpServers.firecrawl?.command,
			path.join(homeWithKey, ".local/bin/firecrawl-mcp"),
			"Profile 2 Pi Roam must emit firecrawl",
		);

		const paseoMcpOut = runModifierTrampoline(
			repoRoot,
			"home/dot_config/paseo-mcp/modify_private_servers.json.tmpl",
			homeWithKey,
			"{}",
			false,
		);
		const paseoMcpParsed = JSON.parse(paseoMcpOut) as {
			mcpServers: Record<string, { command?: string }>;
		};
		assert.equal(
			paseoMcpParsed.mcpServers.firecrawl?.command,
			path.join(homeWithKey, ".local/bin/firecrawl-mcp"),
			"Profile 2 Paseo MCP must emit firecrawl",
		);

		// Synthetic Profile 3 (work=true) -> Profile 1 (work=false, no age key) downgrade must
		// purge all previously projected work servers and firecrawl while retaining manual servers.
		const workCatalog = parseMergedCatalog({
			personalCatalog: {
				servers: {
					toolbox: { command: ".local/bin/toolbox-mcp" },
					peekaboo: { command: ".local/bin/peekaboo-mcp" },
					firecrawl: {
						command: ".local/bin/firecrawl-mcp",
						clients: ["antigravity", "pi-roam", "paseo-mcp"],
						requires_age_key: true,
					},
				},
			},
			workCatalog: {
				servers: {
					"work-hub": {
						command: ".local/bin/mcp-gateway",
						args: ["--config", "~/.config/work-hub/config.json"],
					},
					"work-http": {
						url: "https://work.example.test/mcp",
						auth: { kind: "bearer", tokenFile: ".config/work-token.txt" },
					},
				},
			},
		});
		const personalCatalog = parseMergedCatalog({
			personalCatalog: {
				servers: {
					toolbox: { command: ".local/bin/toolbox-mcp" },
					peekaboo: { command: ".local/bin/peekaboo-mcp" },
					firecrawl: {
						command: ".local/bin/firecrawl-mcp",
						clients: ["antigravity", "pi-roam", "paseo-mcp"],
						requires_age_key: true,
					},
				},
			},
		});
		const profile3Out = projectMcpConfig({
			client: "paseo-mcp",
			existingText: JSON.stringify({
				mcpServers: {
					"manual-local": { command: "/usr/local/bin/manual-mcp" },
				},
			}),
			catalog: workCatalog,
			tokens: {},
			hasAgeKey: true,
			homeDir: homeWithKey,
		});
		const profile1Downgraded = JSON.parse(
			projectMcpConfig({
				client: "paseo-mcp",
				existingText: profile3Out,
				catalog: personalCatalog,
				tokens: {},
				hasAgeKey: false,
				homeDir: homeWithKey,
			}),
		) as { managedServers: string[]; mcpServers: Record<string, unknown> };
		assert.deepEqual(profile1Downgraded.managedServers, ["peekaboo", "toolbox"]);
		assert.deepEqual(Object.keys(profile1Downgraded.mcpServers).sort(), [
			"manual-local",
			"peekaboo",
			"toolbox",
		]);

		const codexOut = runModifierTrampoline(
			repoRoot,
			"home/dot_codex/modify_private_config.toml.tmpl",
			homeWithKey,
			"",
			false,
		);
		const codexParsed = parseTomlStrict(codexOut, "Profile 2 Codex config.toml");
		const codexServers = codexParsed.mcp_servers as Record<string, unknown>;
		assert.ok(codexServers?.toolbox, "Profile 2 Codex must emit toolbox");
		assert.ok(codexServers?.peekaboo, "Profile 2 Codex must emit peekaboo");
		assert.equal(
			"firecrawl" in codexServers,
			false,
			"Profile 2 Codex must omit firecrawl",
		);
	} finally {
		rmSync(homeWithKey, { recursive: true, force: true });
	}
}

function verifyFailClosedDiagnostics(repoRoot: string): void {
	// (a) DOTFILES_WORK=1 with no age.txt
	const homeWorkNoKey = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-fc-a-"));
	try {
		const res = runChezmoi(
			["init", "--source", repoRoot, "--destination", homeWorkNoKey],
			homeWorkNoKey,
			{ DOTFILES_WORK: "1" },
		);
		assert.notEqual(res.status, 0, "DOTFILES_WORK=1 without age.txt must fail closed");
		assert.match(
			res.stderr,
			/work=true requires.*age\.txt/i,
			`Expected actionable age.txt diagnostic, got: ${res.stderr}`,
		);
	} finally {
		rmSync(homeWorkNoKey, { recursive: true, force: true });
	}

	// (b) DOTFILES_WORK=invalid
	const homeInvalidEnv = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-fc-b-"));
	try {
		const res = runChezmoi(
			["init", "--source", repoRoot, "--destination", homeInvalidEnv],
			homeInvalidEnv,
			{ DOTFILES_WORK: "invalid" },
		);
		assert.notEqual(res.status, 0, "DOTFILES_WORK=invalid must fail closed");
		assert.match(
			res.stderr,
			/invalid DOTFILES_WORK/i,
			`Expected actionable DOTFILES_WORK diagnostic, got: ${res.stderr}`,
		);
	} finally {
		rmSync(homeInvalidEnv, { recursive: true, force: true });
	}

	// (c) Existing chezmoi.toml missing [data].work
	const homeMissingWork = mkdtempSync(path.join(os.tmpdir(), "dotfiles-gate5-fc-c-"));
	try {
		const configPath = writeChezmoiConfig(homeMissingWork, repoRoot, {});
		const res = runChezmoi(
			[
				"--config",
				configPath,
				"--source",
				repoRoot,
				"--destination",
				homeMissingWork,
				"managed",
				"--exclude=externals",
			],
			homeMissingWork,
		);
		assert.notEqual(
			res.status,
			0,
			"Existing chezmoi.toml missing [data].work must fail closed",
		);
		assert.match(
			res.stderr,
			/missing chezmoi data key 'work'.*chezmoi init/i,
			`Expected actionable chezmoi init diagnostic, got: ${res.stderr}`,
		);
	} finally {
		rmSync(homeMissingWork, { recursive: true, force: true });
	}
}

export function runColdStartMatrixGate(repoRoot: string): void {
	const workInventory = collectWorkOverlayInventory(repoRoot);
	verifyProfile1ColdStartApply(repoRoot, workInventory);
	verifyThreeProfileManagedMatrix(repoRoot, workInventory);
	verifyProfile2McpProjection(repoRoot);
	verifyFailClosedDiagnostics(repoRoot);
	console.log(
		`Verified Profile 1 offline apply (5 harnesses), Profiles 1-3 managed matrix (${workInventory.encryptedTargetFiles.length} encrypted work files), Profile 2 firecrawl projection, and 3 fail-closed cases`,
	);
}
