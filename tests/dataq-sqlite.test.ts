import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	parseStderrError,
	runDataq,
	withTempDir as withBaseTempDir,
} from "./helpers/dataq-test-helpers.ts";

function withTempDir(fn: (dir: string) => void): void {
	withBaseTempDir(fn, "dataq-sqlite-test-");
}

function createFixtureDb(dir: string, filename = "app.db"): string {
	const dbPath = join(dir, filename);
	const db = new DatabaseSync(dbPath);
	db.exec(`
		CREATE TABLE users (
			id INTEGER PRIMARY KEY,
			email TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'member',
			bio TEXT
		);
		CREATE INDEX idx_users_role ON users(role);
		INSERT INTO users (id, email, role, bio) VALUES
			(1, 'alice@example.com', 'admin', 'lead engineer'),
			(2, 'bob@example.com', 'member', 'ops specialist'),
			(3, 'carol@example.com', 'member', NULL);

		CREATE TABLE memberships (
			org_id INTEGER NOT NULL,
			user_id INTEGER NOT NULL,
			granted_at TEXT,
			PRIMARY KEY (org_id, user_id)
		);
		INSERT INTO memberships (org_id, user_id, granted_at) VALUES
			(10, 1, '2026-01-01'),
			(10, 2, '2026-01-02');
	`);
	db.close();
	return dbPath;
}

test("sqlite CLI help, option validation, URI rejection, and missing/invalid files without creating DB", () => {
	withTempDir((dir) => {
		const help = runDataq(["sqlite", "--help"]);
		assert.equal(help.error, undefined);
		assert.equal(help.status, 0, help.stderr);
		assert.equal(help.stderr, "");
		assert.match(help.stdout, /dataq sqlite/);
		assert.match(help.stdout, /--sql/);
		assert.match(help.stdout, /--limit/);
		assert.match(help.stdout, /--format/);

		const existingDb = createFixtureDb(dir);
		const beforeBytes = readFileSync(existingDb);
		const missingDb = join(dir, "does-not-exist.db");
		const uriNewDb = join(dir, "should-not-create.db");
		const notADb = join(dir, "plain.txt");
		writeFileSync(notADb, "just plain text, not sqlite\n");

		const cases: Array<{
			name: string;
			args: string[];
			expectedCode: string;
			expectedStatus: number;
		}> = [
			{
				name: "missing db path",
				args: ["sqlite"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "extra positional arg",
				args: ["sqlite", existingDb, "extra"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects stdin dash",
				args: ["sqlite", "-"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects :memory:",
				args: ["sqlite", ":memory:"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects --eval",
				args: ["sqlite", existingDb, "--eval", "1+1"],
				expectedCode: "UNSUPPORTED_OPTION",
				expectedStatus: 2,
			},
			{
				name: "rejects unknown flag",
				args: ["sqlite", existingDb, "--bogus", "1"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects --limit 0",
				args: ["sqlite", existingDb, "--sql", "SELECT 1", "--limit", "0"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects --limit > 500",
				args: ["sqlite", existingDb, "--sql", "SELECT 1", "--limit", "501"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects invalid --format",
				args: ["sqlite", existingDb, "--format", "csv"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects URI write mode on new path without creating file",
				args: ["sqlite", `file:${uriNewDb}?mode=rwc`],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "rejects URI write mode on existing path",
				args: ["sqlite", `file:${existingDb}?mode=rwc`, "--sql", "SELECT 1"],
				expectedCode: "INVALID_ARGUMENT",
				expectedStatus: 2,
			},
			{
				name: "missing db returns FILE_NOT_FOUND without creating file",
				args: ["sqlite", missingDb],
				expectedCode: "FILE_NOT_FOUND",
				expectedStatus: 1,
			},
			{
				name: "missing db with --sql returns FILE_NOT_FOUND without creating file",
				args: ["sqlite", missingDb, "--sql", "SELECT 1"],
				expectedCode: "FILE_NOT_FOUND",
				expectedStatus: 1,
			},
			{
				name: "directory path returns INVALID_INPUT",
				args: ["sqlite", dir],
				expectedCode: "INVALID_INPUT",
				expectedStatus: 1,
			},
			{
				name: "non-sqlite file returns INVALID_SQLITE_DB",
				args: ["sqlite", notADb],
				expectedCode: "INVALID_SQLITE_DB",
				expectedStatus: 1,
			},
		];

		for (const tc of cases) {
			const res = runDataq(tc.args);
			assert.equal(res.status, tc.expectedStatus, `${tc.name}: unexpected exit code (stderr=${res.stderr})`);
			assert.equal(res.stdout, "", `${tc.name}: stdout must be empty on error`);
			const err = parseStderrError(res);
			assert.equal(err.code, tc.expectedCode, `${tc.name}: unexpected error code`);
			assert.ok(err.message.length > 0, `${tc.name}: message must be non-empty`);
		}

		assert.equal(existsSync(missingDb), false, "missing DB must never be created");
		assert.equal(existsSync(uriNewDb), false, "URI-targeted DB must never be created");
		assert.deepEqual(readFileSync(existingDb), beforeBytes, "existing DB must remain byte-for-byte unchanged");
	});
});

test("sqlite without --sql lists user tables, row counts, and column definitions across table/json/jsonl formats and byte budgets", () => {
	withTempDir((dir) => {
		const dbPath = join(dir, "schema.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE audit_logs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				action TEXT NOT NULL,
				detail TEXT DEFAULT ''
			);
			INSERT INTO audit_logs (action, detail) VALUES ('login', 'ok'), ('logout', 'ok');

			CREATE TABLE memberships (
				org_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				role TEXT NOT NULL DEFAULT 'member',
				PRIMARY KEY (org_id, user_id)
			);
			INSERT INTO memberships (org_id, user_id, role) VALUES (1, 10, 'owner');

			CREATE TABLE "special ""table""" (
				k TEXT PRIMARY KEY,
				v BLOB
			);
		`);
		db.close();

		// 1. Default --format table
		const tableRes = runDataq(["sqlite", dbPath]);
		assert.equal(tableRes.status, 0, tableRes.stderr);
		assert.equal(tableRes.stderr, "");
		assert.ok(Buffer.byteLength(tableRes.stdout, "utf8") <= 4096);
		// Must list all 3 user tables and exclude sqlite_sequence
		assert.match(tableRes.stdout, /audit_logs/);
		assert.match(tableRes.stdout, /memberships/);
		assert.match(tableRes.stdout, /special "table"/);
		assert.doesNotMatch(tableRes.stdout, /sqlite_sequence/);
		// Row counts & column metadata (types, PK, NOT NULL)
		assert.match(tableRes.stdout, /\|\s*audit_logs\s*\|\s*2\s*\|/);
		assert.match(tableRes.stdout, /\|\s*memberships\s*\|\s*1\s*\|/);
		assert.match(tableRes.stdout, /\|\s*special "table"\s*\|\s*0\s*\|/);
		assert.match(tableRes.stdout, /id INTEGER PK/);
		assert.match(tableRes.stdout, /action TEXT NOT NULL/);
		assert.match(tableRes.stdout, /org_id INTEGER PK\(1\) NOT NULL/);
		assert.match(tableRes.stdout, /user_id INTEGER PK\(2\) NOT NULL/);

		// 2. --format json
		const jsonRes = runDataq(["sqlite", dbPath, "--format", "json"]);
		assert.equal(jsonRes.status, 0, jsonRes.stderr);
		const parsed = JSON.parse(jsonRes.stdout) as {
			mode: string;
			tableCount: number;
			truncated: boolean;
			tables: Array<{
				name: string;
				rowCount: number;
				columns: Array<{
					name: string;
					type: string;
					pk: number;
					notnull: boolean;
					default: string | null;
				}>;
			}>;
		};
		assert.equal(parsed.mode, "schema");
		assert.equal(parsed.tableCount, 3);
		assert.equal(parsed.truncated, false);
		assert.deepEqual(
			parsed.tables.map((t) => t.name),
			["audit_logs", "memberships", 'special "table"'],
		);
		const audit = parsed.tables[0];
		assert.equal(audit.rowCount, 2);
		assert.deepEqual(
			audit.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk, notnull: c.notnull })),
			[
				{ name: "id", type: "INTEGER", pk: 1, notnull: false },
				{ name: "action", type: "TEXT", pk: 0, notnull: true },
				{ name: "detail", type: "TEXT", pk: 0, notnull: false },
			],
		);
		const mem = parsed.tables[1];
		assert.equal(mem.rowCount, 1);
		assert.equal(mem.columns[0].pk, 1);
		assert.equal(mem.columns[1].pk, 2);

		// 3. --format jsonl
		const jsonlRes = runDataq(["sqlite", dbPath, "--format", "jsonl"]);
		assert.equal(jsonlRes.status, 0, jsonlRes.stderr);
		const jsonlLines = jsonlRes.stdout.trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(jsonlLines.length, 3);
		assert.equal(jsonlLines[0].name, "audit_logs");
		assert.equal(jsonlLines[0].rowCount, 2);
		assert.equal(jsonlLines[2].name, 'special "table"');

		// 4. Empty DB (0 user tables)
		const emptyDbPath = join(dir, "empty.db");
		writeFileSync(emptyDbPath, "");
		const emptyTable = runDataq(["sqlite", emptyDbPath]);
		assert.equal(emptyTable.status, 0, emptyTable.stderr);
		assert.match(emptyTable.stdout, /tables:\s*0/);
		const emptyJson = runDataq(["sqlite", emptyDbPath, "--format", "json"]);
		assert.equal(emptyJson.status, 0, emptyJson.stderr);
		const parsedEmpty = JSON.parse(emptyJson.stdout) as { tableCount: number; tables: unknown[] };
		assert.equal(parsedEmpty.tableCount, 0);
		assert.deepEqual(parsedEmpty.tables, []);

		// 5. Many tables respecting --max-bytes budget across table, json, jsonl
		const manyDbPath = join(dir, "many.db");
		const manyDb = new DatabaseSync(manyDbPath);
		for (let i = 1; i <= 40; i += 1) {
			const name = `table_${String(i).padStart(2, "0")}`;
			manyDb.exec(
				`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, col_alpha TEXT NOT NULL, col_beta INTEGER DEFAULT 0, col_gamma TEXT);`,
			);
		}
		manyDb.close();

		const manyTable = runDataq(["sqlite", manyDbPath, "--max-bytes", "900"]);
		assert.equal(manyTable.status, 0, manyTable.stderr);
		assert.ok(Buffer.byteLength(manyTable.stdout, "utf8") <= 900);
		assert.match(manyTable.stdout, /truncated/i);

		const manyJson = runDataq(["sqlite", manyDbPath, "--format", "json", "--max-bytes", "900"]);
		assert.equal(manyJson.status, 0, manyJson.stderr);
		assert.ok(Buffer.byteLength(manyJson.stdout, "utf8") <= 900);
		const parsedManyJson = JSON.parse(manyJson.stdout) as {
			truncated: boolean;
			truncatedTables: number;
			tables: unknown[];
		};
		assert.equal(parsedManyJson.truncated, true);
		assert.ok(parsedManyJson.truncatedTables > 0);
		assert.ok(parsedManyJson.tables.length < 40);

		const manyJsonl = runDataq(["sqlite", manyDbPath, "--format", "jsonl", "--max-bytes", "900"]);
		assert.equal(manyJsonl.status, 0, manyJsonl.stderr);
		assert.ok(Buffer.byteLength(manyJsonl.stdout, "utf8") <= 900);
		const manyJsonlParsed = manyJsonl.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { _truncated?: boolean });
		assert.equal(manyJsonlParsed.at(-1)?._truncated, true);
	});
});

test("sqlite --sql allows read-only SELECT/WITH/EXPLAIN/PRAGMA, blocks multi-statements and writes, and keeps DB byte-for-byte immutable", () => {
	withTempDir((dir) => {
		const dbPath = createFixtureDb(dir, "guard.db");
		const beforeBytes = readFileSync(dbPath);
		const attachTarget = join(dir, "attached-should-not-exist.db");

		// 1. Allowed read-only queries (table-driven)
		const allowedCases: Array<{
			name: string;
			sql: string;
			check: (parsed: {
				mode: string;
				columns: string[];
				rows: Array<Record<string, unknown>>;
			}) => void;
		}> = [
			{
				name: "plain SELECT with leading whitespace and comments and trailing semicolon",
				sql: "  -- fetch admins\n  /* block comment */\n  SELECT id, email FROM users WHERE role = 'admin'; -- done",
				check: (res) => {
					assert.equal(res.rows.length, 1);
					assert.deepEqual(res.rows[0], { id: 1, email: "alice@example.com" });
				},
			},
			{
				name: "semicolons inside strings, escaped quotes, quoted identifiers, and comments",
				sql: "SELECT /* ; */ 'a; DROP TABLE users' AS \"x;y\", 'it''s; fine' AS msg; -- ;",
				check: (res) => {
					assert.equal(res.rows.length, 1);
					assert.equal(res.rows[0]["x;y"], "a; DROP TABLE users");
					assert.equal(res.rows[0].msg, "it's; fine");
				},
			},
			{
				name: "SELECT using scalar REPLACE() function is allowed",
				sql: "SELECT REPLACE(email, 'example.com', 'corp.local') AS rewritten FROM users WHERE id = 1",
				check: (res) => {
					assert.equal(res.rows.length, 1);
					assert.equal(res.rows[0].rewritten, "alice@corp.local");
				},
			},
			{
				name: "WITH CTE SELECT",
				sql: "WITH members AS (SELECT id, email FROM users WHERE role = 'member') SELECT id, email FROM members ORDER BY id",
				check: (res) => {
					assert.equal(res.rows.length, 2);
					assert.equal(res.rows[0].email, "bob@example.com");
					assert.equal(res.rows[1].email, "carol@example.com");
				},
			},
			{
				name: "WITH RECURSIVE CTE SELECT",
				sql: "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 4) SELECT n FROM seq",
				check: (res) => {
					assert.deepEqual(
						res.rows.map((r) => r.n),
						[1, 2, 3, 4],
					);
				},
			},
			{
				name: "EXPLAIN SELECT",
				sql: "EXPLAIN SELECT id FROM users",
				check: (res) => {
					assert.ok(res.rows.length > 0);
					assert.ok(res.columns.includes("opcode"));
				},
			},
			{
				name: "EXPLAIN QUERY PLAN SELECT",
				sql: "EXPLAIN QUERY PLAN SELECT * FROM users WHERE role = 'admin'",
				check: (res) => {
					assert.ok(res.rows.length > 0);
					assert.ok(res.columns.includes("detail"));
				},
			},
			{
				name: "PRAGMA table_info(users)",
				sql: "PRAGMA table_info(users)",
				check: (res) => {
					assert.deepEqual(
						res.rows.map((r) => r.name),
						["id", "email", "role", "bio"],
					);
				},
			},
			{
				name: "PRAGMA main.table_info('users')",
				sql: "PRAGMA main.table_info('users')",
				check: (res) => {
					assert.equal(res.rows.length, 4);
				},
			},
			{
				name: "PRAGMA index_list(users)",
				sql: "PRAGMA index_list('users')",
				check: (res) => {
					assert.ok(res.rows.some((r) => r.name === "idx_users_role"));
				},
			},
			{
				name: "PRAGMA table_list",
				sql: "PRAGMA table_list",
				check: (res) => {
					assert.ok(res.rows.some((r) => r.name === "users"));
				},
			},
			{
				name: "PRAGMA table_list('users')",
				sql: "PRAGMA table_list('users')",
				check: (res) => {
					assert.equal(res.rows.length, 1);
					assert.equal(res.rows[0].name, "users");
				},
			},
		];

		for (const tc of allowedCases) {
			const res = runDataq(["sqlite", dbPath, "--sql", tc.sql, "--format", "json"]);
			assert.equal(res.status, 0, `${tc.name}: expected exit 0, stderr=${res.stderr}`);
			assert.equal(res.stderr, "", `${tc.name}: expected empty stderr`);
			const parsed = JSON.parse(res.stdout) as {
				mode: string;
				columns: string[];
				rows: Array<Record<string, unknown>>;
			};
			assert.equal(parsed.mode, "query", `${tc.name}: expected query mode`);
			tc.check(parsed);
		}

		// 2. Blocked multi-statements & read-only violations (table-driven)
		const blockedCases: Array<{ name: string; sql: string; expectedCode: string }> = [
			{ name: "two SELECTs", sql: "SELECT 1; SELECT 2", expectedCode: "MULTI_STATEMENT_BLOCKED" },
			{
				name: "SELECT then DROP",
				sql: "SELECT 1; DROP TABLE users",
				expectedCode: "MULTI_STATEMENT_BLOCKED",
			},
			{
				name: "SELECT then INSERT",
				sql: "SELECT 1; INSERT INTO users (id, email) VALUES (99, 'x@y.z')",
				expectedCode: "MULTI_STATEMENT_BLOCKED",
			},
			{ name: "double trailing semicolon", sql: "SELECT 1;;", expectedCode: "MULTI_STATEMENT_BLOCKED" },
			{ name: "leading semicolon", sql: "; SELECT 1", expectedCode: "MULTI_STATEMENT_BLOCKED" },
			{
				name: "comment between two statements",
				sql: "SELECT 1; /* ok */ DELETE FROM users;",
				expectedCode: "MULTI_STATEMENT_BLOCKED",
			},
			{
				name: "INSERT",
				sql: "INSERT INTO users (id, email) VALUES (99, 'evil@example.com')",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "UPDATE",
				sql: "UPDATE users SET role = 'admin' WHERE id = 2",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{ name: "DELETE", sql: "DELETE FROM users WHERE id = 1", expectedCode: "READ_ONLY_VIOLATION" },
			{
				name: "REPLACE INTO",
				sql: "REPLACE INTO users (id, email) VALUES (1, 'pwn@example.com')",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{ name: "CREATE TABLE", sql: "CREATE TABLE hacked (x INT)", expectedCode: "READ_ONLY_VIOLATION" },
			{ name: "DROP TABLE", sql: "DROP TABLE users", expectedCode: "READ_ONLY_VIOLATION" },
			{
				name: "ALTER TABLE",
				sql: "ALTER TABLE users ADD COLUMN hacked TEXT",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "ATTACH DATABASE",
				sql: `ATTACH DATABASE '${attachTarget}' AS pwn`,
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{ name: "DETACH DATABASE", sql: "DETACH DATABASE main", expectedCode: "READ_ONLY_VIOLATION" },
			{ name: "VACUUM", sql: "VACUUM", expectedCode: "READ_ONLY_VIOLATION" },
			{ name: "REINDEX", sql: "REINDEX", expectedCode: "READ_ONLY_VIOLATION" },
			{ name: "ANALYZE", sql: "ANALYZE", expectedCode: "READ_ONLY_VIOLATION" },
			{ name: "BEGIN", sql: "BEGIN TRANSACTION", expectedCode: "READ_ONLY_VIOLATION" },
			{
				name: "comment disguising INSERT",
				sql: "/* SELECT 1 */ INSERT INTO users (id, email) VALUES (99, 'x@y.z')",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "line comment disguising DROP",
				sql: "-- SELECT 1\nDROP TABLE users",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "WITH CTE followed by INSERT",
				sql: "WITH cte AS (SELECT 1) INSERT INTO users (id, email) VALUES (99, 'cte@example.com')",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "WITH CTE followed by DELETE",
				sql: "WITH cte AS (SELECT 1) DELETE FROM users",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "WITH CTE followed by UPDATE",
				sql: "WITH cte AS (SELECT 1) UPDATE users SET role = 'x'",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "WITH CTE followed by VALUES (not SELECT)",
				sql: "WITH cte AS (SELECT 1) VALUES (1)",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "EXPLAIN INSERT",
				sql: "EXPLAIN INSERT INTO users (id, email) VALUES (99, 'x@y.z')",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "EXPLAIN QUERY PLAN DELETE",
				sql: "EXPLAIN QUERY PLAN DELETE FROM users",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "write PRAGMA journal_mode",
				sql: "PRAGMA journal_mode = WAL",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "write PRAGMA user_version",
				sql: "PRAGMA user_version = 99",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "write PRAGMA writable_schema",
				sql: "PRAGMA writable_schema = ON",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "write PRAGMA foreign_keys",
				sql: "PRAGMA foreign_keys = OFF",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "PRAGMA assignment syntax",
				sql: "PRAGMA table_info = 'users'",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "non-allowlisted PRAGMA quick_check",
				sql: "PRAGMA quick_check",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{
				name: "non-main schema PRAGMA temp.table_list",
				sql: "PRAGMA temp.table_list",
				expectedCode: "READ_ONLY_VIOLATION",
			},
			{ name: "comment-only SQL", sql: "   -- only comment", expectedCode: "INVALID_SQL" },
			{ name: "unterminated string", sql: "SELECT 'unclosed", expectedCode: "INVALID_SQL" },
			{ name: "unterminated block comment", sql: "/* unclosed SELECT 1", expectedCode: "INVALID_SQL" },
			{ name: "nonexistent table error", sql: "SELECT * FROM no_such_table", expectedCode: "SQL_ERROR" },
		];

		for (const tc of blockedCases) {
			const res = runDataq(["sqlite", dbPath, "--sql", tc.sql]);
			assert.notEqual(res.status, 0, `${tc.name}: expected non-zero exit`);
			assert.equal(res.stdout, "", `${tc.name}: stdout must be empty on error`);
			const err = parseStderrError(res);
			assert.equal(err.code, tc.expectedCode, `${tc.name}: got ${err.code} (${err.message})`);
		}

		// Byte-for-byte DB immutability & no side files created
		assert.deepEqual(
			readFileSync(dbPath),
			beforeBytes,
			"database file must be byte-for-byte identical after all blocked queries",
		);
		assert.equal(existsSync(attachTarget), false, "ATTACH target file must never be created");
		assert.equal(existsSync(`${dbPath}-wal`), false, "WAL file must not be created");
		assert.equal(existsSync(`${dbPath}-shm`), false, "SHM file must not be created");
	});
});

test("sqlite --sql injects top-level LIMIT (default 50, --limit up to 500), clips 200-char cells, handles BLOB/BigInt, and enforces 4 KB UTF-8 budget across formats", () => {
	withTempDir((dir) => {
		const dbPath = join(dir, "bulk.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE events (
				id INTEGER PRIMARY KEY,
				big_id INTEGER NOT NULL,
				label TEXT NOT NULL,
				payload TEXT,
				raw BLOB
			);
		`);
		const insert = db.prepare(
			"INSERT INTO events (id, big_id, label, payload, raw) VALUES (?, ?, ?, ?, ?)",
		);
		for (let i = 1; i <= 120; i += 1) {
			const bigVal = i === 1 ? 9007199254740995n : BigInt(i * 10);
			const payload =
				i === 1
					? "A".repeat(320)
					: i === 2
						? "line1\nline2|pipe"
						: i === 3
							? `中文日志内容_${"汉".repeat(120)}`
							: `entry-${i}-${"x".repeat(45)}`;
			const raw = i === 1 ? new Uint8Array([0xde, 0xad, 0xbe, 0xef]) : null;
			insert.run(i, bigVal, `evt-${i}`, payload, raw);
		}
		db.close();

		// 1. Default auto-LIMIT 50 on SELECT without top-level LIMIT (with large max-bytes so byte budget doesn't obscure LIMIT 50)
		const auto50 = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events ORDER BY id",
			"--format",
			"json",
			"--max-bytes",
			"32768",
		]);
		assert.equal(auto50.status, 0, auto50.stderr);
		const parsedAuto50 = JSON.parse(auto50.stdout) as {
			returned: number;
			autoLimit: number;
			moreRowsAvailable: boolean;
			truncated: boolean;
			rows: Array<{ id: number; label: string }>;
		};
		assert.equal(parsedAuto50.returned, 50);
		assert.equal(parsedAuto50.rows.length, 50);
		assert.equal(parsedAuto50.autoLimit, 50);
		assert.equal(parsedAuto50.moreRowsAvailable, true);
		assert.equal(parsedAuto50.truncated, true);
		assert.equal(parsedAuto50.rows[49].id, 50);

		// 2. --limit overrides auto-LIMIT (including up to 500)
		const customLimit = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id FROM events ORDER BY id -- trailing comment",
			"--limit",
			"12",
			"--format",
			"json",
		]);
		assert.equal(customLimit.status, 0, customLimit.stderr);
		const parsedCustom = JSON.parse(customLimit.stdout) as {
			returned: number;
			autoLimit: number;
			moreRowsAvailable: boolean;
		};
		assert.equal(parsedCustom.returned, 12);
		assert.equal(parsedCustom.autoLimit, 12);
		assert.equal(parsedCustom.moreRowsAvailable, true);

		const maxLimit500 = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id FROM events ORDER BY id",
			"--limit",
			"500",
			"--format",
			"json",
			"--max-bytes",
			"32768",
		]);
		assert.equal(maxLimit500.status, 0, maxLimit500.stderr);
		const parsed500 = JSON.parse(maxLimit500.stdout) as {
			returned: number;
			autoLimit: number;
			truncated: boolean;
		};
		assert.equal(parsed500.returned, 120);
		assert.equal(parsed500.autoLimit, 500);
		assert.equal(parsed500.truncated, false);

		// 3. Explicit top-level LIMIT is preserved (not double-injected)
		const explicitLimit = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id FROM events ORDER BY id LIMIT 3 OFFSET 5",
			"--format",
			"json",
		]);
		assert.equal(explicitLimit.status, 0, explicitLimit.stderr);
		const parsedExplicit = JSON.parse(explicitLimit.stdout) as {
			returned: number;
			autoLimit?: number;
			truncated: boolean;
			rows: Array<{ id: number }>;
		};
		assert.equal(parsedExplicit.returned, 3);
		assert.equal(parsedExplicit.autoLimit, undefined);
		assert.equal(parsedExplicit.truncated, false);
		assert.deepEqual(
			parsedExplicit.rows.map((r) => r.id),
			[6, 7, 8],
		);

		// 4. Subquery LIMIT and CTE LIMIT are NOT top-level LIMIT, so top-level LIMIT IS auto-injected
		const subqueryLimit = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id FROM events WHERE id IN (SELECT id FROM events LIMIT 80) ORDER BY id",
			"--limit",
			"7",
			"--format",
			"json",
		]);
		assert.equal(subqueryLimit.status, 0, subqueryLimit.stderr);
		const parsedSub = JSON.parse(subqueryLimit.stdout) as {
			returned: number;
			autoLimit: number;
			moreRowsAvailable: boolean;
		};
		assert.equal(parsedSub.returned, 7);
		assert.equal(parsedSub.autoLimit, 7);
		assert.equal(parsedSub.moreRowsAvailable, true);

		const cteLimit = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"WITH subset AS (SELECT id FROM events LIMIT 90) SELECT id FROM subset ORDER BY id",
			"--limit",
			"9",
			"--format",
			"json",
		]);
		assert.equal(cteLimit.status, 0, cteLimit.stderr);
		const parsedCte = JSON.parse(cteLimit.stdout) as {
			returned: number;
			autoLimit: number;
			moreRowsAvailable: boolean;
		};
		assert.equal(parsedCte.returned, 9);
		assert.equal(parsedCte.autoLimit, 9);
		assert.equal(parsedCte.moreRowsAvailable, true);

		// 5. 200-char cell clipping, 64-bit BigInt safety, BLOB formatting, and Markdown cell escaping
		const specialRows = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, big_id, payload, raw FROM events WHERE id <= 3 ORDER BY id",
			"--format",
			"json",
		]);
		assert.equal(specialRows.status, 0, specialRows.stderr);
		const parsedSpecial = JSON.parse(specialRows.stdout) as {
			rows: Array<{ id: number; big_id: number | string; payload: string; raw: string | null }>;
		};
		assert.equal(parsedSpecial.rows[0].big_id, "9007199254740995");
		assert.ok(parsedSpecial.rows[0].payload.length <= 200, "cell text must be clipped to <= 200 chars");
		assert.ok(parsedSpecial.rows[0].payload.endsWith("…"));
		assert.match(parsedSpecial.rows[0].raw ?? "", /<blob 4B 0xdeadbeef>/);
		assert.equal(parsedSpecial.rows[1].big_id, 20);
		assert.equal(parsedSpecial.rows[1].payload, "line1\nline2|pipe");

		const specialTable = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, payload, raw FROM events WHERE id = 2",
			"--format",
			"table",
		]);
		assert.equal(specialTable.status, 0, specialTable.stderr);
		assert.match(specialTable.stdout, /line1\\nline2\\\|pipe/);
		assert.match(specialTable.stdout, /\|\s*null\s*\|/);

		// 6. Default 4 KB UTF-8 budget enforcement across table, json, and jsonl (including CJK safety)
		const defaultTableBudget = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label, payload FROM events ORDER BY id LIMIT 120",
		]);
		assert.equal(defaultTableBudget.status, 0, defaultTableBudget.stderr);
		const tableBytes = Buffer.byteLength(defaultTableBudget.stdout, "utf8");
		assert.ok(tableBytes <= 4096, `default table output exceeded 4096 bytes: ${tableBytes}`);
		assert.ok(!defaultTableBudget.stdout.includes("\uFFFD"), "must not split UTF-8 characters");
		assert.match(defaultTableBudget.stdout, /truncated.*rows omitted/i);

		const defaultJsonBudget = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label, payload FROM events ORDER BY id LIMIT 120",
			"--format",
			"json",
		]);
		assert.equal(defaultJsonBudget.status, 0, defaultJsonBudget.stderr);
		assert.ok(Buffer.byteLength(defaultJsonBudget.stdout, "utf8") <= 4096);
		const parsedJsonBudget = JSON.parse(defaultJsonBudget.stdout) as {
			returned: number;
			total: number;
			truncated: boolean;
			truncatedRows: number;
		};
		assert.equal(parsedJsonBudget.truncated, true);
		assert.equal(parsedJsonBudget.total, 120);
		assert.ok(parsedJsonBudget.returned < 120);
		assert.equal(parsedJsonBudget.truncatedRows, 120 - parsedJsonBudget.returned);

		const defaultJsonlBudget = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label, payload FROM events ORDER BY id LIMIT 120",
			"--format",
			"jsonl",
		]);
		assert.equal(defaultJsonlBudget.status, 0, defaultJsonlBudget.stderr);
		assert.ok(Buffer.byteLength(defaultJsonlBudget.stdout, "utf8") <= 4096);
		const jsonlBudgetLines = defaultJsonlBudget.stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { _truncated?: boolean; omittedRows?: number });
		assert.equal(jsonlBudgetLines.at(-1)?._truncated, true);
		assert.ok((jsonlBudgetLines.at(-1)?.omittedRows ?? 0) > 0);

		// 7. Non-truncated --format jsonl emits pure data records; auto-LIMIT truncated jsonl emits trailing _truncated line
		const pureJsonl = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events WHERE id <= 4 ORDER BY id",
			"--format",
			"jsonl",
		]);
		assert.equal(pureJsonl.status, 0, pureJsonl.stderr);
		const pureLines = pureJsonl.stdout.trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual(pureLines, [
			{ id: 1, label: "evt-1" },
			{ id: 2, label: "evt-2" },
			{ id: 3, label: "evt-3" },
			{ id: 4, label: "evt-4" },
		]);

		const autoLimitJsonl = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events ORDER BY id",
			"--limit",
			"4",
			"--format",
			"jsonl",
		]);
		assert.equal(autoLimitJsonl.status, 0, autoLimitJsonl.stderr);
		assert.ok(Buffer.byteLength(autoLimitJsonl.stdout, "utf8") <= 4096);
		const autoLimitLines = autoLimitJsonl.stdout
			.trim()
			.split("\n")
			.map(
				(l) =>
					JSON.parse(l) as {
						id?: number;
						label?: string;
						_truncated?: boolean;
						returned?: number;
						moreRowsAvailable?: boolean;
						autoLimit?: number;
						hint?: string;
					},
			);
		assert.equal(autoLimitLines.length, 5);
		assert.deepEqual(autoLimitLines.slice(0, 4), [
			{ id: 1, label: "evt-1" },
			{ id: 2, label: "evt-2" },
			{ id: 3, label: "evt-3" },
			{ id: 4, label: "evt-4" },
		]);
		assert.equal(autoLimitLines[4]._truncated, true);
		assert.equal(autoLimitLines[4].returned, 4);
		assert.equal(autoLimitLines[4].moreRowsAvailable, true);
		assert.equal(autoLimitLines[4].autoLimit, 4);
		assert.ok((autoLimitLines[4].hint ?? "").length > 0);

		// 8. Empty result set (0 rows) across table, json, jsonl — including tiny --max-bytes clip on (0 rows)
		const emptyTable = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events WHERE id < 0",
		]);
		assert.equal(emptyTable.status, 0, emptyTable.stderr);
		assert.match(emptyTable.stdout, /\|\s*id\s*\|\s*label\s*\|/);
		assert.match(emptyTable.stdout, /\(0 rows\)/);

		const tinyEmptyCols = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"PRAGMA index_list('events')",
			"--max-bytes",
			"5",
		]);
		assert.equal(tinyEmptyCols.status, 0, tinyEmptyCols.stderr);
		assert.ok(
			Buffer.byteLength(tinyEmptyCols.stdout, "utf8") <= 5,
			`expected <= 5 bytes, got ${Buffer.byteLength(tinyEmptyCols.stdout, "utf8")}`,
		);

		const emptyJson = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events WHERE id < 0",
			"--format",
			"json",
		]);
		assert.equal(emptyJson.status, 0, emptyJson.stderr);
		const parsedEmpty = JSON.parse(emptyJson.stdout) as {
			columns: string[];
			rows: unknown[];
			returned: number;
			truncated: boolean;
		};
		assert.deepEqual(parsedEmpty.columns, ["id", "label"]);
		assert.deepEqual(parsedEmpty.rows, []);
		assert.equal(parsedEmpty.returned, 0);
		assert.equal(parsedEmpty.truncated, false);

		const emptyJsonl = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events WHERE id < 0",
			"--format",
			"jsonl",
		]);
		assert.equal(emptyJsonl.status, 0, emptyJsonl.stderr);
		assert.equal(emptyJsonl.stdout, "");

		// 9. Auto-limit table notice never prints "0+ rows omitted" when table rows just fit without long footer
		const tightAutoLimit = runDataq([
			"sqlite",
			dbPath,
			"--sql",
			"SELECT id, label FROM events ORDER BY id",
			"--limit",
			"5",
			"--max-bytes",
			"210",
		]);
		assert.equal(tightAutoLimit.status, 0, tightAutoLimit.stderr);
		assert.ok(Buffer.byteLength(tightAutoLimit.stdout, "utf8") <= 210);
		assert.doesNotMatch(tightAutoLimit.stdout, /\b0\+? rows omitted/i);
	});
});
