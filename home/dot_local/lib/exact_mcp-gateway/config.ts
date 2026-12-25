import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	GatewayError,
	expandHome,
	isRecord,
	readAndValidateTokenFile,
	validateHttpUrl,
} from "./shared.ts";

export interface MultiRegionToolSpec {
	tool: string;
	preflightTool: string;
}

export interface PartitionNoteRule {
	table: string;
	archiveRegex: string;
	note: string;
}

export interface SqlGateConfig {
	singleQueryTools: string[];
	multiRegionTools?: MultiRegionToolSpec[];
	defaultDatabase: string;
	defaultRegions?: string[];
	maxExecutionTimeMs?: number;
	partitionNotes?: PartitionNoteRule[];
}

export interface GatewayConfig {
	upstream: {
		url: string;
		tokenFile: string;
		timeoutMs?: number;
		protocolVersion?: string;
	};
	server: {
		name: string;
		version?: string;
	};
	passthroughTools?: string[];
	sqlGate?: SqlGateConfig;
	spill?: {
		dir?: string;
		thresholdBytes?: number;
		maxFiles?: number;
	};
	dedupTtlMs?: number;
	circuitBreakerThreshold?: number;
}

export interface CompiledPartitionNoteRule {
	table: string;
	archiveRegex: RegExp;
	note: string;
}

export interface ResolvedSqlGateConfig {
	singleQueryTools: ReadonlySet<string>;
	multiRegionByTool: ReadonlyMap<string, MultiRegionToolSpec>;
	allTools: ReadonlySet<string>;
	defaultDatabase: string;
	defaultRegions: readonly string[];
	maxExecutionTimeMs: number;
	partitionNotes: readonly CompiledPartitionNoteRule[];
}

export interface ResolvedGatewayConfig {
	upstream: {
		url: string;
		tokenFile: string;
		timeoutMs: number;
		protocolVersion: string;
	};
	server: {
		name: string;
		version: string;
	};
	passthroughTools: readonly string[];
	passthroughToolSet: ReadonlySet<string>;
	sqlGate: ResolvedSqlGateConfig | null;
	spill: {
		dir: string;
		thresholdBytes: number;
		maxFiles: number;
	};
	dedupTtlMs: number;
	circuitBreakerThreshold: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_SERVER_VERSION = "0.1.0";
const DEFAULT_MAX_EXECUTION_TIME_MS = 10_000;
const DEFAULT_SPILL_THRESHOLD_BYTES = 8_192;
const DEFAULT_SPILL_MAX_FILES = 50;
const DEFAULT_DEDUP_TTL_MS = 60_000;
const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 2;

const BUILTIN_TOOL_NAMES = new Set(["list_tools", "call_tool"]);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
	"upstream",
	"server",
	"passthroughTools",
	"sqlGate",
	"spill",
	"dedupTtlMs",
	"circuitBreakerThreshold",
]);

const ALLOWED_UPSTREAM_KEYS = new Set([
	"url",
	"tokenFile",
	"timeoutMs",
	"protocolVersion",
]);

const ALLOWED_SERVER_KEYS = new Set(["name", "version"]);

const ALLOWED_SQL_GATE_KEYS = new Set([
	"singleQueryTools",
	"multiRegionTools",
	"defaultDatabase",
	"defaultRegions",
	"maxExecutionTimeMs",
	"partitionNotes",
]);

const ALLOWED_SPILL_KEYS = new Set(["dir", "thresholdBytes", "maxFiles"]);

function assertNoUnknownKeys(
	obj: Record<string, unknown>,
	allowed: ReadonlySet<string>,
	section: string,
): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.has(key)) {
			throw new GatewayError(
				"CONFIG_ERROR",
				`Unknown key "${key}" in ${section}.`,
				{ tripCircuit: false },
			);
		}
	}
}

function requireNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new GatewayError(
			"CONFIG_ERROR",
			`Config field "${field}" must be a non-empty string.`,
			{ tripCircuit: false },
		);
	}
	return value.trim();
}

function optionalPositiveInt(
	value: unknown,
	field: string,
	fallback: number,
): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new GatewayError(
			"CONFIG_ERROR",
			`Config field "${field}" must be a positive integer.`,
			{ tripCircuit: false },
		);
	}
	return value;
}

function requireUniqueStringArray(
	value: unknown,
	field: string,
	{ allowEmpty = true }: { allowEmpty?: boolean } = {},
): string[] {
	if (!Array.isArray(value)) {
		throw new GatewayError(
			"CONFIG_ERROR",
			`Config field "${field}" must be an array of non-empty strings.`,
			{ tripCircuit: false },
		);
	}
	if (!allowEmpty && value.length === 0) {
		throw new GatewayError(
			"CONFIG_ERROR",
			`Config field "${field}" must not be empty.`,
			{ tripCircuit: false },
		);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < value.length; i++) {
		const item = requireNonEmptyString(value[i], `${field}[${i}]`);
		if (seen.has(item)) {
			throw new GatewayError(
				"CONFIG_ERROR",
				`Duplicate entry "${item}" in config field "${field}".`,
				{ tripCircuit: false },
			);
		}
		seen.add(item);
		out.push(item);
	}
	return out;
}

export function parseGatewayConfig(
	raw: unknown,
	options: {
		env?: NodeJS.ProcessEnv;
		secrets?: Set<string>;
	} = {},
): ResolvedGatewayConfig {
	const env = options.env ?? process.env;
	if (!isRecord(raw)) {
		throw new GatewayError(
			"CONFIG_ERROR",
			"Gateway config root must be a JSON object.",
			{ tripCircuit: false },
		);
	}
	assertNoUnknownKeys(raw, ALLOWED_TOP_LEVEL_KEYS, "gateway config");

	if (!isRecord(raw.upstream)) {
		throw new GatewayError(
			"CONFIG_ERROR",
			'Config field "upstream" must be an object.',
			{ tripCircuit: false },
		);
	}
	assertNoUnknownKeys(raw.upstream, ALLOWED_UPSTREAM_KEYS, "upstream");

	const upstreamUrl = validateHttpUrl(
		requireNonEmptyString(raw.upstream.url, "upstream.url"),
		"upstream",
	);
	const rawTokenFile = requireNonEmptyString(
		raw.upstream.tokenFile,
		"upstream.tokenFile",
	);
	const tokenFile = expandHome(rawTokenFile, env);
	// Fail closed at startup on unreadable/empty/malformed token file.
	readAndValidateTokenFile(tokenFile, options.secrets, env);

	const timeoutMs = optionalPositiveInt(
		raw.upstream.timeoutMs,
		"upstream.timeoutMs",
		DEFAULT_TIMEOUT_MS,
	);
	const protocolVersion =
		raw.upstream.protocolVersion === undefined
			? DEFAULT_PROTOCOL_VERSION
			: requireNonEmptyString(
					raw.upstream.protocolVersion,
					"upstream.protocolVersion",
				);

	if (!isRecord(raw.server)) {
		throw new GatewayError(
			"CONFIG_ERROR",
			'Config field "server" must be an object.',
			{ tripCircuit: false },
		);
	}
	assertNoUnknownKeys(raw.server, ALLOWED_SERVER_KEYS, "server");
	const serverName = requireNonEmptyString(raw.server.name, "server.name");
	const serverVersion =
		raw.server.version === undefined
			? DEFAULT_SERVER_VERSION
			: requireNonEmptyString(raw.server.version, "server.version");

	const passthroughTools =
		raw.passthroughTools === undefined
			? []
			: requireUniqueStringArray(raw.passthroughTools, "passthroughTools", {
					allowEmpty: true,
				});
	for (const toolName of passthroughTools) {
		if (BUILTIN_TOOL_NAMES.has(toolName)) {
			throw new GatewayError(
				"CONFIG_ERROR",
				`Config field "passthroughTools" cannot include reserved gateway tool "${toolName}".`,
				{ tripCircuit: false },
			);
		}
	}
	const passthroughToolSet = new Set(passthroughTools);

	let sqlGate: ResolvedSqlGateConfig | null = null;
	if (raw.sqlGate !== undefined) {
		if (!isRecord(raw.sqlGate)) {
			throw new GatewayError(
				"CONFIG_ERROR",
				'Config field "sqlGate" must be an object.',
				{ tripCircuit: false },
			);
		}
		assertNoUnknownKeys(raw.sqlGate, ALLOWED_SQL_GATE_KEYS, "sqlGate");

		const singleList = requireUniqueStringArray(
			raw.sqlGate.singleQueryTools,
			"sqlGate.singleQueryTools",
			{ allowEmpty: false },
		);
		const singleQueryTools = new Set(singleList);

		const multiRegionByTool = new Map<string, MultiRegionToolSpec>();
		if (raw.sqlGate.multiRegionTools !== undefined) {
			if (!Array.isArray(raw.sqlGate.multiRegionTools)) {
				throw new GatewayError(
					"CONFIG_ERROR",
					'Config field "sqlGate.multiRegionTools" must be an array.',
					{ tripCircuit: false },
				);
			}
			for (let i = 0; i < raw.sqlGate.multiRegionTools.length; i++) {
				const entry = raw.sqlGate.multiRegionTools[i];
				if (!isRecord(entry)) {
					throw new GatewayError(
						"CONFIG_ERROR",
						`Config field "sqlGate.multiRegionTools[${i}]" must be an object.`,
						{ tripCircuit: false },
					);
				}
				assertNoUnknownKeys(
					entry,
					new Set(["tool", "preflightTool"]),
					`sqlGate.multiRegionTools[${i}]`,
				);
				const tool = requireNonEmptyString(
					entry.tool,
					`sqlGate.multiRegionTools[${i}].tool`,
				);
				const preflightTool = requireNonEmptyString(
					entry.preflightTool,
					`sqlGate.multiRegionTools[${i}].preflightTool`,
				);
				if (singleQueryTools.has(tool)) {
					throw new GatewayError(
						"CONFIG_ERROR",
						`SQL tool "${tool}" cannot appear in both sqlGate.singleQueryTools and sqlGate.multiRegionTools.`,
						{ tripCircuit: false },
					);
				}
				if (multiRegionByTool.has(tool)) {
					throw new GatewayError(
						"CONFIG_ERROR",
						`Duplicate multi-region SQL tool "${tool}" in sqlGate.multiRegionTools.`,
						{ tripCircuit: false },
					);
				}
				if (!singleQueryTools.has(preflightTool)) {
					throw new GatewayError(
						"CONFIG_ERROR",
						`sqlGate.multiRegionTools[${i}].preflightTool "${preflightTool}" must be declared in sqlGate.singleQueryTools.`,
						{ tripCircuit: false },
					);
				}
				multiRegionByTool.set(tool, { tool, preflightTool });
			}
		}

		const allTools = new Set<string>([
			...singleQueryTools,
			...multiRegionByTool.keys(),
		]);
		for (const toolName of allTools) {
			if (passthroughToolSet.has(toolName)) {
				throw new GatewayError(
					"CONFIG_ERROR",
					`Tool "${toolName}" cannot appear in both passthroughTools and sqlGate.`,
					{ tripCircuit: false },
				);
			}
		}

		const defaultDatabase = requireNonEmptyString(
			raw.sqlGate.defaultDatabase,
			"sqlGate.defaultDatabase",
		);
		const defaultRegions =
			raw.sqlGate.defaultRegions === undefined
				? []
				: requireUniqueStringArray(
						raw.sqlGate.defaultRegions,
						"sqlGate.defaultRegions",
						{ allowEmpty: true },
					);
		const maxExecutionTimeMs = optionalPositiveInt(
			raw.sqlGate.maxExecutionTimeMs,
			"sqlGate.maxExecutionTimeMs",
			DEFAULT_MAX_EXECUTION_TIME_MS,
		);

		const partitionNotes: CompiledPartitionNoteRule[] = [];
		if (raw.sqlGate.partitionNotes !== undefined) {
			if (!Array.isArray(raw.sqlGate.partitionNotes)) {
				throw new GatewayError(
					"CONFIG_ERROR",
					'Config field "sqlGate.partitionNotes" must be an array.',
					{ tripCircuit: false },
				);
			}
			for (let i = 0; i < raw.sqlGate.partitionNotes.length; i++) {
				const rule = raw.sqlGate.partitionNotes[i];
				if (!isRecord(rule)) {
					throw new GatewayError(
						"CONFIG_ERROR",
						`Config field "sqlGate.partitionNotes[${i}]" must be an object.`,
						{ tripCircuit: false },
					);
				}
				assertNoUnknownKeys(
					rule,
					new Set(["table", "archiveRegex", "note"]),
					`sqlGate.partitionNotes[${i}]`,
				);
				const table = requireNonEmptyString(
					rule.table,
					`sqlGate.partitionNotes[${i}].table`,
				).toLowerCase();
				const archiveRegexRaw = requireNonEmptyString(
					rule.archiveRegex,
					`sqlGate.partitionNotes[${i}].archiveRegex`,
				);
				let archiveRegex: RegExp;
				try {
					archiveRegex = new RegExp(archiveRegexRaw, "i");
				} catch (err) {
					throw new GatewayError(
						"CONFIG_ERROR",
						`Invalid regex in sqlGate.partitionNotes[${i}].archiveRegex: ${err instanceof Error ? err.message : String(err)}`,
						{ tripCircuit: false },
					);
				}
				const note = requireNonEmptyString(
					rule.note,
					`sqlGate.partitionNotes[${i}].note`,
				);
				partitionNotes.push({ table, archiveRegex, note });
			}
		}

		sqlGate = {
			singleQueryTools,
			multiRegionByTool,
			allTools,
			defaultDatabase,
			defaultRegions,
			maxExecutionTimeMs,
			partitionNotes,
		};
	}

	const homeDir = env.HOME || os.homedir();
	let spillDir = path.join(homeDir, ".cache", "mcp-gateway", "spill");
	let spillThresholdBytes = DEFAULT_SPILL_THRESHOLD_BYTES;
	let spillMaxFiles = DEFAULT_SPILL_MAX_FILES;

	if (raw.spill !== undefined) {
		if (!isRecord(raw.spill)) {
			throw new GatewayError(
				"CONFIG_ERROR",
				'Config field "spill" must be an object.',
				{ tripCircuit: false },
			);
		}
		assertNoUnknownKeys(raw.spill, ALLOWED_SPILL_KEYS, "spill");
		if (raw.spill.dir !== undefined) {
			spillDir = expandHome(
				requireNonEmptyString(raw.spill.dir, "spill.dir"),
				env,
			);
		}
		spillThresholdBytes = optionalPositiveInt(
			raw.spill.thresholdBytes,
			"spill.thresholdBytes",
			DEFAULT_SPILL_THRESHOLD_BYTES,
		);
		spillMaxFiles = optionalPositiveInt(
			raw.spill.maxFiles,
			"spill.maxFiles",
			DEFAULT_SPILL_MAX_FILES,
		);
	}

	const dedupTtlMs = optionalPositiveInt(
		raw.dedupTtlMs,
		"dedupTtlMs",
		DEFAULT_DEDUP_TTL_MS,
	);
	const circuitBreakerThreshold = optionalPositiveInt(
		raw.circuitBreakerThreshold,
		"circuitBreakerThreshold",
		DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
	);

	return {
		upstream: {
			url: upstreamUrl,
			tokenFile,
			timeoutMs,
			protocolVersion,
		},
		server: {
			name: serverName,
			version: serverVersion,
		},
		passthroughTools,
		passthroughToolSet,
		sqlGate,
		spill: {
			dir: spillDir,
			thresholdBytes: spillThresholdBytes,
			maxFiles: spillMaxFiles,
		},
		dedupTtlMs,
		circuitBreakerThreshold,
	};
}

export function loadGatewayConfigFile(
	configPath: string,
	options: {
		env?: NodeJS.ProcessEnv;
		secrets?: Set<string>;
	} = {},
): ResolvedGatewayConfig {
	const env = options.env ?? process.env;
	const resolvedPath = expandHome(configPath, env);
	let rawText: string;
	try {
		rawText = readFileSync(resolvedPath, "utf8");
	} catch (err) {
		const code =
			isRecord(err) && typeof err.code === "string" ? ` (${err.code})` : "";
		throw new GatewayError(
			"CONFIG_ERROR",
			`Failed to read gateway config at ${resolvedPath}${code}.`,
			{ tripCircuit: false },
		);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText) as unknown;
	} catch (err) {
		throw new GatewayError(
			"CONFIG_ERROR",
			`Invalid JSON in gateway config at ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
			{ tripCircuit: false },
		);
	}

	return parseGatewayConfig(parsed, options);
}
