import { expect, it } from "vitest";
import { AVAILABLE, unavailable } from "../dist/core/agent/capabilities.js";
import { createHistoryPackage } from "../dist/core/code_mode/history.js";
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
  const result = `start${"🙂".repeat(80000)}end`;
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
              { type: "text", text: "okay", textSignature: "private" },
              {
                type: "toolCall",
                id: "call",
                name: "inspect",
                arguments: { key: `start${"x".repeat(2500)}end` },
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
  const all = transcript.entries();
  const [first, second] = await api.format([all], context);
  expect(first.entryIds[4]).toBe("result");
  expect(first.callIds).toEqual({ c1: "call" });
  expect(second.entryIds[1]).toBe("summary");
  const rows = first.text.split("\n").map((line) => line.split("\t"));
  expect(rows[0]).toEqual(["1", "user", JSON.stringify(user.content)]);
  expect(rows[3]).toEqual([
    "3",
    "tool_call",
    "c1",
    "inspect",
    expect.stringMatching(/startx+…x+end/),
  ]);
  expect(rows[5]).toEqual([
    "4",
    "tool_result",
    "c1",
    "succeeded",
    expect.stringMatching(/^"start🙂+…🙂+end"$/u),
  ]);
  expect(first.text).not.toContain("private");
  const [group] = await api.chunk([all, { maxTokens: 1 }], context);
  expect(group.chunks.map((c) => c.text).join("\n")).toBe(first.text);
  expect(group.chunks).toHaveLength(4);
  const [short] = await api.format(
    [[all[2]], { timestamps: true, maxMessageTokens: 1, maxToolArgumentsTokens: 1 }],
    context,
  );
  expect(short.text.split("\n")).toEqual([
    '3\t2\tassistant\t"o…"',
    '3\t2\ttool_call\tc1\tinspect\t{…"}',
    '3\t2\tassistant\t"ow"',
  ]);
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
  await expect(api.readText(["response"], context)).resolves.toBe("okay\nnow");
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
  const long = "x".repeat(100000);
  const transcript = Transcript.fromWindows(
    [
      [
        user("a", long),
        user("b", `${long}push`),
        ...Array.from({ length: 5 }, (_, i) => user(`context-${i}`, long)),
        user("more", long),
        user("yes", "yes"),
      ],
      [user("d", "wait")],
    ],
    {},
  );
  const decisions = { model: "typesafe/jev-1.16" };
  const chat = { model: "google/gemini-helium", reasoning: "low" };
  let starts = [1, 2];
  let batches = 0;
  const fetchImpl = async (_, { body }) => {
    const request = JSON.parse(body);
    if (request.questions) {
      batches++;
      const [header, ...lines] = request.state.split("\n");
      expect(JSON.parse(header).question).toBe("Did the user approve pushing?");
      const messages = lines.map((line) => {
        const [index, role, text] = line.split("\t");
        expect(role).toBe("user");
        return { index: Number(index), text: JSON.parse(text) };
      });
      if (messages.some((row) => row.text === "wait")) expect(messages).toHaveLength(1);
      if (request.questions.m7) expect(messages.map((row) => row.index)).toContain(6);
      const answers = {};
      for (const key of Object.keys(request.questions)) {
        const { text } = messages.find((row) => `m${row.index}` === key);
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
    const lines = request.messages.at(-1).content[0].text.split("\n");
    const previous = lines[0].startsWith("{")
      ? JSON.parse(lines.shift()).previousChapter
      : undefined;
    const indices = lines.map((line) => Number(line.split("\t")[0]));
    if (previous) {
      expect(previous.firstIndex).toBe(2);
      expect(indices).toEqual([8, 9]);
    } else expect(indices).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const content = JSON.stringify({
      chapters: (previous ? [2, 9] : starts).map((firstIndex) => ({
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
    { entry: { id: "b", epoch: 1, index: 2, total: 9, truncated: true }, relevance: 0.8 },
  ]);
  expect(result.usage).toEqual({ inputTokens: 10 * batches, outputTokens: batches });
  const { chapters } = await api.chapters(
    [{ ...chat, epoch: result.matches[1].entry.epoch }],
    context,
  );
  expect(chapters).toMatchObject([
    { firstId: "a", lastId: "a", firstIndex: 1, lastIndex: 1 },
    { firstId: "b", lastId: "more", firstIndex: 2, lastIndex: 8, epoch: 1, total: 9 },
    { firstId: "yes", lastId: "yes", firstIndex: 9, lastIndex: 9 },
  ]);
  const { epoch, firstIndex, lastIndex } = chapters[1];
  const page = await api.read([{ epoch, from: firstIndex, to: lastIndex }], context);
  expect(page.entries.map((entry) => entry.id)).toEqual(
    transcript.items.slice(1, 8).map((item) => item.id),
  );
  starts = [1, 2, 2];
  await expect(api.chapters([{ ...chat, epoch }], context)).rejects.toThrow();
});

it("limits concurrent search batches and cancels outstanding calls on failure", async () => {
  const entries = Array.from({ length: 801 }, (_, i) => ({
    id: String(i),
    message: { role: "user", timestamp: i, content: "test" },
  }));
  const transcript = Transcript.fromWindows([entries], {});
  const error = new Error("provider error");
  let started = 0;
  let cancelled = 0;
  const { api } = createTranscriptPackage(() => transcript, {
    availability: AVAILABLE,
    async decisions(_, __, signal) {
      if (++started === 1) throw error;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      cancelled++;
      signal.throwIfAborted();
    },
  });
  await expect(
    api.search(["test", { model: "openai/gpt-6-luna-decisions" }], context),
  ).rejects.toBe(error);
  expect(started).toBe(4);
  expect(cancelled).toBe(3);
});

it("keeps history calls and results together and resolves the same references in overlapping chunks", async () => {
  const { api } = createHistoryPackage({});
  const entries = Array.from({ length: 6 }, (_, i) => ({
    id: `id${i}`,
    sourceIds: [],
    timestamp: i,
    type: "tool",
    name: "bash",
    arguments: { command: "ls" },
    outcome: "succeeded",
    result: [{ type: "text", text: "a\nb" }],
  }));
  const [full] = await api.format([entries], context);
  expect(full.text.split("\n").slice(0, 2)).toEqual([
    '1\ttool_call\tc1\tbash\t{"command":"ls"}',
    '1\ttool_result\tc1\tsucceeded\t"a\\nb"',
  ]);
  const maxTokens = Math.ceil(Buffer.byteLength(full.text.split("\n").slice(0, 6).join("\n")) / 6);
  const [{ epoch, chunks, entryIds, callIds }] = await api.chunk(
    [entries, { maxTokens, overlap: 1 }],
    context,
  );
  expect(epoch).toBe(1);
  expect(entryIds[3]).toBe(callIds.c3);
  expect(chunks[1]).toMatchObject({
    firstIndex: 3,
    lastIndex: 3,
    contextFirstIndex: 2,
    contextLastIndex: 4,
  });
  expect(chunks.every((c) => c.estimatedTokens <= maxTokens)).toBe(true);
  expect(chunks[1].text).toBe(full.text.split("\n").slice(2, 8).join("\n"));
});
