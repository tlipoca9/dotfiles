/**
 * Fail-open Pi extension bridge for Paseo Observational Memory (OM).
 *
 * Active ONLY when `PASEO_OM_IPC`, `PASEO_OM_TOKEN`, and `PASEO_OM_AGENT_ID`
 * are injected by Paseo's `observational-memory` plugin. Outside Paseo, every
 * hook exits immediately with zero network I/O.
 */

interface BeforeCompactEvent {
  reason?: string;
  preparation?: {
    tokensBefore?: number;
  };
}

interface BeforeAgentStartEvent {
  systemPrompt: string;
}

interface ExtensionApi {
  on(event: "session_before_compact", handler: (event: BeforeCompactEvent) => Promise<void>): void;
  on(event: "session_compact", handler: () => Promise<void>): void;
  on(
    event: "before_agent_start",
    handler: (event: BeforeAgentStartEvent) => { systemPrompt: string } | undefined,
  ): void;
}

interface OmEnv {
  baseUrl: string;
  token: string;
  agentId: string;
}

const TIMEOUT_MS = 1_500;

function readOmEnv(env: NodeJS.ProcessEnv = process.env): OmEnv | null {
  const baseUrl = env.PASEO_OM_IPC?.trim();
  const token = env.PASEO_OM_TOKEN?.trim();
  const agentId = env.PASEO_OM_AGENT_ID?.trim();
  if (!baseUrl || !token || !agentId) {
    return null;
  }
  return { baseUrl, token, agentId };
}

async function postOmHook(
  omEnv: OmEnv,
  route: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${omEnv.baseUrl}/hook/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${omEnv.token}`,
        "x-paseo-om-agent-id": omEnv.agentId,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      return null;
    }
    const text = (await res.text()).trim();
    if (!text) {
      return null;
    }
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function extractAdditionalContext(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const specific = payload.hookSpecificOutput;
  if (specific && typeof specific === "object") {
    const text = (specific as Record<string, unknown>).additionalContext;
    if (typeof text === "string" && text.trim().length > 0) {
      return text.trim();
    }
  }
  const fallback = payload.additional_context;
  if (typeof fallback === "string" && fallback.trim().length > 0) {
    return fallback.trim();
  }
  return null;
}

export function createPaseoOmBridge(
  pi: ExtensionApi,
  options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  },
): void {
  const getEnv = () => readOmEnv(options?.env ?? process.env);
  const fetchImpl = options?.fetchImpl ?? fetch;
  let pendingAdditionalContext: string | null = null;

  pi.on("session_before_compact", async (event) => {
    const omEnv = getEnv();
    if (!omEnv) return;
    await postOmHook(
      omEnv,
      "cursor/pre-compact",
      {
        trigger: event.reason ?? "compact",
        ...(typeof event.preparation?.tokensBefore === "number"
          ? { context_tokens: event.preparation.tokensBefore }
          : {}),
      },
      fetchImpl,
    );
  });

  pi.on("session_compact", async () => {
    const omEnv = getEnv();
    if (!omEnv) return;
    const response = await postOmHook(omEnv, "codex/session-start", { source: "compact" }, fetchImpl);
    const additionalContext = extractAdditionalContext(response);
    if (additionalContext) {
      pendingAdditionalContext = additionalContext;
    }
  });

  pi.on("before_agent_start", (event) => {
    if (!pendingAdditionalContext) {
      return undefined;
    }
    const injected = pendingAdditionalContext;
    pendingAdditionalContext = null;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${injected}`,
    };
  });
}

export default function paseoOmBridgeExtension(pi: ExtensionApi): void {
  createPaseoOmBridge(pi);
}
