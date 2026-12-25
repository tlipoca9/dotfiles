import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { syncPiExtensions } from "../../lib/lifecycle/src/pi-extensions.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPT_PATH = path.join(REPO_ROOT, "lib/lifecycle/src/pi-extensions.ts");

function createFakePiCli(
	binPath: string,
	options: {
		logPath: string;
		failUpdate?: boolean;
		failList?: boolean;
	},
): void {
	const script = [
		"#!/bin/sh",
		"set -eu",
		`printf '%s\\n' "$*" >> ${JSON.stringify(options.logPath)}`,
		'if [ "${1:-}" = "update" ] && [ "${2:-}" = "--extensions" ]; then',
		options.failUpdate
			? '  echo "update broken" >&2; exit 4'
			: '  echo "extensions updated"',
		"  exit 0",
		"fi",
		'if [ "${1:-}" = "list" ]; then',
		options.failList
			? '  echo "corrupt extension manifest" >&2; exit 5'
			: '  echo "ext-a@1.0.0"',
		"  exit 0",
		"fi",
		'echo "unexpected args: $*" >&2',
		"exit 1",
		"",
	].join("\n");
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
}

test("syncPiExtensions runs pi update --extensions then pi list health check", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-pi-ext-"));
	try {
		const logPath = path.join(tmpRoot, "calls.log");
		const fakePi = path.join(tmpRoot, "pi");
		createFakePiCli(fakePi, { logPath });

		const stdoutChunks: string[] = [];
		const result = syncPiExtensions({
			env: { PATH: tmpRoot },
			writeStdout: (text) => stdoutChunks.push(text),
			writeStderr: () => {},
		});

		assert.equal(result.piPath, fakePi);
		assert.equal(result.updateOutput.trim(), "extensions updated");
		assert.equal(result.listOutput.trim(), "ext-a@1.0.0");
		assert.equal(stdoutChunks.join("").trim(), "extensions updated");
		assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), [
			"update --extensions",
			"list",
		]);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("syncPiExtensions fails closed when pi is missing, update fails, or list fails", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-pi-fail-"));
	try {
		assert.throws(
			() => syncPiExtensions({ env: { PATH: tmpRoot } }),
			/Pi CLI is unavailable/,
		);

		const logPath = path.join(tmpRoot, "calls.log");
		const fakePi = path.join(tmpRoot, "pi");

		createFakePiCli(fakePi, { logPath, failUpdate: true });
		assert.throws(
			() =>
				syncPiExtensions({
					env: { PATH: tmpRoot },
					writeStdout: () => {},
					writeStderr: () => {},
				}),
			/pi update --extensions exited with code 4: update broken/,
		);
		assert.deepEqual(
			readFileSync(logPath, "utf8").trim().split("\n"),
			["update --extensions"],
			"pi list must not run after pi update fails",
		);

		writeFileSync(logPath, "", "utf8");
		createFakePiCli(fakePi, { logPath, failList: true });
		assert.throws(
			() =>
				syncPiExtensions({
					env: { PATH: tmpRoot },
					writeStdout: () => {},
					writeStderr: () => {},
				}),
			/Pi extension health check failed.*corrupt extension manifest/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("pi-extensions.ts CLI entrypoint runs cleanly and rejects extra arguments", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-pi-cli-"));
	try {
		const logPath = path.join(tmpRoot, "calls.log");
		const fakePi = path.join(tmpRoot, "pi");
		createFakePiCli(fakePi, { logPath });

		const ok = spawnSync(process.execPath, [SCRIPT_PATH], {
			encoding: "utf8",
			env: { PATH: `${tmpRoot}:/usr/bin:/bin` },
		});
		assert.equal(ok.status, 0, ok.stderr);
		assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), [
			"update --extensions",
			"list",
		]);

		const badArgs = spawnSync(process.execPath, [SCRIPT_PATH, "--unexpected"], {
			encoding: "utf8",
			env: { PATH: `${tmpRoot}:/usr/bin:/bin` },
		});
		assert.equal(badArgs.status, 1);
		assert.match(badArgs.stderr, /Unexpected CLI arguments/);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});
