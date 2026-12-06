import assert from "node:assert/strict";
import { truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	parseStderrError,
	runDataq,
	withTempDir as withBaseTempDir,
} from "./helpers/dataq-test-helpers.ts";

function withTempDir(fn: (dir: string) => void): void {
	withBaseTempDir(fn, "dataq-query-test-");
}

test("query CLI help, strict flag validation, --eval rejection, and sqlite rejection", () => {
	const help = runDataq(["query", "--help"]);
	assert.equal(help.error, undefined);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /--path/);
	assert.match(help.stdout, /--unwrap/);
	assert.match(help.stdout, /--where/);
	assert.match(help.stdout, /--batch/);
	assert.equal(help.stderr, "");

	const errorCases: Array<{
		name: string;
		args: string[];
		expectedCode: string;
		expectedStatus: number;
	}> = [
		{
			name: "missing input path",
			args: ["query"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
		{
			name: "rejects --eval",
			args: ["query", "--eval", "x.id", "-"],
			expectedCode: "UNSUPPORTED_OPTION",
			expectedStatus: 2,
		},
		{
			name: "rejects -e",
			args: ["query", "-e", "x.id", "-"],
			expectedCode: "UNSUPPORTED_OPTION",
			expectedStatus: 2,
		},
		{
			name: "rejects unknown flag",
			args: ["query", "--bogus-flag", "1", "-"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
		{
			name: "rejects invalid --format",
			args: ["query", "--format", "xml", "-"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
		{
			name: "rejects invalid --limit",
			args: ["query", "--limit", "0", "-"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
		{
			name: "rejects negative --offset",
			args: ["query", "--offset", "-1", "-"],
			expectedCode: "INVALID_ARGUMENT",
			expectedStatus: 2,
		},
	];

	for (const tc of errorCases) {
		const res = runDataq(tc.args);
		assert.equal(res.status, tc.expectedStatus, `${tc.name}: unexpected exit code`);
		assert.equal(res.stdout, "", `${tc.name}: stdout must be empty on error`);
		assert.equal(parseStderrError(res).code, tc.expectedCode, `${tc.name}: unexpected error code`);
	}

	withTempDir((dir) => {
		const dbPath = join(dir, "sample.db");
		const db = new DatabaseSync(dbPath);
		db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY);");
		db.close();
		const res = runDataq(["query", dbPath]);
		assert.equal(res.status, 1);
		assert.equal(parseStderrError(res).code, "UNSUPPORTED_INPUT_FORMAT");
	});
});

test("query --path supports dot notation, array indices, single-level wildcard, and PATH_NOT_FOUND parent keys", () => {
	withTempDir((dir) => {
		const file = join(dir, "search.json");
		writeFileSync(
			file,
			JSON.stringify({
				took: 12,
				data: {
					total: 2,
					hits: [
						{ id: "h1", source: { service: "auth", latency: 120 } },
						{ id: "h2", source: { service: "billing", latency: 45 } },
					],
				},
			}),
		);

		// Dot + single-level wildcard
		const wildcardRes = runDataq([
			"query",
			file,
			"--path",
			"data.hits[].source",
			"--format",
			"json",
		]);
		assert.equal(wildcardRes.status, 0, wildcardRes.stderr);
		const wildcardJson = JSON.parse(wildcardRes.stdout) as {
			total: number;
			returned: number;
			truncated: number;
			rows: Array<{ service: string; latency: number }>;
		};
		assert.equal(wildcardJson.total, 2);
		assert.equal(wildcardJson.returned, 2);
		assert.equal(wildcardJson.truncated, 0);
		assert.deepEqual(wildcardJson.rows, [
			{ service: "auth", latency: 120 },
			{ service: "billing", latency: 45 },
		]);

		// Array index notation [1] and dot numeric index .0
		const idxBracketRes = runDataq([
			"query",
			file,
			"--path",
			"data.hits[1].source",
			"--format",
			"json",
		]);
		assert.equal(idxBracketRes.status, 0, idxBracketRes.stderr);
		const idxBracketJson = JSON.parse(idxBracketRes.stdout) as {
			rows: Array<{ service: string; latency: number }>;
		};
		assert.deepEqual(idxBracketJson.rows, [{ service: "billing", latency: 45 }]);

		const idxDotRes = runDataq([
			"query",
			file,
			"--path",
			"data.hits.0.id",
			"--format",
			"json",
		]);
		assert.equal(idxDotRes.status, 0, idxDotRes.stderr);
		const idxDotJson = JSON.parse(idxDotRes.stdout) as { rows: string[] };
		assert.deepEqual(idxDotJson.rows, ["h1"]);

		// Missing path reports PATH_NOT_FOUND with nearest valid parent keys
		const missingRes = runDataq(["query", file, "--path", "data.missing.leaf"]);
		assert.equal(missingRes.status, 1);
		assert.equal(missingRes.stdout, "");
		const missingErr = parseStderrError(missingRes);
		assert.equal(missingErr.code, "PATH_NOT_FOUND");
		assert.deepEqual(missingErr.availableKeys, ["total", "hits"]);
		assert.match(missingErr.message, /hits/);

		// Missing wildcard child reports available keys from array elements
		const missingWildcardRes = runDataq(["query", file, "--path", "data.hits[].nonexistent"]);
		assert.equal(missingWildcardRes.status, 1);
		const missingWildcardErr = parseStderrError(missingWildcardRes);
		assert.equal(missingWildcardErr.code, "PATH_NOT_FOUND");
		assert.ok(missingWildcardErr.availableKeys?.includes("source"));
		assert.ok(missingWildcardErr.availableKeys?.includes("id"));
	});
});

test("query --unwrap parses nested JSON strings fault-tolerantly and tracks unwrap_skipped", () => {
	withTempDir((dir) => {
		const file = join(dir, "events.json");
		writeFileSync(
			file,
			JSON.stringify([
				{
					id: 1,
					payload: JSON.stringify({ code: 500, service: "auth" }),
					meta: { raw: JSON.stringify(["a", "b"]) },
				},
				{
					id: 2,
					payload: "{corrupt-json",
					meta: { raw: "plain" },
				},
				{
					id: 3,
					payload: "not-json-at-all",
					meta: { raw: JSON.stringify(["c"]) },
				},
				{
					id: 4,
					payload: { code: 200, service: "ok-already-obj" },
					meta: { raw: ["already-arr"] },
				},
				{
					id: 5,
					payload: null,
					meta: {},
				},
			]),
		);

		// Single --unwrap on mixed valid / corrupt / plain / object / null
		const singleRes = runDataq(["query", file, "--unwrap", "payload", "--format", "json"]);
		assert.equal(singleRes.status, 0, singleRes.stderr);
		const singleJson = JSON.parse(singleRes.stdout) as {
			total: number;
			unwrap_skipped: number;
			rows: Array<{ id: number; payload: unknown }>;
		};
		assert.equal(singleJson.total, 5);
		assert.equal(singleJson.unwrap_skipped, 3); // id=2 corrupt, id=3 plain, id=5 null
		assert.deepEqual(singleJson.rows[0].payload, { code: 500, service: "auth" });
		assert.equal(singleJson.rows[1].payload, "{corrupt-json");
		assert.equal(singleJson.rows[2].payload, "not-json-at-all");
		assert.deepEqual(singleJson.rows[3].payload, { code: 200, service: "ok-already-obj" });
		assert.equal(singleJson.rows[4].payload, null);

		// Repeatable --unwrap including nested field path meta.raw, plus table summary check
		const multiRes = runDataq([
			"query",
			file,
			"--unwrap",
			"payload",
			"--unwrap",
			"meta.raw",
			"--format",
			"json",
		]);
		assert.equal(multiRes.status, 0, multiRes.stderr);
		const multiJson = JSON.parse(multiRes.stdout) as {
			unwrap_skipped: number;
			rows: Array<{ id: number; meta: { raw?: unknown } }>;
		};
		assert.equal(multiJson.unwrap_skipped, 5); // 3 from payload + 2 from meta.raw (id=2 plain, id=5 missing)
		assert.deepEqual(multiJson.rows[0].meta.raw, ["a", "b"]);
		assert.equal(multiJson.rows[1].meta.raw, "plain");
		assert.deepEqual(multiJson.rows[2].meta.raw, ["c"]);

		const tableRes = runDataq(["query", file, "--unwrap", "payload"]);
		assert.equal(tableRes.status, 0, tableRes.stderr);
		assert.match(tableRes.stdout, /unwrap_skipped:\s*3/);
	});
});

test("query --where supports all symbol operators, shell-safe aliases, repeatable AND, nested unwrapped fields, and errors", () => {
	withTempDir((dir) => {
		const file = join(dir, "requests.json");
		writeFileSync(
			file,
			JSON.stringify([
				{
					id: 1,
					level: "error",
					latency: 250,
					ts: "2026-12-06T10:00:00Z",
					msg: "upstream timeout on node-1",
					tags: ["prod", "edge"],
					err: "ECONNRESET",
					payload: JSON.stringify({ code: 503, retries: 3 }),
				},
				{
					id: 2,
					level: "warn",
					latency: 100,
					ts: "2026-12-05T08:00:00Z",
					msg: "slow query detected",
					tags: ["staging"],
					err: "",
					payload: JSON.stringify({ code: 429, retries: 1 }),
				},
				{
					id: 3,
					level: "info",
					latency: 15,
					ts: "2026-12-04T06:00:00Z",
					msg: "health check ok",
					tags: [],
					err: null,
					payload: JSON.stringify({ code: 200, retries: 0 }),
				},
				{
					id: 4,
					level: "error",
					latency: 400,
					ts: "2026-12-06T12:00:00Z",
					msg: "bad gateway on node-2",
					tags: ["prod"],
					payload: "unparseable",
				},
			]),
		);

		const cases: Array<{
			name: string;
			extraArgs: string[];
			expectedIds: number[];
		}> = [
			{ name: "symbol =", extraArgs: ["--where", "level = error"], expectedIds: [1, 4] },
			{ name: "alias eq", extraArgs: ["--where", "level eq warn"], expectedIds: [2] },
			{ name: "symbol !=", extraArgs: ["--where", "level != error"], expectedIds: [2, 3] },
			{ name: "alias ne", extraArgs: ["--where", "level ne info"], expectedIds: [1, 2, 4] },
			{ name: "symbol >", extraArgs: ["--where", "latency > 100"], expectedIds: [1, 4] },
			{ name: "alias gt", extraArgs: ["--where", "latency gt 100"], expectedIds: [1, 4] },
			{ name: "symbol >=", extraArgs: ["--where", "latency >= 100"], expectedIds: [1, 2, 4] },
			{ name: "alias ge", extraArgs: ["--where", "latency ge 100"], expectedIds: [1, 2, 4] },
			{ name: "symbol <", extraArgs: ["--where", "latency < 100"], expectedIds: [3] },
			{ name: "alias lt", extraArgs: ["--where", "latency lt 100"], expectedIds: [3] },
			{ name: "symbol <=", extraArgs: ["--where", "latency <= 100"], expectedIds: [2, 3] },
			{ name: "alias le", extraArgs: ["--where", "latency le 100"], expectedIds: [2, 3] },
			{ name: "ISO date comparison", extraArgs: ["--where", "ts >= 2026-12-06T00:00:00Z"], expectedIds: [1, 4] },
			{ name: "symbol ~ regex", extraArgs: ["--where", "msg ~ node-[0-9]+$"], expectedIds: [1, 4] },
			{ name: "alias contains string", extraArgs: ["--where", 'msg contains "slow query"'], expectedIds: [2] },
			{ name: "alias contains array", extraArgs: ["--where", "tags contains prod"], expectedIds: [1, 4] },
			{ name: "alias exists", extraArgs: ["--where", "err exists"], expectedIds: [1, 2] },
			{ name: "alias empty", extraArgs: ["--where", "err empty"], expectedIds: [2, 3, 4] },
			{ name: "alias empty on array", extraArgs: ["--where", "tags empty"], expectedIds: [3] },
			{
				name: "repeatable logical AND",
				extraArgs: ["--where", "level eq error", "--where", "latency ge 300"],
				expectedIds: [4],
			},
			{
				name: "unwrap then filter on nested field",
				extraArgs: ["--unwrap", "payload", "--where", "payload.code >= 400"],
				expectedIds: [1, 2],
			},
		];

		for (const tc of cases) {
			const res = runDataq(["query", file, ...tc.extraArgs, "--format", "json"]);
			assert.equal(res.status, 0, `${tc.name}: ${res.stderr}`);
			const parsed = JSON.parse(res.stdout) as { rows: Array<{ id: number }> };
			assert.deepEqual(
				parsed.rows.map((r) => r.id),
				tc.expectedIds,
				`${tc.name}: unexpected matched ids`,
			);
		}

		// Invalid --where expression & invalid regex return exit code 2
		const badWhere = runDataq(["query", file, "--where", "level"]);
		assert.equal(badWhere.status, 2);
		assert.equal(parseStderrError(badWhere).code, "INVALID_WHERE");

		const badRegex = runDataq(["query", file, "--where", "msg ~ [unclosed"]);
		assert.equal(badRegex.status, 2);
		assert.equal(parseStderrError(badRegex).code, "INVALID_REGEX");
	});
});

test("query --regex extracts matches and capture groups on text lines and structured fields, and --group-by aggregates descending", () => {
	withTempDir((dir) => {
		const logFile = join(dir, "app.log");
		writeFileSync(
			logFile,
			[
				"2026-12-06 ERROR service=auth code=500 latency=120ms",
				"2026-12-06 INFO service=api code=200 latency=12ms",
				"2026-12-06 ERROR service=auth code=502 latency=250ms",
				"2026-12-06 WARN service=billing code=429 latency=90ms",
				"2026-12-06 ERROR service=billing code=500 latency=310ms",
			].join("\n") + "\n",
		);

		// 1. Plain text --regex with named capture groups
		const namedRes = runDataq([
			"query",
			logFile,
			"--regex",
			"(?<level>ERROR|WARN) service=(?<service>\\w+) code=(?<code>\\d+)",
			"--format",
			"json",
		]);
		assert.equal(namedRes.status, 0, namedRes.stderr);
		const namedJson = JSON.parse(namedRes.stdout) as {
			total: number;
			rows: Array<{ line: number; match: string; level: string; service: string; code: string; text: string }>;
		};
		assert.equal(namedJson.total, 4);
		assert.equal(namedJson.rows[0].line, 1);
		assert.equal(namedJson.rows[0].level, "ERROR");
		assert.equal(namedJson.rows[0].service, "auth");
		assert.equal(namedJson.rows[0].code, "500");
		assert.equal(namedJson.rows[0].match, "ERROR service=auth code=500");
		assert.match(namedJson.rows[0].text, /latency=120ms/);

		// 2. Plain text --regex with positional capture groups
		const posRes = runDataq([
			"query",
			logFile,
			"--regex",
			"service=(\\w+) code=(\\d+)",
			"--format",
			"json",
		]);
		assert.equal(posRes.status, 0, posRes.stderr);
		const posJson = JSON.parse(posRes.stdout) as {
			total: number;
			rows: Array<{ line: number; match: string; captures: string[] }>;
		};
		assert.equal(posJson.total, 5);
		assert.deepEqual(posJson.rows[1].captures, ["api", "200"]);

		// 3. Compose --regex with named groups directly into --group-by
		const regexGroupRes = runDataq([
			"query",
			logFile,
			"--regex",
			"(?<level>ERROR|WARN) service=(?<service>\\w+)",
			"--group-by",
			"level",
			"--format",
			"json",
		]);
		assert.equal(regexGroupRes.status, 0, regexGroupRes.stderr);
		const regexGroupJson = JSON.parse(regexGroupRes.stdout) as {
			total: number;
			rows: Array<{ key: string; count: number; percent: number }>;
		};
		assert.equal(regexGroupJson.total, 2);
		assert.deepEqual(regexGroupJson.rows, [
			{ key: "ERROR", count: 3, percent: 75 },
			{ key: "WARN", count: 1, percent: 25 },
		]);

		// 4. Structured JSON --regex with --regex-field + --group-by with --limit
		const eventsFile = join(dir, "events.json");
		writeFileSync(
			eventsFile,
			JSON.stringify([
				{ id: 1, status: "fail", msg: "host=db-1 err=timeout" },
				{ id: 2, status: "ok", msg: "host=api-1 ok" },
				{ id: 3, status: "fail", msg: "host=db-1 err=oom" },
				{ id: 4, status: "fail", msg: "host=db-2 err=timeout" },
				{ id: 5, status: "warn", msg: "host=cache-1 err=evict" },
			]),
		);

		const fieldRegexRes = runDataq([
			"query",
			eventsFile,
			"--regex",
			"host=(?<host>[\\w-]+) err=(?<err>\\w+)",
			"--regex-field",
			"msg",
			"--format",
			"json",
		]);
		assert.equal(fieldRegexRes.status, 0, fieldRegexRes.stderr);
		const fieldRegexJson = JSON.parse(fieldRegexRes.stdout) as {
			total: number;
			rows: Array<{ id: number; host: string; err: string; match: string }>;
		};
		assert.equal(fieldRegexJson.total, 4);
		assert.deepEqual(
			fieldRegexJson.rows.map((r) => ({ id: r.id, host: r.host, err: r.err })),
			[
				{ id: 1, host: "db-1", err: "timeout" },
				{ id: 3, host: "db-1", err: "oom" },
				{ id: 4, host: "db-2", err: "timeout" },
				{ id: 5, host: "cache-1", err: "evict" },
			],
		);

		const groupLimitRes = runDataq([
			"query",
			eventsFile,
			"--group-by",
			"status",
			"--limit",
			"2",
			"--format",
			"json",
		]);
		assert.equal(groupLimitRes.status, 0, groupLimitRes.stderr);
		const groupLimitJson = JSON.parse(groupLimitRes.stdout) as {
			total: number;
			returned: number;
			truncated: number;
			rows: Array<{ key: string; count: number; percent: number }>;
		};
		assert.equal(groupLimitJson.total, 3);
		assert.equal(groupLimitJson.returned, 2);
		assert.equal(groupLimitJson.truncated, 1);
		assert.deepEqual(groupLimitJson.rows, [
			{ key: "fail", count: 3, percent: 60 },
			{ key: "ok", count: 1, percent: 20 },
		]);

		// Table format shows % for group-by percent column
		const groupTableRes = runDataq(["query", eventsFile, "--group-by", "status"]);
		assert.equal(groupTableRes.status, 0, groupTableRes.stderr);
		assert.match(groupTableRes.stdout, /\|\s*fail\s*\|\s*3\s*\|\s*60%\s*\|/);

		// --regex-field without --regex and invalid --regex fail with exit code 2
		const orphanField = runDataq(["query", eventsFile, "--regex-field", "msg"]);
		assert.equal(orphanField.status, 2);
		assert.equal(parseStderrError(orphanField).code, "INVALID_ARGUMENT");

		const badRegex = runDataq(["query", logFile, "--regex", "(unclosed"]);
		assert.equal(badRegex.status, 2);
		assert.equal(parseStderrError(badRegex).code, "INVALID_REGEX");
	});
});

test("query --sort, default --limit 20, --offset/--limit, --select clipping, --format table|json|jsonl, and 4 KB --max-bytes budget", () => {
	withTempDir((dir) => {
		const file = join(dir, "items.json");
		const items = Array.from({ length: 30 }, (_, i) => ({
			id: i + 1,
			name: `item-${String(i + 1).padStart(2, "0")}`,
			score: i === 29 ? null : (i * 17) % 100,
			meta: {
				owner: i % 2 === 0 ? "alice" : "bob",
				note: i === 0 ? `START-${"X".repeat(400)}-END` : `note-${i + 1}`,
			},
		}));
		writeFileSync(file, JSON.stringify(items));

		// 1. Default limit is 20 and reports truncated=10
		const defaultRes = runDataq(["query", file, "--format", "json"]);
		assert.equal(defaultRes.status, 0, defaultRes.stderr);
		const defaultJson = JSON.parse(defaultRes.stdout) as {
			total: number;
			returned: number;
			truncated: number;
			rows: Array<{ id: number }>;
		};
		assert.equal(defaultJson.total, 30);
		assert.equal(defaultJson.returned, 20);
		assert.equal(defaultJson.truncated, 10);
		assert.equal(defaultJson.rows[0].id, 1);
		assert.equal(defaultJson.rows[19].id, 20);

		// 2. --sort score:desc keeps null last, supports --offset and --limit
		const sortedRes = runDataq([
			"query",
			file,
			"--sort",
			"score:desc",
			"--offset",
			"1",
			"--limit",
			"3",
			"--format",
			"json",
		]);
		assert.equal(sortedRes.status, 0, sortedRes.stderr);
		const sortedJson = JSON.parse(sortedRes.stdout) as {
			total: number;
			returned: number;
			truncated: number;
			offset: number;
			rows: Array<{ score: number | null }>;
		};
		assert.equal(sortedJson.total, 30);
		assert.equal(sortedJson.offset, 1);
		assert.equal(sortedJson.returned, 3);
		assert.equal(sortedJson.truncated, 26);
		const scores = sortedJson.rows.map((r) => r.score as number);
		assert.ok(scores[0] >= scores[1] && scores[1] >= scores[2]);

		// Null stays at the very end even in :asc and :desc
		const tailDescRes = runDataq([
			"query",
			file,
			"--sort",
			"score:desc",
			"--offset",
			"29",
			"--limit",
			"1",
			"--format",
			"json",
		]);
		assert.equal(tailDescRes.status, 0, tailDescRes.stderr);
		assert.equal(
			(JSON.parse(tailDescRes.stdout) as { rows: Array<{ id: number; score: null }> }).rows[0].id,
			30,
		);

		const tailAscRes = runDataq([
			"query",
			file,
			"--sort",
			"score",
			"--offset",
			"29",
			"--limit",
			"1",
			"--format",
			"json",
		]);
		assert.equal(tailAscRes.status, 0, tailAscRes.stderr);
		assert.equal(
			(JSON.parse(tailAscRes.stdout) as { rows: Array<{ id: number; score: null }> }).rows[0].id,
			30,
		);

		// Invalid sort direction fails with exit code 2
		const badSort = runDataq(["query", file, "--sort", "score:sideways"]);
		assert.equal(badSort.status, 2);
		assert.equal(parseStderrError(badSort).code, "INVALID_ARGUMENT");

		// 3. --select projects nested fields and clips overly long string values
		const selectRes = runDataq([
			"query",
			file,
			"--limit",
			"2",
			"--select",
			"id,meta.owner,meta.note",
			"--format",
			"json",
		]);
		assert.equal(selectRes.status, 0, selectRes.stderr);
		const selectJson = JSON.parse(selectRes.stdout) as {
			rows: Array<Record<string, unknown>>;
		};
		assert.deepEqual(Object.keys(selectJson.rows[0]), ["id", "meta.owner", "meta.note"]);
		assert.equal(selectJson.rows[0]["meta.owner"], "alice");
		const clippedNote = selectJson.rows[0]["meta.note"] as string;
		assert.ok(clippedNote.startsWith("START-"));
		assert.ok(clippedNote.endsWith("…"));
		assert.ok(clippedNote.length <= 200, `expected clipped value <= 200 chars, got ${clippedNote.length}`);

		// 4. --format jsonl outputs one valid JSON record per line (no _meta when untruncated, _meta when truncated)
		const jsonlClean = runDataq([
			"query",
			file,
			"--where",
			"id <= 2",
			"--select",
			"id,name",
			"--format",
			"jsonl",
		]);
		assert.equal(jsonlClean.status, 0, jsonlClean.stderr);
		const cleanLines = jsonlClean.stdout.trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual(cleanLines, [
			{ id: 1, name: "item-01" },
			{ id: 2, name: "item-02" },
		]);

		const jsonlTrunc = runDataq([
			"query",
			file,
			"--limit",
			"2",
			"--select",
			"id,name",
			"--format",
			"jsonl",
		]);
		assert.equal(jsonlTrunc.status, 0, jsonlTrunc.stderr);
		const truncLines = jsonlTrunc.stdout.trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(truncLines.length, 3);
		assert.equal(truncLines[2]._meta.truncated, 28);

		// 5. Hard 4 KB default budget & custom --max-bytes with multibyte UTF-8 CJK text across table/json/jsonl
		const bigFile = join(dir, "big-cjk.json");
		const bigRows = Array.from({ length: 100 }, (_, i) => ({
			id: i + 1,
			title: `中文记录标题_${i + 1}_${"测试数据内容".repeat(25)}`,
			status: i % 2 === 0 ? "ok" : "err",
		}));
		writeFileSync(bigFile, JSON.stringify(bigRows));

		for (const fmt of ["table", "json", "jsonl"]) {
			const resDefault = runDataq(["query", bigFile, "--limit", "100", "--format", fmt]);
			assert.equal(resDefault.status, 0, `${fmt} default budget: ${resDefault.stderr}`);
			const bytes = Buffer.byteLength(resDefault.stdout, "utf8");
			assert.ok(bytes <= 4096, `${fmt} exceeded 4096 bytes: ${bytes}`);
			assert.ok(!resDefault.stdout.includes("\uFFFD"), `${fmt} must not corrupt UTF-8`);
			assert.match(resDefault.stdout, /truncated/i, `${fmt} must report truncated count`);

			const resTight = runDataq([
				"query",
				bigFile,
				"--limit",
				"100",
				"--format",
				fmt,
				"--max-bytes",
				"900",
			]);
			assert.equal(resTight.status, 0, `${fmt} tight budget: ${resTight.stderr}`);
			const tightBytes = Buffer.byteLength(resTight.stdout, "utf8");
			assert.ok(tightBytes <= 900, `${fmt} exceeded 900 bytes: ${tightBytes}`);
			assert.ok(!resTight.stdout.includes("\uFFFD"), `${fmt} tight must not corrupt UTF-8`);
			if (fmt === "json") {
				const parsed = JSON.parse(resTight.stdout) as { truncated: number };
				assert.ok(parsed.truncated > 0);
			} else if (fmt === "jsonl") {
				const lines = resTight.stdout.trim().split("\n").map((l) => JSON.parse(l));
				assert.ok(lines[lines.length - 1]._meta.truncated > 0);
			}
		}
	});
});

test("query --batch / --batch-file shares single parse, isolates subquery errors, enforces CONFLICTING_STDIN, and fairly redistributes 4 KB budget", () => {
	withTempDir((dir) => {
		const dataFile = join(dir, "events.json");
		writeFileSync(
			dataFile,
			JSON.stringify({
				meta: { env: "prod" },
				items: [
					{ id: 1, level: "error", payload: JSON.stringify({ code: 500 }), msg: "timeout" },
					{ id: 2, level: "info", payload: JSON.stringify({ code: 200 }), msg: "ok" },
					{ id: 3, level: "error", payload: "{broken", msg: "crash" },
				],
			}),
		);

		// 1. CONFLICTING_STDIN when both input and --batch / --batch-file are '-'
		const conflictBatch = runDataq(["query", "-", "--batch", "-"], { input: "[]" });
		assert.equal(conflictBatch.status, 2);
		assert.equal(conflictBatch.stdout, "");
		assert.equal(parseStderrError(conflictBatch).code, "CONFLICTING_STDIN");

		const conflictFile = runDataq(["query", "-", "--batch-file", "-"], { input: "[]" });
		assert.equal(conflictFile.status, 2);
		assert.equal(parseStderrError(conflictFile).code, "CONFLICTING_STDIN");

		// Reject mixing single-query options with --batch, or both --batch & --batch-file, or invalid JSON
		const mixedFlags = runDataq(["query", dataFile, "--where", "id = 1", "--batch", '[{"name":"a"}]']);
		assert.equal(mixedFlags.status, 2);
		assert.equal(parseStderrError(mixedFlags).code, "INVALID_ARGUMENT");

		const bothBatch = runDataq([
			"query",
			dataFile,
			"--batch",
			'[{"name":"a"}]',
			"--batch-file",
			join(dir, "b.json"),
		]);
		assert.equal(bothBatch.status, 2);
		assert.equal(parseStderrError(bothBatch).code, "INVALID_ARGUMENT");

		const invalidBatch = runDataq(["query", dataFile, "--batch", "not-json"]);
		assert.equal(invalidBatch.status, 2);
		assert.equal(parseStderrError(invalidBatch).code, "INVALID_BATCH");

		// 2. Per-subquery error isolation + non-mutating shared parse across unwrap & raw subqueries
		const batchSpec = [
			{ name: "unwrapped_500", path: "items", unwrap: "payload", where: ["payload.code = 500"], select: ["id", "payload.code"] },
			{ name: "raw_check", path: "items", where: ["id = 1"], select: ["id", "payload"] },
			{ name: "bad_path", path: "items_missing" },
			{ name: "forbidden_eval", eval: "1+1" },
			{ name: "by_level", path: "items", group_by: "level" },
		];

		// Inline --batch with --format json
		const batchJsonRes = runDataq([
			"query",
			dataFile,
			"--batch",
			JSON.stringify(batchSpec),
			"--format",
			"json",
		]);
		assert.equal(batchJsonRes.status, 0, batchJsonRes.stderr);
		const batchJson = JSON.parse(batchJsonRes.stdout) as {
			batch: Array<{
				name: string;
				ok: boolean;
				rows?: Array<Record<string, unknown>>;
				unwrap_skipped?: number;
				error?: { code: string; availableKeys?: string[] };
			}>;
		};
		assert.equal(batchJson.batch.length, 5);
		assert.equal(batchJson.batch[0].ok, true);
		assert.equal(batchJson.batch[0].unwrap_skipped, 1);
		assert.deepEqual(batchJson.batch[0].rows, [{ id: 1, "payload.code": 500 }]);
		// Shared parsed object must NOT have been mutated by subquery 0's unwrap
		assert.equal(batchJson.batch[1].ok, true);
		assert.equal(typeof batchJson.batch[1].rows?.[0].payload, "string");
		// Subquery 2 isolated PATH_NOT_FOUND with available keys
		assert.equal(batchJson.batch[2].ok, false);
		assert.equal(batchJson.batch[2].error?.code, "PATH_NOT_FOUND");
		assert.deepEqual(batchJson.batch[2].error?.availableKeys, ["meta", "items"]);
		// Subquery 3 isolated UNSUPPORTED_OPTION for eval
		assert.equal(batchJson.batch[3].ok, false);
		assert.equal(batchJson.batch[3].error?.code, "UNSUPPORTED_OPTION");
		// Subquery 4 still succeeded after isolated errors
		assert.equal(batchJson.batch[4].ok, true);
		assert.equal(batchJson.batch[4].rows?.[0].key, "error");
		assert.equal(batchJson.batch[4].rows?.[0].count, 2);

		// --batch - (reading batch spec from stdin) and --batch-file <path>
		const batchStdinRes = runDataq(["query", dataFile, "--batch", "-", "--format", "table"], {
			input: JSON.stringify(batchSpec),
		});
		assert.equal(batchStdinRes.status, 0, batchStdinRes.stderr);
		assert.match(batchStdinRes.stdout, /### unwrapped_500/);
		assert.match(batchStdinRes.stdout, /### bad_path/);
		assert.match(batchStdinRes.stdout, /PATH_NOT_FOUND/);
		assert.match(batchStdinRes.stdout, /### by_level/);

		const batchFilePath = join(dir, "queries.json");
		writeFileSync(batchFilePath, JSON.stringify(batchSpec));
		const batchFileRes = runDataq([
			"query",
			dataFile,
			"--batch-file",
			batchFilePath,
			"--format",
			"jsonl",
		]);
		assert.equal(batchFileRes.status, 0, batchFileRes.stderr);
		const jsonlEntries = batchFileRes.stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { name: string; ok: boolean });
		assert.equal(jsonlEntries.length, 5);
		assert.equal(jsonlEntries[0].ok, true);
		assert.equal(jsonlEntries[2].ok, false);
		assert.equal(jsonlEntries[4].ok, true);

		// Input from stdin ('-') + inline --batch works cleanly
		const stdinDataBatch = runDataq(["query", "-", "--batch", '[{"name":"count","group_by":"k"}]', "--format", "json"], {
			input: JSON.stringify([{ k: "a" }, { k: "a" }, { k: "b" }]),
		});
		assert.equal(stdinDataBatch.status, 0, stdinDataBatch.stderr);
		const stdinDataParsed = JSON.parse(stdinDataBatch.stdout) as {
			batch: Array<{ rows: Array<{ key: string; count: number }> }>;
		};
		assert.equal(stdinDataParsed.batch[0].rows[0].key, "a");
		assert.equal(stdinDataParsed.batch[0].rows[0].count, 2);

		// 3. Budget fairness + leftover redistribution under 4 KB default cap
		const largeFile = join(dir, "large.json");
		const largeRows = Array.from({ length: 120 }, (_, i) => ({
			id: i + 1,
			group: i % 2 === 0 ? "alpha" : "beta",
			detail: `record_${String(i + 1).padStart(3, "0")}_${"payload_text_".repeat(12)}`,
		}));
		writeFileSync(largeFile, JSON.stringify(largeRows));

		// 3a. One tiny subquery + one large subquery: leftover budget redistributes to large subquery (> 2400 bytes!)
		const redistBatch = [
			{ name: "tiny_summary", group_by: "group" },
			{ name: "large_details", limit: 120 },
		];
		for (const fmt of ["table", "json", "jsonl"]) {
			const res = runDataq([
				"query",
				largeFile,
				"--batch",
				JSON.stringify(redistBatch),
				"--format",
				fmt,
			]);
			assert.equal(res.status, 0, `${fmt} redist: ${res.stderr}`);
			const totalBytes = Buffer.byteLength(res.stdout, "utf8");
			assert.ok(totalBytes <= 4096, `${fmt} exceeded 4096 bytes: ${totalBytes}`);
			assert.ok(
				totalBytes > 2500,
				`${fmt} expected leftover redistribution to utilize >2500 of 4096 bytes, got ${totalBytes}`,
			);
			if (fmt === "json") {
				const parsed = JSON.parse(res.stdout) as {
					batch: Array<{ name: string; returned: number; truncated: number }>;
				};
				assert.equal(parsed.batch[0].returned, 2);
				assert.equal(parsed.batch[0].truncated, 0);
				assert.ok(parsed.batch[1].returned >= 10, `expected >=10 rows in redistributed query, got ${parsed.batch[1].returned}`);
				assert.ok(parsed.batch[1].truncated > 0);
			}
		}

		// 3b. Two equally large subqueries share 4 KB fairly without either starving the other
		const fairBatch = [
			{ name: "alpha_rows", where: ["group = alpha"], limit: 60 },
			{ name: "beta_rows", where: ["group = beta"], limit: 60 },
		];
		const fairRes = runDataq([
			"query",
			largeFile,
			"--batch",
			JSON.stringify(fairBatch),
			"--format",
			"json",
		]);
		assert.equal(fairRes.status, 0, fairRes.stderr);
		assert.ok(Buffer.byteLength(fairRes.stdout, "utf8") <= 4096);
		const fairParsed = JSON.parse(fairRes.stdout) as {
			batch: Array<{ name: string; returned: number; truncated: number }>;
		};
		assert.ok(fairParsed.batch[0].returned >= 4);
		assert.ok(fairParsed.batch[1].returned >= 4);
		assert.ok(
			Math.abs(fairParsed.batch[0].returned - fairParsed.batch[1].returned) <= 2,
			`expected fair split between alpha (${fairParsed.batch[0].returned}) and beta (${fairParsed.batch[1].returned})`,
		);
	});
});

test("query works seamlessly over YAML (via yq), JSONL, and Antigravity spill-wrapped files", () => {
	withTempDir((dir) => {
		const yamlFile = join(dir, "services.yaml");
		writeFileSync(
			yamlFile,
			[
				"services:",
				"  - name: auth",
				"    replicas: 3",
				"  - name: gateway",
				"    replicas: 5",
			].join("\n") + "\n",
		);
		const yamlRes = runDataq([
			"query",
			yamlFile,
			"--path",
			"services",
			"--where",
			"replicas >= 4",
			"--format",
			"json",
		]);
		assert.equal(yamlRes.status, 0, yamlRes.stderr);
		const yamlJson = JSON.parse(yamlRes.stdout) as { rows: Array<{ name: string; replicas: number }> };
		assert.deepEqual(yamlJson.rows, [{ name: "gateway", replicas: 5 }]);

		const spillFile = join(dir, "spill.txt");
		writeFileSync(
			spillFile,
			[
				"Created At: 2026-12-06T03:00:00Z",
				"Command exited with code 0.",
				"",
				"Command output:",
				'{"id":1,"status":"ok"}',
				'{"id":2,"status":"err"}',
				'{"id":3,"status":"err"}',
			].join("\n") + "\n",
		);
		const spillRes = runDataq([
			"query",
			spillFile,
			"--group-by",
			"status",
			"--format",
			"json",
		]);
		assert.equal(spillRes.status, 0, spillRes.stderr);
		const spillJson = JSON.parse(spillRes.stdout) as {
			rows: Array<{ key: string; count: number; percent: number }>;
		};
		assert.equal(spillJson.rows[0].key, "err");
		assert.equal(spillJson.rows[0].count, 2);
	});
});

test("query --unwrap supports [] array traversal from outline unwrap_candidates without mutating shared data", () => {
	withTempDir((dir) => {
		const nestedFile = join(dir, "nested-hits.json");
		writeFileSync(
			nestedFile,
			JSON.stringify({
				data: {
					hits: [
						{ id: 1, payload: JSON.stringify({ code: 500, service: "auth" }) },
						{ id: 2, payload: "{corrupt" },
						{ id: 3, payload: JSON.stringify({ code: 200, service: "api" }) },
					],
				},
			}),
		);

		// 1. outline reports data.hits[].payload as unwrap candidate
		const outlineRes = runDataq(["outline", nestedFile, "--format", "json"]);
		assert.equal(outlineRes.status, 0, outlineRes.stderr);
		const outlineJson = JSON.parse(outlineRes.stdout) as { unwrapCandidates: string[] };
		assert.ok(outlineJson.unwrapCandidates.includes("data.hits[].payload"));

		// 2. Feeding outline's unwrap_candidates path directly into `query --unwrap` works
		const unwrapRes = runDataq([
			"query",
			nestedFile,
			"--unwrap",
			"data.hits[].payload",
			"--format",
			"json",
		]);
		assert.equal(unwrapRes.status, 0, unwrapRes.stderr);
		const unwrapJson = JSON.parse(unwrapRes.stdout) as {
			unwrap_skipped: number;
			rows: Array<{ data: { hits: Array<{ id: number; payload: unknown }> } }>;
		};
		assert.equal(unwrapJson.unwrap_skipped, 1);
		assert.deepEqual(unwrapJson.rows[0].data.hits[0].payload, { code: 500, service: "auth" });
		assert.equal(unwrapJson.rows[0].data.hits[1].payload, "{corrupt");
		assert.deepEqual(unwrapJson.rows[0].data.hits[2].payload, { code: 200, service: "api" });

		// 3. Combining --unwrap with wildcard --where on the unwrapped array works
		const filteredRes = runDataq([
			"query",
			nestedFile,
			"--unwrap",
			"data.hits[].payload",
			"--where",
			"data.hits[].payload.code = 500",
			"--format",
			"json",
		]);
		assert.equal(filteredRes.status, 0, filteredRes.stderr);
		assert.equal((JSON.parse(filteredRes.stdout) as { total: number }).total, 1);

		// 4. --path data.hits followed by --unwrap payload still works
		const pathUnwrapRes = runDataq([
			"query",
			nestedFile,
			"--path",
			"data.hits",
			"--unwrap",
			"payload",
			"--where",
			"payload.code = 500",
			"--format",
			"json",
		]);
		assert.equal(pathUnwrapRes.status, 0, pathUnwrapRes.stderr);
		const pathUnwrapJson = JSON.parse(pathUnwrapRes.stdout) as {
			unwrap_skipped: number;
			rows: Array<{ id: number }>;
		};
		assert.equal(pathUnwrapJson.unwrap_skipped, 1);
		assert.deepEqual(pathUnwrapJson.rows.map((r) => r.id), [1]);
	});
});

test("query --where handles quoted literals, consistent numeric/string comparisons, and wildcard array fields across all operators", () => {
	withTempDir((dir) => {
		// 1. Quoted string literals vs unquoted numeric literals & consistent = vs >=/<=
		const typedFile = join(dir, "typed.json");
		writeFileSync(
			typedFile,
			JSON.stringify([
				{ id: 1, n: 404, v: 42, ts: "2026-12-01" },
				{ id: 2, n: "404", v: "42.0", ts: "2025-12-01" },
				{ id: 3, n: 200, v: 41, ts: "2026-01-01" },
			]),
		);

		const quotedEq = runDataq(["query", typedFile, "--where", 'n = "404"', "--format", "json"]);
		assert.equal(quotedEq.status, 0, quotedEq.stderr);
		assert.deepEqual(
			(JSON.parse(quotedEq.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[2],
		);

		const unquotedEq = runDataq(["query", typedFile, "--where", "n = 404", "--format", "json"]);
		assert.equal(unquotedEq.status, 0, unquotedEq.stderr);
		assert.deepEqual(
			(JSON.parse(unquotedEq.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[1, 2],
		);

		const quotedOrderOnNum = runDataq(["query", typedFile, "--where", 'n >= "400"', "--format", "json"]);
		assert.equal(quotedOrderOnNum.status, 0, quotedOrderOnNum.stderr);
		assert.deepEqual(
			(JSON.parse(quotedOrderOnNum.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[2],
		);

		// String "42.0" must NOT satisfy both >= 42 and <= 42 while failing = 42
		const vEq = runDataq(["query", typedFile, "--where", "v = 42", "--format", "json"]);
		const vGeLe = runDataq([
			"query",
			typedFile,
			"--where",
			"v >= 42",
			"--where",
			"v <= 42",
			"--format",
			"json",
		]);
		assert.equal(vEq.status, 0, vEq.stderr);
		assert.equal(vGeLe.status, 0, vGeLe.stderr);
		assert.deepEqual(
			(JSON.parse(vEq.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[1],
		);
		assert.deepEqual(
			(JSON.parse(vGeLe.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[1],
		);

		// Date string compared against unquoted 2026 behaves consistently as string comparison
		const tsGe = runDataq(["query", typedFile, "--where", "ts >= 2026", "--format", "json"]);
		assert.equal(tsGe.status, 0, tsGe.stderr);
		assert.deepEqual(
			(JSON.parse(tsGe.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[1, 3],
		);

		// 2. Wildcard array fields across all 10 operators
		const wildcardFile = join(dir, "wildcard.json");
		writeFileSync(
			wildcardFile,
			JSON.stringify([
				{
					id: 1,
					items: [
						{ s: "ok", n: 10, msg: "healthy", err: null },
						{ s: "err", n: 50, msg: "upstream timeout", err: "ECONN" },
					],
				},
				{
					id: 2,
					items: [
						{ s: "ok", n: 20, msg: "all good", err: "" },
						{ s: "warn", n: 30, msg: "slow query", err: null },
					],
				},
				{
					id: 3,
					items: [],
				},
			]),
		);

		const wildcardCases: Array<{ expr: string; expectedIds: number[] }> = [
			{ expr: "items[].s = err", expectedIds: [1] },
			{ expr: "items[].s != err", expectedIds: [2, 3] },
			{ expr: "items[].n > 30", expectedIds: [1] },
			{ expr: "items[].n >= 30", expectedIds: [1, 2] },
			{ expr: "items[].n < 15", expectedIds: [1] },
			{ expr: "items[].n <= 20", expectedIds: [1, 2] },
			{ expr: "items[].msg ~ ^upstream", expectedIds: [1] },
			{ expr: "items[].msg contains slow", expectedIds: [2] },
			{ expr: "items[].err exists", expectedIds: [1, 2] },
			{ expr: "items[].err exists false", expectedIds: [3] },
			{ expr: "items[].err empty", expectedIds: [2, 3] },
			{ expr: "items[].err empty false", expectedIds: [1] },
		];

		for (const tc of wildcardCases) {
			const res = runDataq(["query", wildcardFile, "--where", tc.expr, "--format", "json"]);
			assert.equal(res.status, 0, `${tc.expr}: ${res.stderr}`);
			const parsed = JSON.parse(res.stdout) as { rows: Array<{ id: number }> };
			assert.deepEqual(
				parsed.rows.map((r) => r.id),
				tc.expectedIds,
				`wildcard --where "${tc.expr}"`,
			);
		}
	});
});

test("query safely handles prototype keys, tight-budget batch JSON/JSONL, --batch-file 2 MB cap, and offset preservation", () => {
	withTempDir((dir) => {
		// 1. Prototype keys (toString, constructor, __proto__) never crash table/select/where
		const protoFile = join(dir, "proto.json");
		writeFileSync(
			protoFile,
			'[{"id":1,"toString":"custom-str","constructor":"custom-ctor","__proto__":{"k":1},"note":"a\\nb"},{"id":2,"note":null}]',
		);

		const protoTable = runDataq(["query", protoFile, "--format", "table"]);
		assert.equal(protoTable.status, 0, protoTable.stderr);
		assert.match(protoTable.stdout, /custom-str/);
		assert.match(protoTable.stdout, /custom-ctor/);
		assert.match(protoTable.stdout, /a\\nb/);
		assert.match(protoTable.stdout, /\|\s*null\s*\|/);

		const protoSelect = runDataq([
			"query",
			protoFile,
			"--select",
			"id,toString,constructor,__proto__",
			"--format",
			"json",
		]);
		assert.equal(protoSelect.status, 0, protoSelect.stderr);
		const protoRows = (JSON.parse(protoSelect.stdout) as { rows: Array<Record<string, unknown>> }).rows;
		assert.equal(protoRows[0].toString, "custom-str");
		assert.equal(protoRows[0].constructor, "custom-ctor");
		assert.equal(Object.hasOwn(protoRows[0], "__proto__"), true);
		assert.equal(Object.hasOwn(protoRows[1], "toString"), false);

		const protoWhere = runDataq(["query", protoFile, "--where", "toString exists", "--format", "json"]);
		assert.equal(protoWhere.status, 0, protoWhere.stderr);
		assert.deepEqual(
			(JSON.parse(protoWhere.stdout) as { rows: Array<{ id: number }> }).rows.map((r) => r.id),
			[1],
		);

		// 2. Tight-budget --batch --format json keeps fitting entries (no empty wipeout) and JSONL emits trailing _truncated
		const rowsFile = join(dir, "rows.json");
		writeFileSync(
			rowsFile,
			JSON.stringify(
				Array.from({ length: 30 }, (_, i) => ({
					id: i + 1,
					kind: `k${(i % 5) + 1}`,
					msg: `payload-message-${i + 1}-${"x".repeat(40)}`,
				})),
			),
		);
		const fiveQueries = Array.from({ length: 5 }, (_, i) => ({
			name: `q${i + 1}`,
			where: [`kind = k${i + 1}`],
			limit: 5,
		}));

		const tightBatchJson = runDataq([
			"query",
			rowsFile,
			"--batch",
			JSON.stringify(fiveQueries),
			"--format",
			"json",
			"--max-bytes",
			"350",
		]);
		assert.equal(tightBatchJson.status, 0, tightBatchJson.stderr);
		assert.ok(Buffer.byteLength(tightBatchJson.stdout, "utf8") <= 350);
		const parsedTightBatch = JSON.parse(tightBatchJson.stdout) as {
			batch: Array<{ name: string; ok: boolean }>;
			truncated?: boolean;
			omittedQueries?: number;
		};
		assert.equal(parsedTightBatch.truncated, true);
		assert.ok(parsedTightBatch.batch.length > 0, "tight batch JSON must keep entries that fit");
		assert.ok(parsedTightBatch.batch.length < 5);
		assert.equal(parsedTightBatch.batch[0].name, "q1");

		const tightBatchJsonl = runDataq([
			"query",
			rowsFile,
			"--batch",
			JSON.stringify(fiveQueries),
			"--format",
			"jsonl",
			"--max-bytes",
			"350",
		]);
		assert.equal(tightBatchJsonl.status, 0, tightBatchJsonl.stderr);
		assert.ok(Buffer.byteLength(tightBatchJsonl.stdout, "utf8") <= 350);
		const tightJsonlLines = tightBatchJsonl.stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { _truncated?: boolean; omittedQueries?: number; name?: string });
		assert.ok(tightJsonlLines.length >= 2, "tight batch JSONL must keep entries plus metadata line");
		assert.equal(tightJsonlLines.at(-1)?._truncated, true);
		assert.ok((tightJsonlLines.at(-1)?.omittedQueries ?? 0) > 0);

		// Subquery truncation in --batch --format jsonl emits trailing _truncated line within maxBytes
		const subTruncJsonl = runDataq([
			"query",
			rowsFile,
			"--batch",
			JSON.stringify([{ name: "capped", limit: 2 }]),
			"--format",
			"jsonl",
		]);
		assert.equal(subTruncJsonl.status, 0, subTruncJsonl.stderr);
		const subTruncLines = subTruncJsonl.stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { _truncated?: boolean; truncatedQueries?: number });
		assert.equal(subTruncLines.at(-1)?._truncated, true);
		assert.equal(subTruncLines.at(-1)?.truncatedQueries, 1);

		// 3. --batch-file enforces 2 MB size cap
		const hugeBatchFile = join(dir, "huge-batch.json");
		writeFileSync(hugeBatchFile, "");
		truncateSync(hugeBatchFile, 2 * 1024 * 1024 + 1024);
		const hugeBatchRes = runDataq(["query", rowsFile, "--batch-file", hugeBatchFile]);
		assert.equal(hugeBatchRes.status, 1);
		assert.equal(hugeBatchRes.stdout, "");
		assert.equal(parseStderrError(hugeBatchRes).code, "INPUT_TOO_LARGE");

		// 4. Minimal truncated JSON response preserves offset and computes truncated = total - offset
		const minOffsetJson = runDataq([
			"query",
			rowsFile,
			"--offset",
			"10",
			"--limit",
			"5",
			"--format",
			"json",
			"--max-bytes",
			"90",
		]);
		assert.equal(minOffsetJson.status, 0, minOffsetJson.stderr);
		assert.ok(Buffer.byteLength(minOffsetJson.stdout, "utf8") <= 90);
		const parsedMinOffset = JSON.parse(minOffsetJson.stdout) as {
			total: number;
			returned: number;
			truncated: number;
			offset?: number;
			rows: unknown[];
		};
		assert.equal(parsedMinOffset.total, 30);
		assert.equal(parsedMinOffset.returned, 0);
		assert.equal(parsedMinOffset.offset, 10);
		assert.equal(parsedMinOffset.truncated, 20);
		assert.deepEqual(parsedMinOffset.rows, []);
	});
});
