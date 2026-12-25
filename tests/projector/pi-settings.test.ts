import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { projectPiSettings } from "../../lib/projector/src/index.ts";

test("projectPiSettings merges defaults, preserves runtime keys, removes pi-lens, and emits packages=[] on cold start", () => {
	const homeDir = "/mock/home";
	const existingText = JSON.stringify(
		{
			lastChangelogVersion: "1.12.0",
			customRuntimeKey: { keep: true },
			defaultModel: "older-model",
			packages: [
				{
					source: "npm:pi-lens@4.6.2",
					skills: ["skills/pi-lens-ast-grep"],
				},
			],
		},
		null,
		2,
	);

	const first = projectPiSettings({
		existingText,
		homeDir,
		pathExists: () => false,
	});
	const second = projectPiSettings({
		existingText: first,
		homeDir,
		pathExists: () => false,
	});
	assert.equal(second, first, "Pi settings projection must be idempotent");
	assert.equal(first.includes("pi-lens"), false);

	const parsed = JSON.parse(first) as Record<string, unknown>;
	assert.deepEqual(parsed, {
		lastChangelogVersion: "1.12.0",
		customRuntimeKey: { keep: true },
		defaultProvider: "openai-codex",
		defaultModel: "gpt-5.6-sol",
		defaultThinkingLevel: "high",
		enableInstallTelemetry: false,
		packages: [],
	});
});

test("projectPiSettings includes local pi-cursor-sdk when present on disk", () => {
	const tempHome = mkdtempSync(path.join(tmpdir(), "pi-settings-test-"));
	try {
		const sdkPath = path.join(tempHome, "code/github.com/tlipoca9/pi-cursor-sdk");

		// Cold-start before directory exists
		const coldOut = projectPiSettings({
			existingText: "",
			homeDir: tempHome,
		});
		assert.deepEqual(JSON.parse(coldOut).packages, []);

		// After local checkout exists on disk
		mkdirSync(sdkPath, { recursive: true });
		const warmOut = projectPiSettings({
			existingText: coldOut,
			homeDir: tempHome,
		});
		const parsed = JSON.parse(warmOut) as { packages: string[] };
		assert.deepEqual(parsed.packages, [sdkPath]);
		assert.equal(warmOut.includes("pi-lens"), false);
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

test("projectPiSettings fails closed on invalid JSON or non-object root", () => {
	assert.throws(
		() =>
			projectPiSettings({
				existingText: "{not valid json",
				homeDir: "/mock/home",
				pathExists: () => false,
			}),
		/not valid JSON/,
	);

	assert.throws(
		() =>
			projectPiSettings({
				existingText: "[]",
				homeDir: "/mock/home",
				pathExists: () => false,
			}),
		/must contain a JSON object/,
	);
});
