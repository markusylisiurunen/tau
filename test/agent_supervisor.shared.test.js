import { describe, expect, it, vi } from "vitest";
import {
  AVAILABLE,
  mainAgentCapabilities,
  unavailable,
  workerCapabilities,
} from "../dist/core/agent/capabilities.js";
import {
  createMemoryInboxStore,
  NotificationInbox,
} from "../dist/core/agent/notification_inbox.js";
import { createTranscriptPackage } from "../dist/core/code_mode/transcript.js";
import { McpManager } from "../dist/core/mcp/manager.js";
import { personas } from "../dist/core/personas.js";
import { renderSubagentPrefixPrompt } from "../dist/core/static/index.js";
import { AgentSupervisor } from "../dist/core/subagents/agent_supervisor.js";
import { createMemorySubagentStateStore } from "../dist/core/subagents/state_store.js";
import { AgentJobRegistry } from "../dist/core/tools/agent_jobs.js";
import { BashJobRegistry } from "../dist/core/tools/bash_jobs.js";
import { ToolCatalog } from "../dist/core/tools/catalog.js";
import { CodeJobRegistry } from "../dist/core/tools/code_jobs.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { ModelRuntime } from "../dist/core/utils/model_stream.js";
import { ClientToolBroker } from "../dist/host/client_tool_broker.js";
import { pendingUserText } from "../dist/protocol/session_protocol.js";
import { toolBody } from "./helpers/code_mode.js";
import { savedWorker } from "./helpers/saved_worker.js";
import { createProtocolConfig } from "./helpers/session_protocol_fixtures.js";

function createAssistant(text, options = {}) {
  const model = personas[0].model;
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: "text", text }],
    stopReason: options.stopReason ?? "stop",
    ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    usage: {
      input: 2,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
    timestamp: Date.now(),
  };
}

function createStream(message, gate) {
  return {
    async *[Symbol.asyncIterator]() {
      if (gate) await gate;
      yield* [];
    },
    async result() {
      return message;
    },
  };
}

function createSpawnOptions(overrides = {}) {
  const { policy, settings } = createProtocolConfig({
    settings: {
      personaId: "parent-persona",
      reasoning: "medium",
      effectiveAutoCompactThresholdTokens: 80000,
      notifications: false,
    },
    policy: { defaultAutoCompactThresholdTokens: 80000 },
  });
  const mcp = new McpManager();
  return {
    parentId: "main",
    notifyOnCompletion: false,
    launchEpoch: 0,
    runtimeConfig: {
      kind: "native",
      base: { shared: "child system", environment: "child context" },
      workingDirectory: "/repo",
      model: personas[0].model,
      settings,
      policy,
    },
    prompt: "do work",
    title: "child task",
    config: {},
    backend: createLocalToolExecutionBackend(),
    jobs: new AgentJobRegistry(),
    history: {},
    mcp: () => mcp,
    agents: { persona: personas[0] },
    personaId: "parent-persona",
    ...overrides,
  };
}

function getRecord(supervisor, id) {
  const record = supervisor.records.get(id);
  if (!record) throw new Error(`missing child ${id}`);
  return record;
}

describe("AgentSupervisor", () => {
  it("notifies every subscribed direct-child idle transition independently of waits", async () => {
    const completions = [];
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: () => {},
      onCompletion: (state) => completions.push(state),
    });
    const child = supervisor.spawn(createSpawnOptions({ notifyOnCompletion: true }));
    const record = getRecord(supervisor, child.id);
    record.runtime.agent.spec.model.stream = () => createStream(createAssistant("done"));
    await supervisor.waitForAgents([child.id]);
    expect(completions.map((state) => state.run.revision)).toEqual([1]);
    supervisor.setCompletionNotification("main", child.id, false);
    await supervisor.sendInput({ id: child.id, prompt: "again", mode: "queue" });
    await supervisor.waitForAgents([child.id]);
    expect(completions).toHaveLength(1);
    supervisor.setCompletionNotification("main", child.id, true);
    await supervisor.sendInput({ id: child.id, prompt: "again", mode: "queue" });
    await supervisor.waitForAgents([child.id]);
    expect(completions.map((state) => state.run.revision)).toEqual([1, 3]);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    record.runtime.agent.spec.model.stream = () => createStream(createAssistant("slow"), gate);
    await supervisor.sendInput({ id: child.id, prompt: "slow", mode: "queue" });
    await vi.waitFor(() => expect(supervisor.getSnapshot(child.id).availability).toBe("running"));
    const interrupted = supervisor.scope("main").interrupt(child.id);
    release();
    await interrupted;
    expect(completions).toHaveLength(2);
    record.runtime.agent.spec.model.stream = () => createStream(createAssistant("done"));
    await supervisor.sendInput({ id: child.id, prompt: "again", mode: "queue" });
    await supervisor.waitForAgents([child.id]);
    expect(completions).toHaveLength(3);
    record.canDelegate = true;
    const nested = supervisor.spawn(
      createSpawnOptions({ parentId: child.id, launchEpoch: supervisor.prepareSpawn(child.id) }),
    );
    getRecord(supervisor, nested.id).runtime.agent.spec.model.stream = () =>
      createStream(createAssistant("nested"));
    await supervisor.waitForAgents([nested.id]);
    expect(completions).toHaveLength(3);
    expect(() => supervisor.setCompletionNotification("main", nested.id, true)).toThrow();
    expect(() =>
      supervisor.spawn(createSpawnOptions({ parentId: child.id, notifyOnCompletion: true })),
    ).toThrow();
    supervisor.dispose();
  });

  it("reopens saved workers idle from their own conversation", async () => {
    const store = createMemorySubagentStateStore();
    const events = [];
    const options = {
      store,
      mainAgentId: "main",
      onEvent: (event) => events.push(event),
      onCompletion: () => {},
      recordUsage: () => {},
    };
    const supervisor = new AgentSupervisor(options);
    const done = supervisor.spawn(createSpawnOptions());
    getRecord(supervisor, done.id).runtime.agent.spec.model.stream = () =>
      createStream(createAssistant("first answer"));
    await supervisor.waitForAgents([done.id]);
    const saved = [savedWorker(events, done.id)];
    saved.push({ ...saved[0], id: "missing" });
    supervisor.dispose();

    const reopened = new AgentSupervisor(options);
    const launch = createSpawnOptions();
    const agents = {
      ...launch,
      ...launch.agents,
      cwd: "/repo",
      parentPrompt: { shared: "current system", environment: "current context" },
      includeAgentContext: true,
      autoCompactThresholdTokens: 80000,
      defaultAutoCompactThresholdTokens: null,
      modelResolver: () => personas[0].model,
    };
    const { unavailable, modelContextKeys } = await reopened.restore(agents, saved, {
      resolveRestoredModel: agents.modelResolver,
      notifyOnCompletion: true,
    });
    expect(Object.keys(unavailable)).toEqual(["missing"]);
    expect(modelContextKeys[done.id]).toBe(
      getRecord(reopened, done.id).runtime.agent.modelContextKey,
    );
    expect(reopened.read(done.id)).toMatchObject({
      status: "idle",
      reason: "completed",
      notifyOnCompletion: true,
    });
    await expect(reopened.getLastResponse(done.id)).resolves.toBe("first answer");

    const record = getRecord(reopened, done.id);
    expect(record.runtime.agentConfig.prompt).toEqual(saved[0].prompt);
    expect(record.runtime.agentConfig.settings).toEqual(saved[0].settings);
    expect(record.runtime.agentConfig.policy).toEqual(saved[0].policy);
    record.runtime.agent.spec.model.stream = () => createStream(createAssistant("second answer"));
    await reopened.sendInput({ id: done.id, prompt: "continue", mode: "queue" });
    await reopened.waitForAgents([done.id]);
    expect(
      (await reopened.readTranscript(done.id, { type: "read", options: {} })).entries.map(
        (entry) => entry.role,
      ),
    ).toEqual(["user", "assistant", "user", "assistant"]);
    reopened.dispose();
  });

  it("keeps native history readable and other workers runnable when a directory is unavailable", async () => {
    const store = createMemorySubagentStateStore();
    const events = [];
    const options = {
      store,
      mainAgentId: "main",
      onEvent: (event) => events.push(event),
      onCompletion: () => {},
      recordUsage: () => {},
    };
    const supervisor = new AgentSupervisor(options);
    const spawnOptions = createSpawnOptions();
    const elsewhere = supervisor.spawn({
      ...spawnOptions,
      runtimeConfig: { ...spawnOptions.runtimeConfig, workingDirectory: "/elsewhere" },
    });
    getRecord(supervisor, elsewhere.id).runtime.agent.spec.model.stream = () =>
      createStream(createAssistant("done"));
    const nested = supervisor.spawn(createSpawnOptions({ parentId: elsewhere.id }));
    getRecord(supervisor, nested.id).runtime.agent.spec.model.stream = () =>
      createStream(createAssistant("nested reply"));
    await supervisor.waitForIdle();
    const saved = [savedWorker(events, nested.id), savedWorker(events, elsewhere.id)];
    const request = { type: "read", options: {} };
    const original = await supervisor.scope("main").readTranscript(elsewhere.id, request);
    supervisor.dispose();
    const agents = {
      ...spawnOptions,
      ...spawnOptions.agents,
      cwd: "/repo",
      parentPrompt: { shared: "current system", environment: "current context" },
      includeAgentContext: true,
      autoCompactThresholdTokens: 80000,
      defaultAutoCompactThresholdTokens: null,
      modelResolver: () => personas[0].model,
    };
    const reopened = new AgentSupervisor(options);
    const { unavailable } = await reopened.restore(agents, saved, {
      resolveRestoredModel: agents.modelResolver,
      notifyOnCompletion: false,
    });
    expect(Object.keys(unavailable)).toEqual([elsewhere.id]);
    const scope = reopened.scope("main");
    await expect(scope.readTranscript(elsewhere.id, request)).resolves.toEqual(original);
    await expect(scope.getLastResponse(elsewhere.id)).resolves.toBe("done");
    expect(() => scope.sendInput({ id: elsewhere.id, mode: "queue", prompt: "blocked" })).toThrow(
      expect.objectContaining({ code: "unavailable" }),
    );
    getRecord(reopened, nested.id).runtime.agent.spec.model.stream = () =>
      createStream(createAssistant("new answer"));
    await scope.sendInput({ id: nested.id, mode: "queue", prompt: "continue" });
    await reopened.waitForIdle();
    await expect(scope.getLastResponse(nested.id)).resolves.toBe("new answer");
    reopened.dispose();
  });

  it("opens native history only after runtime construction succeeds", () => {
    const openHistory = vi.fn();
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: () => {},
      openHistory,
    });
    const registry = vi.spyOn(ToolCatalog, "createSubagentRegistry").mockImplementationOnce(() => {
      throw new Error("registry unavailable");
    });
    try {
      expect(() => supervisor.spawn(createSpawnOptions())).toThrow();
      expect(openHistory).not.toHaveBeenCalled();
      expect(supervisor.list()).toEqual([]);
    } finally {
      registry.mockRestore();
      supervisor.dispose();
    }
  });

  it("binds the parent's MCP manager without resolving servers from the child workspace", async () => {
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      recordUsage: () => {},
      onEvent: () => {},
    });
    let mcp = { listServers: vi.fn(() => [{ name: "host" }]) };
    try {
      const spawned = supervisor.spawn(
        createSpawnOptions({
          runtimeConfig: {
            ...createSpawnOptions().runtimeConfig,
            workingDirectory: "/repo/alternate",
          },
          config: { mcpServers: { target: { type: "stdio", command: "must-not-run" } } },
          mcp: () => mcp,
        }),
      );

      const { agent } = getRecord(supervisor, spawned.id).runtime;
      agent.spec.model.stream = () => createStream(createAssistant("done"));
      await supervisor.waitForIdle();
      const tool = agent.spec.tools.get("code");
      const listServers = () =>
        tool.execute(
          {
            id: "mcp-call",
            name: "code",
            arguments: {
              timeout: 10_000,
              code: "import * as mcp from '@tau/mcp'; import { printText } from '@tau/core'; printText(JSON.stringify(await mcp.listServers()))",
            },
          },
          {
            agentId: spawned.id,
            turnId: "turn",
            signal: new AbortController().signal,
            emitActivity: async () => {},
          },
        );
      expect(JSON.parse(toolBody(await listServers()))).toEqual([{ name: "host" }]);
      expect(mcp.listServers).toHaveBeenCalledOnce();
      mcp = { listServers: vi.fn(() => [{ name: "reloaded" }]) };
      expect(JSON.parse(toolBody(await listServers()))).toEqual([{ name: "reloaded" }]);
    } finally {
      supervisor.dispose();
    }
  });

  it("keeps attached-client tools on the main agent across child runs", async () => {
    const broker = new ClientToolBroker();
    const sendCall = vi.fn();
    const registration = broker.registerClient({
      tools: [
        {
          name: "prefill_input",
          description: "Prefill input",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
      sendCall,
      sendCancel: vi.fn(),
    });
    registration.attachSession("parent-session");
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      onCompletion: () => {},
      mainAgentId: "main",
      onEvent: () => {},
      recordUsage: () => {},
    });
    const submit = vi
      .spyOn(ModelRuntime.prototype, "streamModel")
      .mockImplementation((_model, context) => {
        expect(context.tools.map((tool) => tool.name)).not.toContain("prefill_input");
        expect(context.tools.map((tool) => tool.name)).not.toContain("spawn_agent");
        return createStream(createAssistant("done"));
      });
    try {
      const main = ToolCatalog.createSessionRegistry({
        notifications: new NotificationInbox(createMemoryInboxStore()),
        backend: createLocalToolExecutionBackend(),
        jobs: new AgentJobRegistry(),
        cwd: "/repo",
        config: {},
        persona: personas[0],
        parentPrompt: { shared: "current system", environment: "current context" },
        includeAgentContext: true,
        autoCompactThresholdTokens: null,
        defaultAutoCompactThresholdTokens: null,
        modelResolver: () => undefined,
        supervisor,
        bashJobs: new BashJobRegistry(),
        codeJobs: new CodeJobRegistry(),
        history: {},
        mcp: () => new McpManager(),
        capabilities: mainAgentCapabilities({ notifications: true, config: {} }),
        clientTools: () => broker.getToolDefinitions("parent-session"),
      });
      expect(main.get("prefill_input")).toBeDefined();
      const outcome = await main.get("code").execute(
        {
          id: "spawn-call",
          name: "spawn_agent",
          arguments: {
            timeout: 10_000,
            code: 'import * as agents from "@tau/agents"; await agents.spawn("do work", { title: "child" });',
          },
        },
        {
          agentId: "parent-agent",
          turnId: "parent-turn",
          signal: new AbortController().signal,
          emitActivity: async () => {},
        },
      );
      expect(outcome.outcome).toBe("succeeded");
      const [child] = supervisor.list();
      await supervisor.waitForAgents([child.id]);
      expect(supervisor.getSnapshot(child.id).run.status).toBe("succeeded");
      expect(
        (await supervisor.sendInput({ mode: "queue", id: child.id, prompt: "follow up" })).status,
      ).toBe("working");
      await supervisor.waitForAgents([child.id]);
      expect(supervisor.getSnapshot(child.id).run.status).toBe("succeeded");
      expect(submit).toHaveBeenCalledTimes(2);
      expect(sendCall).not.toHaveBeenCalled();
    } finally {
      submit.mockRestore();
      registration.unregister();
      supervisor.dispose();
    }
  });

  it("rejects unpublished input without running it on a later submission", async () => {
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: async (event) => {
        if (
          (event.input && pendingUserText(event.input) === "rejected") ||
          event.state.pendingInput?.some((input) => pendingUserText(input) === "rejected")
        )
          throw new Error("save failed");
      },
      recordUsage: () => {},
    });
    try {
      const scoped = supervisor.scope("main");
      await expect(scoped.spawn(createSpawnOptions({ prompt: "rejected" }))).rejects.toThrow();
      expect(supervisor.list()).toEqual([]);
      const { id } = supervisor.spawn(createSpawnOptions());
      const agent = getRecord(supervisor, id).runtime.agent;
      agent.spec.model.stream = vi.fn(() => createStream(createAssistant("done")));
      await supervisor.waitForAgents([id]);
      await expect(scoped.sendInput({ id, mode: "steer", prompt: "rejected" })).rejects.toThrow();
      await supervisor.waitForAgents([id]);
      await scoped.sendInput({ id, mode: "queue", prompt: "accepted" });
      await supervisor.waitForAgents([id]);
      expect(agent.spec.model.stream).toHaveBeenCalledTimes(2);
      expect(agent.rawHistory.filter(({ role }) => role === "user")).toHaveLength(2);
    } finally {
      supervisor.dispose();
    }
  });

  it("releases worker waits even when recovery and reporting its failure both fail", async () => {
    const store = createMemorySubagentStateStore();
    store.recover = vi.fn().mockRejectedValue(new Error("recovery failed"));
    const supervisor = new AgentSupervisor({
      store,
      mainAgentId: "main",
      onEvent: async (event) => {
        if (event.type === "subagent_unavailable") throw new Error("sink closed");
      },
    });
    try {
      const { id } = supervisor.spawn(createSpawnOptions());
      const { runtime } = getRecord(supervisor, id);
      vi.spyOn(runtime, "runTurn").mockRejectedValue(new Error("turn failed"));
      const [worker] = await supervisor.waitForAgents([id]);
      expect(worker).toMatchObject({ status: "idle", reason: "failed" });
      expect(store.recover).toHaveBeenCalledWith(id);
      expect(supervisor.hasRuntime(id)).toBe(false);
      await supervisor.waitForIdle();
    } finally {
      supervisor.dispose();
    }
  });

  it("interrupts a child before its startup event finishes", async () => {
    let releaseSpawn;
    const spawnGate = new Promise((resolve) => {
      releaseSpawn = resolve;
    });
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: async (event) => {
        if (event.type === "subagent_spawned") {
          await spawnGate;
        }
      },
      recordUsage: () => {},
    });
    const spawned = supervisor.spawn(createSpawnOptions());
    const record = getRecord(supervisor, spawned.id);
    const stream = vi.fn(() => createStream(createAssistant("too late")));
    record.runtime.agent.spec.model.stream = stream;

    const interruption = supervisor.interrupt(spawned.id);
    releaseSpawn();

    await expect(interruption).resolves.toMatchObject({
      id: spawned.id,
      status: "idle",
      reason: "interrupted",
    });
    expect(stream).not.toHaveBeenCalled();
  });

  it("settles active waiters when disposal removes a child awaiting its startup event", async () => {
    let releaseSpawn;
    const spawnGate = new Promise((resolve) => {
      releaseSpawn = resolve;
    });
    const events = [];
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: async (event) => {
        events.push(event);
        if (event.type === "subagent_spawned") await spawnGate;
      },
    });
    const spawned = supervisor.spawn(createSpawnOptions());
    const record = getRecord(supervisor, spawned.id);
    const submit = vi.spyOn(record.runtime, "runTurn");
    await vi.waitFor(() => expect(events.length).toBe(1));
    const waiting = expect(supervisor.waitForAgents([spawned.id])).rejects.toMatchObject({
      code: "unknown_agent",
    });

    supervisor.dispose();
    releaseSpawn();

    await waiting;
    expect(submit).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(["subagent_spawned"]);
    expect(supervisor.list()).toEqual([]);
  });

  it("keeps a requested interruption when the child races to natural completion", async () => {
    let markSubmitStarted;
    const submitStarted = new Promise((resolve) => {
      markSubmitStarted = resolve;
    });
    let releaseSubmit;
    const submitGate = new Promise((resolve) => {
      releaseSubmit = resolve;
    });
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: async () => {},
      recordUsage: () => {},
    });
    const spawned = supervisor.spawn(createSpawnOptions());
    const record = getRecord(supervisor, spawned.id);
    record.runtime.agent.runTurn = vi.fn(async () => {
      markSubmitStarted();
      await submitGate;
      return { aborted: false, stopReason: "stop" };
    });
    await submitStarted;

    const interruption = supervisor.interrupt(spawned.id);
    await vi.waitFor(() => expect(record.run.interruptRequested).toBe(true));
    releaseSubmit();

    await expect(interruption).resolves.toMatchObject({
      id: spawned.id,
      status: "idle",
      reason: "interrupted",
    });
    expect(record.run.failure).toMatchObject({ kind: "interrupted" });
  });

  it("waits for finished-event delivery before resolving waiters", async () => {
    let releaseFinished;
    const finishedGate = new Promise((resolve) => {
      releaseFinished = resolve;
    });
    let finishedEventSeen = false;
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: async (event) => {
        if (event.type === "subagent_finished") {
          finishedEventSeen = true;
          await finishedGate;
        }
      },
      recordUsage: () => {},
    });
    const spawned = supervisor.spawn(createSpawnOptions());
    const record = getRecord(supervisor, spawned.id);
    record.runtime.agent.spec.model.stream = vi.fn(() => createStream(createAssistant("done")));

    let settled = false;
    const waiting = supervisor.waitForAgents([spawned.id]).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(finishedEventSeen).toBe(true));
    expect(supervisor.read(spawned.id).status).toBe("working");
    expect(supervisor.getActiveCount()).toBe(1);
    expect(settled).toBe(false);

    releaseFinished();
    await expect(waiting).resolves.toEqual([
      expect.objectContaining({
        id: spawned.id,
        status: "idle",
        reason: "completed",
      }),
    ]);
  });
});

it("isolates main and sibling jobs while retaining child jobs across follow-ups", async () => {
  const jobs = new AgentJobRegistry();
  const supervisor = new AgentSupervisor({
    store: createMemorySubagentStateStore(),
    mainAgentId: "main",
    onEvent: () => {},
  });
  const submit = vi
    .spyOn(ModelRuntime.prototype, "streamModel")
    .mockImplementation(() => createStream(createAssistant("done")));
  const backend = createLocalToolExecutionBackend();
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
  const mainJobs = jobs.create();
  const main = ToolCatalog.createSubagentRegistry({
    backend,
    cwd: "/repo",
    config: {},
    bashJobs: mainJobs.bashJobs,
    codeJobs: mainJobs.codeJobs,
    history: {},
    mcp: () => new McpManager(),
    notifications: new NotificationInbox(createMemoryInboxStore()),
    capabilities: workerCapabilities({ delegation: unavailable("test"), config: {} }),
  });
  const execute = (registry, name, args) =>
    registry.get(name).execute(
      { id: "call", name, arguments: args },
      {
        agentId: "test",
        turnId: "turn",
        signal: new AbortController().signal,
        emitActivity: async () => {},
      },
    );
  try {
    const options = createSpawnOptions({ backend, jobs });
    const source = supervisor.spawn(options);
    await supervisor.waitForAgents([source.id]);
    const copy = await supervisor
      .scope("main")
      .fork(source.id, options, new AbortController().signal);
    expect(await supervisor.getLastResponse(copy.id)).toBe("done");
    const children = [source.id, copy.id];
    const registries = [
      main,
      ...children.map((id) => getRecord(supervisor, id).runtime.agent.spec.tools),
    ];
    for (const [owner, registry] of registries.entries()) {
      for (const kind of ["bash", "code"]) {
        const started = await execute(
          registry,
          kind,
          kind === "bash"
            ? { command: "server", background: true }
            : {
                code: 'import { printText } from "@tau/core"; printText("owned");',
                background: true,
              },
        );
        expect(started.outcome).toBe("succeeded");
        const id = started.content[0].text.match(/job ([^ ]+)/)[1];
        for (const [index, other] of registries.entries()) {
          const listed = await execute(other, `list_${kind}_jobs`, {});
          expect(listed.content[0].text.includes(id)).toBe(index === owner);
          for (const operation of ["read", "stop", "wait"]) {
            if (index === owner && operation !== "read") continue;
            const name =
              operation === "wait" ? `wait_for_${kind}_jobs` : `${operation}_${kind}_job`;
            const args = operation === "wait" ? { ids: [id], timeout: 1 } : { id };
            expect((await execute(other, name, args)).outcome).toBe(
              index === owner ? "succeeded" : "failed",
            );
          }
        }
        if (owner === 1) {
          expect(
            (await supervisor.sendInput({ mode: "queue", id: children[0], prompt: "follow up" }))
              .status,
          ).toBe("working");
          await supervisor.waitForAgents([children[0]]);
          expect(
            (
              await execute(
                getRecord(supervisor, children[0]).runtime.agent.spec.tools,
                `read_${kind}_job`,
                { id },
              )
            ).outcome,
          ).toBe("succeeded");
        }
      }
    }
    supervisor.dispose();
    expect(jobs.hasRunning).toBe(true);
    expect(jobs.agents.size).toBe(3);
    await jobs.dispose();
    await vi.waitFor(() => expect(jobs.agents.size).toBe(1));
    expect(jobs.hasRunning).toBe(false);
    expect(() => jobs.create()).toThrow();
  } finally {
    await jobs.dispose();
    supervisor.dispose();
    submit.mockRestore();
  }
});

describe("worker conversation scheduling", () => {
  it("waits through FIFO queued inputs and retains earlier assistant messages", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: () => {},
      recordUsage: () => {},
    });
    const spawned = supervisor.spawn(createSpawnOptions());
    const record = getRecord(supervisor, spawned.id);
    const answers = ["first", "second", "third"];
    record.runtime.agent.spec.model.stream = vi.fn(() =>
      createStream(createAssistant(answers.shift()), gate),
    );
    await supervisor.sendInput({ id: record.id, prompt: "second input", mode: "queue" });
    await supervisor.sendInput({ id: record.id, prompt: "third input", mode: "queue" });
    expect(supervisor.read(record.id).pending.queue).toBe(2);
    const wait = supervisor.waitForAgents([record.id]);
    release();
    await wait;
    expect(supervisor.read(record.id)).toMatchObject({
      status: "idle",
      reason: "completed",
      pending: { queue: 0, steer: 0 },
    });
    expect(
      (
        await supervisor.readTranscript(record.id, {
          type: "read",
          options: { roles: ["assistant"] },
        })
      ).entries.map((entry) => entry.content[0].text),
    ).toEqual(["first", "second", "third"]);
    supervisor.dispose();
  });

  it("publishes completed blocks and records pending input without waking a failed worker", async () => {
    const store = createMemorySubagentStateStore();
    const stream = Promise.withResolvers();
    const admission = Promise.withResolvers();
    const events = [];
    const supervisor = new AgentSupervisor({
      store,
      mainAgentId: "main",
      onEvent: async (event) => {
        if (event.type === "subagent_event") events.push(event.event);
        if (event.type === "subagent_updated" && event.input) await admission.promise;
      },
      recordUsage: () => {},
    });
    try {
      const { id } = supervisor.spawn(createSpawnOptions());
      const { agent } = getRecord(supervisor, id).runtime;
      agent.spec.model.stream = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {
          const partial = createAssistant("first");
          yield { type: "text_end", contentIndex: 0, content: "first", partial };
          partial.content.push({ type: "text", text: " second", textSignature: "sig" });
          yield { type: "text_end", contentIndex: 1, content: " second", partial };
          await stream.promise;
          throw new Error("provider failed");
        },
      }));
      await vi.waitFor(() =>
        expect(events.at(-1)).toMatchObject({ type: "assistant_text_completed", contentIndex: 1 }),
      );
      const drafts = events.filter(({ type }) => type === "assistant_partial");
      expect(drafts.map(({ snapshot }) => snapshot.text)).toEqual(["first", "first second"]);
      expect(
        events.filter(({ type }) => type === "assistant_text_completed").map(({ block }) => block),
      ).toEqual([
        { type: "text", text: "first" },
        { type: "text", text: " second", textSignature: "sig" },
      ]);
      const sent = supervisor
        .scope("main")
        .sendInput({ id, mode: "queue", prompt: "remember this" });
      expect(supervisor.getSnapshot(id).pendingInput).toBeUndefined();
      stream.resolve();
      await vi.waitFor(() =>
        expect(store.read(id).historyEntries.at(-1).message.role).toBe("assistant"),
      );
      admission.resolve();
      await sent;
      await supervisor.waitForAgents([id]);
      expect(supervisor.read(id)).toMatchObject({
        status: "idle",
        reason: "failed",
        pending: { queue: 0, steer: 0 },
      });
      expect(store.read(id).historyEntries.at(-1)).toMatchObject({
        message: { role: "user" },
      });
      expect(agent.spec.model.stream).toHaveBeenCalledOnce();
    } finally {
      admission.resolve();
      stream.resolve();
      supervisor.dispose();
    }
  });

  it("does not return an earlier turn's answer when a follow-up has no text", async () => {
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: () => {},
      recordUsage: () => {},
    });
    try {
      const spawned = supervisor.spawn(createSpawnOptions());
      const record = getRecord(supervisor, spawned.id);
      const answers = [createAssistant("first answer"), { ...createAssistant(""), content: [] }];
      record.runtime.agent.spec.model.stream = vi.fn(() => createStream(answers.shift()));
      await supervisor.waitForAgents([spawned.id]);
      await expect(supervisor.getLastResponse(spawned.id)).resolves.toBe("first answer");
      await supervisor.sendInput({ id: spawned.id, prompt: "continue", mode: "queue" });
      await expect(supervisor.getLastResponse(spawned.id)).resolves.toBeUndefined();
      await supervisor.waitForAgents([spawned.id]);
      await expect(supervisor.getLastResponse(spawned.id)).resolves.toBeUndefined();
    } finally {
      supervisor.dispose();
    }
  });

  it("cancels a wait independently and clears queued work on nonblocking interruption", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: () => {},
      recordUsage: () => {},
    });
    const spawned = supervisor.spawn(createSpawnOptions());
    const record = getRecord(supervisor, spawned.id);
    record.runtime.agent.spec.model.stream = vi.fn(() =>
      createStream(createAssistant("done"), gate),
    );
    await supervisor.sendInput({ id: record.id, prompt: "queued", mode: "queue" });
    await expect(supervisor.waitForAgents([record.id], AbortSignal.abort())).rejects.toThrow();
    expect(supervisor.read(record.id).status).toBe("working");
    await supervisor.interrupt(record.id, undefined, false);
    expect(supervisor.read(record.id)).toMatchObject({ status: "stopping", pending: { queue: 0 } });
    release();
    await supervisor.waitForAgents([record.id]);
    expect(supervisor.read(record.id)).toMatchObject({ status: "idle", reason: "interrupted" });
    supervisor.dispose();
  });
});

it("cancels a background program's wait without stopping its worker", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const spawned = Promise.withResolvers();
  const supervisor = new AgentSupervisor({
    store: createMemorySubagentStateStore(),
    onCompletion: () => {},
    mainAgentId: "main",
    onEvent: (event) => {
      if (event.type === "subagent_spawned") spawned.resolve(event.state);
    },
    recordUsage: () => {},
  });
  const jobs = new AgentJobRegistry();
  const codeJobs = new CodeJobRegistry();
  const submit = vi
    .spyOn(ModelRuntime.prototype, "streamModel")
    .mockImplementation(() => createStream(createAssistant("done"), gate));
  try {
    const registry = ToolCatalog.createSessionRegistry({
      notifications: new NotificationInbox(createMemoryInboxStore()),
      backend: createLocalToolExecutionBackend(),
      jobs,
      codeJobs,
      bashJobs: new BashJobRegistry(),
      cwd: "/repo",
      config: {},
      persona: personas[0],
      parentPrompt: { shared: "current system", environment: "current context" },
      includeAgentContext: true,
      autoCompactThresholdTokens: null,
      defaultAutoCompactThresholdTokens: null,
      modelResolver: () => undefined,
      supervisor,
      history: {},
      mcp: () => new McpManager(),
      capabilities: mainAgentCapabilities({ notifications: true, config: {} }),
    });
    const tool = registry.get("code");
    const launched = await tool.execute(
      {
        id: "orchestrate",
        name: "code",
        arguments: {
          background: true,
          code: 'import * as agents from "@tau/agents"; import { printText } from "@tau/core"; const worker = await agents.spawn("task", { title: "child" }); await agents.waitUntilIdle(worker.id); printText("done");',
        },
      },
      {
        agentId: "main",
        turnId: "turn",
        signal: new AbortController().signal,
        emitActivity: async () => {},
      },
    );
    expect(launched.outcome).toBe("succeeded");
    const worker = await spawned.promise;
    await codeJobs.dispose();
    expect(supervisor.read(worker.id).status).toBe("working");
    release();
    await supervisor.waitForAgents([worker.id]);
    expect(supervisor.read(worker.id)).toMatchObject({ status: "idle", reason: "completed" });
  } finally {
    release();
    submit.mockRestore();
    supervisor.dispose();
    await codeJobs.dispose();
  }
});

describe("nested supervision", () => {
  function pool() {
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      onEvent: () => {},
      recordUsage: () => {},
    });
    const spawn = (parentId = "main", gate) => {
      const options = createSpawnOptions();
      options.agents = {
        callerId: parentId,
        supervisor,
        backend: options.backend,
        jobs: options.jobs,
        config: options.config,
        persona: personas[0],
        autoCompactThresholdTokens: options.runtimeConfig.settings.autoCompactThresholdTokens,
        defaultAutoCompactThresholdTokens:
          options.runtimeConfig.policy.defaultAutoCompactThresholdTokens,
        modelResolver: () => undefined,
        parentPrompt: options.runtimeConfig.base,
        includeAgentContext: true,
        history: {},
        mcp: options.mcp,
        cwd: options.runtimeConfig.workingDirectory,
      };
      const state = supervisor.spawn({
        ...options,
        parentId,
        notifyOnCompletion: false,
        launchEpoch: supervisor.prepareSpawn(parentId),
      });
      getRecord(supervisor, state.id).runtime.agent.spec.model.stream = () =>
        createStream(createAssistant("done"), gate);
      return state;
    };
    return { supervisor, spawn };
  }

  it("shares transcripts across the session but restricts management to descendants", async () => {
    const { supervisor, spawn } = pool();
    try {
      const a = spawn();
      const b = spawn(a.id);
      const sibling = spawn();
      const scope = supervisor.scope(a.id);
      expect(
        supervisor
          .scope(supervisor.mainAgentId)
          .list()
          .map((agent) => agent.id),
      ).toEqual([a.id, b.id, sibling.id]);
      expect(scope.list()).toMatchObject([{ id: b.id, parentId: a.id, depth: 2 }]);
      expect(scope.read(b.id).depth).toBe(2);
      const prompt = getRecord(supervisor, b.id).runtime.agent.spec.systemPrompt;
      expect(
        prompt.startsWith(
          renderSubagentPrefixPrompt({
            sessionIds: [supervisor.mainAgentId, a.id, b.id],
          }),
        ),
      ).toBe(true);
      expect(prompt).not.toContain(sibling.id);
      expect(prompt.split("<subagent-role>")).toHaveLength(2);
      expect(() => spawn(b.id)).toThrow(expect.objectContaining({ code: "operation_failed" }));
      // A leaf keeps the same tools, and delegation calls fail instead.
      supervisor
        .transcript("main")
        .update([
          { id: "request", message: { role: "user", content: "original task", timestamp: 1 } },
        ]);
      const leafTools = getRecord(supervisor, b.id).runtime.agent.spec.tools;
      const leafContext = {
        agentId: b.id,
        turnId: "turn",
        signal: new AbortController().signal,
        emitActivity: async () => {},
      };
      const waited = await leafTools
        .get("wait_for_agents")
        .execute({ id: "wait", name: "wait_for_agents", arguments: { ids: [a.id] } }, leafContext);
      expect(waited.outcome).toBe("blocked");
      await supervisor.waitForIdle();
      const listed = await leafTools.get("code").execute(
        {
          id: "list",
          name: "code",
          arguments: {
            timeout: 10_000,
            code: `import { list } from "@tau/agents";
              import { printText } from "@tau/core";
              import { read, tree } from "@tau/transcript";
              const root = await tree();
              const result = [root, (await read()).entries.at(-1).id];
              for (const agentId of [root.agentId, "${a.id}", "${sibling.id}"]) {
                result.push((await read({ agentId })).entries.at(-1).id);
              }
              try { await list(); } catch (error) { result.push(error.code); }
              printText(JSON.stringify(result));`,
          },
        },
        leafContext,
      );
      expect(JSON.parse(toolBody(listed))).toEqual([
        {
          agentId: "main",
          title: "Main agent",
          isSelf: false,
          children: [
            {
              agentId: a.id,
              title: a.title,
              isSelf: false,
              children: [{ agentId: b.id, title: b.title, isSelf: true, children: [] }],
            },
            { agentId: sibling.id, title: sibling.title, isSelf: false, children: [] },
          ],
        },
        supervisor.transcript(b.id).entries().at(-1).id,
        "request",
        supervisor.transcript(a.id).entries().at(-1).id,
        supervisor.transcript(sibling.id).entries().at(-1).id,
        "unavailable",
      ]);
      for (const id of [a.id, sibling.id, "main"]) {
        for (const call of [
          () => scope.read(id),
          () => scope.fork(id, createSpawnOptions(), leafContext.signal),
          () => scope.getSnapshot(id),
          () => scope.getLastResponse(id),
          () => scope.sendInput({ id, mode: "queue", prompt: "no" }),
          () => scope.waitForAgents([id]),
          () => scope.interrupt(id),
        ]) {
          expect(call).toThrow(expect.objectContaining({ code: "unknown_agent" }));
        }
      }
      const { api } = createTranscriptPackage(scope, { availability: AVAILABLE });
      const target = { agentId: b.id };
      const own = await api.read([], leafContext);
      const child = await api.read([target], leafContext);
      expect(own.entries).toEqual(supervisor.transcript(a.id).entries());
      expect(child.entries).toEqual(supervisor.transcript(b.id).entries());
      const answer = child.entries.at(-1);
      await expect(api.get([answer.id, target], leafContext)).resolves.toEqual(answer);
      await expect(api.readContent([answer.id, target], leafContext)).resolves.toEqual(
        answer.content,
      );
      await expect(api.readText([answer.id, target], leafContext)).resolves.toBe("done");
      for (const agentId of [a.id, sibling.id, "main"]) {
        const page = await api.read([{ agentId }], leafContext);
        expect(page.entries).toEqual(supervisor.transcript(agentId).entries());
      }
      const agentId = "another-session";
      await expect(api.read([{ agentId }], leafContext)).rejects.toMatchObject({
        code: "unknown_agent",
      });
      await expect(api.search(["task", { agentId }], leafContext)).rejects.toMatchObject({
        code: "unknown_agent",
      });
      for (const method of [api.get, api.readContent, api.readText]) {
        await expect(method([answer.id, { agentId }], leafContext)).rejects.toMatchObject({
          code: "unknown_agent",
        });
      }
    } finally {
      supervisor.dispose();
    }
  });

  it("keeps single-agent interruption separate from subtree interruption and fences in-flight launches", async () => {
    const { supervisor, spawn } = pool();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const a = spawn();
      await supervisor.waitForAgents([a.id]);
      const b = spawn(a.id, gate);
      await vi.waitFor(() =>
        expect(getRecord(supervisor, b.id).runtime.agent.status).toBe("running"),
      );
      await supervisor.interrupt(a.id);
      expect(supervisor.read(b.id).status).toBe("working");
      const fork = () =>
        supervisor.scope(a.id).fork(b.id, createSpawnOptions(), new AbortController().signal);
      await expect(fork()).rejects.toMatchObject({ code: "operation_failed" });
      const epoch = supervisor.scope(a.id).prepareSpawn();
      await supervisor.interrupt(a.id, undefined, false, "subtree");
      expect(supervisor.read(b.id).status).toBe("stopping");
      expect(() => spawn(a.id)).toThrow(expect.objectContaining({ code: "operation_failed" }));
      expect(() => supervisor.sendInput({ id: a.id, mode: "queue", prompt: "retry" })).toThrow();
      release();
      await supervisor.interrupt(a.id, undefined, true, "subtree");
      expect(supervisor.read(b.id)).toMatchObject({ status: "idle", reason: "interrupted" });
      const copy = await fork();
      expect(copy).toMatchObject({
        parentId: a.id,
        depth: 2,
        status: "idle",
        reason: "interrupted",
      });
      const identity = getRecord(supervisor, copy.id).runtime.agentConfig.prompt.identity;
      expect(identity).toBe(renderSubagentPrefixPrompt({ sessionIds: ["main", a.id, copy.id] }));
      expect(() =>
        supervisor.scope(a.id).spawn({ ...createSpawnOptions(), launchEpoch: epoch }),
      ).toThrow();
      await supervisor.sendInput({ id: a.id, mode: "queue", prompt: "retry" });
      await supervisor.waitForAgents([a.id]);
      expect(spawn(a.id).depth).toBe(2);
    } finally {
      release();
      supervisor.dispose();
    }
  });

  it("rejects pending and new root launches after disposal", () => {
    const { supervisor } = pool();
    const scope = supervisor.scope(supervisor.mainAgentId);
    const epoch = scope.prepareSpawn();
    supervisor.dispose();
    expect(() => scope.spawn({ ...createSpawnOptions(), launchEpoch: epoch })).toThrow(
      expect.objectContaining({ code: "operation_failed" }),
    );
    expect(() => scope.prepareSpawn()).toThrow(
      expect.objectContaining({ code: "operation_failed" }),
    );
  });

  it("shares admission across levels, including follow-up turns", async () => {
    const { supervisor, spawn } = pool();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const idle = spawn();
      await supervisor.waitForAgents([idle.id]);
      const parent = spawn("main", gate);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () => Promise.resolve().then(() => spawn(parent.id, gate))),
      );
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(15);
      expect(supervisor.scope(parent.id).getCapacity()).toEqual({ running: 16, limit: 16 });
      expect(() => supervisor.sendInput({ id: idle.id, mode: "queue", prompt: "more" })).toThrow(
        expect.objectContaining({ code: "operation_failed" }),
      );
      release();
      await Promise.all(supervisor.list().map(({ id }) => supervisor.waitForAgents([id])));
      expect(
        (await supervisor.sendInput({ id: idle.id, mode: "queue", prompt: "more" })).status,
      ).toBe("working");
    } finally {
      release();
      supervisor.dispose();
    }
  });
});
