#!/usr/bin/env node
/**
 * Fail-open external CLI hook bridge for Paseo Observational Memory.
 *
 * Usage:
 *   node paseo-om-hook.mjs <agy/pre-invocation|agy/post-invocation|cursor/pre-compact|cursor/post-tool-use|codex/session-start>
 *
 * When invoked outside a Paseo Observational Memory session (PASEO_OM_IPC unset),
 * exits immediately with `{}` in < 1ms and zero network I/O.
 */

const baseUrl = process.env.PASEO_OM_IPC?.trim();
const token = process.env.PASEO_OM_TOKEN?.trim();
const agentId = process.env.PASEO_OM_AGENT_ID?.trim();
const route = process.argv[2]?.trim();

if (!baseUrl || !token || !agentId || !route) {
  process.stdout.write("{}\n");
  process.exit(0);
}

const TIMEOUT_MS = 1_500;

async function readStdin() {
  if (process.stdin.isTTY) return "{}";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw || "{}";
}

async function main() {
  const rawBody = await readStdin();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/hook/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-paseo-om-agent-id": agentId,
      },
      body: rawBody,
      signal: controller.signal,
    });
    if (!res.ok) {
      process.stdout.write("{}\n");
      return;
    }
    const text = (await res.text()).trim();
    process.stdout.write(`${text || "{}"}\n`);
  } catch {
    process.stdout.write("{}\n");
  } finally {
    clearTimeout(timer);
  }
}

void main().finally(() => {
  process.exit(0);
});
