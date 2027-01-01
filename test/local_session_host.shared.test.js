import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { describe, expect, it, vi } from "vitest";
import { createAgentsPackage } from "../dist/core/code_mode/agents.js";
import { toSessionConfig } from "../dist/core/config/ownership.js";
import { HistoryManager } from "../dist/core/history/history_manager.js";
import { LocalHistoryStore } from "../dist/core/history/local_history_store.js";
import { McpManager } from "../dist/core/mcp/manager.js";
import { loadModelResolver, resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { ToolCatalog } from "../dist/core/tools/catalog.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import {
  buildToolRunPresentation,
  TOOL_UI_FACET_VERSION,
} from "../dist/core/tools/presentation.js";
import { ModelRuntime } from "../dist/core/utils/model_stream.js";
import { getTauUserDisplayText, isTauUserMessageHidden } from "../dist/core/utils/user_text.js";
import { CompositeExecutionEnvironmentResolver } from "../dist/execution/execution_environment.js";
import { HostedEphemeralAgentSession } from "../dist/host/hosted_ephemeral_agent_session.js";
import { LocalSessionHost } from "../dist/host/local_session_host.js";
import { EphemeralThreadBusyError, SessionBusyError } from "../dist/host/session_host.js";
import {
  agentSystemPrompt,
  allEntries,
  applySessionProtocolDelta,
  currentEntries,
  mainAgent,
  SESSION_PROTOCOL_ERROR_CODES,
  SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES,
  workerRun,
  workerRuns,
} from "../dist/protocol/session_protocol.js";
import { createTauSdkClientFromTransport } from "../dist/sdk/session.js";
import { FileSessionStore } from "../dist/store/file_session_store.js";
import { MemorySessionStore } from "../dist/store/memory_session_store.js";
import { InProcessSessionProtocolTransport } from "../dist/transport/in_process_session_transport.js";
import { toolBody } from "./helpers/code_mode.js";
import {
  createProtocolConfig,
  createProtocolImage,
  createProtocolSession,
} from "./helpers/session_protocol_fixtures.js";

const localCreateInput = {
  executionEnvironment: { kind: "local", cwd: "/repo" },
  attributes: { source: "test" },
};

function createEnvironment(now = Date.parse("2026-01-01T00:00:00.000Z")) {
  return { now: () => now };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function run(session, text) {
  if (text === undefined) await session.retry();
  else await session.send({ mode: "steer", text });
  await session.waitForActiveWork();
  return mainAgent(await session.snapshot()).idleReason;
}

function executionResult(output = "", overrides = {}) {
  return {
    output,
    stdout: output,
    stderr: "",
    exitCode: 0,
    truncated: false,
    timedOut: false,
    aborted: false,
    closeSignal: null,
    ...overrides,
  };
}

function createPendingBashBackend() {
  const backend = createLocalToolExecutionBackend();
  const completed = deferred();
  backend.runBash = vi.fn(async (_command, options) => {
    options.signal.throwIfAborted();
    const onAbort = () => completed.resolve();
    options.signal.addEventListener("abort", onAbort, { once: true });
    options.onStarted?.();
    try {
      await completed.promise;
      return executionResult("", { aborted: options.signal.aborted });
    } finally {
      options.signal.removeEventListener("abort", onAbort);
    }
  });
  return { backend, complete: completed.resolve };
}

function createTestExecutionEnvironment(
  snapshot = { kind: "local", cwd: "/repo", home: "/home/user" },
  toolBackend = createLocalToolExecutionBackend(),
) {
  const runNodeScript = toolBackend.runNodeScript.bind(toolBackend);
  toolBackend.runNodeScript = (script, args, options) =>
    args[0] === "skills"
      ? Promise.resolve({
          exitCode: 0,
          output: JSON.stringify({ files: [], unreadableDirs: [] }),
          truncated: false,
        })
      : runNodeScript(script, args, options);
  return {
    async inspectSession({ includeAgentContext }) {
      return {
        machine: "execution-machine",
        runtime: await this.runtimeConfig(),
        ...(await this.resolveRuntimeContext({ cwd: snapshot.cwd, includeAgentContext })),
      };
    },
    runtimeConfig: async () => ({
      bootstrap: { modelResolver: loadModelResolver() },
      config: toSessionConfig({}),
      personas: [personas[0]],
      prompts: [],
      skills: [],
      themes: [],
      warnings: [],
    }),
    resolveRuntimeContext: async ({ cwd, includeAgentContext }) => ({
      promptBootstrap: {
        promptContext: {
          cwd,
          home: snapshot.home,
          repoRoot: snapshot.cwd,
          platform: "linux",
          includeAgentContext,
        },
        agentsFiles: [],
        warnings: [],
      },
    }),
    getToolExecutionBackend: () => toolBackend,
    snapshot: () => ({ ...snapshot }),
    dispose: async () => {},
  };
}

function createHost(store, options = {}) {
  const executionEnvironmentResolver = options.executionEnvironmentResolver ?? {
    resolve: async () => createTestExecutionEnvironment(),
    restore: async (snapshot) => createTestExecutionEnvironment(snapshot),
  };

  return new LocalSessionHost({
    store,
    history: options.history ?? new HistoryManager(new LocalHistoryStore(":memory:")),
    ...(options.defaultBootstrap === false
      ? {}
      : {
          defaultBootstrap: {
            persona: options.persona ?? personas[0],
            discoveredSkills: [],
            personas: options.personas ?? [personas[0]],
            prompts: [],
            modelResolver: resolveModel,
            config: { ...toSessionConfig(options.config ?? {}), apiKeys: options.config?.apiKeys },
          },
        }),
    executionEnvironmentResolver,
    autoCompactDefaults: options.autoCompactDefaults,
    includeAgentContext: options.includeAgentContext ?? false,
    environment: createEnvironment(options.now),
    getModelResolver: loadModelResolver,
    ...(options.recordUsage ? { recordUsage: options.recordUsage } : {}),
    ...(options.resolveSessionBootstrap
      ? { resolveSessionBootstrap: options.resolveSessionBootstrap }
      : {}),
  });
}

function createHostForEnvironment(store, executionEnvironment, options = {}) {
  return createHost(store, {
    ...options,
    executionEnvironmentResolver: {
      resolve: async () => executionEnvironment,
      restore: async () => executionEnvironment,
    },
  });
}

function createRunningSubagentState(id = "child-1") {
  return {
    id,

    title: "long task",
    parentId: "main",
    depth: 1,
    availability: "running",
    model: {
      provider: personas[0].model.provider,
      id: personas[0].model.id,
      reasoning: "medium",
    },
    workingDirectory: "/repo",
    createdAt: 1,
    run: {
      revision: 1,
      status: "running",
      startedAt: 1,
      interruptRequested: false,
    },
    costTotal: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextWindowUsageTokens: 0,
      contextWindow: 100_000,
    },
  };
}

async function seedSession(store, sessionId, events = [], executionEnvironment) {
  const { header, batch } = createProtocolSession({
    sessionId,
    executionEnvironment,
    model: personas[0].model,
    settings: { personaId: personas[0].id, ...personas[0].settings },
  });
  await store.commitSessionBatch(header, batch);
  if (events.length) {
    await store.commitSessionBatch(header, {
      fromRevision: batch.toRevision,
      toRevision: batch.toRevision + 1,
      events: events.map((event) => ({ agentId: sessionId, timestamp: 1, ...event })),
    });
  }
}

function spawnNative(session, prompt, workingDirectory = "/repo") {
  const { model, policy, settings, prompt: base } = session.runtime.agentConfig;
  const options = session.runtime.toolOptions();
  const supervisor = session.runtime.supervisor;
  const child = supervisor.spawn({
    parentId: supervisor.mainAgentId,
    notifyOnCompletion: false,
    launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
    runtimeConfig: {
      kind: "native",
      base: { shared: base.shared, environment: base.environment },
      workingDirectory,
      model,
      policy,
      settings: { ...settings, notifications: false },
    },
    prompt,
    title: "child",
    config: options.config,
    backend: options.backend,
    jobs: options.jobs,
    history: options.history,
    mcp: options.mcp,
    agents: options,
    personaId: settings.personaId,
  });
  return { id: child.id, agent: supervisor.records.get(child.id).runtime.agent };
}

function mockSpawn(supervisor) {
  vi.spyOn(supervisor, "accepted").mockImplementation(async (state) => state);
  return vi.spyOn(supervisor, "spawn").mockReturnValue({ id: "worker", status: "working" });
}

class BlockingCommitStore extends MemorySessionStore {
  nextCommitGate;

  blockNextCommit() {
    let release;
    let markStarted;
    const gate = {
      started: new Promise((resolve) => {
        markStarted = resolve;
      }),
      released: new Promise((resolve) => {
        release = resolve;
      }),
      markStarted: () => markStarted(),
      release: () => release(),
    };
    this.nextCommitGate = gate;
    return gate;
  }

  async commitSessionBatch(header, batch) {
    const gate = this.nextCommitGate;
    if (gate) {
      this.nextCommitGate = undefined;
      gate.markStarted();
      await gate.released;
    }
    await super.commitSessionBatch(header, batch);
  }
}

describe("HostedEphemeralAgentSession", () => {
  it("rejects concurrent thread creation, submission, and forking without mutation", async () => {
    const creating = deferred();
    const creationGate = deferred();
    const submittedMessages = [];
    const thread = {
      async submitMessage(message) {
        submittedMessages.push(message);
        return "done";
      },
      createForkSource: () => ({ historyEntries: [], usageBaseline: {} }),
      interrupt: vi.fn(),
      dispose: vi.fn(),
    };
    const mcp = new McpManager();
    const session = HostedEphemeralAgentSession.create({
      cwd: "/repo",
      prompt: { shared: "shared", environment: "environment" },
      contextId: "context-1",
      persona: personas[0],
      config: toSessionConfig({}),
      executionEnvironment: createTestExecutionEnvironment(),
      instructions: "review",
      history: {},
      mcp: () => mcp,
      reasoning: "medium",
      emitUpdate: vi.fn(),
    });
    session.createThread = vi.fn(async () => {
      creating.resolve();
      await creationGate.promise;
      return thread;
    });

    const first = session.submitThreadMessage({
      contextId: "context-1",
      threadId: "thread-1",
      message: "first",
    });
    await creating.promise;

    await expect(
      session.submitThreadMessage({
        contextId: "context-1",
        threadId: "thread-1",
        message: "duplicate",
      }),
    ).rejects.toBeInstanceOf(EphemeralThreadBusyError);
    await expect(
      session.submitThreadMessage({
        contextId: "context-1",
        threadId: "thread-2",
        forkFromThreadId: "thread-1",
        message: "fork",
      }),
    ).rejects.toBeInstanceOf(EphemeralThreadBusyError);

    creationGate.resolve();
    await expect(first).resolves.toEqual({ threadId: "thread-1", response: "done" });
    expect(session.createThread).toHaveBeenCalledTimes(1);
    expect(submittedMessages).toEqual(["first"]);
  });
});

describe("LocalSessionHost", () => {
  it("records text during a running turn without interrupting it", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    const observed = await client.sessions.observe(session.sessionId);
    const started = deferred();
    const gate = deferred();
    let calls = 0;
    session.runtime.agent.spec.model.stream = () => {
      const first = ++calls === 1;
      return {
        async *[Symbol.asyncIterator]() {
          if (first) {
            started.resolve();
            await gate.promise;
          }
          yield* [];
        },
        async result() {
          return fauxAssistantMessage(first ? "working" : "done");
        },
      };
    };
    try {
      await observed.send("task");
      await started.promise;
      const result = await observed.send("command output", {
        mode: "record",
        clientKey: "command-output",
      });
      const stored = await store.loadSession(session.sessionId);
      expect(observed.state).toEqual(await session.snapshot());
      expect(stored).toEqual(observed.state);
      expect(stored.clientKeys["command-output"]).toBe(result.messageId);
      expect(mainAgent(stored)).toMatchObject({
        pendingUserMessages: {
          messages: [
            {
              mode: "record",
              id: result.messageId,
              content: [{ type: "text", text: "command output" }],
            },
          ],
        },
      });
      expect(await session.cancelPendingMessages()).toEqual({ cancelled: [] });
      gate.resolve();
      expect(await observed.waitForIdle()).toEqual({ status: "completed" });
      expect(currentEntries(mainAgent(observed.state)).at(-1).id).toBe(result.messageId);
      expect(observed.state).toEqual(await session.snapshot());
      expect(observed.state).toEqual(await store.loadSession(session.sessionId));
      expect(calls).toBe(1);
    } finally {
      gate.resolve();
      await client.close();
      await host.shutdown();
    }
  });

  it("owns automatic notification turns without clients, also after a stop while idle", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    let projected = await session.snapshot();
    session.onDelta((delta) => {
      projected = applySessionProtocolDelta(projected, delta);
    });
    const stream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("notification handled");
      },
    }));
    session.runtime.agent.spec.model.stream = stream;
    try {
      session.runtime.notifications.add("first", "body");
      session.runtime.notifications.add("second");
      expect(
        mainAgent(projected).timeline.items.filter((item) => item.type === "notice"),
      ).toHaveLength(0);
      await vi.waitFor(() =>
        expect(mainAgent(projected).idleReason).toEqual({ status: "completed" }),
      );
      await session.waitForActiveWork();
      expect(stream).toHaveBeenCalledTimes(1);
      expect(session.runtime.notifications.list().every((entry) => !entry.read)).toBe(true);
      const notices = mainAgent(projected).timeline.items.filter(
        (item) => item.type === "notice" && item.notice.kind === "notifications",
      );
      expect(notices).toHaveLength(1);
      expect(JSON.stringify(notices)).not.toContain("<system>");
      expect(
        currentEntries(mainAgent(projected))
          .filter((entry) => entry.message.role === "user")
          .every((entry) => isTauUserMessageHidden(entry.message)),
      ).toBe(true);
      expect(projected).toEqual(await session.snapshot());
      expect((await session.interrupt()).interrupted).toBe(false);
      session.runtime.notifications.add("after an idle stop");
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
      await session.waitForActiveWork();
      expect(session.runtime.notifications.signal()).toBeUndefined();
      expect(
        mainAgent(projected).timeline.items.filter(
          (item) => item.type === "notice" && item.notice.kind === "notifications",
        ),
      ).toHaveLength(2);
    } finally {
      await host.shutdown();
    }
  });

  it("wakes for a running code job and its finished output after the client leaves", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const { agent, mcp, notifications, backgroundJobs } = session.runtime;
    const answer = deferred();
    vi.spyOn(mcp, "callTool").mockImplementation(() => answer.promise);
    const stream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("handled");
      },
    }));
    agent.spec.model.stream = stream;
    try {
      const result = await agent.spec.tools.get("code").execute(
        {
          id: "watch",
          name: "code",
          arguments: {
            background: true,
            notifyOnCompletion: true,
            code: `import { notify } from "@tau/notifications";
            import { callTool } from "@tau/mcp";
            import { printText } from "@tau/core";
            await notify({title: "waiting", body: "request 42"});
            printText((await callTool("service", "wait", {})).content[0].text);`,
          },
        },
        {
          agentId: agent.agentIdValue,
          turnId: "turn",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(result.outcome).toBe("succeeded");
      host.releaseSession(session);
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
      await session.waitForActiveWork();
      expect(backgroundJobs.codeJobs.hasRunning).toBe(true);
      const [progress] = notifications.list();
      expect(progress.body).toBe("request 42");
      const id = progress.title.match(/[a-f0-9-]{36}/)[0];
      expect(result.content[0].text).toContain(id);
      await notifications.read(progress.id);
      answer.resolve({ content: [{ type: "text", text: "decision" }], isError: false });
      await vi.waitFor(() => expect(session.isDisposed).toBe(true));
      expect(stream).toHaveBeenCalledTimes(2);
      expect(notifications.list()[1].title).toContain(id);
      expect((await backgroundJobs.codeJobs.inspect([id])).text).toContain("decision");
    } finally {
      answer.resolve();
      await host.shutdown();
    }
  });

  it("keeps a record that arrives during notification delivery", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("handled");
      },
    });
    const agent = session.runtime.agent;
    const commit = agent.commitNotifications.bind(agent);
    let recorded;
    vi.spyOn(agent, "commitNotifications").mockImplementation((id) => {
      recorded ??= session.send({ mode: "record", text: "command output" });
      return commit(id);
    });
    try {
      session.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(recorded).toBeDefined());
      await expect(recorded).resolves.toBeTruthy();
      await session.waitForActiveWork();
      expect(mainAgent(await session.snapshot()).idleReason).toEqual({ status: "completed" });
      const users = session.runtime.agent.rawHistoryEntriesSnapshot.filter(
        (entry) => entry.message.role === "user",
      );
      expect(users).toHaveLength(2);
      expect(users[1].id).toBe((await recorded).messageId);
    } finally {
      await host.shutdown();
    }
  });

  it("pauses automatic wakes when notification handling fails", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    let calls = 0;
    session.runtime.agent.spec.retryPolicy.maxRetries = 0;
    session.runtime.agent.spec.model.stream = () => {
      const first = ++calls === 1;
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          if (first) session.runtime.notifications.add("child finished");
          return fauxAssistantMessage(first ? "initial" : "continued", {
            stopReason: first ? "stop" : "error",
          });
        },
      };
    };
    try {
      expect(await run(session, "task")).toMatchObject({ status: "failed" });
      expect(calls).toBe(2);
      session.runtime.notifications.add("after the failure");
      await new Promise((resolve) => setImmediate(resolve));
      await session.waitForActiveWork();
      expect(calls).toBe(2);
    } finally {
      await host.shutdown();
    }
  });

  it("handles a second notification arriving during an automatic turn", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    let calls = 0;
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        if (++calls === 1) session.runtime.notifications.add("another child finished");
        return fauxAssistantMessage("done");
      },
    });
    try {
      session.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(calls).toBe(2));
      await session.waitForActiveWork();
      expect(mainAgent(await session.snapshot()).idleReason).toEqual({ status: "completed" });
      expect(session.runtime.notifications.hasUndelivered()).toBe(false);
    } finally {
      await host.shutdown();
    }
  });

  it("waits for interrupted automatic work to stop before reporting idle", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const started = deferred();
    const gate = deferred();
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {
        started.resolve();
        await gate.promise;
        yield* [];
      },
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    try {
      session.runtime.notifications.add("child finished");
      await started.promise;
      await session.interrupt();
      let stopped = false;
      const waiting = session.waitForActiveWork().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      gate.resolve();
      await waiting;
      const idle = await session.snapshot();
      expect(mainAgent(idle)).toMatchObject({
        lifecycle: "idle",
        idleReason: { status: "interrupted" },
      });
      session.runtime.notifications.add("after the interruption");
      await new Promise((resolve) => setImmediate(resolve));
      await session.waitForActiveWork();
      expect(mainAgent(await session.snapshot())).toEqual(mainAgent(idle));
    } finally {
      gate.resolve();
      await host.shutdown();
    }
  });

  it("reports an idle write failure and resumes notifications after new work", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    const commit = store.commitSessionBatch.bind(store);
    let failures = 0;
    vi.spyOn(store, "commitSessionBatch").mockImplementation(async (header, batch) => {
      if (
        failures === 0 &&
        batch.events.some(
          (event) => event.type === "agent.idle" && event.reason.status === "completed",
        )
      ) {
        failures += 1;
        throw new Error("settlement write failed");
      }
      return await commit(header, batch);
    });
    try {
      session.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(failures).toBeGreaterThan(0));
      await session.waitForActiveWork();
      const snapshot = await session.snapshot();
      expect(mainAgent(snapshot).idleReason).toMatchObject({ status: "failed" });
      expect(await store.loadSession(session.sessionId)).toEqual(snapshot);
      expect(await run(session, "continue")).toEqual({ status: "completed" });
      session.runtime.notifications.add("another child finished");
      await vi.waitFor(() => expect(session.runtime.notifications.hasUndelivered()).toBe(false));
      await session.waitForActiveWork();
      expect(mainAgent(await session.snapshot()).idleReason).toEqual({ status: "completed" });
    } finally {
      await host.shutdown();
    }
  });

  it("rejects current and future waits only for the session whose idle writes never commit", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const { sessionId } = session;
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    const observed = await client.sessions.observe(sessionId);
    const other = await client.sessions.create(localCreateInput);
    const writing = deferred();
    const release = deferred();
    const commit = store.commitSessionBatch.bind(store);
    const writes = vi
      .spyOn(store, "commitSessionBatch")
      .mockImplementation(async (header, batch) => {
        if (
          header.sessionId === sessionId &&
          batch.events.some((event) => event.type === "agent.idle")
        ) {
          writing.resolve();
          await release.promise;
          throw new Error("idle write failed");
        }
        return commit(header, batch);
      });
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    try {
      const accepted = await observed.send("task", { clientKey: "original" });
      await writing.promise;
      const waiting = expect(observed.waitForIdle()).rejects.toThrow();
      const queued = expect(observed.send("next")).rejects.toThrow();
      release.resolve();
      await Promise.all([waiting, queued]);
      await expect(observed.waitForIdle()).rejects.toThrow();
      expect(observed.state.unavailable[sessionId]).toBeTruthy();
      expect(observed.state).toEqual(await session.snapshot());
      expect(mainAgent(observed.state).lifecycle).toBe("running");
      const saved = await store.loadSession(sessionId);
      expect(mainAgent(saved)).toEqual(mainAgent(observed.state));
      expect(saved.unavailable).toEqual({});
      writes.mockRestore();
      expect(await observed.send("task", { clientKey: "original" })).toEqual(accepted);
      await expect(observed.send("next", { mode: "record" })).rejects.toThrow();
      await other.send("still usable", { mode: "record" });
      expect(await other.waitForIdle()).toBeNull();
      await observed.unobserve();
      host.releaseSession(session);
      expect(await client.sessions.collect(sessionId)).toEqual({ disposed: true });
      const recovered = await client.sessions.observe(sessionId);
      expect(await recovered.waitForIdle()).toMatchObject({ status: "interrupted" });
      await recovered.send("after recovery", { mode: "record" });
    } finally {
      release.resolve();
      await client.close();
      await host.shutdown();
    }
  });

  it("isolates a worker that cannot finish and keeps its committed conversation readable", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const supervisor = session.runtime.supervisor;
    const commit = store.commitSessionBatch.bind(store);
    const { id, agent } = spawnNative(session, "task");
    const writes = vi
      .spyOn(store, "commitSessionBatch")
      .mockImplementation(async (header, batch) => {
        if (batch.events.some((event) => event.agentId === id && event.type === "agent.idle"))
          throw new Error("worker idle write failed");
        return commit(header, batch);
      });
    agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    try {
      const [worker] = await supervisor.waitForAgents([id]);
      expect(worker).toMatchObject({ status: "idle", reason: "failed" });
      await supervisor.waitForIdle();
      expect(supervisor.getActiveCount()).toBe(0);
      expect((await session.snapshot()).unavailable[id]).toBeTruthy();
      expect((await store.loadSession(session.sessionId)).agents[id].lifecycle).toBe("running");
      const scope = supervisor.scope(session.sessionId);
      const page = await scope.readTranscript(id, { type: "read", options: {} });
      expect(page.entries.map((entry) => entry.role)).toEqual(["user", "assistant"]);
      expect(await scope.getLastResponse(id)).toBeUndefined();
      writes.mockRestore();
      expect(() => scope.sendInput({ id, mode: "queue", prompt: "retry" })).toThrow(
        expect.objectContaining({ code: "unavailable" }),
      );
      const sibling = spawnNative(session, "independent task");
      sibling.agent.spec.model.stream = agent.spec.model.stream;
      await supervisor.waitForIdle();
      expect(await scope.getLastResponse(sibling.id)).toBe("done");
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: true });
      const recovered = await host.observeSession(session.sessionId);
      expect(recovered.runtime.supervisor.hasRuntime(id)).toBe(true);
      expect(recovered.runtime.supervisor.read(id)).toMatchObject({
        status: "idle",
        reason: "interrupted",
      });
    } finally {
      await host.shutdown();
    }
  });

  it("surfaces automatic admission failures and leaves the notification undelivered", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const commit = vi
      .spyOn(session.runtime.agent, "commitNotifications")
      .mockRejectedValueOnce(new Error("write failed"));
    try {
      session.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
      await session.waitForActiveWork();
      expect(session.runtime.notifications.hasUndelivered()).toBe(true);
      expect(mainAgent(await session.snapshot()).idleReason).toMatchObject({ status: "failed" });
      session.runtime.notifications.add("another child finished");
      await new Promise((resolve) => setImmediate(resolve));
      expect(commit).toHaveBeenCalledTimes(1);
    } finally {
      await host.shutdown();
    }
  });

  it("keeps notifications off for a session created without them, also after recovery", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const created = await host.createSession({ ...localCreateInput, notifications: false });
    await host.shutdown();
    const recoveredHost = createHost(store);
    const session = await recoveredHost.observeSession(created.sessionId);
    try {
      expect(mainAgent(await session.snapshot()).settings.notifications).toBe(false);
      expect(session.runtime.notifications).toBeUndefined();
      const result = await session.runtime.agent.spec.tools.get("code").execute(
        {
          id: "subscribe",
          name: "code",
          arguments: {
            timeout: 10_000,
            code: 'import { spawn } from "@tau/agents"; import { printText } from "@tau/core"; try { await spawn("task", { title: "t", notifyOnCompletion: true }); } catch (error) { printText(error.code); }',
          },
        },
        {
          agentId: session.runtime.agent.agentIdValue,
          turnId: "turn",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(toolBody(result)).toBe("unavailable");
    } finally {
      await recoveredHost.shutdown();
    }
  });

  it("keeps an automatic wake alive across release and gives pending user input priority", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const gate = deferred();
    const started = deferred();
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {
        started.resolve();
        await gate.promise;
        yield* [];
      },
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    try {
      session.runtime.notifications.add("pending");
      const { messageId } = await session.send({ mode: "steer", text: "client request" });
      host.releaseSession(session);
      await started.promise;
      expect(session.isDisposed).toBe(false);
      expect(currentEntries(mainAgent(await session.snapshot()))[0].id).toBe(messageId);
      gate.resolve();
      await vi.waitFor(() => expect(session.isDisposed).toBe(true));
    } finally {
      gate.resolve();
      await host.shutdown();
    }
  });

  it("records execution attributes in snapshots and history without changing them on recovery", async () => {
    const store = new MemorySessionStore();
    const historyStore = new LocalHistoryStore(":memory:");
    const history = new HistoryManager(historyStore);
    const environment = createTestExecutionEnvironment({
      kind: "fly-sprite",
      spriteName: "test-sprite",
      cwd: "/remote/work",
      home: "/root",
    });
    const host = createHostForEnvironment(store, environment, { history });
    const session = await host.createSession({
      ...localCreateInput,
      attributes: {
        source: "sdk",
        machine: "client-machine",
        cwd: "/client/work",
        custom: "value",
      },
    });
    const expected = {
      source: "sdk",
      machine: "execution-machine",
      cwd: "/remote/work",
      custom: "value",
    };
    expect((await session.snapshot()).attributes).toEqual(expected);
    expect(
      (await historyStore.read({ sessionId: session.sessionId, limit: 10 })).session.attributes,
    ).toEqual(expected);
    await host.shutdown();
    const recoveredEnvironment = createTestExecutionEnvironment();
    const inspect = recoveredEnvironment.inspectSession.bind(recoveredEnvironment);
    recoveredEnvironment.inspectSession = async (options) => ({
      ...(await inspect(options)),
      machine: "another-machine",
    });
    const recoveredHost = createHostForEnvironment(store, recoveredEnvironment);
    try {
      const recovered = await recoveredHost.observeSession(session.sessionId);
      expect((await recovered.snapshot()).attributes).toEqual(expected);
    } finally {
      await recoveredHost.shutdown();
    }
  });

  it("disposes failed inspections before persisting a session", async () => {
    const store = new MemorySessionStore();
    const environment = createTestExecutionEnvironment();
    const failure = new Error("inspection failed");
    environment.inspectSession = async () => {
      throw failure;
    };
    const dispose = vi.spyOn(environment, "dispose");
    const host = createHostForEnvironment(store, environment);
    try {
      await expect(host.createSession(localCreateInput)).rejects.toBe(failure);
      expect(dispose).toHaveBeenCalledOnce();
      expect(await store.listSessionHeaders()).toEqual([]);
    } finally {
      await host.shutdown();
    }
  });

  it("validates the combined client and execution attributes before persistence", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    try {
      await expect(
        host.createSession({
          ...localCreateInput,
          attributes: Object.fromEntries(
            Array.from({ length: 31 }, (_, i) => [`key${i}`, "value"]),
          ),
        }),
      ).rejects.toThrow();
      expect(await store.listSessionHeaders()).toEqual([]);
    } finally {
      await host.shutdown();
    }
  });

  it("keeps host defaults separate from overrides through switches, reloads and recovery", async () => {
    const first = { ...personas[0], id: "first", autoCompactThresholdTokens: 200000 };
    const second = { ...first, id: "second", model: { ...first.model, contextWindow: 90000 } };
    const environment = createTestExecutionEnvironment();
    const runtimeConfig = environment.runtimeConfig;
    environment.runtimeConfig = async () => ({
      ...(await runtimeConfig()),
      personas: [first, second],
    });
    const store = new MemorySessionStore();
    const options = {
      persona: first,
      personas: [first, second],
      autoCompactDefaults: { thresholdTokens: 128000 },
    };
    let host = createHostForEnvironment(store, environment, options);
    try {
      let session = await host.createSession(localCreateInput);
      const id = session.sessionId;
      expect(mainAgent(await session.snapshot()).settings).toMatchObject({
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 128000,
      });
      await session.setAutoCompactThreshold(100000);
      await session.setPersona("first", { autoCompactThresholdTokens: 100000 });
      await session.reload();
      await session.setReasoning("high");
      expect(mainAgent(await session.snapshot()).settings.autoCompactThresholdTokens).toBe(100000);
      await host.shutdown();
      host = createHostForEnvironment(store, environment, options);
      session = await host.observeSession(id);
      expect(mainAgent(await session.snapshot()).settings.autoCompactThresholdTokens).toBe(100000);
      const before = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      await session.setPersona("second");
      const after = await session.snapshot();
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(after);
      expect(mainAgent(after).settings).toMatchObject({
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 73616,
      });
      await session.setAutoCompactThreshold(50000);
      await session.setAutoCompactThreshold(null);
      expect(mainAgent(await session.snapshot()).settings.effectiveAutoCompactThresholdTokens).toBe(
        73616,
      );
      await host.shutdown();
      options.autoCompactDefaults.thresholdTokens = 70000;
      host = createHostForEnvironment(store, environment, options);
      session = await host.observeSession(id);
      expect(mainAgent(await session.snapshot()).settings).toMatchObject({
        personaId: "second",
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 73616,
      });
      await session.setPersona("first");
      expect(mainAgent(await session.snapshot()).settings).toMatchObject({
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 70000,
      });
    } finally {
      await host.shutdown();
    }
  });

  it.each(["available", "missing-model", "missing-persona"])(
    "keeps the session's selected model across catalog changes (%s)",
    async (scenario) => {
      const store = new MemorySessionStore();
      const original = personas[0];
      const alternate = { ...original, model: { ...original.model, id: "different" } };
      let host = createHost(store);
      const session = await host.createSession(localCreateInput);
      const accepted = await session.send({ mode: "record", text: "keep this" });
      await host.shutdown();
      const environment = createTestExecutionEnvironment();
      const load = environment.runtimeConfig;
      const catalog = scenario === "missing-persona" ? [] : [alternate];
      environment.runtimeConfig = async () => {
        const config = await load();
        config.personas = catalog;
        config.bootstrap.modelResolver = () =>
          scenario === "missing-model" ? undefined : original.model;
        return config;
      };
      host = createHostForEnvironment(store, environment, {
        persona: alternate,
        personas: catalog,
      });
      try {
        const recovered = await host.observeSession(session.sessionId);
        const snapshot = await recovered.snapshot();
        expect(mainAgent(snapshot).model.id).toBe(original.model.id);
        expect(currentEntries(mainAgent(snapshot)).at(-1).id).toBe(accepted.messageId);
        expect(recovered.runtime.persona.model.id).toBe(original.model.id);
        if (scenario === "missing-model") {
          expect(snapshot.unavailable[session.sessionId]).toBeTruthy();
          expect((await store.loadSession(session.sessionId)).unavailable).toEqual({});
          await expect(recovered.retry()).rejects.toThrow();
          await expect(recovered.send({ mode: "steer", text: "task" })).rejects.toThrow();
          await expect(recovered.reload()).rejects.toThrow();
          await recovered.setPersona(alternate.id);
          expect(recovered.runtime.persona.model.id).toBe(alternate.model.id);
        } else if (scenario === "missing-persona") {
          await expect(recovered.reload()).rejects.toThrow();
          expect(recovered.runtime.agentConfig.prompt).toEqual(mainAgent(snapshot).prompt);
        } else {
          await recovered.reload();
          expect(recovered.runtime.persona.model.id).toBe(original.model.id);
        }
        expect((await recovered.snapshot()).unavailable).toEqual({});
        recovered.runtime.agent.spec.model.stream = () => ({
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("done");
          },
        });
        expect(await run(recovered)).toEqual({ status: "completed" });
      } finally {
        await host.shutdown();
      }
    },
  );

  it("refreshes worker model access and private headers only on a committed reload", async () => {
    const store = new MemorySessionStore();
    const environment = createTestExecutionEnvironment();
    const load = environment.runtimeConfig;
    const config = createProtocolConfig({
      model: { id: "worker-only" },
      settings: { notifications: false },
    });
    let current;
    environment.runtimeConfig = async () => {
      const runtime = await load();
      runtime.bootstrap.modelResolver = () => current;
      return runtime;
    };
    environment.getToolExecutionBackend().listDir = async () => {
      throw new Error("missing directory");
    };
    const sessionId = "worker-models";
    await seedSession(
      store,
      sessionId,
      ["worker", "other"].flatMap((agentId) => [
        {
          type: "agent.created",
          agentId,
          parentId: sessionId,
          title: agentId,
          config: agentId === "worker" ? config : { ...config, workingDirectory: "/missing" },
        },
        { type: "agent.started", agentId },
        { type: "agent.idle", agentId, reason: { status: "completed" } },
      ]),
    );
    const host = createHostForEnvironment(store, environment);
    const stream = vi.spyOn(ModelRuntime.prototype, "streamModel").mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    }));
    try {
      const session = await host.observeSession(sessionId);
      const supervisor = session.runtime.supervisor.scope(sessionId);
      const send = async (id) => supervisor.sendInput({ id, prompt: "continue", mode: "queue" });
      const unavailable = { code: "unavailable" };
      const before = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      expect(before.unavailable.worker).toBeTruthy();
      await expect(send("worker")).rejects.toMatchObject(unavailable);

      const headers = { Authorization: "private-worker-header" };
      current = { ...config.model, contextWindow: 99999, headers };
      await session.reload();
      expect((await session.snapshot()).unavailable).toEqual({ other: before.unavailable.other });
      await expect(send("other")).rejects.toMatchObject(unavailable);
      supervisor.setCompletionNotification("worker", false);

      current = undefined;
      const commit = store.commitSessionBatch.bind(store);
      const saving = deferred();
      const resume = deferred();
      let fail = true;
      vi.spyOn(store, "commitSessionBatch").mockImplementation(async (header, batch) => {
        if (
          batch.events.some(
            (event) => event.type === "operation.finished" && event.outcome.status === "succeeded",
          )
        ) {
          if (fail) throw new Error("reload write failed");
          saving.resolve();
          await resume.promise;
        }
        await commit(header, batch);
      });
      await expect(session.reload()).rejects.toThrow("reload write failed");
      await send("worker");
      await supervisor.waitForAgents(["worker"]);
      expect(stream.mock.calls[0][0]).toEqual({ ...config.model, headers });

      const options = session.runtime.toolOptions();
      const { api } = createAgentsPackage(
        { ...options, callerId: sessionId },
        options.capabilities,
      );
      fail = false;
      current = config.model;
      const reload = session.reload();
      await saving.promise;
      const fork = api.fork(["worker", { title: "copy", notifyOnCompletion: false }], {
        signal: new AbortController().signal,
      });
      resume.resolve();
      const [, copy] = await Promise.all([reload, fork]);
      store.commitSessionBatch.mockRestore();
      await send(copy.id);
      await supervisor.waitForAgents([copy.id]);
      expect(stream.mock.calls[1][0]).toEqual(config.model);

      current = undefined;
      await session.reload();
      await expect(send("worker")).rejects.toMatchObject(unavailable);
      await expect(supervisor.getLastResponse("worker")).resolves.toBe("done");
      current = config.model;
      await session.reload();
      await send("worker");
      await supervisor.waitForAgents(["worker"]);
      expect(stream.mock.calls[2][0]).toEqual(config.model);
      const after = await session.snapshot();
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(after);
      expect(JSON.stringify([deltas, after, await store.loadSession(sessionId)])).not.toContain(
        headers.Authorization,
      );
    } finally {
      stream.mockRestore();
      await host.shutdown();
    }
  });

  it("refuses reload when a worker is running at admission or starts during inspection", async () => {
    const environment = createTestExecutionEnvironment();
    const host = createHostForEnvironment(new MemorySessionStore(), environment);
    const finishInspection = deferred();
    const finishWorker = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      const previous = session.runtime.mcp;
      const inspecting = deferred();
      const inspect = environment.inspectSession.bind(environment);
      const inspections = vi
        .spyOn(environment, "inspectSession")
        .mockImplementationOnce(async (input) => {
          inspecting.resolve();
          await finishInspection.promise;
          return inspect(input);
        });
      const pending = session.reload();
      await inspecting.promise;
      const { id, agent } = spawnNative(session, "worker task");
      const started = deferred();
      agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          started.resolve();
          await finishWorker.promise;
          yield* [];
        },
        async result() {
          return fauxAssistantMessage("done");
        },
      });
      await started.promise;
      finishInspection.resolve();
      await expect(pending).rejects.toBeInstanceOf(SessionBusyError);
      const before = await session.snapshot();
      expect(mainAgent(before).lifecycle).toBe("idle");
      expect(before.agents[id].lifecycle).toBe("running");
      expect(Object.values(mainAgent(before).operations)).toMatchObject([
        { kind: "reload", status: "failed" },
      ]);
      await expect(session.reload()).rejects.toBeInstanceOf(SessionBusyError);
      expect(inspections).toHaveBeenCalledOnce();
      expect(await session.snapshot()).toEqual(before);
      expect(session.runtime.mcp).toBe(previous);
      finishWorker.resolve();
      await session.runtime.supervisor.waitForIdle();
      await session.reload();
      expect(Object.values(mainAgent(await session.snapshot()).operations).at(-1).status).toBe(
        "succeeded",
      );
    } finally {
      finishInspection.resolve();
      finishWorker.resolve();
      await host.shutdown();
    }
  });

  it("keeps a persona selected while reload reads instructions", async () => {
    const environment = createTestExecutionEnvironment();
    const second = { ...personas[0], id: "second" };
    const catalog = [personas[0], second];
    const resolveConfig = environment.runtimeConfig;
    environment.runtimeConfig = async () => ({
      ...(await resolveConfig()),
      personas: catalog,
    });
    const host = createHostForEnvironment(new MemorySessionStore(), environment, {
      personas: catalog,
    });
    const finish = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      const started = deferred();
      const resolveContext = environment.resolveRuntimeContext;
      environment.resolveRuntimeContext = async (options) => {
        started.resolve();
        await finish.promise;
        return resolveContext(options);
      };
      const reload = session.reload();
      await started.promise;
      await expect(session.setPersona("missing")).rejects.toThrow();
      await session.setPersona(second.id);
      finish.resolve();
      await reload;
      expect(mainAgent(await session.snapshot()).settings.personaId).toBe(second.id);
    } finally {
      finish.resolve();
      await host.shutdown();
    }
  });

  it("recovers the auto-compaction setting from disk", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-threshold-recovery-"));
    const host = createHost(new FileSessionStore({ directory }));
    let recoveredHost;
    try {
      await expect(
        host.createSession({ ...localCreateInput, autoCompactThresholdTokens: 49999 }),
      ).rejects.toThrow();
      const session = await host.createSession({
        ...localCreateInput,
        autoCompactThresholdTokens: 50000,
      });
      await session.send({ mode: "record", text: "keep this conversation" });
      await session.reload();
      await session.setPersona(session.runtime.persona.id, { autoCompactThresholdTokens: 50000 });
      const snapshot = await session.snapshot();
      expect(mainAgent(snapshot).settings.autoCompactThresholdTokens).toBe(50000);
      const { contextId } = await session.createEphemeralContext({
        instructions: "independent",
      });
      const thread = await session.ephemeralAgentSessions.get(contextId).createThread("thread");
      expect(thread.runtime.spec.autoCompactThresholdTokens).toBeNull();
      await host.shutdown();
      recoveredHost = createHost(new FileSessionStore({ directory }));
      const recovered = await recoveredHost.observeSession(snapshot.sessionId);
      const restored = await recovered.snapshot();
      expect(mainAgent(restored).windows).toEqual(mainAgent(snapshot).windows);
      expect(mainAgent(restored).settings).toMatchObject({
        autoCompactThresholdTokens: 50000,
        effectiveAutoCompactThresholdTokens: 50000,
      });
      expect(recovered.runtime.agent.spec.autoCompactThresholdTokens).toBe(50000);
      await recovered.setAutoCompactThreshold(100000);
      const deltas = [];
      recovered.onDelta((delta) => deltas.push(delta));
      const before = await recovered.snapshot();
      await recovered.setAutoCompactThreshold(null);
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(await recovered.snapshot());
    } finally {
      await host.shutdown();
      await recoveredHost?.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("starts and accepts agent work while background history initialization fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "tau-unavailable-history-"));
    const parentFile = join(root, "not-a-directory");
    writeFileSync(parentFile, "file");
    const reportRecording = vi.fn();
    const history = HistoryManager.open(join(parentFile, "history.sqlite"), { reportRecording });
    const host = createHost(new MemorySessionStore(), { history });
    try {
      const session = await host.createSession(localCreateInput);
      await expect(session.send({ mode: "record", text: "keep working" })).resolves.toBeTruthy();
      await history.flush();
      expect(reportRecording).toHaveBeenCalledWith(
        expect.objectContaining({ event: "history_recording", status: "dropped" }),
      );
      const snapshot = await session.snapshot();
      expect(currentEntries(mainAgent(snapshot)).some((item) => item.message.role === "user")).toBe(
        true,
      );
    } finally {
      await expect(host.shutdown()).rejects.toThrow();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves provider thinking levels through disk recovery and request reconstruction", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-thinking-recovery-"));
    const store = new FileSessionStore({ directory });
    const originalHost = createHost(store);
    let recoveredHost;
    try {
      const session = await originalHost.createSession(localCreateInput);
      const model = resolveModel("openai", "gpt-6-luna");
      const reply = {
        ...fauxAssistantMessage("answer"),
        api: model.api,
        provider: model.provider,
        model: model.id,
        providerThinkingLevel: "high",
      };
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return reply;
        },
      });
      const before = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      await run(session, "question");
      const snapshot = await session.snapshot();
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(snapshot);
      const stored = await store.loadSession(session.sessionId);
      expect(
        currentEntries(mainAgent(stored)).find((entry) => entry.message.role === "assistant")
          .message,
      ).toEqual(reply);
      await originalHost.shutdown();
      recoveredHost = createHost(new FileSessionStore({ directory }));
      const recovered = await recoveredHost.observeSession(session.sessionId);
      let input;
      recovered.runtime.agent.spec.model.stream = (context) => {
        input = convertResponsesMessages(model, context, new Set(["openai"]), {
          configurationUpdateEffort: "low",
        });
        return {
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("continued");
          },
        };
      };
      await run(recovered, "continue");
      expect(input.filter((item) => item.type === "configuration_update")).toEqual([
        { type: "configuration_update", reasoning: { effort: "high" } },
        { type: "configuration_update", reasoning: { effort: "low" } },
      ]);
      const replyIndex = input.findIndex((item) => item.role === "assistant");
      expect(input[replyIndex - 1]).toEqual({
        type: "configuration_update",
        reasoning: { effort: "high" },
      });
    } finally {
      await recoveredHost?.shutdown();
      await originalHost.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists intermediate system messages and replays them after host recovery", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-system-message-recovery-"));
    const store = new FileSessionStore({ directory });
    const historyStore = new LocalHistoryStore(":memory:");
    const originalHost = createHost(store, { history: new HistoryManager(historyStore) });
    let recoveredHost;

    try {
      const session = await originalHost.createSession(localCreateInput);
      await session.send({ mode: "record", text: "before instructions" });
      const previous = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const historyEntryId = await session.runtime.commitSystemMessage(
        "Preserve the exact identifier ProjectAlpha.",
      );
      const snapshot = await session.snapshot();
      const systemEntry = {
        id: historyEntryId,
        message: {
          role: "system",
          content: "Preserve the exact identifier ProjectAlpha.",
          timestamp: expect.any(Number),
        },
      };

      expect(currentEntries(mainAgent(snapshot))).toEqual([
        ...currentEntries(mainAgent(previous)),
        systemEntry,
      ]);
      expect(mainAgent(snapshot).timeline).toEqual(mainAgent(previous).timeline);
      expect(mainAgent(snapshot).idleReason).toEqual(mainAgent(previous).idleReason);
      expect(deltas).toHaveLength(1);
      expect(deltas[0].events).toMatchObject([
        { type: "system.recorded", messageId: historyEntryId, message: systemEntry.message },
      ]);
      expect(deltas.reduce(applySessionProtocolDelta, previous)).toEqual(snapshot);
      await expect(store.loadSession(session.sessionId)).resolves.toEqual(snapshot);
      await expect(
        historyStore.read({ sessionId: session.sessionId, limit: 10 }),
      ).resolves.toMatchObject({
        entries: [
          { type: "user" },
          {
            id: historyEntryId,
            sourceIds: [historyEntryId],
            type: "system",
            content: "Preserve the exact identifier ProjectAlpha.",
          },
        ],
      });

      await originalHost.shutdown();
      const environment = createTestExecutionEnvironment();
      const resolveContext = environment.resolveRuntimeContext;
      environment.resolveRuntimeContext = async (options) => {
        const context = await resolveContext(options);
        context.promptBootstrap.promptContext.projectContextBlock =
          "instructions changed while unloaded";
        return context;
      };
      recoveredHost = createHostForEnvironment(new FileSessionStore({ directory }), environment);
      const recoveredSession = await recoveredHost.observeSession(session.sessionId);
      expect(recoveredSession).toBeDefined();
      const recoveredSnapshot = await recoveredSession.snapshot();
      expect(mainAgent(recoveredSnapshot).windows).toEqual(mainAgent(snapshot).windows);
      expect(recoveredSession.runtime.rawHistoryEntries).toEqual(
        currentEntries(mainAgent(snapshot)),
      );

      const contexts = [];
      recoveredSession.runtime.agent.spec.model.stream = (context) => {
        contexts.push(structuredClone(context));
        return {
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("ProjectAlpha preserved");
          },
        };
      };
      await expect(run(recoveredSession, "continue")).resolves.toMatchObject({
        status: "completed",
      });
      expect(contexts).toHaveLength(1);
      expect(contexts[0].systemPrompt).toBe(agentSystemPrompt(mainAgent(snapshot).prompt));
      expect(contexts[0].messages.map((message) => message.role)).toEqual([
        "user",
        "system",
        "user",
      ]);
      expect(contexts[0].messages[1]).toEqual(systemEntry.message);
      expect(currentEntries(mainAgent(await recoveredSession.snapshot()))).toContainEqual(
        systemEntry,
      );
    } finally {
      await recoveredHost?.shutdown();
      await originalHost.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rolls back a system append when persistence fails without publishing a delta", async () => {
    const store = new MemorySessionStore();
    const historyStore = new LocalHistoryStore(":memory:");
    const host = createHost(store, { history: new HistoryManager(historyStore) });

    try {
      const session = await host.createSession(localCreateInput);
      await session.send({ mode: "record", text: "persisted request" });
      await session.runtime.commitSystemMessage("persisted instruction");
      const persisted = await session.snapshot();
      const runtimeState = session.runtime.snapshot();
      const rawHistory = session.runtime.rawHistory;
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const commitSessionBatch = vi.spyOn(store, "commitSessionBatch");
      commitSessionBatch.mockRejectedValueOnce(new Error("system persistence failed"));

      await expect(session.runtime.commitSystemMessage("uncommitted instruction")).rejects.toThrow(
        "system persistence failed",
      );

      expect(commitSessionBatch).toHaveBeenCalledTimes(1);
      expect(commitSessionBatch.mock.calls[0][1].events).toMatchObject([
        {
          type: "system.recorded",
          message: { role: "system", content: "uncommitted instruction" },
        },
      ]);
      expect(
        (await historyStore.read({ sessionId: session.sessionId, limit: 10 })).entries.map(
          (entry) => entry.type,
        ),
      ).toEqual(["user", "system"]);
      expect(session.runtime.rawHistory).toEqual(rawHistory);
      expect(session.runtime.snapshot()).toEqual(runtimeState);
      await expect(store.loadSession(session.sessionId)).resolves.toEqual(persisted);
      expect(deltas).toEqual([]);
    } finally {
      await host.shutdown();
    }
  });

  it("admits concurrent sends once, before model work, and rejects configuration changes that require idle", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    let projected = await session.snapshot();
    const gate = store.blockNextCommit();
    const started = deferred();
    const finish = deferred();
    const stream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        started.resolve();
        await finish.promise;
        yield* [];
      },
      async result() {
        return fauxAssistantMessage("done");
      },
    }));
    session.runtime.agent.spec.model.stream = stream;
    const input = { mode: "steer", text: "run once", clientKey: "__proto__" };
    try {
      const events = [];
      session.onDelta((delta) => {
        projected = applySessionProtocolDelta(projected, delta);
        events.push(projected);
      });
      const first = session.send(input);
      await gate.started;
      const duplicate = session.send(input);
      expect(stream).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      gate.release();
      const accepted = await first;
      expect(await duplicate).toEqual(accepted);
      expect(mainAgent(events[0]).lifecycle).toBe("running");
      expect(mainAgent(events[0]).pendingUserMessages.messages).toEqual([
        { id: accepted.messageId, content: [{ type: "text", text: input.text }], mode: input.mode },
      ]);
      expect(events[0].clientKeys[input.clientKey]).toBe(accepted.messageId);
      await started.promise;
      await expect(session.setPersona(personas[0].id)).rejects.toThrow();
      await expect(session.reload()).rejects.toThrow();
      await expect(session.retry()).rejects.toThrow();
      await session.setReasoning("high");
      await session.setAutoCompactThreshold(50000);
      finish.resolve();
      await session.waitForActiveWork();
      expect(await session.send(input)).toEqual(accepted);
      expect(stream).toHaveBeenCalledTimes(1);
      expect(mainAgent(projected)).toMatchObject({
        lifecycle: "idle",
        idleReason: { status: "completed" },
        pendingUserMessages: { messages: [] },
      });
      expect(projected).toEqual(await session.snapshot());
      expect(projected).toEqual(await store.loadSession(session.sessionId));
    } finally {
      gate.release();
      finish.resolve();
      await host.shutdown();
    }
  });

  it("interrupts an input still being admitted before the model sees it", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    await session.snapshot();
    const gate = store.blockNextCommit();
    const stream = vi.fn();
    session.runtime.agent.spec.model.stream = stream;
    try {
      const input = { mode: "steer", text: "task" };
      const admission = session.send(input);
      await gate.started;
      const interrupt = session.interrupt();
      gate.release();
      const { messageId } = await admission;
      expect(await interrupt).toEqual({
        interrupted: true,
        cancelled: [
          { id: messageId, mode: input.mode, content: [{ type: "text", text: input.text }] },
        ],
      });
      await session.waitForActiveWork();
      expect(stream).not.toHaveBeenCalled();
      expect(mainAgent(await session.snapshot()).idleReason).toEqual({ status: "interrupted" });
    } finally {
      gate.release();
      await host.shutdown();
    }
  });

  it("delivers all steering before queued messages and stays running until the queue drains", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const started = deferred();
    const gate = deferred();
    const userCounts = [];
    session.runtime.agent.spec.model.stream = (context) => {
      userCounts.push(context.messages.filter(({ role }) => role === "user").length);
      return {
        async *[Symbol.asyncIterator]() {
          started.resolve();
          await gate.promise;
          yield* [];
        },
        async result() {
          return fauxAssistantMessage("done");
        },
      };
    };
    const lifecycle = [];
    session.onDelta(({ events }) => {
      for (const event of events) {
        if (event.type === "agent.started") lifecycle.push("running");
        if (event.type === "agent.idle") lifecycle.push("idle");
      }
    });
    try {
      const initial = await session.send({ mode: "steer", text: "task" });
      await started.promise;
      const first = await session.send({ mode: "queue", text: "first" });
      const now = await session.send({ mode: "steer", text: "now" });
      const second = await session.send({ mode: "queue", text: "second" });
      const also = await session.send({ mode: "steer", text: "also" });
      gate.resolve();
      await session.waitForActiveWork();
      const users = currentEntries(mainAgent(await session.snapshot())).filter(
        ({ message }) => message.role === "user",
      );
      expect(users.map(({ id }) => id)).toEqual(
        [initial, now, also, first, second].map(({ messageId }) => messageId),
      );
      expect(userCounts).toEqual([1, 3, 4, 5]);
      expect(lifecycle).toEqual(["running", "idle"]);
    } finally {
      gate.resolve();
      await host.shutdown();
    }
  });

  it("rolls back a rejected admission before accepting the same client key", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const baseline = await session.snapshot();
    const stream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    }));
    session.runtime.agent.spec.model.stream = stream;
    const input = { text: "task", mode: "queue", clientKey: "once" };
    vi.spyOn(store, "commitSessionBatch").mockRejectedValueOnce(new Error("write failed"));
    await expect(session.send(input)).rejects.toThrow();
    expect(await session.snapshot()).toEqual(baseline);
    expect(stream).not.toHaveBeenCalled();
    const { messageId } = await session.send(input);
    await session.waitForActiveWork();
    expect(stream).toHaveBeenCalledTimes(1);
    expect((await session.snapshot()).clientKeys.once).toBe(messageId);
    await host.shutdown();
  });

  it.each(["failed", "blocked"])(
    "moves pending input to history without restarting after a %s run",
    async (status) => {
      const host = createHost(new MemorySessionStore());
      const session = await host.createSession(localCreateInput);
      const gate = deferred();
      const runTurn = vi.spyOn(session.runtime, "runTurn").mockImplementation(async () => {
        await gate.promise;
        return status === "failed"
          ? { aborted: false, finalMessage: fauxAssistantMessage("", { stopReason: "error" }) }
          : { aborted: false, blocked: { reason: "auto-compaction-failed", message: "summary" } };
      });
      const first = await session.send({ mode: "queue", text: "queue" });
      const second = await session.send({ mode: "steer", text: "steer" });
      gate.resolve();
      await session.waitForActiveWork();
      const snapshot = await session.snapshot();
      expect(mainAgent(snapshot)).toMatchObject({
        lifecycle: "idle",
        idleReason: { status },
        pendingUserMessages: { messages: [] },
      });
      expect(currentEntries(mainAgent(snapshot)).map(({ id }) => id)).toEqual([
        second.messageId,
        first.messageId,
      ]);
      expect(runTurn).toHaveBeenCalledTimes(1);
      await host.shutdown();
    },
  );

  it.each([true, false])(
    "returns steer then queue to the caller, preserving keys across restart (interrupt: %s)",
    async (interrupt) => {
      const store = new MemorySessionStore();
      let host = createHost(store);
      const session = await host.createSession(localCreateInput);
      const gate = deferred();
      const started = deferred();
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          started.resolve();
          await gate.promise;
          yield* [];
        },
        async result() {
          return fauxAssistantMessage("done");
        },
      });
      try {
        await session.send({ mode: "steer", text: "task" });
        await started.promise;
        const queued = { mode: "queue", text: "later", clientKey: "queue" };
        const first = await session.send(queued);
        const second = await session.send({ mode: "steer", text: "now" });
        const cancelled = [
          { id: second.messageId, mode: "steer", content: [{ type: "text", text: "now" }] },
          { id: first.messageId, mode: "queue", content: [{ type: "text", text: "later" }] },
        ];
        expect(
          mainAgent(await store.loadSession(session.sessionId)).pendingUserMessages.messages,
        ).toEqual(cancelled);
        if (interrupt) expect(await session.interrupt()).toEqual({ interrupted: true, cancelled });
        else expect(await session.cancelPendingMessages()).toEqual({ cancelled });
        gate.resolve();
        await session.waitForActiveWork();
        expect(mainAgent(await session.snapshot()).idleReason.status).toBe(
          interrupt ? "interrupted" : "completed",
        );
        await host.shutdown();
        host = createHost(store);
        const recovered = await host.observeSession(session.sessionId);
        expect(await recovered.send(queued)).toEqual(first);
        expect(mainAgent(await recovered.snapshot()).lifecycle).toBe("idle");
        expect(
          currentEntries(mainAgent(await recovered.snapshot())).filter(
            ({ message }) => message.role === "user",
          ),
        ).toHaveLength(1);
      } finally {
        gate.resolve();
        await host.shutdown();
      }
    },
  );

  it("preserves an unprocessed note after the handoff across restart", async () => {
    const store = new MemorySessionStore();
    let host = createHost(store);
    try {
      const session = await host.createSession(localCreateInput);
      const responses = ["first answer", "handoff"];
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage(responses.shift());
        },
      });
      await run(session, "first request");
      const { messageId } = await session.send({ mode: "record", text: "unprocessed note" });
      const previous = await session.snapshot();
      const note = currentEntries(mainAgent(previous)).at(-1);
      expect(note.id).toBe(messageId);
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      await session.compact();
      const snapshot = await session.snapshot();
      expect(deltas.reduce(applySessionProtocolDelta, previous)).toEqual(snapshot);
      const [old, current] = mainAgent(snapshot).windows;
      expect(old.entries).toEqual(currentEntries(mainAgent(previous)).slice(0, -1));
      expect(current.entries).toEqual([expect.anything(), note]);
      await host.shutdown();
      host = createHost(store);
      const recovered = await host.observeSession(session.sessionId);
      const stream = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("continued");
        },
      }));
      recovered.runtime.agent.spec.model.stream = stream;
      expect(await run(recovered)).toEqual({ status: "completed" });
      expect(stream.mock.calls[0][0].messages).toEqual(
        current.entries.map((entry) => entry.message),
      );
    } finally {
      await host.shutdown();
    }
  });

  it("continues retry from completed tool results without truncating history", async () => {
    const cwd = "/repo";
    const historyStore = new LocalHistoryStore(":memory:");
    const toolBackend = createLocalToolExecutionBackend();
    const runBash = vi.spyOn(toolBackend, "runBash").mockResolvedValue(executionResult("once"));
    const executionEnvironment = createTestExecutionEnvironment(
      { kind: "local", cwd, home: cwd },
      toolBackend,
    );
    const host = createHostForEnvironment(new MemorySessionStore(), executionEnvironment, {
      history: new HistoryManager(historyStore),
    });

    try {
      const session = await host.createSession({
        executionEnvironment: { kind: "local", cwd },
        attributes: { source: "test" },
      });
      const toolCall = fauxToolCall(
        "bash",
        { command: "printf once", timeout: 5000 },
        { id: "retry-tool" },
      );
      const toolMessage = fauxAssistantMessage([toolCall], { stopReason: "toolUse" });
      const interruptedMessage = fauxAssistantMessage("interrupted", { stopReason: "aborted" });
      const completedMessage = fauxAssistantMessage("continued");
      const secondSubturnStarted = deferred();
      const contexts = [];
      let subturn = 0;
      session.runtime.agent.spec.model.stream = (context, options) => {
        contexts.push(context);
        subturn += 1;
        if (subturn === 1) {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: "toolcall_start", contentIndex: 0, partial: toolMessage };
              yield {
                type: "toolcall_end",
                contentIndex: 0,
                toolCall,
                partial: toolMessage,
              };
            },
            async result() {
              return toolMessage;
            },
          };
        }
        if (subturn === 2) {
          secondSubturnStarted.resolve();
          return {
            async *[Symbol.asyncIterator]() {
              if (!options.signal.aborted) {
                await new Promise((resolve) =>
                  options.signal.addEventListener("abort", resolve, { once: true }),
                );
              }
            },
            async result() {
              return interruptedMessage;
            },
          };
        }
        return {
          async *[Symbol.asyncIterator]() {},
          async result() {
            return completedMessage;
          },
        };
      };

      const firstTurn = run(session, "run the tool");
      await secondSubturnStarted.promise;
      expect(runBash).toHaveBeenCalledOnce();
      expect((await session.interrupt()).interrupted).toBe(true);
      await expect(firstTurn).resolves.toMatchObject({ status: "interrupted" });

      const snapshotBeforeRetry = await session.snapshot();
      const runtimeIdsBeforeRetry = session.runtime.rawHistoryEntries.map((entry) => entry.id);
      const transcriptBeforeRetry = await historyStore.read({
        sessionId: session.sessionId,
        limit: 10,
      });

      await expect(run(session)).resolves.toMatchObject({ status: "completed" });

      const snapshotAfterRetry = await session.snapshot();
      const transcriptAfterRetry = await historyStore.read({
        sessionId: session.sessionId,
        limit: 10,
      });
      expect(
        currentEntries(mainAgent(snapshotAfterRetry))
          .slice(0, currentEntries(mainAgent(snapshotBeforeRetry)).length)
          .map((message) => message.id),
      ).toEqual(currentEntries(mainAgent(snapshotBeforeRetry)).map((message) => message.id));
      expect(
        session.runtime.rawHistoryEntries
          .slice(0, runtimeIdsBeforeRetry.length)
          .map((entry) => entry.id),
      ).toEqual(runtimeIdsBeforeRetry);
      expect(transcriptAfterRetry.entries.slice(0, transcriptBeforeRetry.entries.length)).toEqual(
        transcriptBeforeRetry.entries,
      );
      expect(runBash).toHaveBeenCalledOnce();
      expect(contexts[2].messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
      ]);
      expect(contexts[2].messages[1].content).toContainEqual(
        expect.objectContaining({ type: "toolCall", id: toolCall.id }),
      );
      expect(contexts[2].messages[2]).toMatchObject({
        role: "toolResult",
        toolCallId: toolCall.id,
      });
    } finally {
      await host.shutdown();
    }
  });

  it("publishes the same idle failure that is stored after steering", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    let projected = await hostedSession.snapshot();
    hostedSession.onDelta((delta) => {
      projected = applySessionProtocolDelta(projected, delta);
    });
    const persistenceReached = deferred();
    const releasePersistence = deferred();
    const finalText = "after steering";
    const commitSessionBatch = store.commitSessionBatch.bind(store);
    let recorded = 0;
    let injectedFailure = false;
    store.commitSessionBatch = vi.fn(async (header, batch) => {
      if (batch.events.some((event) => event.type === "input.recorded") && ++recorded === 2) {
        persistenceReached.resolve();
        await releasePersistence.promise;
      }
      const hasFinalMessage = batch.events.some(
        (event) =>
          event.type === "assistant.completed" &&
          event.content.some((block) => block.text === finalText),
      );
      if (!injectedFailure && hasFinalMessage) {
        injectedFailure = true;
        throw new Error("steering event sink failed");
      }
      await commitSessionBatch(header, batch);
    });
    hostedSession.runtime.agent.spec.model.stream = vi
      .fn()
      .mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("before steering");
        },
      }))
      .mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage(finalText);
        },
      }));

    const accepted = await hostedSession.send({ mode: "steer", text: "Fail after steering" });
    const steering = await hostedSession.send({ mode: "steer", text: "change direction" });
    await persistenceReached.promise;
    releasePersistence.resolve();
    await hostedSession.waitForActiveWork();
    const snapshot = await hostedSession.snapshot();
    expect(mainAgent(snapshot).idleReason).toEqual({
      status: "failed",
      message: "steering event sink failed",
    });
    expect(
      currentEntries(mainAgent(snapshot))
        .filter(({ message }) => message.role === "user")
        .map(({ id }) => id),
    ).toEqual([accepted.messageId, steering.messageId]);
    expect(projected).toEqual(snapshot);
    await expect(store.loadSession(hostedSession.sessionId)).resolves.toEqual(snapshot);
    await host.shutdown();
  });

  it("attributes main runtime usage exactly once", async () => {
    const recordUsage = vi.fn();
    const host = createHost(new MemorySessionStore(), { recordUsage });
    const hostedSession = await host.createSession(localCreateInput);
    const message = structuredClone(fauxAssistantMessage("measured"));
    message.usage.cost.input = message.usage.cost.total = 0.25;
    hostedSession.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return message;
      },
    });

    await run(hostedSession, "measure usage");

    expect(recordUsage).toHaveBeenCalledOnce();
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: hostedSession.sessionId,
        personaId: hostedSession.runtime.persona.id,
        agent: { type: "main" },
        cost: { total: 0.25 },
      }),
    );
    await host.shutdown();
  });

  it.each(["success", "failure"])(
    "excludes composed model usage from session accounting after program %s",
    async (ending) => {
      const store = new MemorySessionStore();
      const recordUsage = vi.fn();
      const host = createHost(store, {
        config: { apiKeys: { openrouter: "test-key" } },
        recordUsage,
      });
      const fetchImpl = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          model: "openai/gpt-6-luna",
          usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12, cost: 0.02 },
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "sampled" } }],
        }),
      );
      try {
        const session = await host.createSession(localCreateInput);
        let projected = await session.snapshot();
        session.onDelta((delta) => {
          projected = applySessionProtocolDelta(projected, delta);
        });
        const call = fauxToolCall(
          "code",
          {
            timeout: 10_000,
            code: `import * as models from "@tau/models"; import { printText } from "@tau/core"; const result = await models.chat("sample", { model: "openai/gpt-6-luna" }); printText(JSON.stringify(result.usage)); ${ending === "failure" ? 'throw new Error("later failure")' : ""}`,
          },
          { id: "sampling-call" },
        );
        const toolMessage = fauxAssistantMessage([call], { stopReason: "toolUse" });
        const responses = [toolMessage, fauxAssistantMessage("finished")];
        session.runtime.agent.spec.model.stream = () => {
          const response = responses.shift();
          return {
            async *[Symbol.asyncIterator]() {
              if (response === toolMessage) {
                yield { type: "toolcall_start", contentIndex: 0, partial: response };
                yield { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: response };
              }
            },
            async result() {
              return response;
            },
          };
        };
        await run(session, "sample explicitly");
        const snapshot = await session.snapshot();
        expect(snapshot.costTotal).toBe(0);
        expect(projected).toEqual(snapshot);
        expect(mainAgent(snapshot).tools[call.id].status).toBe(
          ending === "failure" ? "failed" : "succeeded",
        );
        expect(
          recordUsage.mock.calls.filter(([entry]) => entry.provider === "openrouter"),
        ).toHaveLength(0);
        expect(fetchImpl).toHaveBeenCalledOnce();
        await host.shutdown();
        const recoveredHost = createHost(store, { recordUsage });
        try {
          const recovered = await recoveredHost.observeSession(session.sessionId);
          expect((await recovered.snapshot()).costTotal).toBe(0);
          expect(
            recordUsage.mock.calls.filter(([entry]) => entry.provider === "openrouter"),
          ).toHaveLength(0);
        } finally {
          await recoveredHost.shutdown();
        }
      } finally {
        fetchImpl.mockRestore();
        await host.shutdown();
      }
    },
  );

  it("rejects an exec when the backend resolves after interruption, without pausing automatic turns", async () => {
    const store = new MemorySessionStore();
    const toolBackend = createLocalToolExecutionBackend();
    const execStarted = deferred();
    vi.spyOn(toolBackend, "runBash").mockImplementation(
      (_command, options) =>
        new Promise((resolve) => {
          execStarted.resolve();
          options.signal.addEventListener(
            "abort",
            () =>
              resolve({
                output: "",
                stdout: "",
                stderr: "",
                exitCode: null,
                truncated: false,
                timedOut: false,
                aborted: true,
                closeSignal: null,
              }),
            { once: true },
          );
        }),
    );
    const executionEnvironment = createTestExecutionEnvironment(
      { kind: "local", cwd: "/repo", home: "/home/user" },
      toolBackend,
    );
    const host = createHostForEnvironment(store, executionEnvironment);
    const hostedSession = await host.createSession(localCreateInput);

    try {
      const exec = hostedSession.exec({ command: "sleep forever" });
      await execStarted.promise;

      expect(hostedSession.interruptActiveWork()).toBe(true);
      await expect(exec).rejects.toMatchObject({ name: "AbortError" });

      const stream = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("handled");
        },
      }));
      hostedSession.runtime.agent.spec.model.stream = stream;
      hostedSession.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
      await hostedSession.waitForActiveWork();
    } finally {
      await host.shutdown();
    }
  });

  it("aborts and settles active samples before host shutdown", async () => {
    const store = new MemorySessionStore();
    const executionEnvironment = createTestExecutionEnvironment();
    let sampleSettled = false;
    executionEnvironment.dispose = vi.fn(async () => {
      expect(sampleSettled).toBe(true);
    });
    const host = createHostForEnvironment(store, executionEnvironment);
    const hostedSession = await host.createSession(localCreateInput);
    const sampleStarted = deferred();
    hostedSession.runtime.agent.spec.model.stream = (_context, options) => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        sampleStarted.resolve();
        await new Promise((resolve) => {
          if (options.signal.aborted) {
            resolve();
            return;
          }
          options.signal.addEventListener("abort", resolve, { once: true });
        });
        sampleSettled = true;
        return fauxAssistantMessage("sampled");
      },
    });

    const sample = hostedSession.sample({
      context: { systemPrompt: "Sample in isolation.", messages: [] },
      options: {},
    });
    const sampleResult = expect(sample).rejects.toMatchObject({ name: "AbortError" });
    await sampleStarted.promise;

    await host.shutdown();
    await sampleResult;
    expect(executionEnvironment.dispose).toHaveBeenCalledTimes(1);
  });

  it("persists the same provider-failed terminal state published to observers", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    let observedSnapshot = await hostedSession.snapshot();
    hostedSession.onDelta((delta) => {
      observedSnapshot = applySessionProtocolDelta(observedSnapshot, delta);
    });
    const providerError = `stream failed ${"x".repeat(3_000)} request-id-89abde88`;
    const streamError = new Error(providerError);
    const partial = fauxAssistantMessage("partial response");
    hostedSession.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "text_delta",
          contentIndex: 0,
          delta: "partial response",
          partial,
        };
        throw streamError;
      },
      async result() {
        throw streamError;
      },
    });

    await expect(run(hostedSession, "fail after streaming")).resolves.toEqual({
      status: "failed",
      message: providerError,
      details: { kind: "providerError", stopReason: "error" },
    });

    const persistedSnapshot = await store.loadSession(hostedSession.sessionId);
    const observedAssistant = currentEntries(mainAgent(observedSnapshot)).find(
      (message) => message.message.role === "assistant",
    );
    const persistedAssistant = currentEntries(mainAgent(persistedSnapshot)).find(
      (message) => message.message.role === "assistant",
    );
    expect(mainAgent(observedSnapshot).lifecycle).toBe("idle");
    expect(mainAgent(persistedSnapshot).lifecycle).toBe("idle");
    expect(observedAssistant).toMatchObject({
      message: {
        stopReason: "error",
        errorMessage: providerError,
        content: [{ type: "text", text: "partial response" }],
      },
    });
    expect(persistedAssistant).toEqual(observedAssistant);

    expect(mainAgent(persistedSnapshot).timeline).toEqual(mainAgent(observedSnapshot).timeline);
    expect(mainAgent(observedSnapshot).timeline.items.some((item) => item.type === "notice")).toBe(
      false,
    );

    await host.shutdown();
  });

  it("persists interrupted assistant state without duplicate timeline feedback", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    let observedSnapshot = await hostedSession.snapshot();
    hostedSession.onDelta((delta) => {
      observedSnapshot = applySessionProtocolDelta(observedSnapshot, delta);
    });
    hostedSession.runtime.agent.spec.model.stream = (_context, options) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise((resolve) =>
          options.signal.addEventListener("abort", resolve, { once: true }),
        );
      },
      async result() {
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    });

    const turn = run(hostedSession, "wait");
    await vi.waitFor(() => expect(hostedSession.runtime.isTurnRunning).toBe(true));
    expect((await hostedSession.interrupt()).interrupted).toBe(true);
    await expect(turn).resolves.toEqual({ status: "interrupted" });

    const persistedSnapshot = await store.loadSession(hostedSession.sessionId);
    expect(mainAgent(persistedSnapshot).timeline).toEqual(mainAgent(observedSnapshot).timeline);
    expect(mainAgent(observedSnapshot).timeline.items.some((item) => item.type === "notice")).toBe(
      false,
    );

    await host.shutdown();
  });

  it("omits custom model headers from protocol snapshots", async () => {
    const store = new MemorySessionStore();
    const persona = {
      ...personas[0],
      model: {
        ...personas[0].model,
        headers: { authorization: "Bearer secret", "x-custom": "secret" },
      },
    };
    const host = createHost(store, { persona, personas: [persona] });

    const hostedSession = await host.createSession(localCreateInput);
    const snapshot = await hostedSession.snapshot();

    const { headers, ...model } = persona.model;
    expect(hostedSession.runtime.persona.model.headers).toEqual(headers);
    expect(mainAgent(snapshot).model).toEqual(model);
    expect(mainAgent(snapshot).model).not.toHaveProperty("headers");
    expect(JSON.stringify(await store.loadSession(snapshot.sessionId))).not.toContain(
      "Bearer secret",
    );
    await host.shutdown();
  });

  it.each([false, true])(
    "budgets concurrent steers together and keeps them cancellable during compaction (replace: %s)",
    async (replace) => {
      const host = createHost(new MemorySessionStore());
      const release = deferred();
      try {
        const session = await host.createSession({
          ...localCreateInput,
          autoCompactThresholdTokens: 50_000,
        });
        const { model } = session.runtime.persona;
        const first = fauxAssistantMessage("answer");
        const started = deferred();
        const replies = [
          {
            ...first,
            model: model.id,
            provider: model.provider,
            api: model.api,
            usage: { ...first.usage, input: 49_900, output: 1, totalTokens: 49_901 },
          },
          fauxAssistantMessage("handoff"),
          fauxAssistantMessage("done"),
        ];
        const stream = vi.fn(() => ({
          async *[Symbol.asyncIterator]() {},
          async result() {
            if (replies.length === 2) {
              started.resolve();
              await release.promise;
            }
            return replies.shift();
          },
        }));
        session.runtime.agent.spec.model.stream = stream;
        await run(session, "original");
        const steer = (text) => session.send({ mode: "steer", text });
        const original = ["tiny", "x".repeat(8_000)];
        const sent = await Promise.all(original.map(steer));
        await started.promise;
        const expected = replace ? ["change", "direction"] : original;
        if (replace) {
          const { cancelled } = await session.cancelPendingMessages();
          expect(cancelled.map(({ id }) => id)).toEqual(sent.map(({ messageId }) => messageId));
          await Promise.all(expected.map(steer));
        }
        release.resolve();
        await session.waitForActiveWork();
        expect(stream).toHaveBeenCalledTimes(3);
        const [handoff, ...inputs] = stream.mock.calls[2][0].messages;
        expect(handoff.content[1].text).toContain("handoff");
        expect(inputs.map((message) => message.content[0].text)).toEqual(expected);
      } finally {
        release.resolve();
        await host.shutdown();
      }
    },
  );

  it("replays compacted windows, keeping original messages and client keys", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-windows-"));
    let store = new FileSessionStore({ directory });
    let host = createHost(store);
    try {
      let session = await host.createSession({
        ...localCreateInput,
        autoCompactThresholdTokens: 50000,
      });
      const id = session.sessionId;
      const path = join(directory, `${Buffer.from(id).toString("base64url")}.jsonl`);
      const first = structuredClone(fauxAssistantMessage("first answer"));
      Object.assign(first, {
        model: personas[0].model.id,
        provider: personas[0].model.provider,
        api: personas[0].model.api,
      });
      first.usage.input = 60000;
      first.usage.totalTokens = 60001;
      const replies = [
        first,
        fauxAssistantMessage("first handoff"),
        fauxAssistantMessage("second answer"),
        fauxAssistantMessage("second handoff"),
        fauxAssistantMessage("third answer"),
      ];
      const stream = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return replies.shift();
        },
      }));
      session.runtime.agent.spec.model.stream = stream;
      for (const [historyEntryId, text] of [
        ["one", "first request"],
        ["two", "don't push"],
      ]) {
        await session.send({ text, mode: "steer", clientKey: historyEntryId });
        await session.waitForActiveWork();
      }
      expect(JSON.stringify(stream.mock.calls[1][0].messages)).not.toContain("don't push");
      const next = stream.mock.calls[2][0].messages;
      expect(next).toHaveLength(2);
      expect(next[0].content[1].text).toContain("first handoff");
      expect(next[1].content[0].text).toBe("don't push");
      const lines = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
      expect(lines[1].events.map((event) => event.type)).toEqual([
        "session.initialized",
        "agent.created",
      ]);
      expect(lines[2].events.map((event) => event.type)).toEqual([
        "input.accepted",
        "agent.started",
      ]);
      const handoff = lines
        .slice(1)
        .flatMap((line) => line.events)
        .find((event) => event.type === "context.compacted");
      expect(handoff.content).toEqual(next[0].content);
      const two = (await session.snapshot()).clientKeys.two;
      await session.compact();
      const sent = await session.send({ text: "third request", mode: "steer", clientKey: "three" });
      await session.waitForActiveWork();
      const before = await session.snapshot();
      expect(mainAgent(before).windows.map((window) => window.entries.length)).toEqual([2, 3, 3]);
      const restart = async () => {
        await host.shutdown();
        store = new FileSessionStore({ directory });
        host = createHost(store);
        session = await host.observeSession(id);
        return session.runtime.supervisor.transcript(id);
      };
      const log = await restart();
      expect(log.items.map((i) => i.epoch)).toEqual([1, 1, 2, 2, 2, 3, 3, 3]);
      const lookup = await session.runtime.agent.spec.tools.get("code").execute(
        fauxToolCall("code", {
          timeout: 10000,
          code: `import {get,read} from "@tau/transcript";
        import {printText} from "@tau/core";
        const page=await read({before:"${two}",limit:1});
        printText((await get(page.entries[0].id)).content[1].text);`,
        }),
        {
          agentId: id,
          turnId: "turn",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(lookup.outcome).toBe("succeeded");
      expect(JSON.stringify(lookup)).toContain("first handoff");
      expect(log.items[1].id).toBe(handoff.throughMessageId);
      expect(log.items[3].id).toBe(two);
      expect(log.items[3].message.content[0].text).toBe("don't push");
      expect(mainAgent(await session.snapshot()).windows).toEqual(mainAgent(before).windows);
      await expect(
        session.send({ clientKey: "three", mode: "steer", text: "third request" }),
      ).resolves.toEqual(sent);
    } finally {
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retains the timeline while replacing model context on manual compaction", async () => {
    const host = createHost(new MemorySessionStore());
    const hostedSession = await host.createSession(localCreateInput);
    const responses = [
      fauxAssistantMessage("first response"),
      fauxAssistantMessage("compacted summary"),
    ];
    hostedSession.runtime.agent.spec.model.stream = () => {
      const response = responses.shift();
      if (!response) throw new Error("unexpected model call");
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          return response;
        },
      };
    };

    await hostedSession.send({ text: "compact me", mode: "steer" });
    await hostedSession.waitForActiveWork();
    await hostedSession.recordHistoryFailure("old epoch warning");
    const previousSnapshot = await hostedSession.snapshot();
    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));

    const { revision } = await hostedSession.compact();
    const compacted = await hostedSession.snapshot();
    expect(compacted.revision).toBe(revision);

    expect(
      mainAgent(compacted).timeline.items.slice(
        0,
        mainAgent(previousSnapshot).timeline.items.length,
      ),
    ).toEqual(mainAgent(previousSnapshot).timeline.items);
    expect(currentEntries(mainAgent(compacted))).toHaveLength(1);
    const operation = Object.values(mainAgent(compacted).operations).at(-1);
    expect(operation).toMatchObject({ kind: "manualCompaction", status: "succeeded" });
    expect(deltas.at(-1).events).toMatchObject([
      {
        type: "context.compacted",
        throughMessageId: currentEntries(mainAgent(previousSnapshot)).at(-1).id,
      },
      { type: "operation.finished", operationId: operation.id, outcome: { status: "succeeded" } },
    ]);

    await host.shutdown();
  });

  it("settles a failed manual handoff write without replacing the current window", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    try {
      const session = await host.createSession(localCreateInput);
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("answer");
        },
      });
      await run(session, "first request");
      const before = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const commit = store.commitSessionBatch.bind(store);
      let failed = false;
      vi.spyOn(store, "commitSessionBatch").mockImplementation(async (header, batch) => {
        if (!failed && batch.events.some((event) => event.type === "context.compacted")) {
          failed = true;
          throw new Error("handoff write failed");
        }
        await commit(header, batch);
      });
      await expect(session.compact()).rejects.toThrow("handoff write failed");
      const after = await session.snapshot();
      expect(mainAgent(after).windows).toEqual(mainAgent(before).windows);
      expect(Object.values(mainAgent(after).operations)).toMatchObject([
        { kind: "manualCompaction", status: "failed" },
      ]);
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(after);
      expect(await store.loadSession(session.sessionId)).toEqual(after);
      await session.compact();
      expect(mainAgent(await session.snapshot()).windows).toHaveLength(2);
    } finally {
      await host.shutdown();
    }
  });

  it.each(["compact", "reload"])(
    "requires recovery when neither outcome of %s can be saved",
    async (method) => {
      const store = new MemorySessionStore();
      const host = createHost(store);
      const session = await host.createSession(localCreateInput);
      const { sessionId } = session;
      const client = await createTauSdkClientFromTransport(
        new InProcessSessionProtocolTransport({ host }),
      );
      try {
        session.runtime.agent.spec.model.stream = () => ({
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("answer");
          },
        });
        await run(session, "first request");
        const observed = await client.sessions.observe(sessionId);
        const commit = store.commitSessionBatch.bind(store);
        const writes = vi.spyOn(store, "commitSessionBatch").mockImplementation((header, batch) => {
          if (batch.events.some((event) => event.type === "operation.finished"))
            throw new Error("storage offline");
          return commit(header, batch);
        });
        await expect(observed[method]()).rejects.toThrow();
        writes.mockRestore();
        expect(observed.state.unavailable[sessionId]).toBeTruthy();
        const saved = await store.loadSession(sessionId);
        expect(saved.unavailable).toEqual({});
        expect(Object.values(mainAgent(saved).operations)).toMatchObject([{ status: "running" }]);
        await expect(observed.send("next")).rejects.toThrow();
        await expect(observed.setPersona(personas[0].id)).rejects.toThrow();
        session.runtime.notifications.add("child finished");
        await session.waitForActiveWork();
        const notified = await store.loadSession(sessionId);
        expect(notified.agents).toEqual(saved.agents);
        expect(notified.inbox).toMatchObject([{ title: "child finished", delivered: false }]);
        await observed.unobserve();
        host.releaseSession(session);
        await client.sessions.collect(sessionId);
        const recovered = await client.sessions.observe(sessionId);
        expect(Object.values(mainAgent(recovered.state).operations)).toMatchObject([
          { status: "cancelled", reason: "sessionRecovered" },
        ]);
        await recovered.send("after recovery", { mode: "record" });
      } finally {
        await client.close();
        await host.shutdown();
      }
    },
  );

  it("keeps the session usable when interrupted during final compaction persistence", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    const responses = [
      fauxAssistantMessage("first response"),
      fauxAssistantMessage("compacted summary"),
      fauxAssistantMessage("response after compaction"),
    ];
    hostedSession.runtime.agent.spec.model.stream = () => {
      const response = responses.shift();
      if (!response) throw new Error("unexpected model call");
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          return response;
        },
      };
    };

    await expect(run(hostedSession, "compact me")).resolves.toMatchObject({ status: "completed" });
    const previousSnapshot = await hostedSession.snapshot();
    const persistenceReached = deferred();
    const releasePersistence = deferred();
    const commitSessionBatch = store.commitSessionBatch.bind(store);
    let paused = false;
    store.commitSessionBatch = vi.fn(async (header, batch) => {
      if (!paused && batch.events.some((event) => event.type === "context.compacted")) {
        paused = true;
        persistenceReached.resolve();
        await releasePersistence.promise;
      }
      return await commitSessionBatch(header, batch);
    });
    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));

    const compaction = hostedSession.compact();
    await persistenceReached.promise;
    expect(hostedSession.interruptActiveWork()).toBe(true);
    releasePersistence.resolve();

    const { revision } = await compaction;
    const compacted = await hostedSession.snapshot();
    expect(compacted.revision).toBe(revision);
    expect(currentEntries(mainAgent(compacted))).toHaveLength(1);
    expect(deltas.reduce(applySessionProtocolDelta, previousSnapshot)).toEqual(compacted);
    await expect(store.loadSession(hostedSession.sessionId)).resolves.toEqual(compacted);
    await expect(run(hostedSession, "continue after compaction")).resolves.toMatchObject({
      status: "completed",
    });
    await host.shutdown();
  });

  it("emits runtime feedback without adding it to the timeline", async () => {
    const host = createHost(new MemorySessionStore());
    const hostedSession = await host.createSession(localCreateInput);
    const ephemeralMessages = [];
    hostedSession.onEphemeral((message) => ephemeralMessages.push(message));

    await hostedSession.enqueueRuntimeEvent({
      type: "feedback",
      tone: "default",
      title: "retrying after transient error",
      presentation: "footer",
      durationMs: 3_000,
    });

    expect(ephemeralMessages.at(-1).event).toEqual({
      type: "feedback.notice",
      tone: "default",
      title: "retrying after transient error",
      presentation: "footer",
      durationMs: 3_000,
    });
    expect(mainAgent(await hostedSession.snapshot()).timeline.items).not.toContainEqual(
      expect.objectContaining({ type: "notice" }),
    );
  });

  it("streams draft appends to clients and chains the next durable batch from the last write", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-streaming-"));
    const store = new FileSessionStore({ directory });
    const host = createHost(store);
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    const finish = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      const observed = await client.sessions.observe(session.sessionId);
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const response = fauxAssistantMessage("hello world");
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          for (const delta of ["hello", " world"]) {
            yield { type: "text_delta", contentIndex: 0, delta, partial: response };
          }
          await finish.promise;
        },
        async result() {
          return response;
        },
      });
      await observed.send("start");
      await vi.waitFor(() =>
        expect(mainAgent(observed.state).draft?.message.content).toEqual([
          { type: "text", text: "hello world" },
        ]),
      );
      const live = await session.snapshot();
      expect(observed.state).toEqual(live);
      const previews = deltas
        .flatMap((delta) => delta.events)
        .filter((event) => event.type === "assistant.preview");
      expect(previews.map((event) => event.text)).toEqual([
        { append: "hello" },
        { append: " world" },
      ]);
      const replay = () => new FileSessionStore({ directory }).loadSession(session.sessionId);
      const stored = await replay();
      expect(mainAgent(stored).draft).toEqual({
        ...mainAgent(live).draft,
        message: { ...mainAgent(live).draft.message, content: [] },
      });
      expect(stored.revision).toBe(live.revision - previews.length);
      const pending = await observed.send("later", { mode: "queue", clientKey: "pending" });
      expect(observed.state).toEqual(await session.snapshot());
      const queued = await replay();
      expect(queued.revision).toBe(observed.state.revision);
      expect(mainAgent(queued).pendingUserMessages).toEqual(
        mainAgent(observed.state).pendingUserMessages,
      );
      expect(queued.clientKeys.pending).toBe(pending.messageId);
      expect(mainAgent(queued).draft.message.content).toEqual([]);
      finish.resolve();
      expect(await observed.waitForIdle()).toEqual({ status: "completed" });
      expect(observed.state).toEqual(await session.snapshot());
      expect(await replay()).toEqual(observed.state);
    } finally {
      finish.resolve();
      await client.close();
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("serializes a pending user write with a later live tool preview", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const started = deferred();
    const finish = deferred();
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {
        started.resolve();
        await finish.promise;
        yield* [];
      },
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    await session.send({ mode: "steer", text: "task" });
    await started.promise;
    const before = await session.snapshot();
    const deltas = [];
    session.onDelta((delta) => deltas.push(delta));
    const gate = store.blockNextCommit();
    try {
      const record = session.send({ mode: "record", text: "persist in order" });
      await gate.started;
      const preview = session.enqueueRuntimeEvent({
        type: "tool_call_streaming",
        historyEntryId: mainAgent(before).draft.id,
        contentIndex: 0,
        toolCallId: "ordered-tool",
        toolName: "bash",
      });
      await Promise.resolve();
      expect(deltas).toEqual([]);
      gate.release();
      await Promise.all([record, preview]);
      expect(deltas.map((delta) => delta.events.map((event) => event.type))).toEqual([
        ["input.accepted"],
        ["tool.previewed"],
      ]);
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(await session.snapshot());
      expect(await store.loadSession(session.sessionId)).toEqual(
        applySessionProtocolDelta(before, deltas[0]),
      );
      finish.resolve();
      await session.waitForActiveWork();
      expect(await store.loadSession(session.sessionId)).toEqual(await session.snapshot());
    } finally {
      gate.release();
      finish.resolve();
      await host.shutdown();
    }
  });

  it.each(["main", "worker"])(
    "settles the %s agent and never executes a call whose start could not be saved",
    async (target) => {
      const store = new MemorySessionStore();
      const backend = createLocalToolExecutionBackend();
      backend.runBash = vi.fn();
      const host = createHostForEnvironment(
        store,
        createTestExecutionEnvironment({ kind: "local", cwd: "/repo", home: "/repo" }, backend),
      );
      try {
        const session = await host.createSession(localCreateInput);
        await session.snapshot();
        const commit = store.commitSessionBatch.bind(store);
        let failed = false;
        store.commitSessionBatch = async (header, batch) => {
          if (!failed && batch.events.some((event) => event.type === "tool.started")) {
            failed = true;
            throw new Error("injected start write failure");
          }
          await commit(header, batch);
        };
        const { id, agent } =
          target === "worker"
            ? spawnNative(session, "run bash")
            : { id: session.sessionId, agent: session.runtime.agent };
        const call = fauxToolCall(
          "bash",
          { command: "printf never", timeout: 5000 },
          { id: "failed-start" },
        );
        const response = fauxAssistantMessage([call], { stopReason: "toolUse" });
        agent.spec.model.stream = () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "toolcall_start", partial: response, contentIndex: 0 };
            yield { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: response };
          },
          async result() {
            return response;
          },
        });
        const supervisor = session.runtime.supervisor;
        if (target === "worker") await supervisor.waitForAgents([id]);
        else await run(session, "run bash");
        const stopped = (await session.snapshot()).agents[id];
        expect(failed).toBe(true);
        expect(stopped.idleReason).toMatchObject({ status: "failed" });
        expect(stopped.draft).toBeUndefined();
        expect(stopped.pendingCalls).toEqual([]);
        expect(stopped.tools[call.id]).toMatchObject({
          status: "cancelled",
          cancellation: "notStarted",
        });
        let context;
        agent.spec.model.stream = (input) => {
          context = input;
          return {
            async *[Symbol.asyncIterator]() {},
            async result() {
              return fauxAssistantMessage("done");
            },
          };
        };
        if (target === "worker") {
          await supervisor
            .scope(supervisor.mainAgentId)
            .sendInput({ id, prompt: "next", mode: "queue" });
          await supervisor.waitForAgents([id]);
        } else await run(session, "next");
        expect(JSON.stringify(context.messages)).toContain("tool-execution-record");
        const after = await session.snapshot();
        expect(after.agents[id].idleReason).toEqual({ status: "completed" });
        expect(await store.loadSession(session.sessionId)).toEqual(after);
        expect(backend.runBash).not.toHaveBeenCalled();
      } finally {
        await host.shutdown();
      }
    },
  );

  it("commits an unavailable tool call and its rejection together before the assistant finishes", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const finish = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      const call = fauxToolCall("missing", {}, { id: "unknown-call" });
      const response = fauxAssistantMessage([call], { stopReason: "toolUse" });
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const started = deferred();
      session.runtime.agent.spec.model.stream = vi
        .fn()
        .mockImplementationOnce(() => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "toolcall_start", contentIndex: 0, partial: response };
            yield { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: response };
            started.resolve();
            await finish.promise;
          },
          async result() {
            return response;
          },
        }))
        .mockImplementation(() => ({
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("done");
          },
        }));
      await session.send({ mode: "steer", text: "use unavailable tool" });
      await started.promise;
      const admission = deltas.find((delta) =>
        delta.events.some((event) => event.type === "tool.called"),
      );
      expect(admission.events).toMatchObject([
        { type: "tool.called", call },
        {
          type: "tool.completed",
          outcome: "blocked",
          result: { toolCallId: call.id, isError: true },
        },
      ]);
      const stored = await store.loadSession(session.sessionId);
      expect(stored).toEqual(await session.snapshot());
      expect(mainAgent(stored).pendingCalls).toMatchObject([
        { call, started: false, result: { isError: true } },
      ]);
      finish.resolve();
      await session.waitForActiveWork();
      const after = mainAgent(await session.snapshot());
      expect(after.idleReason).toEqual({ status: "completed" });
      expect(after.tools[call.id].status).toBe("blocked");
      expect(
        currentEntries(after).filter(({ message }) => message.role === "toolResult"),
      ).toMatchObject([
        { id: after.tools[call.id].resultMessageId, message: admission.events[1].result },
      ]);
    } finally {
      finish.resolve();
      await host.shutdown();
    }
  });

  it("publishes later streamed tool calls as queued before they execute", async () => {
    const cwd = "/repo";
    const firstCompleted = deferred();
    const buffered = deferred();
    const backend = createLocalToolExecutionBackend();
    backend.runBash = vi.fn(async (command) => {
      if (command === "first") await firstCompleted.promise;
      // Keep the unique text outside the card preview so only the result stores it.
      const padding = "x\n".repeat(10);
      return executionResult(`${padding}${command}-unique-output\n${padding}`);
    });
    const executionEnvironment = createTestExecutionEnvironment(
      { kind: "local", cwd, home: cwd },
      backend,
    );
    const directory = mkdtempSync(join(tmpdir(), "tau-tool-log-"));
    const host = createHostForEnvironment(
      new FileSessionStore({ directory }),
      executionEnvironment,
    );

    try {
      const hostedSession = await host.createSession({
        executionEnvironment: { kind: "local", cwd },
        attributes: { source: "test" },
      });
      const firstCall = fauxToolCall(
        "bash",
        { command: "first", timeout: 5000 },
        { id: "first-call" },
      );
      const secondCall = fauxToolCall(
        "bash",
        { command: "second", timeout: 5000 },
        { id: "second-call" },
      );
      const preamble = {
        type: "text",
        text: "running commands",
        textSignature: "message-id",
        extra: { phase: "commentary" },
      };
      const toolMessage = fauxAssistantMessage([preamble, firstCall, secondCall], {
        stopReason: "toolUse",
      });
      const finalMessage = fauxAssistantMessage("done");
      const responses = [toolMessage, finalMessage];

      hostedSession.runtime.agent.spec.model.stream = () => {
        const response = responses.shift();
        return {
          async *[Symbol.asyncIterator]() {
            if (response !== toolMessage) {
              return;
            }
            const streamed = { ...structuredClone(preamble), text: "running" };
            const firstPartial = { ...toolMessage, content: [streamed, firstCall] };
            yield {
              type: "text_delta",
              contentIndex: 0,
              delta: streamed.text,
              partial: firstPartial,
            };
            yield {
              type: "text_end",
              contentIndex: 0,
              content: preamble.text,
              partial: firstPartial,
            };
            streamed.extra.phase = "changed after text_end";
            yield { type: "toolcall_start", contentIndex: 1, partial: firstPartial };
            yield {
              type: "toolcall_end",
              contentIndex: 1,
              toolCall: firstCall,
              partial: firstPartial,
            };
            yield { type: "toolcall_start", contentIndex: 2, partial: toolMessage };
            yield {
              type: "toolcall_end",
              contentIndex: 2,
              toolCall: secondCall,
              partial: toolMessage,
            };
            await buffered.promise;
          },
          async result() {
            return response;
          },
        };
      };

      const before = await hostedSession.snapshot();
      const deltas = [];
      const events = [];

      const firstStarted = deferred();
      const secondQueued = deferred();
      hostedSession.onDelta((delta) => {
        deltas.push(delta);
        for (const change of delta.events) {
          if (change.type === "tool.completed") buffered.resolve();
          if (change.type !== "tool.activity") continue;
          const event = change.activity;
          events.push(event);
          if (event.type === "bash_started" && event.toolCallId === firstCall.id) {
            firstStarted.resolve();
          } else if (event.type === "tool_call_queued" && event.toolCallId === secondCall.id) {
            secondQueued.resolve();
          }
        }
      });

      const turn = run(hostedSession, "run both");
      await Promise.all([firstStarted.promise, secondQueued.promise]);

      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "tool_call_queued", toolCallId: firstCall.id }),
          expect.objectContaining({ type: "bash_started", toolCallId: firstCall.id }),
          expect.objectContaining({ type: "tool_call_queued", toolCallId: secondCall.id }),
        ]),
      );
      expect(events).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "bash_execution", toolCallId: firstCall.id }),
        ]),
      );
      expect(events).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "bash_started", toolCallId: secondCall.id }),
        ]),
      );

      expect(backend.runBash).toHaveBeenCalledTimes(1);
      firstCompleted.resolve();
      await turn;
      expect(backend.runBash).toHaveBeenCalledTimes(2);
      const after = await hostedSession.snapshot();
      expect(mainAgent(after).facets[`tool-ui-${firstCall.id}`].version).toBe(
        TOOL_UI_FACET_VERSION,
      );
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(after);
      expect(await new FileSessionStore({ directory }).loadSession(after.sessionId)).toEqual(after);
      // Restart from the prefix written while the provider was still streaming.
      const name = `${Buffer.from(after.sessionId).toString("base64url")}.jsonl`;
      const lines = readFileSync(join(directory, name), "utf8").trimEnd().split("\n");
      expect(lines.join("\n").split("first-unique-output")).toHaveLength(2);
      const completion = deltas
        .flatMap((delta) => delta.events)
        .find((event) => event.type === "assistant.completed");
      expect(completion.content[0]).toEqual({ type: "reference", contentIndex: 0 });
      const gap = join(directory, "missing-event");
      mkdirSync(gap);
      writeFileSync(join(gap, name), `${lines.toSpliced(2, 1).join("\n")}\n`);
      await expect(
        new FileSessionStore({ directory: gap }).loadSession(after.sessionId),
      ).rejects.toThrow();
      for (const boundary of [
        "tool.called",
        "tool.started",
        "tool.completed",
        "assistant.completed",
        "tool.recorded",
      ]) {
        const index = lines.findIndex((line) =>
          JSON.parse(line).events?.some((c) => c.type === boundary),
        );
        expect(index).toBeGreaterThan(0);
        const crashed = join(directory, boundary);
        mkdirSync(crashed);
        writeFileSync(join(crashed, name), `${lines.slice(0, index + 1).join("\n")}\n`);
        const restarted = createHostForEnvironment(
          new FileSessionStore({ directory: crashed }),
          executionEnvironment,
        );
        try {
          const reopened = await restarted.observeSession(after.sessionId);
          const recovered = await reopened.snapshot();
          const agent = mainAgent(recovered);
          const evidence = reopened.runtime.supervisor.transcript(agent.id).entries();
          expect(evidence.filter((entry) => entry.role === "toolResult")).toMatchObject(
            Object.values(agent.tools).map(({ toolCallId, status, cancellation }) => ({
              toolCallId,
              outcome: status,
              ...(cancellation ? { cancellation } : {}),
            })),
          );
          expect(agent.idleReason).toEqual({ status: "interrupted" });
          const assistant = currentEntries(agent).find(
            ({ message }) => message.role === "assistant",
          );
          expect(assistant.message.content[0]).toEqual(preamble);
          if (boundary === "tool.called" || boundary === "tool.started") {
            expect(agent.tools[firstCall.id]).toMatchObject({
              status: "cancelled",
              cancellation: boundary === "tool.called" ? "notStarted" : "mayHaveRun",
            });
          } else if (boundary === "tool.completed") {
            expect(agent.tools[firstCall.id].status).toBe("succeeded");
            expect(agent.tools[secondCall.id]).toMatchObject({
              status: "cancelled",
              cancellation: "notStarted",
            });
            const recovery = currentEntries(agent).at(-1).message.content[0].text;
            expect(recovery).toContain("first-unique-output");
            expect(
              [...recovery.matchAll(/tool-call-id="([^"]+)"/g)].map((match) => match[1]),
            ).toEqual([firstCall.id, secondCall.id]);
          } else {
            const results = currentEntries(agent).filter(
              (entry) => entry.message.role === "toolResult",
            );
            expect(results.map((entry) => entry.message.toolCallId)).toEqual([
              firstCall.id,
              secondCall.id,
            ]);
            for (const { id, message } of results)
              expect(agent.tools[message.toolCallId].resultMessageId).toBe(id);
            expect(results[0].message.content[0].text).toContain("first-unique-output");
          }
          expect(mainAgent(recovered).pendingCalls).toEqual([]);
          expect(backend.runBash).toHaveBeenCalledTimes(2);
          expect(
            await new FileSessionStore({ directory: crashed }).loadSession(after.sessionId),
          ).toEqual(recovered);
        } finally {
          await restarted.shutdown();
        }
      }
    } finally {
      buffered.resolve();
      firstCompleted.resolve();
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("publishes streamed tool identity before arguments complete without starting execution", async () => {
    const cwd = "/repo";
    const toolBackend = createLocalToolExecutionBackend();
    const writeFile = vi
      .spyOn(toolBackend, "writeFile")
      .mockImplementation(async (path) => ({ path }));
    const executionEnvironment = createTestExecutionEnvironment(
      { kind: "local", cwd, home: cwd },
      toolBackend,
    );
    const host = createHostForEnvironment(new MemorySessionStore(), executionEnvironment);

    try {
      const hostedSession = await host.createSession({
        executionEnvironment: { kind: "local", cwd },
        attributes: { source: "test" },
      });
      const content = "streamed-content-must-not-leak";
      const path = join(cwd, "notes.txt");
      const toolCall = fauxToolCall("write", { path, content }, { id: "write-call" });
      const toolMessage = fauxAssistantMessage([toolCall], { stopReason: "toolUse" });
      const finalMessage = fauxAssistantMessage("done");
      const responses = [toolMessage, finalMessage];
      const argumentsStreaming = deferred();
      const argumentsReleased = deferred();

      hostedSession.runtime.agent.spec.model.stream = () => {
        const response = responses.shift();
        return {
          async *[Symbol.asyncIterator]() {
            if (response !== toolMessage) {
              return;
            }
            const partialCall = { ...toolCall, arguments: {} };
            const partial = { ...toolMessage, content: [partialCall] };
            yield { type: "toolcall_start", contentIndex: 0, partial };
            yield {
              type: "toolcall_delta",
              contentIndex: 0,
              delta: JSON.stringify({ path }),
              partial: {
                ...partial,
                content: [{ ...partialCall, arguments: { path } }],
              },
            };
            argumentsStreaming.resolve();
            await argumentsReleased.promise;
            yield {
              type: "toolcall_delta",
              contentIndex: 0,
              delta: JSON.stringify({ content }),
              partial: toolMessage,
            };
            yield {
              type: "toolcall_end",
              contentIndex: 0,
              toolCall,
              partial: toolMessage,
            };
          },
          async result() {
            return response;
          },
        };
      };

      const deltas = [];
      hostedSession.onDelta((delta) => deltas.push(delta));
      const turn = run(hostedSession, "write the file");
      await argumentsStreaming.promise;

      const streamingSnapshot = await hostedSession.snapshot();
      expect(mainAgent(streamingSnapshot).tools[toolCall.id]).toEqual({
        id: toolCall.id,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        status: "streaming",
        origin: { messageId: expect.any(String), contentIndex: 0 },
        facetIds: [`tool-ui-${toolCall.id}`],
      });
      expect(mainAgent(streamingSnapshot).facets[`tool-ui-${toolCall.id}`].data.events).toEqual([
        expect.objectContaining({ type: "tool_call_streaming", toolCallId: toolCall.id }),
      ]);
      expect(
        mainAgent(streamingSnapshot).draft.message.content.some((item) => item.type === "toolCall"),
      ).toBe(false);
      expect(writeFile).not.toHaveBeenCalled();
      expect(JSON.stringify(deltas)).not.toContain(content);

      argumentsReleased.resolve();
      await turn;

      const finalSnapshot = await hostedSession.snapshot();
      expect(mainAgent(finalSnapshot).tools[toolCall.id]).toEqual(
        expect.objectContaining({
          status: "succeeded",
          call: { contentIndex: 0, messageId: expect.any(String) },
        }),
      );
      expect(writeFile).toHaveBeenCalledExactlyOnceWith(path, content);
    } finally {
      await host.shutdown();
    }
  });

  it("isolates the host and other observers from a delta listener that mutates and throws", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();

    const deltas = [];
    hostedSession.onDelta(({ events }) => {
      events[0].content[0].text = "mutated by observer";
      throw new Error("listener failed");
    });
    hostedSession.onDelta((delta) => deltas.push(delta));

    const accepted = await hostedSession.send({ mode: "record", text: "listener-safe" });
    expect(deltas).toHaveLength(1);
    expect(deltas[0].events).toMatchObject([
      {
        type: "input.accepted",
        messageId: accepted.messageId,
        mode: "record",
        content: [{ type: "text", text: "listener-safe" }],
      },
      { type: "input.recorded", messageId: accepted.messageId },
    ]);
    expect(await store.loadSession(hostedSession.sessionId)).toEqual(
      await hostedSession.snapshot(),
    );
    await host.shutdown();
  });

  it("keeps steering sent while the previous input is being moved into history", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);

    try {
      const hostedSession = await host.createSession(localCreateInput);
      await hostedSession.snapshot();
      const persistenceReached = deferred();
      const releasePersistence = deferred();
      const commitSessionBatch = store.commitSessionBatch.bind(store);
      let recorded = 0;
      store.commitSessionBatch = vi.fn(async (header, batch) => {
        if (batch.events.some((event) => event.type === "input.recorded") && ++recorded === 2) {
          persistenceReached.resolve();
          await releasePersistence.promise;
        }
        await commitSessionBatch(header, batch);
      });
      const modelGates = [deferred(), deferred(), deferred()];
      const modelStarts = [deferred(), deferred(), deferred()];
      let modelCall = 0;
      hostedSession.runtime.agent.spec.model.stream = () => {
        const index = modelCall++;
        const response = fauxAssistantMessage(`response ${index + 1}`);
        return {
          async *[Symbol.asyncIterator]() {
            modelStarts[index].resolve();
            await modelGates[index].promise;
            yield* [];
          },
          async result() {
            return response;
          },
        };
      };

      const turn = run(hostedSession, "original");
      await modelStarts[0].promise;
      const first = await hostedSession.send({ mode: "steer", text: "first steer" });
      modelGates[0].resolve();
      await persistenceReached.promise;
      const second = hostedSession.send({ mode: "steer", text: "second steer" });
      releasePersistence.resolve();
      const { messageId } = await second;
      await modelStarts[1].promise;
      modelGates[1].resolve();
      await modelStarts[2].promise;
      modelGates[2].resolve();
      await turn;
      const snapshot = await hostedSession.snapshot();
      expect(mainAgent(snapshot).pendingUserMessages.messages).toEqual([]);
      expect(
        currentEntries(mainAgent(snapshot))
          .filter(({ message }) => message.role === "user")
          .slice(1)
          .map(({ id }) => id),
      ).toEqual([first.messageId, messageId]);
    } finally {
      await host.shutdown();
    }
  });

  it("runs two delegation levels through agent tools and preserves ancestry in observers and history", async () => {
    const store = new MemorySessionStore();
    const historyStore = new LocalHistoryStore(":memory:");
    const environment = createTestExecutionEnvironment();
    const resolveContext = environment.resolveRuntimeContext;
    environment.resolveRuntimeContext = async (options) => {
      const context = await resolveContext(options);
      context.promptBootstrap.promptContext.projectContextBlock = `directory-context:${options.cwd}:end`;
      return context;
    };
    const host = createHostForEnvironment(store, environment, {
      history: new HistoryManager(historyStore),
      recordUsage: () => {},
    });
    const requests = [];
    const stream = vi
      .spyOn(ModelRuntime.prototype, "streamModel")
      .mockImplementation((_model, context) => {
        requests.push(context);
        const last = context.messages.at(-1);
        const text = JSON.stringify(last.content);
        const code = text.includes("start delegation")
          ? 'import * as agents from "@tau/agents"; import { printText } from "@tau/core"; const parent = await agents.spawn("coordinate", { title: "parent", workingDirectory: "parent" }); await agents.waitUntilIdle(parent.id); printText(JSON.stringify(await agents.list()));'
          : text.includes("coordinate")
            ? 'import * as agents from "@tau/agents"; import { printText } from "@tau/core"; const child = await agents.spawn("leaf work", { title: "leaf", workingDirectory: "../leaf" }); await agents.waitUntilIdle(child.id); printText(child.id);'
            : undefined;
        const response =
          last.role === "user" && code
            ? fauxAssistantMessage([fauxToolCall("code", { timeout: 10_000, code })], {
                stopReason: "toolUse",
              })
            : fauxAssistantMessage("done");
        return {
          async *[Symbol.asyncIterator]() {
            if (response.stopReason === "toolUse") {
              yield { type: "toolcall_start", contentIndex: 0, partial: response };
              yield {
                type: "toolcall_end",
                contentIndex: 0,
                toolCall: response.content[0],
                partial: response,
              };
            }
          },
          async result() {
            return response;
          },
        };
      });
    try {
      const session = await host.createSession(localCreateInput);
      let projected = await session.snapshot();
      session.onDelta((delta) => {
        projected = applySessionProtocolDelta(projected, delta);
      });
      const supervisor = session.runtime.supervisor;
      expect(supervisor.records.get(session.sessionId).runtime).toBe(session.runtime.agent);
      expect(await run(session, "start delegation")).toMatchObject({ status: "completed" });
      const [parent, leaf] = supervisor.list();
      expect(parent).toMatchObject({
        parentId: session.sessionId,
        depth: 1,
        status: "idle",
        reason: "completed",
      });
      expect(leaf).toMatchObject({
        parentId: parent.id,
        depth: 2,
        status: "idle",
        reason: "completed",
      });
      const parentRuntime = supervisor.records.get(parent.id).runtime.agent;
      const leafRuntime = supervisor.records.get(leaf.id).runtime.agent;
      expect(leafRuntime.spec.tools.schemas.map(({ name }) => name)).toEqual(
        parentRuntime.spec.tools.schemas.map(({ name }) => name),
      );
      expect(leafRuntime.spec.attribution).toEqual(parentRuntime.spec.attribution);
      expect(parent.workingDirectory).toBe("/repo/parent");
      expect(leaf.workingDirectory).toBe("/repo/leaf");
      expect(parentRuntime.spec.systemPrompt).toContain("directory-context:/repo/parent:end");
      expect(leafRuntime.spec.systemPrompt).toContain("directory-context:/repo/leaf:end");
      expect(leafRuntime.spec.systemPrompt).not.toContain("directory-context:/repo/parent:end");
      expect(leafRuntime.spec.systemPrompt).not.toContain("directory-context:/repo:end");
      expect(leafRuntime.spec.systemPrompt.split("## Environment")).toHaveLength(2);
      for (const [runtime, sessionIds] of [
        [parentRuntime, [session.sessionId, parent.id]],
        [leafRuntime, [session.sessionId, parent.id, leaf.id]],
      ]) {
        const prompt = runtime.spec.systemPrompt;
        expect(prompt.startsWith("<subagent-role>\n")).toBe(true);
        const [prefix, rest] = prompt.split("</subagent-role>");
        expect(rest).toBeDefined();
        let previous = -1;
        for (const id of sessionIds) {
          const position = prefix.indexOf(id);
          expect(position).toBeGreaterThan(previous);
          previous = position;
        }
        expect(prefix).not.toMatch(/\{\{[a-z_-]+\}\}/);
        expect(prompt.split("<subagent-role>")).toHaveLength(2);
      }
      expect(
        (await historyStore.read({ sessionId: parent.id, limit: 10 })).session.parentSessionId,
      ).toBe(session.sessionId);
      expect(
        (await historyStore.read({ sessionId: leaf.id, limit: 10 })).session.parentSessionId,
      ).toBe(parent.id);
      const snapshot = await session.snapshot();
      expect(projected).toEqual(snapshot);
      expect(workerRun(snapshot.agents[leaf.id])).toMatchObject({ parentId: parent.id, depth: 2 });
      expect(workerRuns(snapshot)).toHaveLength(2);
      expect(requests.length).toBeGreaterThanOrEqual(3);
      expect(
        (await historyStore.read({ sessionId: leaf.id, limit: 10 })).entries.length,
      ).toBeGreaterThan(0);
    } finally {
      stream.mockRestore();
      await host.shutdown();
    }
  });

  it("bounds every subagent activity field by UTF-8 content size", async () => {
    const host = createHost(new MemorySessionStore());
    const hostedSession = await host.createSession(localCreateInput);
    const state = { ...createRunningSubagentState(), parentId: hostedSession.sessionId };
    await hostedSession.recordSubagentEvent({
      type: "subagent_spawned",
      state,
      config: createProtocolConfig({ settings: { notifications: false } }),
    });

    await hostedSession.recordSubagentEvent({
      type: "subagent_activity",
      state,
      activity: {
        type: "assistant",
        text: `${"a".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES)}middle${"z".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES)}`,
      },
    });

    const createEditActivity = (details, metadata = [], subject = "src/large.ts") => {
      const { actionByStatus, ...presentation } = buildToolRunPresentation({
        toolName: "edit",
        subject,
        details,
        detailTruncation: false,
        metadata,
      });
      return {
        type: "tool",
        toolName: "edit",
        outcome: "succeeded",
        presentation: { action: actionByStatus.succeeded, ...presentation },
      };
    };
    const malformedToolNameActivity = createEditActivity(
      Array.from({ length: 100 }, (_, index) => ({ text: `+ short line ${index}` })),
    );
    malformedToolNameActivity.toolName = "missing\r\ntool";
    await hostedSession.recordSubagentEvent({
      type: "subagent_activity",
      state,
      activity: malformedToolNameActivity,
    });
    const largeToolActivity = createEditActivity(
      Array.from({ length: 100 }, (_, index) => ({
        text: `+ long line ${index} ${"x".repeat(490)}`,
      })),
      Array.from({ length: 33 }, (_, index) => `metadata ${index} ${"m".repeat(490)}`),
      Array.from({ length: 8 }, () => "s".repeat(512)).join("\n"),
    );
    largeToolActivity.toolName = `${"n".repeat(512)}middle${"z".repeat(512)}`;
    largeToolActivity.presentation.action = `${"a".repeat(512)}middle${"z".repeat(512)}`;
    largeToolActivity.presentation.operation = `${"o".repeat(512)}middle${"z".repeat(512)}`;
    await expect(
      hostedSession.recordSubagentEvent({
        type: "subagent_activity",
        state,
        activity: largeToolActivity,
      }),
    ).resolves.toBeUndefined();

    const diagnostic = `tool call id: ${"x".repeat(5_000)}`;
    await expect(
      hostedSession.recordSubagentEvent({
        type: "subagent_activity",
        state,
        activity: {
          type: "notice",
          severity: "error",
          title: "😀".repeat(513),
          content: [
            diagnostic,
            ...Array.from({ length: 16 }, (_, index) => `entry ${index} ${"n".repeat(3_000)}`),
          ],
        },
      }),
    ).resolves.toBeUndefined();

    const [assistantActivity, shortToolActivity, toolActivity, noticeActivity] =
      hostedSession.subagentActivities().agents["child-1"].activities;
    expect(Buffer.byteLength(assistantActivity.text, "utf8")).toBeLessThanOrEqual(
      SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES,
    );
    expect(assistantActivity.text).toMatch(/^a+…z+$/);
    expect(shortToolActivity.toolName).toBe("missing tool");
    expect(shortToolActivity.presentation.details).toHaveLength(100);
    expect(toolActivity.toolName).toMatch(/^n+…z+$/);
    expect(toolActivity.presentation.action).toMatch(/^a+…z+$/);
    expect(toolActivity.presentation.operation).toMatch(/^o+…z+$/);
    for (const text of [
      toolActivity.toolName,
      toolActivity.presentation.action,
      toolActivity.presentation.operation,
    ]) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
        SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
      );
    }
    expect(Buffer.byteLength(toolActivity.presentation.subject, "utf8")).toBeLessThanOrEqual(
      SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES,
    );
    expect(toolActivity.presentation.subject).toMatch(/^s[\s\S]*…[\s\S]*s$/);
    expect(toolActivity.presentation.details.length).toBeLessThan(100);
    expect(toolActivity.presentation.details[0].text).toContain("long line 0");
    expect(toolActivity.presentation.details.at(-1).text).toContain("long line 99");
    expect(toolActivity.presentation.details).toContainEqual(
      expect.objectContaining({ text: expect.stringMatching(/^…\d+ more lines…$/) }),
    );
    expect(
      Buffer.byteLength(
        toolActivity.presentation.details.map((detail) => detail.text).join("\n"),
        "utf8",
      ),
    ).toBeLessThanOrEqual(SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES);
    expect(toolActivity.presentation.metadata[0]).toContain("metadata 0");
    expect(toolActivity.presentation.metadata.at(-1)).toContain("metadata 32");
    expect(toolActivity.presentation.metadata).toContainEqual(
      expect.stringMatching(/^…\d+ more entries…$/),
    );
    expect(
      Buffer.byteLength(toolActivity.presentation.metadata.join("\n"), "utf8"),
    ).toBeLessThanOrEqual(SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES);
    expect(noticeActivity).toMatchObject({
      type: "notice",
      severity: "error",
    });
    expect(noticeActivity.title.startsWith("😀")).toBe(true);
    expect(noticeActivity.title.endsWith("😀")).toBe(true);
    expect(noticeActivity.title).toContain("…");
    expect(Buffer.byteLength(noticeActivity.title, "utf8")).toBeLessThanOrEqual(
      SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
    );
    expect(noticeActivity.content[0]).toMatch(/^tool call id: /);
    expect(noticeActivity.content.at(-1)).toContain("entry 15");
    expect(noticeActivity.content).toContainEqual(expect.stringMatching(/^…\d+ more entries…$/));
    expect(Buffer.byteLength(noticeActivity.content.join("\n"), "utf8")).toBeLessThanOrEqual(
      SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES,
    );
  });

  it("uses committed reasoning when a concurrent settings write fails before the model call", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const stream = vi.spyOn(ModelRuntime.prototype, "streamModel").mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    }));
    try {
      const session = await host.createSession({ ...localCreateInput, reasoning: "low" });
      const commit = store.commitSessionBatch.bind(store);
      vi.spyOn(store, "commitSessionBatch").mockImplementation(async (header, batch) => {
        if (batch.events.some((event) => event.type === "settings.changed")) {
          await new Promise((resolve) => setImmediate(resolve));
          throw new Error("settings write failed");
        }
        await commit(header, batch);
      });
      let update;
      session.onDelta(({ events }) => {
        if (events.some((event) => event.type === "input.recorded")) {
          update = session.setReasoning("high").catch((error) => error);
        }
      });
      expect(await run(session, "task")).toEqual({ status: "completed" });
      expect(await update).toEqual(new Error("settings write failed"));
      expect(stream.mock.calls.map(([, , options]) => options.reasoning)).toEqual(["low"]);
      const snapshot = await session.snapshot();
      expect(mainAgent(snapshot).settings.reasoning).toBe("low");
      expect(session.runtime.persona.settings.reasoning).toBe("low");
      expect(await store.loadSession(session.sessionId)).toEqual(snapshot);
    } finally {
      stream.mockRestore();
      await host.shutdown();
    }
  });

  it("does not let a reasoning write overwrite a concurrent stream update", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const finish = deferred();
    const started = deferred();
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "text_delta",
          contentIndex: 0,
          delta: "hello",
          partial: fauxAssistantMessage("hello"),
        };
        started.resolve();
        await finish.promise;
      },
      async result() {
        return fauxAssistantMessage("hello world");
      },
    });
    await session.send({ mode: "steer", text: "stream" });
    await started.promise;
    const before = await session.snapshot();
    const deltas = [];
    session.onDelta((delta) => deltas.push(delta));
    const gate = store.blockNextCommit();
    try {
      const update = session.setReasoning("high");
      await gate.started;
      const partial = session.enqueueRuntimeEvent({
        type: "assistant_partial",
        historyEntryId: mainAgent(before).draft.id,
        snapshot: {
          text: "hello world",
          thinking: "",
          toolCalls: [],
          hasTextStarted: true,
          hasAnyThinking: false,
        },
      });
      gate.release();
      const { revision } = await update;
      await partial;
      const snapshot = await session.snapshot();
      expect(snapshot.revision).toBe(revision + 1);
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(snapshot);
      expect(mainAgent(snapshot)).toMatchObject({
        settings: { reasoning: "high" },
        draft: { message: { content: [{ type: "text", text: "hello world" }] } },
      });
      const stored = await store.loadSession(session.sessionId);
      expect(stored.revision).toBe(revision);
      expect(mainAgent(stored).settings.reasoning).toBe("high");
      expect(mainAgent(stored).draft.message.content).toEqual([]);
    } finally {
      gate.release();
      finish.resolve();
      await host.shutdown();
    }
  });

  it("preserves startup credentials through reload, persona changes, and ephemeral contexts", async () => {
    const apiKeys = { openai: "host-model-key", exa: "host-tool-key" };
    const alternatePersona = { ...personas[0], id: "alternate" };
    const executionEnvironment = createTestExecutionEnvironment();
    const runtimeConfig = executionEnvironment.runtimeConfig;
    executionEnvironment.runtimeConfig = async () => ({
      ...(await runtimeConfig()),
      config: {
        ...toSessionConfig({}),
        apiKeys: { openai: "target-model-key", exa: "target-tool-key" },
      },
      personas: [personas[0], alternatePersona],
    });
    const host = createHostForEnvironment(new MemorySessionStore(), executionEnvironment, {
      config: { apiKeys },
    });
    const session = await host.createSession(localCreateInput);
    const registry = vi.spyOn(ToolCatalog, "createSubagentRegistry");
    try {
      await session.reload();
      expect(session.runtime.config.apiKeys).toEqual(apiKeys);
      await session.setPersona(alternatePersona.id);
      expect(session.runtime.persona.id).toBe(alternatePersona.id);
      expect(session.runtime.config.apiKeys).toEqual(apiKeys);

      const { contextId } = await session.createEphemeralContext({
        instructions: "review instructions",
      });
      const context = session.ephemeralAgentSessions.get(contextId);
      expect(context.options.config.apiKeys).toEqual(apiKeys);
      await context.createThread("thread-1");
      expect(registry.mock.calls.at(-1)[0].config.apiKeys).toEqual(apiKeys);
    } finally {
      registry.mockRestore();
      await session.dispose();
    }
  });

  it("keeps captured main and worker instructions on restart and refreshes only main on reload", async () => {
    const store = new MemorySessionStore();
    const environment = createTestExecutionEnvironment();
    const load = environment.runtimeConfig;
    const resolve = environment.resolveRuntimeContext;
    let version = "initial";
    const template = () => ({ ...personas[0], systemPrompt: `persona ${version}` });
    environment.runtimeConfig = async () => ({ ...(await load()), personas: [template()] });
    environment.resolveRuntimeContext = async (options) => {
      const context = await resolve(options);
      context.promptBootstrap.promptContext.projectContextBlock = `project ${version}`;
      return context;
    };
    let host = createHostForEnvironment(store, environment, {
      persona: template(),
      includeAgentContext: true,
    });
    try {
      const original = await host.createSession({
        ...localCreateInput,
        reasoning: "high",
        autoCompactThresholdTokens: 50000,
      });
      await original.send({ mode: "record", text: "persisted prompt" });
      const { id, agent } = spawnNative(original, "first task");
      agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("worker answer");
        },
      });
      await original.runtime.supervisor.waitForIdle();
      const stored = await original.snapshot();
      const originalPrompt = agentSystemPrompt(mainAgent(stored).prompt);
      expect(originalPrompt).toContain("persona initial");
      expect(originalPrompt).toContain("project initial");
      await host.shutdown();
      version = "updated";
      host = createHostForEnvironment(store, environment, {
        persona: template(),
        includeAgentContext: true,
        now: Date.parse("2027-01-01T00:00:00.000Z"),
      });
      const session = await host.observeSession(stored.sessionId);
      const worker = session.runtime.supervisor.records.get(id).runtime.agent;
      expect(session.runtime.agent.spec.systemPrompt).toBe(originalPrompt);
      expect(worker.spec.systemPrompt).toBe(agentSystemPrompt(stored.agents[id].prompt));
      expect((await session.snapshot()).agents).toEqual(stored.agents);
      await session.reload();
      const after = await session.snapshot();
      expect(session.runtime.agent.spec.systemPrompt).toContain("persona updated");
      expect(session.runtime.agent.spec.systemPrompt).toContain("project updated");
      expect(session.runtime.agent.spec.systemPrompt).toBe(
        agentSystemPrompt(mainAgent(after).prompt),
      );
      expect(mainAgent(after).settings).toEqual(mainAgent(stored).settings);
      expect(mainAgent(after).windows).toEqual(mainAgent(stored).windows);
      expect(after.agents[id]).toEqual(stored.agents[id]);
      expect(worker.spec.systemPrompt).toBe(agentSystemPrompt(stored.agents[id].prompt));
      expect(await store.loadSession(stored.sessionId)).toEqual(after);
    } finally {
      await host.shutdown();
    }
  });

  it("restores the usage checkpoint for first-turn auto-compaction", async () => {
    const store = new MemorySessionStore();
    const persona = {
      ...personas[0],
      model: { ...personas[0].model, contextWindow: 16_404 },
    };
    const originalHost = createHost(store, { persona, personas: [persona] });
    const originalSession = await originalHost.createSession(localCreateInput);
    const firstMessage = {
      ...fauxAssistantMessage("near the context limit"),
      api: persona.model.api,
      provider: persona.model.provider,
      model: persona.model.id,
      responseId: "",
      usage: {
        input: 89,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 91,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    originalSession.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return firstMessage;
      },
    });

    await expect(run(originalSession, "first request")).resolves.toMatchObject({
      status: "completed",
    });
    const storedSnapshot = await originalSession.snapshot();
    expect(mainAgent(storedSnapshot).usageCheckpoint).toMatchObject({ tokens: 91 });
    expect(
      currentEntries(mainAgent(storedSnapshot)).find(
        (entry) => entry.id === mainAgent(storedSnapshot).usageCheckpoint.historyEntryId,
      ),
    ).toMatchObject({ message: { responseId: "" } });
    await originalHost.shutdown();

    const recoveredHost = createHost(store, { persona, personas: [persona] });
    const recoveredSession = await recoveredHost.observeSession(storedSnapshot.sessionId);
    if (!recoveredSession) throw new Error("expected stored session to recover");
    expect(recoveredSession.runtime.snapshot()).toMatchObject({
      revision: storedSnapshot.revision,
      usageCheckpoint: mainAgent(storedSnapshot).usageCheckpoint,
    });
    const summaryMessage = {
      ...firstMessage,
      content: [
        {
          type: "text",
          text: "summary",
        },
      ],
      usage: { ...firstMessage.usage, input: 1, output: 1, totalTokens: 2 },
    };
    const finalMessage = {
      ...firstMessage,
      content: [{ type: "text", text: "continued after recovery" }],
      usage: { ...firstMessage.usage, input: 1, output: 1, totalTokens: 2 },
    };
    const streams = [summaryMessage, finalMessage];
    const stream = vi.fn(() => {
      const message = streams.shift();
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          return message;
        },
      };
    });
    recoveredSession.runtime.agent.spec.model.stream = stream;

    await expect(run(recoveredSession, "second request")).resolves.toMatchObject({
      status: "completed",
    });
    expect(stream).toHaveBeenCalledTimes(2);
    expect(
      recoveredSession.runtime.rawHistory.some((message) =>
        JSON.stringify(message).includes("summary"),
      ),
    ).toBe(true);
    await recoveredHost.shutdown();
  });

  it("rejects another host before recovery and releases ownership on shutdown", async () => {
    const store = new MemorySessionStore();
    const firstHost = createHost(store);
    const secondHost = createHost(store);
    try {
      const first = await firstHost.createSession(localCreateInput);
      await first.send({ mode: "record", text: "base" });
      const snapshot = await first.snapshot();
      await expect(secondHost.observeSession(first.sessionId)).rejects.toThrow();
      expect(await store.loadSession(first.sessionId)).toEqual(snapshot);
      await firstHost.shutdown();
      const recovered = await secondHost.observeSession(first.sessionId);
      await recovered.send({ mode: "record", text: "continued" });
      expect(currentEntries(mainAgent(await recovered.snapshot())).at(-1).message.content).toEqual([
        { type: "text", text: "continued" },
      ]);
    } finally {
      await firstHost.shutdown();
      await secondHost.shutdown();
    }
  });

  it("coalesces concurrent recovery of the same stored session into one live handle", async () => {
    const store = new MemorySessionStore();
    const sessionId = "concurrent-recovery";
    await seedSession(store, sessionId);

    const restoreStarted = deferred();
    const restoreReleased = deferred();
    const restore = vi.fn(async () => {
      restoreStarted.resolve();
      await restoreReleased.promise;
      return createTestExecutionEnvironment();
    });

    const host = createHost(store, {
      executionEnvironmentResolver: {
        resolve: async () => createTestExecutionEnvironment(),
        restore,
      },
    });

    const firstRecovery = host.observeSession(sessionId);
    await restoreStarted.promise;
    expect(await host.collectSession(sessionId)).toMatchObject({
      disposed: false,
      status: { state: "opening" },
    });
    const secondRecovery = host.observeSession(sessionId);
    restoreReleased.resolve();

    const [firstSession, secondSession] = await Promise.all([firstRecovery, secondRecovery]);

    expect(firstSession).toBeDefined();
    expect(secondSession).toBe(firstSession);
    expect(restore).toHaveBeenCalledTimes(1);
    await expect(host.observeSession(sessionId)).resolves.toBe(firstSession);
  });

  it.each([false, true])(
    "remembers failed recovery cleanup with a handle: %s",
    async (hasHandle) => {
      const store = new MemorySessionStore();
      const sessionId = "failed-recovery-cleanup";
      await seedSession(store, sessionId);
      const environment = createTestExecutionEnvironment();
      environment.dispose = async () => {
        throw new Error("disposal failed");
      };
      const host = createHost(store, {
        executionEnvironmentResolver: {
          resolve: async () => environment,
          restore: async () => environment,
        },
      });
      if (hasHandle) {
        const createHandle = host.createLocalSessionHandle.bind(host);
        vi.spyOn(host, "createLocalSessionHandle").mockImplementation(async (...args) => {
          const session = await createHandle(...args);
          session.reconcileRecoveredState = async () => {
            throw new Error("reconcile failed");
          };
          return session;
        });
      } else {
        environment.resolveRuntimeContext = async () => {
          throw new Error("context failed");
        };
      }
      await expect(host.observeSession(sessionId)).rejects.toThrow();
      await expect(host.collectSession(sessionId)).rejects.toThrow();
      await expect(host.collectSession(sessionId)).rejects.toThrow();
      await expect(host.shutdown()).rejects.toThrow();
    },
  );

  it("does not create a recovered live session after shutdown starts", async () => {
    const store = new MemorySessionStore();
    const sessionId = "shutdown-recovery";
    await seedSession(store, sessionId);

    let restoredEnvironment;
    const restoreStarted = deferred();
    const restoreReleased = deferred();
    const restore = vi.fn(async () => {
      restoreStarted.resolve();
      await restoreReleased.promise;
      restoredEnvironment = createTestExecutionEnvironment();
      restoredEnvironment.dispose = vi.fn(async () => {});
      return restoredEnvironment;
    });

    const host = createHost(store, {
      executionEnvironmentResolver: {
        resolve: async () => createTestExecutionEnvironment(),
        restore,
      },
    });

    const recovery = host.observeSession(sessionId);
    await restoreStarted.promise;
    const shutdown = host.shutdown();
    restoreReleased.resolve();

    await expect(recovery).resolves.toBeUndefined();
    await expect(shutdown).resolves.toBeUndefined();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restoredEnvironment.dispose).toHaveBeenCalledTimes(1);
    await expect(host.createSession(localCreateInput)).rejects.toThrow(
      "local session host is shut down",
    );
  });

  it("retries runtime setup after the last reader disconnects", async () => {
    const store = new MemorySessionStore();
    const sessionId = "failed-recovery";
    await seedSession(store, sessionId);
    const broken = createTestExecutionEnvironment();
    vi.spyOn(broken, "inspectSession").mockRejectedValue(new Error("missing directory"));
    const dispose = vi.spyOn(broken, "dispose");
    const host = createHost(store, {
      executionEnvironmentResolver: {
        resolve: async () => createTestExecutionEnvironment(),
        restore: vi.fn(async () => createTestExecutionEnvironment()).mockResolvedValueOnce(broken),
      },
    });
    try {
      const reader = await host.observeSession(sessionId);
      expect((await reader.snapshot()).unavailable[sessionId]).toBeTruthy();
      expect(dispose).toHaveBeenCalledTimes(1);
      await expect(reader.send({ mode: "steer", text: "task" })).rejects.toThrow();
      await expect(reader.exec({ execId: "first", command: "pwd" })).rejects.toThrow();
      const second = await host.observeSession(sessionId);
      host.releaseSession(reader);
      expect(await host.collectSession(sessionId)).toMatchObject({
        disposed: false,
        status: { holds: { clients: 1 } },
      });
      expect((await second.snapshot()).unavailable[sessionId]).toBeTruthy();
      host.releaseSession(second);
      const restored = await host.observeSession(sessionId);
      expect((await restored.snapshot()).unavailable).toEqual({});
      await restored.send({ mode: "record", text: "after repair" });
    } finally {
      await host.shutdown();
    }
  });

  it("disposes a resolved create-session environment when shutdown wins the resolver race", async () => {
    const store = new MemorySessionStore();
    const resolveStarted = deferred();
    const resolveReleased = deferred();
    const resolvedEnvironment = createTestExecutionEnvironment();
    resolvedEnvironment.dispose = vi.fn(async () => {});
    const resolve = vi.fn(async () => {
      resolveStarted.resolve();
      await resolveReleased.promise;
      return resolvedEnvironment;
    });
    const host = createHost(store, {
      executionEnvironmentResolver: {
        resolve,
        restore: async () => {
          throw new Error("restore should not be called");
        },
      },
    });

    const create = host.createSession(localCreateInput);
    await resolveStarted.promise;
    const shutdown = host.shutdown();
    resolveReleased.resolve();

    await expect(create).rejects.toThrow("local session host is shut down");
    await expect(shutdown).resolves.toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolvedEnvironment.dispose).toHaveBeenCalledTimes(1);
  });

  it("settles an active turn before disposing its execution environment", async () => {
    const store = new MemorySessionStore();
    const executionEnvironment = createTestExecutionEnvironment();
    let hostedSession;
    executionEnvironment.dispose = vi.fn(async () => {
      expect(hostedSession.runtime.isTurnRunning).toBe(false);
    });
    const host = createHostForEnvironment(store, executionEnvironment);
    hostedSession = await host.createSession(localCreateInput);
    await hostedSession.send({ mode: "record", text: "keep running until disposal" });

    const streamStarted = deferred();
    hostedSession.runtime.agent.spec.model.stream = (_context, options) => ({
      async *[Symbol.asyncIterator]() {
        streamStarted.resolve();
        await new Promise((resolve) => {
          options.signal.addEventListener("abort", resolve, { once: true });
        });
      },
      async result() {
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    });

    await hostedSession.retry();
    await streamStarted.promise;
    const dispose = hostedSession.dispose();
    const lateRecord = hostedSession.send({ mode: "record", text: "do not admit during disposal" });
    await dispose;
    await expect(lateRecord).rejects.toThrow("session is shut down");
    expect(mainAgent(await store.loadSession(hostedSession.sessionId)).idleReason).toEqual({
      status: "interrupted",
    });
    expect(
      hostedSession.runtime.rawHistoryEntries.some(
        (entry) =>
          entry.message.role === "user" &&
          entry.message.content.some(
            (content) => content.type === "text" && content.text === "do not admit during disposal",
          ),
      ),
    ).toBe(false);
    expect(executionEnvironment.dispose).toHaveBeenCalledTimes(1);
  });

  it("expires retention without releasing attached clients", async () => {
    const host = createHost(new MemorySessionStore());
    try {
      const detached = await host.createSession(localCreateInput);
      const attached = await host.createSession(localCreateInput);
      host.setRetention(detached.sessionId, 20);
      host.setRetention(attached.sessionId, 20);
      host.releaseSession(detached);
      await vi.waitFor(() => expect(detached.isDisposed).toBe(true));
      expect(attached.isDisposed).toBe(false);
      expect(await host.collectSession(attached.sessionId)).toMatchObject({
        disposed: false,
        status: { holds: { clients: 1, retainedUntil: null } },
      });
      host.releaseSession(attached);
      expect(await host.collectSession(attached.sessionId)).toEqual({ disposed: true });
    } finally {
      await host.shutdown();
    }
  });

  it("lists and releases a session even when its snapshot cannot be read", async () => {
    const host = createHost(new MemorySessionStore());
    try {
      const session = await host.createSession(localCreateInput);
      vi.spyOn(session, "snapshot").mockRejectedValue(new Error("snapshot unavailable"));
      const { sessionId } = session;
      expect(await host.listSessions()).toEqual([{ sessionId, lifecycle: "idle" }]);
      host.releaseSession(session);
      expect(await host.collectSession(sessionId)).toEqual({ disposed: true });
      expect(await host.observeSession(sessionId)).not.toBe(session);
    } finally {
      await host.shutdown();
    }
  });

  it.each(["reload", "autocompletePaths"])(
    "keeps workspace access alive through %s after detachment",
    async (method) => {
      const environment = createTestExecutionEnvironment();
      const host = createHost(new MemorySessionStore(), {
        executionEnvironmentResolver: {
          resolve: async () => environment,
          restore: async () => environment,
        },
      });
      const started = deferred();
      const finish = deferred();
      let operation;
      try {
        const session = await host.createSession(localCreateInput);
        if (method === "reload") {
          const resolveConfig = environment.runtimeConfig;
          environment.runtimeConfig = async (...args) => {
            started.resolve();
            await finish.promise;
            return await resolveConfig(...args);
          };
        } else {
          const backend = environment.getToolExecutionBackend();
          const runNodeScript = backend.runNodeScript.bind(backend);
          backend.runNodeScript = async (...args) => {
            started.resolve();
            await finish.promise;
            return await runNodeScript(...args);
          };
        }
        operation = (
          method === "autocompletePaths"
            ? session.autocompletePaths({ query: "", limit: 10 })
            : session.reload()
        ).catch(() => undefined);
        await started.promise;
        expect(session.interruptActiveWork()).toBe(false);
        host.releaseSession(session);
        expect(await host.collectSession(session.sessionId)).toMatchObject({
          disposed: false,
          status: { work: { operations: 1 } },
        });
        expect(session.isDisposed).toBe(false);
        finish.resolve();
        await operation;
        expect(await host.collectSession(session.sessionId)).toEqual({ disposed: true });
      } finally {
        finish.resolve();
        await operation;
        await host.shutdown();
      }
    },
  );

  it("never reports safe collection after disposal fails", async () => {
    const environment = createTestExecutionEnvironment();
    environment.dispose = async () => {
      throw new Error("disposal failed");
    };
    const host = createHost(new MemorySessionStore(), {
      executionEnvironmentResolver: {
        resolve: async () => environment,
        restore: async () => {
          throw new Error("must not recover");
        },
      },
    });
    const session = await host.createSession(localCreateInput);
    host.releaseSession(session);
    await expect(host.collectSession(session.sessionId)).rejects.toThrow();
    await expect(host.collectSession(session.sessionId)).rejects.toThrow();
    expect(host.loadStatus(session.sessionId).state).toBe("disposalFailed");
    await expect(host.shutdown()).rejects.toThrow();
  });

  it("waits for eviction disposal before restoring a session", async () => {
    const started = deferred();
    const finish = deferred();
    const environment = createTestExecutionEnvironment();
    environment.dispose = async () => {
      started.resolve();
      await finish.promise;
    };
    const restore = vi.fn(async () => createTestExecutionEnvironment());
    const host = createHost(new MemorySessionStore(), {
      executionEnvironmentResolver: {
        resolve: async () => environment,
        restore,
      },
    });
    try {
      const session = await host.createSession(localCreateInput);
      host.releaseSession(session);
      await started.promise;
      expect(host.loadStatus(session.sessionId).state).toBe("disposing");
      const reopening = host.observeSession(session.sessionId);
      await new Promise((resolve) => setImmediate(resolve));
      expect(restore).not.toHaveBeenCalled();
      finish.resolve();
      const reopened = await reopening;
      expect(reopened).toBeDefined();
      expect(restore).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await host.shutdown();
    }
  });

  it("keeps a worker's completed edit and ordered blocks after a stream failure", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-worker-recovery-"));
    let host = createHost(new FileSessionStore({ directory }));
    const completed = deferred();
    try {
      const path = join(directory, "note.txt");
      writeFileSync(path, "before");
      const session = await host.createSession(localCreateInput);
      let observed = await session.snapshot();
      let result;
      session.onDelta((delta) => {
        observed = applySessionProtocolDelta(observed, delta);
        for (const event of delta.events) {
          if (event.type !== "tool.completed") continue;
          result = event.result;
          completed.resolve();
        }
      });
      const { id, agent } = spawnNative(session, "edit the note");
      const args = { path, oldText: "before", newText: "after" };
      const call = { ...fauxToolCall("edit", args), thoughtSignature: "hidden-signature" };
      const partial = fauxAssistantMessage([
        { type: "thinking", thinking: "hidden-signature" },
        { type: "text", text: "one", textSignature: "hidden-signature" },
        call,
        { type: "text", text: "two" },
      ]);
      const stream = vi
        .fn()
        .mockImplementationOnce(() => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "thinking_end", contentIndex: 0, content: "hidden-signature", partial };
            yield { type: "text_end", contentIndex: 1, content: "one", partial };
            yield { type: "toolcall_start", contentIndex: 2, partial };
            yield { type: "toolcall_end", contentIndex: 2, toolCall: call, partial };
            yield { type: "text_end", contentIndex: 3, content: "two", partial };
            yield { type: "text_delta", contentIndex: 4, delta: "unfinished", partial };
            await completed.promise;
            throw new Error("connection lost");
          },
        }))
        .mockImplementation(() => ({
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("done");
          },
        }));
      agent.spec.model.stream = stream;
      const supervisor = session.runtime.supervisor;
      await supervisor.waitForIdle();
      expect(readFileSync(path, "utf8")).toBe("after");
      expect(stream).toHaveBeenCalledTimes(2);
      const continuation = stream.mock.calls[1][0].messages;
      expect(continuation.map((message) => message.role)).toEqual(["user", "user"]);
      expect(continuation[1].content[0].text).toContain(call.id);
      const request = { type: "read", options: {} };
      const parent = supervisor.scope(session.sessionId);
      const { entries } = await parent.readTranscript(id, request);
      expect(entries).toEqual(supervisor.transcript(id).entries());
      expect(entries.map((entry) => entry.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "user",
        "assistant",
      ]);
      expect(entries[1]).toMatchObject({
        stopReason: "error",
        content: [
          { type: "text", text: "one" },
          { type: "toolCall", id: call.id, name: "edit", arguments: args },
          { type: "text", text: "two" },
        ],
      });
      await expect(
        parent.readTranscript(id, { type: "readText", id: entries[1].id }),
      ).resolves.toBe("onetwo");
      expect(JSON.stringify(entries)).not.toMatch(/hidden-signature|unfinished/);
      expect(entries[2]).toMatchObject({
        toolCallId: call.id,
        toolName: "edit",
        outcome: "succeeded",
        timestamp: result.timestamp,
        content: result.content,
      });
      expect(entries[3].content).toEqual(continuation[1].content);
      await agent.compact();
      expect(observed).toEqual(await session.snapshot());
      await host.shutdown();
      host = createHost(new FileSessionStore({ directory }));
      const reopened = await host.observeSession(session.sessionId);
      const restored = reopened.runtime.supervisor.scope(session.sessionId);
      const page = await restored.readTranscript(id, request);
      expect(page.entries.slice(0, -1)).toEqual(entries);
      expect(page.entries.at(-1).epoch).toBe(2);
      await expect(
        restored.readTranscript(id, { type: "get", id: entries[2].id }),
      ).resolves.toEqual(entries[2]);
    } finally {
      completed.resolve();
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("forks a compacted worker into independent idle conversations that reopen under their own identities", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-worker-fork-"));
    const historyPath = join(directory, "history.sqlite");
    const recordUsage = vi.fn();
    const open = () =>
      createHost(new FileSessionStore({ directory }), {
        history: HistoryManager.open(historyPath),
        recordUsage,
      });
    let host = open();
    const stream = vi
      .spyOn(ModelRuntime.prototype, "streamModel")
      .mockImplementation((model, context) => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return {
            ...fauxAssistantMessage(JSON.stringify(context.messages.at(-1).content)),
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 10,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 15,
              cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
            },
          };
        },
      }));
    try {
      const session = await host.createSession({ ...localCreateInput, notifications: false });
      const { sessionId } = session;
      const options = session.runtime.toolOptions();
      const api = createAgentsPackage(
        { ...options, callerId: sessionId },
        options.capabilities,
      ).api;
      const ctx = { signal: new AbortController().signal };
      const source = spawnNative(session, "investigate");
      const supervisor = session.runtime.supervisor;
      await supervisor.waitForIdle();
      await source.agent.compact();
      await api.sendInput([source.id, "report", { mode: "queue" }], ctx);
      await supervisor.waitForIdle();
      const before = await session.snapshot();
      const original = before.agents[source.id];
      expect(original.windows).toHaveLength(2);
      expect(original.costTotal).toBeGreaterThan(0);
      let observed = before;
      session.onDelta((delta) => {
        observed = applySessionProtocolDelta(observed, delta);
      });
      stream.mockClear();
      recordUsage.mockClear();
      const copies = await Promise.all(
        ["first", "second"].map((title) => api.fork([source.id, { title }], ctx)),
      );
      expect(stream).not.toHaveBeenCalled();
      expect(recordUsage).not.toHaveBeenCalled();
      expect(supervisor.getActiveCount()).toBe(0);
      expect(observed).toEqual(await session.snapshot());
      expect(observed.costTotal).toBe(before.costTotal);
      const read = async (id) =>
        (await options.history.read({ sessionId: id, limit: 100 })).entries;
      const history = await read(source.id);
      expect(history).toHaveLength(4);
      for (const copy of copies) {
        expect(copy).toMatchObject({
          parentId: sessionId,
          status: "idle",
          reason: "completed",
          usage: { input: 0, output: 0, cost: 0, contextTokens: 15 },
        });
        expect(await api.readResponse([copy.id], ctx)).toBe(
          await api.readResponse([source.id], ctx),
        );
        expect(await read(copy.id)).toEqual(history);
        const saved = observed.agents[copy.id];
        expect(saved.windows).toEqual(original.windows);
        expect(saved.prompt.identity).toContain(copy.id);
        expect(saved.prompt.identity).toContain(sessionId);
        expect(saved.prompt.identity).not.toContain(source.id);
        expect(saved.modelContextKey).not.toBe(original.modelContextKey);
        expect(saved.usageCheckpoint).toEqual({
          ...original.usageCheckpoint,
          modelContextKey: saved.modelContextKey,
        });
        const runtime = supervisor.records.get(copy.id).runtime.agent;
        expect(runtime.spec.systemPrompt).toBe(agentSystemPrompt(saved.prompt));
        expect(runtime.agentIdValue).toBe(copy.id);
      }
      await api.sendInput([source.id, "original only", { mode: "queue" }], ctx);
      await supervisor.waitForIdle();
      await host.shutdown();
      host = open();
      const reopened = await host.observeSession(sessionId);
      const restored = reopened.runtime.supervisor;
      const [first, second] = copies;
      const frozen = observed.agents[first.id];
      const worker = restored.records.get(first.id).runtime.agent;
      expect(worker.spec.systemPrompt).toBe(agentSystemPrompt(frozen.prompt));
      expect(worker.modelContextKey).toBe(frozen.modelContextKey);
      expect(worker.rawHistoryEntriesSnapshot).toEqual(currentEntries(original));
      await restored.sendInput({ id: first.id, mode: "queue", prompt: "first only" });
      await restored.waitForIdle();
      expect(stream.mock.lastCall[2].sessionId).toBe(first.id);
      expect(await restored.getLastResponse(first.id)).toContain("first only");
      expect(await restored.getLastResponse(source.id)).toContain("original only");
      expect((await reopened.snapshot()).agents[second.id].windows).toEqual(original.windows);
      const query = reopened.runtime.toolOptions().history;
      expect((await query.read({ sessionId: second.id, limit: 100 })).entries).toEqual(history);
      expect((await query.read({ sessionId: first.id, limit: 100 })).entries).toHaveLength(6);
    } finally {
      stream.mockRestore();
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("restores separate worker transcripts when workers finish out of order across a handoff", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-worker-handoff-"));
    const store = new FileSessionStore({ directory });
    let host = createHost(store);
    const gate = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      let observed = await session.snapshot();
      const overlaps = [];
      session.onDelta((delta) => {
        observed = applySessionProtocolDelta(observed, delta);
        for (const agent of Object.values(observed.agents))
          for (const input of agent.pendingUserMessages.messages)
            if (allEntries(agent).some((m) => m.id === input.id)) overlaps.push(input.id);
      });
      const supervisor = session.runtime.supervisor;
      function launch(name) {
        const { id, agent } = spawnNative(session, `task ${name}`);
        const reply = fauxAssistantMessage([
          { type: "text", text: `reply ${name}` },
          { type: "text", text: "!" },
        ]);
        agent.spec.model.stream = () => ({
          async *[Symbol.asyncIterator]() {
            if (name === "A") await gate.promise;
            for (const [contentIndex, block] of reply.content.entries())
              yield { type: "text_end", contentIndex, content: block.text, partial: reply };
          },
          async result() {
            return reply;
          },
        });
        return id;
      }
      await session.send({ mode: "record", text: "first task" });
      const a = launch("A");
      const answers = ["launched", "handoff"];
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage(answers.shift());
        },
      });
      await run(session);
      await session.compact();
      await session.send({ mode: "record", text: "second task" });
      const b = launch("B");
      await supervisor.waitForAgents([b]);
      gate.resolve();
      await supervisor.waitForIdle();
      expect(overlaps).toEqual([]);
      const file = join(directory, `${Buffer.from(session.sessionId).toString("base64url")}.jsonl`);
      const log = readFileSync(file, "utf8");
      for (const name of ["A", "B"]) expect(log.split(`reply ${name}`)).toHaveLength(2);
      expect(observed).toEqual(await session.snapshot());
      expect(await new FileSessionStore({ directory }).loadSession(session.sessionId)).toEqual(
        observed,
      );
      await host.shutdown();
      const reopenedStore = new FileSessionStore({ directory });
      host = createHost(reopenedStore);
      const reopened = await host.observeSession(session.sessionId);
      await expect(reopened.runtime.supervisor.getLastResponse(a)).resolves.toBe("reply A!");
      await expect(reopened.runtime.supervisor.getLastResponse(b)).resolves.toBe("reply B!");
      const states = reopened.runtime.supervisor;
      expect(states.transcript(a).items.map((item) => item.message.role)).toEqual([
        "user",
        "assistant",
      ]);
      expect(
        states.transcript(session.sessionId).positions.has(states.transcript(a).items[0].id),
      ).toBe(false);
    } finally {
      gate.resolve();
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps running subagents alive after release and preserves idle workers under retention", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-workers-"));
    const store = new FileSessionStore({ directory });
    const host = createHost(store);
    let reopenedHost;
    const gate = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      await session.send({ mode: "record", text: "delegate" });
      const supervisor = session.runtime.supervisor;
      const child = spawnNative(session, "task");
      const { agent } = child;
      agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield* [];
        },
        async result() {
          const message = structuredClone(fauxAssistantMessage("done"));
          message.usage.cost.input = message.usage.cost.total = 0.01;
          return message;
        },
      });
      await vi.waitFor(() => expect(agent.status).toBe("running"));
      host.setRetention(session.sessionId, 60_000);
      host.releaseSession(session);
      host.setRetention(session.sessionId, null);
      expect(await host.collectSession(session.sessionId)).toMatchObject({
        disposed: false,
        status: { work: { subagents: 1 } },
      });
      expect(session.isDisposed).toBe(false);
      host.setRetention(session.sessionId, 60_000);
      gate.resolve();
      await supervisor.waitForIdle();
      expect(await host.observeSession(session.sessionId)).toBe(session);
      expect(supervisor.read(child.id).status).toBe("idle");
      const priorTotal = (await session.snapshot()).costTotal;
      expect(priorTotal).toBe(0.01);
      host.setRetention(session.sessionId, null);
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: true });
      await host.shutdown();
      reopenedHost = createHost(new FileSessionStore({ directory }));
      const reopened = await reopenedHost.observeSession(session.sessionId);
      expect((await reopened.snapshot()).costTotal).toBe(priorTotal);
      const workers = reopened.runtime.supervisor;
      expect(workers.read(child.id).usage.cost).toBe(priorTotal);
      await expect(workers.getLastResponse(child.id)).resolves.toBe("done");
    } finally {
      gate.resolve();
      await reopenedHost?.shutdown();
      await host.shutdown();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("records one linked native conversation across steering and follow-ups", async () => {
    const history = new HistoryManager(new LocalHistoryStore(":memory:"));
    const host = createHost(new MemorySessionStore(), { history });
    const gate = deferred();
    try {
      const parent = await host.createSession(localCreateInput);
      await parent.send({ mode: "record", text: "delegate work" });
      const supervisor = parent.runtime.supervisor;
      const child = spawnNative(parent, "first task", "/repo/child");
      const { agent } = child;
      const replies = ["first answer", "steered answer", "follow-up answer"];
      agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield* [];
        },
        async result() {
          return fauxAssistantMessage(replies.shift());
        },
      });
      await vi.waitFor(() => expect(agent.status).toBe("running"));
      await supervisor.sendInput({ id: child.id, mode: "steer", prompt: "change focus" });
      gate.resolve();
      await supervisor.waitForAgents([child.id]);
      await expect(supervisor.getLastResponse(child.id)).resolves.toBe("steered answer");
      await supervisor.sendInput({ id: child.id, mode: "queue", prompt: "follow up" });
      await supervisor.waitForAgents([child.id]);
      const transcript = await history.query().read({ sessionId: child.id, limit: 100 });
      expect(transcript.session).toMatchObject({
        sessionId: child.id,
        parentSessionId: parent.sessionId,
        attributes: { source: "test", cwd: "/repo/child", machine: "execution-machine" },
      });
      expect(
        transcript.entries
          .filter((entry) => entry.type === "user")
          .map((entry) =>
            getTauUserDisplayText(entry.content.map((block) => block.text).join("\n")),
          ),
      ).toEqual(["first task", "change focus", "follow up"]);
      expect(
        transcript.entries
          .filter((entry) => entry.type === "assistant")
          .map((entry) => entry.content),
      ).toEqual(["first answer", "steered answer", "follow-up answer"]);
      expect(
        (await history.query().list({ limit: 10 })).sessions.map((item) => item.sessionId),
      ).toEqual([parent.sessionId]);
      expect(
        (
          await history.query().list({ parent: { sessionId: parent.sessionId }, limit: 10 })
        ).sessions.map((item) => item.sessionId),
      ).toEqual([child.id]);
    } finally {
      gate.resolve();
      await host.shutdown();
    }
  });

  it.each(["shutdown", "eviction"])(
    "settles local history before releasing the lease on %s",
    async (mode) => {
      const store = new MemorySessionStore();
      const releaseLease = vi.fn(async () => {});
      vi.spyOn(store, "acquireSession").mockResolvedValue(releaseLease);
      const local = new LocalHistoryStore(":memory:");
      const history = new HistoryManager(local);
      const host = createHost(store, { history });
      const session = await host.createSession(localCreateInput);
      await history.flush();
      const gate = deferred();
      const append = local.append.bind(local);
      vi.spyOn(local, "append").mockImplementation(async (...args) => {
        await gate.promise;
        return append(...args);
      });
      await session.send({ mode: "record", text: "before continuation" });
      const settle = vi.spyOn(history, "settleSession");
      if (mode === "eviction") host.releaseSession(session);
      const closing =
        mode === "shutdown" ? host.shutdown() : host.collectSession(session.sessionId);
      await vi.waitFor(() => expect(settle).toHaveBeenCalledWith(session.sessionId));
      expect(releaseLease).not.toHaveBeenCalled();
      gate.resolve();
      await closing;
      expect(releaseLease).toHaveBeenCalledTimes(1);
      await host.shutdown();
    },
  );

  it("keeps the lease and rejects reopening when local history settlement fails", async () => {
    const store = new MemorySessionStore();
    const releaseLease = vi.fn(async () => {});
    vi.spyOn(store, "acquireSession").mockResolvedValue(releaseLease);
    const local = new LocalHistoryStore(":memory:");
    const history = new HistoryManager(local);
    const host = createHost(store, { history });
    const session = await host.createSession(localCreateInput);
    await history.flush();
    vi.spyOn(local, "append").mockImplementation(() => {
      throw new Error("disk failure");
    });
    await session.send({ mode: "record", text: "unrecorded" });
    await expect(session.dispose()).rejects.toThrow();
    expect(releaseLease).not.toHaveBeenCalled();
    await expect(host.observeSession(session.sessionId)).rejects.toThrow();
    await expect(host.shutdown()).rejects.toThrow();
    expect(releaseLease).not.toHaveBeenCalled();
  });

  it("keeps recording history when a session reopens during eviction disposal", async () => {
    const history = new HistoryManager(new LocalHistoryStore(":memory:"));
    const disposalStarted = deferred();
    const finishDisposal = deferred();
    const executionEnvironment = createTestExecutionEnvironment();
    executionEnvironment.dispose = async () => {
      disposalStarted.resolve();
      await finishDisposal.promise;
    };
    const host = createHost(new MemorySessionStore(), {
      history,
      executionEnvironmentResolver: {
        resolve: async () => executionEnvironment,
        restore: async (snapshot) => createTestExecutionEnvironment(snapshot),
      },
    });
    try {
      const session = await host.createSession(localCreateInput);
      const first = await session.send({ mode: "record", text: "before eviction" });
      host.releaseSession(session);
      await disposalStarted.promise;

      const reopening = host.observeSession(session.sessionId);
      finishDisposal.resolve();
      const reopened = await reopening;
      expect(reopened).toBeDefined();
      expect(reopened).not.toBe(session);
      await session.dispose();

      const last = await reopened.send({ mode: "record", text: "after disposal" });
      const readIds = async () =>
        (await history.query().read({ sessionId: session.sessionId, limit: 10 })).entries.map(
          (entry) => entry.id,
        );
      expect(await readIds()).toEqual([first.messageId, last.messageId]);

      await reopened.dispose();
      expect(await readIds()).toEqual([first.messageId, last.messageId]);
    } finally {
      finishDisposal.resolve();
      await host.shutdown();
    }
  });

  it("retains background jobs across turns and observer release, then cleans up on shutdown", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const { backend, complete } = createPendingBashBackend();
    try {
      const started = await session.runtime.backgroundJobs.bashJobs.start(
        backend,
        "pending work",
        process.cwd(),
        new AbortController().signal,
      );
      const id = started;
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("done");
        },
      });
      await run(session, "first turn");
      session.interruptActiveWork();
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toMatchObject({
        disposed: false,
        status: { work: { backgroundJobs: 1 } },
      });
      expect(session.isDisposed).toBe(false);
      const reattached = await host.observeSession(session.sessionId);
      expect(reattached).toBe(session);
      await run(session, "second turn");
      expect((await session.runtime.backgroundJobs.bashJobs.inspect([id])).text).toContain(
        "running",
      );
      host.releaseSession(reattached);
      await host.shutdown();
      expect((await session.runtime.backgroundJobs.bashJobs.inspect([id])).text).toContain(
        "stopped",
      );
    } finally {
      complete();
      await host.shutdown();
      await backend.dispose();
    }
  });

  it("retains background code across release and interrupts it before host shutdown waits", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const backend = createLocalToolExecutionBackend();
    const childJobs = session.runtime.jobs.create();
    const entered = deferred();
    let requestSignal;
    try {
      const id = childJobs.codeJobs.start({
        backend,
        source: "inline code",
        createRun: () => ({
          program: {
            code: 'import { printText } from "@tau/core"; import { wait } from "test"; printText("ready"); await wait();',
            cwd: process.cwd(),
          },
          packages: [
            {
              name: "test",
              documentation: "# test",
              api: {
                wait: async (_args, context) => {
                  requestSignal = context.signal;
                  entered.resolve();
                  await new Promise((_, reject) =>
                    context.signal.addEventListener("abort", () => reject(context.signal.reason), {
                      once: true,
                    }),
                  );
                  return null;
                },
              },
            },
          ],
        }),
      });
      await entered.promise;
      session.interruptActiveWork();
      host.releaseSession(session);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(session.isDisposed).toBe(false);
      expect(requestSignal.aborted).toBe(false);
      const reattached = await host.observeSession(session.sessionId);
      expect(reattached).toBe(session);
      host.releaseSession(reattached);
      await host.shutdown();
      expect(requestSignal.aborted).toBe(true);
      expect((await childJobs.codeJobs.inspect([id], false)).text).toContain("status: stopped");
    } finally {
      await host.shutdown();
      await backend.dispose();
    }
  });

  it("evicts a released session when its last Bash job exits", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const { backend, complete } = createPendingBashBackend();
    const childJobs = session.runtime.jobs.create();
    try {
      await childJobs.bashJobs.start(
        backend,
        "pending work",
        process.cwd(),
        new AbortController().signal,
      );
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toMatchObject({
        disposed: false,
        status: { work: { backgroundJobs: 1 } },
      });
      complete();
      await vi.waitFor(() => expect(session.isDisposed).toBe(true));
    } finally {
      complete();
      await host.shutdown();
      await backend.dispose();
    }
  });

  it("keeps an unobserved live session until an ephemeral submission settles", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const { contextId } = await session.createEphemeralContext({
      instructions: "review instructions",
    });
    const hostedContext = session.ephemeralAgentSessions.get(contextId);
    const thread = await hostedContext.getOrCreateThread("thread-1");
    const modelStarted = deferred();
    const modelReleased = deferred();
    thread.runtime.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        modelStarted.resolve();
        await modelReleased.promise;
        return fauxAssistantMessage("finished ephemeral work while detached");
      },
    });

    const submission = session.submitEphemeralThread({
      contextId,
      threadId: "thread-1",
      message: "finish without an observer",
    });
    await modelStarted.promise;
    host.releaseSession(session);
    await Promise.resolve();
    expect(session.isDisposed).toBe(false);

    modelReleased.resolve();
    await expect(submission).resolves.toEqual({
      threadId: "thread-1",
      response: "finished ephemeral work while detached",
    });
    await vi.waitFor(() => expect(session.isDisposed).toBe(true));
    await host.shutdown();
  });

  it("makes live session handles terminal after host shutdown without deleting snapshots", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    await session.runtime.commitUserText("delete me");
    const sessionId = session.sessionId;
    await session.snapshot();

    await host.shutdown();

    await expect(session.snapshot()).rejects.toThrow(`session is shut down: ${sessionId}`);
    await expect(session.send({ mode: "record", text: "resurrect" })).rejects.toThrow(
      `session is shut down: ${sessionId}`,
    );
    await expect(store.loadSession(sessionId)).resolves.toEqual(
      expect.objectContaining({ sessionId }),
    );
  });

  it("disposes the environment without exposing a session when initialization fails", async () => {
    const store = new MemorySessionStore();
    vi.spyOn(store, "commitSessionBatch").mockRejectedValueOnce(new Error("commit failed"));
    const environment = createTestExecutionEnvironment();
    const dispose = vi.spyOn(environment, "dispose");
    const host = createHostForEnvironment(store, environment);
    try {
      await expect(host.createSession(localCreateInput)).rejects.toThrow("commit failed");
      expect(dispose).toHaveBeenCalledOnce();
      expect(await host.listSessions()).toEqual([]);
    } finally {
      await host.shutdown();
    }
  });

  it("disposes every live execution environment when a shutdown snapshot fails", async () => {
    const store = new MemorySessionStore();
    const firstEnvironment = createTestExecutionEnvironment();
    const secondEnvironment = createTestExecutionEnvironment();
    firstEnvironment.dispose = vi.fn(async () => {});
    secondEnvironment.dispose = vi.fn(async () => {});
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(firstEnvironment)
      .mockResolvedValueOnce(secondEnvironment);
    const host = createHost(store, {
      executionEnvironmentResolver: {
        resolve,
        restore: async () => createTestExecutionEnvironment(),
      },
    });

    const first = await host.createSession(localCreateInput);
    vi.spyOn(first, "snapshot").mockRejectedValueOnce(new Error("snapshot failed"));
    await host.createSession(localCreateInput);

    await expect(host.shutdown()).rejects.toThrow("failed to shut down local session host");
    expect(firstEnvironment.dispose).toHaveBeenCalledTimes(1);
    expect(secondEnvironment.dispose).toHaveBeenCalledTimes(1);
  });

  it("moves pending messages into history on recovery without an automatic wake", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const sessionId = "stored-running";
    await seedSession(store, sessionId, [
      {
        type: "input.accepted",
        messageId: "queue",
        mode: "queue",
        clientKey: "job",
        content: [{ type: "text", text: "later" }],
      },
      { type: "agent.started" },
      {
        type: "input.accepted",
        messageId: "steer",
        mode: "steer",
        content: [{ type: "text", text: "first" }],
      },
    ]);
    const recovered = await host.observeSession(sessionId);
    const snapshot = await recovered.snapshot();
    expect(mainAgent(snapshot)).toMatchObject({
      lifecycle: "idle",
      idleReason: { status: "interrupted" },
      pendingUserMessages: { messages: [] },
    });
    expect(currentEntries(mainAgent(snapshot)).map(({ id }) => id)).toEqual(["steer", "queue"]);
    expect(await recovered.send({ mode: "queue", text: "again", clientKey: "job" })).toEqual({
      messageId: "queue",
    });
    recovered.runtime.notifications.add("late notification");
    await new Promise((resolve) => setImmediate(resolve));
    const waiting = await recovered.snapshot();
    expect(waiting.agents).toEqual(snapshot.agents);
    expect(waiting.inbox).toMatchObject([{ title: "late notification", delivered: false }]);
    expect(await store.loadSession(sessionId)).toEqual(waiting);
    await host.shutdown();
  });

  it("recovers completed draft blocks and records a single history failure notice", async () => {
    const store = new MemorySessionStore();
    const id = "stored-draft";
    const messageId = "assistant-draft";
    await seedSession(store, id, [
      { type: "agent.started" },
      { type: "assistant.started", messageId },
      {
        type: "assistant.textCompleted",
        messageId,
        contentIndex: 0,
        block: { type: "text", text: "completed before shutdown" },
      },
    ]);
    const host = createHost(store, {
      history: new HistoryManager(new LocalHistoryStore(":memory:"), { maxPendingBytes: 0 }),
    });
    const session = await host.observeSession(id);
    const agent = mainAgent(await session.snapshot());
    expect(agent.lifecycle).toBe("idle");
    expect(agent.draft).toBeUndefined();
    expect(currentEntries(agent)).toMatchObject([
      {
        id: messageId,
        message: {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text: "completed before shutdown" }],
        },
      },
    ]);
    expect(session.runtime.rawHistoryEntries).toEqual(currentEntries(agent));
    await session.send({ mode: "record", text: "continue after recovery" });
    await session.send({ mode: "record", text: "another input" });
    const after = await session.snapshot();
    const notices = mainAgent(after).timeline.items.filter((item) => item.type === "notice");
    expect(notices).toMatchObject([{ notice: { kind: "historyUnavailable" } }]);
    expect(await store.loadSession(id)).toEqual(after);
    await expect(host.shutdown()).rejects.toThrow();
  });

  it("recovers pending input before opening an unsupported environment read-only", async () => {
    const store = new MemorySessionStore();
    const sessionId = "unsupported-env";
    const input = { id: "pending", text: "save this request", mode: "queue" };
    await seedSession(
      store,
      sessionId,
      [
        {
          type: "input.accepted",
          messageId: input.id,
          mode: input.mode,
          clientKey: "task",
          content: [{ type: "text", text: input.text }],
        },
        { type: "agent.started" },
        {
          type: "agent.created",
          agentId: "child",
          parentId: sessionId,
          title: "child",
          config: createProtocolConfig({ settings: { notifications: false } }),
        },
        {
          type: "input.accepted",
          agentId: "child",
          messageId: "child-input",
          mode: "steer",
          content: [{ type: "text", text: "child task" }],
        },
        { type: "agent.started", agentId: "child" },
      ],
      { kind: "fly-sprite", spriteName: "sprite-1", cwd: "/repo", home: "/home/sprite" },
    );
    const resolver = new CompositeExecutionEnvironmentResolver({});
    const restore = vi.spyOn(resolver, "restore");
    const host = createHost(store, { executionEnvironmentResolver: resolver });
    try {
      await expect(host.listSessions()).resolves.toEqual([{ sessionId, lifecycle: "idle" }]);
      const failure = new Error("recovery write failed");
      vi.spyOn(store, "commitSessionBatch").mockRejectedValueOnce(failure);
      await expect(host.observeSession(sessionId)).rejects.toBe(failure);
      expect(restore).not.toHaveBeenCalled();

      const reader = await host.observeSession(sessionId);
      const snapshot = await reader.snapshot();
      const agent = snapshot.agents[sessionId];
      expect(agent.lifecycle).toBe("idle");
      expect(agent.pendingUserMessages.messages).toEqual([]);
      expect(currentEntries(agent).at(-1).id).toBe(input.id);
      expect(snapshot.unavailable[sessionId]).toBeTruthy();
      expect(snapshot.unavailable.child).toBeTruthy();
      expect(currentEntries(snapshot.agents.child).at(-1).id).toBe("child-input");
      await expect(
        reader.send({ mode: "queue", text: input.text, clientKey: "task" }),
      ).resolves.toEqual({ messageId: input.id });
      await expect(reader.retry()).rejects.toThrow();
      const saved = await store.loadSession(sessionId);
      expect(saved.unavailable).toEqual({});
      expect(snapshot).toEqual({
        ...saved,
        revision: saved.revision + 1,
        unavailable: snapshot.unavailable,
      });
    } finally {
      await host.shutdown();
    }
  });
});

describe("session-owned MCP tools", () => {
  it("denies remote MCP at binding, including child access and reload", async () => {
    const environment = createTestExecutionEnvironment({
      kind: "fly-sprite",
      spriteName: "test",
      cwd: "/remote",
      home: "/home/remote",
    });
    const servers = {
      forbidden: { type: "stdio", command: "must-not-run", env: { SECRET: "private-secret" } },
    };
    const store = new MemorySessionStore();
    const load = environment.runtimeConfig;
    environment.runtimeConfig = async () => ({
      ...(await load()),
      config: toSessionConfig({ mcpServers: servers }),
    });
    const host = createHostForEnvironment(store, environment, { config: { mcpServers: servers } });
    try {
      const session = await host.createSession({
        ...localCreateInput,
        executionEnvironment: { kind: "fly-sprite", spriteName: "test", cwd: "/remote" },
      });
      const spawn = mockSpawn(session.runtime.supervisor);
      const result = await session.runtime.agent.spec.tools.get("code").execute(
        fauxToolCall("code", {
          timeout: 10_000,
          code: 'import * as agents from "@tau/agents"; import { printText } from "@tau/core"; printText(typeof mcp); await agents.spawn("work", { title: "remote" });',
        }),
        {
          agentId: "main",
          turnId: "turn",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(result.outcome).toBe("succeeded");
      expect(JSON.stringify(result)).toContain("undefined");
      const mcp = spawn.mock.calls[0][0].mcp();
      expect(mcp.available).toBe(false);
      await expect(
        mcp.callTool("forbidden", "echo", {}, new AbortController().signal),
      ).rejects.toThrow();
      expect((await session.snapshot()).catalog.mcp).toEqual({
        status: "unavailable",
        reason: "remoteExecution",
      });
      await session.reload();
      expect(session.runtime.mcp.listServers()).toEqual([]);
      expect((await session.snapshot()).catalog.mcp).toEqual({
        status: "unavailable",
        reason: "remoteExecution",
      });
      expect(JSON.stringify(await session.snapshot())).not.toContain("SECRET");
      await host.shutdown();
      const recoveredHost = createHostForEnvironment(store, environment, {
        config: { mcpServers: servers },
      });
      try {
        const recovered = await recoveredHost.observeSession(session.sessionId);
        expect((await recovered.snapshot()).catalog.mcp).toEqual({
          status: "unavailable",
          reason: "remoteExecution",
        });
        expect(recovered.runtime.mcp.available).toBe(false);
      } finally {
        await recoveredHost.shutdown();
      }
    } finally {
      await host.shutdown();
    }
  });

  it("keeps MCP usable on a failed reload and switches existing workers and threads on success", async () => {
    const store = new MemorySessionStore();
    const environment = createTestExecutionEnvironment();
    const server = {
      type: "stdio",
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/mcp_server.js", import.meta.url))],
      env: { SERVICE_TOKEN: "private-server-token" },
    };
    const load = environment.runtimeConfig;
    environment.runtimeConfig = async () => ({
      ...(await load()),
      config: toSessionConfig({ mcpServers: { replacement: server } }),
    });
    const host = createHostForEnvironment(store, environment, {
      config: { mcpServers: { original: server } },
    });
    try {
      const session = await host.createSession(localCreateInput);
      const { id, agent } = spawnNative(session, "worker");
      agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("done");
        },
      });
      await session.runtime.supervisor.waitForIdle();
      const { contextId } = await session.createEphemeralContext({ instructions: "review" });
      const thread = await session.ephemeralAgentSessions
        .get(contextId)
        .getOrCreateThread("initial");
      const original = session.runtime.mcp;
      const echo = async (manager, name) =>
        (await manager.callTool(name, "echo", { message: "hello" }, new AbortController().signal))
          .structuredContent.pid;
      const pid = await echo(original, "original");
      const before = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const commit = store.commitSessionBatch.bind(store);
      const close = vi.spyOn(McpManager.prototype, "close");
      try {
        const write = vi
          .spyOn(store, "commitSessionBatch")
          .mockImplementation(async (header, batch) => {
            if (batch.events.some((event) => event.type === "catalog.changed")) {
              expect(session.runtime.mcp).toBe(original);
              throw new Error("catalog write failed");
            }
            await commit(header, batch);
          });
        await expect(session.reload()).rejects.toThrow("catalog write failed");
        write.mockRestore();
        expect(close).toHaveBeenCalledOnce();
        expect(close.mock.contexts[0]).not.toBe(original);
      } finally {
        close.mockRestore();
      }
      expect(session.runtime.mcp).toBe(original);
      expect(await echo(session.runtime.mcp, "original")).toBe(pid);
      const rolledBack = await session.snapshot();
      expect(rolledBack.catalog).toEqual(before.catalog);
      expect(session.runtime.agentConfig.prompt).toEqual(mainAgent(before).prompt);
      expect(session.runtime.agent.spec.systemPrompt).toBe(
        agentSystemPrompt(mainAgent(before).prompt),
      );
      expect(deltas.flatMap((delta) => delta.events.map((event) => event.type))).toEqual([
        "operation.started",
        "operation.finished",
      ]);
      expect(await store.loadSession(session.sessionId)).toEqual(rolledBack);

      await session.reload();
      const after = await session.snapshot();
      expect(after.catalog.mcp).toEqual({ status: "available", servers: ["replacement"] });
      expect(mainAgent(after).prompt.environment).toContain("replacement");
      expect(after.agents[id]).toEqual(before.agents[id]);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(after);
      expect(await store.loadSession(session.sessionId)).toEqual(after);
      expect(JSON.stringify(after)).not.toContain("private-server-token");
      const replacementPid = await echo(session.runtime.mcp, "replacement");
      for (const runtime of [agent, thread.runtime]) {
        const result = await runtime.spec.tools.get("code").execute(
          fauxToolCall("code", {
            timeout: 10000,
            code: `import {callTool} from "@tau/mcp";
            import {printText} from "@tau/core";
            printText(String((await callTool("replacement", "echo", {message:"hello"})).structuredContent.pid));`,
          }),
          {
            agentId: runtime.agentIdValue,
            turnId: "turn",
            signal: new AbortController().signal,
            emitActivity: async () => {},
          },
        );
        expect(result).toMatchObject({
          outcome: "succeeded",
          content: [{ type: "text", text: expect.stringContaining(`\n${replacementPid}\n`) }],
        });
      }
    } finally {
      await host.shutdown();
    }
  });

  it("binds session servers and persists ordinary tool lifecycle through observers", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store, {
      config: {
        mcpServers: {
          host: {
            type: "stdio",
            command: process.execPath,
            args: [fileURLToPath(new URL("./fixtures/mcp_server.js", import.meta.url))],
            cwd: tmpdir(),
          },
        },
      },
    });
    let pid;
    try {
      const session = await host.createSession(localCreateInput);
      const spawn = mockSpawn(session.runtime.supervisor);
      const spawned = await session.runtime.agent.spec.tools.get("code").execute(
        fauxToolCall("code", {
          timeout: 10_000,
          code: 'import * as agents from "@tau/agents"; await agents.spawn("use the service", { title: "service task" });',
        }),
        {
          agentId: "main",
          turnId: "turn",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(spawned.outcome).toBe("succeeded");
      const launch = spawn.mock.calls[0][0];
      expect(launch.mcp().listServers()).toEqual([{ name: "host" }]);
      spawn.mockRestore();
      let projected = await session.snapshot();
      session.onDelta((delta) => {
        projected = applySessionProtocolDelta(projected, delta);
      });
      const call = fauxToolCall(
        "code",
        {
          timeout: 10_000,
          code: `
        import * as mcp from "@tau/mcp";
        import { printText, printImage } from "@tau/core";
        printText(JSON.stringify(await mcp.listServers()));
        const result = await mcp.callTool("host", "echo", { message: "host service result" });
        printText(JSON.stringify({ message: result.structuredContent.message, pid: result.structuredContent.pid }));
        await printImage((await mcp.callTool("host", "screenshot", {})).content[0]);
        printText("after screenshot");
      `,
        },
        { id: "mcp-host-call" },
      );
      const toolMessage = fauxAssistantMessage([call], { stopReason: "toolUse" });
      const responses = [toolMessage, fauxAssistantMessage("done")];
      session.runtime.agent.spec.model.stream = (context) => {
        const response = responses.shift();
        if (response !== toolMessage) {
          const result = context.messages.find(
            (message) => message.role === "toolResult" && message.toolCallId === call.id,
          );
          expect(result.content[1]).toEqual(createProtocolImage());
          expect(result.content[2]).toEqual({ type: "text", text: "after screenshot\n" });
        }
        return {
          async *[Symbol.asyncIterator]() {
            if (response === toolMessage) {
              yield { type: "toolcall_start", contentIndex: 0, partial: toolMessage };
              yield { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: toolMessage };
            }
          },
          async result() {
            return response;
          },
        };
      };
      expect(await run(session, "use the host service")).toMatchObject({ status: "completed" });
      const snapshot = await session.snapshot();
      expect(projected).toEqual(snapshot);
      expect(mainAgent(snapshot).tools[call.id]).toMatchObject({
        toolName: "code",
        status: "succeeded",
      });
      const toolResult = currentEntries(mainAgent(snapshot)).find(
        (entry) => entry.message.role === "toolResult" && entry.message.toolCallId === call.id,
      );
      expect(toolResult.message.content[1]).toEqual(createProtocolImage());
      expect(toolResult.message.content[2]).toEqual({ type: "text", text: "after screenshot\n" });
      expect(currentEntries(mainAgent(await store.loadSession(session.sessionId)))).toEqual(
        currentEntries(mainAgent(snapshot)),
      );
      expect(JSON.stringify(mainAgent(snapshot).tools[call.id])).not.toContain(
        createProtocolImage().data,
      );
      const text = toolResult.message.content[0].text;
      expect(text).toContain('"name":"host"');
      expect(text).toContain("host service result");
      expect(text).not.toContain("target");
      pid = Number(text.match(/"pid":(\d+)/)[1]);
      expect(JSON.stringify(await store.loadSession(session.sessionId))).not.toContain(
        "untrusted-target-command",
      );
      await host.shutdown();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await host.shutdown();
    }
  });

  it("isolates MCP processes between sessions and closes them on eviction", async () => {
    const host = createHost(new MemorySessionStore(), {
      config: {
        mcpServers: {
          service: {
            type: "stdio",
            command: process.execPath,
            args: [fileURLToPath(new URL("./fixtures/mcp_server.js", import.meta.url))],
          },
        },
      },
    });
    try {
      const a = await host.createSession(localCreateInput);
      const b = await host.createSession(localCreateInput);
      const invoke = async (session) =>
        (
          await session.runtime.mcp.callTool(
            "service",
            "echo",
            { message: "hello" },
            new AbortController().signal,
          )
        ).structuredContent.pid;
      const pidA = await invoke(a);
      const pidB = await invoke(b);
      expect(pidA).not.toBe(pidB);
      host.releaseSession(a);
      await vi.waitFor(() => expect(() => process.kill(pidA, 0)).toThrow());
      expect(await invoke(b)).toBe(pidB);
      await host.shutdown();
      expect(() => process.kill(pidB, 0)).toThrow();
    } finally {
      await host.shutdown();
    }
  });
});

it("keeps the committed inbox usable after rejected writes and concurrent delivery", async () => {
  const store = new MemorySessionStore();
  const host = createHost(store);
  const session = await host.createSession(localCreateInput);
  const inbox = session.runtime.notifications;
  const persist = store.commitSessionBatch.bind(store);
  const deliveries = [];
  session.onDelta(({ events }) => {
    for (const event of events)
      if (event.type === "notification.recorded") deliveries.push(event.titles);
  });
  const delivering = deferred();
  const resume = deferred();
  const writes = vi.spyOn(store, "commitSessionBatch").mockImplementation(async (header, batch) => {
    if (batch.events.some((event) => event.type === "notification.recorded")) {
      delivering.resolve();
      await resume.promise;
    }
    await persist(header, batch);
  });
  session.runtime.agent.spec.model.stream = () => ({
    async *[Symbol.asyncIterator]() {},
    async result() {
      return fauxAssistantMessage("noted");
    },
  });
  try {
    writes.mockRejectedValueOnce(new Error("disk full"));
    await expect(session.notify({ title: "lost" })).rejects.toThrow("disk full");
    expect(inbox.list()).toEqual([]);
    await session.notify(Array.from({ length: 256 }, (_, i) => ({ title: String(i) })));
    await delivering.promise;
    const addition = session.notify({ title: "new" });
    expect(inbox.list().at(-1).title).toBe("255");
    resume.resolve();
    await addition;
    await session.waitForActiveWork();
    const stored = (await store.loadSession(session.sessionId)).inbox;
    expect(stored).toHaveLength(256);
    expect(stored[0].title).toBe("1");
    expect(stored.at(-1)).toMatchObject({ title: "new", delivered: true });
    expect(deliveries).toEqual([Array.from({ length: 256 }, (_, i) => String(i)), ["new"]]);
    expect(inbox.list()).toEqual(stored.map(({ delivered, ...entry }) => entry));
    writes.mockRejectedValueOnce(new Error("disk full"));
    await expect(inbox.read(stored[0].id)).rejects.toThrow("disk full");
    expect(inbox.list()[0].read).toBe(false);
    expect((await inbox.read(stored[0].id)).read).toBe(true);
  } finally {
    resume.resolve();
    await host.shutdown();
  }
});

it("keeps automations off for both the SDK and the agent after recovery without disabling notifications", async () => {
  const store = new MemorySessionStore();
  const host = createHost(store);
  const client = await createTauSdkClientFromTransport(
    new InProcessSessionProtocolTransport({ host }),
  );
  let id;
  try {
    const session = await client.sessions.create({ ...localCreateInput, automations: false });
    id = session.id;
    expect(session.state.automationsEnabled).toBe(false);
    await expect(
      session.automations({
        action: "enable",
        options: {
          id: "watch",
          code: "1;",
          execution: { type: "continuous" },
        },
      }),
    ).rejects.toMatchObject({ code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest });
    await expect(session.listAutomationRuns()).rejects.toMatchObject({
      code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
    });
    await session.notify({ title: "later", at: new Date(Date.now() + 3600000).toISOString() });
  } finally {
    await client.close();
    await host.shutdown();
  }
  const recoveredHost = createHost(store);
  try {
    const recovered = await recoveredHost.observeSession(id);
    expect(await recovered.snapshot()).toMatchObject({
      automationsEnabled: false,
      inbox: [{ title: "later" }],
    });
    await expect(recovered.automations({ action: "run", id: "watch" })).rejects.toThrow(
      /turned off/,
    );
    const tool = recovered.runtime.agent.spec.tools.get("code");
    expect(tool.schema.description).not.toContain("@tau/automations");
    const result = await tool.execute(
      {
        id: "start",
        name: "code",
        arguments: {
          timeout: 10000,
          code: `import { enable } from "@tau/automations"; await enable({id: "watch", code: "1;", execution: {type: "continuous"}});`,
        },
      },
      {
        agentId: id,
        turnId: "turn",
        signal: new AbortController().signal,
        emitActivity: async () => {},
      },
    );
    expect(result.outcome).toBe("failed");
    expect(toolBody(result)).toContain("@tau/automations");
  } finally {
    await recoveredHost.shutdown();
  }
});

it("reports failed runs to SDK observers even with notifications off", async () => {
  const store = new MemorySessionStore();
  const host = createHost(store);
  const session = await host.createSession({ ...localCreateInput, notifications: false });
  const client = await createTauSdkClientFromTransport(
    new InProcessSessionProtocolTransport({ host }),
  );
  try {
    const observed = await client.sessions.observe(session.sessionId);
    await expect(observed.notify({ title: "test" })).rejects.toMatchObject({
      code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
    });
    const [started] = await observed.automations({
      action: "enable",
      options: {
        id: "example",
        execution: { type: "continuous" },
        code: 'throw Error("missing data");',
      },
    });
    await vi.waitFor(() => expect(observed.state.automations).toEqual([]));
    expect(await observed.readAutomationRun(started.runId)).toMatchObject({
      status: "failed",
      output: expect.stringContaining("missing data"),
      truncated: false,
    });
    const notice = mainAgent(observed.state).timeline.items.at(-1).notice;
    expect(notice).toMatchObject({
      kind: "automationFailed",
      severity: "error",
      instanceId: "example",
      runId: started.runId,
      content: expect.arrayContaining([expect.stringContaining("missing data")]),
    });
    expect(
      mainAgent(await store.loadSession(session.sessionId)).timeline.items.at(-1).notice,
    ).toEqual(notice);
  } finally {
    await client.close();
    await host.shutdown();
  }
});

it.each([true, false])(
  "publishes a stopped automation when its notice write fails (attached: %s)",
  async (attached) => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession({ ...localCreateInput, notifications: false });
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    try {
      const observed = attached ? await client.sessions.observe(session.sessionId) : undefined;
      const feedback = [];
      session.onEphemeral(({ event }) => feedback.push(event));
      vi.spyOn(store, "commitSessionBatch").mockRejectedValueOnce(new Error("disk full"));
      await session.automations({
        action: "enable",
        options: {
          id: "failing",
          execution: { type: "continuous" },
          code: 'throw Error("failed");',
        },
      });
      host.releaseSession(session);
      await vi.waitFor(() =>
        expect(feedback).toMatchObject([{ type: "feedback.notice", tone: "error" }]),
      );
      if (observed) {
        await vi.waitFor(() => expect(observed.state.automations).toEqual([]));
        expect(host.loadStatus(session.sessionId).holds.automations).toBe(0);
        await observed.unobserve();
      }
      await vi.waitFor(() => expect(session.isDisposed).toBe(true));
    } finally {
      await client.close();
      await host.shutdown();
    }
  },
);

it("commits SDK reminder cancellation once and releases a disconnected session", async () => {
  const store = new MemorySessionStore();
  const host = createHost(store);
  const session = await host.createSession(localCreateInput);
  const client = await createTauSdkClientFromTransport(
    new InProcessSessionProtocolTransport({ host }),
  );
  try {
    const observed = await client.sessions.observe(session.sessionId);
    await observed.notify({ title: "mistake", at: new Date(Date.now() + 3600000).toISOString() });
    const [{ id }] = observed.state.inbox;
    host.releaseSession(session);
    vi.spyOn(store, "commitSessionBatch").mockRejectedValueOnce(new Error("disk full"));
    await expect(observed.cancelNotification(id)).rejects.toThrow();
    expect(observed.state.inbox).toHaveLength(1);
    expect(host.loadStatus(session.sessionId).holds.scheduledReminders).toBe(1);
    expect(await observed.cancelNotification(id)).toBe(true);
    expect(await observed.cancelNotification(id)).toBe(false);
    expect(observed.state.inbox).toEqual([]);
    expect((await store.loadSession(session.sessionId)).inbox).toEqual([]);
    await observed.unobserve();
    await vi.waitFor(() => expect(session.isDisposed).toBe(true));
  } finally {
    await client.close();
    await host.shutdown();
  }
});

it.each([true, false])(
  "restores reminders paused and delivers once via SDK (already due: %s)",
  async (alreadyDue) => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const at = new Date(Date.now() + 60000).toISOString();
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    const observed = await client.sessions.observe(session.sessionId);
    const body = "a full prompt ".repeat(4000);
    try {
      await observed.notify([
        { title: "one", body, at },
        { title: "two", at },
      ]);
      expect(observed.state.inbox).toHaveLength(2);
      expect(await observed.processPendingNotifications()).toBe(false);
      await observed.automations({
        action: "enable",
        options: {
          id: "tomorrow",
          code: 'throw Error("should not run")',
          execution: { type: "once", at },
        },
      });
      expect(observed.state.automations[0].enabled).toBe(true);
      expect(await client.sessions.loadStatus(session.sessionId)).toMatchObject({
        state: "loaded",
        holds: { clients: 2, automations: 1, scheduledReminders: 2 },
      });
    } finally {
      await client.close();
      await host.shutdown();
    }
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: Date.parse(at) + (alreadyDue ? 1 : -1000),
    });
    const recoveredHost = createHost(store);
    const recovered = await recoveredHost.observeSession(session.sessionId);
    const second = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host: recoveredHost }),
    );
    try {
      const restored = await second.sessions.observe(session.sessionId);
      expect(restored.state.automations).toEqual([]);
      expect(await second.sessions.loadStatus(session.sessionId)).toMatchObject({
        holds: { automations: 0, scheduledReminders: alreadyDue ? 0 : 2 },
      });
      expect(mainAgent(restored.state).lifecycle).toBe("idle");
      const model = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("ok");
        },
      }));
      recovered.runtime.agent.spec.model.stream = model;
      await vi.advanceTimersByTimeAsync(2000);
      await recovered.waitForActiveWork();
      expect(model).not.toHaveBeenCalled();
      expect(await restored.processPendingNotifications()).toBe(true);
      await recovered.waitForActiveWork();
      expect(model).toHaveBeenCalledTimes(1);
      expect(await restored.processPendingNotifications()).toBe(false);
      const inbox = recovered.runtime.notifications;
      expect((await inbox.read(restored.state.inbox[0].id)).body).toBe(body);
      expect((await store.loadSession(session.sessionId)).inbox).toMatchObject([
        { read: true, delivered: true },
        { read: false, delivered: true },
      ]);
    } finally {
      vi.useRealTimers();
      await second.close();
      await recoveredHost.shutdown();
    }
  },
);

it("runs discovered programs against the session filesystem, reuses state and keeps live schedules out of recovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "tau-automation-"));
  const cwd = join(home, "project");
  const dir = join(cwd, ".tau", "automations", "poll");
  mkdirSync(dir, { recursive: true });
  const store = new MemorySessionStore();
  const host = createHostForEnvironment(
    store,
    createTestExecutionEnvironment({ kind: "local", cwd, home }),
  );
  const session = await host.createSession({
    ...localCreateInput,
    executionEnvironment: { kind: "local", cwd },
  });
  const client = await createTauSdkClientFromTransport(
    new InProcessSessionProtocolTransport({ host }),
  );
  const observed = await client.sessions.observe(session.sessionId);
  try {
    writeFileSync(
      join(dir, "automation.json"),
      JSON.stringify({ execution: { type: "interval", every: "1h" } }),
    );
    const path = join(dir, "index.js");
    writeFileSync(
      path,
      `import {input,sleep} from '@tau/core'; import {context} from '@tau/automations'; import {writeText} from '@tau/files'; const {stateDir,tempDir}=await context();await sleep(1);await writeText(stateDir+'/value',input.repo);await writeText('temp-path',tempDir);`,
    );
    expect(await observed.automations({ action: "list" })).toMatchObject([
      { id: "poll", enabled: false },
    ]);
    const enable = {
      action: "enable",
      options: { name: "poll", id: "ci", input: { repo: "tau" } },
    };
    await observed.automations(enable);
    await observed.automations(enable);
    await vi.waitFor(
      () => expect(observed.state.automations[0]).toMatchObject({ enabled: true, running: false }),
      { timeout: 5000 },
    );
    expect(observed.state.automations[0].error).toBeUndefined();
    expect(() => readFileSync(readFileSync(join(cwd, "temp-path"), "utf8"))).toThrow(/ENOENT/);
    writeFileSync(
      path,
      `import {printText} from '@tau/core';import {context} from '@tau/automations'; import {readText} from '@tau/files';printText('saved:'+await readText((await context()).stateDir+'/value'));`,
    );
    await observed.automations({ action: "run", id: "ci" });
    await vi.waitFor(() => expect(observed.state.automations[0].running).toBe(false));
    const latest = observed.state.automations[0].runId;
    expect(await observed.readAutomationRun(latest)).toMatchObject({
      status: "succeeded",
      output: expect.stringContaining("saved:tau"),
    });
    expect((await store.loadSession(session.sessionId)).automations).toEqual([]);
    mkdirSync(join(dir, "../shared"));
    mkdirSync(join(dir, "../broken"));
    writeFileSync(join(dir, "../broken/automation.json"), "{");
    const items = await observed.automations({ action: "list" });
    expect(items.map((item) => item.id).sort()).toEqual(["broken", "ci", "poll"]);
    expect(items.find((item) => item.id === "broken").diagnostic).toContain("broken");
    await expect(observed.automations({ action: "enable", id: "broken" })).rejects.toThrow(
      /broken/,
    );
    for (const manifest of [
      JSON.stringify({ description: "x".repeat(4097), execution: { type: "continuous" } }),
      JSON.stringify({ execution: { type: "continuous" } }).padEnd(65537),
    ]) {
      writeFileSync(join(dir, "../broken/automation.json"), manifest);
      const definitions = await observed.automations({ action: "list" });
      expect(definitions.find((item) => item.id === "broken").diagnostic).toEqual(
        expect.any(String),
      );
      await expect(observed.automations({ action: "enable", id: "broken" })).rejects.toThrow();
    }
    const execution = { type: "cron", expression: "0 9 * * *", timezone: "Europe/Helsinky" };
    writeFileSync(join(dir, "../broken/automation.json"), JSON.stringify({ execution }));
    const listing = await observed.automations({ action: "list" });
    expect(listing.find((item) => item.id === "broken").diagnostic).toContain(execution.timezone);
    await expect(
      observed.automations({ action: "enable", options: { code: "1;", id: "invalid", execution } }),
    ).rejects.toThrow(/Europe\/Helsinky/);
    await observed.automations({ action: "disable", id: "ci" });
    expect(observed.state.automations).toEqual([]);
    const completed = await observed.listAutomationRuns("ci");
    expect(completed).toHaveLength(2);
    expect(completed[0]).toMatchObject({ id: latest, instanceId: "ci", status: "succeeded" });
    expect(completed[0]).not.toHaveProperty("output");
    await expect(observed.readAutomationRun("missing")).rejects.toMatchObject({
      code: SESSION_PROTOCOL_ERROR_CODES.notFound,
    });
    await expect(observed.automations({ action: "enable", id: "ci" })).rejects.toThrow();

    await observed.automations({
      action: "enable",
      options: {
        id: "loop",
        code: `import {sleep} from '@tau/core';await sleep(60000)`,
        execution: { type: "continuous" },
      },
    });
    await observed.interrupt();
    const loop = observed.state.automations.at(-1);
    expect(await observed.readAutomationRun(loop.runId)).toMatchObject({
      status: "running",
      instanceId: "loop",
    });
    await observed.automations({ action: "disable", id: "loop" });
    expect(observed.state.automations).toEqual([]);
    expect(await observed.listAutomationRuns("loop")).toMatchObject([{ status: "cancelled" }]);
    expect(await observed.listAutomationRuns()).toHaveLength(3);
    expect(await observed.readAutomationRun(latest)).toMatchObject({
      output: expect.stringContaining("saved:tau"),
    });
  } finally {
    await client.close();
    await host.shutdown();
    rmSync(home, { recursive: true, force: true });
  }
});

it("keeps a disconnected session alive for a nested automation and reports each recurring failure", async () => {
  const host = createHost(new MemorySessionStore());
  const session = await host.createSession(localCreateInput);
  session.runtime.agent.spec.model.stream = () => ({
    async *[Symbol.asyncIterator]() {},
    async result() {
      return fauxAssistantMessage("noted");
    },
  });
  try {
    await session.automations({
      action: "enable",
      options: {
        id: "parent",
        execution: { type: "continuous" },
        code: `
 import {enable} from '@tau/automations';
 import {notify} from '@tau/notifications';
 const watcher=await enable({id:'watch',execution:{type:'interval',every:'1h'},code:'throw new Error("bad poll")'});
 await notify([{title:watcher.id},{title:'second'}]);`,
      },
    });
    host.releaseSession(session);
    await vi.waitFor(() => expect(session.runtime.notifications.list()).toHaveLength(3), {
      timeout: 2500,
    });
    await session.waitForActiveWork();
    expect(await host.collectSession(session.sessionId)).toMatchObject({
      disposed: false,
      status: { holds: { clients: 0, automations: 1, scheduledReminders: 0 } },
    });
    expect((await session.snapshot()).automations).toMatchObject([
      {
        enabled: true,
        running: false,
        startedBy: "automation",
        error: expect.stringContaining("bad poll"),
      },
    ]);
    await session.automations({ action: "run", id: "watch" });
    await vi.waitFor(() =>
      expect(
        session.runtime.notifications.list().filter((item) => item.title.includes("failed")),
      ).toHaveLength(2),
    );
    await session.waitForActiveWork();
    const failures = session.runtime.automations.runs.list("watch");
    expect(failures).toMatchObject([{ status: "failed" }, { status: "failed" }]);
    expect(
      session.runtime.notifications.list().some((item) => item.body?.includes(failures[1].id)),
    ).toBe(true);
    await session.automations({ action: "disable", id: "watch" });
    await vi.waitFor(() => expect(session.isDisposed).toBe(true));
  } finally {
    await host.shutdown();
  }
});

it("schedules cron in local time and runs a one-off only once", async () => {
  const host = createHost(new MemorySessionStore());
  const session = await host.createSession(localCreateInput);
  const start = Date.parse("2026-03-28T07:01:00Z");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: start });
  try {
    const cron = { type: "cron", expression: "0 9 * * *", timezone: "Europe/Helsinki" };
    const [daily] = await session.automations({
      action: "enable",
      options: { id: "daily", execution: cron, code: "1;" },
    });
    expect(daily.nextRun).toBe(Date.parse("2026-03-29T06:00:00Z"));
    const at = new Date(start + 1000).toISOString();
    const finished = deferred();
    session.onDelta((delta) => {
      for (const event of delta.events)
        if (
          event.type === "automations.changed" &&
          !event.instances.some((item) => item.id === "once")
        )
          finished.resolve();
    });
    const once = {
      action: "enable",
      options: {
        id: "once",
        execution: { type: "once", at },
        code: `import {printText} from '@tau/core';printText('ran');`,
      },
    };
    await session.automations(once);
    await session.automations(once);
    await vi.advanceTimersByTimeAsync(1000);
    await finished.promise;
    await vi.advanceTimersByTimeAsync(60000);
    await expect(session.automations(once)).rejects.toThrow();
    expect((await session.snapshot()).automations.map((item) => item.id)).toEqual(["daily"]);
    const runs = session.runtime.automations.runs;
    expect(runs.list("once")).toMatchObject([{ startedAt: start + 1000, status: "succeeded" }]);
    expect(runs.read(runs.list("once")[0].id).output).toContain("ran");
  } finally {
    await host.shutdown();
    vi.useRealTimers();
  }
});
