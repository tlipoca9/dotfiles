import os from "node:os";
import path from "node:path";

import type { HarnessName, SessionPaths } from "./types.ts";

export const ALL_HARNESSES: readonly HarnessName[] = Object.freeze([
	"antigravity",
	"codex",
	"cursor",
]);

function nonEmpty(value: string | undefined): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Resolve all data-source root paths from environment overrides or defaults.
 *
 * Precedence:
 *   1. Per-source override (SESSION_QUERY_AG_BRAIN, SESSION_QUERY_PASEO_DIR,
 *      SESSION_QUERY_CODEX_DIR, SESSION_QUERY_CURSOR_PROJECTS, SESSION_QUERY_SKILLS_DIR)
 *   2. SESSION_QUERY_HOME base directory
 *   3. os.homedir()
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): SessionPaths {
	const home = nonEmpty(env.SESSION_QUERY_HOME) ?? os.homedir();
	const agBrainDir =
		nonEmpty(env.SESSION_QUERY_AG_BRAIN) ??
		path.join(home, ".gemini", "antigravity-cli", "brain");
	const paseoDir = nonEmpty(env.SESSION_QUERY_PASEO_DIR) ?? path.join(home, ".paseo");
	const codexDir = nonEmpty(env.SESSION_QUERY_CODEX_DIR) ?? path.join(home, ".codex");
	const cursorProjectsDir =
		nonEmpty(env.SESSION_QUERY_CURSOR_PROJECTS) ?? path.join(home, ".cursor", "projects");
	const skillsDir =
		nonEmpty(env.SESSION_QUERY_SKILLS_DIR) ?? path.join(home, ".agents", "skills");

	return {
		home,
		agBrainDir,
		paseoDir,
		paseoAgentsDir: path.join(paseoDir, "agents"),
		paseoDbPath: path.join(paseoDir, "paseo.db"),
		codexDir,
		cursorProjectsDir,
		skillsDir,
	};
}
