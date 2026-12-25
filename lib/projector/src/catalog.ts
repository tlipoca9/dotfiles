import path from "node:path";
import {
	CLIENT_IDS,
	type ClientId,
	type HttpAuth,
	type HttpServerSpec,
	type MergedCatalog,
	type ServerSpec,
	type StdioServerSpec,
} from "./types.ts";

const CLIENT_ID_SET: ReadonlySet<string> = new Set(CLIENT_IDS);

const ALLOWED_CATALOG_KEYS: ReadonlySet<string> = new Set([
	"servers",
	"retired",
	"tokens",
]);

const ALLOWED_STDIO_KEYS: ReadonlySet<string> = new Set([
	"kind",
	"command",
	"args",
	"requiresAgeKey",
	"requires_age_key",
	"clients",
	"antigravityEagerTools",
	"antigravity_eager_tools",
	"codexEnabledTools",
	"codex_enabled_tools",
	"codexDisabledTools",
	"codex_disabled_tools",
	"piCliTimeoutSec",
	"pi_cli_timeout_sec",
]);

const ALLOWED_HTTP_KEYS: ReadonlySet<string> = new Set([
	"kind",
	"url",
	"auth",
	"tokenFile",
	"token_file",
	"clients",
	"codexEnabledTools",
	"codex_enabled_tools",
	"codexDisabledTools",
	"codex_disabled_tools",
	"piCliTimeoutSec",
	"pi_cli_timeout_sec",
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isClientId(value: unknown): value is ClientId {
	return typeof value === "string" && CLIENT_ID_SET.has(value);
}

export function normalizeHomeDir(homeDir: string): string {
	if (typeof homeDir !== "string" || homeDir.trim() === "") {
		throw new Error("Invalid homeDir: expected a non-empty absolute path");
	}
	if (!path.isAbsolute(homeDir)) {
		throw new Error(`Invalid homeDir "${homeDir}": expected an absolute path`);
	}
	if (/[\r\n\0]/.test(homeDir)) {
		throw new Error("Invalid homeDir: must not contain control characters");
	}
	return homeDir.length > 1 ? homeDir.replace(/\/+$/, "") : homeDir;
}

export function expandHomePrefix(homeDir: string, rawValue: string): string {
	const normalizedHome = normalizeHomeDir(homeDir);
	if (rawValue === "~") {
		return normalizedHome;
	}
	if (rawValue.startsWith("~/")) {
		return path.join(normalizedHome, rawValue.slice(2));
	}
	return rawValue;
}

export function resolveHomePath(homeDir: string, rawPath: string): string {
	const normalizedHome = normalizeHomeDir(homeDir);
	if (rawPath === "~") {
		return normalizedHome;
	}
	if (rawPath.startsWith("~/")) {
		return path.join(normalizedHome, rawPath.slice(2));
	}
	if (path.isAbsolute(rawPath)) {
		return rawPath;
	}
	return path.join(normalizedHome, rawPath);
}

function readAliasedField(
	raw: Record<string, unknown>,
	camelKey: string,
	snakeKey: string,
	context: string,
): unknown {
	const hasCamel = Object.hasOwn(raw, camelKey) && raw[camelKey] !== undefined;
	const hasSnake = Object.hasOwn(raw, snakeKey) && raw[snakeKey] !== undefined;
	if (hasCamel && hasSnake) {
		throw new Error(
			`${context}: cannot specify both "${camelKey}" and "${snakeKey}"`,
		);
	}
	return hasCamel ? raw[camelKey] : raw[snakeKey];
}

function parseNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${label}: expected a non-empty string`);
	}
	if (/[\r\n\0]/.test(value)) {
		throw new Error(`${label}: must not contain control characters`);
	}
	return value;
}

function parseServerName(name: string, context: string): string {
	if (name.trim() === "" || name !== name.trim() || /[\s\r\n\0]/.test(name)) {
		throw new Error(
			`${context}: invalid server name ${JSON.stringify(name)} (must be non-empty without whitespace or control characters)`,
		);
	}
	return name;
}

function parseNonEmptyStringList(
	value: unknown,
	label: string,
): readonly string[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value)) {
		throw new Error(`${label}: expected an array of strings`);
	}
	const result: string[] = [];
	for (let i = 0; i < value.length; i += 1) {
		result.push(parseNonEmptyString(value[i], `${label}[${i}]`));
	}
	return result;
}

function parseArgsList(
	value: unknown,
	label: string,
): readonly string[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value)) {
		throw new Error(`${label}: expected an array of strings`);
	}
	const result: string[] = [];
	for (let i = 0; i < value.length; i += 1) {
		const item = value[i];
		if (typeof item !== "string") {
			throw new Error(`${label}[${i}]: expected a string`);
		}
		if (/[\r\n\0]/.test(item)) {
			throw new Error(`${label}[${i}]: must not contain control characters`);
		}
		result.push(item);
	}
	return result;
}

function parseClients(
	value: unknown,
	label: string,
): readonly ClientId[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value)) {
		throw new Error(`${label}: expected an array of client IDs`);
	}
	if (value.length === 0) {
		throw new Error(
			`${label}: clients array cannot be empty (omit clients to target all harnesses)`,
		);
	}
	const seen = new Set<ClientId>();
	const clients: ClientId[] = [];
	for (let i = 0; i < value.length; i += 1) {
		const item = value[i];
		if (!isClientId(item)) {
			throw new Error(
				`${label}[${i}]: unknown client ID ${JSON.stringify(item)} (allowed: ${CLIENT_IDS.join(", ")})`,
			);
		}
		if (!seen.has(item)) {
			seen.add(item);
			clients.push(item);
		}
	}
	return clients;
}

function parseTimeoutSec(
	value: unknown,
	label: string,
): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value <= 0
	) {
		throw new Error(`${label}: expected a positive integer number of seconds`);
	}
	return value;
}

function parseTokenFile(value: unknown, label: string): string {
	const tokenFile = parseNonEmptyString(value, label);
	if (tokenFile !== tokenFile.trim()) {
		throw new Error(
			`${label}: tokenFile must not have leading or trailing whitespace`,
		);
	}
	return tokenFile;
}

function parseHttpAuth(raw: Record<string, unknown>, context: string): HttpAuth {
	const rawAuth = raw.auth;
	const topTokenFile = readAliasedField(raw, "tokenFile", "token_file", context);

	if (rawAuth === "none") {
		if (topTokenFile !== undefined) {
			throw new Error(
				`${context}: auth="none" cannot be combined with tokenFile`,
			);
		}
		return "none";
	}

	if (isPlainObject(rawAuth)) {
		const authKeys = Object.keys(rawAuth);
		for (const key of authKeys) {
			if (key !== "kind" && key !== "tokenFile" && key !== "token_file") {
				throw new Error(`${context}.auth: unknown property "${key}"`);
			}
		}
		if (rawAuth.kind !== "bearer") {
			throw new Error(
				`${context}.auth.kind: expected "bearer", got ${JSON.stringify(rawAuth.kind)}`,
			);
		}
		if (topTokenFile !== undefined) {
			throw new Error(
				`${context}: cannot specify top-level tokenFile alongside object auth`,
			);
		}
		const nestedTokenFile = readAliasedField(
			rawAuth,
			"tokenFile",
			"token_file",
			`${context}.auth`,
		);
		if (nestedTokenFile === undefined) {
			throw new Error(
				`${context}.auth: bearer auth requires a non-empty tokenFile`,
			);
		}
		return {
			kind: "bearer",
			tokenFile: parseTokenFile(nestedTokenFile, `${context}.auth.tokenFile`),
		};
	}

	if (rawAuth === "bearer") {
		if (topTokenFile === undefined) {
			throw new Error(
				`${context}: auth="bearer" requires a non-empty tokenFile`,
			);
		}
		return {
			kind: "bearer",
			tokenFile: parseTokenFile(topTokenFile, `${context}.tokenFile`),
		};
	}

	if (rawAuth === undefined) {
		if (topTokenFile === undefined) {
			throw new Error(
				`${context}: HTTP server must declare auth="none" or bearer auth with tokenFile`,
			);
		}
		return {
			kind: "bearer",
			tokenFile: parseTokenFile(topTokenFile, `${context}.tokenFile`),
		};
	}

	throw new Error(
		`${context}.auth: invalid auth value ${JSON.stringify(rawAuth)} (expected "none", "bearer", or { kind: "bearer", tokenFile })`,
	);
}

function parseHttpUrl(value: unknown, label: string): string {
	const urlStr = parseNonEmptyString(value, label);
	let parsed: URL;
	try {
		parsed = new URL(urlStr);
	} catch {
		throw new Error(`${label}: invalid URL ${JSON.stringify(urlStr)}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(
			`${label}: URL must use http:// or https:// protocol, got ${JSON.stringify(parsed.protocol)}`,
		);
	}
	return urlStr;
}

function assertAllowedKeys(
	raw: Record<string, unknown>,
	allowed: ReadonlySet<string>,
	context: string,
): void {
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) {
			throw new Error(`${context}: unknown or disallowed property "${key}"`);
		}
	}
}

export function parseServerSpec(name: string, raw: unknown, catalogLabel: string): ServerSpec {
	const context = `${catalogLabel}.servers.${name}`;
	parseServerName(name, context);
	if (!isPlainObject(raw)) {
		throw new Error(`${context}: expected a server specification object`);
	}

	const hasCommand = Object.hasOwn(raw, "command") && raw.command !== undefined;
	const hasUrl = Object.hasOwn(raw, "url") && raw.url !== undefined;
	if (hasCommand && hasUrl) {
		throw new Error(
			`${context}: ambiguous server entry cannot specify both "command" and "url"`,
		);
	}
	if (!hasCommand && !hasUrl) {
		throw new Error(
			`${context}: server entry must specify either "command" (stdio) or "url" (http)`,
		);
	}

	if (raw.kind !== undefined) {
		const expectedKind = hasCommand ? "stdio" : "http";
		if (raw.kind !== expectedKind) {
			throw new Error(
				`${context}.kind: expected ${JSON.stringify(expectedKind)} to match transport, got ${JSON.stringify(raw.kind)}`,
			);
		}
	}

	const clients = parseClients(raw.clients, `${context}.clients`);
	const codexEnabledTools = parseNonEmptyStringList(
		readAliasedField(raw, "codexEnabledTools", "codex_enabled_tools", context),
		`${context}.codexEnabledTools`,
	);
	const codexDisabledTools = parseNonEmptyStringList(
		readAliasedField(raw, "codexDisabledTools", "codex_disabled_tools", context),
		`${context}.codexDisabledTools`,
	);
	const piCliTimeoutSec = parseTimeoutSec(
		readAliasedField(raw, "piCliTimeoutSec", "pi_cli_timeout_sec", context),
		`${context}.piCliTimeoutSec`,
	);

	if (hasCommand) {
		assertAllowedKeys(raw, ALLOWED_STDIO_KEYS, context);
		const command = parseNonEmptyString(raw.command, `${context}.command`);
		const args = parseArgsList(raw.args, `${context}.args`);
		const rawRequiresAgeKey = readAliasedField(
			raw,
			"requiresAgeKey",
			"requires_age_key",
			context,
		);
		if (
			rawRequiresAgeKey !== undefined &&
			typeof rawRequiresAgeKey !== "boolean"
		) {
			throw new Error(`${context}.requiresAgeKey: expected a boolean`);
		}
		const antigravityEagerTools = parseNonEmptyStringList(
			readAliasedField(
				raw,
				"antigravityEagerTools",
				"antigravity_eager_tools",
				context,
			),
			`${context}.antigravityEagerTools`,
		);

		const spec: StdioServerSpec = {
			kind: "stdio",
			command,
			...(args !== undefined && args.length > 0 ? { args } : {}),
			...(rawRequiresAgeKey !== undefined
				? { requiresAgeKey: rawRequiresAgeKey }
				: {}),
			...(clients !== undefined ? { clients } : {}),
			...(antigravityEagerTools !== undefined &&
			antigravityEagerTools.length > 0
				? { antigravityEagerTools }
				: {}),
			...(codexEnabledTools !== undefined ? { codexEnabledTools } : {}),
			...(codexDisabledTools !== undefined ? { codexDisabledTools } : {}),
			...(piCliTimeoutSec !== undefined ? { piCliTimeoutSec } : {}),
		};
		return spec;
	}

	assertAllowedKeys(raw, ALLOWED_HTTP_KEYS, context);
	const url = parseHttpUrl(raw.url, `${context}.url`);
	const auth = parseHttpAuth(raw, context);

	const spec: HttpServerSpec = {
		kind: "http",
		url,
		auth,
		...(clients !== undefined ? { clients } : {}),
		...(codexEnabledTools !== undefined ? { codexEnabledTools } : {}),
		...(codexDisabledTools !== undefined ? { codexDisabledTools } : {}),
		...(piCliTimeoutSec !== undefined ? { piCliTimeoutSec } : {}),
	};
	return spec;
}

interface ParsedSingleCatalog {
	readonly servers: Record<string, ServerSpec>;
	readonly retired: readonly string[];
}

function parseSingleCatalog(
	raw: unknown,
	label: string,
	allowNullish: boolean,
): ParsedSingleCatalog {
	if (raw === undefined || raw === null) {
		if (allowNullish) {
			return { servers: {}, retired: [] };
		}
		throw new Error(`${label}: expected a catalog object`);
	}
	if (!isPlainObject(raw)) {
		throw new Error(`${label}: expected a catalog object`);
	}
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_CATALOG_KEYS.has(key)) {
			throw new Error(`${label}: unknown top-level catalog property "${key}"`);
		}
	}

	const servers: Record<string, ServerSpec> = {};
	if (raw.servers !== undefined) {
		if (!isPlainObject(raw.servers)) {
			throw new Error(`${label}.servers: expected an object mapping server names to specs`);
		}
		for (const [name, entry] of Object.entries(raw.servers)) {
			servers[name] = parseServerSpec(name, entry, label);
		}
	}

	const retired: string[] = [];
	if (raw.retired !== undefined) {
		if (!Array.isArray(raw.retired)) {
			throw new Error(`${label}.retired: expected an array of server names`);
		}
		for (let i = 0; i < raw.retired.length; i += 1) {
			const item = raw.retired[i];
			if (typeof item !== "string") {
				throw new Error(`${label}.retired[${i}]: expected a string`);
			}
			retired.push(parseServerName(item, `${label}.retired[${i}]`));
		}
	}

	return { servers, retired };
}

export function parseMergedCatalog(input: {
	readonly personalCatalog: unknown;
	readonly workCatalog?: unknown;
}): MergedCatalog {
	const personal = parseSingleCatalog(
		input.personalCatalog,
		"personalCatalog",
		false,
	);
	const work = parseSingleCatalog(input.workCatalog, "workCatalog", true);

	const mergedServers: Record<string, ServerSpec> = { ...personal.servers };
	for (const [name, spec] of Object.entries(work.servers)) {
		if (Object.hasOwn(mergedServers, name)) {
			throw new Error(
				`Duplicate MCP server "${name}" declared in both personalCatalog and workCatalog`,
			);
		}
		mergedServers[name] = spec;
	}

	const retiredSet = new Set<string>();
	const retired: string[] = [];
	for (const name of [...personal.retired, ...work.retired]) {
		if (!retiredSet.has(name)) {
			retiredSet.add(name);
			retired.push(name);
		}
	}

	for (const name of retired) {
		if (Object.hasOwn(mergedServers, name)) {
			throw new Error(
				`Ambiguous MCP catalog: server "${name}" is declared in both active servers and retired list`,
			);
		}
	}

	return {
		servers: mergedServers,
		retired,
	};
}

export function validateBearerToken(
	token: unknown,
	label: string,
): string {
	if (typeof token !== "string") {
		throw new Error(`Invalid MCP bearer token for ${label}: expected a string`);
	}
	if (token.trim() === "") {
		throw new Error(`Invalid MCP bearer token for ${label}: token is empty`);
	}
	if (token.includes("\r") || token.includes("\n") || token.includes("\0")) {
		throw new Error(
			`Invalid MCP bearer token for ${label}: token must not contain newline or NUL characters`,
		);
	}
	if (/^bearer\s+/i.test(token)) {
		throw new Error(
			`Invalid MCP bearer token for ${label}: token must be raw without a "Bearer " prefix`,
		);
	}
	return token;
}

export function parseTokens(
	rawTokens: unknown,
): Readonly<Record<string, string>> {
	if (rawTokens === undefined || rawTokens === null) {
		return {};
	}
	if (!isPlainObject(rawTokens)) {
		throw new Error("Invalid tokens map: expected a JSON object mapping tokenFile to token string");
	}
	const validated: Record<string, string> = {};
	for (const [tokenFile, value] of Object.entries(rawTokens)) {
		const validKey = parseTokenFile(tokenFile, `tokens[${JSON.stringify(tokenFile)}]`);
		validated[validKey] = validateBearerToken(value, validKey);
	}
	return validated;
}

export function requireBearerToken(
	serverName: string,
	tokenFile: string,
	tokens: Readonly<Record<string, string>>,
): string {
	if (!Object.hasOwn(tokens, tokenFile)) {
		throw new Error(
			`Missing MCP bearer token for server "${serverName}" (${tokenFile})`,
		);
	}
	return validateBearerToken(tokens[tokenFile], `${serverName} (${tokenFile})`);
}

export function isServerActiveForClient(
	spec: ServerSpec,
	client: ClientId,
	hasAgeKey: boolean,
): boolean {
	if (spec.kind === "stdio" && spec.requiresAgeKey === true && !hasAgeKey) {
		return false;
	}
	if (spec.clients !== undefined && !spec.clients.includes(client)) {
		return false;
	}
	return true;
}
