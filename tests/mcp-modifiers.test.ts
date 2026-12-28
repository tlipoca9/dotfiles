import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function createIsolatedHome(options: { withAgeKey: boolean }): string {
	const homeDir = mkdtempSync(path.join(os.tmpdir(), "dotfiles-mcp-mod-"));
	if (options.withAgeKey) {
		mkdirSync(path.join(homeDir, ".config/chezmoi"), { recursive: true });
		writeFileSync(
			path.join(homeDir, ".config/chezmoi/age.txt"),
			"dummy-age-identity\n",
			{ mode: 0o600 },
		);
	}
	return homeDir;
}

function tryRenderTemplate(
	relPath: string,
	options: {
		homeDir: string;
		extraData?: Record<string, unknown>;
	},
) {
	const templateBytes = readFileSync(path.join(REPO_ROOT, relPath));
	const overrideData = JSON.stringify({
		...(options.extraData ?? {}),
		chezmoi: {
			os: "darwin",
			homeDir: options.homeDir,
			workingTree: REPO_ROOT,
		},
	});
	return spawnSync(
		"chezmoi",
		[
			"--config",
			path.join(options.homeDir, ".config/chezmoi/chezmoi.toml"),
			"--source",
			REPO_ROOT,
			"execute-template",
			"--override-data",
			overrideData,
		],
		{
			input: templateBytes,
			encoding: "utf8",
		},
	);
}

function runTrampoline(
	relPath: string,
	existingText: string,
	options: {
		homeDir: string;
		work: boolean;
	},
): string {
	const rendered = tryRenderTemplate(relPath, {
		homeDir: options.homeDir,
		extraData: { work: options.work },
	});
	assert.equal(
		rendered.status,
		0,
		`chezmoi execute-template failed for ${relPath}: ${rendered.stderr}`,
	);

	const scriptDir = mkdtempSync(path.join(os.tmpdir(), "dotfiles-mod-exec-"));
	try {
		const scriptPath = path.join(scriptDir, "modifier.sh");
		writeFileSync(scriptPath, rendered.stdout, "utf8");
		chmodSync(scriptPath, 0o700);
		const result = spawnSync(scriptPath, [], {
			input: existingText,
			encoding: "utf8",
			env: { ...process.env, HOME: options.homeDir },
		});
		assert.equal(
			result.status,
			0,
			`Modifier trampoline ${relPath} exited with ${result.status}: ${result.stderr}`,
		);
		return result.stdout;
	} finally {
		rmSync(scriptDir, { recursive: true, force: true });
	}
}

const BUN_TOML_SCRIPT =
	'const fs = require("node:fs"); console.log(JSON.stringify(Bun.TOML.parse(fs.readFileSync(0, "utf8"))));';

function parseToml(tomlText: string): Record<string, unknown> {
	const result = spawnSync("bun", ["-e", BUN_TOML_SCRIPT], {
		input: tomlText,
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
		},
	});
	assert.equal(
		result.error,
		undefined,
		`Failed to execute bun for TOML validation: ${result.error?.message}`,
	);
	assert.equal(
		result.status,
		0,
		`Generated Codex config is not valid TOML via Bun.TOML: ${result.stderr}`,
	);
	return JSON.parse(result.stdout) as Record<string, unknown>;
}

function chezmoiPathList(
	subcommand: "managed" | "ignored",
	homeDir: string,
	work: boolean,
): Set<string> {
	const configDir = path.join(homeDir, ".config/chezmoi");
	mkdirSync(configDir, { recursive: true });
	const configPath = path.join(configDir, "chezmoi.toml");
	writeFileSync(
		configPath,
		[
			'encryption = "age"',
			"",
			"[age]",
			`identity = ${JSON.stringify(path.join(configDir, "age.txt"))}`,
			'recipient = "age18m8lf7cktskvf0mn3mfk05slrvs3h8cancm8enuf4g9kf3dmz94sl563pa"',
			"",
			"[data]",
			`  work = ${work ? "true" : "false"}`,
			"",
		].join("\n"),
		"utf8",
	);
	const overrideData = JSON.stringify({
		work,
		chezmoi: {
			os: "darwin",
			homeDir,
			workingTree: REPO_ROOT,
		},
	});
	const result = spawnSync(
		"chezmoi",
		[
			"--config",
			configPath,
			"--source",
			REPO_ROOT,
			subcommand,
			"--exclude=externals",
			"--override-data",
			overrideData,
		],
		{ encoding: "utf8" },
	);
	assert.equal(
		result.status,
		0,
		`chezmoi ${subcommand} failed: ${result.stderr}`,
	);
	return new Set(
		result.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean),
	);
}

test("mcp-projector-payload enforces fail-closed work and age-key invariants", () => {
	const homeNoKey = createIsolatedHome({ withAgeKey: false });
	try {
		const missingWork = tryRenderTemplate(
			"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
			{
				homeDir: homeNoKey,
				extraData: {},
			},
		);
		assert.notEqual(missingWork.status, 0);
		assert.match(missingWork.stderr, /missing chezmoi data key 'work'/);

		const workWithoutKey = tryRenderTemplate(
			"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
			{
				homeDir: homeNoKey,
				extraData: { work: true },
			},
		);
		assert.notEqual(workWithoutKey.status, 0);
		assert.match(workWithoutKey.stderr, /work=true requires/);
	} finally {
		rmSync(homeNoKey, { recursive: true, force: true });
	}
});

test("All 5 MCP modifier trampolines project personal servers cleanly, gate firecrawl on age key, and stay idempotent", async (t) => {
	const homeNoKey = createIsolatedHome({ withAgeKey: false });
	const homeWithKey = createIsolatedHome({ withAgeKey: true });

	try {
		await t.test("Antigravity trampoline", () => {
			const input = JSON.stringify(
				{
					theme: "dark",
					mcpServers: {
						"custom-local": { command: "/usr/local/bin/my-mcp", args: ["--flag"] },
						firecrawl: { command: `${homeNoKey}/.local/bin/firecrawl-mcp` },
					},
				},
				null,
				2,
			);

			const outNoKey = runTrampoline(
				"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
				input,
				{ homeDir: homeNoKey, work: false },
			);
			assert.equal(
				runTrampoline(
					"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
					outNoKey,
					{ homeDir: homeNoKey, work: false },
				),
				outNoKey,
			);
			const parsedNoKey = JSON.parse(outNoKey) as {
				theme?: string;
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.equal(parsedNoKey.theme, "dark");
			assert.deepEqual(parsedNoKey.mcpServers["custom-local"], {
				command: "/usr/local/bin/my-mcp",
				args: ["--flag"],
			});
			assert.equal(
				parsedNoKey.mcpServers.toolbox?.command,
				`${homeNoKey}/.local/bin/toolbox-mcp`,
			);
			assert.deepEqual(parsedNoKey.mcpServers.toolbox?.tools, {
				fast_search: { eager: true },
				fast_outline: { eager: true },
				data_query: { eager: true },
				shell_batch: { eager: true },
			});
			assert.equal(
				parsedNoKey.mcpServers.peekaboo?.command,
				`${homeNoKey}/.local/bin/peekaboo-mcp`,
			);
			assert.equal("firecrawl" in parsedNoKey.mcpServers, false);

			const outWithKey = runTrampoline(
				"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
				"{}",
				{ homeDir: homeWithKey, work: false },
			);
			const parsedWithKey = JSON.parse(outWithKey) as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.equal(
				parsedWithKey.mcpServers.firecrawl?.command,
				`${homeWithKey}/.local/bin/firecrawl-mcp`,
			);
		});

		await t.test("Cursor trampoline", () => {
			const input = JSON.stringify(
				{
					extraSetting: true,
					mcpServers: {
						firecrawl: { command: `${homeWithKey}/.local/bin/firecrawl-mcp` },
						"custom-cursor": { command: "/usr/local/bin/cursor-helper" },
					},
				},
				null,
				2,
			);
			const out = runTrampoline(
				"home/dot_cursor/modify_private_mcp.json.tmpl",
				input,
				{ homeDir: homeWithKey, work: false },
			);
			assert.equal(
				runTrampoline("home/dot_cursor/modify_private_mcp.json.tmpl", out, {
					homeDir: homeWithKey,
					work: false,
				}),
				out,
			);
			const parsed = JSON.parse(out) as {
				extraSetting?: boolean;
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.equal(parsed.extraSetting, true);
			assert.deepEqual(parsed.mcpServers["custom-cursor"], {
				command: "/usr/local/bin/cursor-helper",
			});
			assert.equal(
				parsed.mcpServers.toolbox?.command,
				`${homeWithKey}/.local/bin/toolbox-mcp`,
			);
			assert.equal(
				parsed.mcpServers.peekaboo?.command,
				`${homeWithKey}/.local/bin/peekaboo-mcp`,
			);
			assert.equal("firecrawl" in parsed.mcpServers, false);
		});

		await t.test("Codex trampoline", () => {
			const input = [
				"# Personal Codex defaults",
				'model = "gpt-5.4"',
				"",
				"[features]",
				"multi_agent = true",
				"shell_snapshot = true",
				"",
				"[mcp_servers.firecrawl]",
				`command = "${homeWithKey}/.local/bin/firecrawl-mcp"`,
				"",
				"[mcp_servers.custom-local]",
				'command = "/usr/local/bin/custom-local"',
				"",
			].join("\n");
			const out = runTrampoline(
				"home/dot_codex/modify_private_config.toml.tmpl",
				input,
				{ homeDir: homeWithKey, work: false },
			);
			assert.equal(
				runTrampoline("home/dot_codex/modify_private_config.toml.tmpl", out, {
					homeDir: homeWithKey,
					work: false,
				}),
				out,
			);
			const parsed = parseToml(out);
			assert.equal(parsed.model, "gpt-5.4");
			assert.equal(out.includes("# Personal Codex defaults"), true);
			const features = parsed.features as Record<string, unknown>;
			assert.equal(features.multi_agent_v2, true);
			assert.equal(features.shell_snapshot, true);
			const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
			assert.deepEqual(servers["custom-local"], {
				command: "/usr/local/bin/custom-local",
			});
			assert.equal(servers.toolbox?.command, `${homeWithKey}/.local/bin/toolbox-mcp`);
			assert.equal(servers.toolbox?.startup_timeout_sec, 120);
			assert.equal(servers.toolbox?.tool_timeout_sec, 600);
			assert.equal(servers.peekaboo?.command, `${homeWithKey}/.local/bin/peekaboo-mcp`);
			assert.equal("firecrawl" in servers, false);
		});

		await t.test("Pi CLI trampoline", () => {
			const input = JSON.stringify(
				{
					settings: { toolPrefix: "server" },
					mcpServers: {
						firecrawl: { command: `${homeWithKey}/.local/bin/firecrawl-mcp` },
						"custom-pi": { command: "/usr/local/bin/pi-custom" },
					},
				},
				null,
				2,
			);
			const out = runTrampoline(
				"home/dot_pi/private_agent/modify_private_mcp.json.tmpl",
				input,
				{ homeDir: homeWithKey, work: false },
			);
			assert.equal(
				runTrampoline(
					"home/dot_pi/private_agent/modify_private_mcp.json.tmpl",
					out,
					{ homeDir: homeWithKey, work: false },
				),
				out,
			);
			const parsed = JSON.parse(out) as {
				settings?: Record<string, unknown>;
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.deepEqual(parsed.settings, { toolPrefix: "server" });
			assert.deepEqual(parsed.mcpServers["custom-pi"], {
				command: "/usr/local/bin/pi-custom",
			});
			assert.deepEqual(parsed.mcpServers.toolbox, {
				command: `${homeWithKey}/.local/bin/toolbox-mcp`,
				timeout: 600,
			});
			assert.deepEqual(parsed.mcpServers.peekaboo, {
				command: `${homeWithKey}/.local/bin/peekaboo-mcp`,
				timeout: 600,
			});
			assert.equal("firecrawl" in parsed.mcpServers, false);
		});

		await t.test("Pi Roam trampoline", () => {
			const input = JSON.stringify(
				{
					mcpServers: {
						toolbox: {
							command: "/stale/toolbox",
							timeout: 30,
							enabled: false,
						},
						"custom-roam": { command: "/usr/local/bin/custom-roam" },
					},
				},
				null,
				2,
			);

			const outNoKey = runTrampoline(
				"home/dot_config/pi/server/default/modify_private_mcp.json.tmpl",
				input,
				{ homeDir: homeNoKey, work: false },
			);
			const parsedNoKey = JSON.parse(outNoKey) as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.deepEqual(parsedNoKey.mcpServers.toolbox, {
				enabled: false,
				command: `${homeNoKey}/.local/bin/toolbox-mcp`,
			});
			assert.deepEqual(parsedNoKey.mcpServers.peekaboo, {
				command: `${homeNoKey}/.local/bin/peekaboo-mcp`,
			});
			assert.equal("firecrawl" in parsedNoKey.mcpServers, false);
			assert.deepEqual(parsedNoKey.mcpServers["custom-roam"], {
				command: "/usr/local/bin/custom-roam",
			});

			const outWithKey = runTrampoline(
				"home/dot_config/pi/server/default/modify_private_mcp.json.tmpl",
				input,
				{ homeDir: homeWithKey, work: false },
			);
			assert.equal(
				runTrampoline(
					"home/dot_config/pi/server/default/modify_private_mcp.json.tmpl",
					outWithKey,
					{ homeDir: homeWithKey, work: false },
				),
				outWithKey,
			);
			const parsedWithKey = JSON.parse(outWithKey) as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.deepEqual(parsedWithKey.mcpServers.firecrawl, {
				command: `${homeWithKey}/.local/bin/firecrawl-mcp`,
			});
		});

		await t.test("Paseo MCP trampoline", () => {
			const input = JSON.stringify(
				{
					mcpServers: {
						toolbox: {
							command: "/stale/toolbox",
							enabled: false,
						},
						"custom-paseo-mcp": { url: "http://127.0.0.1:8787/mcp" },
					},
				},
				null,
				2,
			);

			const outNoKey = runTrampoline(
				"home/dot_config/paseo-mcp/modify_private_servers.json.tmpl",
				input,
				{ homeDir: homeNoKey, work: false },
			);
			const parsedNoKey = JSON.parse(outNoKey) as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.deepEqual(parsedNoKey.mcpServers.toolbox, {
				enabled: false,
				command: `${homeNoKey}/.local/bin/toolbox-mcp`,
			});
			assert.deepEqual(parsedNoKey.mcpServers.peekaboo, {
				command: `${homeNoKey}/.local/bin/peekaboo-mcp`,
			});
			assert.equal("firecrawl" in parsedNoKey.mcpServers, false);
			assert.deepEqual(parsedNoKey.mcpServers["custom-paseo-mcp"], {
				url: "http://127.0.0.1:8787/mcp",
			});

			const outWithKey = runTrampoline(
				"home/dot_config/paseo-mcp/modify_private_servers.json.tmpl",
				input,
				{ homeDir: homeWithKey, work: false },
			);
			assert.equal(
				runTrampoline(
					"home/dot_config/paseo-mcp/modify_private_servers.json.tmpl",
					outWithKey,
					{ homeDir: homeWithKey, work: false },
				),
				outWithKey,
			);
			const parsedWithKey = JSON.parse(outWithKey) as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.deepEqual(parsedWithKey.mcpServers.firecrawl, {
				command: `${homeWithKey}/.local/bin/firecrawl-mcp`,
			});
		});
	} finally {
		rmSync(homeNoKey, { recursive: true, force: true });
		rmSync(homeWithKey, { recursive: true, force: true });
	}
});

test("Encrypted work overlay files exist as age ciphertexts and respect three-profile chezmoi gating", () => {
	for (const relPath of [
		"home/.work/mcp.toml.age",
		"home/dot_config/private_mcphub/encrypted_private_config.json.age",
		"home/dot_config/private_mcphub/encrypted_private_token.age",
	]) {
		const absPath = path.join(REPO_ROOT, relPath);
		assert.equal(existsSync(absPath), true, `Missing encrypted source: ${relPath}`);
		const text = readFileSync(absPath, "utf8");
		assert.equal(
			text.startsWith("-----BEGIN AGE ENCRYPTED FILE-----\n"),
			true,
			`${relPath} must be ASCII-armored age ciphertext`,
		);
	}

	const homeNoKey = createIsolatedHome({ withAgeKey: false });
	const homeWithKey = createIsolatedHome({ withAgeKey: true });
	try {
		const personalNoKey = chezmoiPathList("managed", homeNoKey, false);
		const personalWithKey = chezmoiPathList("managed", homeWithKey, false);
		const workWithKey = chezmoiPathList("managed", homeWithKey, true);

		for (const target of [
			".local/bin/mcp-gateway",
			".local/lib/mcp-gateway/main.ts",
			".local/bin/toolbox-mcp",
			".local/lib/toolbox-mcp/main.ts",
			".config/pi/AGENTS.md",
			".config/pi/server/default/mcp.json",
			".config/paseo-mcp/servers.json",
		]) {
			assert.equal(personalNoKey.has(target), true, `Expected ${target} in Profile 1`);
			assert.equal(personalWithKey.has(target), true, `Expected ${target} in Profile 2`);
			assert.equal(workWithKey.has(target), true, `Expected ${target} in Profile 3`);
		}

		// .work/mcp.toml.age is never deployed directly in any profile.
		for (const set of [personalNoKey, personalWithKey, workWithKey]) {
			assert.equal(set.has(".work/mcp.toml.age"), false);
			assert.equal(set.has(".work"), false);
		}

		// mcphub config/token are work-overlay only.
		for (const workTarget of [
			".config/mcphub/config.json",
			".config/mcphub/token",
		]) {
			assert.equal(personalNoKey.has(workTarget), false);
			assert.equal(personalWithKey.has(workTarget), false);
			assert.equal(workWithKey.has(workTarget), true);
		}
	} finally {
		rmSync(homeNoKey, { recursive: true, force: true });
		rmSync(homeWithKey, { recursive: true, force: true });
	}
});
