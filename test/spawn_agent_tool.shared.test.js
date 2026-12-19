import { describe, expect, it, vi } from "vitest";
import {
  mainAgentCapabilities,
  unavailable,
  workerCapabilities,
} from "../dist/core/agent/capabilities.js";
import {
  createAgentsPackage,
  createUnavailableAgentsPackage,
} from "../dist/core/code_mode/agents.js";
import { loadModelResolver } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import {
  latestReply,
  queryTrace,
  readTraceContent,
  readTraceText,
} from "../dist/core/subagents/trace.js";
import { truncateToolText } from "../dist/core/tools/presentation.js";
import { createWaitForAgentsToolDefinition } from "../dist/core/tools/wait_for_agents.js";

const context = () => ({ signal: new AbortController().signal });
function fixture(overrides = {}) {
  const supervisor = {
    mainAgentId: "main",
    setCompletionNotification: vi.fn(),
    scope() {
      return this;
    },
    prepareSpawn: vi.fn(() => 0),
    getCapacity: vi.fn(() => ({ running: 0, limit: 16 })),
    spawn: vi.fn(() => ({ id: "worker", status: "working" })),
    read: vi.fn(() => ({ id: "worker", status: "working" })),
    sendInput: vi.fn(() => ({ id: "worker", status: "working" })),
    interrupt: vi.fn(),
    waitForAgents: vi.fn(async () => []),
    ...overrides.supervisor,
  };
  const { capabilities = mainAgentCapabilities({ notifications: true, config: {} }), ...rest } =
    overrides;
  const options = {
    callerId: "main",
    backend: {},
    jobs: {},
    config: {},
    autoCompactThresholdTokens: 120000,
    defaultAutoCompactThresholdTokens: null,
    history: {},
    cwd: "/repo",
    parentPrompt: { shared: "child instructions", environment: "parent directory" },
    includeAgentContext: true,
    persona: { ...personas[0], subagentLaunchModels: [] },
    modelResolver: loadModelResolver().resolveModel,
    ...rest,
    supervisor,
  };
  return { options, supervisor, api: createAgentsPackage(options, capabilities).api };
}

describe("agents capability", () => {
  it("defaults completion notifications to the capability and rejects them without it", async () => {
    const main = fixture();
    await main.api.spawn(["task", { title: "child" }], context());
    expect(main.supervisor.spawn.mock.lastCall[0].notifyOnCompletion).toBe(true);
    await main.api.spawn(["task", { title: "child", notifyOnCompletion: false }], context());
    expect(main.supervisor.spawn.mock.lastCall[0].notifyOnCompletion).toBe(false);
    await main.api.setCompletionNotification(["worker", true], context());
    expect(main.supervisor.setCompletionNotification).toHaveBeenCalledWith("worker", true);

    const worker = fixture({
      callerId: "worker",
      capabilities: workerCapabilities({ delegation: { available: true }, config: {} }),
    });
    await worker.api.spawn(["task", { title: "child" }], context());
    expect(worker.supervisor.spawn.mock.lastCall[0].notifyOnCompletion).toBe(false);
    worker.supervisor.prepareSpawn.mockClear();
    await expect(
      worker.api.spawn(["task", { title: "child", notifyOnCompletion: true }], context()),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      worker.api.setCompletionNotification(["worker", false], context()),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(worker.supervisor.prepareSpawn).not.toHaveBeenCalled();
    expect(worker.supervisor.setCompletionNotification).not.toHaveBeenCalled();
  });

  it("keeps every export when delegation is unavailable and fails each call", async () => {
    const { api } = createUnavailableAgentsPackage(unavailable("leaf"));
    expect(Object.keys(api).sort()).toEqual(Object.keys(fixture().api).sort());
    await expect(api.spawn(["task", { title: "child" }], context())).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(api.list([], context())).rejects.toMatchObject({ code: "unavailable" });
  });

  it.each([undefined, "high"])(
    "reports inherited launch settings with reasoning %s and no overrides without spawning",
    async (reasoning) => {
      const { api, options, supervisor } = fixture();
      options.persona.settings = { ...options.persona.settings, reasoning };
      const choices = await api.launchOptions([], context());
      expect(choices.overrides).toEqual([]);
      expect(supervisor.prepareSpawn).not.toHaveBeenCalled();
      expect(supervisor.spawn).not.toHaveBeenCalled();
      await api.spawn(["task", { title: "child" }], context());
      const { model, settings } = supervisor.spawn.mock.calls[0][0].runtimeConfig;
      expect(`${model.provider}/${model.id}:${settings.reasoning ?? "none"}`).toBe(
        choices.inherited.model,
      );
      await expect(api.launchOptions([{}], context())).rejects.toMatchObject({
        code: "invalid_arguments",
      });
    },
  );

  it("reports exact native and Claude overrides accepted by spawn", async () => {
    const resolveModel = loadModelResolver().resolveModel;
    const { api, options, supervisor } = fixture({
      modelResolver: (provider, modelId) =>
        modelId === "missing-model" ? undefined : resolveModel(provider, modelId),
    });
    options.persona.subagentLaunchModels = [
      "openai/gpt-6.2-sol:high",
      "claude-code/claude-sonnet-5-5:medium",
      "openai/missing-model:high",
    ];
    const choices = await api.launchOptions([], context());
    expect(choices.overrides).toEqual(
      options.persona.subagentLaunchModels.slice(0, 2).map((model) => ({ model })),
    );
    expect(supervisor.spawn).not.toHaveBeenCalled();
    for (const { model } of choices.overrides) {
      await api.spawn(["task", { title: "child", model }], context());
      const config = supervisor.spawn.mock.lastCall[0].runtimeConfig;
      const reasoning = config.kind === "native" ? config.settings.reasoning : config.effort;
      expect(`${config.model.provider}/${config.model.id}:${reasoning}`).toBe(model);
    }
    await expect(
      api.spawn(["task", { title: "child", model: "openai/gpt-6.2-sol:low" }], context()),
    ).rejects.toMatchObject({ code: "operation_failed" });
    await expect(
      api.spawn(["task", { title: "child", model: "openai/missing-model:high" }], context()),
    ).rejects.toMatchObject({ code: "operation_failed" });
    expect(supervisor.spawn).toHaveBeenCalledTimes(2);
  });

  it("inherits launch settings", async () => {
    const { api, options, supervisor } = fixture();
    await api.spawn(["task", { title: "child" }], context());
    expect(supervisor.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "task",
        title: "child",
        runtimeConfig: expect.objectContaining({
          kind: "native",
          model: options.persona.model,
          base: options.parentPrompt,
          workingDirectory: "/repo",
        }),
      }),
    );
  });

  it("rebuilds native instructions for another directory and rejects unavailable context", async () => {
    const resolver = vi.fn(async () => "other instructions");
    const { api, supervisor } = fixture({ resolveSubagentPrompt: resolver });
    await api.spawn(["task", { title: "child", workingDirectory: "other" }], context());
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo/other" }));
    expect(supervisor.spawn.mock.calls[0][0].runtimeConfig.base).toEqual({
      shared: "child instructions",
      environment: "other instructions",
    });
    const unavailable = fixture();
    await expect(
      unavailable.api.spawn(["task", { title: "child", workingDirectory: "other" }], context()),
    ).rejects.toThrow();
    expect(unavailable.supervisor.spawn).not.toHaveBeenCalled();
  });

  it("enforces Claude launch permission without resolving native metadata or instructions", async () => {
    const modelResolver = vi.fn(() => {
      throw new Error("unexpected native metadata");
    });
    const resolveSubagentPrompt = vi.fn(() => {
      throw new Error("unexpected instructions");
    });
    const fx = fixture({ modelResolver, resolveSubagentPrompt });
    const input = {
      title: "child",
      model: "claude-code/claude-sonnet-5-5:medium",
      workingDirectory: "other",
    };
    await expect(fx.api.spawn(["task", input], context())).rejects.toThrow();
    expect(fx.supervisor.spawn).not.toHaveBeenCalled();
    fx.options.persona.subagentLaunchModels = [input.model];
    await fx.api.spawn(["task", input], context());
    expect(fx.supervisor.spawn.mock.calls[0][0].runtimeConfig).toMatchObject({
      kind: "claude-code",
      workingDirectory: "/repo/other",
      relay: false,
      effort: "medium",
    });
    expect(modelResolver).not.toHaveBeenCalled();
    expect(resolveSubagentPrompt).not.toHaveBeenCalled();
  });

  it.each(["low", "medium", "high"])(
    "launches Opus at %s effort and preserves relayed text",
    async (effort) => {
      const model = `claude-code/claude-opus-5-5:${effort}`;
      const relay = personas.find((p) => p.id === `claude-code-opus-5.5-${effort}`);
      expect(relay.settings.reasoning).toBe("medium");
      expect(relay.systemPrompt).toContain(model);
      const { api, supervisor } = fixture({ persona: { ...relay, subagentLaunchModels: [model] } });
      const message = "<system>turn context</system>\n  indented text\n";
      await api.spawn([message, { title: "Opus", model }], context());
      expect(supervisor.spawn.mock.calls[0][0]).toMatchObject({
        runtimeConfig: { relay: true, effort },
        prompt: message,
        notifyOnCompletion: true,
      });
      await api.sendInput(["worker", message, { mode: "steer" }], context());
      expect(supervisor.sendInput.mock.calls[0][0].prompt).toBe(message);
    },
  );

  it("requires explicit delivery mode and propagates wait cancellation without interrupting workers", async () => {
    const { api, supervisor } = fixture();
    await expect(api.sendInput(["worker", "task"], context())).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    await api.sendInput(["worker", "task", { mode: "steer" }], context());
    expect(supervisor.sendInput).toHaveBeenCalledWith({
      id: "worker",
      prompt: "task",
      mode: "steer",
    });
    const waitContext = context();
    await api.waitUntilIdle(["worker"], waitContext);
    expect(supervisor.waitForAgents).toHaveBeenCalledWith(["worker"], waitContext.signal);
    expect(supervisor.interrupt).not.toHaveBeenCalled();
    await api.interrupt(["worker", { wait: false }], waitContext);
    expect(supervisor.interrupt).toHaveBeenCalledWith("worker", waitContext.signal, false, "agent");
  });

  it("reads the whole response only after the latest worker turn completes normally", async () => {
    const text = "x".repeat(100_001);
    const getLastResponse = vi.fn(async () => text);
    const { api, supervisor } = fixture({ supervisor: { getLastResponse } });
    for (const state of [
      { status: "working" },
      { status: "idle", reason: "failed" },
      { status: "idle", reason: "interrupted" },
    ]) {
      supervisor.read.mockReturnValueOnce(state);
      await expect(api.readResponse(["worker"], context())).rejects.toThrow();
    }
    expect(getLastResponse).not.toHaveBeenCalled();
    supervisor.read.mockReturnValue({ status: "idle", reason: "completed" });
    await expect(api.readResponse(["worker"], context())).resolves.toBe(text);
    getLastResponse.mockResolvedValueOnce(undefined);
    await expect(api.readResponse(["worker"], context())).rejects.toThrow();
  });

  it("rejects cancelled launches before side effects", async () => {
    const { api, supervisor } = fixture();
    await expect(
      api.spawn(["task", { title: "child" }], { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(supervisor.spawn).not.toHaveBeenCalled();
  });

  it("returns bounded settled responses and metadata for running workers", async () => {
    const getLastResponse = vi.fn(async (id) => {
      if (id === "broken") throw new Error("transcript is gone");
      return id === "empty" ? undefined : `${id} ${"evidence ".repeat(100)}`;
    });
    const agents = [
      { id: "done", status: "idle", reason: "completed" },
      {
        id: "partial",
        status: "idle",
        reason: "failed",
        error: { code: "providerError", message: "failed" },
      },
      { id: "empty", status: "idle", reason: "completed" },
      { id: "broken", status: "idle", reason: "completed" },
      { id: "busy", status: "working" },
    ].map((state) => ({ ...state, title: state.id, pending: { queue: 0, steer: 0 } }));
    const tool = createWaitForAgentsToolDefinition({
      available: true,
      supervisor: {
        waitForAgents: async () => agents,
        getSnapshot: (id) => ({
          id,
          title: id,
          costTotal: 0,
          run: { status: id === "busy" ? "running" : "succeeded", startedAt: 1, finishedAt: 2 },
        }),
        getLastResponse,
      },
    });
    const emitActivity = vi.fn();
    const outcome = await tool.execute(
      {
        id: "wait",
        name: "wait_for_agents",
        arguments: { ids: agents.map((state) => state.id), maxOutputTokens: 80 },
      },
      { ...context(), emitActivity },
    );
    const text = outcome.content[0].text;
    const finished = emitActivity.mock.calls
      .map(([activity]) => activity)
      .find((activity) => activity.type === "tool_call_finished");
    expect(finished.presentation.details.map((line) => line.text).join("\n")).toBe(
      truncateToolText(text, { maxLines: 17, maxLineChars: 512, strategy: "middle" }),
    );
    expect(text).toContain("done evidence");
    expect(text).not.toContain("partial evidence");
    expect(text).toContain("response: unavailable (transcript is gone)");
    expect(text).toContain("response_complete: false");
    expect(text).toContain("response: none");
    expect(text).not.toContain("evidence ".repeat(100));
    expect(getLastResponse.mock.calls.map(([id]) => id)).toEqual(["done", "empty", "broken"]);
  });
});

it("cancels the whole wait when a reply read is cancelled", async () => {
  const controller = new AbortController();
  const getLastResponse = vi.fn(
    (_id, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        controller.abort();
      }),
  );
  const tool = createWaitForAgentsToolDefinition({
    available: true,
    supervisor: {
      waitForAgents: async () => [
        {
          id: "done",
          title: "done",
          status: "idle",
          reason: "completed",
          pending: { queue: 0, steer: 0 },
        },
      ],
      getSnapshot: (id) => ({
        id,
        title: id,
        costTotal: 0,
        run: { status: "succeeded", startedAt: 1, finishedAt: 2 },
      }),
      getLastResponse,
    },
  });
  const outcome = await tool.execute(
    { id: "wait", name: "wait_for_agents", arguments: { ids: ["done"] } },
    { signal: controller.signal, emitActivity: () => {} },
  );
  expect(outcome.outcome).toBe("cancelled");
  expect(getLastResponse).toHaveBeenCalledWith("done", controller.signal);
});

describe("worker traces", () => {
  const text = (value) => [{ type: "text", text: value }];
  const items = [
    { key: "u1", kind: "input", content: text("task") },
    { key: "a1", kind: "assistant", content: text("0") },
    { key: "a1/c1", kind: "tool_call", callId: "c1", toolName: "bash", arguments: [] },
    {
      key: "r1/c1",
      kind: "tool_result",
      callId: "c1",
      toolName: "bash",
      outcome: "failed",
      content: text("no"),
    },
    { key: "a2", kind: "assistant", content: text("1") },
    { key: "a3", kind: "assistant", content: text("2") },
  ];

  it("pages back from the newest match and rejects cursors from another query or a removed item", () => {
    const first = queryTrace(items, { kinds: ["assistant"], limit: 2 });
    expect(first.entries.map((entry) => entry.content.blocks[0].text)).toEqual(["1", "2"]);
    const next = queryTrace(items, { kinds: ["assistant"], limit: 2, cursor: first.nextCursor });
    expect(next).toEqual({
      entries: [{ kind: "assistant", content: { kind: "inline", blocks: text("0") } }],
    });
    expect(queryTrace(items, { toolName: "bash" }).entries.map((entry) => entry.kind)).toEqual([
      "tool_call",
      "tool_result",
    ]);
    expect(() => queryTrace(items, { kinds: ["input"], cursor: first.nextCursor })).toThrow(
      expect.objectContaining({ code: "invalid_cursor" }),
    );
    const compacted = items.filter((item) => item.key !== "a2");
    expect(() => queryTrace(compacted, { kinds: ["assistant"], cursor: first.nextCursor })).toThrow(
      expect.objectContaining({ code: "invalid_cursor" }),
    );
  });

  it("reads large Unicode text exactly and refuses unavailable text", () => {
    const value = "界😀\n".repeat(20000);
    const large = [{ key: "a", kind: "assistant", content: text(value) }];
    const entry = queryTrace(large, {}).entries[0];
    expect(entry.content).toMatchObject({ kind: "reference", ref: "a" });
    let cursor;
    let actual = "";
    do {
      const page = readTraceContent(large, entry.content.ref, cursor);
      actual += page.blocks[0].text;
      cursor = page.nextCursor;
    } while (cursor);
    expect(actual).toBe(value);
    expect(readTraceText(large, "a")).toBe(value);
    const unavailable = [
      { key: "b", kind: "assistant", content: [{ type: "unavailable", reason: "too large" }] },
    ];
    expect(() => readTraceText(unavailable, "b")).toThrow(
      expect.objectContaining({ code: "expired_content" }),
    );
    expect(() => readTraceText(large, "gone")).toThrow(
      expect.objectContaining({ code: "expired_content" }),
    );
  });

  it("keeps images out of pages", () => {
    const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };
    const withImage = [
      {
        key: "r",
        kind: "tool_result",
        callId: "c",
        toolName: "read",
        outcome: "succeeded",
        content: [image],
      },
    ];
    expect(queryTrace(withImage, {}).entries[0].content).toEqual({
      kind: "reference",
      ref: "r",
      bytes: expect.any(Number),
    });
    expect(readTraceContent(withImage, "r").blocks).toEqual([image]);
    expect(() => readTraceText(withImage, "r")).toThrow(
      expect.objectContaining({ code: "content_type" }),
    );
  });

  it("takes the reply from the closing assistant text and refuses an unavailable one", () => {
    expect(latestReply(items)).toBe("2");
    expect(latestReply([...items, { key: "u2", kind: "input", content: text("again") }])).toBe(
      undefined,
    );
    expect(() =>
      latestReply([
        { key: "a", kind: "assistant", content: [{ type: "unavailable", reason: "big" }] },
      ]),
    ).toThrow(expect.objectContaining({ code: "expired_content" }));
  });
});

describe("subagent compaction thresholds", () => {
  it.each([
    [undefined, undefined, 120000],
    ["anthropic/claude-opus-5-5:high", 80000, 80000],
    ["openai/gpt-6.2-sol:high", 9000000, null],
  ])("resolves launch %s with configured budget %s", async (model, budget, expected) => {
    const { options, api, supervisor } = fixture();
    options.persona.subagentLaunchModels = model ? [model] : [];
    options.persona.autoCompactThresholdTokens = 200000;
    const key =
      model?.slice(0, model.lastIndexOf(":")) ??
      `${options.persona.model.provider}/${options.persona.model.id}`;
    options.persona.subagentAutoCompactThresholdTokens =
      budget === undefined ? {} : { [key]: budget };
    await api.spawn(["work", { title: "child", ...(model ? { model } : {}) }], context());
    const config = supervisor.spawn.mock.calls[0][0].runtimeConfig;
    expect(config.settings.effectiveAutoCompactThresholdTokens).toBe(
      Math.min(expected ?? Infinity, config.model.contextWindow - 16384),
    );
  });
});
