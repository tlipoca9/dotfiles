import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GatewayErrorOptions {
	details?: Record<string, unknown>;
	tripCircuit?: boolean;
	sessionExpired?: boolean;
}

export class GatewayError extends Error {
	readonly code: string;
	readonly details?: Record<string, unknown>;
	readonly tripCircuit: boolean;
	sessionExpired: boolean;

	constructor(code: string, message: string, options: GatewayErrorOptions = {}) {
		super(message);
		this.name = "GatewayError";
		this.code = code;
		this.details = options.details;
		this.tripCircuit = options.tripCircuit ?? false;
		this.sessionExpired = options.sessionExpired ?? false;
	}

	toPayload(): { ok: false; error: Record<string, unknown> } {
		const error: Record<string, unknown> = {
			code: this.code,
			message: this.message,
		};
		if (this.details !== undefined) {
			Object.assign(error, this.details);
		}
		return { ok: false, error };
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function expandHome(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
	const homeDir = env.HOME || os.homedir();
	if (rawPath === "~") {
		return homeDir;
	}
	if (rawPath.startsWith("~/")) {
		return path.join(homeDir, rawPath.slice(2));
	}
	return rawPath;
}

export function validateHttpUrl(candidate: string, label = "upstream"): string {
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new GatewayError(
			"CONFIG_ERROR",
			`${label} URL is not a valid HTTP(S) URL.`,
			{ tripCircuit: false },
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new GatewayError(
			"CONFIG_ERROR",
			`${label} URL must use http:// or https://.`,
			{ tripCircuit: false },
		);
	}
	return candidate;
}

export function registerRawSecrets(raw: string, secrets: Set<string>): void {
	if (!raw) return;
	const trimmed = raw.trim();
	if (trimmed) secrets.add(trimmed);
	for (const line of raw.split(/\r?\n/)) {
		const part = line.trim();
		if (part) {
			secrets.add(part);
			const withoutBearer = part.replace(/^Bearer\s+/i, "").trim();
			if (withoutBearer) secrets.add(withoutBearer);
		}
	}
}

export function readAndValidateTokenFile(
	tokenFile: string,
	secrets?: Set<string>,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const resolvedPath = expandHome(tokenFile, env);
	let raw: string;
	try {
		raw = readFileSync(resolvedPath, "utf8");
	} catch (err) {
		const code =
			isRecord(err) && typeof err.code === "string" ? ` (${err.code})` : "";
		throw new GatewayError(
			"CREDENTIAL_ERROR",
			`Failed to read token file at ${resolvedPath}${code}.`,
			{ tripCircuit: false },
		);
	}

	if (secrets) {
		registerRawSecrets(raw, secrets);
	}

	// Allow a single optional trailing POSIX newline; reject any other newline/CR.
	const withoutTrailingNewline = raw.replace(/\r?\n$/, "");
	if (withoutTrailingNewline.trim().length === 0) {
		throw new GatewayError(
			"CREDENTIAL_ERROR",
			`Token file at ${resolvedPath} is empty.`,
			{ tripCircuit: false },
		);
	}
	if (/[\r\n]/.test(withoutTrailingNewline)) {
		throw new GatewayError(
			"CREDENTIAL_ERROR",
			`Token file at ${resolvedPath} must not contain newlines.`,
			{ tripCircuit: false },
		);
	}
	if (/^Bearer\s+/i.test(withoutTrailingNewline.trim())) {
		throw new GatewayError(
			"CREDENTIAL_ERROR",
			`Token file at ${resolvedPath} must contain a raw token without "Bearer " prefix.`,
			{ tripCircuit: false },
		);
	}
	if (/\s/.test(withoutTrailingNewline)) {
		throw new GatewayError(
			"CREDENTIAL_ERROR",
			`Token file at ${resolvedPath} must not contain whitespace.`,
			{ tripCircuit: false },
		);
	}

	if (secrets) {
		secrets.add(withoutTrailingNewline);
	}
	return withoutTrailingNewline;
}

export function redactSecrets(input: unknown, secrets: Iterable<string> = []): string {
	let text = typeof input === "string" ? input : String(input ?? "");
	if (!text) return text;

	const list = Array.from(secrets)
		.filter((s) => typeof s === "string" && s.length > 0)
		.sort((a, b) => b.length - a.length);
	for (const secret of list) {
		if (text.includes(secret)) {
			text = text.split(secret).join("[REDACTED]");
		}
	}

	text = text.replace(
		/\bauthorization\s*[:=]\s*(?:bearer\s+)?[^\s"',;}\]\\]+/gi,
		"[REDACTED]",
	);
	text = text.replace(
		/("authorization"\s*:\s*")(?:bearer\s+)?[^"\\]+(")/gi,
		"$1[REDACTED]$2",
	);
	text = text.replace(/\bBearer\s+[^\s"',;}\]\\]+/gi, "[REDACTED]");

	return text;
}

export function redactValue(value: unknown, secrets: Iterable<string> = []): unknown {
	if (typeof value === "string") {
		return redactSecrets(value, secrets);
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactValue(item, secrets));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = redactValue(v, secrets);
		}
		return out;
	}
	return value;
}

export function avoidDanglingSurrogate(str: string, endIdx: number): number {
	if (endIdx <= 0) return 0;
	const code = str.charCodeAt(endIdx - 1);
	if (code >= 0xd800 && code <= 0xdbff) {
		return endIdx - 1;
	}
	return endIdx;
}

export function truncateUtf8(str: string, maxBytes: number): string {
	if (maxBytes <= 0 || str.length === 0) return "";
	if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;

	let lo = 0;
	let hi = str.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const safeMid = avoidDanglingSurrogate(str, mid);
		if (safeMid === lo) break;
		if (Buffer.byteLength(str.slice(0, safeMid), "utf8") <= maxBytes) {
			lo = safeMid;
		} else {
			hi = mid - 1;
		}
	}
	return str.slice(0, avoidDanglingSurrogate(str, lo));
}

export function unwrapUpstreamPayload(
	rawResult: unknown,
	options: {
		redact?: (s: string) => string;
		secrets?: Iterable<string>;
	} = {},
): { rawText: string; parsed: unknown } {
	const secrets = options.secrets ?? [];
	const redact = options.redact ?? ((s: string) => redactSecrets(s, secrets));

	if (isRecord(rawResult) && Array.isArray(rawResult.content)) {
		const texts = rawResult.content
			.filter((item): item is { text: string } => isRecord(item) && typeof item.text === "string")
			.map((item) => item.text);
		const combined = redact(
			texts.length > 0 ? texts.join("\n") : JSON.stringify(rawResult.content),
		);
		if (rawResult.isError === true) {
			throw new GatewayError("UPSTREAM_TOOL_ERROR", combined, {
				tripCircuit: true,
			});
		}
		try {
			return { rawText: combined, parsed: JSON.parse(combined) as unknown };
		} catch {
			return { rawText: combined, parsed: combined };
		}
	}

	const safeValue = redactValue(rawResult, secrets);
	const serialized =
		typeof safeValue === "string" ? safeValue : JSON.stringify(safeValue);
	return { rawText: serialized, parsed: safeValue };
}

export function formatOffsetSuffix(offsetMinutes: number): string {
	const sign = offsetMinutes < 0 ? "-" : "+";
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `${sign}${hh}:${mm}`;
}

export function parseSsePayloads(bodyText: string): unknown[] {
	const normalized = bodyText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const blocks = normalized.split("\n\n");
	const messages: unknown[] = [];

	for (const block of blocks) {
		if (!block.trim()) continue;
		const dataLines: string[] = [];
		for (const line of block.split("\n")) {
			if (line.startsWith(":")) continue;
			if (line.startsWith("data:")) {
				const value = line.slice(5);
				dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
			}
		}
		if (dataLines.length === 0) continue;
		const payload = dataLines.join("\n").trim();
		if (!payload || payload === "[DONE]") continue;
		try {
			messages.push(JSON.parse(payload) as unknown);
		} catch {
			// Ignore non-JSON SSE control frames.
		}
	}
	return messages;
}

export function formatErrorPayload(
	err: unknown,
	secrets: Iterable<string>,
): { ok: false; error: Record<string, unknown> } {
	if (err instanceof GatewayError) {
		return redactValue(err.toPayload(), secrets) as {
			ok: false;
			error: Record<string, unknown>;
		};
	}
	return redactValue(
		{
			ok: false,
			error: {
				code: "INTERNAL_ERROR",
				message: err instanceof Error ? err.message : String(err),
			},
		},
		secrets,
	) as { ok: false; error: Record<string, unknown> };
}
