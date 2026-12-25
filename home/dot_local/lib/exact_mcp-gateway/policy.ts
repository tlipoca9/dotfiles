import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

import {
	GatewayError,
	avoidDanglingSurrogate,
	isRecord,
	redactSecrets,
} from "./shared.ts";

const DEFAULT_SPILL_THRESHOLD_BYTES = 8_192;
const OUTPUT_BUDGET_BYTES = 4_096;
const DEFAULT_MAX_SPILL_FILES = 50;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CIRCUIT_THRESHOLD = 2;

export interface BoundedMap<K, V> {
	get(key: K): V | undefined;
	has(key: K): boolean;
	set(key: K, value: V): void;
	delete(key: K): boolean;
	clear(): void;
	readonly size: number;
}

export interface CompactResultOptions {
	tool: string;
	rawText: string;
	parsed: unknown;
	cached?: boolean;
	spillDir: string;
	secrets?: Iterable<string>;
	thresholdBytes?: number;
	budgetBytes?: number;
	maxFiles?: number;
}

export interface GuardEntrySuccess {
	kind: "success";
	value: unknown;
	expiresAt: number;
}

export interface GuardEntryFailure {
	kind: "failure";
	count: number;
	expiresAt: number;
}

type GuardEntry = GuardEntrySuccess | GuardEntryFailure;

export interface TimezoneCacheEntry {
	database: string | null;
	region: string | null;
	sessTz: string | null;
	sysTz: string | null;
	offset: string | null;
	dbNowRaw: string | null;
	utcNowRaw: string | null;
	dbNowWallMs: number | null;
	utcNowWallMs: number | null;
	probedAtMs: number;
}

export interface PolicyEngine {
	compactCallToolResult(opts: CompactResultOptions): Record<string, unknown>;
	timezoneCache: BoundedMap<string, TimezoneCacheEntry>;
	inFlightTzProbes: Map<string, Promise<TimezoneCacheEntry | null>>;
	executeWithGuard<T>(
		spec: { tool: string; args: unknown; noCache?: boolean },
		fn: () => Promise<T>,
	): Promise<{ cached: boolean; value: T }>;
}

export function canonicalizeValue(value: unknown): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeValue(item));
	}
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(value).sort()) {
		const v = (value as Record<string, unknown>)[key];
		if (v === undefined) continue;
		sorted[key] = canonicalizeValue(v);
	}
	return sorted;
}

function createBoundedFifoMap<K, V>(
	maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
): BoundedMap<K, V> {
	const map = new Map<K, V>();
	return {
		get(key: K) {
			return map.get(key);
		},
		has(key: K) {
			return map.has(key);
		},
		set(key: K, value: V) {
			if (!map.has(key) && map.size >= maxEntries) {
				const oldestKey = map.keys().next().value;
				if (oldestKey !== undefined) {
					map.delete(oldestKey);
				}
			}
			map.set(key, value);
		},
		delete(key: K) {
			return map.delete(key);
		},
		clear() {
			map.clear();
		},
		get size() {
			return map.size;
		},
	};
}

function writeSpillFileInternal(opts: {
	spillDir: string;
	prefix: string;
	content: string;
	secrets: Iterable<string>;
	maxFiles: number;
	spillSeq: number;
}): string {
	const { spillDir, prefix, content, secrets, maxFiles, spillSeq } = opts;
	mkdirSync(spillDir, { recursive: true, mode: 0o700 });
	chmodSync(spillDir, 0o700);

	const safePrefix =
		String(prefix)
			.replace(/[^a-zA-Z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "output";
	const stamp = String(Date.now()).padStart(14, "0");
	const seq = String(spillSeq).padStart(6, "0");
	const rand = randomBytes(3).toString("hex");
	const filename = `${stamp}-${seq}-${rand}-${safePrefix}.json`;
	const filePath = path.join(spillDir, filename);

	const safeContent = redactSecrets(content, secrets);
	writeFileSync(filePath, safeContent, { encoding: "utf8", mode: 0o600 });
	chmodSync(filePath, 0o600);

	const files = readdirSync(spillDir, { withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name)
		.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

	for (const oldName of files.slice(maxFiles)) {
		try {
			unlinkSync(path.join(spillDir, oldName));
		} catch {
			// Ignore concurrent removal.
		}
	}

	return filePath;
}

export function createPolicyEngine(
	options: {
		ttlMs?: number;
		maxEntries?: number;
		failureThreshold?: number;
		now?: () => number;
	} = {},
): PolicyEngine {
	const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
	const maxEntries = options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
	const failureThreshold =
		options.failureThreshold ?? DEFAULT_CIRCUIT_THRESHOLD;
	const now = options.now ?? (() => Date.now());

	const guardMap = createBoundedFifoMap<string, GuardEntry>(maxEntries);
	const timezoneCache = createBoundedFifoMap<string, TimezoneCacheEntry>(
		maxEntries,
	);
	const inFlightTzProbes = new Map<string, Promise<TimezoneCacheEntry | null>>();
	let spillCounter = 0;

	const nextSpillSeq = (): number => {
		spillCounter += 1;
		return spillCounter;
	};

	function buildKey(tool: string, args: unknown): string {
		let cleanArgs = args;
		if (isRecord(args)) {
			const copy = { ...args };
			delete copy.no_cache;
			cleanArgs = copy;
		}
		return JSON.stringify([tool, canonicalizeValue(cleanArgs ?? {})]);
	}

	function compactCallToolResult(
		opts: CompactResultOptions,
	): Record<string, unknown> {
		const secrets = opts.secrets ?? [];
		const thresholdBytes = opts.thresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES;
		const budgetBytes = opts.budgetBytes ?? OUTPUT_BUDGET_BYTES;
		const maxFiles = opts.maxFiles ?? DEFAULT_MAX_SPILL_FILES;
		const cached = opts.cached ?? false;

		const safeRawText = redactSecrets(opts.rawText, secrets);
		const rawBytes = Buffer.byteLength(safeRawText, "utf8");

		if (rawBytes <= thresholdBytes) {
			return {
				tool: opts.tool,
				cached,
				result: opts.parsed,
			};
		}

		const spillPath = writeSpillFileInternal({
			spillDir: opts.spillDir,
			prefix: opts.tool,
			content: safeRawText,
			secrets,
			maxFiles,
			spillSeq: nextSpillSeq(),
		});

		const buildEnvelope = (preview: string): Record<string, unknown> => ({
			tool: opts.tool,
			cached,
			truncated: true,
			original_bytes: rawBytes,
			preview,
			spill_path: spillPath,
		});

		let lo = 0;
		let hi = safeRawText.length;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const safeMid = avoidDanglingSurrogate(safeRawText, mid);
			if (safeMid === lo) break;
			const candidate = `${safeRawText.slice(0, safeMid)}...`;
			const serialized = JSON.stringify(buildEnvelope(candidate));
			if (Buffer.byteLength(serialized, "utf8") <= budgetBytes) {
				lo = safeMid;
			} else {
				hi = mid - 1;
			}
		}

		const finalPreview =
			lo > 0
				? `${safeRawText.slice(0, avoidDanglingSurrogate(safeRawText, lo))}...`
				: "";
		return buildEnvelope(finalPreview);
	}

	async function executeWithGuard<T>(
		spec: { tool: string; args: unknown; noCache?: boolean },
		fn: () => Promise<T>,
	): Promise<{ cached: boolean; value: T }> {
		const { tool, args, noCache = false } = spec;
		const key = buildKey(tool, args);
		const currentNow = now();
		let existing = guardMap.get(key);
		if (existing && currentNow > existing.expiresAt) {
			guardMap.delete(key);
			existing = undefined;
		}

		if (
			existing &&
			existing.kind === "failure" &&
			existing.count >= failureThreshold
		) {
			throw new GatewayError(
				"REPEATED_FAILURE_CIRCUIT_OPEN",
				`Circuit open for "${tool}": identical request failed ${existing.count} consecutive times within ${Math.round(ttlMs / 1000)}s. Modify parameters before retrying.`,
				{
					details: {
						tool,
						consecutive_failures: existing.count,
					},
					tripCircuit: false,
				},
			);
		}

		if (!noCache && existing && existing.kind === "success") {
			return { cached: true, value: existing.value as T };
		}

		try {
			const value = await fn();
			guardMap.set(key, {
				kind: "success",
				value,
				expiresAt: now() + ttlMs,
			});
			return { cached: false, value };
		} catch (err) {
			const shouldTrip =
				!(err instanceof GatewayError) || err.tripCircuit !== false;
			if (shouldTrip) {
				const prevCount =
					existing && existing.kind === "failure" ? existing.count : 0;
				guardMap.set(key, {
					kind: "failure",
					count: prevCount + 1,
					expiresAt: now() + ttlMs,
				});
			}
			throw err;
		}
	}

	return {
		compactCallToolResult,
		timezoneCache,
		inFlightTzProbes,
		executeWithGuard,
	};
}
