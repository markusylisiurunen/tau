import { expect, it } from "vitest";
import { AVAILABLE, unavailable } from "../dist/core/agent/capabilities.js";
import { createModelsPackage } from "../dist/core/code_mode/models.js";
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
  const api = createTranscriptPackage(() => transcript, {
    availability: unavailable("offline"),
  }).api;
  await expect(api.chapters([{ model: "openai/gpt-6-luna" }], context)).rejects.toMatchObject({
    code: "unavailable",
  });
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
    index: 4,
    total: 4,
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
  const range = { epoch: 1, from: 2, to: 3, limit: 1 };
  await expect(api.read([range], context)).resolves.toEqual({
    entries: [page.entries[1]],
    hasEarlier: false,
    hasLater: true,
  });
  await expect(api.read([{ ...range, after: "failed" }], context)).resolves.toEqual({
    entries: [page.entries[2]],
    hasEarlier: true,
    hasLater: false,
  });
  await expect(api.read([{ from: 2 }], context)).rejects.toMatchObject({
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
    epoch: 1,
    index: 1,
    total: 1,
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

it("locates evidence across windows and opens the corresponding chapter by position", async () => {
  const user = (id, text) => ({ id, message: { role: "user", timestamp: 1, content: text } });
  const transcript = Transcript.fromWindows(
    [
      [user("a", "review"), user("b", `${"x".repeat(80000)}push`), user("c", "yes")],
      [user("d", "wait")],
    ],
    {},
  );
  const decisions = { model: "openai/gpt-6-luna-decisions" };
  const chat = { model: "openai/gpt-6-luna", reasoning: "medium" };
  let starts = [1, 2];
  let batches = 0;
  const fetchImpl = async (_, { body }) => {
    const request = JSON.parse(body);
    if (request.questions) {
      batches++;
      const { messages } = JSON.parse(request.state);
      const answers = {};
      for (const key of Object.keys(request.questions)) {
        const { text } = messages.find((row) => row.key === key);
        answers[key] = {
          type: "noul",
          noul: text.endsWith("push") ? 0.8 : text === "wait" ? 0.99 : 0.1,
        };
      }
      return Response.json({
        model: request.model,
        answers,
        usage: { input_tokens: 10, output_tokens: 1 },
      });
    }
    expect(request.reasoning.effort).toBe(chat.reasoning);
    const rows = JSON.parse(request.messages.at(-1).content[0].text);
    expect(rows.map((row) => row.index)).toEqual([1, 2, 3]);
    const content = JSON.stringify({
      chapters: starts.map((firstIndex) => ({
        firstIndex,
        title: "Review",
        points: ["Check approval"],
      })),
    });
    return Response.json({
      model: request.model,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    });
  };
  const { inference } = createModelsPackage(
    {},
    { apiKeys: { openrouter: "fake" } },
    AVAILABLE,
    fetchImpl,
  );
  const { api } = createTranscriptPackage(() => transcript, inference);
  const result = await api.search(["Did the user approve pushing?", decisions], context);
  expect(result.matches).toMatchObject([
    { entry: { id: "d", epoch: 2, index: 1, total: 1 }, relevance: 0.99 },
    { entry: { id: "b", epoch: 1, index: 2, total: 3, truncated: true }, relevance: 0.8 },
  ]);
  expect(result.usage).toEqual({ inputTokens: 10 * batches, outputTokens: batches });
  const { chapters } = await api.chapters(
    [{ ...chat, epoch: result.matches[1].entry.epoch }],
    context,
  );
  expect(chapters).toMatchObject([
    { firstId: "a", lastId: "a", firstIndex: 1, lastIndex: 1 },
    { firstId: "b", lastId: "c", firstIndex: 2, lastIndex: 3, epoch: 1, total: 3 },
  ]);
  const { epoch, firstIndex, lastIndex } = chapters[1];
  const page = await api.read([{ epoch, from: firstIndex, to: lastIndex }], context);
  expect(page.entries.map((entry) => entry.id)).toEqual(["b", "c"]);
  starts = [1, 2, 2];
  await expect(api.chapters([{ ...chat, epoch }], context)).rejects.toThrow();
});
