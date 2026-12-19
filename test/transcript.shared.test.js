import { expect, it } from "vitest";
import { createTranscriptPackage } from "../dist/core/code_mode/transcript.js";
import { Transcript } from "../dist/core/session/transcript.js";
import { answerTranscriptRequest } from "../dist/core/session/transcript_query.js";
import { formatTauUserText } from "../dist/core/utils/user_text.js";

const context = { signal: new AbortController().signal };

it("exposes saved message blocks across windows and keeps hidden user instructions", async () => {
  const user = {
    role: "user",
    content: formatTauUserText({ text: "", hiddenSystemMessages: ["worker finished"] }),
    timestamp: 1,
  };
  const result = "🙂".repeat(80000);
  const transcript = Transcript.fromWindows(
    [
      [
        { id: "user", message: user },
        {
          id: "failed",
          message: {
            role: "assistant",
            timestamp: 1,
            stopReason: "error",
            content: [{ type: "text", text: "partial" }],
          },
        },
        {
          id: "response",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            timestamp: 2,
            content: [
              { type: "thinking", thinking: "private" },
              { type: "text", text: "ok", textSignature: "private" },
              {
                type: "toolCall",
                id: "call",
                name: "inspect",
                arguments: { key: "input" },
                thoughtSignature: "private",
              },
              { type: "text", text: "\nnow" },
            ],
          },
        },
        {
          id: "result",
          message: {
            role: "toolResult",
            toolCallId: "call",
            toolName: "inspect",
            isError: false,
            timestamp: 3,
            content: [{ type: "text", text: result }],
            details: { hidden: "private" },
          },
        },
      ],
      [
        {
          id: "summary",
          message: { role: "user", timestamp: 4, content: [{ type: "text", text: "handoff" }] },
        },
        {
          id: "note",
          message: { role: "system", timestamp: 3, content: [{ type: "text", text: "keep this" }] },
        },
      ],
    ],
    { call: { status: "succeeded" } },
  );
  const api = createTranscriptPackage(() => transcript).api;
  const page = await api.read([], context);
  expect(page.entries.map(({ id, epoch }) => [id, epoch])).toEqual([
    ["user", 1],
    ["failed", 1],
    ["response", 1],
    ["result", 1],
    ["summary", 2],
    ["note", 2],
  ]);
  expect(page.entries[0].content).toEqual([{ type: "text", text: user.content }]);
  expect(page.entries[1]).toMatchObject({
    stopReason: "error",
    content: [{ type: "text", text: "partial" }],
  });
  expect(JSON.stringify(page)).not.toContain("private");
  expect(page.entries[2].content).toHaveLength(3);
  expect(page.entries[3]).toEqual({
    id: "result",
    epoch: 1,
    timestamp: 3,
    role: "toolResult",
    toolName: "inspect",
    toolCallId: "call",
    outcome: "succeeded",
    truncated: true,
    preview: expect.any(String),
  });
  await expect(api.readText(["response"], context)).resolves.toBe("ok\nnow");
  await expect(api.readText(["result"], context)).resolves.toBe(result);
  await expect(api.readContent(["result"], context)).resolves.toEqual([
    { type: "text", text: result },
  ]);
  const full = await api.get(["result"], context);
  expect(full.content[0].text).toBe(result);
  expect(JSON.stringify(full)).not.toContain("private");
  await expect(api.read([{ toolName: "inspect" }], context)).resolves.toEqual({
    entries: page.entries.slice(2, 4),
    hasEarlier: false,
    hasLater: false,
  });
  await expect(
    api.read([{ roles: ["assistant"], after: "user", limit: 1 }], context),
  ).resolves.toEqual({ entries: page.entries.slice(1, 2), hasEarlier: false, hasLater: true });
  await expect(
    api.read([{ roles: ["assistant"], before: "result", limit: 1 }], context),
  ).resolves.toEqual({ entries: page.entries.slice(2, 3), hasEarlier: true, hasLater: false });
  await expect(api.read([{ roles: ["assistant"], before: "response" }], context)).resolves.toEqual({
    entries: page.entries.slice(1, 2),
    hasEarlier: false,
    hasLater: true,
  });
  await expect(api.read([{ roles: ["assistant"], after: "response" }], context)).resolves.toEqual({
    entries: [],
    hasEarlier: true,
    hasLater: false,
  });
  await expect(api.read([{ after: "user", before: "result" }], context)).rejects.toMatchObject({
    code: "invalid_arguments",
  });
  await expect(api.read([{ before: "foreign" }], context)).rejects.toMatchObject({
    code: "unknown_entry",
  });
  await expect(api.get(["foreign"], context)).rejects.toMatchObject({ code: "unknown_entry" });
  await expect(api.get(["user", { agentId: "other" }], context)).rejects.toMatchObject({
    code: "unknown_agent",
  });
});

it("inlines small nontext blocks and measures the entire entry in UTF-8 bytes", () => {
  const entry = {
    id: "u",
    role: "user",
    content: [
      { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
      { type: "json", value: { ok: true } },
    ],
  };
  const read = () => answerTranscriptRequest([entry], { type: "read", options: {} }).entries[0];
  expect(read()).toEqual(entry);
  expect(answerTranscriptRequest([entry], { type: "readText", id: "u" })).toBe("");
  const text = { type: "text", text: "界".repeat(1000) };
  entry.content.push(text);
  text.text += "x".repeat(4096 - Buffer.byteLength(JSON.stringify(entry)));
  expect(read()).toEqual(entry);
  text.text += "x";
  expect(read()).toMatchObject({ id: "u", truncated: true });
});
