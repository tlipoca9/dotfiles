import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runDataQuery } from "../../home/dot_local/lib/exact_toolbox-mcp/data-query/engine.ts";
import { validateReadOnlySql } from "../../home/dot_local/lib/exact_toolbox-mcp/data-query/sql-guard.ts";
import {
	extractOutlineFromSource,
	outlineFiles,
} from "../../home/dot_local/lib/exact_toolbox-mcp/outline.ts";
import {
	runBatchSearch,
	scoreFuzzyPath,
	validateReadOnlyGitArgs,
} from "../../home/dot_local/lib/exact_toolbox-mcp/search.ts";
import { runShellBatch } from "../../home/dot_local/lib/exact_toolbox-mcp/shell-batch.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const LIB_DIR = path.join(REPO_ROOT, "home/dot_local/lib/exact_toolbox-mcp");
const MAIN_PATH = path.join(LIB_DIR, "main.ts");
const LAUNCHER_PATH = path.join(REPO_ROOT, "home/dot_local/bin/executable_toolbox-mcp");

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(path.join(os.tmpdir(), "toolbox-mcp-test-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("fast_search fuzzy ranking, git read-only guard, and batched disk execution", async () => {
	assert.ok(
		scoreFuzzyPath("src/server/router.ts", ["router"]) >
			scoreFuzzyPath("src/router/index.ts", ["router"]),
	);
	assert.equal(validateReadOnlyGitArgs("log -n 5 --oneline").ok, true);
	assert.equal(validateReadOnlyGitArgs("status --short").ok, true);
	assert.equal(validateReadOnlyGitArgs("branch -D main").ok, false);
	assert.equal(validateReadOnlyGitArgs("checkout main").ok, false);

	await withTempDir(async (dir) => {
		await mkdir(path.join(dir, "src"), { recursive: true });
		await writeFile(
			path.join(dir, "src/example.ts"),
			"export interface Widget { id: string }\nexport async function buildWidget() { return 42; }\n",
			"utf8",
		);
		const res = await runBatchSearch(
			[
				{ kind: "files", query: "example" },
				{ kind: "grep", query: "buildWidget" },
			],
			dir,
		);
		assert.equal(
			res.outcomes.every((o) => o.ok),
			true,
		);
		assert.match(res.text, /src\/example\.ts/);
		assert.match(res.text, /buildWidget/);
	});
});

test("fast_outline extracts TS, Go, Python, and Markdown symbols with 1-based line numbers", async () => {
	const ts = extractOutlineFromSource(
		"demo.ts",
		"export interface Foo {}\nexport async function bar(x: number) {}\n",
	);
	assert.deepEqual(ts, [
		{ line: 1, kind: "interface", label: "Foo" },
		{ line: 2, kind: "function", label: "bar" },
	]);

	const md = extractOutlineFromSource("README.md", "# Title\n```md\n# NotAHeading\n```\n## Section\n");
	assert.deepEqual(md, [
		{ line: 1, kind: "h1", label: "Title" },
		{ line: 5, kind: "h2", label: "Section" },
	]);

	await withTempDir(async (dir) => {
		await writeFile(
			path.join(dir, "mod.py"),
			"class Service:\n    def run(self):\n        pass\n",
			"utf8",
		);
		const out = await outlineFiles(["mod.py"], dir);
		assert.match(out, /L1 \[class\] Service/);
		assert.match(out, /L2 \[method\] run/);
	});
});

test("shell_batch runs independent commands concurrently with compact success and full failure output", async () => {
	await withTempDir(async (dir) => {
		const ok = await runShellBatch(
			[
				{ label: "one", command: "printf 'a\\nb\\nc\\nd\\ne\\nf\\n'" },
				{ label: "two", command: "echo ok-two" },
			],
			{ cwd: dir },
		);
		assert.equal(ok.anyFailed, false);
		assert.match(ok.text, /\[one\] OK/);
		assert.match(ok.text, /1 earlier lines omitted/);
		assert.match(ok.text, /\[two\] OK/);

		const fail = await runShellBatch(
			[
				{ label: "good", command: "echo ok" },
				{ label: "bad", command: "echo boom >&2; exit 2" },
			],
			{ cwd: dir },
		);
		assert.equal(fail.anyFailed, true);
		assert.match(fail.text, /\[bad\] FAIL \(exit 2\)/);
		assert.match(fail.text, /boom/);
	});
});

test("data_query enforces read-only SQL, queries CSV/YAML/JSONL, and writes full outputPath", async () => {
	assert.throws(() => validateReadOnlySql("DELETE FROM t"), /read-only/);
	assert.throws(() => validateReadOnlySql("SELECT 1; DROP TABLE t"), /Multiple SQL/);
	assert.throws(() => validateReadOnlySql(".shell echo pwned"), /dot-commands/);

	await withTempDir(async (dir) => {
		await writeFile(path.join(dir, "sales.csv"), "region,amount\nwest,10\neast,25\nwest,15\n", "utf8");
		await writeFile(
			path.join(dir, "items.yaml"),
			"name: alpha\nscore: 3\n---\nname: beta\nscore: 7\n",
			"utf8",
		);
		const outCsv = path.join(dir, "out/summary.csv");

		const explore = await runDataQuery({
			sources: { sales: "sales.csv", items: "items.yaml" },
			cwd: dir,
		});
		assert.equal(explore.ok, true, explore.text);
		assert.match(explore.text, /### sales \[csv: sales\.csv \| 3 rows\]/);
		assert.match(explore.text, /### items \[yaml: items\.yaml \| 2 rows\]/);

		const exported = await runDataQuery({
			sources: { sales: "sales.csv" },
			sql: "SELECT region, SUM(amount) AS total FROM sales GROUP BY region ORDER BY total DESC, region ASC",
			outputPath: outCsv,
			cwd: dir,
		});
		assert.equal(exported.ok, true, exported.text);
		assert.equal(exported.writtenRows, 2);
		const csvDisk = await readFile(outCsv, "utf8");
		assert.equal(csvDisk, "region,total\neast,25\nwest,25\n");

		const yamlQuery = await runDataQuery({
			sources: { items: "items.yaml" },
			sql: "SELECT name, score FROM items ORDER BY score DESC",
			cwd: dir,
		});
		assert.equal(yamlQuery.ok, true, yamlQuery.text);
		assert.match(yamlQuery.text, /beta,7/);
		assert.match(yamlQuery.text, /alpha,3/);
	});
});

test("toolbox-mcp stdio JSON-RPC exposes all 4 tools and resolves workspace via MCP roots/list", async () => {
	await withTempDir(async (dir) => {
		await writeFile(
			path.join(dir, "hello.ts"),
			"export function greetUser() { return 'hi'; }\n",
			"utf8",
		);

		const child = spawn(process.execPath, [MAIN_PATH], {
			cwd: os.tmpdir(),
			stdio: ["pipe", "pipe", "pipe"],
		});

		const responses = new Map<number | string, Record<string, unknown>>();
		const waiters = new Map<number | string, (msg: Record<string, unknown>) => void>();
		let buf = "";
		let stderr = "";

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buf += chunk;
			while (true) {
				const idx = buf.indexOf("\n");
				if (idx === -1) break;
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (!line) continue;
				const msg = JSON.parse(line) as Record<string, unknown>;
				if (msg.method === "roots/list" && msg.id !== undefined) {
					child.stdin.write(
						`${JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { roots: [{ uri: pathToFileURL(dir).href, name: "test-ws" }] },
						})}\n`,
					);
					continue;
				}
				if (msg.id !== undefined) {
					const key = msg.id as number | string;
					const waiter = waiters.get(key);
					if (waiter) {
						waiters.delete(key);
						waiter(msg);
					} else {
						responses.set(key, msg);
					}
				}
			}
		});

		const rpc = (id: number, method: string, params: Record<string, unknown>) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`RPC ${method} timed out`)), 10_000);
				waiters.set(id, (msg) => {
					clearTimeout(timer);
					resolve(msg);
				});
				child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});

		try {
			const init = await rpc(1, "initialize", {
				protocolVersion: "2025-03-26",
				capabilities: { roots: { listChanged: true } },
				clientInfo: { name: "test", version: "0.1" },
			});
			assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "toolbox");

			const list = await rpc(2, "tools/list", {});
			const toolNames = (list.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
			assert.deepEqual(toolNames, ["fast_search", "fast_outline", "data_query", "shell_batch"]);

			// Call fast_outline with a relative path; server must resolve it via roots/list (not os.tmpdir()).
			const call = await rpc(3, "tools/call", {
				name: "fast_outline",
				arguments: { paths: ["hello.ts"] },
			});
			const callRes = call.result as { isError?: boolean; content: Array<{ text: string }> };
			assert.equal(Boolean(callRes.isError), false);
			assert.match(callRes.content[0].text, /L1 \[function\] greetUser/);
		} finally {
			child.stdin.end();
			await new Promise<void>((resolve) => {
				child.once("close", () => resolve());
				setTimeout(() => {
					child.kill("SIGKILL");
					resolve();
				}, 2000).unref();
			});
		}
		assert.equal(stderr, "");
	});
});

test("POSIX launcher executes deployed ~/.local/lib/toolbox-mcp/main.ts cleanly with minimal PATH", async () => {
	await withTempDir(async (fakeHome) => {
		await mkdir(path.join(fakeHome, ".local/lib"), { recursive: true });
		await cp(LIB_DIR, path.join(fakeHome, ".local/lib/toolbox-mcp"), { recursive: true });

		const child = spawn(LAUNCHER_PATH, [], {
			cwd: os.tmpdir(),
			env: {
				HOME: fakeHome,
				PATH: "/usr/bin:/bin",
			},
			stdio: ["pipe", "pipe", "pipe"],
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

		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0.1" } },
			})}\n`,
		);
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
		child.stdin.end();

		const exitCode = await new Promise<number | null>((resolve, reject) => {
			child.on("error", reject);
			child.once("close", (code) => resolve(code));
		});

		assert.equal(exitCode, 0, `launcher stderr: ${stderr}`);
		assert.equal(stderr, "");

		const frames = stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
		assert.equal(frames.length, 2);
		assert.equal((frames[0].result.serverInfo as { name: string }).name, "toolbox");
		assert.deepEqual(
			(frames[1].result.tools as Array<{ name: string }>).map((t) => t.name),
			["fast_search", "fast_outline", "data_query", "shell_batch"],
		);
	});
});
