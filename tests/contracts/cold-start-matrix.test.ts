import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	buildIsolatedEnv,
	collectWorkOverlayInventory,
	parseTomlStrict,
} from "../../scripts/gates/cold-start-matrix.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("buildIsolatedEnv isolates HOME and XDG directories without leaking host DOTFILES_WORK", () => {
	const prevWork = process.env.DOTFILES_WORK;
	process.env.DOTFILES_WORK = "1";
	try {
		const env = buildIsolatedEnv("/tmp/fake-home");
		assert.equal(env.HOME, "/tmp/fake-home");
		assert.equal(env.XDG_CONFIG_HOME, "/tmp/fake-home/.config");
		assert.equal(env.XDG_DATA_HOME, "/tmp/fake-home/.local/share");
		assert.equal(env.XDG_CACHE_HOME, "/tmp/fake-home/.cache");
		assert.equal(env.XDG_STATE_HOME, "/tmp/fake-home/.local/state");
		assert.equal(env.DOTFILES_SKIP_EXTERNALS, "1");
		assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:1");
		assert.equal("DOTFILES_WORK" in env, false);
	} finally {
		if (prevWork === undefined) {
			delete process.env.DOTFILES_WORK;
		} else {
			process.env.DOTFILES_WORK = prevWork;
		}
	}
});

test("parseTomlStrict accepts valid TOML 1.0 and rejects duplicate tables, duplicate keys, redefined inline tables, bad syntax, and missing bun fail-closed", () => {
	const parsed = parseTomlStrict(
		'updated_at = 2026-01-02T03:04:05Z\n\n[features]\nmulti_agent_v2 = true\n\n[mcp_servers.toolbox]\ncommand = "/tmp/toolbox-mcp"\n',
		"valid-sample",
	);
	assert.equal(parsed.updated_at, "2026-01-02T03:04:05Z");
	assert.deepEqual(parsed.features, { multi_agent_v2: true });

	assert.throws(
		() =>
			parseTomlStrict(
				'[mcp_servers.toolbox]\ncommand = "a"\n[mcp_servers.toolbox]\ncommand = "b"\n',
				"duplicate-table",
			),
		/invalid TOML \(Bun\.TOML/i,
	);

	assert.throws(
		() =>
			parseTomlStrict(
				"[features]\nmulti_agent_v2 = true\nmulti_agent_v2 = false\n",
				"duplicate-key",
			),
		/invalid TOML \(Bun\.TOML/i,
	);

	assert.throws(
		() =>
			parseTomlStrict(
				'[mcp_servers]\ntoolbox = { command = "a" }\n[mcp_servers.toolbox]\ncommand = "b"\n',
				"redefined-inline-table",
			),
		/invalid TOML \(Bun\.TOML/i,
	);

	assert.throws(
		() =>
			parseTomlStrict(
				"[features\nmulti_agent_v2 = true\n",
				"bad-syntax",
			),
		/invalid TOML \(Bun\.TOML/i,
	);

	assert.throws(
		() =>
			parseTomlStrict(
				"[features]\nmulti_agent_v2 = true\n",
				"missing-bun",
				{ pathEnv: "/nonexistent-bin-dir" },
			),
		/failed to execute bun \(Bun\.TOML\.parse\)/i,
	);
});

test("collectWorkOverlayInventory derives encrypted work targets cleanly from home/.chezmoiignore", () => {
	const inventory = collectWorkOverlayInventory(REPO_ROOT);
	assert.ok(inventory.ignoredTargets.includes(".config/mcphub"));
	assert.ok(inventory.ignoredTargets.includes(".config/zsh"));
	assert.ok(inventory.encryptedTargetFiles.includes(".config/mcphub/config.json"));
	assert.ok(inventory.encryptedTargetFiles.includes(".config/mcphub/token"));
	assert.ok(inventory.encryptedTargetFiles.includes(".config/zsh/work.zsh"));
});
