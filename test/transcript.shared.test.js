import { expect, it } from "vitest";
import { createTranscriptPackage } from "../dist/core/code_mode/transcript.js";
import { Transcript } from "../dist/core/session/transcript.js";
import { formatTauUserText } from "../dist/core/utils/user_text.js";

const context = { signal: new AbortController().signal };

it("exposes exactly the caller's public message blocks and keeps hidden user instructions", async () => {
  const user = {
    role: "user",
    content: formatTauUserText({ text: "", hiddenSystemMessages: ["worker finished"] }),
    timestamp: 1,
  };
  const transcript = Transcript.fromWindows([
    [
      { id: "user", message: user },
      {
        id: "failed",
        message: { role: "assistant", timestamp: 1, stopReason: "error", content: [] },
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
          content: [{ type: "text", text: "🙂".repeat(80000) }],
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
  ]);
  const api = createTranscriptPackage(() => transcript).api;
  const page = await api.read([], context);
  expect(page.entries.map(({ id, epoch }) => [id, epoch])).toEqual([
    ["user", 1],
    ["response", 1],
    ["result", 1],
    ["summary", 2],
    ["note", 2],
  ]);
  expect(page.entries[0].content).toContain("<system>worker finished</system>");
  expect(JSON.stringify(page)).not.toContain("private");
  expect(page.entries[1].content).toHaveLength(2);
  expect(page.entries[2].truncated).toBe(true);
  expect((await api.read([{ before: "response" }], context)).entries).toEqual(
    page.entries.slice(0, 1),
  );
  expect((await api.read([{ after: "response" }], context)).entries).toEqual(page.entries.slice(2));
  await expect(api.read([{ after: "user", before: "result" }], context)).rejects.toMatchObject({
    code: "invalid_arguments",
  });
  await expect(api.get(["foreign"], context)).rejects.toMatchObject({ code: "unknown_entry" });
  let chunk = await api.get(["result"], context);
  let json = chunk.json;
  while (chunk.nextCursor) {
    chunk = await api.get(["result", { cursor: chunk.nextCursor }], context);
    json += chunk.json;
  }
  expect(JSON.parse(json).content[0].text).toBe("🙂".repeat(80000));
  expect(json).not.toContain("private");
});
