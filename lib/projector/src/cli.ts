import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	isClientId,
	isPlainObject,
	normalizeHomeDir,
	parseMergedCatalog,
	parseTokens,
} from "./catalog.ts";
import { projectPiSettings } from "./pi-settings.ts";
import { projectMcpConfig } from "./project-mcp.ts";
import { CLIENT_IDS, type ClientId, type McpProjectorPayload } from "./types.ts";

const ALLOWED_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
	"homeDir",
	"hasAgeKey",
	"work",
	"personalCatalog",
	"workCatalog",
	"tokens",
]);

type ParsedCliArgs =
	| { readonly mode: "mcp"; readonly client: ClientId }
	| { readonly mode: "pi-settings"; readonly homeDir: string };

const USAGE = [
	"Usage:",
	`  node cli.ts --mcp --client <${CLIENT_IDS.join("|")}>   (existing file on fd 0, payload JSON on fd 3)`,
	"  node cli.ts --pi-settings --home-dir <abs-dir>  (existing JSON on fd 0)",
].join("\n");

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	let mode: "mcp" | "pi-settings" | undefined;
	let clientRaw: string | undefined;
	let homeDirRaw: string | undefined;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--mcp") {
			if (mode !== undefined) {
				throw new Error(`Conflicting or duplicate mode flag "${arg}".\n${USAGE}`);
			}
			mode = "mcp";
			continue;
		}
		if (arg === "--pi-settings") {
			if (mode !== undefined) {
				throw new Error(`Conflicting or duplicate mode flag "${arg}".\n${USAGE}`);
			}
			mode = "pi-settings";
			continue;
		}
		if (arg === "--client") {
			if (clientRaw !== undefined) {
				throw new Error(`Duplicate --client flag.\n${USAGE}`);
			}
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				throw new Error(`Missing value for --client.\n${USAGE}`);
			}
			clientRaw = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--client=")) {
			if (clientRaw !== undefined) {
				throw new Error(`Duplicate --client flag.\n${USAGE}`);
			}
			clientRaw = arg.slice("--client=".length);
			continue;
		}
		if (arg === "--home-dir") {
			if (homeDirRaw !== undefined) {
				throw new Error(`Duplicate --home-dir flag.\n${USAGE}`);
			}
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				throw new Error(`Missing value for --home-dir.\n${USAGE}`);
			}
			homeDirRaw = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--home-dir=")) {
			if (homeDirRaw !== undefined) {
				throw new Error(`Duplicate --home-dir flag.\n${USAGE}`);
			}
			homeDirRaw = arg.slice("--home-dir=".length);
			continue;
		}
		throw new Error(`Unknown CLI argument ${JSON.stringify(arg)}.\n${USAGE}`);
	}

	if (mode === "mcp") {
		if (homeDirRaw !== undefined) {
			throw new Error(`--home-dir is only valid with --pi-settings.\n${USAGE}`);
		}
		if (clientRaw === undefined || !isClientId(clientRaw)) {
			throw new Error(
				`--mcp requires --client <${CLIENT_IDS.join("|")}> (got ${JSON.stringify(clientRaw)}).\n${USAGE}`,
			);
		}
		return { mode: "mcp", client: clientRaw };
	}

	if (mode === "pi-settings") {
		if (clientRaw !== undefined) {
			throw new Error(`--client is only valid with --mcp.\n${USAGE}`);
		}
		if (homeDirRaw === undefined) {
			throw new Error(`--pi-settings requires --home-dir <abs-dir>.\n${USAGE}`);
		}
		return { mode: "pi-settings", homeDir: normalizeHomeDir(homeDirRaw) };
	}

	throw new Error(`Missing required mode (--mcp or --pi-settings).\n${USAGE}`);
}

function readFdUtf8(fd: number, label: string): string {
	try {
		return readFileSync(fd, "utf8");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read ${label} from fd ${fd}: ${detail}`);
	}
}

export function parseMcpPayload(rawJson: string): McpProjectorPayload {
	if (rawJson.trim() === "") {
		throw new Error("MCP projector payload on fd 3 is empty");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`MCP projector payload on fd 3 is not valid JSON: ${detail}`);
	}
	if (!isPlainObject(parsed)) {
		throw new Error("MCP projector payload on fd 3 must be a JSON object");
	}
	for (const key of Object.keys(parsed)) {
		if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
			throw new Error(
				`MCP projector payload on fd 3 has unknown property "${key}"`,
			);
		}
	}
	if (typeof parsed.homeDir !== "string") {
		throw new Error("MCP projector payload requires string homeDir");
	}
	const homeDir = normalizeHomeDir(parsed.homeDir);

	if (typeof parsed.hasAgeKey !== "boolean") {
		throw new Error("MCP projector payload requires boolean hasAgeKey");
	}
	if (typeof parsed.work !== "boolean") {
		throw new Error("MCP projector payload requires boolean work");
	}
	if (parsed.work && !parsed.hasAgeKey) {
		throw new Error(
			"Invalid profile invariant: work=true requires hasAgeKey=true (~/.config/chezmoi/age.txt)",
		);
	}
	if (!Object.hasOwn(parsed, "personalCatalog")) {
		throw new Error("MCP projector payload requires personalCatalog");
	}

	if (!parsed.work && parsed.workCatalog !== undefined && parsed.workCatalog !== null) {
		if (!isPlainObject(parsed.workCatalog)) {
			throw new Error(
				"Invalid profile invariant: workCatalog must be null, undefined, or empty object when work=false",
			);
		}
		const workServers = parsed.workCatalog.servers;
		const workRetired = parsed.workCatalog.retired;
		const hasWorkServers =
			isPlainObject(workServers) && Object.keys(workServers).length > 0;
		const hasWorkRetired =
			Array.isArray(workRetired) && workRetired.length > 0;
		if (hasWorkServers || hasWorkRetired) {
			throw new Error(
				"Invalid profile invariant: workCatalog must not contain work servers or retired entries when work=false",
			);
		}
	}

	return {
		homeDir,
		hasAgeKey: parsed.hasAgeKey,
		work: parsed.work,
		personalCatalog: parsed.personalCatalog,
		workCatalog: parsed.work ? parsed.workCatalog : undefined,
		tokens: parsed.tokens,
	};
}

function main(): void {
	const parsedArgs = parseCliArgs(process.argv.slice(2));
	const existingText = readFdUtf8(0, "existing target file");

	if (parsedArgs.mode === "pi-settings") {
		const output = projectPiSettings({
			existingText,
			homeDir: parsedArgs.homeDir,
		});
		process.stdout.write(output);
		return;
	}

	const rawPayload = readFdUtf8(3, "MCP projector JSON payload");
	const payload = parseMcpPayload(rawPayload);
	const catalog = parseMergedCatalog({
		personalCatalog: payload.personalCatalog,
		workCatalog: payload.workCatalog,
	});
	const tokens = parseTokens(payload.tokens);

	const output = projectMcpConfig({
		client: parsedArgs.client,
		existingText,
		catalog,
		tokens,
		hasAgeKey: payload.hasAgeKey,
		homeDir: payload.homeDir,
	});
	process.stdout.write(output);
}

function isDirectEntrypoint(): boolean {
	if (process.argv[1] === undefined) {
		return false;
	}
	try {
		return (
			realpathSync(process.argv[1]) ===
			realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
	}
}

if (isDirectEntrypoint()) {
	try {
		main();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`projector error: ${message}\n`);
		process.exit(1);
	}
}
