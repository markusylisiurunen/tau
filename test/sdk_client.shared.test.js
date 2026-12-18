import { describe, expect, it, vi } from "vitest";
import {
  mainAgent,
  SESSION_PROTOCOL_METHODS,
  SESSION_PROTOCOL_VERSION,
} from "../dist/protocol/session_protocol.js";
import {
  createTauSdkClientFromTransport,
  TauSessionClientError,
  TauTransportError,
} from "../dist/sdk/index.js";
import {
  createProtocolBootstrap,
  createProtocolExecResult,
  createProtocolImage,
  createProtocolSnapshot,
} from "./helpers/session_protocol_fixtures.js";

function createReadyMessage() {
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "ready",
    methods: [...SESSION_PROTOCOL_METHODS],
  };
}

const bootstrap = createProtocolBootstrap();

function describeClientTool(toolName, subject = toolName) {
  return { subject };
}

const localCreateInput = {
  executionEnvironment: { kind: "local", cwd: "/repo" },
  attributes: { source: "test" },
};

function createSnapshot(sessionId) {
  return createProtocolSnapshot({
    sessionId,
    bootstrap,
  });
}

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
          id: `notice-${revision}`,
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

class FakeSessionProtocolTransport {
  constructor() {
    this.ready = createReadyMessage();
    this.connect = vi.fn(async (initializeParams, timeoutMs) => {
      this.initializeParams = initializeParams;
      this.connectTimeoutMs = timeoutMs;
    });
    this.request = vi.fn(async (method, params) => {
      this.requests.push({ method, params });
      const overrideResult = await this.onRequest?.(method, params);
      if (overrideResult !== undefined) {
        return overrideResult;
      }
      switch (method) {
        case "session.create":
          return { sessionId: "session-2" };
        case "session.observe":
          return createObserveResult(params.sessionId);
        case "session.snapshot":
          return createSnapshot(params.sessionId);
        case "session.setReasoning":
          return {
            revision: 2,
            settings: {
              personaId: bootstrap.persona.id,
              reasoning: params.reasoning,
            },
          };
        case "session.resolvePrompt":
          return { promptId: params.promptId, text: `prompt body for ${params.promptId}` };
        case "session.ephemeral.create":
          return { contextId: "ephemeral-1" };
        case "session.ephemeral.submit":
          return { threadId: params.threadId, response: "reviewed" };
        case "session.ephemeral.close":
          return { closed: true };
        case "session.reload":
          return { revision: 4, warnings: [], counts: { personas: 1, prompts: 1, skills: 0 } };
        case "session.compact":
          return { revision: 2 };
        case "session.interruptSubagent":
          return { found: params.subagentId === "subagent-1" };
        case "session.list":
          return { sessions: [{ sessionId: "session-1", lifecycle: "idle" }] };
        case "session.send":
          return { messageId: "entry-1" };
        case "session.cancelPendingMessages":
          return { cancelled: [] };
        case "session.retry":
          return {};
        case "session.exec":
          return createProtocolExecResult({ output: "raw output" });
        case "session.cancelExec":
          return { cancelled: true };
        case "session.sample":
          return {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "sampled" }],
              api: "openai-responses",
              provider: "openai",
              model: "gpt-6.2-sol",
              stopReason: "stop",
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: 1,
            },
          };
        case "session.interrupt":
          return { interrupted: true, cancelled: [] };
        case "session.unobserve":
          return { unobserved: true };
        case "session.clientTool.ack":
        case "session.clientTool.result":
          return { accepted: true };
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });
    this.close = vi.fn(async () => {
      this.closed = true;
    });
  }

  requests = [];
  listeners = new Set();
  subagentActivitiesListeners = new Set();
  clientToolListeners = new Set();
  failureListeners = new Set();
  initializeParams;
  connectTimeoutMs;
  closed = false;
  onRequest;

  onDelta(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onEphemeral() {
    return () => {};
  }

  onSubagentActivities(listener) {
    this.subagentActivitiesListeners.add(listener);
    return () => {
      this.subagentActivitiesListeners.delete(listener);
    };
  }

  onClientTool(listener) {
    this.clientToolListeners.add(listener);
    return () => {
      this.clientToolListeners.delete(listener);
    };
  }

  onFailure(listener) {
    this.failureListeners.add(listener);
    return () => {
      this.failureListeners.delete(listener);
    };
  }

  emitDelta(delta) {
    for (const listener of this.listeners) {
      listener(delta);
    }
  }

  emitSubagentActivities(message) {
    for (const listener of this.subagentActivitiesListeners) {
      listener(message);
    }
  }

  emitClientTool(message) {
    for (const listener of this.clientToolListeners) {
      listener(message);
    }
  }

  emitFailure(error) {
    for (const listener of this.failureListeners) {
      listener(error);
    }
  }
}

function createSubagentActivitiesMessage(sessionId, revision, changes) {
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "session.subagentActivities",
    sessionId,
    revision,
    changes,
  };
}

function createObserveResult(sessionId, snapshot = createSnapshot(sessionId)) {
  return {
    snapshot,
    subagentActivities: { revision: 1, agents: {} },
  };
}

async function waitForFakeRequest(transport, predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const request = transport.requests.find(predicate);
    if (request) {
      return request;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for fake transport request");
}

describe("sdk_client", () => {
  it("creates the same sdk session facade from an arbitrary session protocol transport", async () => {
    const transport = new FakeSessionProtocolTransport();
    const client = await createTauSdkClientFromTransport(transport, {
      connectTimeoutMs: 42,
      initialize: { client: { name: " custom-client ", version: " 2 " } },
    });

    expect(transport.connect).toHaveBeenCalledTimes(1);
    expect(transport.initializeParams).toEqual({
      client: { name: " custom-client ", version: " 2 " },
    });
    expect(transport.connectTimeoutMs).toBe(42);

    const readySession = await client.sessions.observe("session-1");
    expect(readySession.subagentActivities).toEqual({ revision: 1, agents: {} });
    const subagentActivityMessages = [];
    readySession.onSubagentActivities((message) => subagentActivityMessages.push(message));
    const agentState = {
      runRevision: 1,
      activities: [{ type: "assistant", text: "working" }],
    };
    const agentSet = { type: "agent.set", agentId: "agent-1", state: agentState };
    transport.emitSubagentActivities(createSubagentActivitiesMessage("session-1", 2, [agentSet]));
    expect(readySession.subagentActivities).toEqual({
      revision: 2,
      agents: { "agent-1": agentState },
    });
    expect(subagentActivityMessages).toEqual([
      { revision: 1, agents: {} },
      readySession.subagentActivities,
    ]);

    transport.emitSubagentActivities(
      createSubagentActivitiesMessage("session-1", 3, [
        { type: "agent.remove", agentId: "agent-1" },
      ]),
    );
    expect(readySession.subagentActivities).toEqual({ revision: 3, agents: {} });

    await expect(readySession.send("hello", { clientKey: "entry-custom" })).resolves.toEqual({
      messageId: "entry-1",
    });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.send",
      params: { sessionId: "session-1", text: "hello", clientKey: "entry-custom", mode: "steer" },
    });
    for (const mode of ["queue", "record"]) {
      await readySession.send("message", { mode });
      expect(transport.requests.at(-1)).toEqual({
        method: "session.send",
        params: { sessionId: "session-1", text: "message", mode },
      });
    }

    await expect(readySession.cancelPendingMessages()).resolves.toEqual({ cancelled: [] });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.cancelPendingMessages",
      params: { sessionId: "session-1" },
    });

    await expect(readySession.retry()).resolves.toEqual({});
    expect(transport.requests.at(-1)).toEqual({
      method: "session.retry",
      params: { sessionId: "session-1" },
    });

    await expect(readySession.exec("pwd")).resolves.toEqual(
      createProtocolExecResult({ output: "raw output" }),
    );
    expect(transport.requests.at(-1)).toEqual({
      method: "session.exec",
      params: {
        sessionId: "session-1",
        execId: expect.any(String),
        command: "pwd",
      },
    });

    await expect(
      readySession.exec("git diff", {
        args: ["one", "two"],
        env: { GIT_OPTIONAL_LOCKS: "0" },
        stdin: Buffer.from("input"),
        cwd: "/repo",
        timeoutMs: 30000,
        maxCaptureBytes: 2 * 1024 * 1024,
      }),
    ).resolves.toEqual(createProtocolExecResult({ output: "raw output" }));
    expect(transport.requests.at(-1)).toEqual({
      method: "session.exec",
      params: {
        sessionId: "session-1",
        execId: expect.any(String),
        command: "git diff",
        args: ["one", "two"],
        env: { GIT_OPTIONAL_LOCKS: "0" },
        stdinBase64: Buffer.from("input").toString("base64"),
        cwd: "/repo",
        timeoutMs: 30000,
        maxCaptureBytes: 2 * 1024 * 1024,
      },
    });

    await expect(readySession.setReasoning("high")).resolves.toEqual(
      expect.objectContaining({
        settings: expect.objectContaining({ reasoning: "high" }),
      }),
    );
    expect(transport.requests.at(-1)).toEqual({
      method: "session.setReasoning",
      params: { sessionId: "session-1", reasoning: "high" },
    });

    await expect(readySession.resolvePrompt("fix")).resolves.toEqual({
      promptId: "fix",
      text: "prompt body for fix",
    });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.resolvePrompt",
      params: { sessionId: "session-1", promptId: "fix" },
    });

    await expect(readySession.compact()).resolves.toEqual({ revision: 2 });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.compact",
      params: {
        sessionId: "session-1",
      },
    });

    await expect(readySession.interruptSubagent("subagent-1")).resolves.toEqual({ found: true });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.interruptSubagent",
      params: { sessionId: "session-1", subagentId: "subagent-1" },
    });

    await expect(
      readySession.createEphemeralContext({
        workingDirectory: "../review",
        instructions: "review this",
        reasoning: "high",
      }),
    ).resolves.toEqual({ contextId: "ephemeral-1" });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.ephemeral.create",
      params: {
        sessionId: "session-1",
        workingDirectory: "../review",
        instructions: "review this",
        reasoning: "high",
      },
    });

    await expect(
      readySession.submitEphemeralThread({
        contextId: "ephemeral-1",
        threadId: "fork-1",
        forkFromThreadId: "source-1",
        message: "review this",
        reasoning: "minimal",
      }),
    ).resolves.toEqual({ threadId: "fork-1", response: "reviewed" });
    expect(transport.requests.at(-1)).toEqual({
      method: "session.ephemeral.submit",
      params: {
        sessionId: "session-1",
        contextId: "ephemeral-1",
        threadId: "fork-1",
        forkFromThreadId: "source-1",
        message: "review this",
        reasoning: "minimal",
      },
    });

    expect(await client.sessions.observe(readySession.id)).toBe(readySession);
    await expect(readySession.unobserve()).resolves.toEqual({ unobserved: true });
    expect(() => readySession.state).toThrow(TauSessionClientError);
    expect(transport.listeners.size).toBe(0);
    await client.close();
  });

  it("applies updates racing observation and gives each subscriber only the current state and future changes", async () => {
    const transport = new FakeSessionProtocolTransport();
    const client = await createTauSdkClientFromTransport(transport);
    const id = "session-1";
    const activity = { runRevision: 1, activities: [{ type: "assistant", text: "working" }] };
    transport.onRequest = (method) => {
      if (method === "session.observe") {
        transport.emitDelta(createNoticeDelta(id, 1, "early"));
        transport.emitSubagentActivities(
          createSubagentActivitiesMessage(id, 2, [
            { type: "agent.set", agentId: "worker", state: activity },
          ]),
        );
      }
    };
    const session = await client.sessions.observe(id);
    expect(session.subagentActivities.agents.worker).toEqual(activity);
    const first = session.state;
    expect(first.revision).toBe(2);
    const changes = vi.fn();
    const stop = session.subscribe(changes);
    transport.emitDelta(createNoticeDelta("other", 2, "unrelated"));
    transport.emitDelta(createNoticeDelta(id, 1, "stale"));
    transport.emitDelta(createNoticeDelta(id, 2, "new"));
    expect(changes.mock.calls).toEqual([
      [first, null],
      [session.state, { previous: first, cause: { type: "notice" } }],
    ]);
    expect(mainAgent(first).timeline.items).toHaveLength(1);
    stop();
    for (let revision = 3; revision < 100; revision++)
      transport.emitDelta(createNoticeDelta(id, revision, "more"));
    const late = vi.fn();
    session.subscribe(late);
    expect(late).toHaveBeenCalledExactlyOnceWith(session.state, null);
    expect(session.state.revision).toBe(100);
    expect(transport.requests.map((request) => request.method)).toEqual(["session.observe"]);
    await client.close();
    expect(transport.listeners.size).toBe(0);
  });

  it("cancels only the in-flight exec whose abort signal fires", async () => {
    const transport = new FakeSessionProtocolTransport();
    let finishExec;
    transport.onRequest = async (method) => {
      if (method === "session.exec") {
        return await new Promise((resolve) => {
          finishExec = resolve;
        });
      }
      if (method === "session.cancelExec") {
        finishExec(createProtocolExecResult({ output: "cancelled", aborted: true }));
        return { cancelled: true };
      }
      return undefined;
    };
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe("session-1");
    const abortController = new AbortController();

    const execution = session.exec("sleep 60", { signal: abortController.signal });
    await vi.waitFor(() => {
      expect(transport.requests).toContainEqual({
        method: "session.exec",
        params: {
          sessionId: "session-1",
          execId: expect.any(String),
          command: "sleep 60",
        },
      });
    });
    const execId = transport.requests.find((request) => request.method === "session.exec").params
      .execId;
    abortController.abort();

    await expect(execution).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(transport.requests).toContainEqual({
        method: "session.cancelExec",
        params: { sessionId: "session-1", execId },
      });
    });
    expect(transport.requests.some((request) => request.method === "session.interrupt")).toBe(
      false,
    );
    await client.close();
  });

  it("consumes failures from abort-triggered targeted cancellation", async () => {
    const transport = new FakeSessionProtocolTransport();
    let finishExec;
    transport.onRequest = async (method) => {
      if (method === "session.exec") {
        return await new Promise((resolve) => {
          finishExec = resolve;
        });
      }
      if (method === "session.cancelExec") {
        throw new Error("transport closed");
      }
      return undefined;
    };
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe("session-1");
    const abortController = new AbortController();

    const execution = session.exec("sleep 60", { signal: abortController.signal });
    await vi.waitFor(() => {
      expect(transport.requests).toContainEqual({
        method: "session.exec",
        params: {
          sessionId: "session-1",
          execId: expect.any(String),
          command: "sleep 60",
        },
      });
    });
    abortController.abort();
    await expect(execution).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(transport.requests.some((request) => request.method === "session.cancelExec")).toBe(
        true,
      );
    });
    finishExec(createProtocolExecResult({ output: "finished" }));
    await client.close();
  });

  it("waits for the main agent locally and rejects on detach or transport loss", async () => {
    const transport = new FakeSessionProtocolTransport();
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe("session-1");
    await expect(session.waitForIdle()).resolves.toBeNull();
    const publish = (change) => {
      const delta = createNoticeDelta(session.id, session.state.revision, "");
      delta.changes = [{ agentId: session.id, ...change }];
      transport.emitDelta(delta);
    };
    publish({ type: "agent.started" });
    const waiting = [session.waitForIdle(), session.waitForIdle()];
    const reason = { status: "blocked", message: "compaction failed" };
    publish({ type: "agent.idle", reason });
    publish({ type: "agent.started" });
    expect(await Promise.all(waiting)).toEqual([reason, reason]);
    const detached = expect(session.waitForIdle()).rejects.toBeInstanceOf(TauSessionClientError);
    await session.unobserve();
    await detached;
    transport.onRequest = (method) =>
      method === "session.observe"
        ? createObserveResult(session.id, createProtocolSnapshot({ lifecycle: "running" }))
        : undefined;
    const other = await client.sessions.observe(session.id);
    const lost = expect(other.waitForIdle()).rejects.toBeInstanceOf(TauTransportError);
    transport.emitFailure(new TauTransportError("disconnected"));
    await lost;
    expect(transport.requests.map((request) => request.method)).toEqual([
      "session.observe",
      "session.unobserve",
      "session.observe",
    ]);
    await client.close();
  });

  it("repairs a revision gap once for subscribers and idle waiters, including changes racing the snapshot", async () => {
    const transport = new FakeSessionProtocolTransport();
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe("session-1");
    const repair = Promise.withResolvers();
    transport.onRequest = (method) => (method === "session.snapshot" ? repair.promise : undefined);
    const listener = vi.fn();
    session.subscribe(listener);
    const before = session.state;
    transport.emitDelta(createNoticeDelta(session.id, 5, "gap"));
    const idle = session.waitForIdle();
    transport.emitDelta(createNoticeDelta(session.id, 6, "concurrent"));
    const done = createNoticeDelta(session.id, 7, "");
    const reason = { status: "interrupted" };
    done.changes = [{ type: "agent.idle", agentId: session.id, reason }];
    transport.emitDelta(done);
    repair.resolve(createProtocolSnapshot({ revision: 6, lifecycle: "running" }));
    expect(await idle).toEqual(reason);
    expect(session.state.revision).toBe(8);
    expect(mainAgent(session.state).timeline.items.at(-1).id).toBe("notice-6");
    expect(listener.mock.calls).toEqual([
      [before, null],
      [session.state, { previous: before, cause: { type: "resync" } }],
    ]);
    expect(transport.requests.map((request) => request.method)).toEqual([
      "session.observe",
      "session.snapshot",
    ]);
    await client.close();
  });

  it("ends the observation instead of reporting a stale idle state if repair fails", async () => {
    const transport = new FakeSessionProtocolTransport();
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe("session-1");
    const failed = vi.fn();
    session.subscribe(vi.fn(), failed);
    transport.emitDelta(createNoticeDelta(session.id, 5, "gap"));
    await expect(session.waitForIdle()).rejects.toBeInstanceOf(TauSessionClientError);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(transport.listeners.size).toBe(0);
    await client.close();
  });

  it.each([60_000, null])(
    "advertises and executes client-provided tools with timeout %s",
    async (timeout) => {
      const transport = new FakeSessionProtocolTransport();
      const describeTool = vi.fn((args, context) => {
        expect(context).toMatchObject({
          sessionId: "session-1",
          agentId: "agent-1",
          callId: "call-1",
        });
        expect(context).not.toHaveProperty("executionEnvironment");
        return describeClientTool("local_picker", args.choice ?? "local_picker");
      });
      const execute = vi.fn(async (args, context) => {
        expect(args).toEqual({ choice: "a" });
        expect(context).toMatchObject({
          sessionId: "session-1",
          agentId: "agent-1",
          callId: "call-1",
        });
        expect(context.signal.aborted).toBe(false);
        const execution = await context.executionEnvironment.exec("printf workspace", {
          cwd: "/repo",
        });
        return {
          content: [
            { type: "text", text: `picked a from ${execution.output}` },
            createProtocolImage(),
            { type: "text", text: "after" },
          ],
          presentation: describeClientTool("local_picker", "picked a"),
        };
      });
      const client = await createTauSdkClientFromTransport(transport, {
        clientTools: [
          {
            schema: {
              name: "local_picker",
              description: "Pick a local item.",
              parameters: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
              executionTimeoutMs: timeout,
            },
            describe: describeTool,
            execute,
          },
        ],
      });

      expect(transport.initializeParams).toEqual({
        client: {
          name: "tau-sdk",
          version: "1",
          tools: [
            {
              name: "local_picker",
              description: "Pick a local item.",
              parameters: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
              executionTimeoutMs: timeout,
            },
          ],
        },
      });

      transport.emitClientTool({
        version: SESSION_PROTOCOL_VERSION,
        type: "session.clientTool.call",
        sessionId: "session-1",
        agentId: "agent-1",
        callId: "call-1",
        toolName: "local_picker",
        arguments: { choice: "a" },
        ackDeadlineMs: 5000,
        executionDeadlineMs: timeout,
      });

      await waitForFakeRequest(
        transport,
        (request) =>
          request.method === "session.clientTool.result" && request.params.callId === "call-1",
      );
      expect(describeTool).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(transport.requests).toEqual([
        {
          method: "session.clientTool.ack",
          params: {
            sessionId: "session-1",
            callId: "call-1",
            presentation: describeClientTool("local_picker", "a"),
          },
        },
        {
          method: "session.exec",
          params: {
            sessionId: "session-1",
            execId: expect.any(String),
            command: "printf workspace",
            cwd: "/repo",
          },
        },
        {
          method: "session.clientTool.result",
          params: {
            sessionId: "session-1",
            callId: "call-1",
            ok: true,
            content: [
              { type: "text", text: "picked a from raw output" },
              createProtocolImage(),
              { type: "text", text: "after" },
            ],
            presentation: describeClientTool("local_picker", "picked a"),
          },
        },
      ]);

      await client.close();
    },
  );

  it("reports structured client tool failures with terminal presentation", async () => {
    const transport = new FakeSessionProtocolTransport();
    const client = await createTauSdkClientFromTransport(transport, {
      clientTools: [
        {
          schema: {
            name: "local_picker",
            description: "Pick a local item.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
          execute: () => ({
            ok: false,
            error: "nothing selected",
            presentation: { details: [{ text: "No local choices", tone: "removed" }] },
          }),
        },
      ],
    });

    transport.emitClientTool({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.clientTool.call",
      sessionId: "session-1",
      agentId: "agent-1",
      callId: "call-1",
      toolName: "local_picker",
      arguments: {},
      ackDeadlineMs: 5000,
      executionDeadlineMs: 60_000,
    });

    await waitForFakeRequest(
      transport,
      (request) => request.method === "session.clientTool.result",
    );
    expect(transport.requests).toEqual([
      {
        method: "session.clientTool.ack",
        params: { sessionId: "session-1", callId: "call-1" },
      },
      {
        method: "session.clientTool.result",
        params: {
          sessionId: "session-1",
          callId: "call-1",
          ok: false,
          error: "nothing selected",
          presentation: { details: [{ text: "No local choices", tone: "removed" }] },
        },
      },
    ]);

    await client.close();
  });

  it("cancels execution-environment commands with their client tool", async () => {
    const transport = new FakeSessionProtocolTransport();
    transport.onRequest = async (method) => {
      if (method === "session.exec") {
        return await new Promise(() => {});
      }
      return undefined;
    };
    const client = await createTauSdkClientFromTransport(transport, {
      clientTools: [
        {
          schema: {
            name: "workspace_wait",
            description: "Wait in the workspace.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
          execute: (_args, context) => context.executionEnvironment.exec("sleep 60"),
        },
      ],
    });

    transport.emitClientTool({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.clientTool.call",
      sessionId: "session-1",
      agentId: "agent-1",
      callId: "call-1",
      toolName: "workspace_wait",
      arguments: {},
      ackDeadlineMs: 5000,
      executionDeadlineMs: 60_000,
    });
    await waitForFakeRequest(transport, (request) => request.method === "session.exec");
    expect(transport.requests[0]).toEqual({
      method: "session.clientTool.ack",
      params: { sessionId: "session-1", callId: "call-1" },
    });
    const execId = transport.requests.find((request) => request.method === "session.exec").params
      .execId;

    transport.emitClientTool({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.clientTool.cancel",
      sessionId: "session-1",
      callId: "call-1",
      reason: "aborted",
    });
    await waitForFakeRequest(
      transport,
      (request) => request.method === "session.cancelExec" && request.params.execId === execId,
    );
    expect(
      transport.requests.some((request) => request.method === "session.clientTool.result"),
    ).toBe(false);

    await client.close();
  });

  it("aborts and awaits active client tools before closing", async () => {
    const transport = new FakeSessionProtocolTransport();
    let toolSignal;
    let finishTool;
    const execute = vi.fn(
      (_args, context) =>
        new Promise((resolve) => {
          toolSignal = context.signal;
          finishTool = () => resolve({ content: "cancelled" });
        }),
    );
    const client = await createTauSdkClientFromTransport(transport, {
      clientTools: [
        {
          schema: {
            name: "local_picker",
            description: "Pick a local item.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
          describe: () => describeClientTool("local_picker"),
          execute,
        },
      ],
    });

    transport.emitClientTool({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.clientTool.call",
      sessionId: "session-1",
      agentId: "agent-1",
      callId: "call-1",
      toolName: "local_picker",
      arguments: {},
      ackDeadlineMs: 5000,
      executionDeadlineMs: 60_000,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    let closeSettled = false;
    const closePromise = client.close().then(() => {
      closeSettled = true;
    });
    await vi.waitFor(() => expect(toolSignal?.aborted).toBe(true));
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(closeSettled).toBe(false);

    finishTool();
    await closePromise;

    expect(closeSettled).toBe(true);
    expect(
      transport.requests.some((request) => request.method === "session.clientTool.result"),
    ).toBe(false);
  });

  it("awaits active client tools before propagating transport close failures", async () => {
    const transport = new FakeSessionProtocolTransport();
    const closeError = new Error("transport close failed");
    transport.close.mockRejectedValueOnce(closeError);
    let toolSignal;
    let finishTool;
    const execute = vi.fn(
      (_args, context) =>
        new Promise((resolve) => {
          toolSignal = context.signal;
          finishTool = () => resolve({ content: "cancelled" });
        }),
    );
    const client = await createTauSdkClientFromTransport(transport, {
      clientTools: [
        {
          schema: {
            name: "local_picker",
            description: "Pick a local item.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
          describe: () => describeClientTool("local_picker"),
          execute,
        },
      ],
    });

    transport.emitClientTool({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.clientTool.call",
      sessionId: "session-1",
      agentId: "agent-1",
      callId: "call-1",
      toolName: "local_picker",
      arguments: {},
      ackDeadlineMs: 5000,
      executionDeadlineMs: 60_000,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    let closeSettled = false;
    const closeOutcome = client.close().then(
      () => {
        closeSettled = true;
      },
      (error) => {
        closeSettled = true;
        return error;
      },
    );
    await vi.waitFor(() => expect(toolSignal?.aborted).toBe(true));
    expect(closeSettled).toBe(false);

    finishTool();
    await expect(closeOutcome).resolves.toBe(closeError);
    expect(closeSettled).toBe(true);
  });

  it("aborts active client tools when the transport fails", async () => {
    const transport = new FakeSessionProtocolTransport();
    let toolSignal;
    let finishTool;
    const execute = vi.fn(
      (_args, context) =>
        new Promise((resolve) => {
          toolSignal = context.signal;
          finishTool = () => resolve({ content: "cancelled" });
        }),
    );
    const client = await createTauSdkClientFromTransport(transport, {
      clientTools: [
        {
          schema: {
            name: "local_picker",
            description: "Pick a local item.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
          describe: () => describeClientTool("local_picker"),
          execute,
        },
      ],
    });

    transport.emitClientTool({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.clientTool.call",
      sessionId: "session-1",
      agentId: "agent-1",
      callId: "call-1",
      toolName: "local_picker",
      arguments: {},
      ackDeadlineMs: 5000,
      executionDeadlineMs: 60_000,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    transport.emitFailure(new TauTransportError("transport lost"));
    await vi.waitFor(() => expect(toolSignal?.aborted).toBe(true));

    finishTool();
    await client.close();
    expect(
      transport.requests.some((request) => request.method === "session.clientTool.result"),
    ).toBe(false);
  });

  it("closes transport when transport-backed sdk initialization fails", async () => {
    const transport = new FakeSessionProtocolTransport();
    const error = new TauTransportError("connect failed");
    transport.connect.mockRejectedValueOnce(error);

    await expect(createTauSdkClientFromTransport(transport)).rejects.toBe(error);
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid initialize metadata before connecting the transport", async () => {
    const transport = new FakeSessionProtocolTransport();

    await expect(
      createTauSdkClientFromTransport(transport, {
        initialize: {
          client: {
            name: "",
            version: "1",
          },
        },
      }),
    ).rejects.toMatchObject({
      name: "TauTransportError",
      message: "initialize.client.name must be a non-empty string",
    });

    expect(transport.connect).not.toHaveBeenCalled();
  });
});
