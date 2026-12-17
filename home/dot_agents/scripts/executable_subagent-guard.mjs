#!/usr/bin/env node
/**
 * Harness PreToolUse / subagentStart guard for Paseo's `subagent-guard` plugin.
 *
 * Active ONLY when `PASEO_SUBAGENT_GUARD=1` is injected by Paseo's `agent.open.before`
 * hook; fails open (allows everything) in standalone Cursor / Antigravity sessions.
 *
 * Usage:
 *   node ~/.agents/scripts/subagent-guard.mjs cursor/pre-tool-use
 *   node ~/.agents/scripts/subagent-guard.mjs cursor/subagent-start
 *   node ~/.agents/scripts/subagent-guard.mjs agy/pre-tool-use
 */

const mode = process.argv[2] ?? "";

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function allowForMode(currentMode) {
  if (currentMode.startsWith("agy/")) {
    return { decision: "allow" };
  }
  return {};
}

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getDepthContext() {
  const maxLevels = parsePositiveInt(process.env.PASEO_SUBAGENT_MAX_LEVELS, 3);
  const rawLevel = process.env.PASEO_SUBAGENT_LEVEL;
  let level = 1;
  if (rawLevel !== undefined && rawLevel !== "") {
    level = parsePositiveInt(rawLevel, 1);
  } else if (process.env.PASEO_SUBAGENT_DEPTH !== undefined && process.env.PASEO_SUBAGENT_DEPTH !== "") {
    const depth = Number.parseInt(process.env.PASEO_SUBAGENT_DEPTH, 10);
    if (Number.isFinite(depth) && depth >= 0) {
      level = depth + 1;
    }
  }
  return { level, maxLevels, atMaxDepth: level >= maxLevels };
}

function buildDenyMessage(harness, toolLabel) {
  const { level, maxLevels, atMaxDepth } = getDepthContext();
  if (atMaxDepth) {
    return (
      `Blocked native subagent call (${toolLabel}): this Paseo subagent is already at maximum ` +
      `nesting depth (level ${level}/${maxLevels}). Do NOT spawn any further subagents ` +
      `(neither native nor Paseo create_agent); complete the task directly.`
    );
  }

  if (harness === "agy") {
    return (
      `Blocked Antigravity native subagent tool (${toolLabel}) inside Paseo. ` +
      `Spawn a standard Paseo subagent instead via Paseo's compact MCP proxy ` +
      `call_tool with name "create_agent" (call list_tools first if you need its schema). ` +
      `Omit background (or pass background: false), do NOT use relationship.kind = "detached", ` +
      `and keep notifyOnFinish: true so the subagent appears in the Paseo subagent track ` +
      `(current level ${level}/${maxLevels}).`
    );
  }

  return (
    `Blocked Cursor native subagent call (${toolLabel}) inside Paseo. ` +
    `Spawn a standard Paseo subagent instead using Paseo's create_agent MCP tool. ` +
    `Omit background (or pass background: false), do NOT use relationship.kind = "detached", ` +
    `and keep notifyOnFinish: true so the subagent appears in the Paseo subagent track ` +
    `(current level ${level}/${maxLevels}).`
  );
}

function buildBrowserDenyMessage(toolLabel) {
  return (
    `Blocked Antigravity native browser tool (${toolLabel}) inside Paseo. ` +
    `Use Paseo's built-in browser_* tools instead via Paseo's compact MCP proxy ` +
    `call_tool (call list_tools with group: "browser" first to inspect schemas — ` +
    `e.g. browser_new_tab, browser_list_tabs, browser_navigate, browser_snapshot, ` +
    `browser_click, browser_fill, browser_screenshot, browser_evaluate, browser_close_tab).`
  );
}

const AGY_SUBAGENT_TOOLS = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
]);

const AGY_BROWSER_TOOLS = new Set([
  "browser_subagent",
  "open_browser_url",
  "read_browser_page",
  "capture_browser_screenshot",
  "capture_browser_console_logs",
  "click_browser_pixel",
  "execute_browser_javascript",
  "list_browser_pages",
  "browser_click_element",
  "browser_drag_pixel_to_pixel",
  "browser_get_dom",
  "browser_get_network_request",
  "browser_input",
  "browser_list_network_requests",
  "browser_mouse_down",
  "browser_mouse_up",
  "browser_mouse_wheel",
  "browser_move_mouse",
  "browser_press_key",
  "browser_refresh_page",
  "browser_resize_window",
  "browser_scroll",
  "browser_scroll_down",
  "browser_scroll_up",
  "browser_select_option",
]);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (process.env.PASEO_SUBAGENT_GUARD !== "1") {
    emit(allowForMode(mode));
    return;
  }

  const raw = await readStdin();
  let payload = {};
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        payload = parsed;
      }
    } catch {
      emit(allowForMode(mode));
      return;
    }
  }

  if (mode === "cursor/pre-tool-use") {
    const toolName = String(payload.tool_name ?? payload.toolName ?? "").trim();
    if (/^(?:task|agent)$/i.test(toolName)) {
      const msg = buildDenyMessage("cursor", toolName);
      emit({
        permission: "deny",
        user_message: msg,
        agent_message: msg,
      });
      return;
    }
    emit({});
    return;
  }

  if (mode === "cursor/subagent-start") {
    const subagentType = String(payload.subagent_type ?? payload.subagentType ?? "subagent").trim();
    const msg = buildDenyMessage("cursor", `subagent:${subagentType || "subagent"}`);
    emit({
      permission: "deny",
      user_message: msg,
    });
    return;
  }

  if (mode === "agy/pre-tool-use") {
    const toolName = String(payload?.toolCall?.name ?? "").trim();

    if (AGY_SUBAGENT_TOOLS.has(toolName)) {
      emit({
        decision: "deny",
        reason: buildDenyMessage("agy", toolName),
      });
      return;
    }

    const blockBrowser = process.env.PASEO_SUBAGENT_GUARD_BLOCK_BROWSER !== "0";
    if (blockBrowser && AGY_BROWSER_TOOLS.has(toolName)) {
      emit({
        decision: "deny",
        reason: buildBrowserDenyMessage(toolName),
      });
      return;
    }

    emit({ decision: "allow" });
    return;
  }

  emit(allowForMode(mode));
}

main().catch(() => {
  emit(allowForMode(mode));
});
