import { spawnSync } from "node:child_process";
import {
	expandHomePrefix,
	isPlainObject,
	requireBearerToken,
	resolveHomePath,
} from "./catalog.ts";
import type { ServerSpec } from "./types.ts";

export const DISABLED_BUNDLED_PLUGINS = [
	"browser@openai-bundled",
	"chrome@openai-bundled",
	"computer-use@openai-bundled",
	"unified-computer-use@openai-bundled",
] as const;

const HOMEBREW_PATH_PREFIX = "/opt/homebrew/bin:/usr/local/bin";
const BUN_TOML_SCRIPT =
	'const fs = require("node:fs"); console.log(JSON.stringify(Bun.TOML.parse(fs.readFileSync(0, "utf8"))));';

const ANY_TABLE_RE =
	/^[ \t]*(?:\[\[([^\]\r\n]+)\]\]|\[([^\]\r\n]+)\])[ \t]*(?:#.*)?$/gm;
const TOML_KEY_SEGMENT_RE =
	/[ \t]*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))[ \t]*/y;
const FIELD_RE = /^[ \t]*([A-Za-z0-9_-]+)[ \t]*=/;
const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

interface TomlTableMatch {
	readonly start: number;
	readonly end: number;
	readonly isArrayOfTables: boolean;
	readonly rawHeader: string;
	readonly parts: readonly string[] | null;
}

type TomlFieldValue =
	| string
	| number
	| boolean
	| readonly string[]
	| Readonly<Record<string, string>>;

function redactBearerInError(text: string): string {
	return text.replace(/Bearer\s+[^\s"',}]+/gi, "Bearer [REDACTED]");
}

function buildValidatorPath(pathEnvOverride?: string): string {
	if (pathEnvOverride !== undefined) {
		return pathEnvOverride;
	}
	const currentPath = process.env.PATH ?? "";
	if (!currentPath) {
		return HOMEBREW_PATH_PREFIX;
	}
	if (
		currentPath === HOMEBREW_PATH_PREFIX ||
		currentPath.startsWith(`${HOMEBREW_PATH_PREFIX}:`)
	) {
		return currentPath;
	}
	return `${HOMEBREW_PATH_PREFIX}:${currentPath}`;
}

export function parseCodexToml(
	tomlText: string,
	options?: { readonly stage?: "input" | "generated"; readonly pathEnv?: string },
): Record<string, unknown> {
	const stage = options?.stage ?? "input";
	const env = {
		...process.env,
		PATH: buildValidatorPath(options?.pathEnv),
	};
	const result = spawnSync("bun", ["-e", BUN_TOML_SCRIPT], {
		input: tomlText,
		encoding: "utf8",
		env,
	});

	if (result.error) {
		throw new Error(
			`Failed to execute bun for Codex TOML (${stage}) validation: ${result.error.message}. Ensure Homebrew bun (providing Bun.TOML.parse) is installed.`,
		);
	}
	if (result.status !== 0) {
		const stderr = redactBearerInError((result.stderr ?? "").trim());
		const detail =
			stderr ||
			(result.signal
				? `bun terminated by signal ${result.signal}`
				: `bun exited with code ${String(result.status)}`);
		throw new Error(
			`Codex ${stage} config failed strict TOML 1.0 validation via Bun.TOML: ${detail}`,
		);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Codex ${stage} TOML validator returned malformed JSON: ${detail}`,
		);
	}
	if (!isPlainObject(parsed)) {
		throw new Error(`Codex ${stage} TOML must parse to a top-level table`);
	}
	return parsed;
}

export function parseTomlKey(raw: string): readonly string[] | null {
	const parts: string[] = [];
	let pos = 0;
	const length = raw.length;
	while (pos < length) {
		TOML_KEY_SEGMENT_RE.lastIndex = pos;
		const match = TOML_KEY_SEGMENT_RE.exec(raw);
		if (match === null) {
			return null;
		}
		if (match[1] !== undefined) {
			try {
				parts.push(JSON.parse(`"${match[1]}"`) as string);
			} catch {
				return null;
			}
		} else if (match[2] !== undefined) {
			parts.push(match[2]);
		} else if (match[3] !== undefined) {
			parts.push(match[3]);
		} else {
			return null;
		}
		pos = TOML_KEY_SEGMENT_RE.lastIndex;
		if (pos === length) {
			return parts;
		}
		if (raw[pos] !== ".") {
			return null;
		}
		pos += 1;
	}
	return null;
}

function keysEqual(
	a: readonly string[] | null,
	b: readonly string[],
): boolean {
	if (a === null || a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) {
			return false;
		}
	}
	return true;
}

function formatTomlKeySegment(segment: string): string {
	return BARE_KEY_RE.test(segment) ? segment : JSON.stringify(segment);
}

function findTables(config: string): TomlTableMatch[] {
	const matches: TomlTableMatch[] = [];
	ANY_TABLE_RE.lastIndex = 0;
	let match = ANY_TABLE_RE.exec(config);
	while (match !== null) {
		const isArrayOfTables = match[1] !== undefined;
		const rawHeader = match[1] ?? match[2] ?? "";
		matches.push({
			start: match.index,
			end: match.index + match[0].length,
			isArrayOfTables,
			rawHeader,
			parts: parseTomlKey(rawHeader),
		});
		match = ANY_TABLE_RE.exec(config);
	}
	return matches;
}

function splitLinesWithEnds(text: string): string[] {
	if (text === "") {
		return [];
	}
	const lines: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === "\n") {
			lines.push(text.slice(start, i + 1));
			start = i + 1;
		}
	}
	if (start < text.length) {
		lines.push(text.slice(start));
	}
	return lines;
}

function bracketBalanceDelta(line: string): number {
	let delta = 0;
	let inBasicString = false;
	let inLiteralString = false;
	let escaped = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (inBasicString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inBasicString = false;
			}
			continue;
		}
		if (inLiteralString) {
			if (ch === "'") {
				inLiteralString = false;
			}
			continue;
		}
		if (ch === "#") {
			break;
		}
		if (ch === '"') {
			inBasicString = true;
		} else if (ch === "'") {
			inLiteralString = true;
		} else if (ch === "[" || ch === "{") {
			delta += 1;
		} else if (ch === "]" || ch === "}") {
			delta -= 1;
		}
	}
	return delta;
}

function stripFieldsByPredicate(
	body: string,
	shouldRemoveLine: (line: string) => boolean,
): string {
	const lines = splitLinesWithEnds(body);
	const kept: string[] = [];
	let skipDepth = 0;
	for (const line of lines) {
		if (skipDepth > 0) {
			skipDepth += bracketBalanceDelta(line);
			if (skipDepth < 0) {
				skipDepth = 0;
			}
			continue;
		}
		if (shouldRemoveLine(line)) {
			const eqIdx = line.indexOf("=");
			const rhs = eqIdx >= 0 ? line.slice(eqIdx + 1) : line;
			const delta = bracketBalanceDelta(rhs);
			if (delta > 0) {
				skipDepth = delta;
			}
			continue;
		}
		kept.push(line);
	}
	return kept.join("");
}

function appendTable(config: string, header: string, rendered: string): string {
	if (config.trim() === "") {
		return `[${header}]\n${rendered}`;
	}
	return `${config.replace(/\n+$/, "")}\n\n[${header}]\n${rendered}`;
}

function removeTableMatches(
	config: string,
	predicate: (table: TomlTableMatch) => boolean,
): string {
	let current = config;
	for (;;) {
		const tables = findTables(current);
		const targetIndex = tables.findIndex(predicate);
		if (targetIndex === -1) {
			return current;
		}
		const target = tables[targetIndex];
		const nextTable = tables[targetIndex + 1];
		const start = target.start;
		const end = nextTable ? nextTable.start : current.length;
		const prefix = current.slice(0, start);
		const suffix = current.slice(end);
		if (prefix.trim() === "") {
			current = suffix.replace(/^\n+/, "");
		} else if (suffix === "") {
			current = `${prefix.replace(/\n+$/, "")}\n`;
		} else {
			current = prefix + suffix;
		}
	}
}

function removeDirectServerEntries(config: string, name: string): string {
	let current = config;

	// Remove dotted entries before the first table header (e.g. mcp_servers.<name>.url = ...)
	const initialTables = findTables(current);
	const rootEnd = initialTables.length > 0 ? initialTables[0].start : current.length;
	const rootSection = current.slice(0, rootEnd);
	const cleanedRoot = stripFieldsByPredicate(rootSection, (line) => {
		if (line.trimStart().startsWith("#")) {
			return false;
		}
		const eqIdx = line.indexOf("=");
		if (eqIdx === -1) {
			return false;
		}
		const lhsParts = parseTomlKey(line.slice(0, eqIdx));
		return (
			lhsParts !== null &&
			lhsParts.length >= 2 &&
			lhsParts[0] === "mcp_servers" &&
			lhsParts[1] === name
		);
	});
	if (cleanedRoot !== rootSection) {
		current = cleanedRoot + current.slice(rootEnd);
	}

	// Remove direct entries inside [mcp_servers]
	const tables = findTables(current);
	for (let i = 0; i < tables.length; i += 1) {
		const table = tables[i];
		if (table.isArrayOfTables || !keysEqual(table.parts, ["mcp_servers"])) {
			continue;
		}
		const nextTable = tables[i + 1];
		const end = nextTable ? nextTable.start : current.length;
		const body = current.slice(table.end, end);
		const cleanedBody = stripFieldsByPredicate(body, (line) => {
			if (line.trimStart().startsWith("#")) {
				return false;
			}
			const eqIdx = line.indexOf("=");
			if (eqIdx === -1) {
				return false;
			}
			const lhsParts = parseTomlKey(line.slice(0, eqIdx));
			return lhsParts !== null && lhsParts.length >= 1 && lhsParts[0] === name;
		});
		current = current.slice(0, table.end) + cleanedBody + current.slice(end);
		break;
	}

	return current;
}

function removeServer(config: string, name: string): string {
	const withoutTables = removeTableMatches(
		config,
		(table) =>
			table.parts !== null &&
			table.parts.length >= 2 &&
			table.parts[0] === "mcp_servers" &&
			table.parts[1] === name,
	);
	return removeDirectServerEntries(withoutTables, name);
}

function renderField(key: string, value: TomlFieldValue): string {
	if (isPlainObject(value)) {
		const entries = Object.entries(value)
			.map(
				([entryKey, entryValue]) =>
					`${formatTomlKeySegment(entryKey)} = ${JSON.stringify(entryValue)}`,
			)
			.join(", ");
		return `${key} = { ${entries} }\n`;
	}
	if (Array.isArray(value)) {
		const items = value.map((item) => JSON.stringify(item)).join(", ");
		return `${key} = [${items}]\n`;
	}
	return `${key} = ${JSON.stringify(value)}\n`;
}

function buildManagedFields(
	name: string,
	spec: ServerSpec,
	homeDir: string,
	tokens: Readonly<Record<string, string>>,
): Record<string, TomlFieldValue> {
	const fields: Record<string, TomlFieldValue> = {};
	if (spec.kind === "stdio") {
		fields.command = resolveHomePath(homeDir, spec.command);
		if (spec.args && spec.args.length > 0) {
			fields.args = spec.args.map((arg) => expandHomePrefix(homeDir, arg));
		}
		fields.startup_timeout_sec = 120;
		fields.tool_timeout_sec = 600;
	} else {
		fields.url = spec.url;
		if (spec.auth !== "none") {
			const token = requireBearerToken(name, spec.auth.tokenFile, tokens);
			fields.http_headers = {
				Authorization: `Bearer ${token}`,
			};
		}
	}

	if (spec.codexEnabledTools !== undefined) {
		fields.enabled_tools = [...spec.codexEnabledTools];
	}
	if (spec.codexDisabledTools !== undefined) {
		fields.disabled_tools = [...spec.codexDisabledTools];
	}
	return fields;
}

function updateServerTable(
	config: string,
	name: string,
	fields: Record<string, TomlFieldValue>,
): string {
	// Clear any conflicting direct inline entry under [mcp_servers] or managed subtable [mcp_servers.<name>.http_headers]
	let current = removeDirectServerEntries(config, name);
	current = removeTableMatches(
		current,
		(table) =>
			table.parts !== null &&
			table.parts.length >= 3 &&
			table.parts[0] === "mcp_servers" &&
			table.parts[1] === name &&
			table.parts[2] === "http_headers",
	);

	const tables = findTables(current);
	const header = `mcp_servers.${formatTomlKeySegment(name)}`;
	const targetIndex = tables.findIndex(
		(table) =>
			!table.isArrayOfTables && keysEqual(table.parts, ["mcp_servers", name]),
	);

	const rendered = Object.entries(fields)
		.map(([key, value]) => renderField(key, value))
		.join("");

	if (targetIndex === -1) {
		return appendTable(current, header, rendered);
	}

	const target = tables[targetIndex];
	const nextTable = tables[targetIndex + 1];
	const end = nextTable ? nextTable.start : current.length;
	const rawBody = current.slice(target.end, end);
	const body = rawBody.startsWith("\n") ? rawBody.slice(1) : rawBody;

	const removedKeys = new Set<string>([
		"url",
		"command",
		"args",
		"http_headers",
		"http_headers_helper",
		"env_http_headers",
		"bearer_token_env_var",
		"enabled_tools",
		"disabled_tools",
	]);
	if (Object.hasOwn(fields, "command")) {
		removedKeys.add("startup_timeout_sec");
		removedKeys.add("tool_timeout_sec");
	}

	const kept = stripFieldsByPredicate(body, (line) => {
		const fieldMatch = FIELD_RE.exec(line);
		return fieldMatch !== null && removedKeys.has(fieldMatch[1]);
	});

	return `${current.slice(0, target.end)}\n${rendered}${kept}${current.slice(end)}`;
}

function enableMultiAgentV2(config: string): string {
	const tables = findTables(config);
	const targetIndex = tables.findIndex(
		(table) => !table.isArrayOfTables && keysEqual(table.parts, ["features"]),
	);
	if (targetIndex === -1) {
		return appendTable(config, "features", "multi_agent_v2 = true\n");
	}

	const target = tables[targetIndex];
	const nextTable = tables[targetIndex + 1];
	const end = nextTable ? nextTable.start : config.length;
	const rawBody = config.slice(target.end, end);
	const body = rawBody.startsWith("\n") ? rawBody.slice(1) : rawBody;

	const kept = stripFieldsByPredicate(body, (line) => {
		const fieldMatch = FIELD_RE.exec(line);
		return (
			fieldMatch !== null &&
			(fieldMatch[1] === "multi_agent" || fieldMatch[1] === "multi_agent_v2")
		);
	});

	return `${config.slice(0, target.end)}\nmulti_agent_v2 = true\n${kept}${config.slice(end)}`;
}

function setTableEnabled(
	config: string,
	targetParts: readonly string[],
	header: string,
	enabled: boolean,
	create: boolean,
): string {
	const tables = findTables(config);
	const targetIndex = tables.findIndex(
		(table) => !table.isArrayOfTables && keysEqual(table.parts, targetParts),
	);
	const rendered = `enabled = ${enabled ? "true" : "false"}\n`;

	if (targetIndex === -1) {
		if (!create) {
			return config;
		}
		return appendTable(config, header, rendered);
	}

	const target = tables[targetIndex];
	const nextTable = tables[targetIndex + 1];
	const end = nextTable ? nextTable.start : config.length;
	const rawBody = config.slice(target.end, end);
	const body = rawBody.startsWith("\n") ? rawBody.slice(1) : rawBody;

	const kept = stripFieldsByPredicate(body, (line) => {
		const fieldMatch = FIELD_RE.exec(line);
		return fieldMatch !== null && fieldMatch[1] === "enabled";
	});

	return `${config.slice(0, target.end)}\n${rendered}${kept}${config.slice(end)}`;
}

function disableBuiltinAutomation(config: string): string {
	let current = config;
	for (const pluginName of DISABLED_BUNDLED_PLUGINS) {
		current = setTableEnabled(
			current,
			["plugins", pluginName],
			`plugins.${JSON.stringify(pluginName)}`,
			false,
			true,
		);
	}
	current = setTableEnabled(
		current,
		["mcp_servers", "computer-use"],
		"mcp_servers.computer-use",
		false,
		false,
	);
	return current;
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true;
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) {
			return false;
		}
		for (let i = 0; i < a.length; i += 1) {
			if (!deepEqual(a[i], b[i])) {
				return false;
			}
		}
		return true;
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) {
			return false;
		}
		for (const key of keysA) {
			if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) {
				return false;
			}
		}
		return true;
	}
	return false;
}

export function projectCodexToml(options: {
	readonly existingText: string;
	readonly activeServers: readonly (readonly [string, ServerSpec])[];
	readonly removedNames: readonly string[];
	readonly tokens: Readonly<Record<string, string>>;
	readonly homeDir: string;
	readonly pathEnv?: string;
}): string {
	const normalizedInput = options.existingText.replace(/\r\n/g, "\n");
	parseCodexToml(normalizedInput, { stage: "input", pathEnv: options.pathEnv });

	const expectedFields = new Map<string, Record<string, TomlFieldValue>>();
	for (const [name, spec] of options.activeServers) {
		expectedFields.set(
			name,
			buildManagedFields(name, spec, options.homeDir, options.tokens),
		);
	}

	let config = normalizedInput;
	for (const name of options.removedNames) {
		config = removeServer(config, name);
	}

	config = enableMultiAgentV2(config);
	config = disableBuiltinAutomation(config);

	for (const [name, fields] of expectedFields) {
		config = updateServerTable(config, name, fields);
	}

	const parsed = parseCodexToml(config, {
		stage: "generated",
		pathEnv: options.pathEnv,
	});

	const parsedFeatures = isPlainObject(parsed.features) ? parsed.features : {};
	if (parsedFeatures.multi_agent_v2 !== true) {
		throw new Error("Codex verification failed: features.multi_agent_v2 is not true");
	}

	const parsedServers = isPlainObject(parsed.mcp_servers)
		? parsed.mcp_servers
		: {};
	for (const name of options.removedNames) {
		if (Object.hasOwn(parsedServers, name)) {
			throw new Error(
				`Codex verification failed: removed MCP server "${name}" is still present`,
			);
		}
	}

	for (const [name, fields] of expectedFields) {
		const renderedServer = parsedServers[name];
		if (!isPlainObject(renderedServer)) {
			throw new Error(
				`Codex verification failed: MCP server "${name}" missing from parsed TOML`,
			);
		}
		for (const [key, expectedValue] of Object.entries(fields)) {
			if (!deepEqual(renderedServer[key], expectedValue)) {
				throw new Error(
					`Codex verification failed: MCP server "${name}" field "${key}" did not render as expected`,
				);
			}
		}
		if (Object.hasOwn(fields, "command") && !Object.hasOwn(fields, "args")) {
			if (Object.hasOwn(renderedServer, "args")) {
				throw new Error(
					`Codex verification failed: MCP server "${name}" retained stale "args"`,
				);
			}
		}
		if (Object.hasOwn(fields, "url") && !Object.hasOwn(fields, "http_headers")) {
			if (Object.hasOwn(renderedServer, "http_headers")) {
				throw new Error(
					`Codex verification failed: MCP server "${name}" retained stale "http_headers"`,
				);
			}
		}
	}

	const parsedPlugins = isPlainObject(parsed.plugins) ? parsed.plugins : {};
	for (const pluginName of DISABLED_BUNDLED_PLUGINS) {
		const pluginTable = parsedPlugins[pluginName];
		if (!isPlainObject(pluginTable) || pluginTable.enabled !== false) {
			throw new Error(
				`Codex verification failed: bundled plugin "${pluginName}" was not disabled`,
			);
		}
	}

	if (Object.hasOwn(parsedServers, "computer-use")) {
		const computerUse = parsedServers["computer-use"];
		if (!isPlainObject(computerUse) || computerUse.enabled !== false) {
			throw new Error(
				'Codex verification failed: MCP server "computer-use" was not disabled',
			);
		}
	}

	return config;
}
