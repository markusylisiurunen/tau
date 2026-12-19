import { describe, expect, it, vi } from "vitest";
import { HistoryRecorder } from "../dist/core/history/recorder.js";
import { resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { AgentSupervisor } from "../dist/core/subagents/agent_supervisor.js";
import { claudeCodeOptions } from "../dist/core/subagents/claude_code_runner.js";
import { ClaudeCodeRuntime } from "../dist/core/subagents/claude_code_runtime.js";
import { parseSubagentLaunchModel } from "../dist/core/subagents/launch_model.js";
import { createMemorySubagentStateStore } from "../dist/core/subagents/state_store.js";
import {
  answerTraceRequest,
  boundedHistoryText,
  boundedHistoryValue,
} from "../dist/core/subagents/trace.js";
import { savedWorker } from "./helpers/saved_worker.js";

const sessionId = "ce4518fa-4b3f-44ef-a1a3-2f7edc024b8d";
const prefix = "tau-claude-code:";
const ok = {
  exitCode: 0,
  stdout: "",
  stderr: "",
  output: "",
  aborted: false,
  timedOut: false,
  truncated: false,
  closeSignal: null,
};

function result(response = "done", count = 10) {
  return {
    type: "result",
    response,
    failed: false,
    cost: count / 100,
    usage: {
      input: count,
      output: count,
      cacheRead: 0,
      cacheWrite: 0,
      contextWindowUsageTokens: count,
      contextWindow: 1_000_000,
    },
  };
}

function emit(options, event) {
  options.onOutput(Buffer.from(`${prefix}${JSON.stringify(event)}\n`));
}

function fixture(run, { conversation = [], onEvent } = {}) {
  const calls = [];
  const reads = [];
  const events = [];
  const recordUsage = vi.fn();
  const backend = {
    runNodeScript: vi.fn(async (script, args, options) => {
      const { entry, input } = JSON.parse(options.stdin);
      if (entry === "readClaudeCodeConversation") {
        reads.push(input);
        const answer = answerTraceRequest(conversation, input.request);
        emit(options, { type: "trace_answer", ...(answer === undefined ? {} : { answer }) });
        return ok;
      }
      calls.push({ input, options, script, args });
      return await run(input, options, calls.length);
    }),
  };
  const openHistory = vi.fn();
  const onCompletion = vi.fn();
  const supervisor = new AgentSupervisor({
    store: createMemorySubagentStateStore(),
    mainAgentId: "main",
    onEvent: async (event) => {
      await onEvent?.(event);
      events.push(event);
    },
    onCompletion,
    recordUsage,
    openHistory,
  });
  const model = parseSubagentLaunchModel("claude-code/claude-sonnet-5-5:medium", { resolveModel })
    .launchModel.model;
  const spawn = () =>
    supervisor.spawn({
      parentId: supervisor.mainAgentId,
      launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
      runtimeConfig: {
        kind: "claude-code",
        relay: false,
        model,
        effort: "medium",
        workingDirectory: "/remote/workspace",
      },
      prompt: "first task",
      title: "claude task",
      personaId: personas[0].id,
      config: {},
      backend,
    });
  const agents = { persona: personas[0], modelResolver: resolveModel, backend };
  return {
    supervisor,
    spawn,
    agents,
    calls,
    reads,
    events,
    recordUsage,
    onCompletion,
    openHistory,
  };
}

describe("Claude Code launch models", () => {
  it("bounds serialized history values without changing normal argument shapes", () => {
    const limit = 6 * 1024 * 1024;
    const text = "x".repeat(limit - 2);
    expect(boundedHistoryText(text)).toBe(text);
    expect(boundedHistoryText(`${text}x`).length).toBeLessThan(100);
    expect(boundedHistoryText("\\".repeat(limit / 2)).length).toBeLessThan(100);
    expect(boundedHistoryValue(null)).toBeNull();
    expect(boundedHistoryValue({ command: "pwd" })).toEqual({ command: "pwd" });
    expect(boundedHistoryValue({ command: text })).toEqual({ unavailable: expect.any(String) });
  });

  it("gives every worker the same built-in tools and leaves MCP discovery to Claude Code", () => {
    const options = claudeCodeOptions(
      {
        relay: false,
        prompt: "task",
        cwd: "/target",
        model: "claude-haiku-5-5",
        effort: "low",
        sessionId,
      },
      "/bin/claude",
    );
    expect(options).toMatchObject({
      cwd: "/target",
      model: "claude-haiku-5-5",
      effort: "low",
      resume: sessionId,
      pathToClaudeCodeExecutable: "/bin/claude",
      tools: ["Read", "Glob", "Grep", "Bash", "Write", "Edit", "WebSearch", "WebFetch", "Skill"],
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      disallowedTools: ["Agent", "Task", "AskUserQuestion"],
      settingSources: ["user", "project", "local"],
      skills: "all",
      settings: { fastMode: false, autoMemoryEnabled: false, disableAllHooks: true },
      systemPrompt: { type: "preset", preset: "claude_code" },
    });
    const relayOptions = claudeCodeOptions(
      { prompt: "task", cwd: "/target", model: "claude-opus-5-5", effort: "medium", relay: true },
      "/bin/claude",
    );
    expect(relayOptions.systemPrompt.append).toContain("<system>");
    expect(relayOptions.systemPrompt.append).not.toContain("subagent");
    expect(options.systemPrompt.append).toContain("subagent");
    expect(options.env.CLAUDE_AGENT_SDK_CLIENT_APP).not.toBe("tau");
    expect(options).not.toHaveProperty("fallbackModel");
    expect(options).not.toHaveProperty("strictMcpConfig");
    expect(options).not.toHaveProperty("mcpServers");
  });
});

describe("Claude Code supervised lifecycle", () => {
  it("runs through the execution backend, resumes, reports activity, and counts cumulative usage once", async () => {
    const f = fixture(async (_input, options, count) => {
      emit(options, { type: "session", id: sessionId });
      emit(options, { type: "assistant", text: "working" });
      emit(options, { type: "tool", name: "Bash", subject: "npm test", failed: true });
      emit(options, result(`answer ${count}`, count * 10));
      return ok;
    });
    const spawned = f.spawn();

    const id = spawned.id;
    const [first] = await f.supervisor.waitForAgents([id]);
    expect(first).toMatchObject({ status: "idle", reason: "completed" });
    await expect(f.supervisor.getLastResponse(id)).resolves.toBeUndefined();
    expect(f.reads).toHaveLength(1);
    expect(f.calls[0].input).toMatchObject({
      cwd: "/remote/workspace",
      prompt: "first task",
    });
    expect(f.calls[0].input).not.toHaveProperty("sessionId");
    expect(f.calls[0].input).not.toHaveProperty("systemPrompt");
    expect(f.calls[0].input).not.toHaveProperty("contextWindow");
    expect(spawned.usage.contextWindow).toBe(0);
    expect(first.usage.contextWindow).toBe(1_000_000);
    expect(
      f.events.find((event) => event.type === "subagent_session_bound").state.externalSessionId,
    ).toBe(sessionId);
    expect(f.events.find((event) => event.type === "subagent_usage").state.usage.input).toBe(10);
    expect(f.calls[0].options.cwd).toBe("/remote/workspace");
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "subagent_activity",
        activity: expect.objectContaining({ type: "tool", outcome: "failed", toolName: "Bash" }),
      }),
    );
    expect((await f.supervisor.sendInput({ mode: "queue", id, prompt: "follow up" })).status).toBe(
      "working",
    );
    const [second] = await f.supervisor.waitForAgents([id]);
    expect(second).toMatchObject({ status: "idle", reason: "completed" });
    expect(f.supervisor.getSnapshot(id).run).toMatchObject({ revision: 2, status: "succeeded" });
    expect(f.calls[1].input).toMatchObject({ sessionId, prompt: "follow up" });
    expect(second.usage.input).toBe(20);
    expect(second.usage.contextTokens).toBe(20);
    expect(second.usage.cost).toBe(0.2);
    expect(f.recordUsage.mock.calls.map(([entry]) => entry.usage.input)).toEqual([10, 10]);
    expect(f.recordUsage.mock.calls.map(([entry]) => entry.cost.total)).toEqual([0.1, 0.1]);
    expect(f.openHistory).toHaveBeenCalledExactlyOnceWith({
      sessionId: id,
      parentSessionId: "main",
      workingDirectory: "/remote/workspace",
      createdAt: expect.any(Number),
    });
    f.supervisor.dispose();
  });

  it.each(["handoff", "idle", "usage"])(
    "settles a rejected %s write without repeating an external action",
    async (stage) => {
      const gate = Promise.withResolvers();
      let rejected = false;
      const f = fixture(
        async (_input, options) => {
          await gate.promise;
          emit(options, result());
          return ok;
        },
        {
          onEvent(event) {
            const target =
              stage === "idle"
                ? event.type === "subagent_finished"
                : stage === "usage"
                  ? event.type === "subagent_usage"
                  : event.type === "subagent_updated" && event.recordedInput;
            if (target && !rejected) {
              rejected = true;
              throw new Error("write rejected");
            }
          },
        },
      );
      try {
        const { id } = f.spawn();
        if (stage === "handoff")
          await f.supervisor.sendInput({ id, mode: "queue", prompt: "not dispatched" });
        gate.resolve();
        await f.supervisor.waitForIdle();
        expect(f.supervisor.read(id)).toMatchObject({
          status: "idle",
          reason: "failed",
          pending: { queue: 0, steer: 0 },
        });
        expect(f.events.at(-1)).toMatchObject({
          type: "subagent_finished",
          reason: { status: "failed" },
        });
        await f.supervisor.sendInput({ id, mode: "queue", prompt: "fresh task" });
        await f.supervisor.waitForIdle();
        expect(f.calls.map(({ input }) => input.prompt)).toEqual(["first task", "fresh task"]);
        expect(f.supervisor.read(id).usage).toMatchObject({ input: 10, cost: 0.1 });
      } finally {
        gate.resolve();
        f.supervisor.dispose();
      }
    },
  );

  it("reserves capacity while concurrent external restarts commit", async () => {
    const gate = Promise.withResolvers();
    const f = fixture(
      async (_input, options) => {
        emit(options, result());
        return ok;
      },
      { onEvent: (event) => (event.type === "subagent_run_started" ? gate.promise : undefined) },
    );
    try {
      const { limit } = f.supervisor.getCapacity();
      const ids = Array.from({ length: limit }, () => f.spawn().id);
      await f.supervisor.waitForIdle();
      ids.push(f.spawn().id);
      await f.supervisor.waitForIdle();
      const sends = ids.map((id) =>
        f.supervisor.sendInput({ id, mode: "queue", prompt: "resume" }),
      );
      const results = Promise.allSettled(sends);
      await vi.waitFor(() => expect(f.supervisor.getActiveCount()).toBe(limit));
      gate.resolve();
      expect((await results).filter((result) => result.status === "rejected")).toHaveLength(1);
      await f.supervisor.waitForIdle();
      expect(f.calls.filter(({ input }) => input.prompt === "resume")).toHaveLength(limit);
    } finally {
      gate.resolve();
      f.supervisor.dispose();
    }
  });

  it("reopens its Claude session and reads the reply from it without counting usage twice", async () => {
    const first = fixture(async (_input, options) => {
      emit(options, { type: "session", id: sessionId });
      emit(options, result("first answer", 10));
      return ok;
    });
    const { id } = first.spawn();
    await first.supervisor.waitForIdle();
    const saved = savedWorker(first.events, id);
    expect(saved.externalSessionId).toBe(sessionId);
    first.supervisor.dispose();

    const conversation = [
      { key: "u1", kind: "input", content: [{ type: "text", text: "first task" }] },
      { key: "a1", kind: "assistant", content: [{ type: "text", text: "first answer" }] },
    ];
    // Claude Code reports totals for the whole resumed session.
    const reopened = fixture(
      async (_input, options) => {
        emit(options, result("second answer", 25));
        return ok;
      },
      { conversation },
    );
    await reopened.supervisor.restore(reopened.agents, [saved], {
      resolveRestoredModel: resolveModel,
      notifyOnCompletion: false,
    });
    expect(reopened.supervisor.read(id)).toMatchObject({ status: "idle", reason: "completed" });
    await expect(reopened.supervisor.getLastResponse(id)).resolves.toBe("first answer");
    expect(reopened.reads).toEqual([
      { cwd: "/remote/workspace", sessionId, request: { type: "reply" } },
    ]);
    expect(reopened.calls).toEqual([]);

    await reopened.supervisor.sendInput({ id, prompt: "follow up", mode: "queue" });
    await reopened.supervisor.waitForIdle();
    expect(reopened.calls[0].input).toMatchObject({ sessionId, prompt: "follow up" });
    expect(reopened.supervisor.read(id).usage).toMatchObject({ input: 25, cost: 0.25 });
    expect(reopened.recordUsage.mock.calls.map(([entry]) => entry.usage.input)).toEqual([15]);
    expect(reopened.onCompletion).not.toHaveBeenCalled();
    reopened.supervisor.dispose();
  });

  it("cannot be reopened before Claude Code reported its session", async () => {
    const first = fixture(async () => ({ ...ok, exitCode: 1 }));
    const { id } = first.spawn();
    await first.supervisor.waitForIdle();
    const saved = savedWorker(first.events, id);
    first.supervisor.dispose();
    const reopened = fixture(async () => ok);
    await expect(
      reopened.supervisor.restore(reopened.agents, [saved], {
        resolveRestoredModel: resolveModel,
        notifyOnCompletion: false,
      }),
    ).resolves.toMatchObject({ unavailable: { [id]: expect.any(String) } });
  });

  it("deduplicates message usage across blocks, interruption, and resumed results", async () => {
    const usage = (messageId, input, output) => ({
      type: "usage",
      messageId,
      usage: { input, output, cacheRead: 0, cacheWrite: 0 },
    });
    const f = fixture(async (_input, options, count) => {
      emit(options, { type: "session", id: sessionId });
      emit(options, usage("first", 5, 2));
      emit(options, usage("first", 5, 3));
      emit(options, usage("first", 5, 2));
      if (count === 1) return { ...ok, aborted: true };
      if (count === 2) {
        emit(options, usage("second", 5, 3));
        emit(options, result("done", 10));
      } else {
        // A replay after reconciliation may contain more output than earlier streamed blocks.
        emit(options, usage("second", 5, 5));
        emit(options, usage("third", 5, 5));
        emit(options, result("done", 15));
      }
      return ok;
    });
    const id = f.spawn().id;
    const [interrupted] = await f.supervisor.waitForAgents([id]);
    expect(interrupted.reason).toBe("interrupted");
    expect(interrupted.usage).toMatchObject({ input: 5, output: 3, contextTokens: 8 });
    await f.supervisor.sendInput({ mode: "queue", id, prompt: "continue" });
    await f.supervisor.waitForAgents([id]);
    await f.supervisor.sendInput({ mode: "queue", id, prompt: "continue again" });
    const [finished] = await f.supervisor.waitForAgents([id]);
    expect(finished.usage).toMatchObject({ input: 15, output: 15 });
    expect(
      f.recordUsage.mock.calls.map(([entry]) => [entry.usage.input, entry.usage.output]),
    ).toEqual([
      [5, 2],
      [0, 1],
      [5, 3],
      [0, 4],
      [5, 5],
      [0, 0],
    ]);
    expect(f.recordUsage.mock.calls.reduce((total, [entry]) => total + entry.cost.total, 0)).toBe(
      0.15,
    );
    f.supervisor.dispose();
  });

  it("interrupts through the backend signal and permits a follow-up on the same session", async () => {
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const f = fixture(async (_input, options, count) => {
      emit(options, { type: "session", id: sessionId });
      if (count > 1) {
        emit(options, result());
        return ok;
      }
      started();
      await new Promise((resolve) =>
        options.signal.addEventListener("abort", resolve, { once: true }),
      );
      return { ...ok, aborted: true };
    });
    const id = f.spawn().id;
    await ready;
    expect((await f.supervisor.sendInput({ mode: "queue", id, prompt: "queued" })).status).toBe(
      "working",
    );
    const stopped = await f.supervisor.interrupt(id);
    expect(stopped.reason).toBe("interrupted");
    expect(f.calls[0].options.signal.aborted).toBe(true);
    expect((await f.supervisor.sendInput({ mode: "queue", id, prompt: "continue" })).status).toBe(
      "working",
    );
    expect((await f.supervisor.waitForAgents([id]))[0].reason).toBe("completed");
    expect(f.calls[1].input.sessionId).toBe(sessionId);
    f.supervisor.dispose();
  });

  it("disposes running Claude children when the supervisor shuts down", async () => {
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const f = fixture(async (_input, options) => {
      started();
      await new Promise((resolve) =>
        options.signal.addEventListener("abort", resolve, { once: true }),
      );
      return { ...ok, aborted: true };
    });
    f.spawn();
    await ready;
    f.supervisor.dispose();
    expect(f.calls[0].options.signal.aborted).toBe(true);
    expect(f.supervisor.list()).toEqual([]);
  });

  it.each([
    "runner",
    "malformed",
    { type: "endTurn" },
    { type: "toolCall", callId: "call", sourceId: "answer", name: "Bash" },
    { type: "toolResult", callId: "call", sourceId: "result", outcome: "succeeded" },
    {
      type: "message",
      entry: {
        id: "future",
        sourceIds: ["future"],
        type: "assistant",
        content: "future",
        timestamp: 1e15,
      },
    },
    {
      type: "toolResult",
      callId: "call",
      sourceId: "result",
      result: null,
      outcome: "succeeded",
      timestamp: 1e15,
    },
  ])("records accepted history before rejecting %j", async (kind) => {
    const startedAt = Date.now();
    const history = [];
    const f = fixture(async (_input, options) => {
      const event = {
        type: "history",
        event: {
          type: "message",
          entry: {
            id: "answer",
            sourceIds: ["answer"],
            type: "assistant",
            content: "completed work",
          },
        },
      };
      const error =
        kind === "runner"
          ? JSON.stringify({ type: "error", message: "runner failed" })
          : kind === "malformed"
            ? "{bad}"
            : JSON.stringify({ type: "history", event: kind });
      options.onOutput(Buffer.from(`${prefix}${JSON.stringify(event)}\n${prefix}${error}\n`));
      return ok;
    });
    f.openHistory.mockReturnValue(async (event) => history.push(event));
    const id = f.spawn().id;
    const [state] = await f.supervisor.waitForAgents([id]);
    expect(state.reason).toBe("failed");
    expect(history.map((event) => event.type)).toEqual(["message", "endTurn"]);
    expect(history[0]).toMatchObject({ type: "message", entry: { id: "answer" } });
    expect(history[0].entry.timestamp).toBeGreaterThanOrEqual(startedAt);
    expect(history[0].entry.timestamp).toBeLessThanOrEqual(Date.now());
    f.supervisor.dispose();
  });

  it("pairs a replayed unfinished call after interruption", async () => {
    const startedAt = Date.now();
    const entries = [];
    const recorder = new HistoryRecorder({
      append: (batch) => {
        entries.push(...batch);
      },
    });
    const f = fixture(async (_input, options, turn) => {
      emit(options, {
        type: "history",
        event: {
          type: "toolCall",
          callId: "call",
          sourceId: "assistant",
          name: "Bash",
          arguments: { command: "task" },
        },
      });
      if (turn === 1) return { ...ok, aborted: true };
      emit(options, {
        type: "history",
        event: {
          type: "toolResult",
          callId: "call",
          sourceId: "result",
          result: "done",
          outcome: "succeeded",
        },
      });
      emit(options, result());
      return ok;
    });
    f.openHistory.mockReturnValue(async (event) => {
      expect(recorder.record(event)).toBeUndefined();
    });
    const id = f.spawn().id;
    await f.supervisor.waitForAgents([id]);
    expect(entries).toEqual([]);
    await f.supervisor.sendInput({ id, prompt: "resume", mode: "queue" });
    await f.supervisor.waitForAgents([id]);
    expect(entries).toEqual([
      expect.objectContaining({ id: "call", arguments: { command: "task" }, result: "done" }),
    ]);
    expect(entries[0].timestamp).toBeGreaterThanOrEqual(startedAt);
    expect(entries[0].timestamp).toBeLessThanOrEqual(Date.now());
    f.supervisor.dispose();
  });

  it.each(["malformed", "exit"])("fails closed on %s results", async (kind) => {
    const f = fixture(async (_input, options) => {
      if (kind === "malformed") options.onOutput(Buffer.from(`${prefix}{bad}\n`));
      if (kind === "truncated") options.onOutput(Buffer.from(`${prefix}{`));
      if (kind === "provider") emit(options, { ...result("provider rejected"), failed: true });
      return kind === "exit" ? { ...ok, exitCode: 1 } : ok;
    });
    const id = f.spawn().id;
    const [state] = await f.supervisor.waitForAgents([id]);
    expect(state.reason).toBe("failed");
    expect(f.calls).toHaveLength(1);
    f.supervisor.dispose();
  });

  it("preserves queued input when steering delivery fails", async () => {
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const f = fixture(async (input, options) => {
      if (!input) return { ...ok, exitCode: 1 };
      if (input.prompt === "first task") {
        emit(options, { type: "control", path: "/target/control.sock" });
        started();
        await new Promise((resolve) =>
          options.signal.addEventListener("abort", resolve, { once: true }),
        );
        return { ...ok, aborted: true };
      }
      emit(options, result());
      return ok;
    });
    try {
      const id = f.spawn().id;
      await ready;
      await f.supervisor.sendInput({ id, prompt: "queued task", mode: "queue" });
      await f.supervisor.sendInput({ id, prompt: "uncertain steering", mode: "steer" });
      const [state] = await f.supervisor.waitForAgents([id]);
      expect(state.reason).toBe("completed");
      expect(f.calls.filter((call) => call.input).map((call) => call.input.prompt)).toEqual([
        "first task",
        "queued task",
      ]);
      expect(f.supervisor.read(id).pending).toEqual({ queue: 0, steer: 0 });
    } finally {
      f.supervisor.dispose();
    }
  });

  it("decodes split UTF-8 events without relying on the truncated capture tail", async () => {
    const f = fixture(async (_input, options) => {
      const bytes = Buffer.from(
        `${prefix}${JSON.stringify({ type: "assistant", text: "valmista: ää 漢" })}\n${prefix}${JSON.stringify(result())}\n`,
      );
      for (const byte of bytes) options.onOutput(Buffer.from([byte]));
      return { ...ok, truncated: true };
    });
    const id = f.spawn().id;
    await f.supervisor.waitForAgents([id]);
    expect(f.events.find((event) => event.type === "subagent_activity").activity.text).toBe(
      "valmista: ää 漢",
    );
    f.supervisor.dispose();
  });
});

it.each([false, true])(
  "settles steering before returning after process failure=%s",
  async (fail) => {
    let finishDelivery;
    let deliveryStarted;
    const ready = new Promise((resolve) => {
      deliveryStarted = resolve;
    });
    const deliveryGate = new Promise((resolve) => {
      finishDelivery = resolve;
    });
    let deliverySignal;
    const runtime = new ClaudeCodeRuntime({
      config: {
        kind: "claude-code",
        relay: false,
        model: { provider: "claude-code", id: "claude-sonnet-5-5" },
        effort: "medium",
        workingDirectory: "/repo",
      },
      now: Date.now,
      onEvent: async () => {},
      backend: {
        runNodeScript: async (_script, _args, options) => {
          const input = JSON.parse(options.stdin);
          if (input.source) {
            emit(options, { type: "control", path: "/target/control.sock" });
            await ready;
            if (fail) throw new Error("process failed");
            emit(options, result());
            return ok;
          }
          deliverySignal = options.signal;
          deliveryStarted();
          await deliveryGate;
          return { ...ok, stdout: "accepted\n", aborted: options.signal.aborted };
        },
      },
    });
    runtime.steer("follow steering");
    let settled = false;
    const completion = runtime.submit("task").then((result) => {
      settled = true;
      return result;
    });
    await ready;
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(deliverySignal.aborted).toBe(fail);
    finishDelivery();
    expect(await completion).toMatchObject({
      outcome: { status: fail ? "failed" : "succeeded" },
      unconsumed: [],
    });
    runtime.dispose();
  },
);
