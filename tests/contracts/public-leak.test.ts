import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	decodeChezmoiHomeFile,
	evaluatePublicLeakGate,
	parseChezmoiIgnoreWorkBlock,
	scanTextForLeaks,
	validateChezmoiIgnoreWorkInvariant,
} from "../../scripts/gates/public-leak.ts";

/**
 * Helper to assemble synthetic corporate/secret probe strings dynamically so
 * this test file itself stays free of banned literal strings under Gate 4.
 */
function j(...parts: string[]): string {
	return parts.join("");
}

test("scanTextForLeaks allows consumer bundle ID com.tencent.xinWeChat while blocking corporate domains", () => {
	const allowedDoc = [
		"# macOS TCC Reset",
		'tccutil reset Accessibility com.tencent.xinWeChat',
		'defaults read com.tencent.xinWeChat',
	].join("\n");
	assert.deepEqual(scanTextForLeaks("docs/wechat.md", allowedDoc), []);

	const blockedCases: Array<{ label: string; sample: string; expectedRule: string }> = [
		{
			label: "internal corporate domain",
			sample: `https://api.${j("woa", ".", "com")}/v1`,
			expectedRule: "corporate-domain",
		},
		{
			label: "internal IP range",
			sample: `host = "${j("21", ".", "146", ".", "10.5")}"`,
			expectedRule: "internal-ip-range",
		},
		{
			label: "internal gateway host",
			sample: `https://${j("mcpgw", ".", "knot", ".")}example.invalid`,
			expectedRule: "internal-gateway-host",
		},
		{
			label: "cloud console host",
			sample: `https://${j("console", ".cloud.", "tencent", ".com")}/cam`,
			expectedRule: "cloud-console-host",
		},
		{
			label: "cloud capi host",
			sample: `https://${j("capi", ".cloud.", "tencent", ".com")}`,
			expectedRule: "cloud-capi-host",
		},
		{
			label: "retired query tool identifiers",
			sample: `bin/${j("ags", "-", "query")} and ${j("ags", "-", "data-query")}`,
			expectedRule: "retired-query-tool",
		},
		{
			label: "internal platform identifiers",
			sample: `${j("sand", "hub")} ${j("sand", "storm")} ${j("zhi", "yan")} ${j("yun", "dun")}`,
			expectedRule: "internal-compute-service",
		},
		{
			label: "internal token and wiki identifiers",
			sample: `${j("tai", "hu")} ${j("ags", "-", "docs")} ${j("i", "Wiki")} ${j("tapd", "_mcp_", "http")} ${j("gong", "feng")}`,
			expectedRule: "internal-token-file",
		},
		{
			label: "mcphub token literal",
			sample: `token = "${j("mcphub", "_", "live9876543210")}"`,
			expectedRule: "internal-mcphub-token",
		},
		{
			label: "age private key",
			sample: `${j("AGE", "-", "SECRET", "-", "KEY", "-")}1qqqqqqqqqqqqqqqqqqqq`,
			expectedRule: "age-private-key",
		},
		{
			label: "openssh private key header",
			sample: `-----${j("BEGIN", " ", "OPENSSH", " ", "PRIVATE", " ", "KEY")}-----`,
			expectedRule: "pem-private-key",
		},
	];

	for (const tc of blockedCases) {
		const findings = scanTextForLeaks("sample.txt", tc.sample);
		assert.ok(
			findings.some((f) => f.ruleId === tc.expectedRule),
			`Expected rule ${tc.expectedRule} for ${tc.label}, got: ${JSON.stringify(findings)}`,
		);
	}
});

test("scanTextForLeaks distinguishes real Bearer token literals from synthetic placeholders", () => {
	const safeLines = [
		'Authorization: `Bearer ${token}`',
		'headers: { Authorization: "Bearer tok_example_secret_12345" }',
		'headers: { Authorization: "Bearer tok_docs_secret_67890" }',
		'const redact = "Bearer [REDACTED]";',
		'const short = "Bearer stale";',
		'const tmpl = "!echo Bearer $(/bin/cat /tmp/token)";',
	].join("\n");
	assert.deepEqual(scanTextForLeaks("tests/example.test.ts", safeLines), []);

	const realJwt = `Authorization: Bearer ${j("eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345")}`;
	const realOpaque = `Authorization: Bearer ${j("9f8e7d6c5b4a3210", "fedcba9876543210")}`;
	const realPrefixed = `Authorization: Bearer ${j("fc-", "1a2b3c4d5e6f7890")}`;

	for (const sample of [realJwt, realOpaque, realPrefixed]) {
		const findings = scanTextForLeaks("config.json", sample);
		assert.ok(
			findings.some((f) => f.ruleId === "bearer-token-literal"),
			`Expected bearer-token-literal for sample, got ${JSON.stringify(findings)}`,
		);
	}
});

test("decodeChezmoiHomeFile accurately decodes chezmoi attributes and encryption status", () => {
	assert.deepEqual(
		decodeChezmoiHomeFile(
			"home/dot_config/private_mcphub/encrypted_private_config.json.age",
		),
		{
			sourceRel: "home/dot_config/private_mcphub/encrypted_private_config.json.age",
			targetRel: ".config/mcphub/config.json",
			isEncrypted: true,
		},
	);
	assert.deepEqual(
		decodeChezmoiHomeFile(
			"home/dot_agents/skills/example-work/scripts/encrypted_executable_sync.sh.age",
		),
		{
			sourceRel:
				"home/dot_agents/skills/example-work/scripts/encrypted_executable_sync.sh.age",
			targetRel: ".agents/skills/example-work/scripts/sync.sh",
			isEncrypted: true,
		},
	);
	assert.deepEqual(
		decodeChezmoiHomeFile("home/dot_agents/skills/example-work/SKILL.md"),
		{
			sourceRel: "home/dot_agents/skills/example-work/SKILL.md",
			targetRel: ".agents/skills/example-work/SKILL.md",
			isEncrypted: false,
		},
	);
	assert.equal(decodeChezmoiHomeFile("home/.work/mcp.toml.age"), null);
	assert.equal(decodeChezmoiHomeFile("home/.chezmoiignore"), null);
	assert.equal(decodeChezmoiHomeFile("README.md"), null);
});

test(".chezmoiignore carving exempts only !work encrypted path lines while scanning comments and rejecting plaintext", () => {
	const workSkillName = `tool-${j("zhi", "yan")}-opx`;
	const workTokenName = `${j("tai", "hu")}.txt`;
	const validIgnore = [
		".work",
		".work/**",
		"{{- if not .work }}",
		`.config/${workTokenName}`,
		`.agents/skills/${workSkillName}`,
		`.agents/skills/${workSkillName}/**`,
		"{{- end }}",
	].join("\n");

	const trackedEncryptedOnly = [
		`home/dot_config/encrypted_private_${workTokenName}.age`,
		`home/dot_agents/skills/${workSkillName}/encrypted_SKILL.md.age`,
	];

	const parsedValid = parseChezmoiIgnoreWorkBlock(validIgnore);
	assert.deepEqual(
		validateChezmoiIgnoreWorkInvariant(parsedValid, trackedEncryptedOnly),
		[],
	);
	const exemptLines = new Set(parsedValid.workOnlyPathLines.keys());
	assert.deepEqual(
		scanTextForLeaks("home/.chezmoiignore", validIgnore, exemptLines),
		[],
	);

	// Adding a plaintext file under a !work rule MUST fail the structural invariant.
	const withPlaintext = [
		...trackedEncryptedOnly,
		`home/dot_agents/skills/${workSkillName}/README.md`,
	];
	const plaintextFindings = validateChezmoiIgnoreWorkInvariant(
		parsedValid,
		withPlaintext,
	);
	assert.ok(
		plaintextFindings.some((f) => f.ruleId === "chezmoiignore-work-plaintext-file"),
		`Expected plaintext violation, got ${JSON.stringify(plaintextFindings)}`,
	);

	// An unmatched !work rule MUST fail the structural invariant.
	const unmatchedFindings = validateChezmoiIgnoreWorkInvariant(parsedValid, [
		`home/dot_config/encrypted_private_${workTokenName}.age`,
	]);
	assert.ok(
		unmatchedFindings.some((f) => f.ruleId === "chezmoiignore-work-unmatched-target"),
		`Expected unmatched target violation, got ${JSON.stringify(unmatchedFindings)}`,
	);

	// Comments inside !work, lines in an else branch, and lines outside !work MUST still be text-scanned.
	const leakyIgnore = [
		`.config/${workTokenName}`, // outside !work -> banned!
		"{{- if not .work }}",
		`# secret host https://api.${j("woa", ".", "com")}`, // comment inside !work -> banned!
		`.agents/skills/${workSkillName}/**`,
		"{{- else }}",
		`.config/${workTokenName}`, // else branch -> NOT carved out!
		"{{- end }}",
	].join("\n");
	const parsedLeaky = parseChezmoiIgnoreWorkBlock(leakyIgnore);
	const leakyFindings = scanTextForLeaks(
		"home/.chezmoiignore",
		leakyIgnore,
		new Set(parsedLeaky.workOnlyPathLines.keys()),
	);
	assert.ok(
		leakyFindings.some((f) => f.line === 1 && f.ruleId === "internal-token-file"),
		`Expected outside-block leak on line 1, got ${JSON.stringify(leakyFindings)}`,
	);
	assert.ok(
		leakyFindings.some((f) => f.line === 3 && f.ruleId === "corporate-domain"),
		`Expected comment leak on line 3, got ${JSON.stringify(leakyFindings)}`,
	);
	assert.ok(
		leakyFindings.some((f) => f.line === 6 && f.ruleId === "internal-token-file"),
		`Expected else-branch leak on line 6, got ${JSON.stringify(leakyFindings)}`,
	);
});

test("evaluatePublicLeakGate respects git ls-files (.gitignore) and skips .age files", () => {
	const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "dotfiles-leak-repo-"));
	try {
		const init = spawnSync("git", ["init", "-q"], { cwd: tmpRepo, encoding: "utf8" });
		assert.equal(init.status, 0, init.stderr);

		writeFileSync(path.join(tmpRepo, ".gitignore"), ".local/age/\n");
		writeFileSync(path.join(tmpRepo, "README.md"), "# Public Repo\ncom.tencent.xinWeChat\n");
		mkdirSync(path.join(tmpRepo, ".local/age"), { recursive: true });
		// Ignored local secret directory must NOT be scanned.
		writeFileSync(
			path.join(tmpRepo, ".local/age/key.txt"),
			`${j("AGE", "-", "SECRET", "-", "KEY", "-")}1IGNOREDLOCALFILE\n`,
		);
		// Encrypted .age file must be skipped by text scan.
		mkdirSync(path.join(tmpRepo, "home/dot_config"), { recursive: true });
		writeFileSync(
			path.join(tmpRepo, "home/dot_config/encrypted_secret.age"),
			`-----BEGIN AGE ENCRYPTED FILE-----\n${j("woa", ".", "com")}\n`,
		);
		writeFileSync(
			path.join(tmpRepo, "home/.chezmoiignore"),
			[
				".work",
				".work/**",
				"{{- if not .work }}",
				".config/secret",
				"{{- end }}",
				"",
			].join("\n"),
		);

		const cleanReport = evaluatePublicLeakGate(tmpRepo);
		assert.deepEqual(cleanReport.findings, []);
		assert.equal(cleanReport.workIgnoredTargets.length, 1);

		// Adding an untracked non-ignored leaky file MUST be caught immediately.
		writeFileSync(
			path.join(tmpRepo, "leaked.md"),
			`internal endpoint: https://x.${j("woa", ".", "com")}\n`,
		);
		// A plaintext file disguised with a .age suffix MUST fail header validation.
		writeFileSync(
			path.join(tmpRepo, "home/dot_config/encrypted_fake.age"),
			"not actually age ciphertext\n",
		);
		const dirtyReport = evaluatePublicLeakGate(tmpRepo);
		assert.ok(
			dirtyReport.findings.some(
				(f) => f.file === "leaked.md" && f.ruleId === "corporate-domain",
			),
			`Expected leak finding in leaked.md, got ${JSON.stringify(dirtyReport.findings)}`,
		);
		assert.ok(
			dirtyReport.findings.some(
				(f) =>
					f.file === "home/dot_config/encrypted_fake.age" &&
					f.ruleId === "invalid-age-ciphertext-header",
			),
			`Expected invalid age header finding, got ${JSON.stringify(dirtyReport.findings)}`,
		);
	} finally {
		rmSync(tmpRepo, { recursive: true, force: true });
	}
});
