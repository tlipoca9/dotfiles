import { loadAntigravitySessions, loadPaseoMetadata } from "./antigravity.mjs";
import { SessionQueryError } from "./clean.mjs";
import { loadCodexSessions } from "./codex.mjs";
import { loadCursorSessions } from "./cursor.mjs";
import { ALL_HARNESSES } from "./env.mjs";

const HARNESS_LOADERS = Object.freeze({
	antigravity: loadAntigravitySessions,
	codex: loadCodexSessions,
	cursor: loadCursorSessions,
});

export function parsePositiveInt(flag, raw) {
	if (!/^\d+$/.test(String(raw ?? ""))) {
		throw new SessionQueryError("INVALID_ARGUMENT", `${flag} expects a positive integer, got: ${raw}`, {
			exitCode: 2,
		});
	}
	const val = Number.parseInt(raw, 10);
	if (val <= 0) {
		throw new SessionQueryError("INVALID_ARGUMENT", `${flag} must be > 0, got: ${raw}`, {
			exitCode: 2,
		});
	}
	return val;
}

export function parseOutputFormat(raw) {
	const format = String(raw ?? "text").toLowerCase();
	if (format !== "text" && format !== "json") {
		throw new SessionQueryError(
			"INVALID_ARGUMENT",
			`Invalid --format "${raw}". Expected "text" or "json".`,
			{ exitCode: 2 },
		);
	}
	return format;
}

export function parseHarnesses(raw) {
	const value = String(raw ?? "all").trim().toLowerCase();
	if (value === "all" || value === "") {
		return [...ALL_HARNESSES];
	}
	const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
	const out = [];
	for (const part of parts) {
		if (!ALL_HARNESSES.includes(part)) {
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

export function parseCliFlags(argv, spec) {
	const opts = { ...spec.defaults };
	const positionals = [];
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
		let inlineValue = null;
		const eqIdx = arg.indexOf("=");
		if (eqIdx !== -1) {
			flagName = arg.slice(0, eqIdx);
			inlineValue = arg.slice(eqIdx + 1);
		}

		if (spec.booleans?.includes(flagName)) {
			if (inlineValue !== null) {
				throw new SessionQueryError("INVALID_ARGUMENT", `Flag ${flagName} does not accept a value`, {
					exitCode: 2,
				});
			}
			opts[flagName] = true;
			continue;
		}
		if (spec.values?.includes(flagName)) {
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
	return { opts, positionals };
}

export function formatHarnessError(harness, message) {
	return `ERROR [HARNESS_${String(harness).toUpperCase()}]: ${message}\n`;
}

export function writeHarnessErrors(stderr, errors) {
	if (!stderr || !Array.isArray(errors)) {
		return;
	}
	for (const err of errors) {
		stderr.write(formatHarnessError(err.harness, err.message));
	}
}

export function sortSessionsNewestFirst(sessions) {
	return [...sessions].sort((a, b) => {
		const endDiff = (b.last?.getTime() ?? 0) - (a.last?.getTime() ?? 0);
		if (endDiff !== 0) return endDiff;
		const startDiff = (b.first?.getTime() ?? 0) - (a.first?.getTime() ?? 0);
		if (startDiff !== 0) return startDiff;
		return String(a.id).localeCompare(String(b.id));
	});
}

export function filterAndSortSessions(sessions, { cwdFilter = "" } = {}) {
	const filtered = cwdFilter
		? sessions.filter(
				(s) =>
					(s.cwd && s.cwd.includes(cwdFilter)) || (s.project && s.project.includes(cwdFilter)),
			)
		: sessions;
	return sortSessionsNewestFirst(filtered);
}

export function loadPaseoMetadataSafe(paths) {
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

/**
 * Load sessions across the requested harnesses with per-harness error isolation.
 */
export function loadAllHarnesses({
	paths,
	harnesses = ALL_HARNESSES,
	since = null,
	until = null,
	includeBackground = false,
}) {
	const sessions = [];
	const byHarness = {};
	const errors = [];
	let skippedBackground = 0;

	let sharedPaseoMetadata = null;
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
