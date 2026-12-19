import { describe, expect, it, vi } from "vitest";
import { AgentRuntime } from "../dist/core/agent/agent_runtime.js";
import { McpManager } from "../dist/core/mcp/manager.js";
import { personas } from "../dist/core/personas.js";
import { AgentJobRegistry } from "../dist/core/tools/agent_jobs.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { HostedEphemeralAgentSession } from "../dist/host/hosted_ephemeral_agent_session.js";

function createAssistant(text) {
  const model = personas[0].model;
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
    },
    timestamp: Date.now(),
  };
}

function createStream(message) {
  return {
    async *[Symbol.asyncIterator]() {},
    async result() {
      return message;
    },
  };
}

function createFailingStream(partialText, error) {
  const partial = createAssistant(partialText);
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", contentIndex: 0, delta: partialText, partial };
      throw error;
    },
    async result() {
      throw error;
    },
  };
}

async function createSession(recordUsage = vi.fn(), config = {}, reasoning = "medium") {
  const backend = createLocalToolExecutionBackend();
  backend.runNodeScript = vi.fn(async () => ({
    exitCode: 0,
    output: JSON.stringify({ files: [], unreadableDirs: [] }),
    truncated: false,
  }));
  const executionEnvironment = {
    snapshot: () => ({ kind: "local", cwd: "/repo", home: "/home/user" }),
    getToolExecutionBackend: () => backend,
  };
  const emitUpdate = vi.fn();
  const jobs = new AgentJobRegistry();
  const mcp = new McpManager();
  return {
    jobs,
    backend,
    emitUpdate,
    recordUsage,
    session: await HostedEphemeralAgentSession.create({
      cwd: "/repo",
      prompt: { shared: "captured persona", environment: "captured instructions" },
      jobs,
      contextId: "ephemeral-1",
      persona: personas[0],
      config,
      executionEnvironment,
      instructions: "review the diff",
      history: {},
      mcp: () => mcp,
      reasoning,
      emitUpdate,
      recordUsage,
    }),
  };
}

describe("HostedEphemeralAgentSession", () => {
  it("preserves captured instructions and native system messages when forking", async () => {
    const { session } = await createSession();
    try {
      const source = await session.getOrCreateThread("source");
      await source.runtime.commitSystemMessage("fork instruction");
      const fork = await session.getOrCreateThread("fork", "source");
      expect(fork.runtime.rawHistory).toEqual(source.runtime.rawHistory);
      const stream = vi.fn(() => createStream(createAssistant("done")));
      fork.runtime.spec.model.stream = stream;
      await session.submitThreadMessage({
        contextId: "ephemeral-1",
        threadId: "fork",
        message: "continue",
      });
      const { systemPrompt, messages } = stream.mock.calls[0][0];
      expect(systemPrompt).toContain("captured persona");
      expect(systemPrompt).toContain("captured instructions");
      expect(systemPrompt).toContain("review the diff");
      expect(messages[0]).toEqual(source.runtime.rawHistory[0]);
      expect(messages[0]).toMatchObject({ role: "system", content: "fork instruction" });
    } finally {
      await session.dispose();
    }
  });

  it("continues and forks thread state", async () => {
    const { session, recordUsage, emitUpdate } = await createSession(vi.fn(), {}, "low");
    const source = await session.getOrCreateThread("source");
    expect(source.runtime).toBeInstanceOf(AgentRuntime);
    expect(source.runtime.spec.attribution.reasoningEffort).toBe("low");
    const sourceResponses = [createAssistant("first"), createAssistant("continued")];
    source.runtime.spec.model.stream = vi.fn(() => createStream(sourceResponses.shift()));

    await expect(
      session.submitThreadMessage({
        contextId: "ephemeral-1",
        threadId: "source",
        message: "first request",
        reasoning: "high",
      }),
    ).resolves.toEqual({ threadId: "source", response: "first" });
    expect(source.runtime.spec.attribution.reasoningEffort).toBe("high");
    await expect(
      session.submitThreadMessage({
        contextId: "ephemeral-1",
        threadId: "source",
        message: "continue",
      }),
    ).resolves.toEqual({ threadId: "source", response: "continued" });
    expect(source.runtime.spec.attribution.reasoningEffort).toBe("high");

    const inheritedFork = await session.getOrCreateThread("inherited-fork", "source");
    expect(inheritedFork.runtime.spec.attribution.reasoningEffort).toBe("high");

    source.runtime.spec.model.stream = vi.fn(() => createStream(createAssistant("forked")));
    await expect(
      session.submitThreadMessage({
        contextId: "ephemeral-1",
        threadId: "fork",
        forkFromThreadId: "source",
        message: "alternate path",
        reasoning: "minimal",
      }),
    ).resolves.toEqual({ threadId: "fork", response: "forked" });

    const fork = await session.getOrCreateThread("fork");
    expect(emitUpdate).toHaveBeenCalledWith(
      "fork",
      expect.objectContaining({
        costTotal: 0,
        usage: expect.objectContaining({ contextWindowUsageTokens: 3 }),
      }),
    );
    expect(fork.runtime).toBeInstanceOf(AgentRuntime);
    expect(fork.runtime.agentIdValue).not.toBe(source.runtime.agentIdValue);
    expect(fork.runtime.rawHistory.slice(0, source.runtime.rawHistory.length)).toEqual(
      source.runtime.rawHistory,
    );
    expect(fork.runtime.spec.attribution.reasoningEffort).toBe("minimal");
    expect(source.runtime.spec.attribution.reasoningEffort).toBe("high");

    expect(recordUsage).toHaveBeenCalledTimes(3);
    for (const [entry] of recordUsage.mock.calls) {
      expect(entry.agent).toEqual({ type: "ephemeral" });
    }
    expect(recordUsage.mock.calls.map(([entry]) => entry.reasoningEffort)).toEqual([
      "high",
      "high",
      "minimal",
    ]);
  });

  it("forks the full transcript while keeping later messages on their own branches", async () => {
    const { session } = await createSession();
    try {
      const source = await session.getOrCreateThread("source");
      source.runtime.spec.model.stream = () => createStream(createAssistant("answer"));
      await source.submitMessage("before compaction");
      const first = source.runtime.rawHistoryEntriesSnapshot[0];
      await source.runtime.compact();
      const fork = await session.getOrCreateThread("fork", "source");
      await source.submitMessage("source only");
      await fork.submitMessage("fork only");
      const sourceInput = source.runtime.rawHistoryEntriesSnapshot.at(-2).id;
      const forkInput = fork.runtime.rawHistoryEntriesSnapshot.at(-2).id;
      expect(fork.runtime.rawHistoryEntriesSnapshot.some(({ id }) => id === first.id)).toBe(false);
      expect(fork.transcript.items[fork.transcript.positions.get(first.id)]).toMatchObject(first);
      expect(fork.transcript.positions.has(sourceInput)).toBe(false);
      expect(source.transcript.positions.has(forkInput)).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("keeps recovered tool outcomes in a fork without adding tool results to the model context", async () => {
    const { session } = await createSession();
    try {
      const thread = await session.getOrCreateThread("source");
      const call = { type: "toolCall", id: "unknown", name: "unknown_tool", arguments: {} };
      const text = { type: "text", text: "starting" };
      const partial = { ...createAssistant(""), content: [text, call] };
      thread.runtime.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "text_end", contentIndex: 0, content: text.text, partial };
          yield { type: "toolcall_start", contentIndex: 1, partial };
          yield { type: "toolcall_end", contentIndex: 1, toolCall: call, partial };
        },
        async result() {
          return { ...partial, content: [], stopReason: "aborted" };
        },
      });
      await expect(thread.runtime.submit("run the tool")).resolves.toMatchObject({ aborted: true });
      const fork = await session.getOrCreateThread("fork", "source");
      const entries = fork.transcript.entries();
      expect(entries).toEqual(thread.transcript.entries());
      expect(entries[1]).toMatchObject({ stopReason: "aborted", content: [text, call] });
      expect(entries[2]).toMatchObject({
        role: "toolResult",
        toolCallId: call.id,
        outcome: "blocked",
      });
      expect(fork.runtime.rawHistory.map(({ role }) => role)).toEqual([
        "user",
        "assistant",
        "user",
      ]);
    } finally {
      session.dispose();
    }
  });

  it.each(["thrown", "returned"])(
    "keeps failed text without treating it as a reply (%s)",
    async (failure) => {
      const { session } = await createSession();
      const thread = await session.getOrCreateThread("source");
      const streamError = new Error("stream failed");
      thread.runtime.spec.retryPolicy = { maxRetries: 0, delayMs: 0 };
      thread.runtime.spec.model.stream = () =>
        failure === "thrown"
          ? createFailingStream("incomplete review", streamError)
          : createStream({
              ...createAssistant("incomplete review"),
              stopReason: "error",
              errorMessage: streamError.message,
            });

      await expect(
        session.submitThreadMessage({
          contextId: "ephemeral-1",
          threadId: "source",
          message: "review this",
        }),
      ).rejects.toThrow("stream failed");
      expect(thread.runtime.rawHistory.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "incomplete review" }],
        stopReason: "error",
        errorMessage: "stream failed",
      });
      expect(thread.transcript.entries().at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "error",
        content: [{ type: "text", text: "incomplete review" }],
      });
      session.dispose();
    },
  );
});

it("gives each ephemeral thread and fork its own jobs", async () => {
  const { session, jobs, backend } = await createSession(undefined, {}, "medium");
  backend.runBash = vi.fn(
    (_command, options) =>
      new Promise((resolve) => {
        options.onStarted?.();
        options.signal.addEventListener(
          "abort",
          () =>
            resolve({
              exitCode: null,
              aborted: true,
              closeSignal: "SIGTERM",
              truncated: false,
            }),
          { once: true },
        );
      }),
  );
  const execute = (thread, name, args) =>
    thread.runtime.spec.tools.get(name).execute(
      { id: "call", name, arguments: args },
      {
        agentId: thread.runtime.agentIdValue,
        turnId: "turn",
        signal: new AbortController().signal,
        emitActivity: async () => {},
      },
    );
  try {
    const source = await session.getOrCreateThread("source");
    const sibling = await session.getOrCreateThread("sibling");
    for (const kind of ["bash", "code"]) {
      const started = await execute(
        source,
        kind,
        kind === "bash"
          ? { command: "server", background: true }
          : { code: 'printText("owned");', background: true },
      );
      const id = started.content[0].text.match(/job ([^ ]+)/)[1];
      const fork = await session.getOrCreateThread(`fork-${kind}`, "source");
      for (const other of [sibling, fork]) {
        expect((await execute(other, `list_${kind}_jobs`, {})).content[0].text).not.toContain(id);
        expect((await execute(other, `read_${kind}_job`, { id })).outcome).toBe("failed");
        expect((await execute(other, `stop_${kind}_job`, { id })).outcome).toBe("failed");
      }
      expect(await session.getOrCreateThread("source")).toBe(source);
      expect((await execute(source, `read_${kind}_job`, { id })).outcome).toBe("succeeded");
    }
    session.dispose();
    expect(jobs.hasRunning).toBe(true);
    expect(jobs.agents.size).toBe(1);
    await jobs.dispose();
    await vi.waitFor(() => expect(jobs.agents.size).toBe(0));
    expect(jobs.hasRunning).toBe(false);
  } finally {
    await jobs.dispose();
    session.dispose();
  }
});
