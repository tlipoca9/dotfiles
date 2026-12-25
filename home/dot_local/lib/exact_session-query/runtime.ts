import { loadAntigravitySessions, loadPaseoMetadata } from "./antigravity.ts";
import { SessionQueryError } from "./clean.ts";
import { loadCodexSessions } from "./codex.ts";
import { loadCursorSessions } from "./cursor.ts";
import { ALL_HARNESSES } from "./env.ts";
import type {
	HarnessError,
	HarnessLoadOptions,
	HarnessLoadResult,
	HarnessName,
	OutputFormat,
	PaseoMetadataIndex,
	SessionPaths,
	SessionRecord,
	WritableOutput,
} from "./types.ts";

type HarnessLoader = (options: HarnessLoadOptions) => HarnessLoadResult;

const HARNESS_LOADERS: Readonly<Record<HarnessName, HarnessLoader>> = Object.freeze({
	antigravity: loadAntigravitySessions,
	codex: loadCodexSessions,
	cursor: loadCursorSessions,
});

function isHarnessName(value: string): value is HarnessName {
	return (ALL_HARNESSES as readonly string[]).includes(value);
}

export function parsePositiveInt(flag: string, raw: unknown): number {
	const text = String(raw ?? "");
	if (!/^\d+$/.test(text)) {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`${flag} expects a positive integer, got: ${String(raw)}`,
			{ exitCode: 2 },
		);
	}
	const val = Number.parseInt(text, 10);
	if (val <= 0) {
		throw new SessionQueryError("INVALID_ARGUMENT", `${flag} must be > 0, got: ${String(raw)}`, {
			exitCode: 2,
		});
	}
	return val;
}

export function parseOutputFormat(raw: unknown): OutputFormat {
	const format = String(raw ?? "text").toLowerCase();
	if (format !== "text" && format !== "json") {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Invalid --format "${String(raw)}". Expected "text" or "json".`,
			{ exitCode: 2 },
		);
	}
	return format;
}

export function parseHarnesses(raw: unknown): HarnessName[] {
	const value = String(raw ?? "all").trim().toLowerCase();
	if (value === "all" || value === "") {
		return [...ALL_HARNESSES];
	}
	const parts = value
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	const out: HarnessName[] = [];
	for (const part of parts) {
		if (!isHarnessName(part)) {
			throw new SessionQueryError(
				"INVALID_HARNESS",
				`Invalid --harness value "${part}". Expected one of: all, ${ALL_HARNESSES.join(", ")}`,
				{ exitCode: 2 },
			);
		}
		if (!out.includes(part)) {
			out.push(part);
		}
	}
	return out;
}

export interface CliFlagSpec<TDefaults extends Record<string, string | boolean | null>> {
	defaults: TDefaults;
	booleans?: readonly (keyof TDefaults & string)[];
	values?: readonly (keyof TDefaults & string)[];
}

export function parseCliFlags<TDefaults extends Record<string, string | boolean | null>>(
	argv: string[],
	spec: CliFlagSpec<TDefaults>,
): { opts: TDefaults & { help: boolean }; positionals: string[] } {
	const opts: Record<string, string | boolean | null> = { help: false, ...spec.defaults };
	const positionals: string[] = [];
	const booleans: readonly string[] = spec.booleans ?? [];
	const values: readonly string[] = spec.values ?? [];

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			opts.help = true;
			continue;
		}
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (!arg.startsWith("-")) {
			positionals.push(arg);
			continue;
		}
		let flagName = arg;
		let inlineValue: string | null = null;
		const eqIdx = arg.indexOf("=");
		if (eqIdx !== -1) {
			flagName = arg.slice(0, eqIdx);
			inlineValue = arg.slice(eqIdx + 1);
		}

		if (booleans.includes(flagName)) {
			if (inlineValue !== null) {
				throw new SessionQueryError("INVALID_ARGUMENT", `Flag ${flagName} does not accept a value`, {
					exitCode: 2,
				});
			}
			opts[flagName] = true;
			continue;
		}
		if (values.includes(flagName)) {
			let val = inlineValue;
			if (val === null) {
				if (i + 1 >= argv.length) {
					throw new SessionQueryError("INVALID_ARGUMENT", `Missing value for ${flagName}`, {
						exitCode: 2,
					});
				}
				i += 1;
				val = argv[i];
			}
			opts[flagName] = val;
			continue;
		}
		throw new SessionQueryError("UNKNOWN_FLAG", `Unknown option: ${flagName}`, { exitCode: 2 });
	}
	return { opts: opts as TDefaults & { help: boolean }, positionals };
}

export function formatHarnessError(harness: string, message: string): string {
	return `ERROR [HARNESS_${String(harness).toUpperCase()}]: ${message}\n`;
}

export function writeHarnessErrors(
	stderr: WritableOutput | null | undefined,
	errors: readonly HarnessError[] | null | undefined,
): void {
	if (!stderr || !Array.isArray(errors)) {
		return;
	}
	for (const err of errors) {
		stderr.write(formatHarnessError(err.harness, err.message));
	}
}

export function sortSessionsNewestFirst(sessions: readonly SessionRecord[]): SessionRecord[] {
	return [...sessions].sort((a, b) => {
		const endDiff = (b.last?.getTime() ?? 0) - (a.last?.getTime() ?? 0);
		if (endDiff !== 0) return endDiff;
		const startDiff = (b.first?.getTime() ?? 0) - (a.first?.getTime() ?? 0);
		if (startDiff !== 0) return startDiff;
		return String(a.id).localeCompare(String(b.id));
	});
}

export function filterAndSortSessions(
	sessions: readonly SessionRecord[],
	{ cwdFilter = "" }: { cwdFilter?: string } = {},
): SessionRecord[] {
	const filtered = cwdFilter
		? sessions.filter(
				(s) =>
					(s.cwd && s.cwd.includes(cwdFilter)) || (s.project && s.project.includes(cwdFilter)),
			)
		: sessions;
	return sortSessionsNewestFirst(filtered);
}

export function loadPaseoMetadataSafe(paths: SessionPaths): PaseoMetadataIndex {
	try {
		return loadPaseoMetadata(paths);
	} catch {
		return {
			byAgSession: new Map(),
			byProviderSession: new Map(),
			byPaseoId: new Map(),
			paseoToAgSession: new Map(),
		};
	}
}

export interface HarnessBucketResult {
	sessions: SessionRecord[];
	skippedBackground: number;
	error?: string;
}

export interface LoadAllHarnessesOptions {
	paths: SessionPaths;
	harnesses?: readonly HarnessName[];
	since?: Date | null;
	until?: Date | null;
	includeBackground?: boolean;
}

export interface LoadAllHarnessesResult {
	sessions: SessionRecord[];
	byHarness: Partial<Record<HarnessName, HarnessBucketResult>>;
	errors: HarnessError[];
	skippedBackground: number;
}

/**
 * Load sessions across the requested harnesses with per-harness error isolation.
 */
export function loadAllHarnesses({
	paths,
	harnesses = ALL_HARNESSES,
	since = null,
	until = null,
	includeBackground = false,
}: LoadAllHarnessesOptions): LoadAllHarnessesResult {
	const sessions: SessionRecord[] = [];
	const byHarness: Partial<Record<HarnessName, HarnessBucketResult>> = {};
	const errors: HarnessError[] = [];
	let skippedBackground = 0;

	let sharedPaseoMetadata: PaseoMetadataIndex | null = null;
	try {
		sharedPaseoMetadata = loadPaseoMetadata(paths);
	} catch {
		// Individual harness loaders will surface Paseo errors if relevant.
	}

	for (const harness of harnesses) {
		const loader = HARNESS_LOADERS[harness];
		if (!loader) {
			byHarness[harness] = { sessions: [], skippedBackground: 0 };
			continue;
		}
		try {
			const res = loader({
				paths,
				since,
				until,
				includeBackground,
				paseoMetadata: sharedPaseoMetadata,
			});
			const loaded = res.sessions ?? [];
			const skipped = res.skippedBackground ?? 0;
			byHarness[harness] = { sessions: loaded, skippedBackground: skipped };
			sessions.push(...loaded);
			skippedBackground += skipped;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			errors.push({ harness, message });
			byHarness[harness] = { sessions: [], skippedBackground: 0, error: message };
		}
	}

	return { sessions, byHarness, errors, skippedBackground };
}
