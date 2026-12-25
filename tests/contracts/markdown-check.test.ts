import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CHECK_SCRIPT = path.join(
	REPO_ROOT,
	"home/dot_agents/skills/tlipoca9-write/scripts/executable_check.ts",
);

function runChecker(args: string[], input?: string) {
	return spawnSync(process.execPath, [CHECK_SCRIPT, ...args], {
		input,
		encoding: "utf8",
	});
}

test("executable_check.ts is executable via shebang and supports --help", () => {
	const mode = statSync(CHECK_SCRIPT).mode;
	assert.notEqual(mode & 0o111, 0, "executable_check.ts must have executable bit set");

	const helpRes = runChecker(["--help"]);
	assert.equal(helpRes.status, 0, helpRes.stderr);
	assert.equal(helpRes.stderr, "");
	assert.match(helpRes.stdout, /unclosed-fence/);
	assert.match(helpRes.stdout, /node check\.ts/);

	const directRes = spawnSync(CHECK_SCRIPT, ["-"], {
		input: "# Direct Shebang Run\n\nAll clean.\n",
		encoding: "utf8",
	});
	assert.equal(directRes.status, 0, directRes.stderr);
	assert.equal(directRes.stdout, "");
	assert.equal(directRes.stderr, "");
});

test("Rule 1 (unclosed-fence): catches unclosed fences and ignores content inside closed fences", () => {
	const unclosedBacktick = runChecker(
		["-"],
		"# Doc\n\n```ts\nconst x = 1;\n",
	);
	assert.equal(unclosedBacktick.status, 1);
	assert.match(
		unclosedBacktick.stdout,
		/<stdin>:3: unclosed-fence: code fence opened here is never closed/,
	);

	const unclosedTilde = runChecker(["-"], "~~~\nbody\n");
	assert.equal(unclosedTilde.status, 1);
	assert.match(unclosedTilde.stdout, /<stdin>:1: unclosed-fence:/);

	const mismatchedFence = runChecker(["-"], "````md\n```\n~~~\n");
	assert.equal(mismatchedFence.status, 1);
	assert.match(mismatchedFence.stdout, /<stdin>:1: unclosed-fence:/);

	const closedAndIgnored = runChecker(
		["-"],
		[
			"# Clean Doc",
			"",
			"```markdown",
			"TODO: inside fence is ignored",
			"[broken](missing.md)",
			"| A | B |",
			"| --- | --- |",
			"| only-one |",
			"```",
			"",
			"~~~",
			"FIXME: inside tilde fence is ignored",
			"~~~~",
			"",
			"Inline triple backticks ```` ```code``` ```` do not open a fence.",
			"",
		].join("\n"),
	);
	assert.equal(
		closedAndIgnored.status,
		0,
		`expected clean exit 0, got:\n${closedAndIgnored.stdout}${closedAndIgnored.stderr}`,
	);
	assert.equal(closedAndIgnored.stdout, "");
});

test("Rule 2 (malformed-table): enforces column consistency while ignoring inline-code and escaped pipes", () => {
	const validTable = runChecker(
		["-"],
		[
			"| Expr | Escape | Plain |",
			"| :--- | :---: | ---: |",
			"| `a|b|c` | left\\|right | ok |",
			"",
			"A | B",
			"--- | ---",
			"`x|y` | z",
			"",
		].join("\n"),
	);
	assert.equal(
		validTable.status,
		0,
		`valid tables failed:\n${validTable.stdout}${validTable.stderr}`,
	);

	const badRow = runChecker(
		["-"],
		["| A | B |", "| --- | --- |", "| only-one |", ""].join("\n"),
	);
	assert.equal(badRow.status, 1);
	assert.match(
		badRow.stdout,
		/<stdin>:3: malformed-table: expected 2 columns, got 1/,
	);

	const badHeader = runChecker(
		["-"],
		["| A | B | C |", "| --- | --- |", "| 1 | 2 |", ""].join("\n"),
	);
	assert.equal(badHeader.status, 1);
	assert.match(
		badHeader.stdout,
		/<stdin>:1: malformed-table: header has 3 columns, separator has 2/,
	);
});

test("Rule 3 (broken-link and broken-anchor): validates local files, images, GitHub slugs, and HTML anchors", () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dotfiles-md-check-"));
	try {
		writeFileSync(
			path.join(tmpDir, "target.md"),
			[
				"# Target Overview",
				"",
				"## 中文标题 1.2",
				"",
				"## Duplicate",
				"",
				"## Duplicate",
				"",
				'<a id="Custom-Anchor"></a>',
				'<span name="legacy_name"></span>',
				"",
				"```md",
				"## Heading Inside Fence",
				"```",
				"",
			].join("\n"),
		);
		writeFileSync(path.join(tmpDir, "with space.md"), "# Spaced File\n");
		mkdirSync(path.join(tmpDir, "assets"), { recursive: true });
		writeFileSync(path.join(tmpDir, "assets/diagram.svg"), "<svg/>\n");
		writeFileSync(path.join(tmpDir, "notes.txt"), "plain text\n");

		const validDoc = path.join(tmpDir, "valid.md");
		writeFileSync(
			validDoc,
			[
				"# Main: `Code` & [Label](https://example.com)",
				"",
				"## Repeat",
				"",
				"## Repeat",
				"",
				'<section id="Sec-One">section</section>',
				"",
				"- [self main](#main-code--label)",
				"- [self repeat 1](#repeat)",
				"- [self repeat 2](#repeat-1)",
				"- [self html](#sec-one)",
				"- [target file](target.md?raw=1)",
				"- [target cjk](target.md#%E4%B8%AD%E6%96%87%E6%A0%87%E9%A2%98-12)",
				"- [target dup](target.md#duplicate-1)",
				"- [target html id](target.md#custom-anchor)",
				"- [target html name](target.md#legacy_name)",
				"- [angle space](<with space.md>)",
				"- [encoded space](with%20space.md)",
				"- ![img](assets/diagram.svg \"Diagram\")",
				"- [non-md fragment](notes.txt#L10)",
				"- [external](https://example.com/nope#frag)",
				"- [mailto](mailto:test@example.com)",
				"- [root rel](/absolute/ignored.md)",
				"",
			].join("\n"),
		);

		const validRes = runChecker([validDoc]);
		assert.equal(
			validRes.status,
			0,
			`expected valid doc to pass:\n${validRes.stdout}${validRes.stderr}`,
		);
		assert.equal(validRes.stdout, "");

		const brokenDoc = path.join(tmpDir, "broken.md");
		writeFileSync(
			brokenDoc,
			[
				"# Broken Links",
				"",
				"[missing file](does-not-exist.md)",
				"![missing img](assets/missing.png)",
				"[missing self anchor](#no-such-heading)",
				"[missing target anchor](target.md#no-such-section)",
				"[fenced heading not anchor](target.md#heading-inside-fence)",
				"[malformed percent](#100%ZZ)",
				"",
			].join("\n"),
		);

		const brokenRes = runChecker([brokenDoc]);
		assert.equal(brokenRes.status, 1);
		assert.equal(brokenRes.stderr, "");
		assert.match(brokenRes.stdout, /:3: broken-link: does-not-exist\.md/);
		assert.match(brokenRes.stdout, /:4: broken-link: assets\/missing\.png/);
		assert.match(brokenRes.stdout, /:5: broken-anchor: #no-such-heading/);
		assert.match(
			brokenRes.stdout,
			/:6: broken-anchor: target\.md#no-such-section/,
		);
		assert.match(
			brokenRes.stdout,
			/:7: broken-anchor: target\.md#heading-inside-fence/,
		);
		assert.match(brokenRes.stdout, /:8: broken-anchor: #100%zz/);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("Rule 4 (unresolved-placeholder): flags unfinished markers while allowing prose Todo, inline code, and links", () => {
	const cleanRes = runChecker(
		["-"],
		[
			"# Clean Prose",
			"",
			"Restate structure and Todo in your own words.",
			"Reference `[PLACEHOLDER]`, `TODO`, and `FIXME` inside inline code.",
			"A link labeled [TODO](https://example.com/tasks) is resolved.",
			"",
		].join("\n"),
	);
	assert.equal(
		cleanRes.status,
		0,
		`expected clean prose to pass:\n${cleanRes.stdout}${cleanRes.stderr}`,
	);

	const dirtyRes = runChecker(
		["-"],
		[
			"# Draft",
			"",
			"[placeholder: insert metrics]",
			"[wip] section",
			"Latency is TBD right now.",
			"FIXME before shipping.",
			"XXX temporary note.",
			"- TODO finish rollout section",
			"Status: TODO:",
			"",
		].join("\n"),
	);
	assert.equal(dirtyRes.status, 1);
	assert.match(dirtyRes.stdout, /:3: unresolved-placeholder: \[placeholder: insert metrics\]/);
	assert.match(dirtyRes.stdout, /:4: unresolved-placeholder: \[wip\]/);
	assert.match(dirtyRes.stdout, /:5: unresolved-placeholder: TBD/);
	assert.match(dirtyRes.stdout, /:6: unresolved-placeholder: FIXME/);
	assert.match(dirtyRes.stdout, /:7: unresolved-placeholder: XXX/);
	assert.match(dirtyRes.stdout, /:8: unresolved-placeholder: - TODO/);
	assert.match(dirtyRes.stdout, /:9: unresolved-placeholder: TODO/);
});

test("CLI stdin modes and exit codes (0 clean, 1 findings, 2 IO error)", () => {
	// No args reads stdin
	const stdinClean = runChecker([], "# Clean\n\nBody.\n");
	assert.equal(stdinClean.status, 0);
	assert.equal(stdinClean.stdout, "");
	assert.equal(stdinClean.stderr, "");

	const stdinDirty = runChecker([], "TBD\n");
	assert.equal(stdinDirty.status, 1);
	assert.match(stdinDirty.stdout, /<stdin>:1: unresolved-placeholder: TBD/);

	// Missing file returns exit code 2 with error on stderr
	const missingPath = path.join(
		os.tmpdir(),
		`nonexistent-md-check-${process.pid}-${Date.now()}.md`,
	);
	const ioError = runChecker([missingPath]);
	assert.equal(ioError.status, 2);
	assert.match(ioError.stderr, /^error: /);
});
