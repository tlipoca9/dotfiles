import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const [url, tokenFile] = process.argv.slice(2);
if (!url || !tokenFile) {
	process.stderr.write("Usage: mcp-http-bearer-bridge <url> <token-file>\n");
	process.exit(2);
}

const resolvePiMcpEntry = () => {
	if (process.env.PI_MCP_MODULE && fs.existsSync(process.env.PI_MCP_MODULE)) {
		return process.env.PI_MCP_MODULE;
	}
	const home = os.homedir();
	const xdgDataHome = process.env.XDG_DATA_HOME || path.join(home, ".local/share");
	const candidates = [
		"/Applications/Pi Roam.app/Contents/Resources/runtime/pi-roam/node_modules/@earendil-works/pi-mcp/dist/index.js",
		path.join(home, "Applications/Pi Roam.app/Contents/Resources/runtime/pi-roam/node_modules/@earendil-works/pi-mcp/dist/index.js"),
		path.join(home, "Library/Application Support/Pi/Install/current/node_modules/@earendil-works/pi-mcp/dist/index.js"),
		path.join(xdgDataHome, "pi/install/current/node_modules/@earendil-works/pi-mcp/dist/index.js"),
	];
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) return candidate;
	}
	throw new Error("Could not locate @earendil-works/pi-mcp/dist/index.js");
};

const { StreamableHttpTransport } = await import(pathToFileURL(resolvePiMcpEntry()).href);

const readBearer = () => {
	const token = fs.readFileSync(tokenFile, "utf8").trim();
	if (!token) {
		throw new Error(`Empty bearer token in ${tokenFile}`);
	}
	return `Bearer ${token}`;
};

// Inject a fresh Authorization header per request so token file rotations apply without restart.
const authedFetch = (input, init = {}) => {
	const headers = new Headers(init.headers);
	if (!headers.has("authorization")) {
		headers.set("Authorization", readBearer());
	}
	return fetch(input, { ...init, headers });
};

const transport = new StreamableHttpTransport({
	url,
	fetch: authedFetch,
});

const initRequestIds = new Set();

const writeMessage = (message) => {
	process.stdout.write(`${JSON.stringify(message)}\n`);
};

transport.onMessage((message) => {
	if (message && typeof message === "object" && "id" in message && initRequestIds.has(message.id)) {
		initRequestIds.delete(message.id);
		const protocolVersion = message.result?.protocolVersion;
		if (typeof protocolVersion === "string" && protocolVersion.length > 0) {
			transport.setProtocolVersion(protocolVersion);
		}
	}
	writeMessage(message);
});

transport.onError((error) => {
	const detail = error instanceof Error ? error.message : String(error);
	process.stderr.write(`[mcp-http-bearer-bridge] transport error: ${detail}\n`);
});

await transport.start();

const rl = readline.createInterface({
	input: process.stdin,
	crlfDelay: Infinity,
});

let pending = 0;
let stdinClosed = false;

const maybeExit = async () => {
	if (!stdinClosed || pending > 0) return;
	await transport.close().catch(() => {});
	process.exit(0);
};

rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let message;
	try {
		message = JSON.parse(trimmed);
	} catch (error) {
		process.stderr.write(`[mcp-http-bearer-bridge] invalid JSON on stdin: ${error}\n`);
		return;
	}
	if (message && typeof message === "object" && message.method === "initialize" && "id" in message) {
		initRequestIds.add(message.id);
	} else if (message && typeof message === "object" && message.method === "server/discover") {
		transport.setProtocolVersion("2026-07-28");
	}
	pending += 1;
	transport
		.send(message)
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			process.stderr.write(`[mcp-http-bearer-bridge] send failed: ${detail}\n`);
			if (message && typeof message === "object" && "id" in message && message.id !== undefined) {
				initRequestIds.delete(message.id);
				writeMessage({
					jsonrpc: "2.0",
					id: message.id,
					error: {
						code: -32000,
						message: detail,
					},
				});
			}
		})
		.finally(() => {
			pending -= 1;
			void maybeExit();
		});
});

rl.on("close", () => {
	stdinClosed = true;
	void maybeExit();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		void transport
			.close()
			.catch(() => {})
			.finally(() => process.exit(0));
	});
}
