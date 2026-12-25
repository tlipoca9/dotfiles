import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	extractPublicKeyIdentity,
	verifySshKeypair,
} from "../../lib/lifecycle/src/verify-ssh.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPT_PATH = path.join(REPO_ROOT, "lib/lifecycle/src/verify-ssh.ts");

function generateKeypair(dir: string, name = "id_ed25519"): {
	privateKeyPath: string;
	publicKeyPath: string;
} {
	const privateKeyPath = path.join(dir, name);
	const publicKeyPath = `${privateKeyPath}.pub`;
	const res = spawnSync(
		"ssh-keygen",
		["-q", "-t", "ed25519", "-N", "", "-C", "test@example.com", "-f", privateKeyPath],
		{ encoding: "utf8" },
	);
	assert.equal(res.status, 0, `ssh-keygen failed: ${res.stderr}`);
	chmodSync(privateKeyPath, 0o600);
	chmodSync(publicKeyPath, 0o644);
	return { privateKeyPath, publicKeyPath };
}

test("extractPublicKeyIdentity parses key type and blob while rejecting malformed input", () => {
	const id = extractPublicKeyIdentity(
		"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyBlob user@host\n",
		"test key",
	);
	assert.equal(id.keyType, "ssh-ed25519");
	assert.equal(id.keyBlob, "AAAAC3NzaC1lZDI1NTE5AAAAITestKeyBlob");

	assert.throws(() => extractPublicKeyIdentity("   \n", "test key"), /is empty/);
	assert.throws(
		() => extractPublicKeyIdentity("ssh-ed25519 blob1\nssh-ed25519 blob2\n", "test key"),
		/single public key line/,
	);
	assert.throws(
		() => extractPublicKeyIdentity("ssh-ed25519\n", "test key"),
		/key type and base64 key blob/,
	);
});

test("verifySshKeypair succeeds on valid real ed25519 keypair with 0600/0644 permissions", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-ssh-ok-"));
	try {
		const sshDir = path.join(tmpRoot, ".ssh");
		mkdirSync(sshDir, { mode: 0o700 });
		const { privateKeyPath, publicKeyPath } = generateKeypair(sshDir);

		const result = verifySshKeypair({ homeDir: tmpRoot });
		assert.equal(result.privateKeyPath, privateKeyPath);
		assert.equal(result.publicKeyPath, publicKeyPath);
		assert.equal(result.keyType, "ssh-ed25519");
		assert.ok(result.keyBlob.startsWith("AAAA"));
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("verifySshKeypair fails closed on missing files, wrong permissions, mismatched keys, and missing ssh-keygen", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-ssh-fail-"));
	try {
		const sshDir = path.join(tmpRoot, ".ssh");
		mkdirSync(sshDir, { mode: 0o700 });

		// Missing private key
		assert.throws(
			() => verifySshKeypair({ homeDir: tmpRoot }),
			/managed SSH private key is missing/,
		);

		const pairA = generateKeypair(sshDir, "id_ed25519");
		const otherDir = path.join(tmpRoot, "other");
		mkdirSync(otherDir, { mode: 0o700 });
		const pairB = generateKeypair(otherDir, "id_ed25519");

		// Wrong private key mode (0644 instead of 0600)
		chmodSync(pairA.privateKeyPath, 0o644);
		assert.throws(
			() => verifySshKeypair({ homeDir: tmpRoot }),
			/SSH private key.*must have mode 0600 \(got 0644\)/,
		);
		chmodSync(pairA.privateKeyPath, 0o600);

		// Wrong public key mode (0600 instead of 0644)
		chmodSync(pairA.publicKeyPath, 0o600);
		assert.throws(
			() => verifySshKeypair({ homeDir: tmpRoot }),
			/SSH public key.*must have mode 0644 \(got 0600\)/,
		);
		chmodSync(pairA.publicKeyPath, 0o644);

		// Missing ssh-keygen on PATH
		assert.throws(
			() => verifySshKeypair({ homeDir: tmpRoot, env: { PATH: tmpRoot } }),
			/ssh-keygen is unavailable/,
		);

		// Mismatched private/public keypair
		copyFileSync(pairB.publicKeyPath, pairA.publicKeyPath);
		chmodSync(pairA.publicKeyPath, 0o644);
		assert.throws(
			() => verifySshKeypair({ homeDir: tmpRoot }),
			/SSH private and public keys do not match/,
		);

		// Missing public key
		rmSync(pairA.publicKeyPath);
		assert.throws(
			() => verifySshKeypair({ homeDir: tmpRoot }),
			/managed SSH public key is missing/,
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("verify-ssh.ts CLI entrypoint verifies real keypair and fails closed on mismatch", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "dotfiles-ssh-cli-"));
	try {
		const sshDir = path.join(tmpRoot, ".ssh");
		mkdirSync(sshDir, { mode: 0o700 });
		const pair = generateKeypair(sshDir);

		const ok = spawnSync(
			process.execPath,
			[SCRIPT_PATH, "--home-dir", tmpRoot],
			{ encoding: "utf8" },
		);
		assert.equal(ok.status, 0, ok.stderr);

		writeFileSync(pair.publicKeyPath, "ssh-ed25519 AAAAInvalidMismatchKey test\n", "utf8");
		chmodSync(pair.publicKeyPath, 0o644);

		const fail = spawnSync(
			process.execPath,
			[SCRIPT_PATH, "--home-dir", tmpRoot],
			{ encoding: "utf8" },
		);
		assert.equal(fail.status, 1);
		assert.match(fail.stderr, /SSH private and public keys do not match/);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});
