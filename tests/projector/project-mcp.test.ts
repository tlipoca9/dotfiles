import assert from "node:assert/strict";
import test from "node:test";
import {
	CLIENT_IDS,
	parseCodexToml,
	parseMergedCatalog,
	projectMcpConfig,
	type MergedCatalog,
} from "../../lib/projector/src/index.ts";

const MOCK_HOME = "/mock/home";

const TOKENS = {
	".config/example-token.txt": "tok_example_secret_12345",
	".config/docs-token.txt": "tok_docs_secret_67890",
} as const;

function buildSampleCatalog(): MergedCatalog {
	return parseMergedCatalog({
		personalCatalog: {
			retired: ["legacy-personal"],
			servers: {
				"local-tool": {
					command: ".local/bin/local-tool",
					antigravityEagerTools: ["fast_search", "fast_outline"],
				},
				"keyed-tool": {
					command: ".local/bin/keyed-tool",
					requiresAgeKey: true,
					clients: ["antigravity", "pi-roam"],
				},
			},
		},
		workCatalog: {
			retired: ["legacy-work"],
			servers: {
				"hub-lazy": {
					command: ".local/bin/mcp-gateway",
					args: ["--config", "~/.config/hub/config.json", "--mode=lazy"],
					antigravityEagerTools: ["list_tools"],
				},
				"docs-http": {
					url: "https://docs.example.test/mcp",
					auth: { kind: "bearer", tokenFile: ".config/docs-token.txt" },
					piCliTimeoutSec: 20,
				},
				"wiki-http": {
					url: "https://wiki.example.test/mcp",
					auth: { kind: "bearer", tokenFile: ".config/example-token.txt" },
					codexEnabledTools: ["search_wiki", "get_page"],
					codexDisabledTools: ["delete_page"],
					piCliTimeoutSec: 60,
				},
				"open-http": {
					url: "https://open.example.test/mcp",
					auth: "none",
				},
			},
		},
	});
}

test("Antigravity projection handles args with ~/ expansion, eager tools, requiresAgeKey, custom servers, and idempotency", () => {
	const catalog = buildSampleCatalog();
	const existing = JSON.stringify(
		{
			theme: "dark",
			mcpServers: {
				"legacy-personal": { url: "https://old.example.test/mcp" },
				"legacy-work": { command: "/old/bin/legacy-work" },
				"custom-user": {
					command: "/usr/local/bin/custom-mcp",
					args: ["--serve"],
				},
				"hub-lazy": {
					url: "https://stale.example.test/mcp",
					headers: { Authorization: "Bearer stale" },
					disabled: false,
				},
				"local-tool": {
					args: ["--stale-arg"],
					tools: {
						fast_search: { customProp: true },
						other_tool: { eager: false },
					},
				},
				"docs-http": {
					command: "/stale/cmd",
					headers: {
						authorization: "Bearer old-token",
						"X-Custom": "keep-me",
					},
				},
			},
		},
		null,
		2,
	);

	const outWithKey = projectMcpConfig({
		client: "antigravity",
		existingText: existing,
		catalog,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const outSecond = projectMcpConfig({
		client: "antigravity",
		existingText: outWithKey,
		catalog,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	assert.equal(outSecond, outWithKey, "Antigravity output must be idempotent");

	const parsed = JSON.parse(outWithKey) as {
		theme: string;
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.equal(parsed.theme, "dark");
	assert.equal("legacy-personal" in parsed.mcpServers, false);
	assert.equal("legacy-work" in parsed.mcpServers, false);
	assert.deepEqual(parsed.mcpServers["custom-user"], {
		command: "/usr/local/bin/custom-mcp",
		args: ["--serve"],
	});
	assert.deepEqual(parsed.mcpServers["hub-lazy"], {
		disabled: false,
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`, "--mode=lazy"],
		tools: {
			list_tools: { eager: true },
		},
	});
	assert.deepEqual(parsed.mcpServers["local-tool"], {
		command: `${MOCK_HOME}/.local/bin/local-tool`,
		tools: {
			fast_search: { customProp: true, eager: true },
			other_tool: { eager: false },
			fast_outline: { eager: true },
		},
	});
	assert.deepEqual(parsed.mcpServers["keyed-tool"], {
		command: `${MOCK_HOME}/.local/bin/keyed-tool`,
	});
	assert.deepEqual(parsed.mcpServers["docs-http"], {
		url: "https://docs.example.test/mcp",
		headers: {
			"X-Custom": "keep-me",
			Authorization: "Bearer tok_docs_secret_67890",
		},
	});
	assert.deepEqual(parsed.mcpServers["open-http"], {
		url: "https://open.example.test/mcp",
	});

	// When hasAgeKey=false, keyed-tool is removed cleanly even if previously present
	const outWithoutKey = projectMcpConfig({
		client: "antigravity",
		existingText: outWithKey,
		catalog,
		tokens: TOKENS,
		hasAgeKey: false,
		homeDir: MOCK_HOME,
	});
	const parsedNoKey = JSON.parse(outWithoutKey) as {
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.equal("keyed-tool" in parsedNoKey.mcpServers, false);
	assert.equal("local-tool" in parsedNoKey.mcpServers, true);
});

test("Cursor projection merges servers, omits client-excluded servers, preserves custom servers, and has no legacy rename hack", () => {
	const catalog = buildSampleCatalog();
	const existing = JSON.stringify({
		extraSetting: true,
		mcpServers: {
			"legacy-work": { url: "https://old.example.test/mcp" },
			"keyed-tool": { command: `${MOCK_HOME}/.local/bin/keyed-tool` },
			"custom-cursor": { command: "/usr/local/bin/cursor-helper" },
			"hub-lazy": {
				url: "https://stale.example.test/mcp",
				headers: { Authorization: "Bearer old" },
			},
		},
	});

	const first = projectMcpConfig({
		client: "cursor",
		existingText: existing,
		catalog,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const second = projectMcpConfig({
		client: "cursor",
		existingText: first,
		catalog,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	assert.equal(second, first);

	const parsed = JSON.parse(first) as {
		extraSetting: boolean;
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.equal(parsed.extraSetting, true);
	assert.equal("legacy-work" in parsed.mcpServers, false);
	assert.equal("keyed-tool" in parsed.mcpServers, false);
	assert.deepEqual(parsed.mcpServers["custom-cursor"], {
		command: "/usr/local/bin/cursor-helper",
	});
	assert.deepEqual(parsed.mcpServers["hub-lazy"], {
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`, "--mode=lazy"],
	});
	assert.deepEqual(parsed.mcpServers["local-tool"], {
		command: `${MOCK_HOME}/.local/bin/local-tool`,
	});
	assert.deepEqual(parsed.mcpServers["docs-http"], {
		url: "https://docs.example.test/mcp",
		headers: { Authorization: "Bearer tok_docs_secret_67890" },
	});
});

test("Pi CLI projection emits shell-quoted cat headers, stdio args, timeouts, and strips legacy adapter keys", () => {
	const catalog = buildSampleCatalog();
	const homeWithSpace = "/mock/home with space";
	const existing = JSON.stringify({
		settings: { toolPrefix: "server" },
		mcpServers: {
			"legacy-work": { url: "https://old.example.test/mcp" },
			"keyed-tool": { command: "/old/keyed-tool", lifecycle: "lazy" },
			"custom-pi": { command: "/usr/local/bin/custom-pi", lifecycle: "keep-alive" },
			"docs-http": {
				url: "https://stale.example.test/mcp",
				auth: "bearer",
				httpTransport: "streamable-http",
				requestTimeoutMs: 60_000,
				bearerToken: "stale",
				headers: { "X-Keep": "yes", Authorization: "Bearer stale" },
			},
			"hub-lazy": {
				url: "https://stale.example.test/mcp",
				httpTransport: "streamable-http",
			},
		},
	});

	const first = projectMcpConfig({
		client: "pi-cli",
		existingText: existing,
		catalog,
		tokens: {},
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const second = projectMcpConfig({
		client: "pi-cli",
		existingText: first,
		catalog,
		tokens: {},
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	assert.equal(second, first);

	const parsed = JSON.parse(first) as {
		settings: Record<string, unknown>;
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.deepEqual(parsed.settings, { toolPrefix: "server" });
	assert.equal("legacy-work" in parsed.mcpServers, false);
	assert.equal("keyed-tool" in parsed.mcpServers, false);
	assert.deepEqual(parsed.mcpServers["custom-pi"], {
		command: "/usr/local/bin/custom-pi",
		lifecycle: "keep-alive",
	});
	assert.deepEqual(parsed.mcpServers["hub-lazy"], {
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`, "--mode=lazy"],
		timeout: 600,
	});
	assert.deepEqual(parsed.mcpServers["local-tool"], {
		command: `${MOCK_HOME}/.local/bin/local-tool`,
		timeout: 600,
	});
	assert.deepEqual(parsed.mcpServers["docs-http"], {
		url: "https://docs.example.test/mcp",
		headers: {
			"X-Keep": "yes",
			Authorization: `!echo Bearer $(/bin/cat ${MOCK_HOME}/.config/docs-token.txt)`,
		},
		timeout: 20,
	});
	assert.deepEqual(parsed.mcpServers["open-http"], {
		url: "https://open.example.test/mcp",
	});

	// Paths containing spaces must be POSIX single-quoted
	const withSpace = projectMcpConfig({
		client: "pi-cli",
		existingText: "{}",
		catalog,
		tokens: {},
		hasAgeKey: true,
		homeDir: homeWithSpace,
	});
	const parsedSpace = JSON.parse(withSpace) as {
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.deepEqual(parsedSpace.mcpServers["docs-http"]?.headers, {
		Authorization: `!echo Bearer $(/bin/cat '${homeWithSpace}/.config/docs-token.txt')`,
	});
});

test("Pi Roam projection strips disallowed fields, preserves enabled boolean, wraps Bearer HTTP via mcp-gateway --passthrough, and expands stdio args", () => {
	const catalog = buildSampleCatalog();
	const existing = JSON.stringify({
		mcpServers: {
			"legacy-work": { url: "https://old.example.test/mcp" },
			"docs-http": {
				url: "https://docs.example.test/mcp",
				headers: { Authorization: "Bearer stale" },
				timeout: 30,
				oauth: { clientId: "bad" },
				enabled: false,
			},
			"hub-lazy": {
				command: "/old/hub",
				env: { BAD: "1" },
				enabled: true,
			},
			"custom-roam": {
				command: "/usr/local/bin/custom-roam",
			},
		},
	});

	const first = projectMcpConfig({
		client: "pi-roam",
		existingText: existing,
		catalog,
		tokens: {},
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const second = projectMcpConfig({
		client: "pi-roam",
		existingText: first,
		catalog,
		tokens: {},
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	assert.equal(second, first);

	const parsed = JSON.parse(first) as {
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.equal("legacy-work" in parsed.mcpServers, false);
	assert.deepEqual(parsed.mcpServers["custom-roam"], {
		command: "/usr/local/bin/custom-roam",
	});
	assert.deepEqual(parsed.mcpServers["keyed-tool"], {
		command: `${MOCK_HOME}/.local/bin/keyed-tool`,
	});
	assert.deepEqual(parsed.mcpServers["local-tool"], {
		command: `${MOCK_HOME}/.local/bin/local-tool`,
	});
	assert.deepEqual(parsed.mcpServers["hub-lazy"], {
		enabled: true,
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`, "--mode=lazy"],
	});
	assert.deepEqual(parsed.mcpServers["docs-http"], {
		enabled: false,
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: [
			"--passthrough",
			"--url",
			"https://docs.example.test/mcp",
			"--token-file",
			`${MOCK_HOME}/.config/docs-token.txt`,
		],
	});
	assert.deepEqual(parsed.mcpServers["open-http"], {
		url: "https://open.example.test/mcp",
	});

	// Without age key, keyed-tool is omitted
	const noKeyOut = projectMcpConfig({
		client: "pi-roam",
		existingText: first,
		catalog,
		tokens: {},
		hasAgeKey: false,
		homeDir: MOCK_HOME,
	});
	const parsedNoKey = JSON.parse(noKeyOut) as {
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.equal("keyed-tool" in parsedNoKey.mcpServers, false);
});

test("all 5 harnesses uniformly expand ~/ in stdio args and stay idempotent from empty input", () => {
	const catalog = buildSampleCatalog();

	for (const client of CLIENT_IDS) {
		const first = projectMcpConfig({
			client,
			existingText: "",
			catalog,
			tokens: TOKENS,
			hasAgeKey: true,
			homeDir: MOCK_HOME,
		});
		const second = projectMcpConfig({
			client,
			existingText: first,
			catalog,
			tokens: TOKENS,
			hasAgeKey: true,
			homeDir: MOCK_HOME,
		});
		assert.equal(second, first, `${client} projection must be idempotent`);

		if (client === "codex") {
			const parsed = parseCodexToml(first);
			const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
			assert.equal(servers["hub-lazy"]?.command, `${MOCK_HOME}/.local/bin/mcp-gateway`);
			assert.deepEqual(servers["hub-lazy"]?.args, [
				"--config",
				`${MOCK_HOME}/.config/hub/config.json`,
				"--mode=lazy",
			]);
		} else {
			const parsed = JSON.parse(first) as {
				mcpServers: Record<string, Record<string, unknown>>;
			};
			assert.equal(
				parsed.mcpServers["hub-lazy"]?.command,
				`${MOCK_HOME}/.local/bin/mcp-gateway`,
			);
			assert.deepEqual(parsed.mcpServers["hub-lazy"]?.args, [
				"--config",
				`${MOCK_HOME}/.config/hub/config.json`,
				"--mode=lazy",
			]);
		}
	}
});

test("inline-token clients fail closed on missing bearer tokens and all clients reject malformed tokens", () => {
	const catalog = buildSampleCatalog();

	for (const client of ["antigravity", "cursor", "codex"] as const) {
		assert.throws(
			() =>
				projectMcpConfig({
					client,
					existingText: "",
					catalog,
					tokens: {},
					hasAgeKey: true,
					homeDir: MOCK_HOME,
				}),
			/Missing MCP bearer token/,
		);
	}

	for (const client of CLIENT_IDS) {
		assert.throws(
			() =>
				projectMcpConfig({
					client,
					existingText: "",
					catalog,
					tokens: { ".config/example-token.txt": "bad\ntoken" },
					hasAgeKey: true,
					homeDir: MOCK_HOME,
				}),
			/newline/,
		);
	}
});
