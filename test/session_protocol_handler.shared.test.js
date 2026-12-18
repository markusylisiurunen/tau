import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { SessionExecBusyError } from "../dist/host/session_host.js";
import { SessionProtocolHandler } from "../dist/host/session_protocol_handler.js";
import {
  SESSION_PROTOCOL_ERROR_CODES,
  SESSION_PROTOCOL_VERSION,
} from "../dist/protocol/session_protocol.js";
import {
  createProtocolBootstrap,
  createProtocolExecResult,
  createProtocolSnapshot,
} from "./helpers/session_protocol_fixtures.js";

const bootstrap = createProtocolBootstrap();

function createNoticeDelta(sessionId, revision, text) {
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "session.delta",
    sessionId,
    fromRevision: revision,
    toRevision: revision + 1,
    cause: { type: "notice" },
    changes: [
      {
        type: "notice",
        agentId: sessionId,
        item: {
          type: "notice",
          id: `notice-${revision}-${text}`,
          sequence: revision,
          createdAt: revision,
          notice: {
            kind: "tau.test.notice",
            version: 1,
            severity: "info",
            subject: { type: "session" },
            presentation: { title: text },
            data: {},
          },
        },
      },
    ],
  };
}

function createAgentDelta(sessionId, revision, event) {
  const agent = {
    id: event.id,

    title: event.title ?? event.id,
    availability: event.type === "finished" ? "idle" : "running",
    model: { provider: "anthropic", id: "claude-opus-4-8", reasoning: "medium" },
    workingDirectory: "/repo",
    createdAt: revision,
    run:
      event.type === "finished"
        ? {
            revision: 1,
            status: "succeeded",
            startedAt: revision,
            finishedAt: revision + 1,
            interruptRequested: false,
            response: "done",
          }
        : {
            revision: 1,
            status: "running",
            startedAt: revision,
            interruptRequested: false,
          },
    costTotal: event.costTotal ?? 0,
    usage: event.usage ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextWindowUsageTokens: 0,
      contextWindow: 200000,
    },
  };
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "session.delta",
    sessionId,
    fromRevision: revision,
    toRevision: revision + 1,
    cause: { type: "agent-run" },
    changes: [
      event.type === "finished"
        ? {
            type: "agent.idle",
            agentId: agent.id,
            reason: { status: "completed" },
            run: agent.run,
          }
        : {
            type: "agent.spawned",
            agentId: agent.id,
            parentId: sessionId,
            modelContextKey: "model",
            worker: { ...agent, depth: 1 },
          },
    ],
  };
}

function request(id, method, params) {
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "request",
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  };
}

class TestSessionProtocolConnection {
  constructor(options) {
    this.handler = new SessionProtocolHandler(options);
  }

  async handleRequest(protocolRequest) {
    await this.handler.handleRequest(protocolRequest);
  }

  async close() {
    await this.handler.close("shutdown-host");
  }
}

function createHarness(options = {}) {
  const lines = [];
  const sessions = new Map();
  let nextSessionId = 1;

  const createHostedSession = () => {
    const deltaHandlers = new Set();
    const subagentActivitiesHandlers = new Set();
    const subagentActivitiesByAgent = {};
    let subagentActivitiesRevision = 1;
    const historyEntries = [];
    const snapshotDelays = [...(options.snapshotDelays ?? [])];
    const sessionId = `session-${nextSessionId++}`;
    let running = false;
    let nextHistoryId = 1;
    let reasoning = bootstrap.persona.settings.reasoning;
    const ephemeralContexts = new Set();
    const activeWorkAbortControllers = new Set();
    const activeWorkPromises = new Set();
    const activeExecAbortControllers = new Map();

    const runActiveWork = async (operation, externalSignal) => {
      const abortController = new AbortController();
      const signal = externalSignal
        ? AbortSignal.any([externalSignal, abortController.signal])
        : abortController.signal;
      activeWorkAbortControllers.add(abortController);
      const promise = operation(signal);
      activeWorkPromises.add(promise);
      try {
        return await promise;
      } finally {
        activeWorkAbortControllers.delete(abortController);
        activeWorkPromises.delete(promise);
      }
    };

    const emitDelta = (delta) => {
      for (const handler of deltaHandlers) {
        handler(delta);
      }
    };

    const hostedSession = {
      get isRunning() {
        return running;
      },
      get sessionId() {
        return sessionId;
      },
      onDelta(handler) {
        deltaHandlers.add(handler);
        return () => deltaHandlers.delete(handler);
      },
      onEphemeral() {
        return () => {};
      },
      subagentActivities() {
        return {
          revision: subagentActivitiesRevision,
          agents: structuredClone(subagentActivitiesByAgent),
        };
      },
      onSubagentActivities(handler) {
        subagentActivitiesHandlers.add(handler);
        return () => subagentActivitiesHandlers.delete(handler);
      },
      async snapshot() {
        const snapshotDelay = snapshotDelays.shift() ?? 0;
        if (typeof snapshotDelay === "function") {
          await snapshotDelay();
        } else if (snapshotDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, snapshotDelay));
        }

        const snapshot = createProtocolSnapshot({
          sessionId,
          revision: historyEntries.length + 1,
          lifecycle: running ? "running" : "idle",
          bootstrap: {
            ...bootstrap,
            persona: {
              ...bootstrap.persona,
              settings: { ...bootstrap.persona.settings, reasoning },
            },
          },
          executionEnvironment: { kind: "local", cwd: "/repo", home: "/home/user" },
          historyEntries: historyEntries.map((entry) => ({
            id: entry.id,
            message: entry.message,
          })),
        });
        return snapshot;
      },
      send: vi.fn(async ({ text, mode }) => {
        const messageId = `history-${nextHistoryId++}`;
        historyEntries.push({
          id: messageId,
          message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
        });
        if (mode !== "record") running = true;
        return { messageId };
      }),
      retry: vi.fn(async () => {
        running = true;
      }),
      async interrupt() {
        const interrupted = hostedSession.interruptActiveWork();
        return { interrupted, cancelled: [] };
      },
      async exec(runOptions) {
        const abortController = new AbortController();
        activeExecAbortControllers.set(runOptions.execId, abortController);
        try {
          return await runActiveWork(
            async (signal) => {
              const result = options.exec
                ? await options.exec({ ...runOptions, signal })
                : createProtocolExecResult({ command: runOptions.command });
              signal.throwIfAborted();
              return result;
            },
            AbortSignal.any([runOptions.signal, abortController.signal]),
          );
        } finally {
          activeExecAbortControllers.delete(runOptions.execId);
        }
      },
      cancelExec(execId) {
        const controller = activeExecAbortControllers.get(execId);
        if (!controller || controller.signal.aborted) return false;
        controller.abort();
        return true;
      },
      async sample(sampleOptions) {
        return await runActiveWork(
          (signal) =>
            options.sample
              ? options.sample({ ...sampleOptions, signal })
              : Promise.resolve({ message: fauxAssistantMessage("sampled") }),
          sampleOptions.signal,
        );
      },
      async setReasoning(nextReasoning) {
        reasoning = nextReasoning;
        const snapshot = await hostedSession.snapshot();
        const fromRevision = Math.max(1, snapshot.revision - 1);
        emitDelta({
          version: SESSION_PROTOCOL_VERSION,
          type: "session.delta",
          sessionId,
          fromRevision,
          toRevision: snapshot.revision,
          cause: { type: "configuration" },
          changes: [{ type: "settings.changed", settings: snapshot.settings }],
        });
        return { revision: snapshot.revision, settings: snapshot.settings };
      },
      async compact(compactOptions) {
        if (options.compact) {
          return await runActiveWork((signal) => options.compact({ ...compactOptions, signal }));
        }
        const compactionMessage = "compacted";
        historyEntries.splice(0, historyEntries.length, {
          id: `history-${nextHistoryId++}`,
          message: {
            role: "user",
            content: [{ type: "text", text: compactionMessage }],
            timestamp: Date.now(),
          },
        });
        return {
          revision: (await hostedSession.snapshot()).revision,
        };
      },
      interruptActiveWork: vi.fn(() => {
        let interrupted = running;
        running = false;
        for (const abortController of activeWorkAbortControllers) {
          if (!abortController.signal.aborted) {
            abortController.abort();
            interrupted = true;
          }
        }
        return interrupted;
      }),
      waitForActiveWork: vi.fn(async () => {
        await Promise.allSettled([...activeWorkPromises]);
      }),
      interruptSubagent: vi.fn(async () => ({ found: true })),
      createEphemeralContext: vi.fn(async () => {
        const contextId = `context-${ephemeralContexts.size + 1}`;
        ephemeralContexts.add(contextId);
        return { contextId };
      }),
      async submitEphemeralThread(submitOptions) {
        if (options.submitEphemeralThread) {
          return await options.submitEphemeralThread(submitOptions);
        }
        return { threadId: submitOptions.threadId, response: "done" };
      },
      closeEphemeralContext: vi.fn(async (contextId) => ({
        closed: ephemeralContexts.delete(contextId),
      })),
      emitNotice: (text, revision = historyEntries.length + 1) => {
        emitDelta(createNoticeDelta(sessionId, revision, text));
      },
      emitSubagent: (event) => {
        emitDelta(createAgentDelta(sessionId, historyEntries.length + 1, event));
        if (event.type === "spawned") {
          subagentActivitiesByAgent[event.id] = { runRevision: 1, activities: [] };
        } else if (event.activity) {
          subagentActivitiesByAgent[event.id] = {
            runRevision: 1,
            activities: [event.activity],
          };
        }
        subagentActivitiesRevision += 1;
        const message = {
          version: SESSION_PROTOCOL_VERSION,
          type: "session.subagentActivities",
          sessionId,
          revision: subagentActivitiesRevision,
          changes: [
            {
              type: "agent.set",
              agentId: event.id,
              state: structuredClone(subagentActivitiesByAgent[event.id]),
            },
          ],
        };
        for (const handler of subagentActivitiesHandlers) {
          handler(message);
        }
      },
    };

    sessions.set(sessionId, hostedSession);
    return hostedSession;
  };

  const seededSession = options.precreate === false ? undefined : createHostedSession();
  const hostShutdown = vi.fn(() => {
    sessions.clear();
  });
  const releaseSession = vi.fn();
  const host = {
    async createSession() {
      return createHostedSession();
    },
    async observeSession(sessionId) {
      return sessions.get(sessionId);
    },
    releaseSession,
    async listSessions() {
      return [...sessions.values()].map((session) => ({
        sessionId: session.sessionId,
        lifecycle: session.isRunning ? "running" : "idle",
      }));
    },
    async shutdown() {
      hostShutdown();
    },
  };

  const connection = new TestSessionProtocolConnection({
    host,
    send: (message) => lines.push(message),
  });

  return {
    lines,
    connection,
    host,
    hostShutdown,
    releaseSession,
    seededSession,
    emitNotice: (text, revision) => seededSession?.emitNotice(text, revision),
    emitSubagent: (event) => seededSession?.emitSubagent(event),
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function deltaHasNotice(line, text) {
  return (
    line.type === "session.delta" &&
    line.changes.some(
      (change) => change.type === "notice" && change.item.notice?.presentation.title === text,
    )
  );
}

function deltaHasAgent(line, id) {
  return (
    line.type === "session.delta" &&
    line.changes.some(
      (change) =>
        change.agentId === id && (change.type === "agent.spawned" || change.type === "agent.idle"),
    )
  );
}

describe("SessionProtocolHandler", () => {
  it("releases redundant handles acquired by concurrent session lookups", async () => {
    const harness = createHarness();
    let started = 0;
    let markLookupsStarted;
    const lookupsStarted = new Promise((resolve) => {
      markLookupsStarted = resolve;
    });
    let releaseLookups;
    const lookupBlocker = new Promise((resolve) => {
      releaseLookups = resolve;
    });
    const observeSession = vi.fn(async (sessionId) => {
      started += 1;
      if (started === 2) markLookupsStarted();
      await lookupBlocker;
      return await harness.host.observeSession(sessionId);
    });
    const connection = new TestSessionProtocolConnection({
      host: { ...harness.host, observeSession },
      send: () => {},
    });

    const first = connection.handleRequest(
      request("snapshot-1", "session.snapshot", { sessionId: "session-1" }),
    );
    const second = connection.handleRequest(
      request("snapshot-2", "session.snapshot", { sessionId: "session-1" }),
    );
    await lookupsStarted;
    releaseLookups();
    await Promise.all([first, second]);

    expect(observeSession).toHaveBeenCalledTimes(2);
    expect(harness.releaseSession).toHaveBeenCalledTimes(1);

    await connection.close();
    expect(harness.releaseSession).toHaveBeenCalledTimes(2);
  });

  it("does not create ephemeral contexts after closing during session recovery", async () => {
    const harness = createHarness();
    let markObserveStarted;
    let releaseObserve;
    const observeStarted = new Promise((resolve) => {
      markObserveStarted = resolve;
    });
    const observeBlocker = new Promise((resolve) => {
      releaseObserve = resolve;
    });
    const lines = [];
    const connection = new TestSessionProtocolConnection({
      host: {
        ...harness.host,
        async observeSession(sessionId) {
          markObserveStarted();
          await observeBlocker;
          return await harness.host.observeSession(sessionId);
        },
        shutdown: vi.fn(async () => {}),
      },
      send: (message) => lines.push(message),
    });

    const create = connection.handleRequest(
      request("ephemeral-create", "session.ephemeral.create", {
        sessionId: "session-1",
        workingDirectory: "../review",
        instructions: "review this",
      }),
    );
    await observeStarted;

    await connection.close();
    releaseObserve();
    await create;

    expect(harness.seededSession.createEphemeralContext).not.toHaveBeenCalled();
    expect(harness.releaseSession).toHaveBeenCalledWith(harness.seededSession);
    expect(lines.some((line) => line.id === "ephemeral-create")).toBe(false);
  });

  it("creates, uses, and closes ephemeral contexts during an active main turn", async () => {
    const submissions = [];
    const harness = createHarness({
      submitEphemeralThread: async (options) => {
        submissions.push(options);
        return { threadId: options.threadId, response: "done" };
      },
    });
    await harness.connection.handleRequest(
      request("submit", "session.send", {
        mode: "steer",
        sessionId: "session-1",
        text: "keep the main turn active",
      }),
    );

    await harness.connection.handleRequest(
      request("ephemeral-create", "session.ephemeral.create", {
        sessionId: "session-1",
        workingDirectory: "../review",
        instructions: "review this",
        reasoning: "high",
      }),
    );
    await harness.connection.handleRequest(
      request("ephemeral-submit", "session.ephemeral.submit", {
        sessionId: "session-1",
        contextId: "context-1",
        threadId: "thread-1",
        message: "review",
        reasoning: "low",
      }),
    );
    await harness.connection.handleRequest(
      request("ephemeral-close", "session.ephemeral.close", {
        sessionId: "session-1",
        contextId: "context-1",
      }),
    );

    expect(harness.seededSession.isRunning).toBe(true);
    expect(harness.seededSession.createEphemeralContext).toHaveBeenCalledWith({
      workingDirectory: "../review",
      instructions: "review this",
      reasoning: "high",
    });
    expect(submissions).toEqual([
      {
        contextId: "context-1",
        threadId: "thread-1",
        message: "review",
        reasoning: "low",
      },
    ]);
    expect(harness.lines.find((line) => line.id === "ephemeral-create")).toEqual(
      expect.objectContaining({ ok: true, result: { contextId: "context-1" } }),
    );
    expect(harness.lines.find((line) => line.id === "ephemeral-submit")).toEqual(
      expect.objectContaining({
        ok: true,
        result: { threadId: "thread-1", response: "done" },
      }),
    );
    expect(harness.lines.find((line) => line.id === "ephemeral-close")).toEqual(
      expect.objectContaining({ ok: true, result: { closed: true } }),
    );
  });

  it("acknowledges sends while the agent runs and forwards subsequent worker events", async () => {
    const harness = createHarness();
    for (const mode of ["steer", "queue", "record"]) {
      const input = { mode, text: "review", clientKey: mode };
      await harness.connection.handleRequest(
        request(mode, "session.send", { sessionId: "session-1", ...input }),
      );
      expect(harness.seededSession.send).toHaveBeenCalledWith(input);
      expect(harness.lines.find((line) => line.id === mode)).toMatchObject({
        ok: true,
        result: { messageId: expect.any(String) },
      });
    }
    expect(harness.seededSession.isRunning).toBe(true);
    harness.emitSubagent({ type: "spawned", id: "agent-1", title: "research" });
    expect(harness.lines.some((line) => deltaHasAgent(line, "agent-1"))).toBe(true);
    expect(harness.lines.some((line) => line.type === "session.subagentActivities")).toBe(true);
  });

  it("broadcasts session updates across handlers and stops after detach", async () => {
    const harness = createHarness();
    const observerLines = [];
    const observer = new TestSessionProtocolConnection({
      host: harness.host,
      send: (message) => observerLines.push(message),
    });

    await observer.handleRequest(request("attach", "session.observe", { sessionId: "session-1" }));
    await harness.connection.handleRequest(
      request("reasoning", "session.setReasoning", {
        sessionId: "session-1",
        reasoning: "high",
      }),
    );

    await waitFor(() =>
      observerLines.some(
        (line) =>
          line.type === "session.delta" &&
          line.sessionId === "session-1" &&
          line.cause?.type === "configuration",
      ),
    );
    expect(observerLines.find((line) => line.type === "session.delta")).toEqual(
      expect.objectContaining({
        sessionId: "session-1",
        toRevision: expect.any(Number),
        cause: { type: "configuration" },
        changes: expect.any(Array),
      }),
    );

    await observer.handleRequest(
      request("detach", "session.unobserve", { sessionId: "session-1" }),
    );
    expect(observerLines.find((line) => line.type === "response" && line.id === "detach")).toEqual(
      expect.objectContaining({
        ok: true,
        result: { unobserved: true },
      }),
    );
    const updateCountAfterDetach = observerLines.filter(
      (line) => line.type === "session.delta",
    ).length;

    await harness.connection.handleRequest(
      request("reasoning-again", "session.setReasoning", {
        sessionId: "session-1",
        reasoning: "low",
      }),
    );
    await Promise.resolve();

    expect(observerLines.filter((line) => line.type === "session.delta")).toHaveLength(
      updateCountAfterDetach,
    );

    await observer.close();
  });

  it("buffers initial observed deltas until after the observe snapshot response", async () => {
    let harness;
    harness = createHarness({
      snapshotDelays: [
        async () => {
          harness.emitNotice("during observe snapshot", 1);
        },
      ],
    });
    const observerLines = [];
    const observer = new TestSessionProtocolConnection({
      host: harness.host,
      send: (message) => observerLines.push(message),
    });

    await observer.handleRequest(request("attach", "session.observe", { sessionId: "session-1" }));

    const responseIndex = observerLines.findIndex(
      (line) => line.type === "response" && line.id === "attach",
    );
    const deltaIndex = observerLines.findIndex((line) =>
      deltaHasNotice(line, "during observe snapshot"),
    );
    expect(responseIndex).toBeGreaterThanOrEqual(0);
    expect(deltaIndex).toBeGreaterThan(responseIndex);
    expect(observerLines[responseIndex].result).toEqual(
      expect.objectContaining({
        snapshot: expect.objectContaining({
          sessionId: "session-1",
          revision: 1,
        }),
      }),
    );
    expect(observerLines[deltaIndex]).toEqual(
      expect.objectContaining({
        fromRevision: 1,
        toRevision: 2,
      }),
    );

    await observer.close();
  });

  it("buffers deltas while a repeated observe snapshot is pending", async () => {
    let harness;
    harness = createHarness({
      snapshotDelays: [
        0,
        async () => {
          harness.emitNotice("during repeated observe snapshot", 1);
        },
      ],
    });
    const observerLines = [];
    const observer = new TestSessionProtocolConnection({
      host: harness.host,
      send: (message) => observerLines.push(message),
    });

    await observer.handleRequest(
      request("attach-1", "session.observe", { sessionId: "session-1" }),
    );
    observerLines.splice(0);
    await observer.handleRequest(
      request("attach-2", "session.observe", { sessionId: "session-1" }),
    );

    const responseIndex = observerLines.findIndex(
      (line) => line.type === "response" && line.id === "attach-2",
    );
    const deltaIndex = observerLines.findIndex((line) =>
      deltaHasNotice(line, "during repeated observe snapshot"),
    );
    expect(responseIndex).toBeGreaterThanOrEqual(0);
    expect(deltaIndex).toBeGreaterThanOrEqual(0);
    expect(deltaIndex).toBeGreaterThan(responseIndex);

    await observer.close();
  });

  it("does not keep forwarding deltas after an observe snapshot failure", async () => {
    const harness = createHarness({
      snapshotDelays: [
        async () => {
          throw new Error("snapshot unavailable");
        },
      ],
    });
    const observerLines = [];
    const observer = new TestSessionProtocolConnection({
      host: harness.host,
      send: (message) => observerLines.push(message),
    });

    await observer.handleRequest(request("attach", "session.observe", { sessionId: "session-1" }));
    expect(observerLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "response",
          id: "attach",
          ok: false,
        }),
      ]),
    );

    harness.emitNotice("after failed observe", 1);
    await Promise.resolve();

    expect(observerLines.some((line) => deltaHasNotice(line, "after failed observe"))).toBe(false);
    await observer.close();
  });

  it("preserves a successful observer when an overlapping observe fails", async () => {
    let markSnapshotStarted;
    const snapshotStarted = new Promise((resolve) => {
      markSnapshotStarted = resolve;
    });
    let releaseSnapshot;
    const snapshotBlocker = new Promise((resolve) => {
      releaseSnapshot = resolve;
    });
    const harness = createHarness({
      snapshotDelays: [
        async () => {
          markSnapshotStarted();
          await snapshotBlocker;
          throw new Error("snapshot unavailable");
        },
        0,
      ],
    });
    const observerLines = [];
    const observer = new TestSessionProtocolConnection({
      host: harness.host,
      send: (message) => observerLines.push(message),
    });

    const failed = observer.handleRequest(
      request("attach-failed", "session.observe", { sessionId: "session-1" }),
    );
    await snapshotStarted;
    const succeeded = observer.handleRequest(
      request("attach-succeeded", "session.observe", { sessionId: "session-1" }),
    );
    releaseSnapshot();
    await Promise.all([failed, succeeded]);

    expect(observerLines.find((line) => line.id === "attach-failed")).toEqual(
      expect.objectContaining({ ok: false }),
    );
    expect(observerLines.find((line) => line.id === "attach-succeeded")).toEqual(
      expect.objectContaining({ ok: true }),
    );

    harness.emitNotice("after overlapping observe", 1);
    expect(observerLines.some((line) => deltaHasNotice(line, "after overlapping observe"))).toBe(
      true,
    );

    await observer.close();
  });

  it("continues forwarding deltas after a repeated observe snapshot failure", async () => {
    let harness;
    harness = createHarness({
      snapshotDelays: [
        0,
        async () => {
          harness.emitNotice("during failed repeated observe", 1);
          throw new Error("snapshot unavailable");
        },
      ],
    });
    const observerLines = [];
    const observer = new TestSessionProtocolConnection({
      host: harness.host,
      send: (message) => observerLines.push(message),
    });

    await observer.handleRequest(
      request("attach-1", "session.observe", { sessionId: "session-1" }),
    );
    observerLines.splice(0);
    await observer.handleRequest(
      request("attach-2", "session.observe", { sessionId: "session-1" }),
    );

    expect(observerLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "response",
          id: "attach-2",
          ok: false,
        }),
      ]),
    );
    expect(
      observerLines.some((line) => deltaHasNotice(line, "during failed repeated observe")),
    ).toBe(true);

    await observer.close();
  });

  it("waits for interrupted work before shutting down the host", async () => {
    const harness = createHarness();
    await harness.connection.handleRequest(
      request("send", "session.send", { sessionId: "session-1", mode: "steer", text: "task" }),
    );
    const gate = Promise.withResolvers();
    harness.seededSession.waitForActiveWork.mockImplementation(() => gate.promise);
    const closing = harness.connection.close();
    await Promise.resolve();
    expect(harness.seededSession.interruptActiveWork).toHaveBeenCalled();
    expect(harness.hostShutdown).not.toHaveBeenCalled();
    gate.resolve();
    await closing;
    expect(harness.hostShutdown).toHaveBeenCalledTimes(1);
  });

  it("interrupts a subagent run without interrupting an active foreground turn", async () => {
    const harness = createHarness();

    await harness.connection.handleRequest(
      request("submit-1", "session.send", {
        mode: "steer",
        sessionId: "session-1",
        text: "keep this turn running",
      }),
    );

    await harness.connection.handleRequest(
      request("interrupt-subagent-1", "session.interruptSubagent", {
        sessionId: "session-1",
        subagentId: "agent-1",
      }),
    );

    expect(harness.seededSession.isRunning).toBe(true);
    expect(harness.seededSession.interruptSubagent).toHaveBeenCalledWith("agent-1");
    expect(
      harness.lines.find((line) => line.type === "response" && line.id === "interrupt-subagent-1"),
    ).toMatchObject({ ok: true, result: { found: true } });
  });

  it("reports host-wide exec id collisions as busy", async () => {
    const harness = createHarness({
      exec: ({ execId }) => {
        throw new SessionExecBusyError(execId);
      },
    });

    await harness.connection.handleRequest(
      request("exec", "session.exec", {
        sessionId: "session-1",
        execId: "shared-exec",
        command: "pwd",
      }),
    );

    expect(harness.lines.find((line) => line.id === "exec")).toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: SESSION_PROTOCOL_ERROR_CODES.busy,
          message: "execution 'shared-exec' is already active",
        }),
      }),
    );
  });

  it("cancels one exec without interrupting concurrent session work", async () => {
    const releases = new Map();
    const harness = createHarness({
      exec: ({ command, signal }) =>
        new Promise((resolve) => {
          const finish = () => resolve(createProtocolExecResult({ command }));
          releases.set(command, finish);
          signal.addEventListener("abort", finish, { once: true });
        }),
    });

    const first = harness.connection.handleRequest(
      request("exec-first", "session.exec", {
        sessionId: "session-1",
        execId: "exec-first",
        command: "first",
      }),
    );
    const second = harness.connection.handleRequest(
      request("exec-second", "session.exec", {
        sessionId: "session-1",
        execId: "exec-second",
        command: "second",
      }),
    );
    await waitFor(() => releases.size === 2);

    await harness.connection.handleRequest(
      request("cancel-first", "session.cancelExec", {
        sessionId: "session-1",
        execId: "exec-first",
      }),
    );
    await first;

    expect(harness.lines.find((line) => line.id === "exec-first")).toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: SESSION_PROTOCOL_ERROR_CODES.cancelled }),
      }),
    );
    expect(harness.lines.find((line) => line.id === "cancel-first")).toEqual(
      expect.objectContaining({ ok: true, result: { cancelled: true } }),
    );
    expect(harness.lines.some((line) => line.id === "exec-second")).toBe(false);

    releases.get("second")();
    await second;
    expect(harness.lines.find((line) => line.id === "exec-second")).toEqual(
      expect.objectContaining({ ok: true }),
    );
  });

  it("interrupts manual compaction while it holds the mutation queue", async () => {
    let compactSignal;
    const harness = createHarness({
      compact: ({ signal }) =>
        new Promise((_resolve, reject) => {
          compactSignal = signal;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    const compact = harness.connection.handleRequest(
      request("compact", "session.compact", {
        sessionId: "session-1",
      }),
    );
    await waitFor(() => compactSignal);

    const interrupt = harness.connection.handleRequest(
      request("interrupt-compact", "session.interrupt", { sessionId: "session-1" }),
    );
    await waitFor(() => compactSignal.aborted);
    await Promise.all([compact, interrupt]);

    expect(harness.lines.find((line) => line.id === "compact")).toEqual(
      expect.objectContaining({ ok: false }),
    );
    expect(harness.lines.find((line) => line.id === "interrupt-compact")).toEqual(
      expect.objectContaining({
        ok: true,
        result: { interrupted: true, cancelled: [] },
      }),
    );

    await harness.connection.handleRequest(
      request("snapshot-after-compact", "session.snapshot", { sessionId: "session-1" }),
    );
    expect(harness.lines.find((line) => line.id === "snapshot-after-compact")).toEqual(
      expect.objectContaining({ ok: true }),
    );
  });
});
