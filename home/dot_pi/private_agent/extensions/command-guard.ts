/**
 * Pi PreToolUse command guard reusing `~/.agents/scripts/command-guard.ts`.
 *
 * Blocks repo-wide destructive git operations and blanket staging in Pi's `bash`
 * tool, matching Antigravity, Codex, and Cursor guard behavior. Fails open if
 * the shared script is unavailable.
 */

import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface GuardResult {
  action: "allow" | "ask" | "deny";
  reason?: string;
}

type EvaluateCommandLine = (commandLine: string) => GuardResult;

interface ToolCallEvent {
  toolName?: string;
  input?: {
    command?: unknown;
    [key: string]: unknown;
  };
}

interface ExtensionContext {
  hasUI?: boolean;
  ui?: {
    confirm(title: string, message: string): Promise<boolean>;
  };
}

interface ExtensionApi {
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ) => Promise<{ block: true; reason: string } | undefined>,
  ): void;
}

const DEFAULT_GUARD_PATH = path.join(os.homedir(), ".agents", "scripts", "command-guard.ts");

let cachedEvaluatorPromise: Promise<EvaluateCommandLine | null> | null = null;

export async function loadEvaluator(
  guardPath: string = DEFAULT_GUARD_PATH,
): Promise<EvaluateCommandLine | null> {
  try {
    const mod = (await import(pathToFileURL(guardPath).href)) as {
      evaluateCommandLine?: EvaluateCommandLine;
    };
    if (typeof mod.evaluateCommandLine === "function") {
      return mod.evaluateCommandLine;
    }
    process.stderr.write(
      `[command-guard] failed open: ${guardPath} does not export evaluateCommandLine\n`,
    );
    return null;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[command-guard] failed open: could not load ${guardPath}: ${detail}\n`,
    );
    return null;
  }
}

export async function handleBashToolCall(
  event: ToolCallEvent,
  ctx: ExtensionContext,
  evaluate: EvaluateCommandLine | null,
): Promise<{ block: true; reason: string } | undefined> {
  if (!evaluate || event.toolName !== "bash") {
    return undefined;
  }
  const command = event.input?.command;
  if (typeof command !== "string" || !command.trim()) {
    return undefined;
  }

  const result = evaluate(command);
  if (result.action === "allow") {
    return undefined;
  }

  const reason = result.reason ?? "Blocked by dotfiles command guard.";
  if (result.action === "deny") {
    return { block: true, reason };
  }

  if (ctx?.hasUI && ctx.ui?.confirm) {
    try {
      const approved = await ctx.ui.confirm("Confirm potentially destructive git command", reason);
      if (approved) {
        return undefined;
      }
      return { block: true, reason };
    } catch {
      return { block: true, reason };
    }
  }

  return {
    block: true,
    reason: `${reason} (Headless Pi session cannot prompt interactively; use --force-with-lease or run git push --force directly in your terminal.)`,
  };
}

export default function commandGuardExtension(pi: ExtensionApi): void {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") {
      return undefined;
    }
    cachedEvaluatorPromise ??= loadEvaluator();
    const evaluate = await cachedEvaluatorPromise;
    return handleBashToolCall(event, ctx, evaluate);
  });
}
