import assert from "node:assert/strict";
import test from "node:test";
import {
	DISABLED_BUNDLED_PLUGINS,
	parseCodexToml,
	parseMergedCatalog,
	projectMcpConfig,
} from "../../lib/projector/src/index.ts";

const MOCK_HOME = "/mock/home";

const TOKENS = {
	".config/example-token.txt": "tok_example_secret_12345",
	".config/docs-token.txt": "tok_docs_secret_67890",
} as const;

const CATALOG = parseMergedCatalog({
	personalCatalog: {
		retired: ["legacy-retired"],
		servers: {
			"local-tool": {
				command: ".local/bin/local-tool",
			},
			"keyed-tool": {
				command: ".local/bin/keyed-tool",
				requiresAgeKey: true,
				clients: ["antigravity", "pi-roam"],
			},
		},
	},
	workCatalog: {
		servers: {
			"hub-lazy": {
				command: ".local/bin/mcp-gateway",
				args: ["--config", "~/.config/hub/config.json"],
			},
			"wiki-http": {
				url: "https://wiki.example.test/mcp",
				auth: { kind: "bearer", tokenFile: ".config/example-token.txt" },
				codexEnabledTools: ["search_docs", "read_doc"],
				codexDisabledTools: ["delete_doc"],
			},
			"open-http": {
				url: "https://open.example.test/mcp",
				auth: "none",
			},
		},
	},
});

test("Codex TOML projection preserves comments, top-level settings, profiles, custom servers, and disables bundled automation", () => {
	const input = [
		"# Personal Codex defaults",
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
		"[mcp_servers.legacy-retired]",
		'url = "https://old.example.test/mcp"',
		'http_headers = { Authorization = "Bearer old" }',
		"",
		"[mcp_servers.keyed-tool]",
		'command = "/mock/home/.local/bin/keyed-tool"',
		"",
		"[mcp_servers.computer-use]",
		'command = "/usr/local/bin/computer-use"',
		"enabled = true",
		"",
		"[mcp_servers.custom-after]",
		'url = "https://custom-after.example.test/mcp"',
		"",
	].join("\n");

	const first = projectMcpConfig({
		client: "codex",
		existingText: input,
		catalog: CATALOG,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const second = projectMcpConfig({
		client: "codex",
		existingText: first,
		catalog: CATALOG,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	assert.equal(second, first, "Codex TOML output must be idempotent");
	assert.equal(first.includes("# Personal Codex defaults"), true);

	const parsed = parseCodexToml(first);
	assert.equal(parsed.model, "gpt-5.4");
	assert.equal(parsed.approval_policy, "on-request");
	assert.deepEqual(parsed.features, {
		multi_agent_v2: true,
		shell_snapshot: true,
	});
	assert.deepEqual((parsed.profiles as Record<string, unknown>).fast, {
		model: "gpt-5-mini",
	});

	const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
	assert.equal("legacy-retired" in servers, false);
	assert.equal("keyed-tool" in servers, false);
	assert.deepEqual(servers["custom-before"], {
		command: "/usr/local/bin/custom-before",
		args: ["--serve"],
	});
	assert.deepEqual(servers["custom-after"], {
		url: "https://custom-after.example.test/mcp",
	});
	assert.deepEqual(servers["computer-use"], {
		command: "/usr/local/bin/computer-use",
		enabled: false,
	});
	assert.deepEqual(servers["local-tool"], {
		command: `${MOCK_HOME}/.local/bin/local-tool`,
		startup_timeout_sec: 120,
		tool_timeout_sec: 600,
	});
	assert.deepEqual(servers["hub-lazy"], {
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`],
		startup_timeout_sec: 120,
		tool_timeout_sec: 600,
	});
	assert.deepEqual(servers["wiki-http"], {
		url: "https://wiki.example.test/mcp",
		http_headers: { Authorization: "Bearer tok_example_secret_12345" },
		enabled_tools: ["search_docs", "read_doc"],
		disabled_tools: ["delete_doc"],
	});
	assert.deepEqual(servers["open-http"], {
		url: "https://open.example.test/mcp",
	});

	const plugins = parsed.plugins as Record<string, Record<string, unknown>>;
	for (const pluginName of DISABLED_BUNDLED_PLUGINS) {
		assert.equal(plugins[pluginName]?.enabled, false);
	}
});

test("Codex TOML removes nested, quoted, and inline retired entries without harming prefix-similar servers or array-of-tables", () => {
	const input = [
		'[mcp_servers."legacy-retired"]',
		'url = "https://old.example.test/mcp"',
		"",
		'[mcp_servers."legacy-retired".http_headers]',
		'Authorization = "Bearer old"',
		"",
		"[mcp_servers.legacy-retired-custom]",
		'url = "https://keep-prefix.example.test/mcp"',
		"",
		"[[projects]]",
		'path = "/tmp/repo"',
		'trust_level = "trusted"',
		"",
		'[mcp_servers."hub-lazy"]',
		'url = "https://stale.example.test/mcp"',
		"args = [",
		'  "--stale-one",',
		'  "--stale-two",',
		"]",
		"enabled = true",
		"",
		'[mcp_servers."hub-lazy".http_headers]',
		'Authorization = "Bearer stale-subtable"',
		"",
	].join("\n");

	const out = projectMcpConfig({
		client: "codex",
		existingText: input,
		catalog: CATALOG,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const parsed = parseCodexToml(out);
	const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;

	assert.equal("legacy-retired" in servers, false);
	assert.deepEqual(servers["legacy-retired-custom"], {
		url: "https://keep-prefix.example.test/mcp",
	});
	assert.deepEqual(parsed.projects, [
		{ path: "/tmp/repo", trust_level: "trusted" },
	]);
	assert.deepEqual(servers["hub-lazy"], {
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`],
		startup_timeout_sec: 120,
		tool_timeout_sec: 600,
		enabled: true,
	});

	const hubHeaders =
		out.match(/^\[mcp_servers\.(?:"hub-lazy"|'hub-lazy'|hub-lazy)\]/gm) ?? [];
	assert.equal(hubHeaders.length, 1);
});

test("Codex TOML removes direct inline entries under [mcp_servers] while preserving sibling inline servers", () => {
	const input = [
		"[mcp_servers]",
		'legacy-retired = { url = "https://old.example.test/mcp" }',
		'custom-inline = { url = "https://inline.example.test/mcp" }',
		"",
	].join("\n");

	const out = projectMcpConfig({
		client: "codex",
		existingText: input,
		catalog: CATALOG,
		tokens: TOKENS,
		hasAgeKey: true,
		homeDir: MOCK_HOME,
	});
	const parsed = parseCodexToml(out);
	const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;

	assert.equal("legacy-retired" in servers, false);
	assert.deepEqual(servers["custom-inline"], {
		url: "https://inline.example.test/mcp",
	});
});

test("Codex TOML validator rejects duplicate tables, duplicate keys, redefined inline tables, and syntax errors fail-closed via real bun Bun.TOML", () => {
	const duplicateTables = [
		"[mcp_servers.custom]",
		'url = "https://a.example.test/mcp"',
		"",
		"[mcp_servers.custom]",
		'url = "https://b.example.test/mcp"',
		"",
	].join("\n");

	assert.throws(
		() =>
			projectMcpConfig({
				client: "codex",
				existingText: duplicateTables,
				catalog: CATALOG,
				tokens: TOKENS,
				hasAgeKey: true,
				homeDir: MOCK_HOME,
			}),
		/Codex input config failed strict TOML 1\.0 validation via Bun\.TOML/,
	);

	const duplicateKeys = [
		"[features]",
		"shell_snapshot = true",
		"shell_snapshot = false",
		"",
	].join("\n");

	assert.throws(
		() =>
			projectMcpConfig({
				client: "codex",
				existingText: duplicateKeys,
				catalog: CATALOG,
				tokens: TOKENS,
				hasAgeKey: true,
				homeDir: MOCK_HOME,
			}),
		/Codex input config failed strict TOML 1\.0 validation via Bun\.TOML/,
	);

	const redefinedInlineTable = [
		"[mcp_servers]",
		'custom = { url = "https://a.example.test/mcp" }',
		"",
		"[mcp_servers.custom]",
		'url = "https://b.example.test/mcp"',
		"",
	].join("\n");

	assert.throws(
		() =>
			projectMcpConfig({
				client: "codex",
				existingText: redefinedInlineTable,
				catalog: CATALOG,
				tokens: TOKENS,
				hasAgeKey: true,
				homeDir: MOCK_HOME,
			}),
		/Codex input config failed strict TOML 1\.0 validation via Bun\.TOML/,
	);

	const brokenSyntax = '[features\nmulti_agent_v2 = true\n';
	assert.throws(
		() =>
			projectMcpConfig({
				client: "codex",
				existingText: brokenSyntax,
				catalog: CATALOG,
				tokens: TOKENS,
				hasAgeKey: true,
				homeDir: MOCK_HOME,
			}),
		/Codex input config failed strict TOML 1\.0 validation via Bun\.TOML/,
	);

	const parsedWithDatetime = parseCodexToml(
		'updated_at = 2026-01-02T03:04:05Z\n[features]\nmulti_agent_v2 = true\n',
	);
	assert.equal(parsedWithDatetime.updated_at, "2026-01-02T03:04:05Z");
});

test("Codex TOML validator fails closed when bun is unavailable in PATH", () => {
	assert.throws(
		() =>
			projectMcpConfig({
				client: "codex",
				existingText: "",
				catalog: CATALOG,
				tokens: TOKENS,
				hasAgeKey: true,
				homeDir: MOCK_HOME,
				codexPathEnv: "/nonexistent-bin-dir",
			}),
		/Failed to execute bun for Codex TOML|failed strict TOML 1\.0 validation via Bun\.TOML/,
	);
});
