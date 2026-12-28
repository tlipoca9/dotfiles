import path from "node:path";
import {
	expandHomePrefix,
	isClientId,
	isPlainObject,
	isServerActiveForClient,
	normalizeHomeDir,
	requireBearerToken,
	resolveHomePath,
	validateBearerToken,
} from "./catalog.ts";
import { projectCodexToml } from "./codex-toml.ts";
import type { ProjectMcpOptions, ServerSpec } from "./types.ts";

const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

const ANTIGRAVITY_STDIO_STRIP = [
	"url",
	"serverUrl",
	"headers",
	"auth",
	"type",
	"env",
	"args",
	"cwd",
	"variables",
] as const;

const ANTIGRAVITY_HTTP_STRIP = [
	"command",
	"args",
	"cwd",
	"env",
	"type",
	"auth",
	"serverUrl",
	"bearerToken",
	"bearerTokenEnv",
	"bearerTokenStore",
	"variables",
] as const;

const CURSOR_STDIO_STRIP = [
	"url",
	"headers",
	"auth",
	"type",
	"env",
	"args",
	"cwd",
] as const;

const CURSOR_HTTP_STRIP = [
	"command",
	"args",
	"cwd",
	"env",
	"type",
	"auth",
	"bearerToken",
	"bearerTokenEnv",
	"bearerTokenStore",
] as const;

const PI_CLI_LEGACY_STRIP = [
	"auth",
	"bearerToken",
	"bearerTokenEnv",
	"bearerTokenStore",
	"httpTransport",
	"requestTimeoutMs",
	"lifecycle",
	"transportType",
	"socket",
	"requestHeadersCommand",
] as const;

const PI_CLI_STDIO_STRIP = ["url", "headers", "oauth", "env", "args", "cwd"] as const;
const PI_CLI_HTTP_STRIP = ["command", "args", "cwd", "env", "oauth"] as const;

const PI_CLI_DEFAULT_STDIO_TIMEOUT_SEC = 600;
const MCP_GATEWAY_REL_PATH = ".local/bin/mcp-gateway";

function shellQuote(value: string): string {
	if (value === "") {
		return "''";
	}
	if (SAFE_SHELL_TOKEN_RE.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function parseJsonConfig(
	existingText: string,
	clientLabel: string,
): Record<string, unknown> {
	let parsed: unknown;
	if (existingText.trim() === "") {
		parsed = {};
	} else {
		try {
			parsed = JSON.parse(existingText);
		} catch {
			// Omit raw JSON.parse details so malformed secret fields cannot echo to stderr.
			throw new Error(`${clientLabel} MCP config is not valid JSON`);
		}
	}
	if (!isPlainObject(parsed)) {
		throw new Error(`${clientLabel} MCP config must contain a JSON object`);
	}
	return { ...parsed };
}

function getExistingMcpServers(
	config: Record<string, unknown>,
	clientLabel: string,
): Record<string, unknown> {
	if (config.mcpServers === undefined) {
		return {};
	}
	if (!isPlainObject(config.mcpServers)) {
		throw new Error(
			`${clientLabel} MCP config field "mcpServers" must be a JSON object`,
		);
	}
	return { ...config.mcpServers };
}

function stripKeys(
	target: Record<string, unknown>,
	keys: readonly string[],
): void {
	for (const key of keys) {
		delete target[key];
	}
}

function cloneNonAuthHeaders(existingHeaders: unknown): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	if (!isPlainObject(existingHeaders)) {
		return result;
	}
	for (const [key, value] of Object.entries(existingHeaders)) {
		if (key.toLowerCase() !== "authorization") {
			result[key] = value;
		}
	}
	return result;
}

function expandStdioArgs(
	homeDir: string,
	args: readonly string[] | undefined,
): string[] | undefined {
	if (!args || args.length === 0) {
		return undefined;
	}
	return args.map((arg) => expandHomePrefix(homeDir, arg));
}

function mergeAntigravityServer(
	existing: unknown,
	name: string,
	spec: ServerSpec,
	homeDir: string,
	tokens: Readonly<Record<string, string>>,
): Record<string, unknown> {
	const server: Record<string, unknown> = isPlainObject(existing)
		? { ...existing }
		: {};

	if (spec.kind === "stdio") {
		const existingTools = server.tools;
		stripKeys(server, ANTIGRAVITY_STDIO_STRIP);
		delete server.command;
		if (spec.antigravityEagerTools && spec.antigravityEagerTools.length > 0) {
			delete server.tools;
		}
		server.command = resolveHomePath(homeDir, spec.command);
		const expandedArgs = expandStdioArgs(homeDir, spec.args);
		if (expandedArgs !== undefined) {
			server.args = expandedArgs;
		}
		if (spec.antigravityEagerTools && spec.antigravityEagerTools.length > 0) {
			const toolsMap: Record<string, unknown> = isPlainObject(existingTools)
				? { ...existingTools }
				: {};
			for (const toolName of spec.antigravityEagerTools) {
				const existingEntry = toolsMap[toolName];
				const entry: Record<string, unknown> = isPlainObject(existingEntry)
					? { ...existingEntry }
					: {};
				entry.eager = true;
				toolsMap[toolName] = entry;
			}
			server.tools = toolsMap;
		}
		return server;
	}

	const headers = cloneNonAuthHeaders(server.headers);
	stripKeys(server, ANTIGRAVITY_HTTP_STRIP);
	delete server.url;
	delete server.headers;
	server.url = spec.url;
	if (spec.auth !== "none") {
		const token = requireBearerToken(name, spec.auth.tokenFile, tokens);
		headers.Authorization = `Bearer ${token}`;
	}
	if (Object.keys(headers).length > 0) {
		server.headers = headers;
	}
	return server;
}

function mergeCursorServer(
	existing: unknown,
	name: string,
	spec: ServerSpec,
	homeDir: string,
	tokens: Readonly<Record<string, string>>,
): Record<string, unknown> {
	const server: Record<string, unknown> = isPlainObject(existing)
		? { ...existing }
		: {};

	if (spec.kind === "stdio") {
		stripKeys(server, CURSOR_STDIO_STRIP);
		delete server.command;
		server.command = resolveHomePath(homeDir, spec.command);
		const expandedArgs = expandStdioArgs(homeDir, spec.args);
		if (expandedArgs !== undefined) {
			server.args = expandedArgs;
		}
		return server;
	}

	const headers = cloneNonAuthHeaders(server.headers);
	stripKeys(server, CURSOR_HTTP_STRIP);
	delete server.url;
	delete server.headers;
	server.url = spec.url;
	if (spec.auth !== "none") {
		const token = requireBearerToken(name, spec.auth.tokenFile, tokens);
		headers.Authorization = `Bearer ${token}`;
	}
	if (Object.keys(headers).length > 0) {
		server.headers = headers;
	}
	return server;
}

function mergePiCliServer(
	existing: unknown,
	spec: ServerSpec,
	homeDir: string,
): Record<string, unknown> {
	const server: Record<string, unknown> = isPlainObject(existing)
		? { ...existing }
		: {};

	stripKeys(server, PI_CLI_LEGACY_STRIP);

	if (spec.kind === "stdio") {
		stripKeys(server, PI_CLI_STDIO_STRIP);
		delete server.command;
		delete server.timeout;
		server.command = resolveHomePath(homeDir, spec.command);
		const expandedArgs = expandStdioArgs(homeDir, spec.args);
		if (expandedArgs !== undefined) {
			server.args = expandedArgs;
		}
		server.timeout = spec.piCliTimeoutSec ?? PI_CLI_DEFAULT_STDIO_TIMEOUT_SEC;
		return server;
	}

	const headers = cloneNonAuthHeaders(server.headers);
	stripKeys(server, PI_CLI_HTTP_STRIP);
	delete server.url;
	delete server.headers;
	if (spec.piCliTimeoutSec !== undefined) {
		delete server.timeout;
	}
	server.url = spec.url;
	if (spec.auth !== "none") {
		const absTokenPath = resolveHomePath(homeDir, spec.auth.tokenFile);
		headers.Authorization = `!echo Bearer $(/bin/cat ${shellQuote(absTokenPath)})`;
	}
	if (Object.keys(headers).length > 0) {
		server.headers = headers;
	}
	if (spec.piCliTimeoutSec !== undefined) {
		server.timeout = spec.piCliTimeoutSec;
	}
	return server;
}

function mergeGatewayBackedServer(
	existing: unknown,
	spec: ServerSpec,
	homeDir: string,
): Record<string, unknown> {
	const server: Record<string, unknown> = {};
	if (isPlainObject(existing) && typeof existing.enabled === "boolean") {
		server.enabled = existing.enabled;
	}

	if (spec.kind === "stdio") {
		server.command = resolveHomePath(homeDir, spec.command);
		const expandedArgs = expandStdioArgs(homeDir, spec.args);
		if (expandedArgs !== undefined) {
			server.args = expandedArgs;
		}
		return server;
	}

	if (spec.auth === "none") {
		server.url = spec.url;
		return server;
	}

	server.command = path.join(homeDir, MCP_GATEWAY_REL_PATH);
	server.args = [
		"--passthrough",
		"--url",
		spec.url,
		"--token-file",
		resolveHomePath(homeDir, spec.auth.tokenFile),
	];
	return server;
}

function validateProvidedTokens(tokens: Readonly<Record<string, string>>): void {
	for (const [tokenFile, tokenValue] of Object.entries(tokens)) {
		validateBearerToken(tokenValue, tokenFile);
	}
}

function getExistingManagedServers(
	config: Record<string, unknown>,
	clientLabel: string,
): readonly string[] {
	if (config.managedServers === undefined) {
		return [];
	}
	if (
		!Array.isArray(config.managedServers) ||
		!config.managedServers.every((entry) => typeof entry === "string")
	) {
		throw new Error(
			`${clientLabel} MCP config field "managedServers" must be an array of strings`,
		);
	}
	return config.managedServers;
}

export function projectMcpConfig(options: ProjectMcpOptions): string {
	if (!isClientId(options.client)) {
		throw new Error(`Unsupported MCP client ID: ${String(options.client)}`);
	}
	const homeDir = normalizeHomeDir(options.homeDir);
	validateProvidedTokens(options.tokens);

	const activeServers: Array<readonly [string, ServerSpec]> = [];
	const removedSet = new Set<string>(options.catalog.retired);

	for (const [name, spec] of Object.entries(options.catalog.servers)) {
		if (isServerActiveForClient(spec, options.client, options.hasAgeKey)) {
			activeServers.push([name, spec]);
		} else {
			removedSet.add(name);
		}
	}

	const removedNames = [...removedSet];

	if (options.client === "codex") {
		return projectCodexToml({
			existingText: options.existingText,
			activeServers,
			removedNames,
			tokens: options.tokens,
			homeDir,
			pathEnv: options.codexPathEnv,
		});
	}

	const clientLabels = {
		antigravity: "Antigravity",
		cursor: "Cursor",
		"pi-cli": "Pi CLI",
		"pi-roam": "Pi Roam",
		"paseo-mcp": "Paseo MCP",
	} as const;
	const label = clientLabels[options.client];

	const config = parseJsonConfig(options.existingText, label);
	const servers = getExistingMcpServers(config, label);
	const previouslyManaged =
		options.client === "paseo-mcp"
			? getExistingManagedServers(config, label)
			: [];
	const activeNameSet = new Set(activeServers.map(([name]) => name));

	for (const name of removedNames) {
		delete servers[name];
	}
	for (const name of previouslyManaged) {
		if (!activeNameSet.has(name)) {
			delete servers[name];
		}
	}

	for (const [name, spec] of activeServers) {
		const existing = servers[name];
		switch (options.client) {
			case "antigravity":
				servers[name] = mergeAntigravityServer(
					existing,
					name,
					spec,
					homeDir,
					options.tokens,
				);
				break;
			case "cursor":
				servers[name] = mergeCursorServer(
					existing,
					name,
					spec,
					homeDir,
					options.tokens,
				);
				break;
			case "pi-cli":
				servers[name] = mergePiCliServer(existing, spec, homeDir);
				break;
			case "pi-roam":
			case "paseo-mcp":
				servers[name] = mergeGatewayBackedServer(existing, spec, homeDir);
				break;
		}
	}

	config.mcpServers = servers;
	if (options.client === "paseo-mcp") {
		config.managedServers = [...activeNameSet].sort((a, b) => a.localeCompare(b));
	}
	return `${JSON.stringify(config, null, 2)}\n`;
}
