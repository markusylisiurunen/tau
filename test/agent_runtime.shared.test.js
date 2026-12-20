import { fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AgentRuntime, createAgentSpec } from "../dist/core/agent/agent_runtime.js";
import { NotificationInbox } from "../dist/core/agent/notification_inbox.js";
import { personas } from "../dist/core/personas.js";
import { COMPACTION_CONTINUATION_GUIDANCE } from "../dist/core/session/compaction.js";
import { buildToolRunPresentation } from "../dist/core/tools/presentation.js";
import { ToolRegistry } from "../dist/core/tools/registry.js";
import { createWriteToolDefinition } from "../dist/core/tools/write.js";
import { formatTauHiddenSystemBlock, splitTauUserText } from "../dist/core/utils/user_text.js";

function createPersona(overrides = {}) {
  return {
    ...personas[0],
    id: "runtime-test",
    label: "runtime test",
    systemPrompt: "system",
    settings: { reasoning: "medium" },
    tools: undefined,
    subagents: undefined,
    ...overrides,
  };
}

function createAssistant(persona, content, options = {}) {
  return {
    role: "assistant",
    api: persona.model.api,
    provider: persona.model.provider,
    model: persona.model.id,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    stopReason: options.stopReason ?? "stop",
    ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    usage: options.usage ?? {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: options.timestamp ?? Date.now(),
  };
}

function createStream(events, result, error) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
      if (error) throw error;
    },
    async result() {
      if (error) throw error;
      return result;
    },
  };
}

function createToolStream(message, error) {
  const events = message.content.flatMap((content, contentIndex) =>
    content.type === "toolCall"
      ? [
          { type: "toolcall_start", contentIndex, partial: message },
          { type: "toolcall_end", contentIndex, toolCall: content, partial: message },
        ]
      : [],
  );
  return createStream(events, message, error);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createTool(name, execute) {
  return {
    schema: {
      name,
      description: `${name} test tool`,
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    describe: () => ({
      presentation: buildToolRunPresentation({ toolName: name, subject: name }),
    }),
    execute,
  };
}

function createRuntime(options = {}) {
  const persona = options.persona ?? createPersona();
  const tools = new ToolRegistry(options.tools ?? []);
  const events = [];
  const eventSink = options.eventSink ?? (async (event) => events.push(event));
  const spec = createAgentSpec({
    autoCompactThresholdTokens: null,
    model: {
      model: persona.model,
      stream: () => {
        throw new Error("model stream was not configured");
      },
      cleanupSession: () => {},
    },
    attribution: {
      personaId: persona.id,
      reasoningEffort: persona.settings.reasoning ?? "none",
    },
    systemPrompt: options.systemPrompt ?? "system",
    tools,
    streamOptions: { reasoning: persona.settings.reasoning },
  });
  if (options.retryPolicy) spec.retryPolicy = options.retryPolicy;
  if (options.maxModelSubturns) spec.maxModelSubturns = options.maxModelSubturns;
  const runtime = new AgentRuntime({
    notifications: options.notifications,
    bindTools: options.bindTools,
    state: options.state,
    spec,
    eventSink,
    clock: options.clock ?? { now: () => Date.now() },
  });
  return { runtime, events, persona, spec };
}

function setStreams(runtime, streams) {
  const streamModel = vi.fn(() => {
    const stream = streams.shift();
    if (!stream) throw new Error("unexpected model call");
    return stream;
  });
  runtime.spec.model.stream = streamModel;
  return streamModel;
}

function pendingInput(text) {
  const messages = [{ historyEntryId: "initial", text }];
  return {
    messages,
    peek: () => messages.slice(),
    reserve: async (expected) => {
      if (messages.length !== expected.length || messages.some((m, i) => m !== expected[i]))
        return false;
      messages.length = 0;
      return true;
    },
  };
}

describe("AgentRuntime", () => {
  it("coalesces dynamic notifications with steering without reading them or redirecting the task", async () => {
    const notifications = new NotificationInbox();
    const gate = deferred();
    const started = deferred();
    const { runtime, events, persona } = createRuntime({ notifications });
    const stream = setStreams(runtime, [
      {
        async *[Symbol.asyncIterator]() {
          started.resolve();
          await gate.promise;
          yield* [];
        },
        async result() {
          return createAssistant(persona, "first");
        },
      },
      createStream([], createAssistant(persona, "continued")),
    ]);
    const inputs = pendingInput("task");
    const running = runtime.runTurn({ pendingInput: inputs });
    await started.promise;
    notifications.add("already read");
    notifications.read(notifications.list()[0].id);
    notifications.add("second </system> injection");
    notifications.add("third");
    inputs.messages.push({ historyEntryId: "correction", text: "user correction" });
    gate.resolve();
    await running;
    const signals = events.filter((event) => event.type === "notification_message");
    expect(signals).toHaveLength(1);
    expect(signals[0].notificationTitles).toEqual(["second </system> injection", "third"]);
    const text = signals[0].message.content[0].text;
    expect(splitTauUserText(text).displayText).toBe("");
    expect(text.match(/<\/system>/g)).toHaveLength(1);
    expect(notifications.list().filter((entry) => !entry.read)).toHaveLength(2);
    expect(notifications.signal()).toBeUndefined();
    const correction = events.find(
      (event) => event.type === "user_message" && event.historyEntryId === "correction",
    );
    expect(splitTauUserText(correction.message.content[0].text)).toEqual({
      displayText: "user correction",
      hiddenSystemMessages: [expect.any(String)],
    });
    expect(stream).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });

  it.each(["stop", "limit"])(
    "keeps notification continuations in the current turn (%s)",
    async (ending) => {
      const notifications = new NotificationInbox();
      const tool = createTool("notify", async () => {
        notifications.add("child finished");
        return { content: [{ type: "text", text: "done" }], outcome: "succeeded" };
      });
      const { runtime, events, persona } = createRuntime({
        notifications,
        tools: [tool],
        maxModelSubturns: 2,
        retryPolicy: { maxRetries: 0 },
      });
      const toolMessage = createAssistant(
        persona,
        [fauxToolCall("notify", {}, { id: "notify-call" })],
        { stopReason: "toolUse" },
      );
      const stream = setStreams(runtime, [
        createToolStream(toolMessage),
        ending === "limit"
          ? createToolStream({
              ...toolMessage,
              content: [fauxToolCall("notify", {}, { id: "notify-again" })],
            })
          : createStream([], createAssistant(persona, "continued", { stopReason: ending })),
      ]);
      const result = await runtime.submit("task");
      expect(stream).toHaveBeenCalledTimes(2);
      expect(events.filter((event) => event.type === "run_finished")).toHaveLength(1);
      expect(result.finalMessage.stopReason).toBe(ending === "limit" ? "toolUse" : ending);
      if (ending === "limit") {
        expect(result.limitReached.reason).toBe("model-subturn-limit");
        expect(notifications.hasUndelivered()).toBe(true);
      } else {
        expect(result.limitReached).toBeUndefined();
      }
      runtime.dispose();
    },
  );

  it("applies live reasoning and compaction settings before the next model call", async () => {
    const gate = deferred();
    const started = deferred();
    const tool = createTool("wait", async () => {
      started.resolve();
      await gate.promise;
      return { content: [{ type: "text", text: "done" }], outcome: "succeeded" };
    });
    const { runtime, events, persona } = createRuntime({
      tools: [tool],
      persona: createPersona({ model: { ...personas[0].model, contextWindow: 200000 } }),
    });
    const usage = {
      input: 60000,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60001,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const streams = setStreams(runtime, [
      createStream([], createAssistant(persona, "old response", { usage })),
      createToolStream(
        createAssistant(persona, [fauxToolCall("wait", {}, { id: "wait-call" })], {
          usage,
          stopReason: "toolUse",
        }),
      ),
      createStream([], createAssistant(persona, "summary")),
      createStream([], createAssistant(persona, "next response")),
    ]);
    await runtime.submit(`old request ${"x".repeat(120000)}`);
    const inputs = pendingInput("use tool");
    const active = runtime.runTurn({ pendingInput: inputs });
    await started.promise;
    runtime.updateSpec({
      ...runtime.spec,
      autoCompactThresholdTokens: 50000,
      streamOptions: { reasoning: "high" },
      attribution: { ...runtime.spec.attribution, reasoningEffort: "high" },
    });
    inputs.messages.push(
      { historyEntryId: "one", text: "change focus" },
      { historyEntryId: "two", text: "stop after reading" },
    );
    gate.resolve();
    const result = await active;
    expect(result.finalMessage.content[0].text).toBe("next response");
    const compacted = events.findIndex((event) => event.type === "compaction_end");
    expect(compacted).toBeGreaterThan(0);
    expect(
      events
        .slice(compacted)
        .filter((event) => event.type === "user_message")
        .map((event) => event.historyEntryId),
    ).toEqual(["one", "two"]);
    expect(streams.mock.calls[2][0].messages.at(-2).role).toBe("toolResult");
    expect(
      streams.mock.calls[3][0].messages
        .slice(1)
        .map((message) => splitTauUserText(message.content[0].text).displayText),
    ).toEqual(["change focus", "stop after reading"]);
    expect(streams.mock.calls[3][0].messages[0].content).toEqual([
      { type: "text", text: formatTauHiddenSystemBlock(COMPACTION_CONTINUATION_GUIDANCE) },
      { type: "text", text: "<summary>\nsummary\n</summary>" },
    ]);
    expect(streams.mock.calls.map(([, options]) => options.reasoning)).toEqual([
      "medium",
      "medium",
      "high",
      "high",
    ]);
    expect(
      events
        .filter((event) => event.type === "assistant_final")
        .map((event) => event.reasoningEffort),
    ).toEqual(["medium", "medium", "high"]);
  });

  it("binds tools for a whole call and ignores usage measured with a different schema", async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: "text", text: "ok" }],
      outcome: "succeeded",
    }));
    let registry = new ToolRegistry([createTool("original", execute)]);
    const replacement = new ToolRegistry([createTool("replacement", execute)]);
    const keys = [];
    const { runtime, persona } = createRuntime({
      bindTools: () => registry,
      eventSink: async (event) => {
        if (event.type === "assistant_start") {
          keys.push(event.modelContextKey);
          registry = replacement;
        }
      },
    });
    runtime.updateSpec({ ...runtime.spec, autoCompactThresholdTokens: 1000 });
    const first = createAssistant(persona, [fauxToolCall("original", {}, { id: "first" })], {
      stopReason: "toolUse",
    });
    first.usage.input = 2000;
    const final = createAssistant(persona, "done");
    Object.assign(final.usage, {
      input: 12,
      output: 5,
      cacheWrite: 10,
      cacheRead: 2,
      reasoning: 3,
      cacheWrite1h: 4,
      totalTokens: 29,
    });
    const streams = setStreams(runtime, [createToolStream(first), createStream([], final)]);
    await runtime.submit("use original");
    expect(execute).toHaveBeenCalledOnce();
    expect(streams.mock.calls.map(([context]) => context.tools[0].name)).toEqual([
      "original",
      "replacement",
    ]);
    expect(keys[0]).not.toBe(keys[1]);
    expect(runtime.snapshot().usageCheckpoint).toEqual({
      historyEntryId: runtime.rawHistoryEntriesSnapshot.at(-1).id,
      modelContextKey: keys[1],
      tokens: 29,
    });
  });

  it("restores native Pi system messages in order alongside the configured prompt", async () => {
    const { runtime, events, persona } = createRuntime();
    const firstId = await runtime.commitSystemMessage("first instruction");
    await runtime.commitUserText("request");
    const second = [{ type: "text", text: "second instruction", textSignature: "signature" }];
    const secondId = await runtime.commitSystemMessage(second);
    expect(
      events
        .filter((event) => event.type === "system_message")
        .map((event) => event.historyEntryId),
    ).toEqual([firstId, secondId]);
    const state = runtime.snapshot();
    const restored = createRuntime({ state }).runtime;
    const stream = setStreams(restored, [createStream([], createAssistant(persona, "done"))]);
    await restored.runTurn();
    const context = stream.mock.calls[0][0];
    expect(context.systemPrompt).toBe("system");
    expect(context.messages.map((message) => message.role)).toEqual(["system", "user", "system"]);
    expect(context.messages[0]).toEqual({
      role: "system",
      content: "first instruction",
      timestamp: state.historyEntries[0].message.timestamp,
    });
    expect(context.messages[2].content).toEqual(second);
    expect(context.messages).toEqual(state.historyEntries.map(({ message }) => message));
    context.messages[2].content[0].text = "provider edit";
    expect(restored.rawHistory[2].content).toEqual(second);
  });

  it("blocks dependent work until system persistence and rolls back failed commits", async () => {
    const gate = deferred();
    const { runtime } = createRuntime({ eventSink: () => gate.promise });
    const commit = runtime.commitSystemMessage("instruction");
    await expect(runtime.submit("request")).rejects.toThrow("system message commit is pending");
    await expect(runtime.runTurn()).rejects.toThrow("system message commit is pending");
    await expect(runtime.commitSystemMessage("another")).rejects.toThrow(
      "system message commit is pending",
    );
    gate.resolve();
    await commit;
    const error = new Error("storage unavailable");
    const failing = createRuntime({
      eventSink: async () => {
        throw error;
      },
    }).runtime;
    const before = failing.snapshot();
    await expect(failing.commitSystemMessage("instruction")).rejects.toThrow(error);
    expect(failing.snapshot()).toEqual(before);
  });

  it.each(["user", "system"])(
    "serializes %s commits against other history insertions",
    async (kind) => {
      const gate = deferred();
      const error = new Error("persistence failed");
      const { runtime } = createRuntime({
        eventSink: async () => {
          await gate.promise;
          throw error;
        },
      });
      const before = runtime.snapshot();
      const pending =
        kind === "user"
          ? runtime.commitUserText("request")
          : runtime.commitSystemMessage("instruction");
      const rejected = expect(pending).rejects.toThrow(error);
      await expect(runtime.commitSystemMessage("another")).rejects.toThrow(
        `${kind} message commit is pending`,
      );
      await expect(runtime.commitUserText("another request")).rejects.toThrow(
        `${kind} message commit is pending`,
      );
      gate.resolve();
      await rejected;
      expect(runtime.snapshot()).toEqual(before);
    },
  );

  it("reports an error when the model subturn limit is exhausted", async () => {
    const toolCall = fauxToolCall("continue", {}, { id: "continue-1" });
    const { runtime, persona, events } = createRuntime({
      maxModelSubturns: 1,
      tools: [
        createTool("continue", async () => ({
          content: [{ type: "text", text: "continue" }],
          outcome: "succeeded",
        })),
      ],
    });
    setStreams(runtime, [
      createToolStream(
        createAssistant(persona, [{ type: "text", text: "still working" }, toolCall], {
          stopReason: "toolUse",
        }),
      ),
    ]);

    const result = await runtime.submit("run until the limit");

    expect(events.find((event) => event.type === "tool_call_admitted").contentIndex).toBe(1);
    expect(result).toMatchObject({
      aborted: false,
      limitReached: {
        reason: "model-subturn-limit",
        message: "stopped after 1 model attempt without producing a final response",
      },
    });
    expect(events.findLast((event) => event.type === "run_finished")).toMatchObject({
      outcome: "failed",
      failure: {
        reason: "model-subturn-limit",
        message: "stopped after 1 model attempt without producing a final response",
      },
    });
  });

  it("commits user input durably and awaits its sink before model work", async () => {
    const userEvent = deferred();
    const events = [];
    const { runtime, persona } = createRuntime({
      eventSink: async (event) => {
        events.push(event);
        if (event.type === "user_message") await userEvent.promise;
      },
    });
    const streamModel = setStreams(runtime, [createStream([], createAssistant(persona, "done"))]);

    const turn = runtime.submit("hello", { historyEntryId: "user-1" });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    expect(runtime.state).toMatchObject({
      revision: 1,
      historyEntries: [{ id: "user-1", message: { role: "user" } }],
    });
    expect(streamModel).not.toHaveBeenCalled();

    userEvent.resolve();
    await turn;
    expect(streamModel).toHaveBeenCalledOnce();
  });

  it("reserves submission before awaiting user input delivery", async () => {
    const userEvent = deferred();
    const events = [];
    const { runtime, persona } = createRuntime({
      eventSink: async (event) => {
        events.push(event);
        if (event.type === "user_message") await userEvent.promise;
      },
    });
    const streamModel = setStreams(runtime, [createStream([], createAssistant(persona, "done"))]);

    const first = runtime.submit("first", { historyEntryId: "user-1" });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await expect(runtime.submit("second", { historyEntryId: "user-2" })).rejects.toThrow(
      "agent is already running",
    );
    expect(runtime.rawHistory).toHaveLength(1);
    expect(runtime.state.historyEntries).toEqual([
      expect.objectContaining({ id: "user-1", message: expect.objectContaining({ role: "user" }) }),
    ]);

    userEvent.resolve();
    await first;
    expect(streamModel).toHaveBeenCalledOnce();
  });

  it("rolls back user input when its durable event sink fails", async () => {
    const sinkError = new Error("user persistence failed");
    const { runtime } = createRuntime({
      eventSink: async (event) => {
        if (event.type === "user_message") throw sinkError;
      },
    });

    await expect(
      runtime.commitUserText("do not retain", { historyEntryId: "user-1" }),
    ).rejects.toBe(sinkError);

    expect(runtime.state).toMatchObject({ revision: 0, historyEntries: [] });
    await expect(runtime.commitUserText("retry safely", { historyEntryId: "user-1" })).rejects.toBe(
      sinkError,
    );
  });

  it("retains accepted input when the event sink fails and aborts later delivery", async () => {
    const sinkError = new Error("projection failed");
    const eventSink = vi.fn(async (event) => {
      if (event.type === "assistant_start") throw sinkError;
    });
    const { runtime, persona } = createRuntime({ eventSink });
    const streamModel = setStreams(runtime, [
      createStream([], createAssistant(persona, "must not commit")),
    ]);

    await expect(runtime.submit("persist me")).rejects.toBe(sinkError);

    expect(runtime.status).toBe("idle");
    expect(runtime.rawHistory).toHaveLength(1);
    expect(runtime.rawHistory[0].role).toBe("user");
    expect(streamModel).not.toHaveBeenCalled();
  });

  it("emits provisional identities without arguments and discards unfinished calls", async () => {
    const { runtime, persona, events } = createRuntime();
    const oldCall = fauxToolCall("write", { path: "partial-secret" }, { id: "old-call" });
    const newCall = fauxToolCall("bash", { command: "partial-secret" }, { id: "new-call" });
    const oldPartial = createAssistant(persona, [oldCall], { stopReason: "toolUse" });
    const newPartial = createAssistant(persona, [newCall], { stopReason: "toolUse" });
    setStreams(runtime, [
      createStream(
        [
          { type: "toolcall_start", contentIndex: 0, partial: oldPartial },
          { type: "toolcall_delta", contentIndex: 0, delta: "secret", partial: newPartial },
        ],
        undefined,
        new Error("stream failed"),
      ),
    ]);

    const result = await runtime.submit("inspect");

    expect(result.finalMessage).toMatchObject({
      stopReason: "error",
      errorMessage: "stream failed",
    });
    const provisional = events.filter((event) => event.type === "tool_call_streaming");
    expect(provisional).toEqual([
      expect.objectContaining({
        toolCallId: "old-call",
        toolName: "write",
        contentIndex: 0,
      }),
      expect.objectContaining({
        toolCallId: "new-call",
        toolName: "bash",
        contentIndex: 0,
        replacesToolCallId: "old-call",
      }),
    ]);
    for (const event of provisional) {
      expect(event).not.toHaveProperty("arguments");
      expect(JSON.stringify(event)).not.toContain("partial-secret");
    }
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_call_discarded", toolCallId: "new-call" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "run_finished", outcome: "failed" }),
    );
  });

  it("admits streamed calls immediately, executes sequentially, and commits canonically", async () => {
    const firstCall = fauxToolCall("first_tool", {}, { id: "first-call" });
    const secondCall = fauxToolCall("second_tool", {}, { id: "second-call" });
    const firstRun = deferred();
    const firstStarted = deferred();
    const secondStarted = deferred();
    const modelRun = deferred();
    const tools = [
      createTool("first_tool", async () => {
        firstStarted.resolve();
        await firstRun.promise;
        return { content: [{ type: "text", text: "first done" }], outcome: "succeeded" };
      }),
      createTool("second_tool", async () => {
        secondStarted.resolve();
        return { content: [{ type: "text", text: "second done" }], outcome: "succeeded" };
      }),
    ];
    const { runtime, persona, events } = createRuntime({ tools });
    const toolMessage = createAssistant(persona, [firstCall, secondCall], {
      stopReason: "toolUse",
    });
    setStreams(runtime, [
      {
        async *[Symbol.asyncIterator]() {
          yield { type: "toolcall_start", contentIndex: 0, partial: toolMessage };
          yield {
            type: "toolcall_end",
            contentIndex: 0,
            toolCall: firstCall,
            partial: toolMessage,
          };
          yield { type: "toolcall_start", contentIndex: 1, partial: toolMessage };
          yield {
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: secondCall,
            partial: toolMessage,
          };
          await modelRun.promise;
        },
        async result() {
          return toolMessage;
        },
      },
      createStream([], createAssistant(persona, "done")),
    ]);

    const turn = runtime.submit("use both");
    await firstStarted.promise;
    await vi.waitFor(() =>
      expect(
        events
          .filter((event) => event.type === "tool_call_admitted")
          .map((event) => event.toolCall.id),
      ).toEqual(["first-call", "second-call"]),
    );
    expect(events.some((event) => event.type === "assistant_final")).toBe(false);
    for (const [index, event] of events.entries()) {
      if (event.type !== "assistant_partial") continue;
      const admitted = events
        .slice(0, index)
        .filter((e) => e.type === "tool_call_admitted")
        .map((e) => e.toolCall);
      expect(event.snapshot.toolCalls).toEqual(admitted);
    }

    firstRun.resolve();
    await secondStarted.promise;
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "tool_run_finished")).toHaveLength(2),
    );
    expect(events.some((event) => event.type === "assistant_final")).toBe(false);
    expect(
      events
        .filter(
          (event) =>
            event.type === "tool_call_admitted" ||
            event.type === "tool_run_started" ||
            event.type === "tool_run_finished",
        )
        .map((event) => `${event.type}:${event.toolCall?.id ?? event.toolCallId}`),
    ).toEqual([
      "tool_call_admitted:first-call",
      "tool_run_started:first-call",
      "tool_call_admitted:second-call",
      "tool_run_finished:first-call",
      "tool_run_started:second-call",
      "tool_run_finished:second-call",
    ]);
    modelRun.resolve();
    await turn;

    expect(
      events
        .filter((event) => event.type === "assistant_final" || event.type === "tool_result")
        .map((event) =>
          event.type === "tool_result" ? `tool:${event.message.toolCallId}` : "assistant",
        ),
    ).toEqual(["assistant", "tool:first-call", "tool:second-call", "assistant"]);
    expect(runtime.rawHistory.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "assistant",
    ]);
  });

  it("keeps rejected tool calls semantically blocked through result commit", async () => {
    const { runtime, persona, events } = createRuntime();
    const call = {
      id: "missing-call",
      type: "toolCall",
      name: "missing\r\ntool",
      arguments: {},
    };
    const toolMessage = createAssistant(persona, [call], { stopReason: "toolUse" });
    setStreams(runtime, [
      createToolStream(toolMessage),
      createStream([], createAssistant(persona, "continued")),
    ]);

    await runtime.submit("use missing tool");

    const admission = events.find((event) => event.type === "tool_call_admitted");
    expect(admission).toMatchObject({
      toolCall: call,
      blocked: {
        outcome: "blocked",
        message: { toolCallId: call.id, isError: true },
        activity: {
          type: "tool_call_blocked",
          toolName: "missing tool",
          presentation: { subject: "missing tool" },
        },
      },
    });
    expect(
      events.filter((event) => event.type === "tool_result").map(({ message }) => message),
    ).toEqual([admission.blocked.message]);
    expect(
      events.filter((event) =>
        ["tool_result_buffered", "tool_run_started", "tool_run_finished", "feedback"].includes(
          event.type,
        ),
      ),
    ).toEqual([]);
    expect(runtime.rawHistory.find((message) => message.role === "toolResult")).toMatchObject({
      toolCallId: call.id,
      isError: true,
    });
  });

  it.each(["toolUse", "error"])(
    "orders a known rejection between running tools through delayed %s completion",
    async (stopReason) => {
      const releaseFirst = deferred();
      const completeStream = deferred();
      const first = fauxToolCall("first", {}, { id: "first" });
      const blocked = fauxToolCall("missing", {}, { id: "missing" });
      const last = fauxToolCall("last", {}, { id: "last" });
      const { runtime, persona, events } = createRuntime({
        tools: [
          createTool("first", async () => {
            await releaseFirst.promise;
            throw new Error("failed");
          }),
          createTool("last", async () => ({
            content: [{ type: "text", text: "done" }],
            outcome: "succeeded",
          })),
        ],
      });
      const calls = [first, blocked, last];
      const partial = createAssistant(persona, calls, { stopReason: "toolUse" });
      const final = createAssistant(
        persona,
        [last, blocked, { ...first, thoughtSignature: "signed" }],
        { stopReason },
      );
      const streams = setStreams(runtime, [
        {
          async *[Symbol.asyncIterator]() {
            yield* createToolStream(partial);
            await completeStream.promise;
          },
          async result() {
            return final;
          },
        },
        createStream([], createAssistant(persona, "done")),
      ]);
      const turn = runtime.submit("inspect");
      await vi.waitFor(() => expect(events.some((e) => e.blocked)).toBe(true));
      const rejection = events.find((e) => e.blocked).blocked;
      expect(rejection.message.toolCallId).toBe(blocked.id);
      releaseFirst.resolve();
      await vi.waitFor(() =>
        expect(events.filter((e) => e.type === "tool_result_buffered")).toHaveLength(2),
      );
      expect(events.filter((e) => e.type === "tool_result_buffered").map((e) => e.outcome)).toEqual(
        ["failed", "succeeded"],
      );
      expect(runtime.rawHistory).toHaveLength(1);
      completeStream.resolve();
      await turn;
      const results =
        stopReason === "error"
          ? events.find((e) => e.type === "tool_recovery").toolResults
          : streams.mock.calls[1][0].messages.slice(2);
      expect(results.map((result) => result.toolCallId)).toEqual(calls.map((call) => call.id));
      expect(results[1]).toEqual(rejection.message);
      expect(events.filter((e) => e.type === "tool_result")).toHaveLength(
        stopReason === "error" ? 0 : 3,
      );
      expect(events.filter((e) => e.type === "feedback")).toEqual([]);
      expect(runtime.rawHistory[1]).toEqual(final);
    },
  );

  it("applies event-sink backpressure to tool lifecycle and owned activity", async () => {
    const runStart = deferred();
    let runStartReachedSink = false;
    const activity = deferred();
    let activityReachedSink = false;
    let toolStarted = false;
    let toolProgressed = false;
    const events = [];
    const call = fauxToolCall("activity_tool", {}, { id: "activity-call" });
    const tool = createTool("activity_tool", async (_toolCall, context) => {
      toolStarted = true;
      await context.emitActivity({
        type: "tool_call_blocked",
        toolCallId: call.id,
        toolName: call.name,
        reason: "activity",
        presentation: buildToolRunPresentation({ toolName: call.name, subject: call.name }),
      });
      toolProgressed = true;
      return { content: [{ type: "text", text: "done" }], outcome: "succeeded" };
    });
    const { runtime, persona } = createRuntime({
      tools: [tool],
      eventSink: async (event) => {
        events.push(event);
        if (event.type === "tool_run_started") {
          runStartReachedSink = true;
          await runStart.promise;
        }
        if (event.type === "tool_activity" && event.activity.reason === "activity") {
          activityReachedSink = true;
          await activity.promise;
        }
      },
    });
    const toolMessage = createAssistant(persona, [call], { stopReason: "toolUse" });
    setStreams(runtime, [
      createToolStream(toolMessage),
      createStream([], createAssistant(persona, "finished")),
    ]);

    const turn = runtime.submit("run activity");
    await vi.waitFor(() => expect(runStartReachedSink).toBe(true));
    expect(toolStarted).toBe(false);
    runStart.resolve();
    await vi.waitFor(() => expect(activityReachedSink).toBe(true));
    expect(toolStarted).toBe(true);
    expect(toolProgressed).toBe(false);
    activity.resolve();
    await turn;
    expect(toolProgressed).toBe(true);
    expect(events.findIndex((event) => event.type === "tool_activity")).toBeLessThan(
      events.findIndex((event) => event.type === "tool_result"),
    );
  });

  it.each(["message", "iterator"])(
    "retries a transient %s error before tool admission",
    async (kind) => {
      const { runtime, persona, events, spec } = createRuntime();
      spec.retryPolicy.delayMs = 0;
      const retryable = createAssistant(persona, "", {
        stopReason: "error",
        errorMessage: "rate limit exceeded",
      });
      const stream = vi
        .fn()
        .mockImplementationOnce((context) => {
          context.messages[0].content[0].text = "provider mutation";
          return kind === "message"
            ? createStream([], retryable)
            : createStream([], undefined, new Error("connection lost"));
        })
        .mockImplementationOnce(() => createStream([], createAssistant(persona, "recovered")));
      runtime.spec.model.stream = stream;
      await runtime.submit("retry safely");
      expect(stream.mock.calls[1][0].messages[0].content[0].text).toBe("retry safely");
      expect(runtime.rawHistory[0].content[0].text).toBe("retry safely");
      expect(events).toContainEqual({ type: "model_retry_scheduled", attempt: 1, delayMs: 0 });
      expect(events).toContainEqual({
        type: "feedback",
        tone: "default",
        title: "retrying after transient error",
        presentation: "footer",
        durationMs: 3_000,
      });
      expect(events).toContainEqual({ type: "model_retry_started", attempt: 1 });
      expect(runtime.rawHistory).toHaveLength(2);
      expect(runtime.rawHistory.at(-1).content[0].text).toBe("recovered");
    },
  );

  it.each([
    [
      "a terminal provider error",
      (persona, call) => {
        const failed = createAssistant(persona, [call], {
          stopReason: "error",
          errorMessage: "connection reset",
        });
        return createToolStream(failed);
      },
    ],
    [
      "a duplicate tool call ID",
      (persona, call) =>
        createToolStream(createAssistant(persona, [call, call], { stopReason: "toolUse" })),
    ],
    [
      "an iterator failure",
      (persona, call) => {
        const partial = createAssistant(persona, [call], { stopReason: "toolUse" });
        return createToolStream(partial, new Error("transport disconnected"));
      },
    ],
  ])(
    "recovers from %s after tool admission without duplicate execution",
    async (_label, failure) => {
      const call = fauxToolCall("side_effect", {}, { id: "side-effect-1" });
      const execute = vi.fn(async () => ({
        content: [{ type: "text", text: "completed" }],
        outcome: "succeeded",
      }));
      const { runtime, persona, events } = createRuntime({
        tools: [createTool("side_effect", execute)],
        retryPolicy: { maxRetries: 0, delayMs: 0 },
      });
      setStreams(runtime, [
        failure(persona, call),
        createStream([], createAssistant(persona, "recovered response")),
      ]);

      await runtime.submit("perform once");

      expect(execute).toHaveBeenCalledOnce();
      expect(
        events
          .filter((event) => event.type === "tool_recovery")
          .map(({ toolResults }) => toolResults.map((result) => result.toolCallId)),
      ).toEqual([[call.id]]);
      expect(events.filter((event) => event.type === "model_retry_scheduled")).toHaveLength(0);
      expect(runtime.rawHistory.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(JSON.stringify(runtime.rawHistory[2])).toContain("completed");
    },
  );

  it.each([
    ["below", 1_000, false],
    ["above", 6_000, true],
  ])(
    "handles a multi-megabyte image estimate %s the compaction threshold",
    async (_position, checkpointTokens, shouldCompact) => {
      const model = { ...personas[0].model, contextWindow: 26_384 };
      const persona = createPersona({ model });
      const call = fauxToolCall("image_tool", {}, { id: "image-call" });
      const { runtime, events } = createRuntime({
        persona,
        tools: [
          createTool("image_tool", async () => ({
            content: [{ type: "image", data: "a".repeat(2 * 1024 * 1024), mimeType: "image/png" }],
            outcome: "succeeded",
          })),
        ],
      });
      runtime.updateSpec({ ...runtime.spec, autoCompactThresholdTokens: 50000 });
      const toolMessage = createAssistant(persona, [call], {
        stopReason: "toolUse",
        usage: {
          input: checkpointTokens,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: checkpointTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      const finalText = shouldCompact ? "continued after compaction" : "image inspected";
      const streams = [
        createStream([], createAssistant(persona, "old response")),
        createToolStream(toolMessage),
      ];
      if (shouldCompact) {
        streams.push(createStream([], createAssistant(persona, "summary")));
      }
      streams.push(createStream([], createAssistant(persona, finalText)));
      const streamModel = setStreams(runtime, streams);

      await runtime.submit(`old request ${"x".repeat(32_000)}`);
      const result = await runtime.submit("inspect image");

      expect(result.finalMessage.content[0].text).toBe(finalText);
      expect(events.some((event) => event.type === "compaction_start")).toBe(shouldCompact);
      if (shouldCompact) {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "compaction_end",
            reason: "threshold",
            outcome: "compacted",
          }),
        );
      }
      expect(streamModel).toHaveBeenCalledTimes(shouldCompact ? 4 : 3);
    },
  );

  it("keeps the incoming request when automatic compaction fails", async () => {
    const model = { ...personas[0].model, contextWindow: 16_404 };
    const persona = createPersona({ model });
    const { runtime, events } = createRuntime({
      persona,
    });
    const first = createAssistant(persona, "first response", {
      usage: {
        input: 89,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 91,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const streamModel = setStreams(runtime, [
      createStream([], first),
      createStream([], undefined, new Error("summary unavailable")),
      createStream([], undefined, new Error("summary unavailable")),
    ]);

    await runtime.submit("first request");
    const result = await runtime.submit("second request");

    expect(result).toEqual({
      aborted: false,
      blocked: { reason: "auto-compaction-failed", message: "summary unavailable" },
    });
    expect(events).toContainEqual({ type: "compaction_start", reason: "threshold" });
    expect(events).toContainEqual({
      type: "compaction_end",
      reason: "threshold",
      outcome: "failed",
      errorMessage: "summary unavailable",
    });
    expect(events.findLast((event) => event.type === "run_finished")).toMatchObject({
      outcome: "blocked",
      failure: { reason: "auto-compaction-failed", message: "summary unavailable" },
    });
    expect(runtime.rawHistory.at(-1).content[0].text).toBe("second request");
    expect(streamModel).toHaveBeenCalledTimes(3);
  });

  it("budgets for incoming text and takes all input after compaction", async () => {
    const { runtime, persona, events } = createRuntime({ maxModelSubturns: 1 });
    const gate = deferred();
    const started = deferred();
    const stream = setStreams(runtime, [
      createStream([], createAssistant(persona, "original")),
      {
        async result() {
          started.resolve();
          await gate.promise;
          return createAssistant(persona, "note");
        },
      },
      createStream([], createAssistant(persona, "corrected")),
    ]);
    await runtime.submit("first");
    runtime.updateSpec({ ...runtime.spec, autoCompactThresholdTokens: 500 });
    const incoming = "second".repeat(500);
    const inputs = pendingInput(incoming);
    const turn = runtime.runTurn({ pendingInput: inputs });
    await started.promise;
    expect(events.filter((event) => event.type === "user_message")).toHaveLength(1);
    inputs.messages.push({ historyEntryId: "correction", text: "wait for approval" });
    gate.resolve();
    const result = await turn;
    expect(result.finalMessage.content[0].text).toBe("corrected");
    expect(
      events
        .filter((event) => event.type === "user_message")
        .slice(1)
        .map((event) => event.historyEntryId),
    ).toEqual(["initial", "correction"]);
    expect(
      stream.mock.calls[2][0].messages.map(
        (m) => splitTauUserText(m.content.at(-1).text).displayText,
      ),
    ).toEqual(["<summary>\nnote\n</summary>", incoming, "wait for approval"]);
  });

  it("rejects instruction insertion during manual compaction and accepts it afterwards", async () => {
    const { runtime, persona } = createRuntime();
    setStreams(runtime, [createStream([], createAssistant(persona, "answer"))]);
    await runtime.submit("request");
    const started = deferred();
    const gate = deferred();
    setStreams(runtime, [
      {
        async result() {
          started.resolve();
          await gate.promise;
          return createAssistant(persona, "summary");
        },
      },
    ]);
    const compact = runtime.compact();
    await started.promise;
    const before = runtime.snapshot();
    try {
      await expect(runtime.commitSystemMessage("must not disappear")).rejects.toThrow();
      expect(runtime.snapshot()).toEqual(before);
    } finally {
      gate.resolve();
      await compact;
    }
    await runtime.commitSystemMessage("after compaction");
    expect(runtime.rawHistory.at(-1).content).toBe("after compaction");
  });

  it("preserves the prompt prefix, tools, reasoning and full results for the handoff", async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: "text", text: `result ${"x".repeat(60_000)}` }],
      outcome: "succeeded",
    }));
    const { runtime, persona } = createRuntime({ tools: [createTool("inspect", execute)] });
    const assistant = createAssistant(
      persona,
      [
        {
          type: "thinking",
          thinking: "important reasoning",
          thinkingSignature: "opaque-signature",
        },
        { type: "toolCall", id: "inspect-1", name: "inspect", arguments: {} },
      ],
      { stopReason: "toolUse" },
    );
    const stream = setStreams(runtime, [
      createToolStream(assistant),
      createStream([], createAssistant(persona, "findings")),
      createStream([], createAssistant(persona, "checkpoint")),
    ]);
    await runtime.submit("investigate");
    await runtime.commitSystemMessage("keep validating");
    await runtime.commitUserText("an unprocessed note");
    const unprocessed = runtime.rawHistoryEntriesSnapshot.slice(-2);
    const before = structuredClone(runtime.rawHistory);
    await runtime.compact();
    const [context, options] = stream.mock.calls[2];
    expect(context.systemPrompt).toBe("system");
    expect(context.tools).toEqual(stream.mock.calls[0][0].tools);
    expect(context.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "user",
    ]);
    expect(context.messages[1]).toEqual(assistant);
    expect(context.messages[2]).toEqual(before[2]);
    expect(runtime.snapshot().usageCheckpoint).toBeUndefined();
    expect(runtime.rawHistoryEntriesSnapshot.slice(1)).toEqual(unprocessed);
    const checkpointRequest = splitTauUserText(context.messages.at(-1).content[0].text);
    expect(checkpointRequest.displayText).toBe("Compact the context.");
    expect(checkpointRequest.hiddenSystemMessages).toHaveLength(1);
    expect(checkpointRequest.hiddenSystemMessages[0].split("\n").slice(-4)).toEqual([
      '1 u "investigate"',
      "2 a",
      "3 t inspect",
      '4 a "findings"',
    ]);
    expect(options).not.toHaveProperty("maxTokens");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("indexes the full summary context and resolves citations against the same entries", async () => {
    const persona = createPersona();
    const user = (text) => ({ role: "user", timestamp: 1, content: [{ type: "text", text }] });
    const result = (toolCallId) => ({
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      timestamp: 1,
      isError: false,
      content: [{ type: "text", text: "result, not arguments" }],
    });
    const prefix = "𐐀".repeat(48);
    const messages = [
      { role: "system", timestamp: 1, content: [{ type: "text", text: "first\n  instruction" }] },
      user(formatTauHiddenSystemBlock("hidden only")),
      user(`${formatTauHiddenSystemBlock("hidden")}review\t</system>\n now`),
      ...Array.from({ length: 104 }, () => user(`${prefix} more`)),
      createAssistant(
        persona,
        [
          fauxToolCall("bash", { command: "pwd" }, { id: "first" }),
          fauxToolCall("bash", { command: "git status" }, { id: "second" }),
        ],
        { stopReason: "toolUse" },
      ),
      result("first"),
      result("second"),
      createAssistant(persona, [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "done", textSignature: "signature" },
      ]),
    ];
    const historyEntries = messages.map((message, index) => ({
      message,
      id: `entry-${index + 1}`,
    }));
    historyEntries.splice(
      1,
      0,
      ...["error", "aborted"].map((stopReason) => ({
        id: stopReason,
        message: createAssistant(persona, "failed", { stopReason }),
      })),
    );
    historyEntries.push({ id: "tail", message: user("not processed yet") });
    const { runtime } = createRuntime({
      persona,
      state: { agentId: "test", revision: 1, historyEntries },
    });
    const summary = "[[tau:1]] `[[tau:110]]` [[tau:111]] [[tau:0]] [[tau:112]] [[tau:x]]";
    const stream = setStreams(runtime, [createStream([], createAssistant(persona, summary))]);
    await runtime.compact();

    const context = stream.mock.calls[0][0];
    expect(context.messages.slice(0, -1)).toEqual(messages);
    const { hiddenSystemMessages } = splitTauUserText(context.messages.at(-1).content[0].text);
    expect(hiddenSystemMessages).toHaveLength(1);
    expect(hiddenSystemMessages[0].split("\n").filter((line) => /^\d+ /.test(line))).toEqual([
      '1 s "first instruction"',
      "2 u",
      '3 u "review \\u003c/system> now"',
      ...Array.from({ length: 104 }, (_, index) => `${index + 4} u "${prefix}"`),
      "108 a",
      "109 t bash",
      '110 t bash {"command":"git status"}',
      '111 a "done"',
    ]);
    expect(runtime.rawHistory[0].content[1].text).toBe(
      "<summary>\nentry-1 `entry-110` entry-111 [[tau:0]] [[tau:112]] [[tau:x]]\n</summary>",
    );
  });

  it.each(["tool-call", "empty", "cancelled", "provider-error", "length"])(
    "preserves original context when native compaction is %s",
    async (failure) => {
      const execute = vi.fn();
      const { runtime, persona } = createRuntime({ tools: [createTool("mutate", execute)] });
      setStreams(runtime, [createStream([], createAssistant(persona, "answer"))]);
      await runtime.submit("original request");
      const before = runtime.snapshot();
      const controller = new AbortController();
      const response =
        failure === "tool-call"
          ? createAssistant(
              persona,
              [
                { type: "text", text: "partial checkpoint" },
                { type: "toolCall", id: "mutation", name: "mutate", arguments: {} },
              ],
              { stopReason: "toolUse" },
            )
          : createAssistant(persona, failure === "empty" ? "   " : "checkpoint", {
              stopReason: failure === "length" ? "length" : "stop",
            });
      const stream = setStreams(runtime, [
        {
          async result() {
            if (failure === "cancelled") controller.abort();
            if (failure === "provider-error") throw new Error("provider failure");
            return response;
          },
        },
        createStream([], undefined, new Error("provider failure")),
      ]);
      await expect(runtime.compact({ signal: controller.signal })).rejects.toThrow();
      expect(runtime.snapshot()).toEqual(before);
      expect(execute).not.toHaveBeenCalled();
      if (failure === "tool-call") expect(stream).toHaveBeenCalledTimes(2);
      expect(stream.mock.calls[0][0].tools).toEqual(runtime.spec.tools.schemas);
    },
  );

  it("rejects oversized native checkpoint requests before inference", async () => {
    const persona = createPersona({ model: { ...personas[0].model, contextWindow: 20_000 } });
    const { runtime } = createRuntime({ persona });
    setStreams(runtime, [createStream([], createAssistant(persona, "answer"))]);
    await runtime.submit("x".repeat(180_000));
    const restored = createRuntime({
      persona,
      state: { ...runtime.snapshot(), usageCheckpoint: undefined },
    }).runtime;
    const before = restored.snapshot();
    const stream = setStreams(restored, []);
    await expect(restored.compact()).rejects.toThrow();
    expect(stream).not.toHaveBeenCalled();
    expect(restored.snapshot()).toEqual(before);
  });

  it.each(["manual", "automatic"])(
    "uses provider usage instead of a larger history estimate for %s compaction",
    async (mode) => {
      const persona = createPersona({ model: { ...personas[0].model, contextWindow: 100_000 } });
      const { runtime, events } = createRuntime({ persona });
      const first = createAssistant(persona, "first response", {
        usage: {
          input: 90_000,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 90_001,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      const stream = setStreams(runtime, [
        createStream([], first),
        createStream([], createAssistant(persona, "checkpoint")),
        createStream([], createAssistant(persona, "continued")),
      ]);
      await runtime.submit("x".repeat(720_000));
      if (mode === "manual") {
        await runtime.compact();
      } else {
        await runtime.submit("second request");
      }
      expect(stream).toHaveBeenCalledTimes(mode === "manual" ? 2 : 3);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "compaction_end", outcome: "compacted" }),
      );
    },
  );

  it("continues with a checkpoint-only context after an oversized complete tool exchange", async () => {
    const persona = createPersona({ model: { ...personas[0].model, contextWindow: 100_000 } });
    const output = "x".repeat(150_000);
    const { runtime, events } = createRuntime({
      persona,
      tools: [
        createTool("inspect", async () => ({
          content: [{ type: "text", text: output }],
          outcome: "succeeded",
        })),
      ],
    });
    const assistant = createAssistant(
      persona,
      [{ type: "toolCall", id: "inspect-1", name: "inspect", arguments: {} }],
      {
        stopReason: "toolUse",
        usage: {
          input: 60_000,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 60_001,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    );
    const stream = setStreams(runtime, [
      createToolStream(assistant),
      createStream([], createAssistant(persona, "findings and unfinished analysis")),
      createStream([], createAssistant(persona, "continued")),
    ]);
    await runtime.submit("investigate");
    expect(stream.mock.calls[1][0].messages[2].content[0].text).toBe(output);
    const checkpointRequest = splitTauUserText(
      stream.mock.calls[1][0].messages.at(-1).content[0].text,
    );
    expect(checkpointRequest.displayText).toBe("Compact the context.");
    expect(checkpointRequest.hiddenSystemMessages).toHaveLength(1);
    expect(stream.mock.calls[2][0].messages.map((message) => message.role)).toEqual(["user"]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        outcome: "compacted",
        result: expect.objectContaining({ through: expect.any(String) }),
      }),
    );
  });

  it("keeps the previous context when the sink rejects a compaction", async () => {
    const events = [];
    const { runtime, persona } = createRuntime({
      eventSink: async (event) => {
        events.push(event);
        if (event.type === "compaction_end" && event.outcome === "compacted") {
          throw new Error("sink unavailable");
        }
      },
    });
    setStreams(runtime, [
      createStream([], createAssistant(persona, "first response")),
      createStream([], createAssistant(persona, "summary")),
    ]);

    await runtime.submit("first request");
    const before = runtime.snapshot();
    await expect(runtime.compact()).rejects.toThrow("sink unavailable");

    expect(events.filter((event) => event.type === "compaction_end")).toEqual([
      expect.objectContaining({ type: "compaction_end", outcome: "compacted" }),
    ]);
    expect(runtime.snapshot()).toEqual(before);
  });

  it("does not retry the last request when pending input is cancelled during compaction", async () => {
    const { runtime, persona } = createRuntime();
    const inputs = pendingInput("new task");
    const stream = setStreams(runtime, [
      createStream([], createAssistant(persona, "first")),
      {
        async result() {
          inputs.messages.length = 0;
          return createAssistant(persona, "note");
        },
      },
    ]);
    await runtime.submit("original");
    runtime.updateSpec({ ...runtime.spec, autoCompactThresholdTokens: 0 });
    await expect(runtime.runTurn({ pendingInput: inputs })).resolves.toEqual({
      aborted: false,
      skipped: true,
    });
    expect(stream).toHaveBeenCalledTimes(2);
    expect(runtime.rawHistory).toHaveLength(1);
  });

  it("leaves pending input with its owner on provider failure and accepts an explicit retry", async () => {
    const { runtime, persona } = createRuntime();
    const inputs = pendingInput("original");
    const error = createAssistant(persona, "", {
      stopReason: "error",
      errorMessage: "invalid credentials",
    });
    const stream = setStreams(runtime, [
      {
        async *[Symbol.asyncIterator]() {
          inputs.messages.push({ historyEntryId: "correction", text: "wait" });
          yield* [];
        },
        async result() {
          return error;
        },
      },
      createStream([], createAssistant(persona, "recovered")),
    ]);
    await expect(runtime.runTurn({ pendingInput: inputs })).resolves.toMatchObject({
      finalMessage: error,
    });
    expect(inputs.messages).toHaveLength(1);
    const [{ historyEntryId, text }] = inputs.messages.splice(0);
    await runtime.commitUserText(text, { historyEntryId });
    await runtime.runTurn({ retry: true, pendingInput: inputs });
    expect(stream.mock.calls[1][0].messages.map((m) => m.content[0].text)).toEqual([
      "original",
      "wait",
    ]);
  });

  it("does not execute a call interrupted while its start is being saved", async () => {
    const execute = vi.fn();
    const { runtime, persona } = createRuntime({
      tools: [createTool("write", execute)],
      eventSink: async (event) => {
        if (event.type === "tool_run_started") runtime.interrupt();
      },
    });
    const call = fauxToolCall("write", {}, { id: "write-once" });
    setStreams(runtime, [
      createToolStream(createAssistant(persona, [call], { stopReason: "toolUse" })),
    ]);
    await expect(runtime.submit("start")).resolves.toMatchObject({ aborted: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it("settles queued tools as cancelled when a turn is interrupted", async () => {
    const firstCall = fauxToolCall("queued_tool", {}, { id: "queued-first" });
    const secondCall = fauxToolCall("queued_tool", {}, { id: "queued-second" });
    const execute = vi.fn(async (call, context) => {
      if (call.id === firstCall.id) {
        await new Promise((resolve) =>
          context.signal.addEventListener("abort", resolve, { once: true }),
        );
      }
      return {
        content: [{ type: "text", text: "cancelled" }],
        outcome: context.signal.aborted ? "cancelled" : "succeeded",
      };
    });
    const { runtime, persona, events } = createRuntime({
      tools: [createTool("queued_tool", execute)],
    });
    const partial = createAssistant(persona, [firstCall, secondCall], {
      stopReason: "toolUse",
    });
    runtime.spec.model.stream = vi.fn((_context, options) => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "toolcall_start", contentIndex: 0, partial };
        yield { type: "toolcall_end", contentIndex: 0, toolCall: firstCall, partial };
        yield { type: "toolcall_start", contentIndex: 1, partial };
        yield { type: "toolcall_end", contentIndex: 1, toolCall: secondCall, partial };
        await new Promise((resolve) =>
          options.signal.addEventListener("abort", resolve, { once: true }),
        );
      },
      async result() {
        return createAssistant(persona, [firstCall, secondCall], { stopReason: "aborted" });
      },
    }));

    const turn = runtime.submit("run tools");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    runtime.interrupt();
    await turn;

    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      events
        .filter((event) => event.type === "tool_run_finished")
        .map((event) => [event.toolCallId, event.outcome]),
    ).toEqual([
      [firstCall.id, "cancelled"],
      [secondCall.id, "cancelled"],
    ]);
    const results = events.find((event) => event.type === "tool_recovery").toolResults;
    expect(results.map((result) => result.toolCallId)).toEqual([firstCall.id, secondCall.id]);
    expect(results.every((result) => result.isError)).toBe(true);
    expect(
      events
        .filter((e) => e.type === "tool_result_buffered")
        .map((e) => [e.message.toolCallId, e.cancellation]),
    ).toEqual([
      [firstCall.id, "mayHaveRun"],
      [secondCall.id, "notStarted"],
    ]);
  });

  it.each(["succeeded", "failed"])(
    "keeps a write that %s after the turn was interrupted",
    async (outcome) => {
      const writing = deferred();
      const finish = deferred();
      const write = createWriteToolDefinition({
        async writeFile() {
          writing.resolve();
          await finish.promise;
          if (outcome === "failed") throw new Error("disk full");
          return { bytes: 4, lines: 1 };
        },
      });
      const { runtime, persona, events } = createRuntime({ tools: [write] });
      const call = fauxToolCall(
        "write",
        { path: "file.txt", content: "text" },
        { id: "write-once" },
      );
      setStreams(runtime, [
        createToolStream(createAssistant(persona, [call], { stopReason: "toolUse" })),
      ]);
      const turn = runtime.submit("write");
      await writing.promise;
      runtime.interrupt();
      finish.resolve();
      await expect(turn).resolves.toMatchObject({ aborted: true });
      const result = events.find(
        (event) => event.type === "tool_result" || event.type === "tool_result_buffered",
      );
      expect(result).toMatchObject({
        outcome,
        message: { toolCallId: call.id, isError: outcome === "failed" },
      });
      expect(result).not.toHaveProperty("cancellation");
    },
  );

  it("interrupts active tool execution through the narrow execution-local context", async () => {
    let executionContext;
    const started = deferred();
    const call = fauxToolCall("blocking_tool", {}, { id: "blocking-call" });
    const tool = createTool("blocking_tool", async (_toolCall, context) => {
      executionContext = context;
      started.resolve();
      await new Promise((resolve) =>
        context.signal.addEventListener("abort", resolve, { once: true }),
      );
      context.signal.throwIfAborted();
    });
    const { runtime, persona, events } = createRuntime({ tools: [tool] });
    const toolMessage = createAssistant(persona, [call], { stopReason: "toolUse" });
    setStreams(runtime, [createToolStream(toolMessage)]);

    const turn = runtime.submit("block");
    await started.promise;
    expect(Object.keys(executionContext).sort()).toEqual([
      "agentId",
      "emitActivity",
      "signal",
      "turnId",
    ]);
    expect(executionContext.agentId).toBe(runtime.agentIdValue);
    expect(runtime.interrupt()).toBe(true);
    await expect(turn).resolves.toMatchObject({ aborted: true });

    expect(runtime.status).toBe("idle");
    expect(events.find((event) => event.type === "tool_run_finished").outcome).toBe("cancelled");
    expect(events.findLast((event) => event.type === "run_finished")).toMatchObject({
      outcome: "interrupted",
    });
  });
});
