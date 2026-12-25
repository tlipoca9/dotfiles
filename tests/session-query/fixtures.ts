import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "../..");
export const SESSION_QUERY_BIN = join(REPO_ROOT, "home/dot_local/bin/executable_session-query");
export const SESSION_QUERY_LIB_DIR = join(REPO_ROOT, "home/dot_local/lib/exact_session-query");
export const SESSION_QUERY_MAIN = join(SESSION_QUERY_LIB_DIR, "main.ts");

export interface CliResult {
	status: number | null;
	stdout: string;
	stderr: string;
	json: unknown;
}

export interface PaseoAgentFixture {
	id: string;
	provider?: string;
	cwd?: string;
	title?: string;
	labels?: Record<string, unknown>;
	archivedAt?: string | null;
	sessionId?: string;
	sessionIdStyle?: "pluginMetadata" | "pluginPrefix" | "rawUuid" | "runtimeInfo";
	workspaceBucket?: string;
}

export interface AntigravitySessionFixture {
	cid: string;
	records: unknown[];
	fullRecords?: unknown[];
	mtime?: Date | number;
}

export interface CodexSessionFixture {
	filename: string;
	subdir?: string;
	records: unknown[];
	archived?: boolean;
	compressZstd?: boolean;
	mtime?: Date | number;
}

export interface CursorSessionFixture {
	project: string;
	id: string;
	parentId?: string;
	records: unknown[];
	mtime?: Date | number;
}

export interface PaseoDbFixture {
	scopes?: Array<{
		id: number;
		agent_id: string;
		subagent_id?: string | null;
		epoch?: string;
		next_seq?: number;
		min_seq?: number;
		active_count?: number;
		active_max_seq_end?: number;
		retirement_count?: number;
		rewind?: string | null;
		descriptor?: string | null;
		child_retired?: number;
		provider_switch?: string | null;
		active_segment_start_seq?: number;
	}>;
	rows?: Array<{
		scope_id: number;
		seq_start: number;
		seq_end?: number;
		retired_by?: number | null;
		span_start?: number;
		identity?: string | null;
		identity_live?: number;
		turn_id?: string | null;
		turn_trigger?: number;
		item_type: string;
		client_message_id?: string | null;
		row?: string;
		timestamp?: string | null;
		summary?: string | null;
		payload_raw_bytes?: number;
		payload_blob_hash?: string | null;
		inline_payload?: string | null;
	}>;
	texts?: Array<{
		scope_id: number;
		seq_start: number;
		seq: number;
		text_json: string;
	}>;
	blobs?: Array<{
		hash: string;
		encoding?: string;
		dict_version?: number;
		payload?: Uint8Array;
	}>;
}

function toDate(value: Date | number): Date {
	return value instanceof Date ? value : new Date(value);
}

function jsonl(records: unknown[]): string {
	return records.map((record) => (typeof record === "string" ? record : JSON.stringify(record))).join("\n") + "\n";
}

export function createSessionQueryFixture() {
	const root = mkdtempSync(join(tmpdir(), "session-query-test-"));
	const home = join(root, "home");
	const agBrainDir = join(home, ".gemini", "antigravity-cli", "brain");
	const paseoDir = join(home, ".paseo");
	const paseoAgentsDir = join(paseoDir, "agents");
	const paseoDbPath = join(paseoDir, "paseo.db");
	const codexDir = join(home, ".codex");
	const cursorProjectsDir = join(home, ".cursor", "projects");
	const skillsDir = join(home, ".agents", "skills");

	mkdirSync(home, { recursive: true });

	function addSkill(name: string, subskills: string[] = []): string {
		const dir = join(skillsDir, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), `# ${name}\n`, "utf8");
		for (const sub of subskills) {
			const subDir = join(dir, "references", sub);
			mkdirSync(subDir, { recursive: true });
			writeFileSync(join(subDir, "README.md"), `# ${name}/${sub}\n`, "utf8");
		}
		return dir;
	}

	function addPaseoAgent(spec: PaseoAgentFixture): string {
		const bucket = spec.workspaceBucket ?? "workspace-default";
		const dir = join(paseoAgentsDir, bucket);
		mkdirSync(dir, { recursive: true });

		const provider = spec.provider ?? "antigravity";
		const style = spec.sessionIdStyle ?? "pluginMetadata";
		const payload: Record<string, unknown> = {
			id: spec.id,
			provider,
			cwd: spec.cwd ?? "",
			title: spec.title ?? "",
			labels: spec.labels ?? {},
			archivedAt: spec.archivedAt ?? null,
		};

		if (spec.sessionId) {
			if (style === "pluginMetadata") {
				payload.persistence = {
					metadata: {
						pluginProviderPersistence: {
							data: { sessionId: spec.sessionId },
						},
					},
				};
			} else if (style === "pluginPrefix") {
				payload.persistence = {
					sessionId: `plugin:${JSON.stringify({ data: { sessionId: spec.sessionId } })}`,
				};
			} else if (style === "rawUuid") {
				payload.persistence = {
					sessionId: spec.sessionId,
				};
			} else if (style === "runtimeInfo") {
				payload.runtimeInfo = {
					sessionId: spec.sessionId,
				};
			}
		}

		const target = join(dir, `${spec.id}.json`);
		writeFileSync(target, JSON.stringify(payload, null, 2), "utf8");
		return target;
	}

	function addAntigravitySession(spec: AntigravitySessionFixture): { compactPath: string; fullPath?: string } {
		const logsDir = join(agBrainDir, spec.cid, ".system_generated", "logs");
		mkdirSync(logsDir, { recursive: true });
		const compactPath = join(logsDir, "transcript.jsonl");
		writeFileSync(compactPath, jsonl(spec.records), "utf8");
		if (spec.mtime !== undefined) {
			const d = toDate(spec.mtime);
			utimesSync(compactPath, d, d);
		}
		let fullPath: string | undefined;
		if (spec.fullRecords) {
			fullPath = join(logsDir, "transcript_full.jsonl");
			writeFileSync(fullPath, jsonl(spec.fullRecords), "utf8");
			if (spec.mtime !== undefined) {
				const d = toDate(spec.mtime);
				utimesSync(fullPath, d, d);
			}
		}
		return { compactPath, fullPath };
	}

	function addCodexSession(spec: CodexSessionFixture): string {
		const baseDir = spec.archived
			? join(codexDir, "archived_sessions")
			: join(codexDir, "sessions", spec.subdir ?? "2026/12/05");
		mkdirSync(baseDir, { recursive: true });
		const target = join(baseDir, spec.filename);
		const content = jsonl(spec.records);
		if (spec.compressZstd || spec.filename.endsWith(".zst")) {
			writeFileSync(target, zstdCompressSync(Buffer.from(content, "utf8")));
		} else {
			writeFileSync(target, content, "utf8");
		}
		if (spec.mtime !== undefined) {
			const d = toDate(spec.mtime);
			utimesSync(target, d, d);
		}
		return target;
	}

	function addCursorSession(spec: CursorSessionFixture): string {
		const dir = spec.parentId
			? join(cursorProjectsDir, spec.project, "agent-transcripts", spec.parentId, "subagents")
			: join(cursorProjectsDir, spec.project, "agent-transcripts", spec.id);
		mkdirSync(dir, { recursive: true });
		const target = join(dir, `${spec.id}.jsonl`);
		writeFileSync(target, jsonl(spec.records), "utf8");
		if (spec.mtime !== undefined) {
			const d = toDate(spec.mtime);
			utimesSync(target, d, d);
		}
		return target;
	}

	function createPaseoDb(spec: PaseoDbFixture = {}): string {
		mkdirSync(paseoDir, { recursive: true });
		const db = new DatabaseSync(paseoDbPath);
		try {
			db.exec(`
				CREATE TABLE IF NOT EXISTS timeline_scopes (
					id INTEGER PRIMARY KEY,
					agent_id TEXT NOT NULL,
					subagent_id TEXT,
					epoch TEXT NOT NULL,
					next_seq INTEGER NOT NULL,
					min_seq INTEGER NOT NULL,
					active_count INTEGER NOT NULL,
					active_max_seq_end INTEGER NOT NULL,
					retirement_count INTEGER NOT NULL,
					rewind TEXT,
					descriptor TEXT,
					child_retired INTEGER NOT NULL DEFAULT 0,
					provider_switch TEXT,
					active_segment_start_seq INTEGER NOT NULL DEFAULT 0
				);
				CREATE TABLE IF NOT EXISTS timeline_rows (
					scope_id INTEGER NOT NULL,
					seq_start INTEGER NOT NULL,
					seq_end INTEGER NOT NULL,
					retired_by INTEGER,
					span_start INTEGER NOT NULL,
					identity TEXT,
					identity_live INTEGER NOT NULL,
					turn_id TEXT,
					turn_trigger INTEGER NOT NULL,
					item_type TEXT NOT NULL,
					client_message_id TEXT,
					row TEXT NOT NULL,
					timestamp TEXT,
					summary TEXT,
					payload_raw_bytes INTEGER NOT NULL DEFAULT 0,
					payload_blob_hash TEXT,
					inline_payload TEXT,
					PRIMARY KEY (scope_id, seq_start)
				);
				CREATE TABLE IF NOT EXISTS timeline_text (
					scope_id INTEGER NOT NULL,
					seq_start INTEGER NOT NULL,
					seq INTEGER NOT NULL,
					text_json TEXT NOT NULL,
					PRIMARY KEY (scope_id, seq_start, seq)
				);
				CREATE TABLE IF NOT EXISTS timeline_blobs (
					hash TEXT PRIMARY KEY,
					encoding TEXT NOT NULL,
					dict_version INTEGER NOT NULL,
					payload BLOB NOT NULL
				);
			`);

			const insertScope = db.prepare(`
				INSERT INTO timeline_scopes (
					id, agent_id, subagent_id, epoch, next_seq, min_seq,
					active_count, active_max_seq_end, retirement_count,
					rewind, descriptor, child_retired, provider_switch, active_segment_start_seq
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const s of spec.scopes ?? []) {
				insertScope.run(
					s.id,
					s.agent_id,
					s.subagent_id ?? null,
					s.epoch ?? "epoch-1",
					s.next_seq ?? 10,
					s.min_seq ?? 1,
					s.active_count ?? 1,
					s.active_max_seq_end ?? 10,
					s.retirement_count ?? 0,
					s.rewind ?? null,
					s.descriptor ?? null,
					s.child_retired ?? 0,
					s.provider_switch ?? null,
					s.active_segment_start_seq ?? 0,
				);
			}

			const insertRow = db.prepare(`
				INSERT INTO timeline_rows (
					scope_id, seq_start, seq_end, retired_by, span_start, identity,
					identity_live, turn_id, turn_trigger, item_type, client_message_id,
					row, timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const r of spec.rows ?? []) {
				insertRow.run(
					r.scope_id,
					r.seq_start,
					r.seq_end ?? r.seq_start,
					r.retired_by ?? null,
					r.span_start ?? r.seq_start,
					r.identity ?? null,
					r.identity_live ?? 1,
					r.turn_id ?? null,
					r.turn_trigger ?? 0,
					r.item_type,
					r.client_message_id ?? null,
					r.row ?? "{}",
					r.timestamp ?? null,
					r.summary ?? null,
					r.payload_raw_bytes ?? 0,
					r.payload_blob_hash ?? null,
					r.inline_payload ?? null,
				);
			}

			const insertText = db.prepare(`
				INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)
			`);
			for (const t of spec.texts ?? []) {
				insertText.run(t.scope_id, t.seq_start, t.seq, t.text_json);
			}

			const insertBlob = db.prepare(`
				INSERT INTO timeline_blobs (hash, encoding, dict_version, payload) VALUES (?, ?, ?, ?)
			`);
			for (const b of spec.blobs ?? []) {
				insertBlob.run(
					b.hash,
					b.encoding ?? "zstd_dict",
					b.dict_version ?? 1,
					b.payload ?? Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
				);
			}
		} finally {
			db.close();
		}
		return paseoDbPath;
	}

	function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
		for (const key of Object.keys(cleanEnv)) {
			if (key.startsWith("SESSION_QUERY_")) {
				delete cleanEnv[key];
			}
		}
		cleanEnv.SESSION_QUERY_HOME = home;
		for (const [k, v] of Object.entries(overrides)) {
			if (v === undefined) {
				delete cleanEnv[k];
			} else {
				cleanEnv[k] = v;
			}
		}
		return cleanEnv;
	}

	function runCli(args: string[], envOverrides: Record<string, string | undefined> = {}): CliResult {
		const res = spawnSync(process.execPath, [SESSION_QUERY_MAIN, ...args], {
			env: env(envOverrides),
			encoding: "utf8",
		});
		if (res.error) {
			throw res.error;
		}
		let parsed: unknown = null;
		if (res.stdout.trim().startsWith("{") || res.stdout.trim().startsWith("[")) {
			try {
				parsed = JSON.parse(res.stdout);
			} catch {
				parsed = null;
			}
		}
		return {
			status: res.status,
			stdout: res.stdout,
			stderr: res.stderr,
			json: parsed,
		};
	}

	function cleanup(): void {
		try {
			chmodSync(root, 0o700);
		} catch {
			// ignore
		}
		rmSync(root, { recursive: true, force: true });
	}

	return {
		root,
		home,
		agBrainDir,
		paseoDir,
		paseoAgentsDir,
		paseoDbPath,
		codexDir,
		cursorProjectsDir,
		skillsDir,
		addSkill,
		addPaseoAgent,
		addAntigravitySession,
		addCodexSession,
		addCursorSession,
		createPaseoDb,
		env,
		runCli,
		cleanup,
	};
}
