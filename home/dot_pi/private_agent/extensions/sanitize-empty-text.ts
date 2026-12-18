/**
 * Workaround for strict providers (e.g. Google AI Ultra / google-interactions)
 * that reject empty or missing `text` inside `{ type: "text" }` blocks on
 * `user` / `custom` messages (HTTP 400: "Missing text in content of type text.").
 *
 * Runs on Pi's `context` event before each LLM request without mutating the
 * persisted session file, registering tools, or altering normal turns.
 */

interface ContentBlock {
  type?: string;
  text?: unknown;
  [key: string]: unknown;
}

interface ContextMessage {
  role?: string;
  content?: string | ContentBlock[];
  [key: string]: unknown;
}

interface ContextEvent {
  messages: ContextMessage[];
}

interface ExtensionApi {
  on(
    event: "context",
    handler: (event: ContextEvent) => { messages: ContextMessage[] } | undefined,
  ): void;
}

const EMPTY_FALLBACK = "(empty message)";

function isEmptyTextBlock(block: ContentBlock | null | undefined): boolean {
  if (!block || block.type !== "text") {
    return false;
  }
  return typeof block.text !== "string" || block.text.trim().length === 0;
}

export function sanitizeContextMessages(
  messages: ContextMessage[],
): ContextMessage[] | undefined {
  let changed = false;

  const sanitized = messages.map((msg) => {
    if (!msg || (msg.role !== "user" && msg.role !== "custom")) {
      return msg;
    }

    if (typeof msg.content === "string") {
      if (msg.content.trim().length === 0) {
        changed = true;
        return { ...msg, content: EMPTY_FALLBACK };
      }
      return msg;
    }

    if (Array.isArray(msg.content)) {
      const hasEmptyText = msg.content.some(isEmptyTextBlock);
      if (!hasEmptyText && msg.content.length > 0) {
        return msg;
      }

      changed = true;
      const filtered = msg.content.filter((block) => !isEmptyTextBlock(block));
      if (filtered.length === 0) {
        return {
          ...msg,
          content: [{ type: "text", text: EMPTY_FALLBACK }],
        };
      }
      return { ...msg, content: filtered };
    }

    return msg;
  });

  return changed ? sanitized : undefined;
}

export default function sanitizeEmptyTextExtension(pi: ExtensionApi): void {
  pi.on("context", (event) => {
    const messages = sanitizeContextMessages(event.messages);
    return messages ? { messages } : undefined;
  });
}
