import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const MOCK_HOME = "/mock/home";

type TargetOs = "darwin" | "linux";

function redactBearer(text: string): string {
	return text.replace(/Bearer\s+[^\s"',}]+/g, "Bearer [REDACTED]");
}

function renderTemplate(relPath: string, os: TargetOs = "darwin"): string {
	const templateBytes = readFileSync(path.join(REPO_ROOT, relPath));
	const overrideData = JSON.stringify({
		chezmoi: {
			os,
			homeDir: MOCK_HOME,
		},
	});
	const result = spawnSync(
		"chezmoi",
		["--source", REPO_ROOT, "execute-template", "--override-data", overrideData],
		{
			input: templateBytes,
			encoding: "utf8",
		},
	);
	assert.equal(
		result.status,
		0,
		`chezmoi execute-template failed for ${relPath}: ${redactBearer(result.stderr)}`,
	);
	return result.stdout;
}

function runPythonScript(
	script: string,
	stdinText: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("python3", ["/dev/fd/3"], {
			env: { ...process.env, HOME: MOCK_HOME },
			stdio: ["pipe", "pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (status) => {
			resolve({ status, stdout, stderr });
		});

		const scriptPipe = child.stdio[3];
		if (!scriptPipe || !("end" in scriptPipe)) {
			reject(new Error("Missing fd 3 pipe for rendered modifier script"));
			return;
		}
		scriptPipe.end(script, "utf8");
		child.stdin.end(stdinText, "utf8");
	});
}

async function runModifier(
	relPath: string,
	input: string,
	os: TargetOs = "darwin",
): Promise<string> {
	const script = renderTemplate(relPath, os);
	const result = await runPythonScript(script, input);
	assert.equal(
		result.status,
		0,
		`Modifier ${relPath} exited with ${result.status}: ${redactBearer(result.stderr)}`,
	);
	return result.stdout;
}

test("Antigravity MCP modifier registers ags-query, removes legacy zhiyan-log, and preserves custom config", async (t) => {
	const cases: Array<{
		name: string;
		os: TargetOs;
		input: Record<string, unknown>;
		expectPeekaboo: boolean;
	}> = [
		{
			name: "darwin migration with legacy zhiyan-log and unrelated servers",
			os: "darwin",
			expectPeekaboo: true,
			input: {
				theme: "dark",
				mcpServers: {
					"zhiyan-log": {
						url: "https://mcpgw.knot.woa.com/zhiyan/log",
						headers: { Authorization: "Bearer legacy-token" },
					},
					"custom-local": {
						command: "/usr/local/bin/my-mcp",
						args: ["--flag"],
						env: { FOO: "bar" },
					},
					"custom-remote": {
						url: "https://example.internal/mcp",
						headers: { "X-Custom": "keep-me" },
					},
					"ags-query": {
						url: "https://stale.example/mcp",
						headers: { Authorization: "Bearer stale" },
						disabled: false,
					},
				},
			},
		},
		{
			name: "linux migration omits darwin-only peekaboo while registering ags-query",
			os: "linux",
			expectPeekaboo: false,
			input: {
				mcpServers: {
					"zhiyan-log": {
						url: "https://mcpgw.knot.woa.com/zhiyan/log",
					},
					"custom-linux": {
						command: "/opt/tools/mcp",
					},
				},
			},
		},
		{
			name: "empty config bootstraps managed servers without zhiyan-log",
			os: "darwin",
			expectPeekaboo: true,
			input: {},
		},
	];

	for (const tc of cases) {
		await t.test(tc.name, async () => {
			const firstOut = await runModifier(
				"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
				`${JSON.stringify(tc.input, null, 2)}\n`,
				tc.os,
			);
			const secondOut = await runModifier(
				"home/dot_gemini/config/modify_private_mcp_config.json.tmpl",
				firstOut,
				tc.os,
			);
			assert.equal(secondOut === firstOut, true, "Antigravity modifier output must be idempotent");
			const parsed = JSON.parse(firstOut) as {
				theme?: string;
				mcpServers: Record<string, Record<string, unknown>>;
			};
			const servers = parsed.mcpServers;

			assert.equal("zhiyan-log" in servers, false, "legacy zhiyan-log must be removed");
			assert.equal(servers["ags-query"]?.command, `${MOCK_HOME}/.local/bin/ags-query`);
			assert.equal("url" in (servers["ags-query"] ?? {}), false, "stale url must be stripped");
			assert.equal("headers" in (servers["ags-query"] ?? {}), false, "stale headers must be stripped");
			assert.equal(servers.toolbox?.command, `${MOCK_HOME}/.local/bin/toolbox-mcp`);
			assert.deepEqual(servers.toolbox?.tools, {
				fast_search: { eager: true },
				fast_outline: { eager: true },
				data_query: { eager: true },
				shell_batch: { eager: true },
			});
			assert.equal(servers.firecrawl?.command, `${MOCK_HOME}/.local/bin/firecrawl-mcp`);
			assert.equal(servers.iWiki?.url, "https://prod.mcp.it.woa.com/app_iwiki_mcp/mcp3");
			assert.equal(servers.tapd_mcp_http?.url, "https://mcpgw.knot.woa.com/tapd/");
			assert.equal(servers.gongfeng?.url, "https://mcpgw.knot.woa.com/gongfeng");

			if (tc.expectPeekaboo) {
				assert.equal(servers.peekaboo?.command, `${MOCK_HOME}/.local/bin/peekaboo-mcp`);
			} else {
				assert.equal(servers.peekaboo, undefined);
			}

			if ("theme" in tc.input) {
				assert.equal(parsed.theme, tc.input.theme);
			}
			const inputServers = (tc.input.mcpServers ?? {}) as Record<string, unknown>;
			if ("custom-local" in inputServers) {
				assert.deepEqual(servers["custom-local"], inputServers["custom-local"]);
			}
			if ("custom-remote" in inputServers) {
				assert.deepEqual(servers["custom-remote"], inputServers["custom-remote"]);
			}
			if ("custom-linux" in inputServers) {
				assert.deepEqual(servers["custom-linux"], inputServers["custom-linux"]);
			}
			if ("ags-query" in inputServers) {
				assert.equal(servers["ags-query"]?.disabled, false);
			}
		});
	}
});

test("Cursor MCP modifier registers ags-query, removes legacy zhiyan-log, and preserves custom config", async (t) => {
	const cases: Array<{
		name: string;
		os: TargetOs;
		input: Record<string, unknown>;
		expectPeekaboo: boolean;
		expectLegacyTapdMigrated?: boolean;
	}> = [
		{
			name: "darwin migration removes zhiyan-log, prunes antigravity-only servers, migrates legacy tapd, and preserves custom servers",
			os: "darwin",
			expectPeekaboo: true,
			expectLegacyTapdMigrated: true,
			input: {
				extraSetting: true,
				mcpServers: {
					"zhiyan-log": {
						url: "https://mcpgw.knot.woa.com/zhiyan/log",
						headers: { Authorization: "Bearer legacy" },
					},
					firecrawl: { command: "/mock/home/.local/bin/firecrawl-mcp" },
					peekaboo: { command: "/mock/home/.local/bin/peekaboo-mcp" },
					tapd: {
						url: "https://mcpgw.knot.woa.com/tapd/",
						customFlag: "keep",
					},
					"custom-cursor-mcp": {
						command: "/usr/local/bin/cursor-helper",
						args: ["--stdio"],
					},
					"ags-query": {
						url: "https://stale.example/mcp",
						headers: { Authorization: "Bearer stale" },
					},
				},
			},
		},
		{
			name: "linux migration registers ags-query without antigravity-only servers",
			os: "linux",
			expectPeekaboo: false,
			input: {
				mcpServers: {
					"zhiyan-log": { url: "https://mcpgw.knot.woa.com/zhiyan/log" },
					"custom-team-mcp": { url: "https://team.internal/mcp" },
				},
			},
		},
		{
			name: "empty config bootstraps managed servers cleanly",
			os: "darwin",
			expectPeekaboo: true,
			input: {},
		},
	];

	for (const tc of cases) {
		await t.test(tc.name, async () => {
			const firstOut = await runModifier(
				"home/dot_cursor/modify_private_mcp.json.tmpl",
				`${JSON.stringify(tc.input, null, 2)}\n`,
				tc.os,
			);
			const secondOut = await runModifier(
				"home/dot_cursor/modify_private_mcp.json.tmpl",
				firstOut,
				tc.os,
			);
			assert.equal(secondOut === firstOut, true, "Cursor modifier output must be idempotent");

			const parsed = JSON.parse(firstOut) as {
				extraSetting?: boolean;
				mcpServers: Record<string, Record<string, unknown>>;
			};
			const servers = parsed.mcpServers;

			assert.equal("zhiyan-log" in servers, false, "legacy zhiyan-log must be removed");
			assert.equal("firecrawl" in servers, false, "antigravity-only firecrawl must be removed from Cursor");
			assert.equal(servers["ags-query"]?.command, `${MOCK_HOME}/.local/bin/ags-query`);
			assert.equal("url" in (servers["ags-query"] ?? {}), false);
			assert.equal("headers" in (servers["ags-query"] ?? {}), false);
			assert.equal(servers.toolbox?.command, `${MOCK_HOME}/.local/bin/toolbox-mcp`);
			assert.equal(servers.iWiki?.url, "https://prod.mcp.it.woa.com/app_iwiki_mcp/mcp3");
			assert.equal(servers.tapd_mcp_http?.url, "https://mcpgw.knot.woa.com/tapd/");
			assert.equal(servers.gongfeng?.url, "https://mcpgw.knot.woa.com/gongfeng");
			assert.equal(servers.getoutline?.url, "https://ags-docs.woa.com/mcp");
			assert.match(
				String((servers.getoutline?.headers as Record<string, unknown> | undefined)?.Authorization ?? ""),
				/^Bearer \S+$/,
			);

			if (tc.expectPeekaboo) {
				assert.equal(servers.peekaboo?.command, `${MOCK_HOME}/.local/bin/peekaboo-mcp`);
			} else {
				assert.equal("peekaboo" in servers, false);
			}
			if (tc.expectLegacyTapdMigrated) {
				assert.equal("tapd" in servers, false);
				assert.equal(servers.tapd_mcp_http?.customFlag, "keep");
			}
			if ("extraSetting" in tc.input) {
				assert.equal(parsed.extraSetting, tc.input.extraSetting);
			}
			const inputServers = (tc.input.mcpServers ?? {}) as Record<string, unknown>;
			if ("custom-cursor-mcp" in inputServers) {
				assert.deepEqual(servers["custom-cursor-mcp"], inputServers["custom-cursor-mcp"]);
			}
			if ("custom-team-mcp" in inputServers) {
				assert.deepEqual(servers["custom-team-mcp"], inputServers["custom-team-mcp"]);
			}
		});
	}
});

test("Pi MCP modifier registers ags-query, removes legacy zhiyan-log, and preserves custom config", async (t) => {
	const cases: Array<{
		name: string;
		os: TargetOs;
		input: Record<string, unknown>;
		expectPeekaboo: boolean;
	}> = [
		{
			name: "darwin migration removes zhiyan-log, antigravity-only servers, and retired browser servers while preserving custom config",
			os: "darwin",
			expectPeekaboo: true,
			input: {
				settings: { toolPrefix: "server", idleTimeout: 10 },
				imports: ["cursor"],
				mcpServers: {
					"zhiyan-log": {
						url: "https://mcpgw.knot.woa.com/zhiyan/log",
						auth: "bearer",
						httpTransport: "streamable-http",
						requestTimeoutMs: 60_000,
					},
					firecrawl: { command: "/mock/home/.local/bin/firecrawl-mcp", lifecycle: "lazy" },
					peekaboo: { command: "/mock/home/.local/bin/peekaboo-mcp", lifecycle: "lazy" },
					"chrome-devtools": { command: "npx", args: ["chrome-devtools-mcp"] },
					playwright: { command: "npx", args: ["@playwright/mcp"] },
					"custom-pi-mcp": {
						command: "/usr/local/bin/pi-custom",
						lifecycle: "keep-alive",
					},
					"ags-query": {
						url: "https://stale.example/mcp",
						httpTransport: "streamable-http",
						auth: "bearer",
					},
				},
			},
		},
		{
			name: "linux migration registers ags-query without antigravity-only servers",
			os: "linux",
			expectPeekaboo: false,
			input: {
				mcpServers: {
					"zhiyan-log": { url: "https://mcpgw.knot.woa.com/zhiyan/log" },
					"custom-linux-pi": { url: "https://linux-mcp.internal" },
				},
			},
		},
		{
			name: "empty config bootstraps managed Pi servers cleanly",
			os: "darwin",
			expectPeekaboo: true,
			input: {},
		},
	];

	for (const tc of cases) {
		await t.test(tc.name, async () => {
			const firstOut = await runModifier(
				"home/dot_pi/private_agent/modify_private_mcp.json.tmpl",
				`${JSON.stringify(tc.input, null, 2)}\n`,
				tc.os,
			);
			const secondOut = await runModifier(
				"home/dot_pi/private_agent/modify_private_mcp.json.tmpl",
				firstOut,
				tc.os,
			);
			assert.equal(secondOut === firstOut, true, "Pi modifier output must be idempotent");

			const parsed = JSON.parse(firstOut) as {
				settings?: Record<string, unknown>;
				imports?: string[];
				mcpServers: Record<string, Record<string, unknown>>;
			};
			const servers = parsed.mcpServers;

			assert.equal("zhiyan-log" in servers, false, "legacy zhiyan-log must be removed");
			assert.equal("firecrawl" in servers, false, "antigravity-only firecrawl must be removed from Pi");
			assert.equal("chrome-devtools" in servers, false);
			assert.equal("playwright" in servers, false);

			assert.deepEqual(servers["ags-query"], {
				command: `${MOCK_HOME}/.local/bin/ags-query`,
				timeout: 600,
			});
			assert.deepEqual(servers.toolbox, {
				command: `${MOCK_HOME}/.local/bin/toolbox-mcp`,
				timeout: 600,
			});
			assert.equal(servers.tapd_mcp_http?.timeout, 20);
			assert.equal(servers.tapd_mcp_http?.httpTransport, undefined);
			assert.equal(servers.tapd_mcp_http?.requestTimeoutMs, undefined);
			assert.equal(servers.tapd_mcp_http?.auth, undefined);
			assert.equal(servers.gongfeng?.timeout, 60);
			assert.deepEqual(servers.iWiki?.headers, {
				Authorization: `!echo Bearer $(/bin/cat ${MOCK_HOME}/.config/taihu.txt)`,
			});
			assert.equal(servers.iWiki?.bearerToken, undefined);
			assert.equal(servers.iWiki?.auth, undefined);

			if (tc.expectPeekaboo) {
				assert.equal(servers.peekaboo?.command, `${MOCK_HOME}/.local/bin/peekaboo-mcp`);
			} else {
				assert.equal("peekaboo" in servers, false);
			}
			if ("settings" in tc.input) {
				assert.deepEqual(parsed.settings, tc.input.settings);
			}
			if ("imports" in tc.input) {
				assert.deepEqual(parsed.imports, tc.input.imports);
			}
			const inputServers = (tc.input.mcpServers ?? {}) as Record<string, unknown>;
			if ("custom-pi-mcp" in inputServers) {
				assert.deepEqual(servers["custom-pi-mcp"], inputServers["custom-pi-mcp"]);
			}
			if ("custom-linux-pi" in inputServers) {
				assert.deepEqual(servers["custom-linux-pi"], inputServers["custom-linux-pi"]);
			}
		});
	}
});

function parseToml(tomlText: string): Record<string, unknown> {
	const result = spawnSync(
		"python3",
		["-c", "import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"],
		{ input: tomlText, encoding: "utf8" },
	);
	assert.equal(
		result.status,
		0,
		`Generated Codex config is not valid TOML: ${redactBearer(result.stderr)}`,
	);
	return JSON.parse(result.stdout) as Record<string, unknown>;
}

test("Codex TOML modifier registers ags-query, removes legacy zhiyan-log tables/subtables, and preserves valid TOML", async (t) => {
	const cases: Array<{
		name: string;
		os: TargetOs;
		input: string;
		expectPeekaboo: boolean;
		assertExtra?: (parsed: Record<string, unknown>, rawOut: string) => void;
	}> = [
		{
			name: "removes inline zhiyan-log between custom servers and preserves comments and top-level settings",
			os: "darwin",
			expectPeekaboo: true,
			input: [
				'# Personal Codex defaults',
				'model = "gpt-5.4"',
				'approval_policy = "on-request"',
				"",
				"[features]",
				"multi_agent = true",
				"shell_snapshot = true",
				"",
				"[profiles.fast]",
				'model = "gpt-5-mini"',
				"",
				"[mcp_servers.custom-before]",
				'command = "/usr/local/bin/custom-before"',
				'args = ["--serve"]',
				"",
				"[mcp_servers.zhiyan-log]",
				'url = "https://mcpgw.knot.woa.com/zhiyan/log"',
				'http_headers = { Authorization = "Bearer legacy-token" }',
				"",
				"[mcp_servers.firecrawl]",
				'command = "/mock/home/.local/bin/firecrawl-mcp"',
				"",
				"[mcp_servers.peekaboo]",
				'command = "/mock/home/.local/bin/peekaboo-mcp"',
				"",
				"[mcp_servers.custom-after]",
				'url = "https://custom-after.internal/mcp"',
				"",
			].join("\n"),
			assertExtra(parsed, rawOut) {
				assert.equal(parsed.model, "gpt-5.4");
				assert.equal(parsed.approval_policy, "on-request");
				assert.equal(rawOut.includes("# Personal Codex defaults"), true);
				const features = parsed.features as Record<string, unknown>;
				assert.equal(features.multi_agent_v2, true);
				assert.equal(features.shell_snapshot, true);
				assert.deepEqual(
					(parsed.profiles as Record<string, unknown>).fast,
					{ model: "gpt-5-mini" },
				);
				const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
				assert.deepEqual(servers["custom-before"], {
					command: "/usr/local/bin/custom-before",
					args: ["--serve"],
				});
				assert.deepEqual(servers["custom-after"], {
					url: "https://custom-after.internal/mcp",
				});
			},
		},
		{
			name: "removes nested and non-contiguous zhiyan-log subtables while preserving prefix-similar custom server",
			os: "darwin",
			expectPeekaboo: true,
			input: [
				"[mcp_servers.zhiyan-log]",
				'url = "https://mcpgw.knot.woa.com/zhiyan/log"',
				"",
				"[mcp_servers.zhiyan-log.http_headers]",
				'Authorization = "Bearer old-token"',
				'X-Extra = "drop-me"',
				"",
				"[mcp_servers.zhiyan-log-custom]",
				'url = "https://keep-prefix-collision.internal/mcp"',
				"",
				"[mcp_servers.zhiyan-log.env]",
				'DEBUG = "1"',
				"",
				"[mcp_servers.another-custom]",
				'command = "/opt/bin/another"',
				"",
			].join("\n"),
			assertExtra(parsed) {
				const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
				assert.deepEqual(servers["zhiyan-log-custom"], {
					url: "https://keep-prefix-collision.internal/mcp",
				});
				assert.deepEqual(servers["another-custom"], {
					command: "/opt/bin/another",
				});
			},
		},
		{
			name: "removes quoted zhiyan-log tables and preserves immediately following array-of-tables",
			os: "darwin",
			expectPeekaboo: true,
			input: [
				'[mcp_servers."zhiyan-log"]',
				'url = "https://mcpgw.knot.woa.com/zhiyan/log"',
				"",
				'[mcp_servers."zhiyan-log".http_headers]',
				'Authorization = "Bearer quoted-old"',
				"",
				"[[projects]]",
				'path = "/tmp/my-repo"',
				'trust_level = "trusted"',
				"",
			].join("\n"),
			assertExtra(parsed) {
				assert.deepEqual(parsed.projects, [
					{ path: "/tmp/my-repo", trust_level: "trusted" },
				]);
			},
		},
		{
			name: "removes direct inline zhiyan-log entry under [mcp_servers] without harming sibling inline server",
			os: "darwin",
			expectPeekaboo: true,
			input: [
				"[mcp_servers]",
				'zhiyan-log = { url = "https://mcpgw.knot.woa.com/zhiyan/log" }',
				'custom-inline = { url = "https://inline.internal/mcp" }',
				"",
			].join("\n"),
			assertExtra(parsed) {
				const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
				assert.deepEqual(servers["custom-inline"], {
					url: "https://inline.internal/mcp",
				});
			},
		},
		{
			name: "handles file containing only legacy zhiyan-log cleanly",
			os: "darwin",
			expectPeekaboo: true,
			input: [
				"[mcp_servers.zhiyan-log]",
				'url = "https://mcpgw.knot.woa.com/zhiyan/log"',
			].join("\n"),
		},
		{
			name: "updates pre-existing quoted [mcp_servers.\"ags-query\"] table in place without duplicating",
			os: "darwin",
			expectPeekaboo: true,
			input: [
				'model = "gpt-5.4"',
				"",
				'[mcp_servers."ags-query"]',
				'url = "https://stale.example/mcp"',
				'http_headers = { Authorization = "Bearer stale-token" }',
				"enabled = true",
				"",
				"[mcp_servers.custom-keep]",
				'command = "/usr/local/bin/keep"',
				"",
			].join("\n"),
			assertExtra(parsed, rawOut) {
				const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
				assert.equal(servers["ags-query"]?.enabled, true);
				assert.equal("url" in (servers["ags-query"] ?? {}), false);
				assert.equal("http_headers" in (servers["ags-query"] ?? {}), false);
				assert.deepEqual(servers["custom-keep"], {
					command: "/usr/local/bin/keep",
				});
				const agsHeaders = rawOut.match(/^\[mcp_servers\.(?:"ags-query"|'ags-query'|ags-query)\]/gm) ?? [];
				assert.equal(agsHeaders.length, 1, `Expected single ags-query table header, got: ${agsHeaders.join(", ")}`);
			},
		},
		{
			name: "linux migration registers ags-query, removes zhiyan-log, and skips darwin-only peekaboo and plugins",
			os: "linux",
			expectPeekaboo: false,
			input: [
				'model = "gpt-5.4"',
				"",
				"[mcp_servers.zhiyan-log]",
				'url = "https://mcpgw.knot.woa.com/zhiyan/log"',
				"",
				"[mcp_servers.custom-linux]",
				'command = "/usr/local/bin/linux-tool"',
				"",
			].join("\n"),
			assertExtra(parsed) {
				assert.equal("plugins" in parsed, false, "linux should not add darwin plugin overrides");
				const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
				assert.deepEqual(servers["custom-linux"], {
					command: "/usr/local/bin/linux-tool",
				});
			},
		},
	];

	for (const tc of cases) {
		await t.test(tc.name, async () => {
			const firstOut = await runModifier(
				"home/dot_codex/modify_private_config.toml.tmpl",
				tc.input,
				tc.os,
			);
			const secondOut = await runModifier(
				"home/dot_codex/modify_private_config.toml.tmpl",
				firstOut,
				tc.os,
			);
			assert.equal(secondOut === firstOut, true, "Codex modifier output must be idempotent");

			const parsed = parseToml(firstOut);
			const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;

			assert.equal("zhiyan-log" in servers, false, "legacy zhiyan-log must be removed");
			assert.equal("firecrawl" in servers, false, "antigravity-only firecrawl must be removed from Codex");
			if (tc.os === "darwin") {
				assert.equal(servers.peekaboo?.command, `${MOCK_HOME}/.local/bin/peekaboo-mcp`);
			} else {
				assert.equal("peekaboo" in servers, false, "darwin-only peekaboo must be omitted on Linux");
			}
			assert.equal(servers.getoutline?.url, "https://ags-docs.woa.com/mcp");
			assert.match(
				String((servers.getoutline?.http_headers as Record<string, unknown> | undefined)?.Authorization ?? ""),
				/^Bearer \S+$/,
			);
			assert.equal(servers["ags-query"]?.command, `${MOCK_HOME}/.local/bin/ags-query`);
			assert.equal(servers["ags-query"]?.startup_timeout_sec, 120);
			assert.equal(servers["ags-query"]?.tool_timeout_sec, 600);
			assert.equal("url" in (servers["ags-query"] ?? {}), false);
			assert.equal("http_headers" in (servers["ags-query"] ?? {}), false);
			assert.equal(servers.toolbox?.command, `${MOCK_HOME}/.local/bin/toolbox-mcp`);
			assert.equal(servers.toolbox?.startup_timeout_sec, 120);
			assert.equal(servers.toolbox?.tool_timeout_sec, 600);
			assert.equal(servers.iWiki?.url, "https://prod.mcp.it.woa.com/app_iwiki_mcp/mcp3");
			assert.equal(Array.isArray(servers.iWiki?.enabled_tools), true);
			assert.equal(
				(servers.iWiki?.enabled_tools as string[]).includes("searchDocument"),
				true,
			);
			assert.equal(
				(servers.iWiki?.enabled_tools as string[]).includes("smartsheetAddField"),
				false,
			);
			assert.equal(servers.tapd_mcp_http?.url, "https://mcpgw.knot.woa.com/tapd/");
			assert.equal(servers.gongfeng?.url, "https://mcpgw.knot.woa.com/gongfeng");
			assert.equal(Array.isArray(servers.gongfeng?.enabled_tools), true);
			assert.equal(
				(servers.gongfeng?.enabled_tools as string[]).includes("get_blob_content"),
				true,
			);
			assert.equal(
				(servers.gongfeng?.enabled_tools as string[]).some((name) => name.includes("svn")),
				false,
				"SVN tools must be excluded from Codex gongfeng allowlist",
			);
			tc.assertExtra?.(parsed, firstOut);
		});
	}
});

test("Pi Roam MCP modifier registers all shared servers including firecrawl, bridges Bearer HTTP servers, and preserves custom config", async (t) => {
	const cases: Array<{
		name: string;
		os: TargetOs;
		input: Record<string, unknown>;
		expectPeekaboo: boolean;
	}> = [
		{
			name: "darwin migration bridges HTTP servers, enables firecrawl, strips refused keys, and keeps custom servers",
			os: "darwin",
			expectPeekaboo: true,
			input: {
				mcpServers: {
					"zhiyan-log": {
						url: "https://mcpgw.knot.woa.com/zhiyan/log",
					},
					iWiki: {
						url: "https://prod.mcp.it.woa.com/app_iwiki_mcp/mcp3",
						headers: { Authorization: "Bearer stale" },
						timeout: 30,
						enabled: false,
					},
					"custom-roam": {
						command: "/usr/local/bin/custom-roam-mcp",
					},
				},
			},
		},
		{
			name: "linux migration omits darwin-only peekaboo while keeping firecrawl and bridged HTTP servers",
			os: "linux",
			expectPeekaboo: false,
			input: {
				mcpServers: {
					peekaboo: {
						command: "/mock/home/.local/bin/peekaboo-mcp",
					},
				},
			},
		},
		{
			name: "empty config bootstraps Pi Roam MCP servers",
			os: "darwin",
			expectPeekaboo: true,
			input: {},
		},
	];

	const refusedFields = ["headers", "oauth", "auth", "env", "runOn", "shared", "timeout", "protocol"];
	const bridgeCommand = `${MOCK_HOME}/.config/pi/bin/mcp-http-bearer-bridge`;

	for (const tc of cases) {
		await t.test(tc.name, async () => {
			const firstOut = await runModifier(
				"home/dot_config/pi/server/default/modify_private_mcp.json.tmpl",
				`${JSON.stringify(tc.input, null, 2)}\n`,
				tc.os,
			);
			const secondOut = await runModifier(
				"home/dot_config/pi/server/default/modify_private_mcp.json.tmpl",
				firstOut,
				tc.os,
			);
			assert.equal(secondOut === firstOut, true, "Pi Roam modifier output must be idempotent");

			const parsed = JSON.parse(firstOut) as { mcpServers: Record<string, Record<string, unknown>> };
			const servers = parsed.mcpServers;

			assert.equal("zhiyan-log" in servers, false, "legacy zhiyan-log must be removed");
			assert.deepEqual(servers.toolbox, { command: `${MOCK_HOME}/.local/bin/toolbox-mcp` });
			assert.deepEqual(servers["ags-query"], { command: `${MOCK_HOME}/.local/bin/ags-query` });
			assert.deepEqual(servers.firecrawl, { command: `${MOCK_HOME}/.local/bin/firecrawl-mcp` });
			if (tc.expectPeekaboo) {
				assert.deepEqual(servers.peekaboo, { command: `${MOCK_HOME}/.local/bin/peekaboo-mcp` });
			} else {
				assert.equal("peekaboo" in servers, false, "darwin-only peekaboo must be omitted on Linux");
			}

			assert.equal(servers.iWiki?.command, bridgeCommand);
			assert.deepEqual(servers.iWiki?.args, [
				"https://prod.mcp.it.woa.com/app_iwiki_mcp/mcp3",
				`${MOCK_HOME}/.config/taihu.txt`,
			]);
			assert.equal(servers.tapd_mcp_http?.command, bridgeCommand);
			assert.deepEqual(servers.tapd_mcp_http?.args, [
				"https://mcpgw.knot.woa.com/tapd/",
				`${MOCK_HOME}/.config/taihu.txt`,
			]);
			assert.equal(servers.gongfeng?.command, bridgeCommand);
			assert.deepEqual(servers.gongfeng?.args, [
				"https://mcpgw.knot.woa.com/gongfeng",
				`${MOCK_HOME}/.config/taihu.txt`,
			]);
			assert.equal(servers.getoutline?.command, bridgeCommand);
			assert.deepEqual(servers.getoutline?.args, [
				"https://ags-docs.woa.com/mcp",
				`${MOCK_HOME}/.config/ags-docs-token.txt`,
			]);

			for (const [name, entry] of Object.entries(servers)) {
				if (name === "custom-roam") continue;
				for (const field of refusedFields) {
					assert.equal(
						field in entry,
						false,
						`Pi Roam server ${name} must not emit refused/unapplied field "${field}"`,
					);
				}
			}

			if (tc.name.includes("keeps custom servers")) {
				assert.equal(servers.iWiki?.enabled, false, "explicit enabled=false must be preserved");
				assert.deepEqual(servers["custom-roam"], { command: "/usr/local/bin/custom-roam-mcp" });
			}
		});
	}
});

function chezmoiPathList(subcommand: "managed" | "ignored", os: TargetOs): Set<string> {
	const overrideData = JSON.stringify({
		chezmoi: {
			os,
			homeDir: MOCK_HOME,
		},
	});
	const result = spawnSync(
		"chezmoi",
		["--source", REPO_ROOT, subcommand, "--override-data", overrideData],
		{ encoding: "utf8" },
	);
	assert.equal(
		result.status,
		0,
		`chezmoi ${subcommand} failed for ${os}: ${redactBearer(result.stderr)}`,
	);
	return new Set(
		result.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean),
	);
}

test("chezmoiignore allows ags-query runtime and encrypted token on Linux and macOS", async (t) => {
	const requiredTargets = [
		".config/ags-data-query",
		".config/ags-data-query/token",
		".config/ags-data-query/url",
		".config/pi/bin/mcp-http-bearer-bridge",
		".config/pi/bin/mcp-http-bearer-bridge.mjs",
		".config/pi/server/default/mcp.json",
		".local/bin/ags-query",
		".local/lib/ags-query",
		".local/lib/ags-query/main.mjs",
		".local/lib/ags-query/mcp.mjs",
		".local/lib/ags-query/policy.mjs",
		".local/lib/ags-query/shared.mjs",
		".local/lib/ags-query/snapshot.mjs",
		".local/lib/ags-query/sql-gate.mjs",
		".local/lib/ags-query/transport.mjs",
		".local/lib/ags-query/zhiyan.mjs",
		".local/bin/toolbox-mcp",
		".local/lib/toolbox-mcp",
		".local/lib/toolbox-mcp/main.mjs",
		".local/lib/toolbox-mcp/mcp.mjs",
		".local/lib/toolbox-mcp/search.mjs",
		".local/lib/toolbox-mcp/outline.mjs",
		".local/lib/toolbox-mcp/shell-batch.mjs",
		".local/lib/toolbox-mcp/data-query/engine.mjs",
		".local/lib/toolbox-mcp/data-query/format.mjs",
		".local/lib/toolbox-mcp/data-query/sources.mjs",
		".local/lib/toolbox-mcp/data-query/sql-guard.mjs",
	];

	for (const os of ["linux", "darwin"] as const) {
		await t.test(`manages ags-query targets on ${os}`, () => {
			const managed = chezmoiPathList("managed", os);
			const ignored = chezmoiPathList("ignored", os);

			for (const target of requiredTargets) {
				assert.equal(
					managed.has(target),
					true,
					`Expected ${target} to be managed on ${os}`,
				);
				assert.equal(
					ignored.has(target),
					false,
					`Expected ${target} not to be ignored on ${os}`,
				);
			}
		});
	}

	await t.test("rendered Linux .chezmoiignore contains explicit allowlist rules", () => {
		const rendered = renderTemplate("home/.chezmoiignore", "linux");
		const lines = new Set(rendered.split(/\r?\n/).map((line) => line.trim()));
		for (const rule of [
			"!.config/ags-data-query",
			"!.config/ags-data-query/token",
			"!.config/ags-data-query/url",
			"!.config/pi",
			"!.config/pi/bin",
			"!.config/pi/bin/mcp-http-bearer-bridge",
			"!.config/pi/bin/mcp-http-bearer-bridge.mjs",
			"!.config/pi/server",
			"!.config/pi/server/default",
			"!.config/pi/server/default/mcp.json",
			"!.local/bin/ags-query",
			"!.local/lib",
			"!.local/lib/ags-query",
			"!.local/lib/ags-query/**",
			"!.local/bin/toolbox-mcp",
			"!.local/lib/toolbox-mcp",
			"!.local/lib/toolbox-mcp/**",
		]) {
			assert.equal(lines.has(rule), true, `Missing Linux .chezmoiignore rule: ${rule}`);
		}
	});
});

test("age-encrypted ags-data-query token decrypts cleanly to a raw bearer token without plaintext in repo", () => {
	const encryptedPath = path.join(
		REPO_ROOT,
		"home/dot_config/private_ags-data-query/encrypted_private_token.age",
	);
	const rawCiphertext = readFileSync(encryptedPath, "utf8");
	const isAgeCiphertext =
		rawCiphertext.startsWith("-----BEGIN AGE ENCRYPTED FILE-----\n") ||
		rawCiphertext.startsWith("age-encryption.org/v1\n");
	assert.equal(isAgeCiphertext, true, "Token source file must be age-encrypted");

	const decrypted = spawnSync(
		"chezmoi",
		["--source", REPO_ROOT, "decrypt", encryptedPath],
		{ encoding: "utf8" },
	);
	assert.equal(
		decrypted.status,
		0,
		`chezmoi decrypt failed: ${redactBearer(decrypted.stderr)}`,
	);

	const token = decrypted.stdout;
	assert.equal(token.length >= 20, true, "Decrypted token must be non-empty");
	assert.equal(/^Bearer\s+/i.test(token), false, "Token must not include a Bearer prefix");
	assert.equal(/[\r\n\s]/.test(token), false, "Token must not contain newlines or whitespace");
	assert.equal(rawCiphertext.includes(token), false, "Ciphertext must not contain plaintext token");
});

test("age-encrypted ags-data-query URL decrypts cleanly with zero plaintext copies in repo", () => {
	const encryptedUrlPath = path.join(
		REPO_ROOT,
		"home/dot_config/private_ags-data-query/encrypted_private_url.age",
	);
	assert.equal(existsSync(encryptedUrlPath), true, "Expected encrypted_private_url.age");
	const urlCipher = readFileSync(encryptedUrlPath, "utf8");
	assert.equal(
		urlCipher.startsWith("-----BEGIN AGE ENCRYPTED FILE-----\n") ||
			urlCipher.startsWith("age-encryption.org/v1\n"),
		true,
		"URL source file must be age-encrypted",
	);
	const decryptedUrl = spawnSync(
		"chezmoi",
		["--source", REPO_ROOT, "decrypt", encryptedUrlPath],
		{ encoding: "utf8" },
	);
	assert.equal(decryptedUrl.status, 0, `chezmoi decrypt failed: ${decryptedUrl.stderr}`);
	const urlText = decryptedUrl.stdout.replace(/\r?\n$/, "");
	assert.match(urlText, /^https?:\/\/[^/\s]+\/mcp$/);
	assert.equal(urlCipher.includes(urlText), false);
});
