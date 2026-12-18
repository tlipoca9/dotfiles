import assert from "node:assert/strict";
import test from "node:test";
import sanitizeEmptyTextExtension, {
  sanitizeContextMessages,
} from "../home/dot_pi/private_agent/extensions/sanitize-empty-text.ts";

test("returns undefined when no user/custom messages contain empty text", () => {
  const messages = [
    { role: "user", content: "hello" },
    { role: "assistant", content: [{ type: "text", text: "" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "describe this" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
    },
  ];
  assert.equal(sanitizeContextMessages(messages), undefined);
});

test("strips empty text blocks from image-only user messages", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
    },
  ];
  const result = sanitizeContextMessages(messages);
  assert.deepEqual(result, [
    {
      role: "user",
      content: [{ type: "image", data: "abc", mimeType: "image/png" }],
    },
  ]);
});

test("replaces empty string or all-empty array user/custom messages with fallback text", () => {
  const messages = [
    { role: "user", content: "" },
    { role: "user", content: "   " },
    { role: "user", content: [{ type: "text", text: "   " }] },
    { role: "custom", content: [{ type: "text", text: "" }] },
    { role: "user", content: [] },
  ];
  const result = sanitizeContextMessages(messages);
  assert.deepEqual(result, [
    { role: "user", content: "(empty message)" },
    { role: "user", content: "(empty message)" },
    { role: "user", content: [{ type: "text", text: "(empty message)" }] },
    { role: "custom", content: [{ type: "text", text: "(empty message)" }] },
    { role: "user", content: [{ type: "text", text: "(empty message)" }] },
  ]);
});

test("registers a context listener that only returns messages when modified", () => {
  let handler: ((event: { messages: unknown[] }) => unknown) | undefined;
  sanitizeEmptyTextExtension({
    on(event, fn) {
      assert.equal(event, "context");
      handler = fn as (event: { messages: unknown[] }) => unknown;
    },
  });
  assert.ok(handler);
  assert.equal(handler({ messages: [{ role: "user", content: "ok" }] }), undefined);
  assert.deepEqual(
    handler({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "" },
            { type: "image", data: "x", mimeType: "image/png" },
          ],
        },
      ],
    }),
    {
      messages: [
        {
          role: "user",
          content: [{ type: "image", data: "x", mimeType: "image/png" }],
        },
      ],
    },
  );
});
