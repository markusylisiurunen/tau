import { expect, it } from "vitest";
import { createTranscriptPackage } from "../dist/core/code_mode/transcript.js";
import { Transcript } from "../dist/core/session/transcript.js";
import { formatTauUserText } from "../dist/core/utils/user_metadata.js";

const context = { signal: new AbortController().signal };

it("exposes exactly the caller's public message blocks and keeps hidden user instructions", async () => {
  const transcript = new Transcript();
  const api = createTranscriptPackage(() => transcript).api;
  const user = {
    role: "user",
    content: formatTauUserText({ text: "", hiddenSystemMessages: ["worker finished"] }),
    timestamp: 1,
  };
  transcript.update([
    { id: "user", message: user },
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
  ]);
  const page = await api.read([], context);
  expect(page.entries[0].content).toContain("<system>worker finished</system>");
  expect(JSON.stringify(page)).not.toContain("private");
  expect(page.entries[1].content).toHaveLength(2);
  expect(page.entries[2].truncated).toBe(true);
  expect((await api.read([{ before: "response" }], context)).entries).toEqual(
    page.entries.slice(0, 1),
  );
  expect((await api.read([{ after: "response" }], context)).entries).toEqual(
    page.entries.slice(-1),
  );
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
