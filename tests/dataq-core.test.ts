import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseStderrError, runDataq, withTempDir } from "./helpers/dataq-test-helpers.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("CLI help, unknown commands, unsupported options, and missing files", () => {
	const help = runDataq(["--help"]);
	assert.equal(help.error, undefined);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /dataq/);
	assert.match(help.stdout, /outline/);
	assert.equal(help.stderr, "");

	const errorCases: Array<{
		name: string;
		args: string[];
		expectedCode: string;
		expectedStatus: number;
	}> = [
		{
			name: "missing command",
			args: [],
			expectedCode: "MISSING_COMMAND",
			expectedStatus: 2,
		},
		{
			name: "unknown command",
			args: ["bogus"],
			expectedCode: "UNKNOWN_COMMAND",
			expectedStatus: 2,
		},
		{
			name: "rejects --eval",
			args: ["outline", "--eval", "1+1", "-"],
			expectedCode: "UNSUPPORTED_OPTION",
			expectedStatus: 2,
		},
		{
			name: "rejects unknown option",
			args: ["outline", "--does-not-exist", "-"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
		{
			name: "rejects invalid --max-bytes",
			args: ["outline", "--max-bytes", "0", "-"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
		{
			name: "missing input path",
			args: ["outline"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
	];

	for (const tc of errorCases) {
		const res = runDataq(tc.args);
		assert.equal(res.status, tc.expectedStatus, `${tc.name}: unexpected exit code`);
		assert.equal(res.stdout, "", `${tc.name}: stdout should be empty on error`);
		const err = parseStderrError(res);
		assert.equal(err.code, tc.expectedCode, `${tc.name}: unexpected error code`);
		assert.ok(err.message.length > 0, `${tc.name}: error message must be non-empty`);
	}

	withTempDir((dir) => {
		const missing = join(dir, "nope.json");
		const res = runDataq(["outline", missing]);
		assert.equal(res.status, 1);
		assert.equal(res.stdout, "");
		const err = parseStderrError(res);
		assert.equal(err.code, "FILE_NOT_FOUND");

		const dirRes = runDataq(["outline", dir]);
		assert.equal(dirRes.status, 1);
		assert.equal(parseStderrError(dirRes).code, "INVALID_INPUT");

		const subHelp = runDataq(["outline", "--help"]);
		assert.equal(subHelp.status, 0, subHelp.stderr);
		assert.match(subHelp.stdout, /--input-format/);
		assert.match(subHelp.stdout, /--max-bytes/);
	});
});

test("outlines strict JSON from files and stdin, and errors cleanly on empty or corrupt JSON", () => {
	withTempDir((dir) => {
		const objPath = join(dir, "report.json");
		writeFileSync(
			objPath,
			JSON.stringify({
				status: "ok",
				count: 3,
				active: true,
				items: [
					{ id: 1, title: "alpha" },
					{ id: 2, title: "beta" },
					{ id: 3, title: "gamma" },
				],
			}),
		);

		const objRes = runDataq(["outline", objPath]);
		assert.equal(objRes.status, 0, objRes.stderr);
		assert.equal(objRes.stderr, "");
		assert.match(objRes.stdout, /format:\s*json/);
		assert.match(objRes.stdout, /status:.*string/);
		assert.match(objRes.stdout, /count:.*number/);
		assert.match(objRes.stdout, /active:.*boolean/);
		assert.match(objRes.stdout, /items:.*array\[3\]/);
		assert.match(objRes.stdout, /title:.*string/);

		const stdinRes = runDataq(["outline", "-"], {
			input: JSON.stringify([
				{ id: 10, ok: true },
				{ id: 20, ok: false },
			]),
		});
		assert.equal(stdinRes.status, 0, stdinRes.stderr);
		assert.equal(stdinRes.stderr, "");
		assert.match(stdinRes.stdout, /format:\s*json/);
		assert.match(stdinRes.stdout, /source:\s*stdin/);
		assert.match(stdinRes.stdout, /array\[2\]/);
		assert.match(stdinRes.stdout, /id:.*number/);

		const brokenJsonPath = join(dir, "broken.json");
		writeFileSync(brokenJsonPath, '{"status": "ok", ');
		const brokenRes = runDataq(["outline", brokenJsonPath]);
		assert.equal(brokenRes.status, 1);
		assert.equal(brokenRes.stdout, "");
		assert.equal(parseStderrError(brokenRes).code, "INVALID_JSON");

		const brokenStdinRes = runDataq(["outline", "--input-format", "json", "-"], {
			input: "not json at all",
		});
		assert.equal(brokenStdinRes.status, 1);
		assert.equal(parseStderrError(brokenStdinRes).code, "INVALID_JSON");

		const emptyPath = join(dir, "empty.txt");
		writeFileSync(emptyPath, "   \n\t\n");
		const emptyFileRes = runDataq(["outline", emptyPath]);
		assert.equal(emptyFileRes.status, 1);
		assert.equal(parseStderrError(emptyFileRes).code, "EMPTY_INPUT");

		const emptyStdinRes = runDataq(["outline", "-"], { input: "" });
		assert.equal(emptyStdinRes.status, 1);
		assert.equal(parseStderrError(emptyStdinRes).code, "EMPTY_INPUT");
	});
});

test("strips Antigravity command output wrappers, unwraps top-level JSON strings, and enforces 32 MB limit", () => {
	withTempDir((dir) => {
		const spillCreatedAt = join(dir, "spill-created-at.txt");
		writeFileSync(
			spillCreatedAt,
			[
				"Created At: 2026-12-06T03:33:14Z",
				"Command: gh pr list --json number,title",
				"Command exited with code 0.",
				"",
				"Command output:",
				JSON.stringify([
					{ number: 101, title: "Fix cache" },
					{ number: 102, title: "Add metrics" },
				]),
			].join("\n"),
		);
		const res1 = runDataq(["outline", spillCreatedAt]);
		assert.equal(res1.status, 0, res1.stderr);
		assert.match(res1.stdout, /format:\s*json/);
		assert.match(res1.stdout, /wrapper:\s*stripped/);
		assert.match(res1.stdout, /array\[2\]/);
		assert.match(res1.stdout, /number:.*number/);

		const spillCli = join(dir, "spill-cli.txt");
		writeFileSync(
			spillCli,
			"Command exited with code 0.\r\n\r\nCommand output:\r\n{\"ok\":true,\"host\":\"node-1\"}\r\n",
		);
		const res2 = runDataq(["outline", spillCli]);
		assert.equal(res2.status, 0, res2.stderr);
		assert.match(res2.stdout, /format:\s*json/);
		assert.match(res2.stdout, /wrapper:\s*stripped/);
		assert.match(res2.stdout, /host:.*string/);

		const emptyBodySpill = join(dir, "spill-empty.txt");
		writeFileSync(
			emptyBodySpill,
			"Created At: 2026-12-06T03:33:14Z\nExit Code: 0\nCommand output:\n   \n",
		);
		const resEmpty = runDataq(["outline", emptyBodySpill]);
		assert.equal(resEmpty.status, 1);
		const emptyErr = parseStderrError(resEmpty);
		assert.equal(emptyErr.code, "EMPTY_INPUT");
		assert.equal(emptyErr.strippedWrapper, true);

		const wrappedJsonStringPath = join(dir, "double-encoded.txt");
		const innerPayload = { total: 2, hits: [{ id: "a" }, { id: "b" }] };
		writeFileSync(wrappedJsonStringPath, JSON.stringify(JSON.stringify(innerPayload)));
		const resWrapped = runDataq(["outline", wrappedJsonStringPath]);
		assert.equal(resWrapped.status, 0, resWrapped.stderr);
		assert.match(resWrapped.stdout, /format:\s*json/);
		assert.match(resWrapped.stdout, /top-level json-string/i);
		assert.match(resWrapped.stdout, /total:.*number/);
		assert.match(resWrapped.stdout, /hits:.*array\[2\]/);

		const hugePath = join(dir, "huge.json");
		writeFileSync(hugePath, "");
		truncateSync(hugePath, 32 * 1024 * 1024 + 1024);
		const resHuge = runDataq(["outline", hugePath]);
		assert.equal(resHuge.status, 1);
		assert.equal(resHuge.stdout, "");
		assert.equal(parseStderrError(resHuge).code, "INPUT_TOO_LARGE");

		const hugeStdin = Buffer.alloc(32 * 1024 * 1024 + 1024, 0x61);
		const resHugeStdin = runDataq(["outline", "-"], { input: hugeStdin });
		assert.equal(resHugeStdin.status, 1);
		assert.equal(resHugeStdin.stdout, "");
		assert.equal(parseStderrError(resHugeStdin).code, "INPUT_TOO_LARGE");
	});
});

test("detects JSONL, YAML (via yq and YQ_NOT_FOUND), and SQLite magic headers", () => {
	withTempDir((dir) => {
		// Auto-detected JSONL in a .txt file (including blank lines)
		const autoJsonlPath = join(dir, "events.txt");
		writeFileSync(
			autoJsonlPath,
			[
				'{"id":1,"kind":"open","ok":true}',
				"",
				'{"id":2,"kind":"close","ok":false}',
				'{"id":3,"kind":"open","ok":true}',
			].join("\n") + "\n",
		);
		const jsonlRes = runDataq(["outline", autoJsonlPath]);
		assert.equal(jsonlRes.status, 0, jsonlRes.stderr);
		assert.match(jsonlRes.stdout, /format:\s*jsonl/);
		assert.match(jsonlRes.stdout, /jsonl\[3\]/);
		assert.match(jsonlRes.stdout, /kind:.*string/);

		// 1-line .jsonl file stays jsonl (not collapsed to json)
		const singleJsonlPath = join(dir, "single.jsonl");
		writeFileSync(singleJsonlPath, '{"seq":1,"msg":"only"}\n');
		const singleRes = runDataq(["outline", singleJsonlPath]);
		assert.equal(singleRes.status, 0, singleRes.stderr);
		assert.match(singleRes.stdout, /format:\s*jsonl/);
		assert.match(singleRes.stdout, /jsonl\[1\]/);

		// Corrupt .jsonl fails with INVALID_JSONL
		const badJsonlPath = join(dir, "bad.jsonl");
		writeFileSync(badJsonlPath, '{"a":1}\n{not-json\n');
		const badJsonlRes = runDataq(["outline", badJsonlPath]);
		assert.equal(badJsonlRes.status, 1);
		assert.equal(parseStderrError(badJsonlRes).code, "INVALID_JSONL");

		// YAML single-doc via real yq
		const yamlPath = join(dir, "service.yaml");
		writeFileSync(
			yamlPath,
			[
				"apiVersion: v1",
				"kind: ConfigMap",
				"metadata:",
				"  name: app-config",
				"data:",
				"  replicas: 3",
			].join("\n") + "\n",
		);
		const yamlRes = runDataq(["outline", yamlPath]);
		assert.equal(yamlRes.status, 0, yamlRes.stderr);
		assert.match(yamlRes.stdout, /format:\s*yaml/);
		assert.match(yamlRes.stdout, /apiVersion:.*string/);
		assert.match(yamlRes.stdout, /replicas:.*number/);

		// YAML multi-doc via real yq
		const multiYamlPath = join(dir, "manifests.yml");
		writeFileSync(multiYamlPath, "kind: Deployment\nname: web\n---\nkind: Service\nname: web-svc\n");
		const multiYamlRes = runDataq(["outline", multiYamlPath]);
		assert.equal(multiYamlRes.status, 0, multiYamlRes.stderr);
		assert.match(multiYamlRes.stdout, /format:\s*yaml/);
		assert.match(multiYamlRes.stdout, /array\[2\]/);
		assert.match(multiYamlRes.stdout, /kind:.*string/);

		// YAML when yq is missing from PATH returns YQ_NOT_FOUND
		const fakeBinDir = mkdtempSync(join(dir, "path-no-yq-"));
		symlinkSync(process.execPath, join(fakeBinDir, "node"));
		const noYqRes = runDataq(["outline", yamlPath], {
			env: { ...process.env, PATH: `${fakeBinDir}:/usr/bin:/bin` },
		});
		assert.equal(noYqRes.status, 1);
		assert.equal(noYqRes.stdout, "");
		const yqErr = parseStderrError(noYqRes);
		assert.equal(yqErr.code, "YQ_NOT_FOUND");
		assert.match(yqErr.message, /yq/i);

		// Malformed YAML returns YAML_PARSE_ERROR
		const badYamlPath = join(dir, "broken.yaml");
		writeFileSync(badYamlPath, "a: [1, 2\n");
		const badYamlRes = runDataq(["outline", badYamlPath]);
		assert.equal(badYamlRes.status, 1);
		assert.equal(parseStderrError(badYamlRes).code, "YAML_PARSE_ERROR");

		// YAML with Created At / Command output keys is NOT stripped as Antigravity wrapper
		const yamlWrapperKeysPath = join(dir, "meta.yaml");
		writeFileSync(
			yamlWrapperKeysPath,
			"Created At: 2026-12-06\nCommand output:\n  status: ok\n  count: 2\n",
		);
		const yamlNoStripFile = runDataq(["outline", yamlWrapperKeysPath, "--format", "json"]);
		assert.equal(yamlNoStripFile.status, 0, yamlNoStripFile.stderr);
		const parsedNoStripFile = JSON.parse(yamlNoStripFile.stdout) as {
			format: string;
			strippedWrapper?: boolean;
			root: { kind: string; keyCount?: number };
			schema: { fields: Array<{ name: string }> };
		};
		assert.equal(parsedNoStripFile.format, "yaml");
		assert.equal(parsedNoStripFile.strippedWrapper, undefined);
		assert.equal(parsedNoStripFile.root.kind, "object");
		assert.deepEqual(
			parsedNoStripFile.schema.fields.map((f) => f.name),
			["Created At", "Command output"],
		);

		const yamlNoStripStdin = runDataq(["outline", "--input-format", "yaml", "-", "--format", "json"], {
			input: "Created At: 2026-12-06\nCommand output:\n  status: ok\n",
		});
		assert.equal(yamlNoStripStdin.status, 0, yamlNoStripStdin.stderr);
		const parsedNoStripStdin = JSON.parse(yamlNoStripStdin.stdout) as {
			strippedWrapper?: boolean;
			schema: { fields: Array<{ name: string }> };
		};
		assert.equal(parsedNoStripStdin.strippedWrapper, undefined);
		assert.deepEqual(
			parsedNoStripStdin.schema.fields.map((f) => f.name),
			["Created At", "Command output"],
		);

		// Single-doc YAML with trailing '---' separator stays a single object (no trailing null doc)
		const trailingSepYaml = join(dir, "trailing-sep.yaml");
		writeFileSync(trailingSepYaml, "kind: Service\nname: web\n---\n");
		const trailingSepRes = runDataq(["outline", trailingSepYaml, "--format", "json"]);
		assert.equal(trailingSepRes.status, 0, trailingSepRes.stderr);
		const parsedTrailingSep = JSON.parse(trailingSepRes.stdout) as {
			root: { kind: string; keyCount?: number };
		};
		assert.equal(parsedTrailingSep.root.kind, "object");
		assert.equal(parsedTrailingSep.root.keyCount, 2);

		// Multi-doc YAML with trailing '---' drops only the trailing empty null doc
		const multiTrailingSepYaml = join(dir, "multi-trailing-sep.yaml");
		writeFileSync(multiTrailingSepYaml, "name: a\n---\nname: b\n---\n");
		const multiTrailingRes = runDataq(["outline", multiTrailingSepYaml, "--format", "json"]);
		assert.equal(multiTrailingRes.status, 0, multiTrailingRes.stderr);
		const parsedMultiTrailing = JSON.parse(multiTrailingRes.stdout) as {
			root: { kind: string; length?: number };
		};
		assert.equal(parsedMultiTrailing.root.kind, "array");
		assert.equal(parsedMultiTrailing.root.length, 2);

		// SQLite magic header detection (even with non-.db extension!)
		const dbPath = join(dir, "captured.bin");
		const db = new DatabaseSync(dbPath);
		db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'x');");
		db.close();
		const sqliteRes = runDataq(["outline", dbPath]);
		assert.equal(sqliteRes.status, 0, sqliteRes.stderr);
		assert.match(sqliteRes.stdout, /format:\s*sqlite/);
		assert.match(sqliteRes.stdout, /dataq sqlite/);
	});
});

test("outlines array sampling, nested json-string detection, depth/width folding, clipped samples, --format json, and byte budgets", () => {
	withTempDir((dir) => {
		// 1. Array of 150 items: first 100 sampled, mixed types, partial coverage, nested json-string & non-JSON bracket string
		const records: unknown[] = [];
		for (let i = 0; i < 150; i += 1) {
			if (i === 5 || i === 10) {
				records.push(null);
				continue;
			}
			const rec: Record<string, unknown> = {
				id: i,
				level: i % 2 === 0 ? "info" : "error",
				raw_payload: JSON.stringify({
					code: 200 + (i % 5),
					message: `event-${i}`,
					trace_id: `tr-${i}`,
				}),
				raw_list: JSON.stringify([{ tag: "ops", weight: 1 }]),
				bracket_log: "[INFO] not json at all",
				long_note: "X".repeat(260),
			};
			if (i < 50) {
				rec.optional_flag = i % 3 === 0 ? true : "fallback";
			}
			if (i >= 120) {
				rec.beyond_sample_field = "only-after-100";
			}
			records.push(rec);
		}
		const eventsPath = join(dir, "events.json");
		writeFileSync(eventsPath, JSON.stringify(records));

		const eventsRes = runDataq(["outline", eventsPath]);
		assert.equal(eventsRes.status, 0, eventsRes.stderr);
		assert.ok(
			Buffer.byteLength(eventsRes.stdout, "utf8") <= 3072,
			`default outline exceeded 3072 bytes: ${Buffer.byteLength(eventsRes.stdout, "utf8")}`,
		);
		assert.match(eventsRes.stdout, /array\[150\]/);
		assert.match(eventsRes.stdout, /sampled 100/);
		assert.match(eventsRes.stdout, /object=98/);
		assert.match(eventsRes.stdout, /null=2/);
		assert.match(eventsRes.stdout, /raw_payload:.*json-string/);
		assert.match(eventsRes.stdout, /code/);
		assert.match(eventsRes.stdout, /trace_id/);
		assert.match(eventsRes.stdout, /raw_list:.*json-string/);
		assert.match(eventsRes.stdout, /bracket_log:.*\bstring\b/);
		assert.doesNotMatch(eventsRes.stdout, /bracket_log:.*json-string/);
		assert.match(eventsRes.stdout, /optional_flag:.*(boolean\|string|string\|boolean)/);
		assert.match(eventsRes.stdout, /unwrap_candidates:.*raw_payload/);
		assert.doesNotMatch(eventsRes.stdout, /beyond_sample_field/);
		assert.match(eventsRes.stdout, /samples:/);
		// Long value (260 X's) must be truncated to <= 120 chars in sample
		assert.doesNotMatch(eventsRes.stdout, /X{125}/);

		// 2. Depth folding (>4 levels) and wide object folding (>40 keys)
		const wideObj: Record<string, unknown> = {};
		for (let k = 1; k <= 55; k += 1) {
			wideObj[`field_${String(k).padStart(2, "0")}`] = k;
		}
		wideObj.deep = {
			l1: {
				l2: {
					l3: {
						l4: {
							l5_hidden_leaf: "too-deep",
						},
					},
				},
			},
		};
		const widePath = join(dir, "wide-deep.json");
		writeFileSync(widePath, JSON.stringify(wideObj));

		const wideRes = runDataq(["outline", widePath]);
		assert.equal(wideRes.status, 0, wideRes.stderr);
		assert.ok(Buffer.byteLength(wideRes.stdout, "utf8") <= 3072);
		assert.match(wideRes.stdout, /\+16 more keys/);
		assert.doesNotMatch(wideRes.stdout, /field_50:/);

		const deepOnlyPath = join(dir, "deep-only.json");
		writeFileSync(
			deepOnlyPath,
			JSON.stringify({
				l1: { l2: { l3: { l4: { l5: { l6_secret: "hidden" } } } } },
			}),
		);
		const deepRes = runDataq(["outline", deepOnlyPath]);
		assert.equal(deepRes.status, 0, deepRes.stderr);
		assert.match(deepRes.stdout, /l4:/);
		assert.doesNotMatch(deepRes.stdout, /l6_secret:/);

		// 3. Hard byte-budget enforcement with CJK multibyte text + --max-bytes override
		const cjkItems = Array.from({ length: 40 }, (_, i) => ({
			[`字段_${i}`]: `中文内容测试样本_${i}_${"汉".repeat(80)}`,
		}));
		const cjkObj = Object.assign({}, ...cjkItems);
		const cjkPath = join(dir, "cjk.json");
		writeFileSync(cjkPath, JSON.stringify(cjkObj));

		const budgetRes = runDataq(["outline", cjkPath, "--max-bytes=600"]);
		assert.equal(budgetRes.status, 0, budgetRes.stderr);
		const budgetBytes = Buffer.byteLength(budgetRes.stdout, "utf8");
		assert.ok(budgetBytes <= 600, `expected <= 600 bytes, got ${budgetBytes}`);
		assert.ok(!budgetRes.stdout.includes("\uFFFD"), "must not split UTF-8 characters");
		assert.match(budgetRes.stdout, /truncated/i);

		// Direct object nested json-string property
		const nestedObjPath = join(dir, "nested-json-str.json");
		writeFileSync(
			nestedObjPath,
			JSON.stringify({
				request_id: "r1",
				body: JSON.stringify({ user: "alice", role: "admin" }),
			}),
		);
		const nestedObjRes = runDataq(["outline", nestedObjPath]);
		assert.equal(nestedObjRes.status, 0, nestedObjRes.stderr);
		assert.match(nestedObjRes.stdout, /body:.*json-string\{keys: user, role\}/);
		assert.match(nestedObjRes.stdout, /unwrap_candidates:\s*body/);

		// 4. --format json produces valid JSON within byte budget
		const jsonFmtRes = runDataq(["outline", eventsPath, "--format", "json"]);
		assert.equal(jsonFmtRes.status, 0, jsonFmtRes.stderr);
		assert.ok(Buffer.byteLength(jsonFmtRes.stdout, "utf8") <= 3072);
		const parsedOutline = JSON.parse(jsonFmtRes.stdout) as {
			format: string;
			root: { kind: string; length?: number };
			unwrapCandidates?: string[];
		};
		assert.equal(parsedOutline.format, "json");
		assert.equal(parsedOutline.root.kind, "array");
		assert.equal(parsedOutline.root.length, 150);
		assert.ok(parsedOutline.unwrapCandidates?.includes("raw_payload"));

		const tightJsonRes = runDataq([
			"outline",
			cjkPath,
			"--format",
			"json",
			"--max-bytes",
			"512",
		]);
		assert.equal(tightJsonRes.status, 0, tightJsonRes.stderr);
		assert.ok(Buffer.byteLength(tightJsonRes.stdout, "utf8") <= 512);
		const parsedTight = JSON.parse(tightJsonRes.stdout) as { truncated?: boolean };
		assert.equal(parsedTight.truncated, true);
	});
});

test("outlines plain text with line count, byte count, delimiter hints, head/tail 5-line previews, and --input-format text", () => {
	withTempDir((dir) => {
		// 1. 20-line TSV file
		const tsvLines = ["id\tname\tstatus\tlatency_ms"];
		for (let i = 1; i <= 19; i += 1) {
			tsvLines.push(`${i}\tservice-${i}\tok\t${i * 10}`);
		}
		const tsvPath = join(dir, "metrics.tsv");
		writeFileSync(tsvPath, `${tsvLines.join("\n")}\n`);

		const tsvRes = runDataq(["outline", tsvPath]);
		assert.equal(tsvRes.status, 0, tsvRes.stderr);
		assert.ok(Buffer.byteLength(tsvRes.stdout, "utf8") <= 3072);
		assert.match(tsvRes.stdout, /format:\s*text/);
		assert.match(tsvRes.stdout, /lines:\s*20/);
		assert.match(tsvRes.stdout, /bytes:\s*\d+/);
		assert.match(tsvRes.stdout, /tab/i);
		assert.match(tsvRes.stdout, /head/i);
		assert.match(tsvRes.stdout, /tail/i);
		assert.match(tsvRes.stdout, /1:\s*id\tname\tstatus\tlatency_ms/);
		assert.match(tsvRes.stdout, /5:\s*4\tservice-4\tok\t40/);
		assert.match(tsvRes.stdout, /16:\s*15\tservice-15\tok\t150/);
		assert.match(tsvRes.stdout, /20:\s*19\tservice-19\tok\t190/);
		// Middle line (line 10) should not appear in head/tail preview
		assert.doesNotMatch(tsvRes.stdout, /service-9\t/);

		// 2. Log file with Antigravity wrapper + key=value lines + long line clipped
		const logLines = Array.from({ length: 14 }, (_, i) =>
			i === 0
				? `ts=2026-12-06T00:00:00Z level=info msg=${"L".repeat(200)}`
				: `ts=2026-12-06T00:00:${String(i).padStart(2, "0")}Z level=info req=${i}`,
		);
		const wrappedLogPath = join(dir, "cmd-log.txt");
		writeFileSync(
			wrappedLogPath,
			`Created At: 2026-12-06T00:00:00Z\nCommand exited with code 0.\n\nCommand output:\n${logLines.join("\n")}\n`,
		);
		const logRes = runDataq(["outline", wrappedLogPath]);
		assert.equal(logRes.status, 0, logRes.stderr);
		assert.match(logRes.stdout, /format:\s*text/);
		assert.match(logRes.stdout, /wrapper:\s*stripped/);
		assert.match(logRes.stdout, /lines:\s*14/);
		assert.match(logRes.stdout, /key=value/i);
		assert.doesNotMatch(logRes.stdout, /L{130}/);

		// 3. Explicit --input-format text forces JSON file to be outlined as text
		const jsonPath = join(dir, "as-text.json");
		writeFileSync(jsonPath, '{"a":1}\n');
		const forcedTextRes = runDataq(["outline", "--input-format", "text", jsonPath]);
		assert.equal(forcedTextRes.status, 0, forcedTextRes.stderr);
		assert.match(forcedTextRes.stdout, /format:\s*text/);
		assert.match(forcedTextRes.stdout, /lines:\s*1/);

		// 4. --format json on plain text
		const textJsonRes = runDataq(["outline", tsvPath, "--format", "json"]);
		assert.equal(textJsonRes.status, 0, textJsonRes.stderr);
		const parsed = JSON.parse(textJsonRes.stdout) as {
			format: string;
			lines: number;
			head: Array<{ line: number; text: string }>;
			tail: Array<{ line: number; text: string }>;
		};
		assert.equal(parsed.format, "text");
		assert.equal(parsed.lines, 20);
		assert.equal(parsed.head.length, 5);
		assert.equal(parsed.tail.length, 5);
		assert.equal(parsed.tail[4].line, 20);
	});
});

test("chezmoi manages dataq CLI and modules on both linux and darwin", () => {
	const requiredTargets = [
		".local/bin/dataq",
		".local/lib/dataq",
		".local/lib/dataq/budget.mjs",
		".local/lib/dataq/cli.mjs",
		".local/lib/dataq/format.mjs",
		".local/lib/dataq/input.mjs",
		".local/lib/dataq/main.mjs",
		".local/lib/dataq/outline.mjs",
		".local/lib/dataq/query.mjs",
		".local/lib/dataq/sqlite.mjs",
	];
	for (const os of ["linux", "darwin"] as const) {
		const overrideData = JSON.stringify({
			chezmoi: { os, homeDir: "/mock/home" },
		});
		const managed = spawnSync(
			"chezmoi",
			["--source", REPO_ROOT, "managed", "--override-data", overrideData],
			{ encoding: "utf8" },
		);
		assert.equal(managed.status, 0, managed.stderr);
		const managedSet = new Set(managed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
		for (const target of requiredTargets) {
			assert.equal(managedSet.has(target), true, `Expected ${target} to be managed on ${os}`);
		}
	}
});
