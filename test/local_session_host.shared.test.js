import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { describe, expect, it, vi } from "vitest";
import { toSessionConfig } from "../dist/core/config/ownership.js";
import { HistoryManager } from "../dist/core/history/history_manager.js";
import { LocalHistoryStore } from "../dist/core/history/local_history_store.js";
import { McpManager } from "../dist/core/mcp/manager.js";
import { loadModelResolver, resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { renderSubagentPrefixPrompt } from "../dist/core/static/index.js";
import { ToolCatalog } from "../dist/core/tools/catalog.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import {
  buildToolRunPresentation,
  TOOL_UI_FACET_VERSION,
} from "../dist/core/tools/presentation.js";
import { ModelRuntime } from "../dist/core/utils/model_stream.js";
import {
  isTauUserMessageHidden,
  prependTauUserMetadata,
  stripTauUserDisplayText,
} from "../dist/core/utils/user_metadata.js";
import { HostedEphemeralAgentSession } from "../dist/host/hosted_ephemeral_agent_session.js";
import { LocalSessionHost } from "../dist/host/local_session_host.js";
import { EphemeralThreadBusyError } from "../dist/host/session_host.js";
import {
  applySessionProtocolDelta,
  SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES,
  SESSION_PROTOCOL_VERSION,
} from "../dist/protocol/session_protocol.js";
import { createTauSdkClientFromTransport } from "../dist/sdk/session.js";
import { FileSessionStore } from "../dist/store/file_session_store.js";
import { MemorySessionStore } from "../dist/store/memory_session_store.js";
import {
  LEGACY_SESSION_MODEL_CONTEXT_KEY,
  STORED_SESSION_DOCUMENT_FORMAT,
  STORED_SESSION_DOCUMENT_VERSION,
} from "../dist/store/session_snapshot_migrations.js";
import { InProcessSessionProtocolTransport } from "../dist/transport/in_process_session_transport.js";
import {
  createProtocolImage,
  createProtocolSnapshot,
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
      bootstrap: { modelResolver: { resolveModel } },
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
    canRestore: (snapshot) => snapshot.kind === "local",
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
      canRestore: () => true,
      restore: async () => executionEnvironment,
    },
  });
}

function promptFixture() {
  return {
    environmentTag: "<environment></environment>",
    baseSystemPrompt: "system prompt",
  };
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
    originHistoryEntryId: "origin",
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

function expectedModel(persona = personas[0]) {
  const thinkingLevelMap = persona.model.thinkingLevelMap
    ? Object.fromEntries(
        Object.entries(persona.model.thinkingLevelMap).filter((entry) => entry[1] !== undefined),
      )
    : undefined;
  return {
    id: persona.model.id,
    name: persona.model.name,
    api: persona.model.api,
    provider: persona.model.provider,
    baseUrl: persona.model.baseUrl,
    reasoning: persona.model.reasoning,
    ...(thinkingLevelMap && Object.keys(thinkingLevelMap).length > 0 ? { thinkingLevelMap } : {}),
    input: [...persona.model.input],
    cost: { ...persona.model.cost },
    contextWindow: persona.model.contextWindow,
    maxTokens: persona.model.maxTokens,
    ...(persona.model.compat !== undefined
      ? { compat: structuredClone(persona.model.compat) }
      : {}),
  };
}

function expectedCatalogPersona(persona = personas[0]) {
  return {
    id: persona.id,
    label: persona.label,
    ...(persona.description !== undefined ? { description: persona.description } : {}),
    ...(persona.allowedReasoningLevels
      ? { allowedReasoningLevels: [...persona.allowedReasoningLevels] }
      : {}),
    subagentLaunchModels: [...(persona.subagentLaunchModels ?? [])],
    source: persona.source,
  };
}

function expectedCatalog(persona = personas[0]) {
  return {
    personas: [expectedCatalogPersona(persona)],
    prompts: [],
    skills: [],
    mcp: { status: "available", servers: [] },
    speechVocabulary: [],
  };
}

function expectedSettings(persona = personas[0]) {
  return {
    autoCompactThresholdTokens: null,
    effectiveAutoCompactThresholdTokens: persona.model.contextWindow - 16384,
    personaId: persona.id,
    notifications: true,
    ...(persona.settings.reasoning !== undefined ? { reasoning: persona.settings.reasoning } : {}),
    ...(persona.settings.serviceTier !== undefined
      ? { serviceTier: persona.settings.serviceTier }
      : {}),
  };
}

function createStoredSnapshot(overrides = {}) {
  const persona = overrides.persona ?? personas[0];
  const systemPrompt = overrides.systemPrompt ?? "system prompt";
  const historyEntries = overrides.historyEntries ?? [];
  const messages = overrides.messages ?? [
    {
      id: "system",
      state: "committed",
      modelVisible: true,
      message: { role: "system", content: systemPrompt, timestamp: 0 },
    },
    ...historyEntries.map((entry) => ({
      id: entry.id,
      state: "committed",
      modelVisible: true,
      message: {
        timestamp: entry.message.timestamp ?? 0,
        ...entry.message,
      },
    })),
  ];
  return createProtocolSnapshot({
    ...overrides,
    sessionId: overrides.sessionId ?? "stored-session",
    agentState: overrides.agentState ?? {
      revision: historyEntries.length,
      modelContextKey: "stored-context",
    },
    bootstrap: overrides.bootstrap ?? {
      model: expectedModel(persona),
      prompt: {
        environmentTag: promptFixture().environmentTag,
        subagentSystemPrompt: promptFixture().subagentSystemPrompt,
      },
    },
    catalog: overrides.catalog ?? expectedCatalog(persona),
    settings: overrides.settings ?? expectedSettings(persona),
    messages,
  });
}

function snapshotUserMessageCount(snapshot) {
  return snapshot.messages.filter((message) => message.message.role === "user").length;
}

function assistantMessageWithToolCalls(toolCalls, costTotal = 0) {
  return {
    role: "assistant",
    api: "anthropic",
    provider: "anthropic",
    model: "claude-opus-4-8-20260115",
    stopReason: "tool_call",
    content: toolCalls,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
    },
    timestamp: 1,
  };
}

function assistantPartial(text) {
  return {
    text,
    thinking: "",
    toolCalls: [],
    hasTextStarted: Boolean(text),
    hasAnyThinking: false,
  };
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

  async commitSessionSnapshot(snapshot, options = {}) {
    const gate = this.nextCommitGate;
    if (gate) {
      this.nextCommitGate = undefined;
      gate.markStarted();
      await gate.released;
    }
    await super.commitSessionSnapshot(snapshot, options);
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
    const session = await HostedEphemeralAgentSession.create({
      promptContext: {
        cwd: "/repo",
        home: "/home/user",
        platform: "linux",
        includeAgentContext: false,
      },
      contextId: "context-1",
      sessionId: "session-1",
      sessionStartedAt: 0,
      persona: personas[0],
      config: toSessionConfig({}),
      includeAgentContext: false,
      executionEnvironment: createTestExecutionEnvironment(),
      instructions: "review",
      history: {},
      mcp: new McpManager(),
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
    const host = createHost(new MemorySessionStore());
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
      const turn = observed.submit("task");
      await started.promise;
      const recorded = observed.record("command output", { historyEntryId: "command-output" });
      gate.resolve();
      expect((await turn).turn.status).toBe("completed");
      expect((await recorded).userHistoryEntryId).toBe("command-output");
      expect(calls).toBe(2);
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
      expect(projected.timeline.items.filter((item) => item.type === "notice")).toHaveLength(0);
      await vi.waitFor(() =>
        expect(
          Object.values(projected.turns).filter((turn) => turn.state === "settled"),
        ).toHaveLength(1),
      );
      await session.waitForActiveWork();
      expect(stream).toHaveBeenCalledTimes(1);
      expect(session.runtime.notifications.list().every((entry) => !entry.read)).toBe(true);
      const notices = projected.timeline.items.filter(
        (item) => item.type === "notice" && item.notice.kind === "tau.notifications",
      );
      expect(notices).toHaveLength(1);
      expect(JSON.stringify(notices)).not.toContain("<system>");
      expect(
        projected.messages
          .filter((entry) => entry.message.role === "user")
          .every((entry) => isTauUserMessageHidden(entry.message)),
      ).toBe(true);
      expect(projected).toEqual(await session.snapshot());
      expect(session.interruptTurn()).toBe(false);
      session.runtime.notifications.add("after an idle stop");
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
      await session.waitForActiveWork();
      expect(session.runtime.notifications.signal()).toBeUndefined();
      expect(
        projected.timeline.items.filter(
          (item) => item.type === "notice" && item.notice.kind === "tau.notifications",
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
          assistantMessageId: "message",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(result.outcome).toBe("succeeded");
      host.releaseSession(session);
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
      await session.waitForActiveTurn();
      expect(backgroundJobs.codeJobs.hasRunning).toBe(true);
      const [progress] = notifications.list();
      expect(progress.body).toBe("request 42");
      const id = progress.title.match(/[a-f0-9-]{36}/)[0];
      expect(result.content[0].text).toContain(id);
      notifications.read(progress.id);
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

  it("keeps the notification message as the root of an automatic turn joined by a record", async () => {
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
      recorded ??= session.record({ text: "command output" });
      return commit(id);
    });
    try {
      session.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(recorded).toBeDefined());
      await expect(recorded).resolves.toBeTruthy();
      await session.waitForActiveWork();
      const turns = Object.values((await session.snapshot()).turns);
      expect(turns).toEqual([
        expect.objectContaining({
          state: "settled",
          outcome: expect.objectContaining({ status: "completed" }),
        }),
      ]);
      const users = session.runtime.agent.rawHistoryEntriesSnapshot.filter(
        (entry) => entry.message.role === "user",
      );
      expect(users.map((entry) => entry.id)[0]).toBe(turns[0].userHistoryEntryId);
    } finally {
      await host.shutdown();
    }
  });

  it("settles a receipt failed by its notification continuation and pauses automatic turns", async () => {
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
      const accepted = await session.acceptTurn({ text: "task" });
      const result = await session.runAcceptedTurn(accepted.userHistoryEntryId);
      expect(calls).toBe(2);
      expect(result.turn).toMatchObject({ status: "failed", stopReason: "error" });
      expect((await session.snapshot()).turns[accepted.userHistoryEntryId]).toMatchObject({
        state: "settled",
        outcome: result.turn,
      });
      session.runtime.notifications.add("after the failure");
      await new Promise((resolve) => setImmediate(resolve));
      await session.waitForActiveWork();
      expect(calls).toBe(2);
    } finally {
      await host.shutdown();
    }
  });

  it("wakes again for a notification arriving on the last automatic subturn", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const updateSpec = session.runtime.agent.updateSpec.bind(session.runtime.agent);
    vi.spyOn(session.runtime.agent, "updateSpec").mockImplementation((spec) =>
      updateSpec({ ...spec, maxModelSubturns: 1 }),
    );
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
      const turns = Object.values((await session.snapshot()).turns);
      expect(turns).toHaveLength(2);
      expect(
        turns.every((turn) => turn.state === "settled" && turn.outcome.status === "completed"),
      ).toBe(true);
      expect(session.runtime.notifications.hasUndelivered()).toBe(false);
    } finally {
      await host.shutdown();
    }
  });

  it("waits for automatic turn interruption and receipt settlement", async () => {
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
      session.interruptTurn();
      let stopped = false;
      const waiting = session.waitForActiveTurn().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      gate.resolve();
      await waiting;
      expect(session.isTurnRunning).toBe(false);
      expect(Object.values((await session.snapshot()).turns)).toEqual([
        expect.objectContaining({
          state: "settled",
          outcome: expect.objectContaining({ status: "aborted" }),
        }),
      ]);
      session.runtime.notifications.add("after the interruption");
      await new Promise((resolve) => setImmediate(resolve));
      await session.waitForActiveWork();
      expect(Object.values((await session.snapshot()).turns)).toHaveLength(1);
    } finally {
      gate.resolve();
      await host.shutdown();
    }
  });

  it("settles an automatic receipt as failed after a settlement write fails", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    });
    const commit = store.commitSessionSnapshot.bind(store);
    let failures = 0;
    vi.spyOn(store, "commitSessionSnapshot").mockImplementation(async (snapshot, options) => {
      if (
        Object.values(snapshot.turns).some((turn) => turn.state === "settled") &&
        failures === 0
      ) {
        failures += 1;
        throw new Error("settlement write failed");
      }
      return await commit(snapshot, options);
    });
    try {
      session.runtime.notifications.add("child finished");
      await vi.waitFor(() => expect(failures).toBeGreaterThan(0));
      await session.waitForActiveWork();
      const snapshot = await session.snapshot();
      expect(Object.values(snapshot.turns)).toEqual([
        expect.objectContaining({
          state: "settled",
          outcome: expect.objectContaining({ status: "failed" }),
        }),
      ]);
      expect(await store.loadSession(session.sessionId)).toEqual(snapshot);
      const accepted = await session.acceptTurn({ text: "continue" });
      await session.runAcceptedTurn(accepted.userHistoryEntryId);
      session.runtime.notifications.add("another child finished");
      await vi.waitFor(async () =>
        expect(Object.values((await session.snapshot()).turns)).toHaveLength(3),
      );
      await session.waitForActiveWork();
      expect(
        Object.values((await session.snapshot()).turns).every((turn) => turn.state === "settled"),
      ).toBe(true);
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
      expect((await session.snapshot()).timeline.items).toContainEqual(
        expect.objectContaining({
          type: "notice",
          notice: expect.objectContaining({ kind: "tau.turn.failed", severity: "error" }),
        }),
      );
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
      expect((await session.snapshot()).settings.notifications).toBe(false);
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
          assistantMessageId: "message",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(result.content[0].text).toBe("unavailable");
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
      const release = session.holdTurnAdmission();
      session.runtime.notifications.add("pending");
      await new Promise((resolve) => setImmediate(resolve));
      expect(Object.keys((await session.snapshot()).turns)).toHaveLength(0);
      release();
      host.releaseSession(session);
      await started.promise;
      expect(session.isDisposed).toBe(false);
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
      expect((await session.snapshot()).settings).toMatchObject({
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 128000,
      });
      await session.setAutoCompactThreshold(100000);
      await session.setPersona("first", { autoCompactThresholdTokens: 100000 });
      await session.reload();
      await session.setReasoning("high");
      expect((await session.snapshot()).settings.autoCompactThresholdTokens).toBe(100000);
      await host.shutdown();
      host = createHostForEnvironment(store, environment, options);
      session = await host.observeSession(id);
      expect((await session.snapshot()).settings.autoCompactThresholdTokens).toBe(100000);
      const before = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      await session.setPersona("second");
      const after = await session.snapshot();
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(after);
      expect(after.settings).toMatchObject({
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 73616,
      });
      await session.setAutoCompactThreshold(50000);
      await session.setAutoCompactThreshold(null);
      expect((await session.snapshot()).settings.effectiveAutoCompactThresholdTokens).toBe(73616);
      await host.shutdown();
      options.autoCompactDefaults.thresholdTokens = 70000;
      host = createHostForEnvironment(store, environment, options);
      session = await host.observeSession(id);
      expect((await session.snapshot()).settings).toMatchObject({
        personaId: "second",
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 70000,
      });
      await session.setPersona("first");
      expect((await session.snapshot()).settings).toMatchObject({
        autoCompactThresholdTokens: null,
        effectiveAutoCompactThresholdTokens: 70000,
      });
    } finally {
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
      expect((await reload).snapshot.settings.personaId).toBe(second.id);
    } finally {
      finish.resolve();
      await host.shutdown();
    }
  });

  it.each([false, true])(
    "recovers the auto-compaction setting from disk (legacy: %s)",
    async (legacy) => {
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
        await session.record({ text: "keep this conversation" });
        await session.reload();
        await session.setPersona(session.runtime.persona.id, { autoCompactThresholdTokens: 50000 });
        const snapshot = await session.snapshot();
        expect(snapshot.settings.autoCompactThresholdTokens).toBe(50000);
        const { contextId } = await session.createEphemeralContext({
          instructions: "independent",
        });
        const thread = await session.ephemeralAgentSessions.get(contextId).createThread("thread");
        expect(thread.runtime.spec.autoCompactThresholdTokens).toBeNull();
        await host.shutdown();
        if (legacy) {
          rmSync(join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.jsonl`));
          delete snapshot.settings.autoCompactThresholdTokens;
          delete snapshot.settings.effectiveAutoCompactThresholdTokens;
          writeFileSync(
            join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.json`),
            JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 11, snapshot }),
          );
        }
        recoveredHost = createHost(new FileSessionStore({ directory }));
        const recovered = await recoveredHost.observeSession(snapshot.sessionId);
        const restored = await recovered.snapshot();
        expect(restored.messages).toEqual(snapshot.messages);
        expect(restored.settings.autoCompactThresholdTokens).toBe(legacy ? null : 50000);
        expect(recovered.runtime.agent.spec.autoCompactThresholdTokens).toBe(legacy ? null : 50000);
        expect(restored.settings.effectiveAutoCompactThresholdTokens).toBe(
          Math.min(legacy ? Infinity : 50000, restored.bootstrap.model.contextWindow - 16384),
        );
        await recovered.setAutoCompactThreshold(100000);
        const deltas = [];
        recovered.onDelta((delta) => deltas.push(delta));
        const before = await recovered.snapshot();
        await recovered.setAutoCompactThreshold(null);
        expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(
          await recovered.snapshot(),
        );
      } finally {
        await host.shutdown();
        await recoveredHost?.shutdown();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("starts and accepts agent work while background history initialization fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "tau-unavailable-history-"));
    const parentFile = join(root, "not-a-directory");
    writeFileSync(parentFile, "file");
    const reportRecording = vi.fn();
    const history = HistoryManager.open(join(parentFile, "history.sqlite"), { reportRecording });
    const host = createHost(new MemorySessionStore(), { history });
    try {
      const session = await host.createSession(localCreateInput);
      await expect(session.record({ text: "keep working" })).resolves.toBeTruthy();
      await history.flush();
      expect(reportRecording).toHaveBeenCalledWith(
        expect.objectContaining({ event: "history_recording", status: "dropped" }),
      );
      const snapshot = await session.snapshot();
      expect(snapshot.messages.some((item) => item.message.role === "user")).toBe(true);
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
      await session.record({ text: "question" });
      await session.runTurn();
      const snapshot = await session.snapshot();
      expect(deltas.reduce(applySessionProtocolDelta, before)).toEqual(snapshot);
      const stored = await store.loadSession(session.sessionId);
      expect(stored.messages.find((entry) => entry.message.role === "assistant").message).toEqual(
        reply,
      );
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
      await recovered.record({ text: "continue" });
      await recovered.runTurn();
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
      await session.record({ text: "before instructions" });
      const previous = await session.snapshot();
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const metadata = { type: "instruction", version: 1 };
      const historyEntryId = await session.runtime.commitSystemMessage(
        "Preserve the exact identifier ProjectAlpha.",
        metadata,
      );
      const snapshot = await session.snapshot();
      const systemEntry = {
        id: historyEntryId,
        state: "committed",
        modelVisible: true,
        message: {
          role: "system",
          content: "Preserve the exact identifier ProjectAlpha.",
          timestamp: expect.any(Number),
          metadata,
        },
      };

      expect(snapshot.messages).toEqual([...previous.messages, systemEntry]);
      expect(snapshot.timeline).toEqual(previous.timeline);
      expect(snapshot.turns).toEqual(previous.turns);
      expect(deltas).toHaveLength(1);
      expect(deltas[0].cause.type).toBe("system-message");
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
      await expect(
        historyStore.search({ query: "ProjectAlpha", limit: 10 }),
      ).resolves.toMatchObject({
        sessions: [{ sessionId: session.sessionId }],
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
      expect(recoveredSnapshot.messages.slice(1)).toEqual(snapshot.messages.slice(1));
      expect(recoveredSession.runtime.rawHistoryEntries).toEqual(
        snapshot.messages.slice(1).map(({ id, message }) => ({ id, message })),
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
      await recoveredSession.record({ text: "continue" });
      await expect(recoveredSession.runTurn()).resolves.toMatchObject({ status: "completed" });
      expect(contexts).toHaveLength(1);
      expect(contexts[0].systemPrompt).toBe(recoveredSession.runtime.agent.spec.systemPrompt);
      expect(contexts[0].systemPrompt).toContain("instructions changed while unloaded");
      expect(contexts[0].messages.map((message) => message.role)).toEqual([
        "user",
        "system",
        "user",
      ]);
      const { metadata: _metadata, ...nativeSystemMessage } = systemEntry.message;
      expect(contexts[0].messages[1]).toEqual(nativeSystemMessage);
      expect((await recoveredSession.snapshot()).messages).toContainEqual(systemEntry);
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
      await session.record({ text: "persisted request" });
      await session.runtime.commitSystemMessage("persisted instruction", {
        type: "instruction",
        version: 1,
      });
      const persisted = await session.snapshot();
      const runtimeState = session.runtime.snapshot();
      const rawHistory = session.runtime.rawHistory;
      const deltas = [];
      session.onDelta((delta) => deltas.push(delta));
      const commitSessionSnapshot = vi.spyOn(store, "commitSessionSnapshot");
      commitSessionSnapshot.mockRejectedValueOnce(new Error("system persistence failed"));

      await expect(
        session.runtime.commitSystemMessage("uncommitted instruction", {
          type: "instruction",
          version: 1,
        }),
      ).rejects.toThrow("system persistence failed");

      expect(commitSessionSnapshot).toHaveBeenCalledTimes(1);
      expect(commitSessionSnapshot.mock.calls[0][0].messages.at(-1).message).toMatchObject({
        role: "system",
        content: "uncommitted instruction",
        metadata: { type: "instruction", version: 1 },
      });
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

  it("persists turn acceptance atomically and settles the live outcome", async () => {
    const store = new MemorySessionStore();
    const commits = [];
    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      commits.push(structuredClone(snapshot));
      await commitSessionSnapshot(snapshot, options);
    });
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    session.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return fauxAssistantMessage("done");
      },
    });

    const accepted = await session.acceptTurn({
      text: "run durably",
      historyEntryId: "durable-turn",
    });

    const acceptanceCommit = commits.find((snapshot) =>
      snapshot.messages.some((message) => message.id === "durable-turn"),
    );
    expect(acceptanceCommit?.turns["durable-turn"]).toEqual({
      userHistoryEntryId: "durable-turn",
      state: "running",
    });
    expect(accepted.snapshot.turns["durable-turn"]).toEqual(
      acceptanceCommit?.turns["durable-turn"],
    );

    const result = await session.runAcceptedTurn(accepted.userHistoryEntryId);
    expect(result.turn).toEqual({ status: "completed", stopReason: "stop" });
    await expect(session.snapshot()).resolves.toMatchObject({
      turns: {
        "durable-turn": {
          userHistoryEntryId: "durable-turn",
          state: "settled",
          outcome: result.turn,
        },
      },
    });
    await expect(session.runAcceptedTurn(accepted.userHistoryEntryId)).rejects.toThrow(
      "turn 'durable-turn' was already settled",
    );
    await host.shutdown();
  });

  it("rolls back turn acceptance when its atomic snapshot fails to persist", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    await session.snapshot();
    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    let rejectAcceptance = true;
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      if (
        rejectAcceptance &&
        snapshot.messages.some((message) => message.id === "failed-acceptance")
      ) {
        rejectAcceptance = false;
        throw new Error("acceptance persistence failed");
      }
      await commitSessionSnapshot(snapshot, options);
    });

    await expect(
      session.acceptTurn({ text: "persist atomically", historyEntryId: "failed-acceptance" }),
    ).rejects.toThrow("acceptance persistence failed");

    expect(
      session.runtime.rawHistoryEntries.some((entry) => entry.id === "failed-acceptance"),
    ).toBe(false);
    await expect(session.snapshot()).resolves.toMatchObject({
      messages: [expect.objectContaining({ id: "system" })],
      turns: {},
    });
    await expect(
      session.acceptTurn({ text: "retry safely", historyEntryId: "failed-acceptance" }),
    ).resolves.toMatchObject({
      userHistoryEntryId: "failed-acceptance",
      snapshot: {
        turns: {
          "failed-acceptance": {
            userHistoryEntryId: "failed-acceptance",
            state: "running",
          },
        },
      },
    });
    await host.shutdown();
  });

  it("does not rebuild a snapshot from a user message awaiting event projection", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);

    const gate = store.blockNextCommit();
    const settings = session.setReasoning("high");
    await gate.started;

    const concurrentSnapshot = session.snapshot();
    const acceptance = session.acceptTurn({
      text: "queue after the previous turn",
      historyEntryId: "queued-turn",
    });

    gate.release();
    await settings;

    await expect(concurrentSnapshot).resolves.toMatchObject({
      messages: [expect.objectContaining({ id: "system" })],
      turns: {},
    });
    await expect(acceptance).resolves.toMatchObject({
      userHistoryEntryId: "queued-turn",
      snapshot: {
        messages: expect.arrayContaining([expect.objectContaining({ id: "queued-turn" })]),
        turns: {
          "queued-turn": {
            userHistoryEntryId: "queued-turn",
            state: "running",
          },
        },
      },
    });
    await host.shutdown();
  });

  it.each([
    {
      label: "failed",
      runtimeResult: {
        aborted: false,
        limitReached: { reason: "model-subturn-limit", message: "subturn limit reached" },
        terminalResult: {
          aborted: false,
          limitReached: { reason: "model-subturn-limit", message: "subturn limit reached" },
        },
      },
      outcome: { status: "failed", stopReason: "error", errorMessage: "subturn limit reached" },
    },
    {
      label: "blocked",
      runtimeResult: {
        aborted: false,
        blocked: { reason: "auto-compaction-failed", message: "summary unavailable" },
        terminalResult: {
          aborted: false,
          blocked: { reason: "auto-compaction-failed", message: "summary unavailable" },
        },
      },
      outcome: {
        status: "blocked",
        reason: "auto-compaction-failed",
        message: "summary unavailable",
      },
    },
    {
      label: "aborted",
      runtimeResult: {
        aborted: true,
        terminalResult: { aborted: true },
      },
      outcome: { status: "aborted", stopReason: "aborted" },
    },
  ])(
    "settles an accepted $label turn in the durable ledger",
    async ({ runtimeResult, outcome }) => {
      const host = createHost(new MemorySessionStore());
      const session = await host.createSession(localCreateInput);
      session.runtime.runTurn = vi.fn(async () => runtimeResult);

      const accepted = await session.acceptTurn({ text: "settle durably" });
      const result = await session.runAcceptedTurn(accepted.userHistoryEntryId);

      expect(result.turn).toEqual(outcome);
      expect((await session.snapshot()).turns[accepted.userHistoryEntryId]).toEqual({
        userHistoryEntryId: accepted.userHistoryEntryId,
        state: "settled",
        outcome,
      });
      await host.shutdown();
    },
  );

  it.each(["persisting", "accepted"])(
    "cancels a turn interrupted while %s before model work",
    async (stage) => {
      const store = new MemorySessionStore();
      const host = createHost(store);
      const session = await host.createSession(localCreateInput);
      const saving = deferred();
      const resume = deferred();
      const commit = store.commitSessionSnapshot.bind(store);
      store.commitSessionSnapshot = async (snapshot, options) => {
        if (snapshot.turns["accepting-turn"]) {
          saving.resolve();
          await resume.promise;
        }
        return commit(snapshot, options);
      };
      const run = vi.spyOn(session.runtime, "runTurn");
      try {
        const accepting = session.acceptTurn({
          text: "do not run",
          historyEntryId: "accepting-turn",
        });
        await saving.promise;
        if (stage === "persisting") session.interruptActiveWork();
        resume.resolve();
        const accepted = await accepting;
        if (stage === "accepted") session.interruptActiveWork();
        const result = await session.runAcceptedTurn(accepted.userHistoryEntryId);
        expect(result).toMatchObject({ turn: { status: "aborted" }, response: "" });
        expect(run).not.toHaveBeenCalled();
        expect((await session.snapshot()).turns[accepted.userHistoryEntryId]).toMatchObject({
          state: "settled",
          outcome: { status: "aborted" },
        });
      } finally {
        resume.resolve();
        await host.shutdown();
      }
    },
  );

  it("returns a completed turn response after its user entry is compacted away", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    const accepted = await session.acceptTurn({ text: "long task" });
    const answer = fauxAssistantMessage("final answer");
    session.runtime.runTurn = async () => {
      const state = session.runtime.agent.snapshot();
      session.runtime.agent.restoreState({
        ...state,
        revision: state.revision + 1,
        historyEntries: [],
      });
      await session.enqueueRuntimeEvent({
        type: "assistant_final",
        historyEntryId: "answer",
        message: answer,
        personaId: "test",
        revision: state.revision + 2,
      });
      return { finalMessage: answer, terminalResult: { finalMessage: answer } };
    };
    try {
      const result = await session.runAcceptedTurn(accepted.userHistoryEntryId);
      expect(result).toMatchObject({ turn: { status: "completed" }, response: "final answer" });
      expect(
        (await session.snapshot()).messages.some(
          (message) => message.id === accepted.userHistoryEntryId,
        ),
      ).toBe(false);
    } finally {
      await host.shutdown();
    }
  });

  it("persists and recovers checkpoint-only automatic compaction with its root receipt", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const session = await host.createSession(localCreateInput);
    const accepted = await session.acceptTurn({
      text: "compact while running",
      historyEntryId: "split-turn-root",
    });
    const previousSnapshot = await session.snapshot();
    const deltas = [];
    session.onDelta((delta) => deltas.push(delta));
    const previousState = session.runtime.agent.snapshot();
    const summaryText = prependTauUserMetadata("summary", [
      {
        type: "auto-compaction",
        version: 1,
        summary: "summary",

        cutType: "split-turn",
        retainedMessageCount: 0,
      },
    ]);
    const continuationText = prependTauUserMetadata("", [
      { type: "auto-compaction-continuation", version: 1 },
    ]);
    const revision = previousState.revision + 1;
    session.runtime.agent.restoreState({
      ...previousState,
      revision,
      historyEntries: [
        {
          id: "split-turn-summary",
          message: {
            role: "user",
            content: [{ type: "text", text: summaryText }],
            timestamp: 1,
          },
        },
        {
          id: "split-turn-continuation",
          message: {
            role: "user",
            content: [{ type: "text", text: continuationText }],
            timestamp: 2,
          },
        },
      ],
    });

    await session.enqueueRuntimeEvent({
      type: "compaction_end",
      reason: "threshold",
      outcome: "compacted",
      result: {
        summaryHistoryEntryId: "split-turn-summary",
        through: "split-turn-root",
      },
      revision,
    });

    const snapshot = await session.snapshot();
    expect(snapshot.messages.some((message) => message.id === accepted.userHistoryEntryId)).toBe(
      false,
    );
    expect(snapshot.turns[accepted.userHistoryEntryId]).toEqual({
      userHistoryEntryId: accepted.userHistoryEntryId,
      state: "running",
    });
    expect(deltas.reduce(applySessionProtocolDelta, previousSnapshot)).toEqual(snapshot);
    await host.shutdown();
    const recoveredHost = createHost(store);
    try {
      const recovered = await recoveredHost.observeSession(session.sessionId);
      expect(recovered.runtime.agent.rawHistoryEntriesSnapshot[0].message.content[0].text).toBe(
        summaryText,
      );
      const stream = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage("continued from checkpoint");
        },
      }));
      recovered.runtime.agent.spec.model.stream = stream;
      await recovered.record({ text: "continue" });
      await expect(recovered.runTurn()).resolves.toMatchObject({ status: "completed" });
      expect(stream.mock.calls[0][0].messages[0].content[0].text).toBe("summary");
      expect((await recovered.snapshot()).timeline.epoch).toBe(snapshot.timeline.epoch);
    } finally {
      await recoveredHost.shutdown();
    }
  });

  it("preserves rewound turn receipts and rejects explicit id reuse", async () => {
    const host = createHost(new MemorySessionStore());
    const session = await host.createSession(localCreateInput);
    await session.acceptTurn({ text: "rewind this turn", historyEntryId: "rewound-turn" });

    await expect(session.rewindToHistoryEntryId("rewound-turn")).rejects.toThrow(
      "active or pending input",
    );
    session.interruptTurn();
    await session.runAcceptedTurn("rewound-turn");
    await session.rewindToHistoryEntryId("rewound-turn");

    await expect(session.snapshot()).resolves.toMatchObject({
      turns: {
        "rewound-turn": {
          userHistoryEntryId: "rewound-turn",
          state: "settled",
          outcome: { status: "aborted" },
        },
      },
    });
    await expect(
      session.acceptTurn({ text: "repeat work", historyEntryId: "rewound-turn" }),
    ).rejects.toThrow("turn 'rewound-turn' was already accepted");
    await expect(
      session.record({ text: "reuse message id", historyEntryId: "rewound-turn" }),
    ).rejects.toThrow("history entry id 'rewound-turn' belongs to an accepted turn");
    await host.shutdown();
  });

  it("continues retry from completed tool results without truncating history", async () => {
    const cwd = "/repo";
    const historyStore = new LocalHistoryStore(":memory:");
    const truncateHistory = vi.spyOn(historyStore, "truncateFromSources");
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

      await session.record({ text: "run the tool" });
      const firstTurn = session.runTurn();
      await secondSubturnStarted.promise;
      expect(runBash).toHaveBeenCalledOnce();
      expect(session.interruptTurn()).toBe(true);
      await expect(firstTurn).resolves.toMatchObject({ status: "aborted" });

      const snapshotBeforeRetry = await session.snapshot();
      const runtimeIdsBeforeRetry = session.runtime.rawHistoryEntries.map((entry) => entry.id);
      const transcriptBeforeRetry = await historyStore.read({
        sessionId: session.sessionId,
        limit: 10,
      });

      await expect(session.retryTurn()).resolves.toMatchObject({ status: "completed" });

      const snapshotAfterRetry = await session.snapshot();
      const transcriptAfterRetry = await historyStore.read({
        sessionId: session.sessionId,
        limit: 10,
      });
      expect(
        snapshotAfterRetry.messages
          .slice(0, snapshotBeforeRetry.messages.length)
          .map((message) => message.id),
      ).toEqual(snapshotBeforeRetry.messages.map((message) => message.id));
      expect(
        session.runtime.rawHistoryEntries
          .slice(0, runtimeIdsBeforeRetry.length)
          .map((entry) => entry.id),
      ).toEqual(runtimeIdsBeforeRetry);
      expect(transcriptAfterRetry.entries.slice(0, transcriptBeforeRetry.entries.length)).toEqual(
        transcriptBeforeRetry.entries,
      );
      expect(truncateHistory).not.toHaveBeenCalled();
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

  it("settles accepted steering and persists runtime failures at the terminal timeline position", async () => {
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
    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    let paused = false;
    let injectedFailure = false;
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      if (!paused && snapshotUserMessageCount(snapshot) >= 2) {
        paused = true;
        persistenceReached.resolve();
        await releasePersistence.promise;
      }
      const hasFinalMessage = snapshot.messages.some(
        (message) =>
          message.message.role === "assistant" &&
          message.message.content.some(
            (content) => content.type === "text" && content.text === finalText,
          ),
      );
      if (!injectedFailure && hasFinalMessage) {
        injectedFailure = true;
        throw new Error("steering event sink failed");
      }
      await commitSessionSnapshot(snapshot, options);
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

    const accepted = await hostedSession.acceptTurn({ text: "Fail after steering" });
    const run = hostedSession.runAcceptedTurn(accepted.userHistoryEntryId);
    const steering = hostedSession.steer("change direction");
    await persistenceReached.promise;
    releasePersistence.resolve();

    const association = await steering.applied;
    const [runResult] = await Promise.all([
      run,
      expect(steering.result).rejects.toBeInstanceOf(Error),
    ]);
    expect(runResult.turn).toEqual({
      status: "failed",
      stopReason: "error",
      errorMessage: "steering event sink failed",
    });
    const snapshot = await hostedSession.snapshot();
    for (const userHistoryEntryId of [
      accepted.userHistoryEntryId,
      association.userHistoryEntryId,
    ]) {
      expect(snapshot.turns[userHistoryEntryId]).toEqual({
        userHistoryEntryId,
        state: "settled",
        outcome: runResult.turn,
      });
    }
    expect(projected).toEqual(snapshot);
    await expect(store.loadSession(hostedSession.sessionId)).resolves.toEqual(snapshot);
    expect(snapshot.timeline.items.at(-1)).toMatchObject({
      type: "notice",
      notice: {
        kind: "tau.turn.failed",
        severity: "error",
        presentation: {
          title: "turn failed",
          content: ["steering event sink failed"],
        },
        data: { reason: "runtime-error" },
      },
    });
    await host.shutdown();
  });

  it("attributes main runtime usage exactly once", async () => {
    const recordUsage = vi.fn();
    const host = createHost(new MemorySessionStore(), { recordUsage });
    const hostedSession = await host.createSession(localCreateInput);
    const message = {
      ...assistantMessageWithToolCalls([], 0.25),
      stopReason: "stop",
      content: [{ type: "text", text: "measured" }],
    };
    hostedSession.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return message;
      },
    });

    await hostedSession.record({ text: "measure usage" });
    await hostedSession.runTurn();

    expect(recordUsage).toHaveBeenCalledOnce();
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: hostedSession.sessionId,
        personaId: hostedSession.runtime.persona.id,
        agent: { type: "main" },
        cost: { total: 0.25 },
      }),
    );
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
        await session.record({ text: "sample explicitly" });
        await session.runTurn();
        const snapshot = await session.snapshot();
        expect(snapshot.costTotal).toBe(0);
        expect(projected).toEqual(snapshot);
        expect(snapshot.tools[call.id].status).toBe(ending === "failure" ? "failed" : "succeeded");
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

  it.each(["active", "blocked", null])(
    "recovers version 10 goal history without autonomous continuation (%s)",
    async (status) => {
      const directory = mkdtempSync(join(tmpdir(), "tau-old-goal-session-"));
      const store = new FileSessionStore({ directory });
      const objective = "Ship <all> requirements";
      const policy =
        "<system>An active session goal is in effect. Call update_goal when complete.</system>\n";
      const metadata = Buffer.from(JSON.stringify([{ type: "goal-turn", version: 1 }])).toString(
        "base64url",
      );
      const snapshot = createStoredSnapshot({
        sessionId: "old-goals",
        historyEntries: [
          {
            id: "objective",
            message: {
              role: "user",
              content: `\u001eTAU_METADATA_V1:${metadata}\u001e${policy}${objective}`,
            },
          },
          {
            id: "continuation",
            message: {
              role: "user",
              content: [{ type: "text", text: `\u001eTAU_METADATA_V1:${metadata}\u001e${policy}` }],
            },
          },
        ],
      });
      snapshot.goal = status ? { objective, status } : null;
      const path = join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.json`);
      writeFileSync(
        path,
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 10, snapshot }),
      );
      const host = createHost(store);
      try {
        const loaded = await store.loadSession(snapshot.sessionId);
        expect(loaded).not.toHaveProperty("goal");
        expect(loaded.messages.find((entry) => entry.id === "objective").message.content).toBe(
          `${policy}${objective}`,
        );
        const session = await host.observeSession(snapshot.sessionId);
        const recovered = await session.snapshot();
        expect(recovered.lifecycle).toBe("idle");
        expect(recovered).not.toHaveProperty("goal");
        expect(recovered.messages).toHaveLength(snapshot.messages.length + 1);
        expect(recovered.timeline).toEqual(snapshot.timeline);
        const retirement = recovered.messages.at(-1).message;
        expect(retirement.role).toBe("user");
        expect(isTauUserMessageHidden(retirement)).toBe(true);
        expect(
          stripTauUserDisplayText(
            recovered.messages.find((entry) => entry.id === "objective").message.content,
          ),
        ).toBe(objective);
        for (const name of ["get_goal", "create_goal", "update_goal"]) {
          expect(session.runtime.agent.spec.tools.get(name)).toBeUndefined();
        }
        const stream = vi.fn(() => ({
          async *[Symbol.asyncIterator]() {},
          async result() {
            return fauxAssistantMessage("More work remains.");
          },
        }));
        session.runtime.agent.spec.model.stream = stream;
        await expect(session.retryTurn()).resolves.toMatchObject({ status: "completed" });
        expect(stream).toHaveBeenCalledTimes(1);
        expect(stream.mock.calls[0][0].messages).toContainEqual(retirement);
        const persisted = await new FileSessionStore({ directory }).loadSession(snapshot.sessionId);
        expect(persisted).not.toHaveProperty("goal");
        expect((await store.loadSession(snapshot.sessionId)).messages).toEqual(persisted.messages);
      } finally {
        await host.shutdown();
        rmSync(directory, { recursive: true, force: true });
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

  it.each([
    ["direct session disposal", ({ hostedSession }) => hostedSession.dispose()],
    ["host shutdown", ({ host }) => host.shutdown()],
  ])("aborts and settles active samples before %s", async (_label, dispose) => {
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

    await expect(dispose({ host, hostedSession })).resolves.toBeUndefined();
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

    await hostedSession.record({ text: "fail after streaming" });
    await expect(hostedSession.runTurn()).resolves.toEqual({
      status: "failed",
      stopReason: "error",
      errorMessage: providerError,
    });

    const persistedSnapshot = await store.loadSession(hostedSession.sessionId);
    const observedAssistant = observedSnapshot.messages.find(
      (message) => message.message.role === "assistant",
    );
    const persistedAssistant = persistedSnapshot?.messages.find(
      (message) => message.message.role === "assistant",
    );
    expect(observedSnapshot.lifecycle).toBe("idle");
    expect(persistedSnapshot?.lifecycle).toBe("idle");
    expect(observedAssistant).toMatchObject({
      state: "committed",
      modelVisible: true,
      message: {
        stopReason: "error",
        errorMessage: providerError,
        content: [{ type: "text", text: "partial response" }],
      },
    });
    expect(persistedAssistant).toEqual(observedAssistant);

    expect(persistedSnapshot?.timeline).toEqual(observedSnapshot.timeline);
    expect(
      observedSnapshot.timeline.items.some(
        (item) => item.type === "notice" && item.notice.subject.type === "message",
      ),
    ).toBe(false);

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

    await hostedSession.record({ text: "wait" });
    const turn = hostedSession.runTurn();
    await vi.waitFor(() => expect(hostedSession.runtime.isTurnRunning).toBe(true));
    expect(hostedSession.interruptTurn()).toBe(true);
    await expect(turn).resolves.toEqual({ status: "aborted", stopReason: "aborted" });

    const persistedSnapshot = await store.loadSession(hostedSession.sessionId);
    expect(persistedSnapshot?.timeline).toEqual(observedSnapshot.timeline);
    expect(observedSnapshot.timeline.items.some((item) => item.type === "notice")).toBe(false);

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

    expect(snapshot.bootstrap.model).toEqual(expectedModel(persona));
    expect(snapshot.bootstrap.model).not.toHaveProperty("headers");
  });

  it("converts an old compacted session and worker together only after both validate", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-old-windows-"));
    const store = new FileSessionStore({ directory });
    const id = "legacy-worker";
    const path = join(directory, `${Buffer.from(id).toString("base64url")}.json`);
    const note = prependTauUserMetadata("an old summary", [
      { type: "compaction", version: 1, summary: "an old summary" },
    ]);
    const snapshot = createProtocolSnapshot({
      sessionId: id,
      historyEntries: [{ id: "note", message: { role: "user", content: note, timestamp: 1 } }],
    });
    snapshot.agents.child = { ...createRunningSubagentState("child"), parentId: id };
    const childPath = join(`${path}.subagents`, "Y2hpbGQ.json");
    const state = {
      agentId: "child",
      revision: 1,
      modelContextKey: "model",
      historyEntries: [
        { id: "task", message: { role: "user", content: "worker input", timestamp: 1 } },
      ],
    };
    try {
      mkdirSync(`${path}.subagents`);
      writeFileSync(
        path,
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: STORED_SESSION_DOCUMENT_VERSION,
          snapshot,
        }),
      );
      writeFileSync(childPath, JSON.stringify({ version: 999, state }));
      await expect(store.loadSession(id)).rejects.toThrow("newer Tau version");
      expect(JSON.parse(readFileSync(path, "utf8")).snapshot.sessionId).toBe(id);
      writeFileSync(childPath, JSON.stringify({ version: 1, state }));
      const release = await store.acquireSession(id);
      try {
        expect((await store.loadSession(id)).messages).toEqual(snapshot.messages);
        const states = store.subagentStates(id);
        expect(states.transcript(id).incomplete).toBe(true);
        expect(states.transcript("child").incomplete).toBe(false);
        expect((await states.transcript("child").items[0].load()).content).toBe("worker input");
      } finally {
        await release();
      }
      await expect(
        new FileSessionStore({ directory }).subagentStates(id).read("child"),
      ).resolves.toEqual(state);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reopens logical windows, then rewinds only the selected suffix without freeing receipts", async () => {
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
      const first = fauxAssistantMessage("first answer");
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
        ["two", "don’t push"],
      ]) {
        await session.acceptTurn({ text, historyEntryId });
        await session.runAcceptedTurn(historyEntryId);
      }
      expect(JSON.stringify(stream.mock.calls[1][0].messages)).not.toContain("don’t push");
      const next = stream.mock.calls[2][0].messages;
      expect(next).toHaveLength(2);
      expect(next[0].content[0].text).toContain("first handoff");
      expect(next[1].content[0].text).toBe("don’t push");
      const lines = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
      const receipt = lines.find((line) => line.turns?.two?.state === "running");
      expect(receipt.messages.map((m) => m.id)).toEqual(["two"]);
      const handoff = lines.find((line) => line.handoff).handoff;
      expect(handoff.entry.message.content[0].text).toContain("first handoff");
      await session.compact();
      await session.acceptTurn({ text: "remove this request", historyEntryId: "three" });
      await session.runAcceptedTurn("three");
      const restart = async () => {
        await host.shutdown();
        store = new FileSessionStore({ directory });
        host = createHost(store);
        session = await host.observeSession(id);
        return store.subagentStates(id).transcript(id);
      };
      const log = await restart();
      expect(log.items.map((i) => i.epoch)).toEqual([1, 1, 2, 2, 2, 3, 3, 3]);
      const lookup = await session.runtime.agent.spec.tools.get("code").execute(
        fauxToolCall("code", {
          timeout: 10000,
          code: `import {get,read} from "@tau/transcript";
        import {printText} from "@tau/core";
        const page=await read({before:"two",limit:1});
        printText((await get(page.entries[0].id)).content[0].text);`,
        }),
        {
          agentId: id,
          turnId: "turn",
          assistantMessageId: "assistant",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(lookup.outcome).toBe("succeeded");
      expect(JSON.stringify(lookup)).toContain("first handoff");
      expect(log.items[1].id).toBe(handoff.through);
      expect(log.items[3].id).toBe("two");
      expect((await log.items[3].load()).content[0].text).toBe("don’t push");
      await session.rewindToHistoryEntryId("three");
      const after = await restart();
      expect(after.items.map((i) => i.id)).toEqual(log.items.slice(0, 6).map((i) => i.id));
      expect((await after.items[2].load()).content[0].text).toContain("first handoff");
      expect(readFileSync(path, "utf8")).not.toContain("remove this request");
      await expect(session.acceptTurn({ historyEntryId: "three", text: "repeat" })).rejects.toThrow(
        "already accepted",
      );
    } finally {
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("replaces the active epoch after successful manual compaction", async () => {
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

    await hostedSession.record({ text: "compact me" });
    await expect(hostedSession.runTurn()).resolves.toMatchObject({ status: "completed" });
    await hostedSession.recordHistoryFailure("old epoch warning");
    const previousSnapshot = await hostedSession.snapshot();
    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));

    const result = await hostedSession.compact();

    expect(result.snapshot.timeline).toMatchObject({
      epoch: previousSnapshot.timeline.epoch + 1,
      sequence: 1,
      items: [expect.objectContaining({ type: "message", sequence: 1 })],
    });
    expect(result.snapshot.operations).toEqual({});
    expect(result.snapshot.tools).toEqual({});
    expect(result.snapshot.timeline.items.some((item) => item.type === "notice")).toBe(false);
    expect(result.snapshot.messages).toHaveLength(2);
    expect(deltas.at(-1)).toMatchObject({
      cause: {
        type: "compaction",
        previousEpoch: previousSnapshot.timeline.epoch,
        epoch: previousSnapshot.timeline.epoch + 1,
        kind: "manual",
      },
      delta: { type: "snapshot.reset" },
    });

    await host.shutdown();
  });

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

    await hostedSession.record({ text: "compact me" });
    await expect(hostedSession.runTurn()).resolves.toMatchObject({ status: "completed" });
    const previousSnapshot = await hostedSession.snapshot();
    const persistenceReached = deferred();
    const releasePersistence = deferred();
    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    let paused = false;
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      if (!paused && snapshot.timeline.epoch === previousSnapshot.timeline.epoch + 1) {
        paused = true;
        persistenceReached.resolve();
        await releasePersistence.promise;
      }
      return await commitSessionSnapshot(snapshot, options);
    });
    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));

    const compaction = hostedSession.compact();
    await persistenceReached.promise;
    expect(hostedSession.interruptActiveWork()).toBe(true);
    releasePersistence.resolve();

    const result = await compaction;
    expect(result.snapshot.timeline.epoch).toBe(previousSnapshot.timeline.epoch + 1);
    expect(result.snapshot.messages).toHaveLength(2);
    expect(deltas.reduce(applySessionProtocolDelta, previousSnapshot)).toEqual(result.snapshot);
    await expect(hostedSession.snapshot()).resolves.toEqual(result.snapshot);
    await expect(store.loadSession(hostedSession.sessionId)).resolves.toEqual(result.snapshot);
    await hostedSession.record({ text: "continue after compaction" });
    await expect(hostedSession.runTurn()).resolves.toMatchObject({ status: "completed" });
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
    expect((await hostedSession.snapshot()).timeline.items).not.toContainEqual(
      expect.objectContaining({ type: "notice" }),
    );
  });

  it.each([
    {
      outcome: "failed",
      failure: {
        reason: "model-subturn-limit",
        message: "stopped before producing a final response",
      },
      kind: "tau.turn.failed",
    },
    {
      outcome: "blocked",
      failure: {
        reason: "auto-compaction-failed",
        message: "summary unavailable",
      },
      kind: "tau.turn.blocked",
    },
  ])("persists $kind at turn settlement", async ({ outcome, failure, kind }) => {
    const host = createHost(new MemorySessionStore());
    const hostedSession = await host.createSession(localCreateInput);
    const historyEntryId = await hostedSession.session.commitUserText("run the turn");

    await hostedSession.enqueueRuntimeEvent({
      type: "turn_finished",
      turnId: "turn-1",
      historyEntryId,
      outcome,
      failure,
    });

    const snapshot = await hostedSession.snapshot();
    expect(snapshot.timeline.items.at(-1)).toMatchObject({
      type: "notice",
      notice: {
        kind,
        version: 1,
        severity: "error",
        subject: { type: "message", id: historyEntryId },
        presentation: { content: [failure.message] },
        data: { reason: failure.reason },
      },
    });
    await host.shutdown();
  });

  it("rejects rewind targets outside the active timeline before mutating history", async () => {
    const store = new MemorySessionStore();
    const historyEntries = [
      {
        id: "summary",
        message: { role: "user", content: [{ type: "text", text: "summary" }], timestamp: 1 },
      },
      {
        id: "retained-user",
        message: { role: "user", content: [{ type: "text", text: "retained" }], timestamp: 2 },
      },
    ];
    await store.commitSessionSnapshot(
      createStoredSnapshot({
        historyEntries,
        timeline: [{ type: "message", id: "timeline-summary", messageId: "summary" }],
      }),
    );
    const host = createHost(store);
    const hostedSession = await host.observeSession("stored-session");
    expect(hostedSession).toBeDefined();
    const originalHistoryIds = hostedSession.session.rawHistoryEntries.map((entry) => entry.id);

    await expect(hostedSession.rewindToHistoryEntryId("retained-user")).rejects.toThrow(
      "rewind failed",
    );
    expect(hostedSession.session.rawHistoryEntries.map((entry) => entry.id)).toEqual(
      originalHistoryIds,
    );

    await host.shutdown();
  });

  it("invalidates the session when rewind persistence fails after runtime mutation", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    const historyEntryId = await hostedSession.session.commitUserText("rewind me");
    const persisted = await hostedSession.snapshot();
    const commitSessionSnapshot = vi.spyOn(store, "commitSessionSnapshot");

    commitSessionSnapshot.mockRejectedValueOnce(new Error("rewind persistence failed"));
    await expect(hostedSession.rewindToHistoryEntryId(historyEntryId)).rejects.toThrow(
      "rewind persistence failed",
    );

    expect(hostedSession.runtime.rawHistoryEntries).toEqual([]);
    await expect(hostedSession.snapshot()).rejects.toThrow(
      "session state is inconsistent after a failed mutation",
    );
    await expect(hostedSession.record({ text: "must not persist" })).rejects.toThrow(
      "session state is inconsistent after a failed mutation",
    );
    await expect(store.loadSession(hostedSession.sessionId)).resolves.toEqual(persisted);
    await hostedSession.dispose();
    await host.shutdown();
  });

  it("streams assistant partials as content appends without persisting every frame", async () => {
    const store = new MemorySessionStore();
    const originalCommit = store.commitSessionSnapshot.bind(store);
    store.commitSessionSnapshot = vi.fn(originalCommit);
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();
    Object.defineProperty(hostedSession.runtime, "isTurnRunning", {
      configurable: true,
      get: () => true,
    });

    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));

    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_start",
      historyEntryId: "assistant-streaming",
    });
    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-streaming",
      snapshot: assistantPartial("hello"),
    });
    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-streaming",
      snapshot: assistantPartial("hello world"),
    });
    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-streaming",
      snapshot: assistantPartial("hello world"),
    });

    expect(store.commitSessionSnapshot).toHaveBeenCalledTimes(1);
    expect(deltas.map((delta) => delta.delta.changes)).toEqual([
      expect.arrayContaining([
        expect.objectContaining({ type: "message.append" }),
        { type: "lifecycle.set", lifecycle: "running" },
      ]),
      [
        expect.objectContaining({
          type: "message.content.append",
          messageId: "assistant-streaming",
          text: "hello",
        }),
      ],
      [
        expect.objectContaining({
          type: "message.content.append",
          messageId: "assistant-streaming",
          text: " world",
        }),
      ],
    ]);
    const snapshot = await hostedSession.snapshot();
    expect(snapshot).toEqual(
      expect.objectContaining({
        revision: 4,
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: "assistant-streaming",
            message: expect.objectContaining({
              content: [{ type: "text", text: "hello world" }],
            }),
          }),
        ]),
      }),
    );
    expect(store.commitSessionSnapshot).toHaveBeenCalledTimes(2);
  });

  it("serializes durable user writes with later transient tool projections", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();

    const persistenceReached = deferred();
    const releasePersistence = deferred();
    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      if (snapshot.messages.some((entry) => entry.message.role === "user")) {
        persistenceReached.resolve();
        await releasePersistence.promise;
      }
      await commitSessionSnapshot(snapshot, options);
    });

    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));
    const record = hostedSession.record({ text: "Persist in order" });
    await persistenceReached.promise;

    const toolCall = fauxToolCall("bash", { command: "pwd" }, { id: "ordered-tool" });
    const assistantStart = hostedSession.enqueueRuntimeEvent({
      type: "assistant_start",
      historyEntryId: "assistant-ordered",
    });
    const assistantPartial = hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-ordered",
      snapshot: {
        text: "",
        thinking: "",
        toolCalls: [toolCall],
        hasTextStarted: false,
        hasAnyThinking: false,
      },
    });

    await Promise.resolve();
    expect(deltas).toEqual([]);
    releasePersistence.resolve();
    await Promise.all([record, assistantStart, assistantPartial]);

    expect(deltas.map((delta) => [delta.fromRevision, delta.toRevision])).toEqual([
      [1, 2],
      [2, 3],
      [3, 4],
    ]);
    await expect(hostedSession.snapshot()).resolves.toMatchObject({
      messages: [
        expect.anything(),
        expect.objectContaining({ message: expect.objectContaining({ role: "user" }) }),
        expect.objectContaining({ id: "assistant-ordered", state: "draft" }),
      ],
      tools: {
        [toolCall.id]: expect.objectContaining({
          status: "queued",
          call: { messageId: "assistant-ordered", contentIndex: 0 },
        }),
      },
    });
    await host.shutdown();
  });

  it("reconciles tools and failure context after a runtime event sink failure", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();

    const bashCall = fauxToolCall(
      "bash",
      { command: "printf never", timeout: 5000 },
      { id: "failure-bash" },
    );
    const toolMessage = fauxAssistantMessage([bashCall], {
      stopReason: "toolUse",
    });
    hostedSession.runtime.agent.spec.model.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "toolcall_start", contentIndex: 0, partial: toolMessage };
        yield {
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: bashCall,
          partial: toolMessage,
        };
      },
      async result() {
        return toolMessage;
      },
    });

    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    let injectedFailure = false;
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      if (!injectedFailure && snapshot.tools[bashCall.id]?.status === "queued") {
        injectedFailure = true;
        throw new Error("injected lifecycle failure", {
          cause: new Error("store unavailable"),
        });
      }
      await commitSessionSnapshot(snapshot, options);
    });

    const { userHistoryEntryId } = await hostedSession.record({
      text: "run both",
    });
    await expect(hostedSession.runTurn()).resolves.toEqual({
      status: "failed",
      stopReason: "error",
      errorMessage: "injected lifecycle failure: store unavailable",
    });

    const snapshot = await hostedSession.snapshot();
    expect(snapshot.timeline.items.at(-1)).toMatchObject({
      type: "notice",
      notice: {
        kind: "tau.turn.failed",
        subject: { type: "message", id: userHistoryEntryId },
        presentation: {
          title: "turn failed",
          content: ["injected lifecycle failure: store unavailable"],
        },
        data: { reason: "runtime-error" },
      },
    });
    expect(
      [bashCall.id].every(
        (id) => snapshot.tools[id].status !== "queued" && snapshot.tools[id].status !== "running",
      ),
    ).toBe(true);
    expect(snapshot.tools[bashCall.id]).toMatchObject({
      status: "cancelled",
      error: "Turn failed before tool completion: injected lifecycle failure: store unavailable",
    });
    await host.shutdown();
  });

  it("publishes later streamed tool calls as queued before they execute", async () => {
    const cwd = "/repo";
    const firstCompleted = deferred();
    const backend = createLocalToolExecutionBackend();
    backend.runBash = vi.fn(async (command) => {
      if (command === "first") await firstCompleted.promise;
      return executionResult(command);
    });
    const executionEnvironment = createTestExecutionEnvironment(
      { kind: "local", cwd, home: cwd },
      backend,
    );
    const host = createHostForEnvironment(new MemorySessionStore(), executionEnvironment);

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
      const toolMessage = fauxAssistantMessage(
        [{ type: "text", text: "running commands" }, firstCall, secondCall],
        { stopReason: "toolUse" },
      );
      const finalMessage = fauxAssistantMessage("done");
      const responses = [toolMessage, finalMessage];

      hostedSession.runtime.agent.spec.model.stream = () => {
        const response = responses.shift();
        return {
          async *[Symbol.asyncIterator]() {
            if (response !== toolMessage) {
              return;
            }
            const firstPartial = {
              ...toolMessage,
              content: [toolMessage.content[0], firstCall],
            };
            yield {
              type: "text_delta",
              contentIndex: 0,
              delta: "running commands",
              partial: firstPartial,
            };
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
          },
          async result() {
            return response;
          },
        };
      };

      const events = [];
      const facetVersions = [];
      const firstStarted = deferred();
      const secondQueued = deferred();
      hostedSession.onDelta((delta) => {
        for (const change of delta.delta.changes ?? []) {
          if (change.type !== "facet.set" || change.facet.kind !== "tau.tool-ui-events") {
            continue;
          }
          const event = change.facet.data.events.at(-1);
          events.push(event);
          facetVersions.push(change.facet.version);
          if (event.type === "bash_started" && event.toolCallId === firstCall.id) {
            firstStarted.resolve();
          } else if (event.type === "tool_call_queued" && event.toolCallId === secondCall.id) {
            secondQueued.resolve();
          }
        }
      });

      await hostedSession.record({ text: "run both" });
      const turn = hostedSession.runTurn();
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
      expect(facetVersions.every((version) => version === TOOL_UI_FACET_VERSION)).toBe(true);

      expect(backend.runBash).toHaveBeenCalledTimes(1);
      firstCompleted.resolve();
      await turn;
      expect(backend.runBash).toHaveBeenCalledTimes(2);
    } finally {
      firstCompleted.resolve();
      await host.shutdown();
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
      await hostedSession.record({ text: "write the file" });
      const turn = hostedSession.runTurn();
      await argumentsStreaming.promise;

      const streamingSnapshot = await hostedSession.snapshot();
      expect(streamingSnapshot.tools[toolCall.id]).toEqual({
        id: toolCall.id,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        status: "streaming",
        origin: { messageId: expect.any(String), contentIndex: 0 },
        facetIds: [`tool-ui-${toolCall.id}`],
      });
      expect(streamingSnapshot.facets[`tool-ui-${toolCall.id}`].data.events).toEqual([
        expect.objectContaining({ type: "tool_call_streaming", toolCallId: toolCall.id }),
      ]);
      expect(
        streamingSnapshot.messages
          .find((message) => message.state === "draft")
          ?.message.content.some((item) => item.type === "toolCall"),
      ).toBe(false);
      expect(writeFile).not.toHaveBeenCalled();
      expect(JSON.stringify(deltas)).not.toContain(content);

      argumentsReleased.resolve();
      await turn;

      const finalSnapshot = await hostedSession.snapshot();
      expect(finalSnapshot.tools[toolCall.id]).toEqual(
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

  it("does not let delta listener failures fail hosted runtime events", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();

    const deltas = [];
    hostedSession.onDelta(() => {
      throw new Error("listener failed");
    });
    hostedSession.onDelta((delta) => deltas.push(delta));

    await expect(
      hostedSession.enqueueRuntimeEvent({
        type: "assistant_start",
        historyEntryId: "assistant-listener-safe",
      }),
    ).resolves.toBeUndefined();
    expect(deltas).toHaveLength(1);
  });

  it("preserves steering receipts submitted during earlier steering persistence", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);

    try {
      const hostedSession = await host.createSession(localCreateInput);
      await hostedSession.snapshot();
      const persistenceReached = deferred();
      const releasePersistence = deferred();
      const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
      let paused = false;
      store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
        if (!paused && snapshotUserMessageCount(snapshot) === 2) {
          paused = true;
          persistenceReached.resolve();
          await releasePersistence.promise;
        }
        await commitSessionSnapshot(snapshot, options);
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

      await hostedSession.record({ text: "original" });
      const turn = hostedSession.runTurn();
      await modelStarts[0].promise;
      const firstSteering = hostedSession.steer("first steer");
      modelGates[0].resolve();
      await persistenceReached.promise;

      const secondSteering = hostedSession.steer("second steer");
      releasePersistence.resolve();
      const firstApplied = await firstSteering.applied;
      await modelStarts[1].promise;
      modelGates[1].resolve();
      const secondApplied = await secondSteering.applied;
      await modelStarts[2].promise;
      modelGates[2].resolve();

      const [firstResult, secondResult] = await Promise.all([
        firstSteering.result,
        secondSteering.result,
        turn,
      ]);
      const snapshot = await hostedSession.snapshot();
      expect(snapshot.turns[firstApplied.userHistoryEntryId]).toEqual({
        userHistoryEntryId: firstApplied.userHistoryEntryId,
        state: "settled",
        outcome: firstResult.turn,
      });
      expect(snapshot.turns[secondApplied.userHistoryEntryId]).toEqual({
        userHistoryEntryId: secondApplied.userHistoryEntryId,
        state: "settled",
        outcome: secondResult.turn,
      });
    } finally {
      await host.shutdown();
    }
  });

  it("orders newer streamed state after an in-flight live snapshot write", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();
    Object.defineProperty(hostedSession.runtime, "isTurnRunning", {
      configurable: true,
      get: () => true,
    });

    const deltas = [];
    hostedSession.onDelta((delta) => deltas.push(delta));

    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_start",
      historyEntryId: "assistant-live-race",
    });
    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-live-race",
      snapshot: assistantPartial("hello"),
    });

    const gate = store.blockNextCommit();
    const liveSnapshotPromise = hostedSession.snapshot();
    await gate.started;

    const laterPartial = hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-live-race",
      snapshot: assistantPartial("hello world"),
    });

    await Promise.resolve();
    expect(deltas).toHaveLength(2);
    gate.release();

    await expect(liveSnapshotPromise).resolves.toEqual(
      expect.objectContaining({
        revision: 3,
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: "assistant-live-race",
            message: expect.objectContaining({
              content: [{ type: "text", text: "hello" }],
            }),
          }),
        ]),
      }),
    );
    await laterPartial;

    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-live-race",
      snapshot: assistantPartial("hello world!"),
    });

    expect(deltas.map((delta) => [delta.fromRevision, delta.toRevision])).toEqual([
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 5],
    ]);
    await expect(hostedSession.snapshot()).resolves.toEqual(
      expect.objectContaining({
        revision: 5,
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: "assistant-live-race",
            message: expect.objectContaining({
              content: [{ type: "text", text: "hello world!" }],
            }),
          }),
        ]),
      }),
    );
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
      const origin = await session.record({ text: "start delegation" });
      expect(await session.runTurn()).toMatchObject({ status: "completed" });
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
        expect(
          runtime.spec.systemPrompt.startsWith(
            renderSubagentPrefixPrompt({
              sessionIds,
              historyEnabled: true,
            }),
          ),
        ).toBe(true);
        expect(runtime.spec.systemPrompt.split("<subagent-role>")).toHaveLength(2);
      }
      expect(
        (await historyStore.read({ sessionId: parent.id, limit: 10 })).session.parentSessionId,
      ).toBe(session.sessionId);
      expect(
        (await historyStore.read({ sessionId: leaf.id, limit: 10 })).session.parentSessionId,
      ).toBe(parent.id);
      const snapshot = await session.snapshot();
      expect(projected).toEqual(snapshot);
      expect(snapshot.agents[leaf.id]).toMatchObject({ parentId: parent.id, depth: 2 });
      expect(Object.keys(snapshot.agents)).toHaveLength(2);
      expect(requests.length).toBeGreaterThanOrEqual(3);
      await session.rewindToHistoryEntryId(origin.userHistoryEntryId);
      expect((await session.snapshot()).agents).toEqual({});
      expect(projected).toEqual(await session.snapshot());
      expect(supervisor.list()).toEqual([]);
      expect(
        (await historyStore.read({ sessionId: leaf.id, limit: 10 })).entries.length,
      ).toBeGreaterThan(0);
    } finally {
      stream.mockRestore();
      await host.shutdown();
    }
  });

  it("persists subagent events without reading an unprojected parent transition", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();

    const historyEntryId = "assistant-parent-transition";
    await hostedSession.enqueueRuntimeEvent({ type: "assistant_start", historyEntryId });
    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId,
      snapshot: assistantPartial("finishing"),
    });

    let running = true;
    Object.defineProperty(hostedSession.runtime, "isTurnRunning", {
      configurable: true,
      get: () => running,
    });
    const finalMessage = fauxAssistantMessage("finished");
    hostedSession.runtime.agent.addMessage(finalMessage, { historyEntryId });

    await expect(hostedSession.snapshot()).resolves.toMatchObject({
      messages: [
        expect.objectContaining({ id: "system" }),
        expect.objectContaining({ id: historyEntryId, state: "draft" }),
      ],
    });
    running = false;

    vi.spyOn(hostedSession.session, "hasSubagent").mockReturnValue(true);

    await expect(
      hostedSession.recordSubagentEvent({
        type: "subagent_spawned",
        state: {
          id: "child-1",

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
          originHistoryEntryId: "origin",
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
        },
      }),
    ).resolves.toBeUndefined();

    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_final",
      historyEntryId,
      message: finalMessage,
      personaId: personas[0].id,
      reasoningEffort: "medium",
      revision: hostedSession.runtime.agent.snapshot().revision,
    });

    await expect(hostedSession.snapshot()).resolves.toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ id: historyEntryId, state: "committed" }),
        ]),
        agents: {
          "child-1": expect.objectContaining({
            id: "child-1",
            run: expect.objectContaining({ status: "running" }),
          }),
        },
      }),
    );
  });

  it("bounds every subagent activity field by UTF-8 content size", async () => {
    const host = createHost(new MemorySessionStore());
    const hostedSession = await host.createSession(localCreateInput);
    vi.spyOn(hostedSession.session, "hasSubagent").mockReturnValue(true);
    const state = createRunningSubagentState();
    await hostedSession.recordSubagentEvent({ type: "subagent_spawned", state });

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

  it("publishes explicit subagent activity removals after rewind persistence succeeds", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    const historyEntryId = await hostedSession.session.commitUserText("rewind me");
    await hostedSession.snapshot();
    const hasSubagent = vi.spyOn(hostedSession.session, "hasSubagent").mockReturnValue(true);
    const state = createRunningSubagentState();
    await hostedSession.recordSubagentEvent({ type: "subagent_spawned", state });
    const messages = [];
    hostedSession.onSubagentActivities((message) => messages.push(message));
    hasSubagent.mockReturnValue(false);

    await hostedSession.rewindToHistoryEntryId(historyEntryId);

    expect(hostedSession.subagentActivities()).toEqual({ revision: 3, agents: {} });
    expect(messages).toEqual([
      {
        version: SESSION_PROTOCOL_VERSION,
        type: "session.subagentActivities",
        sessionId: hostedSession.sessionId,
        revision: 3,
        changes: [{ type: "agent.remove", agentId: state.id }],
      },
    ]);
  });

  it("does not publish subagent activity cleanup when rewind persistence fails", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    const historyEntryId = await hostedSession.session.commitUserText("rewind me");
    await hostedSession.snapshot();

    const hasSubagent = vi.spyOn(hostedSession.session, "hasSubagent").mockReturnValue(true);
    const state = createRunningSubagentState();
    await hostedSession.recordSubagentEvent({ type: "subagent_spawned", state });
    await hostedSession.recordSubagentEvent({
      type: "subagent_activity",
      state,
      activity: { type: "assistant", text: "still visible" },
    });
    const activityState = hostedSession.subagentActivities();
    const activityMessages = [];
    hostedSession.onSubagentActivities((message) => activityMessages.push(message));
    hasSubagent.mockReturnValue(false);

    const commitSessionSnapshot = store.commitSessionSnapshot.bind(store);
    let failNextCommit = true;
    store.commitSessionSnapshot = vi.fn(async (snapshot, options) => {
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error("rewind persistence failed");
      }
      await commitSessionSnapshot(snapshot, options);
    });

    await expect(hostedSession.rewindToHistoryEntryId(historyEntryId)).rejects.toThrow(
      "rewind persistence failed",
    );
    expect(hostedSession.subagentActivities()).toEqual(activityState);
    expect(activityMessages).toEqual([]);
  });

  it("invalidates the session when configuration persistence fails after runtime mutation", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    const persisted = await hostedSession.snapshot();
    const commitSessionSnapshot = vi.spyOn(store, "commitSessionSnapshot");

    commitSessionSnapshot.mockRejectedValueOnce(new Error("configuration persistence failed"));
    await expect(hostedSession.setReasoning("high")).rejects.toThrow(
      "configuration persistence failed",
    );

    expect(hostedSession.runtime.persona.settings.reasoning).toBe("high");
    await expect(hostedSession.snapshot()).rejects.toThrow(
      "session state is inconsistent after a failed mutation",
    );
    await expect(store.loadSession(hostedSession.sessionId)).resolves.toEqual(persisted);
    await hostedSession.dispose();
    await host.shutdown();
  });

  it("does not let a reasoning write replace streamed state at the same revision", async () => {
    const store = new BlockingCommitStore();
    const host = createHost(store);
    const hostedSession = await host.createSession(localCreateInput);
    await hostedSession.snapshot();
    const revisions = [];
    hostedSession.onDelta((delta) => revisions.push([delta.fromRevision, delta.toRevision]));
    Object.defineProperty(hostedSession.runtime, "isTurnRunning", {
      configurable: true,
      get: () => true,
    });

    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_start",
      historyEntryId: "assistant-reasoning-race",
    });
    await hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-reasoning-race",
      snapshot: assistantPartial("hello"),
    });

    const gate = store.blockNextCommit();
    const reasoningPromise = hostedSession.setReasoning("high");
    await gate.started;

    const partialPromise = hostedSession.enqueueRuntimeEvent({
      type: "assistant_partial",
      historyEntryId: "assistant-reasoning-race",
      snapshot: assistantPartial("hello world"),
    });
    gate.release();

    await expect(reasoningPromise).resolves.toEqual(
      expect.objectContaining({
        revision: 4,
        settings: expect.objectContaining({ reasoning: "high" }),
      }),
    );
    await partialPromise;
    await expect(hostedSession.snapshot()).resolves.toEqual(
      expect.objectContaining({
        revision: 5,
        settings: expect.objectContaining({ reasoning: "high" }),
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: "assistant-reasoning-race",
            message: expect.objectContaining({
              content: [{ type: "text", text: "hello world" }],
            }),
          }),
        ]),
      }),
    );
    await expect(store.loadSession(hostedSession.session.sessionId)).resolves.toEqual(
      expect.objectContaining({
        revision: 5,
        settings: expect.objectContaining({ reasoning: "high" }),
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: "assistant-reasoning-race",
            message: expect.objectContaining({
              content: [{ type: "text", text: "hello world" }],
            }),
          }),
        ]),
      }),
    );
    expect(revisions).toEqual([
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 5],
    ]);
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

  it("recovers a version 8 default-worker session and accepts nameless launches", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-subagent-recovery-"));
    const originalHost = createHost(new FileSessionStore({ directory }));
    let recoveredHost;

    try {
      const originalSession = await originalHost.createSession(localCreateInput);
      await originalSession.record({ text: "persisted request" });
      const snapshot = await originalSession.snapshot();
      await originalHost.shutdown();
      const legacy = structuredClone(snapshot);
      legacy.bootstrap.prompt.subagentPrompts = {
        default: legacy.bootstrap.prompt.subagentSystemPrompt,
      };
      delete legacy.bootstrap.prompt.subagentSystemPrompt;
      legacy.catalog.prompts = [{ id: "old-prompt", description: "obsolete" }];
      for (const persona of legacy.catalog.personas) {
        persona.skills = "*";
        persona.subagents = { default: { launchModels: persona.subagentLaunchModels } };
        delete persona.subagentLaunchModels;
      }
      writeFileSync(
        join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.json`),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 8, snapshot: legacy }),
      );
      recoveredHost = createHost(new FileSessionStore({ directory }));
      const recovered = await recoveredHost.observeSession(snapshot.sessionId);
      expect(recovered.runtime.promptComposition.subagentSystemPrompt).toBe(
        snapshot.bootstrap.prompt.subagentSystemPrompt,
      );
      expect((await recovered.snapshot()).messages).toEqual(snapshot.messages);
      for (const prompt of (await recovered.snapshot()).catalog.prompts) {
        expect(prompt.label.length).toBeGreaterThan(0);
        expect(prompt).not.toHaveProperty("description");
      }
      const spawn = vi.spyOn(recovered.runtime.supervisor, "spawn").mockReturnValue({
        id: "worker",
        status: "working",
      });
      const tool = recovered.runtime.agent.spec.tools.get("code");
      const result = await tool.execute(
        {
          type: "toolCall",
          id: "spawn-call",
          name: "spawn_agent",
          arguments: {
            timeout: 10_000,
            code: 'import * as agents from "@tau/agents"; await agents.spawn("inspect the changes", { title: "independent task" });',
          },
        },
        {
          agentId: "main",
          turnId: "turn-1",
          assistantMessageId: "assistant-1",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(result.outcome).toBe("succeeded");
      expect(spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeConfig: expect.objectContaining({
            systemPrompt: snapshot.bootstrap.prompt.subagentSystemPrompt,
          }),
        }),
      );
      expect(spawn.mock.calls[0][0].runtimeConfig).not.toHaveProperty("name");
    } finally {
      await recoveredHost?.shutdown();
      await originalHost.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("loads version 14 prompt context without recovering live-only workers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-nested-recovery-"));
    const host = createHost(new FileSessionStore({ directory }));
    let recoveredHost;
    try {
      const session = await host.createSession(localCreateInput);
      await session.record({ text: "saved conversation" });
      const snapshot = await session.snapshot();
      await host.shutdown();
      const legacy = structuredClone(snapshot);
      const agent = createRunningSubagentState("old-worker");
      delete agent.parentId;
      delete agent.depth;
      legacy.agents = { [agent.id]: agent };
      const prompt = legacy.bootstrap.prompt;
      const basePrompt = prompt.subagentSystemPrompt;
      prompt.subagentSystemPrompt = `<subagent-role>old role</subagent-role>\n\n${basePrompt}`;
      writeFileSync(
        join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.json`),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 14, snapshot: legacy }),
      );
      const store = new FileSessionStore({ directory });
      const loaded = await store.loadSession(snapshot.sessionId);
      expect(loaded.agents).toEqual({});
      expect(loaded.bootstrap.prompt.subagentSystemPrompt).toBe(basePrompt);
      recoveredHost = createHost(store);
      const recovered = await recoveredHost.observeSession(snapshot.sessionId);
      expect(recovered.runtime.supervisor.list()).toEqual([]);
      expect((await recovered.snapshot()).agents).toEqual({});
      expect(recovered.runtime.promptComposition.subagentSystemPrompt).toBe(basePrompt);
      expect((await recovered.snapshot()).messages).toEqual(snapshot.messages);
    } finally {
      await recoveredHost?.shutdown();
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("removes a subagent it cannot reopen and reports it once", async () => {
    const store = new MemorySessionStore();
    const storedSnapshot = createStoredSnapshot({
      sessionId: "stored-subagent",
      revision: 4,
      costTotal: 0.03,
      agents: {
        "agent-1": {
          id: "agent-1",

          title: "stale child",
          parentId: "stored-subagent",
          depth: 1,
          availability: "idle",
          model: {
            provider: personas[0].model.provider,
            id: personas[0].model.id,
            reasoning: "medium",
          },
          workingDirectory: "/repo",
          createdAt: 1,
          originHistoryEntryId: "origin",
          run: {
            revision: 1,
            status: "succeeded",
            startedAt: 1,
            finishedAt: 2,
            interruptRequested: false,
            response: "stale response",
          },
          costTotal: 0.03,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            contextWindowUsageTokens: 2,
            contextWindow: personas[0].model.contextWindow,
          },
        },
      },
      facets: {
        "agent-facet": {
          id: "agent-facet",
          subject: { type: "agent", id: "agent-1" },
          kind: "test.agent",
          version: 1,
          data: {},
        },
        "session-facet": {
          id: "session-facet",
          subject: { type: "session" },
          kind: "test.session",
          version: 1,
          data: {},
        },
      },
    });
    await store.commitSessionSnapshot(storedSnapshot);

    const host = createHost(store);
    const recoveredSession = await host.observeSession(storedSnapshot.sessionId);
    if (!recoveredSession) throw new Error("expected stored session to recover");

    const persisted = await store.loadSession(storedSnapshot.sessionId);
    expect(persisted).toEqual({
      ...storedSnapshot,
      revision: 5,
      messages: [
        {
          ...storedSnapshot.messages[0],
          message: {
            ...storedSnapshot.messages[0].message,
            content: recoveredSession.runtime.promptComposition.baseSystemPrompt,
          },
        },
      ],
      bootstrap: {
        ...storedSnapshot.bootstrap,
        prompt: {
          environmentTag: recoveredSession.runtime.promptComposition.environmentTag,
          subagentSystemPrompt: recoveredSession.runtime.promptComposition.subagentSystemPrompt,
        },
      },
      agentState: {
        ...storedSnapshot.agentState,
        modelContextKey: recoveredSession.runtime.snapshot().modelContextKey,
      },
      agents: {},
      facets: { "session-facet": storedSnapshot.facets["session-facet"] },
      timeline: {
        epoch: 1,
        sequence: 1,
        items: [
          expect.objectContaining({
            notice: expect.objectContaining({
              kind: "tau.subagent.unavailable",
              data: { id: "agent-1" },
            }),
          }),
        ],
      },
    });
    await expect(recoveredSession.snapshot()).resolves.toEqual(persisted);
    expect(recoveredSession.session.hasSubagent("agent-1")).toBe(false);
    await host.shutdown();
    const reopenedHost = createHost(store);
    try {
      const reopened = await reopenedHost.observeSession(storedSnapshot.sessionId);
      expect((await reopened.snapshot()).timeline).toEqual(persisted.timeline);
    } finally {
      await reopenedHost.shutdown();
    }
  });

  it("lists and canonicalizes unversioned sessions before recovery returns", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-legacy-session-"));
    const storedSnapshot = createStoredSnapshot({
      sessionId: "legacy-agent-state",
      revision: 7,
      historyEntries: [
        {
          id: "legacy-user",
          message: {
            role: "user",
            content: [{ type: "text", text: "persisted request" }],
          },
        },
      ],
    });
    const {
      agentState: _agentState,
      operations: _operations,
      timeline: _timeline,
      ...legacySnapshot
    } = storedSnapshot;
    legacySnapshot.timeline = storedSnapshot.timeline.items.flatMap((item) => {
      if (item.type !== "message") return [];
      const { sequence: _sequence, createdAt: _createdAt, ...messageItem } = item;
      return [messageItem];
    });
    const path = join(
      directory,
      `${Buffer.from(storedSnapshot.sessionId, "utf8").toString("base64url")}.json`,
    );
    writeFileSync(path, JSON.stringify(legacySnapshot), "utf8");

    const store = new FileSessionStore({ directory });
    const host = createHost(store);
    try {
      await expect(host.listSessions()).resolves.toEqual([
        expect.objectContaining({ sessionId: storedSnapshot.sessionId }),
      ]);
      const recoveredSession = await host.observeSession(storedSnapshot.sessionId);
      if (!recoveredSession) throw new Error("expected stored session to recover");

      const persisted = await new FileSessionStore({ directory }).loadSession(
        storedSnapshot.sessionId,
      );
      expect(persisted).toMatchObject({
        revision: 8,
        agentState: {
          revision: storedSnapshot.revision,
          modelContextKey: recoveredSession.runtime.snapshot().modelContextKey,
        },
        messages: expect.arrayContaining([
          expect.objectContaining({ id: "legacy-user", modelVisible: true }),
        ]),
      });
      expect(persisted.agentState.modelContextKey).not.toBe(LEGACY_SESSION_MODEL_CONTEXT_KEY);
    } finally {
      await host.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("repairs and persists dangling tool calls when recovering a stored session", async () => {
    const store = new MemorySessionStore();
    const toolCall = fauxToolCall("bash", { command: "pwd" }, { id: "dangling-tool" });
    const finishedToolCall = fauxToolCall(
      "bash",
      { command: "printf done" },
      { id: "finished-tool" },
    );
    const storedSnapshot = createStoredSnapshot({
      sessionId: "dangling-tool-session",
      historyEntries: [
        {
          id: "user-1",
          message: {
            role: "user",
            content: [{ type: "text", text: "run pwd" }],
          },
        },
        {
          id: "assistant-1",
          message: {
            ...assistantMessageWithToolCalls([toolCall, finishedToolCall]),
            stopReason: "toolUse",
          },
        },
      ],
      agentState: { revision: 2, modelContextKey: "stored-context" },
      tools: {
        [toolCall.id]: {
          id: toolCall.id,
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          status: "running",
          call: { messageId: "assistant-1", contentIndex: 0 },
          startedAt: 1,
          facetIds: [],
        },
        [finishedToolCall.id]: {
          id: finishedToolCall.id,
          toolCallId: finishedToolCall.id,
          toolName: finishedToolCall.name,
          status: "succeeded",
          call: { messageId: "assistant-1", contentIndex: 1 },
          startedAt: 1,
          finishedAt: 2,
          facetIds: [],
        },
      },
    });
    await store.commitSessionSnapshot(storedSnapshot);

    const historyStore = new LocalHistoryStore(":memory:");
    const recoveredHost = createHost(store, {
      history: new HistoryManager(historyStore),
    });
    const recoveredSession = await recoveredHost.observeSession(storedSnapshot.sessionId);
    if (!recoveredSession) throw new Error("expected stored session to recover");
    const recoveredSnapshot = await recoveredSession.snapshot();

    expect(recoveredSnapshot.messages.map((entry) => entry.message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "user",
    ]);
    expect(recoveredSnapshot.tools[toolCall.id]).toMatchObject({
      status: "cancelled",
      resultMessageId: expect.any(String),
      error: "Tool completion status is unknown after session recovery.",
    });
    expect(recoveredSnapshot.tools[finishedToolCall.id]).toMatchObject({
      status: "succeeded",
      resultMessageId: expect.any(String),
      finishedAt: 2,
    });
    expect(recoveredSnapshot.tools[finishedToolCall.id]).not.toHaveProperty("error");
    await expect(store.loadSession(storedSnapshot.sessionId)).resolves.toEqual(recoveredSnapshot);
    await expect(
      historyStore.read({ sessionId: storedSnapshot.sessionId, limit: 10 }),
    ).resolves.toMatchObject({
      entries: [
        {
          id: toolCall.id,
          type: "tool",
          name: "bash",
          arguments: { command: "pwd" },
          outcome: "cancelled",
        },
        {
          id: finishedToolCall.id,
          type: "tool",
          name: "bash",
          arguments: { command: "printf done" },
          outcome: "succeeded",
        },
      ],
    });

    const contexts = [];
    recoveredSession.runtime.agent.spec.model.stream = (context) => {
      contexts.push(context);
      return {
        async *[Symbol.asyncIterator]() {},
        async result() {
          return {
            ...assistantMessageWithToolCalls([]),
            stopReason: "stop",
            content: [{ type: "text", text: "continued safely" }],
          };
        },
      };
    };
    await recoveredSession.record({ text: "continue" });
    await expect(recoveredSession.runTurn()).resolves.toMatchObject({ status: "completed" });
    expect(contexts[0].messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "user",
      "user",
    ]);
    await recoveredHost.shutdown();
  });

  it("recovers stored sessions with their persisted prompt composition", async () => {
    const store = new MemorySessionStore();
    const originalHost = createHost(store);
    const originalSession = await originalHost.createSession(localCreateInput);
    await originalSession.session.commitUserText("persisted prompt");
    const storedSnapshot = await originalSession.snapshot();

    await originalHost.shutdown();
    const recoveredHost = createHost(store, {
      now: Date.parse("2027-01-01T00:00:00.000Z"),
    });
    const recoveredSession = await recoveredHost.observeSession(storedSnapshot.sessionId);

    expect(recoveredSession).toBeDefined();
    if (!recoveredSession) {
      throw new Error("expected stored session to recover");
    }
    expect(recoveredSession.runtime.promptComposition).toEqual({
      baseSystemPrompt: storedSnapshot.messages[0].message.content,
      environmentTag: storedSnapshot.bootstrap.prompt.environmentTag,
      subagentSystemPrompt: storedSnapshot.bootstrap.prompt.subagentSystemPrompt,
    });
    expect(recoveredSession.runtime.promptComposition.baseSystemPrompt).toContain(
      "- Session started at: 2026-01-01T00:00:00.000Z",
    );
  });

  it("restores agent revisions and usage checkpoints for first-turn auto-compaction", async () => {
    const store = new MemorySessionStore();
    const persona = {
      ...personas[0],
      model: { ...personas[0].model, contextWindow: 16_404 },
    };
    const originalHost = createHost(store, { persona, personas: [persona] });
    const originalSession = await originalHost.createSession(localCreateInput);
    const firstMessage = {
      ...assistantMessageWithToolCalls([]),
      api: persona.model.api,
      provider: persona.model.provider,
      model: persona.model.id,
      stopReason: "stop",
      responseId: "",
      content: [{ type: "text", text: "near the context limit" }],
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

    await originalSession.record({ text: "first request" });
    await expect(originalSession.runTurn()).resolves.toMatchObject({ status: "completed" });
    const storedSnapshot = await originalSession.snapshot();
    expect(storedSnapshot.agentState.revision).not.toBe(storedSnapshot.revision);
    expect(storedSnapshot.agentState.usageCheckpoint).toMatchObject({ tokens: 91 });
    expect(
      storedSnapshot.messages.find(
        (entry) => entry.id === storedSnapshot.agentState.usageCheckpoint.historyEntryId,
      ),
    ).toMatchObject({ state: "committed", modelVisible: true, message: { responseId: "" } });
    await originalHost.shutdown();

    const recoveredHost = createHost(store, { persona, personas: [persona] });
    const recoveredSession = await recoveredHost.observeSession(storedSnapshot.sessionId);
    if (!recoveredSession) throw new Error("expected stored session to recover");
    expect(recoveredSession.runtime.snapshot()).toMatchObject({
      revision: storedSnapshot.agentState.revision,
      usageCheckpoint: storedSnapshot.agentState.usageCheckpoint,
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

    await recoveredSession.record({ text: "second request" });
    await expect(recoveredSession.runTurn()).resolves.toMatchObject({ status: "completed" });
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
      await first.record({ text: "base" });
      const snapshot = await first.snapshot();
      await expect(secondHost.observeSession(first.sessionId)).rejects.toThrow();
      expect(await store.loadSession(first.sessionId)).toEqual(snapshot);
      await firstHost.shutdown();
      const recovered = await secondHost.observeSession(first.sessionId);
      await recovered.record({ text: "continued" });
      expect((await recovered.snapshot()).messages.at(-1).message.content).toEqual([
        { type: "text", text: "continued" },
      ]);
    } finally {
      await firstHost.shutdown();
      await secondHost.shutdown();
    }
  });

  it("coalesces concurrent recovery of the same stored session into one live handle", async () => {
    const store = new MemorySessionStore();
    const storedSnapshot = createStoredSnapshot({
      sessionId: "concurrent-recovery",
      revision: 3,
      historyEntries: [
        {
          id: "entry-1",
          message: {
            role: "user",
            content: [{ type: "text", text: "recover once" }],
          },
        },
      ],
    });
    await store.commitSessionSnapshot(storedSnapshot);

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
        canRestore: () => true,
        restore,
      },
    });

    const firstRecovery = host.observeSession(storedSnapshot.sessionId);
    await restoreStarted.promise;
    expect(await host.collectSession(storedSnapshot.sessionId)).toEqual({ disposed: false });
    const secondRecovery = host.observeSession(storedSnapshot.sessionId);
    restoreReleased.resolve();

    const [firstSession, secondSession] = await Promise.all([firstRecovery, secondRecovery]);

    expect(firstSession).toBeDefined();
    expect(secondSession).toBe(firstSession);
    expect(restore).toHaveBeenCalledTimes(1);
    await expect(host.observeSession(storedSnapshot.sessionId)).resolves.toBe(firstSession);
  });

  it("blocks collection throughout recovery, including the initial store refresh", async () => {
    const store = new MemorySessionStore();
    const storedSnapshot = createStoredSnapshot({
      sessionId: "refresh-recovery",
      revision: 1,
      historyEntries: [],
    });
    await store.commitSessionSnapshot(storedSnapshot);
    const host = createHost(store);
    const finish = deferred();
    try {
      const other = await host.createSession(localCreateInput);
      const snapshot = other.snapshot.bind(other);
      vi.spyOn(other, "snapshot").mockImplementationOnce(async () => {
        await finish.promise;
        return await snapshot();
      });
      const recovery = host.observeSession(storedSnapshot.sessionId);
      expect(await host.collectSession(storedSnapshot.sessionId)).toEqual({ disposed: false });
      finish.resolve();
      const session = await recovery;
      expect(session).toBeDefined();
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: true });
    } finally {
      finish.resolve();
      await host.shutdown();
    }
  });

  it.each([false, true])(
    "remembers failed recovery cleanup with a handle: %s",
    async (hasHandle) => {
      const store = new MemorySessionStore();
      const storedSnapshot = createStoredSnapshot({
        sessionId: "failed-recovery-cleanup",
        revision: 1,
        historyEntries: [],
      });
      await store.commitSessionSnapshot(storedSnapshot);
      const environment = createTestExecutionEnvironment();
      environment.dispose = async () => {
        throw new Error("disposal failed");
      };
      const host = createHost(store, {
        executionEnvironmentResolver: {
          resolve: async () => environment,
          canRestore: () => true,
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
      await expect(host.observeSession(storedSnapshot.sessionId)).rejects.toThrow();
      await expect(host.collectSession(storedSnapshot.sessionId)).rejects.toThrow();
      await expect(host.collectSession(storedSnapshot.sessionId)).rejects.toThrow();
      await expect(host.shutdown()).rejects.toThrow();
    },
  );

  it("does not create a recovered live session after shutdown starts", async () => {
    const store = new MemorySessionStore();
    const storedSnapshot = createStoredSnapshot({
      sessionId: "shutdown-recovery",
      revision: 3,
      historyEntries: [
        {
          id: "entry-1",
          message: {
            role: "user",
            content: [{ type: "text", text: "shutdown race" }],
          },
        },
      ],
    });
    await store.commitSessionSnapshot(storedSnapshot);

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
        canRestore: () => true,
        restore,
      },
    });

    const recovery = host.observeSession(storedSnapshot.sessionId);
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

  it("disposes a restored environment when recovered runtime initialization fails", async () => {
    const store = new MemorySessionStore();
    const storedSnapshot = createStoredSnapshot({
      sessionId: "failed-recovery",
      revision: 1,
      historyEntries: [],
    });
    await store.commitSessionSnapshot(storedSnapshot);

    const restoredEnvironment = createTestExecutionEnvironment();
    restoredEnvironment.resolveRuntimeContext = vi.fn(async () => {
      throw new Error("runtime context failed");
    });
    restoredEnvironment.dispose = vi.fn(async () => {});
    const host = createHost(store, {
      executionEnvironmentResolver: {
        resolve: async () => createTestExecutionEnvironment(),
        canRestore: () => true,
        restore: async () => restoredEnvironment,
      },
    });

    await expect(host.observeSession(storedSnapshot.sessionId)).rejects.toThrow(
      "runtime context failed",
    );
    expect(restoredEnvironment.dispose).toHaveBeenCalledTimes(1);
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
        canRestore: () => false,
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
      expect(hostedSession.isTurnRunning).toBe(false);
    });
    const host = createHostForEnvironment(store, executionEnvironment);
    hostedSession = await host.createSession(localCreateInput);
    await hostedSession.record({ text: "keep running until disposal" });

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

    const turn = hostedSession.runTurn();
    await streamStarted.promise;
    const dispose = hostedSession.dispose();
    const lateRecord = hostedSession.record({ text: "do not admit during disposal" });
    await dispose;
    await expect(lateRecord).rejects.toThrow("session is shut down");
    await expect(turn).resolves.toMatchObject({ status: "aborted", stopReason: "aborted" });
    expect(
      hostedSession.session.rawHistoryEntries.some(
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
      expect(await host.collectSession(attached.sessionId)).toEqual({ disposed: false });
      host.releaseSession(attached);
      expect(await host.collectSession(attached.sessionId)).toEqual({ disposed: true });
    } finally {
      await host.shutdown();
    }
  });

  it("retries collection after a snapshot fails before disposal", async () => {
    const host = createHost(new MemorySessionStore());
    try {
      const session = await host.createSession(localCreateInput);
      const snapshot = vi.spyOn(session, "snapshot");
      snapshot.mockRejectedValueOnce(new Error("save failed"));
      host.releaseSession(session);
      await expect(host.collectSession(session.sessionId)).rejects.toThrow();
      expect(session.isDisposed).toBe(false);
      expect(await host.observeSession(session.sessionId)).toBe(session);
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: true });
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
          canRestore: () => true,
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
        expect(session.hasActiveWork).toBe(true);
        host.releaseSession(session);
        expect(await host.collectSession(session.sessionId)).toEqual({ disposed: false });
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
        canRestore: () => true,
        restore: async () => {
          throw new Error("must not recover");
        },
      },
    });
    const session = await host.createSession(localCreateInput);
    host.releaseSession(session);
    await expect(host.collectSession(session.sessionId)).rejects.toThrow();
    await expect(host.collectSession(session.sessionId)).rejects.toThrow();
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
        canRestore: () => true,
        restore,
      },
    });
    try {
      const session = await host.createSession(localCreateInput);
      host.releaseSession(session);
      await started.promise;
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

  it("rewinds a newer worker while preserving one launched in an earlier window that finished last", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-worker-rewind-"));
    const store = new FileSessionStore({ directory });
    let host = createHost(store);
    const gate = deferred();
    try {
      const session = await host.createSession(localCreateInput);
      const supervisor = session.runtime.supervisor;
      function launch(origin, name) {
        const child = supervisor.spawn({
          parentId: supervisor.mainAgentId,
          notifyOnCompletion: false,
          launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
          runtimeConfig: {
            kind: "native",
            systemPrompt: "child system",
            autoCompactThresholdTokens: 80000,
            workingDirectory: "/repo",
            model: personas[0].model,
            settings: {},
          },
          prompt: `task ${name}`,
          title: "child",
          originHistoryEntryId: origin,
          config: {},
          backend: createLocalToolExecutionBackend(),
          jobs: session.runtime.jobs,
          history: {},
          mcp: new McpManager(),
          agents: { persona: personas[0] },
        });
        const agent = supervisor.records.get(child.id).runtime.agent;
        agent.spec.model.stream = () => ({
          async *[Symbol.asyncIterator]() {
            if (name === "A") await gate.promise;
            yield* [];
          },
          async result() {
            return fauxAssistantMessage(`reply ${name}`);
          },
        });
        return child.id;
      }
      const first = await session.record({ text: "keep" });
      const a = launch(first.userHistoryEntryId, "A");
      const answers = ["launched", "handoff"];
      session.runtime.agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {},
        async result() {
          return fauxAssistantMessage(answers.shift());
        },
      });
      await session.runTurn();
      await session.compact();
      const second = await session.record({ text: "remove" });
      const b = launch(second.userHistoryEntryId, "B");
      await supervisor.waitForAgents([b]);
      await expect(session.rewindToHistoryEntryId(second.userHistoryEntryId)).rejects.toThrow(
        "subagents are running",
      );
      gate.resolve();
      await supervisor.waitForIdle();
      await session.rewindToHistoryEntryId(second.userHistoryEntryId);
      await host.shutdown();
      const reopenedStore = new FileSessionStore({ directory });
      host = createHost(reopenedStore);
      const reopened = await host.observeSession(session.sessionId);
      await expect(reopened.runtime.supervisor.getLastResponse(a)).resolves.toBe("reply A");
      expect(reopened.runtime.supervisor.list().map((agent) => agent.id)).toEqual([a]);
      const states = reopenedStore.subagentStates(session.sessionId);
      expect(states.transcript(a).items.map((item) => item.role)).toEqual(["user", "assistant"]);
      expect(
        states.transcript(session.sessionId).positions.has(states.transcript(a).items[0].id),
      ).toBe(false);
      await expect(states.read(b)).resolves.toBeUndefined();
      const path = join(directory, `${Buffer.from(session.sessionId).toString("base64url")}.jsonl`);
      expect(readFileSync(path, "utf8")).not.toContain("reply B");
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
      const origin = await session.record({ text: "delegate" });
      const supervisor = session.runtime.supervisor;
      const child = supervisor.spawn({
        parentId: supervisor.mainAgentId,
        notifyOnCompletion: false,
        launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
        runtimeConfig: {
          kind: "native",
          systemPrompt: "child system",
          autoCompactThresholdTokens: 80000,
          workingDirectory: "/repo",
          model: personas[0].model,
          settings: {},
        },
        prompt: "task",
        title: "child",
        originHistoryEntryId: origin.userHistoryEntryId,
        config: {},
        backend: createLocalToolExecutionBackend(),
        jobs: session.runtime.jobs,
        history: {},
        mcp: new McpManager(),
        agents: { persona: personas[0] },
      });
      const agent = supervisor.records.get(child.id).runtime.agent;
      agent.spec.model.stream = () => ({
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield* [];
        },
        async result() {
          const message = fauxAssistantMessage("done");
          message.usage.cost.input = message.usage.cost.total = 0.01;
          return message;
        },
      });
      await vi.waitFor(() => expect(agent.status).toBe("running"));
      host.setRetention(session.sessionId, 60_000);
      host.releaseSession(session);
      host.setRetention(session.sessionId, null);
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: false });
      expect(session.isDisposed).toBe(false);
      host.setRetention(session.sessionId, 60_000);
      gate.resolve();
      await supervisor.waitForIdle();
      expect(await host.observeSession(session.sessionId)).toBe(session);
      expect(supervisor.read(child.id).status).toBe("idle");
      const priorTotal = (await session.snapshot()).costTotal;
      expect(priorTotal).toBe(0.01);
      // A failed parent rewind leaves the committed worker recoverable.
      expect(supervisor.removeOrigins(new Set([origin.userHistoryEntryId]))).toEqual([child.id]);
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

  it("records one linked native conversation across steering, follow-ups, and parent rewind", async () => {
    const history = new HistoryManager(new LocalHistoryStore(":memory:"));
    const host = createHost(new MemorySessionStore(), { history });
    const gate = deferred();
    try {
      const parent = await host.createSession(localCreateInput);
      const origin = await parent.record({ text: "delegate work" });
      const supervisor = parent.runtime.supervisor;
      const child = supervisor.spawn({
        parentId: supervisor.mainAgentId,
        launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
        runtimeConfig: {
          kind: "native",
          systemPrompt: "child system",
          autoCompactThresholdTokens: 80000,
          workingDirectory: "/repo/child",
          model: personas[0].model,
          settings: { reasoning: "medium" },
        },
        prompt: "first task",
        title: "child task",
        originHistoryEntryId: origin.userHistoryEntryId,
        config: {},
        backend: createLocalToolExecutionBackend(),
        jobs: parent.runtime.jobs,
        history: {},
        mcp: new McpManager(),
        agents: { persona: personas[0] },
      });
      const agent = supervisor.records.get(child.id).runtime.agent;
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
      supervisor.sendInput({ id: child.id, mode: "steer", prompt: "change focus" });
      gate.resolve();
      await supervisor.waitForAgents([child.id]);
      supervisor.sendInput({ id: child.id, mode: "queue", prompt: "follow up" });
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
            stripTauUserDisplayText(entry.content.map((block) => block.text).join("\n")),
          ),
      ).toEqual(["first task", "change focus", "follow up"]);
      expect(
        transcript.entries
          .filter((entry) => entry.type === "assistant")
          .map((entry) => entry.content),
      ).toEqual(["first answer", "steered answer", "follow-up answer"]);
      expect(
        (await history.query().search({ limit: 10 })).sessions.map((item) => item.sessionId),
      ).toEqual([parent.sessionId]);
      expect(
        (
          await history.query().search({ parent: { sessionId: parent.sessionId }, limit: 10 })
        ).sessions.map((item) => item.sessionId),
      ).toEqual([child.id]);
      await parent.rewindToHistoryEntryId(origin.userHistoryEntryId);
      expect(supervisor.list()).toEqual([]);
      expect((await history.query().read({ sessionId: child.id, limit: 100 })).entries).toEqual(
        transcript.entries,
      );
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
      await session.record({ text: "before continuation" });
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
    await session.record({ text: "unrecorded" });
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
        canRestore: (snapshot) => snapshot.kind === "local",
        restore: async (snapshot) => createTestExecutionEnvironment(snapshot),
      },
    });
    try {
      const session = await host.createSession(localCreateInput);
      const first = await session.record({ text: "before eviction" });
      host.releaseSession(session);
      await disposalStarted.promise;

      const reopening = host.observeSession(session.sessionId);
      finishDisposal.resolve();
      const reopened = await reopening;
      expect(reopened).toBeDefined();
      expect(reopened).not.toBe(session);
      await session.dispose();

      const removed = await reopened.record({ text: "after disposal" });
      const readIds = async () =>
        (await history.query().read({ sessionId: session.sessionId, limit: 10 })).entries.map(
          (entry) => entry.id,
        );
      expect(await readIds()).toEqual([first.userHistoryEntryId, removed.userHistoryEntryId]);
      await reopened.rewindToHistoryEntryId(removed.userHistoryEntryId);
      const last = await reopened.record({ text: "after rewind" });
      expect(await readIds()).toEqual([first.userHistoryEntryId, last.userHistoryEntryId]);

      await reopened.dispose();
      expect(await readIds()).toEqual([first.userHistoryEntryId, last.userHistoryEntryId]);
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
      await session.record({ text: "first turn" });
      await session.runTurn();
      session.interruptActiveWork();
      host.releaseSession(session);
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: false });
      expect(session.isDisposed).toBe(false);
      const reattached = await host.observeSession(session.sessionId);
      expect(reattached).toBe(session);
      await session.record({ text: "second turn" });
      await session.runTurn();
      expect(session.runtime.backgroundJobs.bashJobs.format([id]).text).toContain("running");
      host.releaseSession(reattached);
      await host.shutdown();
      expect(session.runtime.backgroundJobs.bashJobs.format([id]).text).toContain("stopped");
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
      expect(await host.collectSession(session.sessionId)).toEqual({ disposed: false });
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
    await session.session.commitUserText("delete me");
    const sessionId = session.sessionId;
    await session.snapshot();

    await host.shutdown();

    await expect(session.snapshot()).rejects.toThrow(`session is shut down: ${sessionId}`);
    await expect(session.record({ text: "resurrect" })).rejects.toThrow(
      `session is shut down: ${sessionId}`,
    );
    await expect(store.loadSession(sessionId)).resolves.toEqual(
      expect.objectContaining({ sessionId }),
    );
  });

  it("disposes every live execution environment when shutdown snapshotting fails", async () => {
    const store = new MemorySessionStore();
    store.commitSessionSnapshot = vi.fn(async () => {
      throw new Error("commit failed");
    });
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
        canRestore: () => true,
        restore: async () => createTestExecutionEnvironment(),
      },
    });

    await host.createSession(localCreateInput);
    await host.createSession(localCreateInput);

    await expect(host.shutdown()).rejects.toThrow("failed to shut down local session host");
    expect(firstEnvironment.dispose).toHaveBeenCalledTimes(1);
    expect(secondEnvironment.dispose).toHaveBeenCalledTimes(1);
  });

  it("aborts a recovered running receipt after its initiating message was removed", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    const continuationText = prependTauUserMetadata("", [
      { type: "auto-compaction-continuation", version: 1 },
    ]);
    await store.commitSessionSnapshot(
      createStoredSnapshot({
        sessionId: "stored-running",
        revision: 4,
        lifecycle: "running",
        historyEntries: [
          {
            id: "continuation",
            message: {
              role: "user",
              content: [{ type: "text", text: continuationText }],
            },
          },
        ],
        turns: {
          "compacted-root": { userHistoryEntryId: "compacted-root", state: "running" },
        },
      }),
    );

    const recoveredSession = await host.observeSession("stored-running");

    expect(recoveredSession).toBeDefined();
    if (!recoveredSession) {
      throw new Error("expected stored session to recover");
    }
    await expect(recoveredSession.snapshot()).resolves.toEqual(
      createStoredSnapshot({
        sessionId: "stored-running",
        revision: 5,
        agentState: {
          revision: 1,
          modelContextKey: recoveredSession.runtime.snapshot().modelContextKey,
        },
        lifecycle: "idle",
        historyEntries: [
          {
            id: "continuation",
            message: {
              role: "user",
              content: [{ type: "text", text: continuationText }],
            },
          },
        ],
        turns: {
          "compacted-root": {
            userHistoryEntryId: "compacted-root",
            state: "settled",
            outcome: { status: "aborted", stopReason: "aborted" },
          },
        },
        systemPrompt: recoveredSession.runtime.promptComposition.baseSystemPrompt,
        bootstrap: {
          model: expectedModel(),
          prompt: {
            environmentTag: recoveredSession.runtime.promptComposition.environmentTag,
            subagentSystemPrompt: recoveredSession.runtime.promptComposition.subagentSystemPrompt,
          },
        },
      }),
    );
  });

  it("recovers stale draft assistants and streaming tool placement when history is unavailable", async () => {
    const store = new MemorySessionStore();
    const storedSnapshot = createStoredSnapshot({
      sessionId: "stored-draft",
      revision: 4,
      lifecycle: "running",
      messages: [
        {
          id: "system",
          state: "committed",
          modelVisible: true,
          message: { role: "system", content: "system prompt", timestamp: 0 },
        },
        {
          id: "assistant-draft",
          state: "draft",
          modelVisible: false,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "streamed before shutdown" }],
            timestamp: 10,
          },
        },
      ],
      timeline: [
        {
          type: "message",
          id: "timeline-assistant-draft",
          messageId: "assistant-draft",
        },
      ],
      tools: {
        "streaming-tool": {
          id: "streaming-tool",
          toolCallId: "streaming-tool",
          toolName: "write",
          status: "streaming",
          origin: { messageId: "assistant-draft", contentIndex: 1 },
          facetIds: ["tool-ui-streaming-tool"],
        },
      },
      facets: {
        "tool-ui-streaming-tool": {
          id: "tool-ui-streaming-tool",
          subject: { type: "tool", id: "streaming-tool" },
          kind: "tau.tool-ui-events",
          version: 1,
          data: {
            events: [
              {
                type: "tool_call_streaming",
                toolCallId: "streaming-tool",
                toolName: "write",
                presentation: buildToolRunPresentation({ toolName: "write", subject: "write" }),
              },
            ],
          },
        },
      },
    });
    await store.commitSessionSnapshot(storedSnapshot);
    const host = createHost(store, {
      history: new HistoryManager(new LocalHistoryStore(":memory:"), { maxPendingBytes: 0 }),
    });

    const recoveredSession = await host.observeSession("stored-draft");

    expect(recoveredSession).toBeDefined();
    if (!recoveredSession) {
      throw new Error("expected stored session to recover");
    }
    const snapshot = await recoveredSession.snapshot();
    expect(snapshot.lifecycle).toBe("idle");
    expect(snapshot.tools).toEqual({});
    expect(snapshot.facets).toEqual({});
    expect(snapshot.timeline).toMatchObject({
      sequence: 2,
      items: [expect.objectContaining({ type: "message", sequence: 1 })],
    });
    await recoveredSession.record({ text: "continue after recovery" });
    expect((await recoveredSession.snapshot()).timeline.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "notice", id: "notice-history-unavailable" }),
      ]),
    );
    expect(snapshot.timeline.items.some((item) => item.type === "tool")).toBe(false);
    expect(snapshot.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "assistant-draft",
          state: "interrupted",
          modelVisible: true,
          message: expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: "streamed before shutdown" }],
            stopReason: "aborted",
          }),
        }),
      ]),
    );
    expect(recoveredSession.session.historyEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "assistant-draft",
          message: expect.objectContaining({ stopReason: "aborted" }),
        }),
      ]),
    );
    await expect(host.shutdown()).rejects.toThrow();
  });

  it("preserves model-visible messages that are hidden from the default timeline", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    await store.commitSessionSnapshot(
      createStoredSnapshot({
        sessionId: "hidden-message",
        historyEntries: [
          {
            id: "model-only-1",
            message: {
              role: "user",
              content: [{ type: "text", text: "model-only context" }],
            },
          },
        ],
        timeline: [],
      }),
    );

    const recoveredSession = await host.observeSession("hidden-message");

    expect(recoveredSession).toBeDefined();
    if (!recoveredSession) {
      throw new Error("expected stored session to recover");
    }
    const snapshot = await recoveredSession.snapshot();
    expect(snapshot.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "model-only-1",
          modelVisible: true,
          message: expect.objectContaining({ role: "user" }),
        }),
      ]),
    );
    expect(snapshot.timeline).toEqual({ epoch: 1, sequence: 0, items: [] });
  });

  it("recovers local sessions with their persisted execution home", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    await store.commitSessionSnapshot(
      createStoredSnapshot({
        sessionId: "stored-home",
        revision: 1,
        executionEnvironment: {
          kind: "local",
          cwd: "/repo",
          home: "/stored/home",
        },
        historyEntries: [],
      }),
    );

    const recoveredSession = await host.observeSession("stored-home");

    expect(recoveredSession).toBeDefined();
    if (!recoveredSession) {
      throw new Error("expected stored session to recover");
    }
    await expect(recoveredSession.snapshot()).resolves.toEqual(
      expect.objectContaining({
        sessionId: "stored-home",
        executionEnvironment: {
          kind: "local",
          cwd: "/repo",
          home: "/stored/home",
        },
      }),
    );
  });

  it("does not list or recover stored sessions for unsupported execution environments", async () => {
    const store = new MemorySessionStore();
    const host = createHost(store);
    await store.commitSessionSnapshot(
      createStoredSnapshot({
        sessionId: "unsupported-env",
        revision: 1,
        executionEnvironment: {
          kind: "fly-sprite",
          spriteName: "sprite-1",
          cwd: "/repo",
          home: "/home/sprite",
        },
        historyEntries: [],
      }),
    );

    await expect(host.observeSession("unsupported-env")).resolves.toBeUndefined();
    await expect(host.listSessions()).resolves.toEqual([]);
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
    const host = createHostForEnvironment(store, environment, { config: { mcpServers: servers } });
    try {
      const session = await host.createSession({
        ...localCreateInput,
        executionEnvironment: { kind: "fly-sprite", spriteName: "test", cwd: "/remote" },
      });
      const spawn = vi
        .spyOn(session.runtime.supervisor, "spawn")
        .mockReturnValue({ id: "worker", status: "working" });
      const result = await session.runtime.agent.spec.tools.get("code").execute(
        fauxToolCall("code", {
          timeout: 10_000,
          code: 'import * as agents from "@tau/agents"; import { printText } from "@tau/core"; printText(typeof mcp); await agents.spawn("work", { title: "remote" });',
        }),
        {
          agentId: "main",
          turnId: "turn",
          assistantMessageId: "assistant",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(result.outcome).toBe("succeeded");
      expect(JSON.stringify(result)).toContain("undefined");
      const mcp = spawn.mock.calls[0][0].mcp;
      expect(mcp.available).toBe(false);
      await expect(
        mcp.callTool("forbidden", "echo", {}, new AbortController().signal),
      ).rejects.toThrow();
      expect((await session.snapshot()).catalog.mcp).toEqual({
        status: "unavailable",
        reason: "remote-execution",
      });
      expect((await session.reload()).snapshot.catalog.mcp).toEqual({
        status: "unavailable",
        reason: "remote-execution",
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
          reason: "remote-execution",
        });
        expect(recovered.runtime.mcp.available).toBe(false);
      } finally {
        await recoveredHost.shutdown();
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
      const spawn = vi.spyOn(session.runtime.supervisor, "spawn").mockReturnValue({
        id: "worker",
        status: "working",
      });
      const spawned = await session.runtime.agent.spec.tools.get("code").execute(
        fauxToolCall("code", {
          timeout: 10_000,
          code: 'import * as agents from "@tau/agents"; await agents.spawn("use the service", { title: "service task" });',
        }),
        {
          agentId: "main",
          turnId: "turn",
          assistantMessageId: "assistant",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(spawned.outcome).toBe("succeeded");
      const launch = spawn.mock.calls[0][0];
      expect(launch.mcp.listServers()).toEqual([{ name: "host" }]);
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
          expect(result.content[2]).toEqual({ type: "text", text: "after screenshot" });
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
      const accepted = await session.acceptTurn({ text: "use the host service" });
      const result = await session.runAcceptedTurn(accepted.userHistoryEntryId);
      expect(result.turn.status).toBe("completed");
      const snapshot = await session.snapshot();
      expect(projected).toEqual(snapshot);
      expect(snapshot.tools[call.id]).toMatchObject({ toolName: "code", status: "succeeded" });
      const toolResult = snapshot.messages.find(
        (entry) => entry.message.role === "toolResult" && entry.message.toolCallId === call.id,
      );
      expect(toolResult.message.content[1]).toEqual(createProtocolImage());
      expect(toolResult.message.content[2]).toEqual({ type: "text", text: "after screenshot" });
      expect((await store.loadSession(session.sessionId)).messages).toEqual(snapshot.messages);
      expect(JSON.stringify(snapshot.tools[call.id])).not.toContain(createProtocolImage().data);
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
