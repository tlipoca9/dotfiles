import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseCodexToml } from "../../lib/projector/src/index.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI_PATH = path.join(REPO_ROOT, "lib/projector/src/cli.ts");
const MOCK_HOME = "/mock/home";

function runCliWithFd3(
	args: readonly string[],
	stdinText: string,
	fd3Text?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const stdio: Array<"pipe"> =
			fd3Text !== undefined
				? ["pipe", "pipe", "pipe", "pipe"]
				: ["pipe", "pipe", "pipe"];
		const child = spawn(process.execPath, [CLI_PATH, ...args], {
			cwd: REPO_ROOT,
			stdio,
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

		if (fd3Text !== undefined) {
			const fd3Pipe = child.stdio[3];
			if (!fd3Pipe || !("end" in fd3Pipe)) {
				reject(new Error("Missing fd 3 pipe"));
				return;
			}
			fd3Pipe.end(fd3Text, "utf8");
		}
		child.stdin.end(stdinText, "utf8");
	});
}

const SAMPLE_PAYLOAD = {
	homeDir: MOCK_HOME,
	hasAgeKey: true,
	work: true,
	personalCatalog: {
		retired: ["legacy-retired"],
		servers: {
			"local-tool": {
				command: ".local/bin/local-tool",
				antigravityEagerTools: ["fast_search"],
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
			"docs-http": {
				url: "https://docs.example.test/mcp",
				auth: { kind: "bearer", tokenFile: ".config/docs-token.txt" },
				piCliTimeoutSec: 25,
			},
		},
	},
	tokens: {
		".config/docs-token.txt": "tok_cli_secret_99999",
	},
};

test("CLI --mcp reads existing file from fd 0 and JSON payload from fd 3 pipe across JSON and Codex TOML clients", async () => {
	const agyRes = await runCliWithFd3(
		["--mcp", "--client", "antigravity"],
		JSON.stringify({ mcpServers: { "custom-srv": { command: "/usr/bin/custom" } } }),
		JSON.stringify(SAMPLE_PAYLOAD),
	);
	assert.equal(agyRes.status, 0, agyRes.stderr);
	assert.equal(agyRes.stderr, "");
	const agyJson = JSON.parse(agyRes.stdout) as {
		mcpServers: Record<string, Record<string, unknown>>;
	};
	assert.deepEqual(agyJson.mcpServers["custom-srv"], {
		command: "/usr/bin/custom",
	});
	assert.deepEqual(agyJson.mcpServers["hub-lazy"], {
		command: `${MOCK_HOME}/.local/bin/mcp-gateway`,
		args: ["--config", `${MOCK_HOME}/.config/hub/config.json`],
	});
	assert.deepEqual(agyJson.mcpServers["docs-http"], {
		url: "https://docs.example.test/mcp",
		headers: { Authorization: "Bearer tok_cli_secret_99999" },
	});

	const codexRes = await runCliWithFd3(
		["--mcp", "--client", "codex"],
		'model = "gpt-5.4"\n',
		JSON.stringify(SAMPLE_PAYLOAD),
	);
	assert.equal(codexRes.status, 0, codexRes.stderr);
	assert.equal(codexRes.stderr, "");
	const parsedCodex = parseCodexToml(codexRes.stdout);
	const codexServers = parsedCodex.mcp_servers as Record<
		string,
		Record<string, unknown>
	>;
	assert.equal(parsedCodex.model, "gpt-5.4");
	assert.deepEqual(codexServers["hub-lazy"]?.args, [
		"--config",
		`${MOCK_HOME}/.config/hub/config.json`,
	]);
	assert.equal("keyed-tool" in codexServers, false);
});

test("CLI --mcp works with POSIX shell fd 3 heredoc trampoline pattern", () => {
	const payloadLine = JSON.stringify(SAMPLE_PAYLOAD);
	const shellScript = [
		`exec "${process.execPath}" "${CLI_PATH}" --mcp --client pi-roam 3<<'__CHEZMOI_PAYLOAD__'`,
		payloadLine,
		"__CHEZMOI_PAYLOAD__",
	].join("\n");

	const result = spawnSync("/bin/sh", ["-c", shellScript], {
		input: JSON.stringify({
			mcpServers: {
				"docs-http": { enabled: false, timeout: 99 },
			},
		}),
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");

	const parsed = JSON.parse(result.stdout) as {
		mcpServers: Record<string, Record<string, unknown>>;
	};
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
});

test("CLI --pi-settings projects managed defaults with cold-start and present-dir behavior", async () => {
	const tempHome = mkdtempSync(path.join(tmpdir(), "projector-cli-pi-"));
	try {
		const cold = await runCliWithFd3(
			["--pi-settings", "--home-dir", tempHome],
			JSON.stringify({ lastChangelogVersion: "2.0.0" }),
		);
		assert.equal(cold.status, 0, cold.stderr);
		assert.equal(cold.stderr, "");
		assert.deepEqual(JSON.parse(cold.stdout), {
			lastChangelogVersion: "2.0.0",
			defaultProvider: "openai-codex",
			defaultModel: "gpt-5.6-sol",
			defaultThinkingLevel: "high",
			enableInstallTelemetry: false,
			packages: [],
		});

		const sdkPath = path.join(tempHome, "code/github.com/tlipoca9/pi-cursor-sdk");
		mkdirSync(sdkPath, { recursive: true });
		const warm = await runCliWithFd3(
			["--pi-settings", "--home-dir", tempHome],
			cold.stdout,
		);
		assert.equal(warm.status, 0, warm.stderr);
		assert.deepEqual(JSON.parse(warm.stdout).packages, [sdkPath]);
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

test("CLI fails closed with exit code 1 on invalid flags, missing fd 3, invalid profile, and bad tokens without leaking secrets", async () => {
	const badFlag = await runCliWithFd3(["--mcp", "--client", "unknown"], "{}");
	assert.equal(badFlag.status, 1);
	assert.match(badFlag.stderr, /--mcp requires --client/);

	const missingFd3 = await runCliWithFd3(["--mcp", "--client", "cursor"], "{}");
	assert.equal(missingFd3.status, 1);
	assert.match(missingFd3.stderr, /fd 3/);

	const badProfile = await runCliWithFd3(
		["--mcp", "--client", "cursor"],
		"{}",
		JSON.stringify({
			...SAMPLE_PAYLOAD,
			hasAgeKey: false,
			work: true,
		}),
	);
	assert.equal(badProfile.status, 1);
	assert.match(badProfile.stderr, /work=true requires hasAgeKey=true/);

	const workLeakWhenFalse = await runCliWithFd3(
		["--mcp", "--client", "cursor"],
		"{}",
		JSON.stringify({
			...SAMPLE_PAYLOAD,
			hasAgeKey: true,
			work: false,
		}),
	);
	assert.equal(workLeakWhenFalse.status, 1);
	assert.match(workLeakWhenFalse.stderr, /workCatalog must not contain work servers/);

	const secretValue = "Bearer super_secret_never_print_me";
	const badToken = await runCliWithFd3(
		["--mcp", "--client", "cursor"],
		"{}",
		JSON.stringify({
			...SAMPLE_PAYLOAD,
			tokens: { ".config/docs-token.txt": secretValue },
		}),
	);
	assert.equal(badToken.status, 1);
	assert.match(badToken.stderr, /Bearer/);
	assert.equal(
		badToken.stderr.includes("super_secret_never_print_me"),
		false,
		"CLI error output must never leak raw token values",
	);
});
