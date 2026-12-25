import assert from "node:assert/strict";
import test from "node:test";
import {
	expandHomePrefix,
	parseMergedCatalog,
	parseTokens,
	resolveHomePath,
	validateBearerToken,
} from "../../lib/projector/src/index.ts";

test("parseMergedCatalog merges personal and work catalogs, normalizes snake_case/camelCase, and unions retired lists", () => {
	const merged = parseMergedCatalog({
		personalCatalog: {
			retired: ["legacy-personal", "shared-retired"],
			servers: {
				"local-tool": {
					command: ".local/bin/local-tool",
					antigravity_eager_tools: ["fast_search", "data_query"],
				},
				"keyed-tool": {
					command: ".local/bin/keyed-tool",
					requiresAgeKey: true,
					clients: ["antigravity", "pi-roam"],
				},
			},
		},
		workCatalog: {
			retired: ["shared-retired", "legacy-work"],
			tokens: {
				".config/example-token.txt": "dot_config/encrypted_private_example-token.txt.age",
			},
			servers: {
				"hub-lazy": {
					command: ".local/bin/mcp-gateway",
					args: ["--config", "~/.config/hub/config.json"],
				},
				"docs-http": {
					url: "https://docs.example.test/mcp",
					token_file: ".config/docs-token.txt",
					pi_cli_timeout_sec: 20,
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

	assert.deepEqual(merged.retired, [
		"legacy-personal",
		"shared-retired",
		"legacy-work",
	]);
	assert.deepEqual(merged.servers["local-tool"], {
		kind: "stdio",
		command: ".local/bin/local-tool",
		antigravityEagerTools: ["fast_search", "data_query"],
	});
	assert.deepEqual(merged.servers["keyed-tool"], {
		kind: "stdio",
		command: ".local/bin/keyed-tool",
		requiresAgeKey: true,
		clients: ["antigravity", "pi-roam"],
	});
	assert.deepEqual(merged.servers["hub-lazy"], {
		kind: "stdio",
		command: ".local/bin/mcp-gateway",
		args: ["--config", "~/.config/hub/config.json"],
	});
	assert.deepEqual(merged.servers["docs-http"], {
		kind: "http",
		url: "https://docs.example.test/mcp",
		auth: { kind: "bearer", tokenFile: ".config/docs-token.txt" },
		piCliTimeoutSec: 20,
	});
	assert.deepEqual(merged.servers["wiki-http"], {
		kind: "http",
		url: "https://wiki.example.test/mcp",
		auth: { kind: "bearer", tokenFile: ".config/example-token.txt" },
		codexEnabledTools: ["search_docs", "read_doc"],
		codexDisabledTools: ["delete_doc"],
	});
	assert.deepEqual(merged.servers["open-http"], {
		kind: "http",
		url: "https://open.example.test/mcp",
		auth: "none",
	});
});

test("parseMergedCatalog rejects illegal and ambiguous catalog declarations fail-closed", () => {
	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"dup-server": { command: ".local/bin/a" },
					},
				},
				workCatalog: {
					servers: {
						"dup-server": { command: ".local/bin/b" },
					},
				},
			}),
		/Duplicate MCP server "dup-server"/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					retired: ["conflict-srv"],
					servers: {
						"conflict-srv": { command: ".local/bin/a" },
					},
				},
			}),
		/both active servers and retired/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						ambiguous: {
							command: ".local/bin/a",
							url: "https://docs.example.test/mcp",
						},
					},
				},
			}),
		/both "command" and "url"/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						neither: {
							clients: ["cursor"],
						},
					},
				},
			}),
		/either "command" \(stdio\) or "url" \(http\)/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"bad-client": {
							command: ".local/bin/a",
							clients: ["pi"],
						},
					},
				},
			}),
		/unknown client ID "pi"/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"missing-token-file": {
							url: "https://docs.example.test/mcp",
							auth: "bearer",
						},
					},
				},
			}),
		/requires a non-empty tokenFile/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"missing-auth": {
							url: "https://docs.example.test/mcp",
						},
					},
				},
			}),
		/must declare auth="none" or bearer auth/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"none-with-token": {
							url: "https://docs.example.test/mcp",
							auth: "none",
							tokenFile: ".config/example-token.txt",
						},
					},
				},
			}),
		/auth="none" cannot be combined with tokenFile/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"bad-proto": {
							url: "ftp://docs.example.test/mcp",
							auth: "none",
						},
					},
				},
			}),
		/http:\/\/ or https:\/\//,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"obsolete-os": {
							command: ".local/bin/tool",
							os: "darwin",
						},
					},
				},
			}),
		/unknown or disallowed property "os"/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"conflicting-aliases": {
							command: ".local/bin/tool",
							requiresAgeKey: true,
							requires_age_key: false,
						},
					},
				},
			}),
		/cannot specify both "requiresAgeKey" and "requires_age_key"/,
	);

	assert.throws(
		() =>
			parseMergedCatalog({
				personalCatalog: {
					servers: {
						"bad-timeout": {
							command: ".local/bin/tool",
							piCliTimeoutSec: 0,
						},
					},
				},
			}),
		/positive integer/,
	);
});

test("token validation rejects empty, newline, NUL, and Bearer-prefixed tokens", () => {
	assert.equal(validateBearerToken("tok_abc123", "test"), "tok_abc123");
	assert.throws(() => validateBearerToken("", "test"), /empty/);
	assert.throws(() => validateBearerToken("   ", "test"), /empty/);
	assert.throws(() => validateBearerToken("tok\n123", "test"), /newline/);
	assert.throws(() => validateBearerToken("tok\r123", "test"), /newline/);
	assert.throws(() => validateBearerToken("Bearer tok123", "test"), /Bearer/);
	assert.throws(() => validateBearerToken("bearer tok123", "test"), /Bearer/);
	assert.throws(
		() => parseTokens({ ".config/example-token.txt": "Bearer bad" }),
		/Bearer/,
	);
});

test("home path helpers expand ~/ cleanly without altering unrelated strings", () => {
	assert.equal(expandHomePrefix("/mock/home/", "~"), "/mock/home");
	assert.equal(
		expandHomePrefix("/mock/home/", "~/.config/hub/config.json"),
		"/mock/home/.config/hub/config.json",
	);
	assert.equal(expandHomePrefix("/mock/home", "~other/file"), "~other/file");
	assert.equal(expandHomePrefix("/mock/home", "--config"), "--config");
	assert.equal(
		resolveHomePath("/mock/home", ".local/bin/local-tool"),
		"/mock/home/.local/bin/local-tool",
	);
	assert.equal(
		resolveHomePath("/mock/home", "~/.config/example-token.txt"),
		"/mock/home/.config/example-token.txt",
	);
	assert.equal(
		resolveHomePath("/mock/home", "/opt/bin/abs-tool"),
		"/opt/bin/abs-tool",
	);
});
