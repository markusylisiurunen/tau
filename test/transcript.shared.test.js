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
  const api = createTranscriptPackage(transcript, {
    availability: unavailable("offline"),
  }).api;
  await expect(api.chapters([], context)).rejects.toMatchObject({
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
    expect.stringMatching(/startx+… \(truncated\) …x+end/),
  ]);
  expect(rows[5]).toEqual([
    "4",
    "tool_result",
    "c1",
    "succeeded",
    expect.stringMatching(/^"start🙂+… \(truncated\) …🙂+end"$/u),
  ]);
  expect(first.text).not.toContain("private");
  await expect(api.chunk([all, { maxTokens: 1 }], context)).rejects.toMatchObject({
    code: "invalid_arguments",
  });
  const [group] = await api.chunk([all], context);
  expect(group.chunks.map((c) => c.text).join("\n")).toBe(first.text);
  expect(group.chunks).toHaveLength(1);
  const [prepared] = await api.prepare([all, { maxEntries: 2 }], context);
  expect(prepared.records.map((r) => r.text).join("\n")).toBe(first.text);
  expect(prepared.chunks).toHaveLength(2);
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
  text.text += "x".repeat(16 * 1024 - Buffer.byteLength(JSON.stringify(entry)));
  expect(read()).toEqual(entry);
  text.text += "x";
  expect(read()).toMatchObject({ id: "u", truncated: true });
});

it("locates evidence across windows and opens the corresponding chapter by position", async () => {
  const user = (id, text) => ({ id, message: { role: "user", timestamp: 1, content: text } });
  const long = "x".repeat(52_000);
  const transcript = Transcript.fromWindows(
    [
      [
        user("a", long),
        user("b", `${long}push`),
        ...Array.from({ length: 13 }, (_, i) => user(`context-${i}`, long)),
        user("more", long),
        user("yes", "yes"),
      ],
      [user("d", "wait")],
    ],
    {},
  );
  let starts = [1, 2];
  let batches = 0;
  const fetchImpl = async (_, { body }) => {
    const request = JSON.parse(body);
    if (request.questions) {
      batches++;
      const [header, ...lines] = request.state.split("\n");
      expect(JSON.parse(header).question).toBe("Did the user approve pushing?");
      expect(lines.shift()).toBe(new Date(1).toISOString());
      expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(65_536 * 6);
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
    expect(request.model).toBe("openai/gpt-6-luna");
    expect(request.reasoning.effort).toBe("medium");
    const lines = request.messages.at(-1).content[0].text.split("\n");
    const previous = lines[0].startsWith("{")
      ? JSON.parse(lines.shift()).previousChapter
      : undefined;
    expect(lines.shift()).toBe(new Date(1).toISOString());
    const indices = lines.map((line) => Number(line.split("\t")[0]));
    if (previous) {
      expect(previous.firstIndex).toBe(2);
      expect(indices).toEqual([16, 17]);
    } else expect(indices).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    const content = JSON.stringify({
      chapters: (previous ? [2, 17] : starts).map((firstIndex) => ({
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
  const { api } = createTranscriptPackage(transcript, inference);
  const result = await api.search(["Did the user approve pushing?"], context);
  expect(result.matches).toMatchObject([
    { entry: { id: "d", epoch: 2, index: 1, total: 1 }, relevance: 0.99 },
    { entry: { id: "b", epoch: 1, index: 2, total: 17, truncated: true }, relevance: 0.8 },
  ]);
  expect(result.usage).toEqual({ inputTokens: 10 * batches, outputTokens: batches });
  const { chapters } = await api.chapters([{ epoch: result.matches[1].entry.epoch }], context);
  expect(chapters).toMatchObject([
    { firstId: "a", lastId: "a", firstIndex: 1, lastIndex: 1 },
    { firstId: "b", lastId: "more", firstIndex: 2, lastIndex: 16, epoch: 1, total: 17 },
    { firstId: "yes", lastId: "yes", firstIndex: 17, lastIndex: 17 },
  ]);
  const { epoch, firstIndex, lastIndex } = chapters[1];
  const page = await api.read([{ epoch, from: firstIndex, to: lastIndex }], context);
  expect(page.entries.map((entry) => entry.id)).toEqual(
    transcript.items.slice(1, 16).map((item) => item.id),
  );
  starts = [1, 2, 2];
  await expect(api.chapters([{ epoch }], context)).rejects.toThrow();
});

it("gives search ten neighboring entries on each side but scores each entry once", async () => {
  const entries = Array.from({ length: 450 }, (_, i) => ({
    id: String(i + 1),
    message: { role: "user", timestamp: i, content: "test" },
  }));
  const ranges = [];
  const scored = [];
  const { api } = createTranscriptPackage(Transcript.fromWindows([entries], {}), {
    availability: AVAILABLE,
    async decisions(state, { questions }) {
      const indices = Array.from(state.matchAll(/^(\d+)\t/gm), (match) => Number(match[1]));
      const ids = Object.keys(questions);
      ranges.push([indices[0], indices.at(-1), ids.length]);
      scored.push(...ids);
      return {
        answers: Object.fromEntries(ids.map((id) => [id, { type: "noul", noul: 0 }])),
      };
    },
  });
  await api.search(["test"], context);
  expect(ranges).toEqual([
    [1, 210, 200],
    [191, 410, 200],
    [391, 450, 50],
  ]);
  expect(scored).toEqual(entries.map(({ id }) => `m${id}`));
});

it("limits concurrent search batches and cancels outstanding calls on failure", async () => {
  const entries = Array.from({ length: 1601 }, (_, i) => ({
    id: String(i),
    message: { role: "user", timestamp: i, content: "test" },
  }));
  const transcript = Transcript.fromWindows([entries], {});
  const error = new Error("provider error");
  let started = 0;
  let cancelled = 0;
  const { api } = createTranscriptPackage(transcript, {
    availability: AVAILABLE,
    async decisions(_, __, signal) {
      if (++started === 1) throw error;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      cancelled++;
      signal.throwIfAborted();
    },
  });
  await expect(api.search(["test"], context)).rejects.toBe(error);
  expect(started).toBe(8);
  expect(cancelled).toBe(7);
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
  expect(full).not.toHaveProperty("epoch");
  expect(full.text.split("\n").slice(0, 2)).toEqual([
    '1\ttool_call\tc1\tbash\t{"command":"ls"}',
    '1\ttool_result\tc1\tsucceeded\t"a\\nb"',
  ]);
  const maxTokens = Math.ceil(Buffer.byteLength(full.text.split("\n").slice(0, 6).join("\n")) / 6);
  const [group] = await api.chunk([entries, { maxTokens, overlap: 1 }], context);
  expect(group).not.toHaveProperty("epoch");
  const { chunks, entryIds, callIds } = group;
  expect(entryIds[3]).toBe(callIds.c3);
  const slice = entries.slice(2).map((entry, i) => ({ ...entry, index: 3 + i }));
  const [prepared] = await api.prepare([slice, { maxEntries: 2, overlap: 1 }], context);
  expect(prepared.entryIds[3]).toBe(entries[2].id);
  expect(prepared.records.map((r) => r.index)).toEqual([3, 4, 5, 6]);
  expect(prepared.records[0].text.split("\n")).toHaveLength(2);
  expect(prepared.chunks).toEqual([
    { firstIndex: 3, lastIndex: 4, contextFirstIndex: 3, contextLastIndex: 5 },
    { firstIndex: 5, lastIndex: 6, contextFirstIndex: 4, contextLastIndex: 6 },
  ]);
  await expect(api.format([slice.reverse()], context)).rejects.toMatchObject({
    code: "invalid_arguments",
  });
  expect(chunks).toMatchObject([
    { firstIndex: 1, lastIndex: 3, contextFirstIndex: 1, contextLastIndex: 4 },
    { firstIndex: 4, lastIndex: 6, contextFirstIndex: 3, contextLastIndex: 6 },
  ]);
  expect(chunks[1].text).toBe(full.text.split("\n").slice(4).join("\n"));
  expect(chunks[1].estimatedTokens).toBe(Math.ceil(Buffer.byteLength(chunks[1].text) / 6));
});

it("screens only summaries, isolates each tail and accounts for every unscreened ID", async () => {
  const ids = ["a", "b", "a", "stale", "long", "absent", "gone", "broken"];
  const calls = [];
  const reads = [];
  const history = {
    async sessions(batch) {
      return batch
        .filter((id) => id !== "gone")
        .map((sessionId) => ({
          sessionId,
          createdAt: 0,
          updatedAt: 3,
          lastEntryId: ["a", "b"].includes(sessionId) ? "first" : "last",
          digest:
            sessionId === "absent"
              ? undefined
              : { title: sessionId, summary: "earlier", updatedThroughEntryId: "first" },
        }));
    },
    async read({ sessionId, afterEntryId }) {
      reads.push([sessionId, afterEntryId]);
      if (sessionId === "broken") throw new Error("offline");
      return {
        session: { lastEntryId: "last" },
        entries: [
          {
            type: "user",
            timestamp: 3,
            id: "last",
            sourceIds: [],
            content: sessionId === "long" ? "x".repeat(120000) : "changed my mind",
          },
        ],
      };
    },
  };
  const { api } = createHistoryPackage(history, {
    availability: AVAILABLE,
    async decisions({ sessions }) {
      calls.push(sessions);
      const answers = Object.fromEntries(
        sessions.map(({ id, title, tail }) => [
          id,
          { type: "noul", noul: tail ? 0.9 : title === "a" ? 0.7 : 0.01 },
        ]),
      );
      return { answers, usage: { inputTokens: 10, outputTokens: 1, cost: 0.01 } };
    },
  });
  const result = await api.find(["What changed?", { mode: "summary", sessionIds: ids }], context);
  expect(calls).toMatchObject([
    [{ title: "a" }, { title: "b" }],
    [{ title: "stale", tail: expect.stringContaining("changed my mind") }],
  ]);
  expect(reads).toEqual([
    ["stale", "first"],
    ["long", "first"],
    ["broken", "first"],
  ]);
  expect(result).toMatchObject({
    matches: [
      { sessionId: "stale", relevance: 0.9 },
      { sessionId: "a", relevance: 0.7 },
    ],
    unevaluated: [
      { sessionId: "absent", reason: "missing_summary" },
      { sessionId: "long", reason: "tail_too_large" },
    ],
    failed: [
      { sessionId: "gone", code: "not_found" },
      { sessionId: "broken", message: "offline" },
    ],
    usage: { inputTokens: 20, outputTokens: 2, cost: 0.02 },
  });
});

it("keeps history evidence and chapter references stable across pages as a session grows", async () => {
  const sessionId = "recorded";
  const entries = [
    "2026-04-04T23:55Z",
    "2026-04-04T23:56Z",
    "2026-04-05T00:01Z",
    "2026-04-05T00:31Z",
    "2026-04-05T00:32Z",
  ].map((time, i) => ({
    id: `u${i}`,
    timestamp: Date.parse(time),
    type: "user",
    sourceIds: [],
    content: i === 3 ? "long".repeat(5_000) : "short",
  }));
  const { api } = createHistoryPackage(
    {
      async read({ cursor }) {
        return cursor
          ? { session: { lastEntryId: "u4" }, entries: entries.slice(2) }
          : { session: { lastEntryId: "u3" }, entries: entries.slice(0, 2), nextCursor: "next" };
      },
    },
    {
      availability: AVAILABLE,
      async decisions(state, { questions }) {
        expect(Object.keys(questions)).toEqual(["m1", "m2", "m3", "m4"]);
        expect(state.split("\n").filter((line) => line.startsWith("2026-"))).toEqual(
          [0, 2, 3].map((i) => new Date(entries[i].timestamp).toISOString()),
        );
        return {
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [id, { type: "noul", noul: id === "m4" ? 0.9 : 0 }]),
          ),
        };
      },
      async chat() {
        return {
          status: "complete",
          answer: { chapters: [{ firstIndex: 1, title: "Scope", points: ["Check"] }] },
        };
      },
    },
  );
  const { matches } = await api.search(["what happened?", { sessionId }], context);
  expect(matches).toMatchObject([{ entry: { id: "u3", truncated: true }, relevance: 0.9 }]);
  const { chapters } = await api.chapters([{ sessionId }], context);
  expect(chapters[0]).not.toHaveProperty("epoch");
  expect(chapters).toMatchObject([{ firstId: "u0", lastId: "u3", total: 4 }]);
});

it.each([
  {
    count: 60,
    bytes: 8_000,
    ranges: [
      [1, 55],
      [44, 60],
    ],
  },
  {
    count: 40,
    bytes: 19_000,
    ranges: [
      [1, 22],
      [19, 40],
    ],
  },
])("bounds discovery overlap for $bytes-byte messages", async ({ count, bytes, ranges }) => {
  const entries = Array.from({ length: count }, (_, i) => ({
    id: String(i + 1),
    sourceIds: [],
    timestamp: i,
    type: "user",
    content: "x".repeat(bytes),
  }));
  const chunks = [];
  const { api } = createHistoryPackage(
    {
      async read() {
        return {
          session: { lastEntryId: entries.at(-1).id, createdAt: 0, updatedAt: count },
          entries,
        };
      },
    },
    {
      availability: AVAILABLE,
      async decisions({ sessions: [{ transcript }] }) {
        chunks.push(transcript);
        return { answers: { s0: { type: "noul", noul: 0.9 } } };
      },
    },
  );
  await api.find(["test", { sessionIds: ["recorded"], mode: "transcript" }], context);
  const indices = chunks.map((chunk) => {
    expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual((65_536 + 2 * 8192) * 6);
    return Array.from(chunk.matchAll(/^(\d+)\t/gm), (match) => Number(match[1]));
  });
  expect(indices.map((ids) => [ids[0], ids.at(-1)])).toEqual(ranges);
});

it("discards a partial transcript score when a later chunk fails, without losing other sessions", async () => {
  const { api } = createHistoryPackage(
    {
      async read({ sessionId }) {
        const entries = Array.from({ length: sessionId === "broken" ? 6 : 1 }, (_, i) => ({
          id: `${i}`,
          sourceIds: [],
          timestamp: 1,
          type: "user",
          content: `${sessionId} ${"x".repeat(95000)} ${i}`,
        }));
        return { session: { lastEntryId: entries.at(-1).id, createdAt: 0, updatedAt: 2 }, entries };
      },
    },
    {
      availability: AVAILABLE,
      async decisions({ sessions: [{ transcript }] }) {
        if (transcript.includes(' 5"')) throw new Error("chunk failed");
        return {
          answers: { s0: { type: "noul", noul: 0.92 } },
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    },
  );
  const result = await api.find(
    ["evidence", { sessionIds: ["broken", "ok"], mode: "transcript" }],
    context,
  );
  expect(result.matches).toEqual([{ sessionId: "ok", relevance: 0.92 }]);
  expect(result.failed).toMatchObject([{ sessionId: "broken", message: "chunk failed" }]);
  expect(result.usage.inputTokens).toBeGreaterThan(1);
});

it("isolates moderated inputs but stops discovery on an account-level 403", async () => {
  const history = {
    async read({ sessionId }) {
      return {
        session: { lastEntryId: "u", createdAt: 0, updatedAt: 1 },
        entries: [{ id: "u", type: "user", timestamp: 1, sourceIds: [], content: sessionId }],
      };
    },
  };
  const fetchImpl = async (_, { body }) => {
    const { state, model } = JSON.parse(body);
    const { transcript } = JSON.parse(state).sessions[0];
    if (transcript.includes("denied")) {
      return Response.json(
        { error: { code: 403, metadata: { limit_source: "key" } } },
        { status: 403 },
      );
    }
    if (transcript.includes("blocked")) {
      return Response.json(
        {
          error: { code: 403, metadata: { reasons: ["policy"], flagged_input: "sensitive text" } },
        },
        { status: transcript.includes("embedded") ? 200 : 403 },
      );
    }
    return Response.json({
      model,
      answers: { s0: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 10, output_tokens: 1 },
    });
  };
  const { inference } = createModelsPackage(
    {},
    { apiKeys: { openrouter: "fake" } },
    AVAILABLE,
    fetchImpl,
  );
  const { api } = createHistoryPackage(history, inference);
  const find = (sessionIds) => api.find(["test", { sessionIds, mode: "transcript" }], context);
  const result = await find(["ok", "blocked", "embedded-blocked"]);
  expect(result.matches).toEqual([{ sessionId: "ok", relevance: 0.9 }]);
  expect(result.failed.map(({ sessionId, code }) => [sessionId, code]).sort()).toEqual([
    ["blocked", "moderation"],
    ["embedded-blocked", "moderation"],
  ]);
  expect(JSON.stringify(result)).not.toContain("sensitive text");
  await expect(find(["ok", "denied"])).rejects.toMatchObject({ status: 403, code: "model_access" });
});
