import { existsSync } from "node:fs";
import path from "node:path";
import { isPlainObject, normalizeHomeDir } from "./catalog.ts";
import type { ProjectPiSettingsOptions } from "./types.ts";

const LOCAL_CURSOR_SDK_REL_PATH = "code/github.com/tlipoca9/pi-cursor-sdk";

const MANAGED_PI_DEFAULTS = {
	defaultProvider: "openai-codex",
	defaultModel: "gpt-5.6-sol",
	defaultThinkingLevel: "high",
	enableInstallTelemetry: false,
} as const;

export function projectPiSettings(options: ProjectPiSettingsOptions): string {
	const homeDir = normalizeHomeDir(options.homeDir);
	const pathExists = options.pathExists ?? existsSync;

	let parsed: unknown;
	if (options.existingText.trim() === "") {
		parsed = {};
	} else {
		try {
			parsed = JSON.parse(options.existingText);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Pi settings are not valid JSON: ${detail}`);
		}
	}

	if (!isPlainObject(parsed)) {
		throw new Error("Pi settings must contain a JSON object");
	}

	const localSdkPath = path.join(homeDir, LOCAL_CURSOR_SDK_REL_PATH);
	const packages: string[] = pathExists(localSdkPath) ? [localSdkPath] : [];

	const merged: Record<string, unknown> = {
		...parsed,
		...MANAGED_PI_DEFAULTS,
		packages,
	};

	return `${JSON.stringify(merged, null, 2)}\n`;
}
