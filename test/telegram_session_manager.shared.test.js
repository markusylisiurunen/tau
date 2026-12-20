import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createScopedTelegramSessionManager,
  createTelegramSessionManager,
  DEFAULT_TELEGRAM_SYSTEM_MESSAGE,
} from "../dist/core/telegram/session_manager.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import {
  buildToolRunPresentation,
  TOOL_UI_FACET_VERSION,
} from "../dist/core/tools/presentation.js";
import {
  applySessionBatch,
  mainAgent,
  SESSION_PROTOCOL_VERSION,
} from "../dist/protocol/session_protocol.js";
import { TauSessionProtocolResponseError } from "../dist/transport/errors.js";
import {
  createProtocolConfig,
  createProtocolSnapshot,
} from "./helpers/session_protocol_fixtures.js";

function telegramUserText(text, ...configuredSystemMessages) {
  const configuredText =
    configuredSystemMessages.length > 0
      ? `<system>${configuredSystemMessages.join("\n")}</system>\n`
      : "";
  return `<system>${DEFAULT_TELEGRAM_SYSTEM_MESSAGE}</system>\n${configuredText}${text}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function createClientHarness() {
  let eventListener;
  let nextId = 1;
  function publish(state) {
    const previous = session.state;
    session.state = state;
    eventListener?.(state, { previous, type: "resync" });
  }
  function apply(...updates) {
    const previous = session.state;
    const events = updates.map((event) => ({
      agentId: session.id,
      timestamp: previous.revision,
      ...event,
    }));
    session.state = applySessionBatch(previous, {
      fromRevision: previous.revision,
      toRevision: previous.revision + 1,
      events,
    });
    eventListener?.(session.state, { previous, type: "events", events });
  }
  function finish(reason = { status: "completed" }) {
    apply({ type: "agent.idle", reason });
  }
  function reply({ id: messageId, message }, agentId = session.id) {
    const { content, ...metadata } = message;
    if (!session.state.agents[agentId].draft)
      apply({ type: "assistant.started", agentId, messageId });
    apply({ type: "assistant.completed", agentId, messageId, content, metadata });
  }
  function toolActivity(id, events) {
    const state = structuredClone(session.state);
    state.revision++;
    mainAgent(state).facets[id] = {
      id,
      subject: { type: "tool", id },
      kind: "tau.tool-ui-events",
      version: TOOL_UI_FACET_VERSION,
      data: { events },
    };
    publish(state);
  }
  const session = {
    id: "session-1",
    send: vi.fn(async (text, { mode = "steer", clientKey }) => {
      const messageId = `host-message-${nextId++}`;
      const start = mode !== "record" && mainAgent(session.state).lifecycle === "idle";
      apply(
        { type: "input.accepted", messageId, mode, content: [{ type: "text", text }], clientKey },
        ...(start ? [{ type: "agent.started" }] : []),
        { type: "input.recorded", messageId },
      );
      return { messageId };
    }),
    resolvePrompt: vi.fn(async (promptId) => ({ promptId, text: "Saved prompt body" })),
    interrupt: vi.fn(async () => ({ interrupted: true, cancelled: [] })),
    setPersona: vi.fn(async () => ({ revision: 2 })),
    setReasoning: vi.fn(async (reasoning) => ({
      revision: 2,
      settings: { personaId: "default", reasoning },
    })),
    exec: vi.fn(async () => ({
      output: "",
      stdout: "",
      stderr: "",
      exitCode: 0,
      truncated: false,
    })),
    state: createProtocolSnapshot({
      sessionId: "session-1",
      revision: 1,
      executionEnvironment: { kind: "local", cwd: "/tmp/ws/demo", home: "/home/user" },
    }),
    unobserve: vi.fn(async () => ({ unobserved: true })),
    subscribe: vi.fn((listener) => {
      eventListener = listener;
      listener(session.state, null);
      return () => {
        if (eventListener === listener) {
          eventListener = undefined;
        }
      };
    }),
  };

  const client = {
    ready: {
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      protocolVersion: SESSION_PROTOCOL_VERSION,
      methods: [],
    },
    sessions: {
      create: vi.fn(async () => session),
      observe: vi.fn(async () => session),
      list: vi.fn(async () => [{ sessionId: "session-1", lifecycle: "idle" }]),
    },
    close: vi.fn(async () => {}),
  };

  return {
    client,
    session,
    finish,
    publish,
    apply,
    reply,
    toolActivity,
  };
}

function createAssistantProtocolMessage(id, content, stopReason = "stop") {
  return {
    id,
    message: {
      role: "assistant",
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      content,
      timestamp: 0,
    },
  };
}

function createDemoSessionManager(clientHarness, options = {}) {
  return createTelegramSessionManager({
    projects: {
      demo: {
        repo: "git@example.com:demo.git",
      },
    },
    prepareWorkspace: vi.fn(async () => ({
      workspacePath: "/tmp/ws/demo",
      sessionCwd: "/tmp/ws/demo",
      provisionTargets: [],
    })),
    createClient: vi.fn(async () => clientHarness.client),
    ...options,
  });
}

async function startRunningSession(manager) {
  const created = await manager.createSession({ projectId: "demo" });
  await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

  const sendPromise = manager.sendMessage(created.id, "run tasks");
  await waitFor(() => manager.getSession(created.id)?.state === "running");

  return { created, sendPromise };
}

function assistantProgressTexts(events) {
  return events
    .filter(
      (event) => event.type === "session-progress" && event.progress.type === "assistant-message",
    )
    .map((event) => event.progress.text);
}

describe("telegram session manager", () => {
  it("stages attachments through the owning session in bounded chunks and rejects other owners", async () => {
    const root = await mkdtemp(join(tmpdir(), "tau-attachment-target-"));
    const backend = createLocalToolExecutionBackend();
    const harness = createClientHarness();
    harness.session.exec.mockImplementation((command, options) =>
      backend.runBash(command, { ...options, cwd: root, env: { TMPDIR: root } }),
    );
    const manager = createDemoSessionManager(harness);
    const created = await manager.createSession({ projectId: "demo", ownerId: "owner" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
    const signal = new AbortController().signal;
    try {
      const otherOwner = createScopedTelegramSessionManager({
        sessionManager: manager,
        ownerId: "other",
        allowedProjectIds: ["demo"],
      });
      await expect(
        otherOwner.storeAttachment(created.id, "file", Buffer.from("data"), signal),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(harness.session.exec).not.toHaveBeenCalled();
      const owner = createScopedTelegramSessionManager({
        sessionManager: manager,
        ownerId: "owner",
        allowedProjectIds: ["demo"],
      });
      const data = Buffer.alloc(20 * 1024 * 1024, 42);
      const path = await owner.storeAttachment(created.id, "report.pdf", data, signal);
      expect(
        (await realpath(path)).startsWith(join(await realpath(root), "tau-telegram-attachment-")),
      ).toBe(true);
      expect((await readFile(path)).equals(data)).toBe(true);
      expect(harness.session.exec).toHaveBeenCalledTimes(4);
      for (const [, options] of harness.session.exec.mock.calls) {
        if (options.stdin) expect(options.stdin.length).toBeLessThanOrEqual(8_000_000);
        expect(options.signal).toBe(signal);
      }
      const second = await owner.storeAttachment(
        created.id,
        "report.pdf",
        Buffer.from("second"),
        signal,
      );
      expect(second).not.toBe(path);
      expect((await readFile(path)).equals(data)).toBe(true);
      const empty = await owner.storeAttachment(created.id, "empty.csv", Buffer.alloc(0), signal);
      expect((await readFile(empty)).length).toBe(0);
      await expect(
        owner.storeAttachment(created.id, "../escape", Buffer.from("bad"), signal),
      ).rejects.toThrow("failed to create attachment");
    } finally {
      await manager.close();
      await backend.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans up partial attachment uploads on cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "tau-attachment-cancel-"));
    const backend = createLocalToolExecutionBackend();
    const harness = createClientHarness();
    const controller = new AbortController();
    harness.session.exec.mockImplementation(async (command, options) => {
      const result = await backend.runBash(command, {
        ...options,
        cwd: root,
        env: { TMPDIR: root },
      });
      if (options.stdin) controller.abort(new Error("cancelled"));
      return result;
    });
    const manager = createDemoSessionManager(harness);
    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
    try {
      await expect(
        manager.storeAttachment(
          created.id,
          "video.mp4",
          Buffer.alloc(8_000_001),
          controller.signal,
        ),
      ).rejects.toThrow("cancelled");
      expect(await readdir(root)).toEqual([]);
      expect(harness.session.exec).toHaveBeenCalledTimes(3);
      expect(harness.session.exec.mock.calls[2][1].signal).toBeUndefined();
    } finally {
      await manager.close();
      await backend.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the owner's environment for preparation and session execution", async () => {
    const harness = createClientHarness();
    const env = { GH_CONFIG_DIR: "/bot/gh", GH_TOKEN: "" };
    const environmentForOwner = vi.fn(() => env);
    const prepareWorkspace = vi.fn(async () => ({
      workspacePath: "/tmp/ws/demo",
      sessionCwd: "/tmp/ws/demo",
      provisionTargets: [],
    }));
    const manager = createDemoSessionManager(harness, { environmentForOwner, prepareWorkspace });
    try {
      const created = await manager.createSession({
        projectId: "demo",
        ownerId: "telegram:bot:chat:123",
      });
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      expect(environmentForOwner).toHaveBeenCalledWith("telegram:bot:chat:123");
      expect(prepareWorkspace).toHaveBeenCalledWith(expect.objectContaining({ env }));
      expect(harness.client.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          executionEnvironment: { kind: "local", cwd: "/tmp/ws/demo", env },
        }),
      );
    } finally {
      await manager.close();
    }
  });

  it.each([
    [{ GH_CONFIG_DIR: "/old/gh" }, { GH_CONFIG_DIR: "/bot/gh" }, "failed"],
    [{ A: "one", B: "two" }, { B: "two", A: "one" }, "waiting-input"],
  ])("checks the saved environment on recovery (%j → %j)", async (saved, configured, state) => {
    const root = await mkdtemp(join(tmpdir(), "tau-telegram-env-"));
    const directory = join(root, "workspace");
    await mkdir(directory);
    await writeFile(join(directory, "work.txt"), "unfinished");
    const persistencePath = join(root, "sessions.json");
    await writeFile(
      persistencePath,
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: "active",
            projectId: "demo",
            ownerId: "telegram:bot:chat:123",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            tauSessionId: "session-1",
          },
        ],
      }),
    );
    const harness = createClientHarness();
    harness.publish(
      createProtocolSnapshot({
        sessionId: "session-1",
        executionEnvironment: {
          kind: "local",
          cwd: directory,
          home: root,
          ...(saved ? { env: saved } : {}),
        },
      }),
    );
    const prepareWorkspace = vi.fn();
    const manager = createDemoSessionManager(harness, {
      projects: { demo: { directory } },
      workspaceRoot: join(root, "managed"),
      persistencePath,
      environmentForOwner: () => configured,
      prepareWorkspace,
    });
    try {
      await manager.initialize();
      expect(manager.getSession("active").state).toBe(state);
      expect(prepareWorkspace).not.toHaveBeenCalled();
      expect(harness.client.sessions.create).not.toHaveBeenCalled();
      if (state === "failed") {
        await expect(manager.sendMessage("active", "do work")).rejects.toThrow();
        expect(harness.session.send).not.toHaveBeenCalled();
        expect(harness.client.close).toHaveBeenCalled();
      }
      expect(await readFile(join(directory, "work.txt"), "utf8")).toBe("unfinished");
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("starts repository provisioning without blocking readiness", async () => {
    const clientHarness = createClientHarness();
    const provisionDeferred = deferred();
    clientHarness.session.exec.mockImplementation(async () => {
      await provisionDeferred.promise;
      return { output: "", stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const manager = createDemoSessionManager(clientHarness, {
      prepareWorkspace: vi.fn(async () => ({
        workspacePath: "/tmp/ws/demo",
        sessionCwd: "/tmp/ws/demo/packages/core",
        provisionTargets: [
          {
            projectId: "demo",
            repositoryRoot: "/tmp/ws/demo",
            cwd: "/tmp/ws/demo/packages/core",
          },
        ],
      })),
    });

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
    await waitFor(() => clientHarness.session.exec.mock.calls.length === 1);

    expect(clientHarness.session.exec).toHaveBeenCalledWith(
      expect.stringContaining("/tmp/ws/demo/.tau/scripts/provision"),
      { cwd: "/tmp/ws/demo/packages/core" },
    );
    const provisionCommand = clientHarness.session.exec.mock.calls[0][0];
    expect(provisionCommand).toContain('dd if="$provision_path" bs=2 count=1');
    expect(provisionCommand).toContain(".tau/scripts/provision must start with a shebang");

    provisionDeferred.resolve();
    await manager.closeSession(created.id);
  });

  it("restarts provisioning when a turn interrupt cancels its exec", async () => {
    const clientHarness = createClientHarness();
    const firstProvision = deferred();
    clientHarness.session.exec
      .mockImplementationOnce(async () => await firstProvision.promise)
      .mockResolvedValue({
        output: "",
        stdout: "",
        stderr: "",
        exitCode: 0,
        truncated: false,
      });
    clientHarness.session.interrupt = vi.fn(async () => {
      firstProvision.reject(
        new TauSessionProtocolResponseError({
          requestId: "provision-1",
          error: { code: "cancelled", message: "execution command was cancelled" },
        }),
      );
      clientHarness.finish({ status: "interrupted" });
      return { interrupted: true, cancelled: [] };
    });

    const manager = createDemoSessionManager(clientHarness, {
      prepareWorkspace: vi.fn(async () => ({
        workspacePath: "/tmp/ws/demo",
        sessionCwd: "/tmp/ws/demo",
        provisionTargets: [
          {
            projectId: "demo",
            repositoryRoot: "/tmp/ws/demo",
            cwd: "/tmp/ws/demo",
          },
        ],
      })),
    });

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => clientHarness.session.exec.mock.calls.length === 1);
    await manager.sendMessage(created.id, "run");
    await waitFor(() => manager.getSession(created.id)?.state === "running");

    await manager.interruptSession(created.id);
    await waitFor(() => clientHarness.session.exec.mock.calls.length === 2);

    expect(manager.getProvisionFailures(created.id)).toEqual([]);
    expect(manager.getLogs(created.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "workspace provision restarting after session interrupt",
        }),
      ]),
    );
    await manager.closeSession(created.id);
  });

  it("reports provision failures while keeping the session usable", async () => {
    const clientHarness = createClientHarness();
    clientHarness.session.exec.mockResolvedValue({
      output: "dependencies failed",
      stdout: "",
      stderr: "dependencies failed",
      exitCode: 17,
      truncated: false,
    });
    const manager = createDemoSessionManager(clientHarness, {
      prepareWorkspace: vi.fn(async () => ({
        workspacePath: "/tmp/ws/demo",
        sessionCwd: "/tmp/ws/demo",
        provisionTargets: [
          {
            projectId: "demo",
            repositoryRoot: "/tmp/ws/demo",
            cwd: "/tmp/ws/demo",
          },
        ],
      })),
    });
    const events = [];
    manager.onEvent((event) => events.push(event));

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => events.some((event) => event.type === "session-provision-failed"));

    const failure = {
      type: "session-provision-failed",
      sessionId: created.id,
      projectId: "demo",
      targetProjectId: "demo",
      diagnostic: "provision exited with code 17\ndependencies failed",
    };
    expect(events).toContainEqual(failure);
    expect(manager.getProvisionFailures(created.id)).toEqual([failure]);
    expect(manager.getSession(created.id)?.state).toBe("waiting-input");
    await manager.closeSession(created.id);
  });

  it("accepts steering without finishing work or speaking a stale answer on failure", async () => {
    const harness = createClientHarness();
    const manager = createDemoSessionManager(harness);
    const events = [];
    manager.onEvent((event) => events.push(event));
    const { created } = await startRunningSession(manager);
    await manager.sendMessage(created.id, "steer it", { mode: "steer" });
    await waitFor(() => harness.session.send.mock.calls.length === 2);
    expect(harness.session.send).toHaveBeenLastCalledWith(telegramUserText("steer it"), {
      clientKey: expect.stringMatching(/^telegram-input-/),
    });
    expect(manager.getSession(created.id)?.state).toBe("running");
    harness.reply(
      createAssistantProtocolMessage("assistant-stale", [{ type: "text", text: "earlier answer" }]),
    );
    harness.finish({ status: "failed", message: "OpenAI is unavailable" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
    expect(assistantProgressTexts(events)).toEqual(["earlier answer"]);
    expect(events.filter((event) => event.type === "session-response-completed")).toEqual([]);
    expect(events.filter((event) => event.type === "session-turn-failed")).toHaveLength(1);
    await manager.close();
  });

  it("keeps an unavailable agent readable and rejects input before creating a Telegram turn", async () => {
    const harness = createClientHarness();
    const manager = createDemoSessionManager(harness);
    try {
      const created = await manager.createSession({ projectId: "demo" });
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      harness.apply({ type: "agent.availabilityChanged", reason: "missing model" });
      expect(manager.getSessionSnapshot(created.id)).toBe(harness.session.state);
      await expect(manager.sendMessage(created.id, "task")).rejects.toMatchObject({
        code: "not_ready",
      });
      expect(harness.session.send).not.toHaveBeenCalled();
      expect(manager.getSession(created.id)?.state).toBe("waiting-input");
      expect(manager.getPendingTurnNotifications(created.id)).toEqual([]);
    } finally {
      await manager.close();
    }
  });

  it("ends a running Telegram session if the agent becomes unavailable before send returns", async () => {
    const harness = createClientHarness();
    const manager = createDemoSessionManager(harness);
    const events = [];
    manager.onEvent((event) => events.push(event));
    const send = harness.session.send.getMockImplementation();
    harness.session.send.mockImplementationOnce(async (...args) => {
      const accepted = await send(...args);
      harness.reply(createAssistantProtocolMessage("reply", [{ type: "text", text: "done" }]));
      harness.apply({ type: "agent.availabilityChanged", reason: "write failed" });
      return accepted;
    });
    try {
      const { id } = await manager.createSession({ projectId: "demo" });
      await waitFor(() => manager.getSession(id)?.state === "waiting-input");
      await manager.sendMessage(id, "task");
      await waitFor(() => harness.client.close.mock.calls.length > 0);
      expect(manager.getSession(id)).toMatchObject({ state: "failed", error: "write failed" });
      expect(events.some((event) => event.type === "session-response-completed")).toBe(false);
      expect(manager.getPendingTurnNotifications(id)).toEqual([]);
    } finally {
      await manager.close();
    }
  });

  it("records a saved prompt while idle without starting work", async () => {
    const harness = createClientHarness();
    const manager = createDemoSessionManager(harness);
    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
    await manager.recordPrompt(created.id, "prompt-1");
    expect(harness.session.send).toHaveBeenCalledExactlyOnceWith("Saved prompt body", {
      mode: "record",
    });
    expect(manager.getSession(created.id)?.state).toBe("waiting-input");
    await manager.close();
  });

  it("guards a pending send without announcing a run when the host rejects it", async () => {
    const harness = createClientHarness();
    const send = deferred();
    harness.session.send.mockReturnValueOnce(send.promise);
    const manager = createDemoSessionManager(harness);
    const { id } = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(id)?.state === "waiting-input");
    const events = [];
    manager.onEvent((event) => events.push(event));
    try {
      expect(await manager.sendMessage(id, "first")).toMatchObject({
        state: "waiting-input",
        sending: true,
      });
      await expect(manager.sendMessage(id, "second")).rejects.toMatchObject({ code: "busy" });
      expect(await manager.closeInactiveSessions()).toEqual([]);
      const interrupt = manager.interruptSession(id);
      send.reject(new Error("submission rejected"));
      expect(await interrupt).toMatchObject({
        interrupted: false,
        session: { state: "waiting-input", sending: false },
      });
      expect(harness.session.interrupt).not.toHaveBeenCalled();
      expect(harness.session.send).toHaveBeenCalledTimes(1);
      expect(events.filter((event) => event.type === "session-state-changed")).toEqual([]);
      expect(events.filter((event) => event.type === "session-turn-rejected")).toHaveLength(1);
    } finally {
      send.resolve();
      await manager.close();
    }
  });

  it("delivers independent replies even if a pending send is rejected", async () => {
    const harness = createClientHarness();
    const send = deferred();
    harness.session.send.mockReturnValueOnce(send.promise);
    const manager = createDemoSessionManager(harness);
    const { id } = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(id)?.state === "waiting-input");
    const events = [];
    manager.onEvent((event) => events.push(event));
    const responses = () => events.filter((event) => event.type === "session-response-completed");
    try {
      await manager.sendMessage(id, "delayed");
      harness.apply({ type: "agent.started" });
      harness.reply(createAssistantProtocolMessage("first", [{ type: "text", text: "one" }]));
      harness.finish();
      expect(manager.getSession(id)).toMatchObject({ state: "waiting-input", sending: true });
      expect(responses().map((event) => event.messageId)).toEqual(["first"]);

      await manager.sendMessage(id, "next", { mode: "auto" });
      harness.reply(createAssistantProtocolMessage("second", [{ type: "text", text: "two" }]));
      send.reject(new Error("submission rejected"));
      await waitFor(() => !manager.getSession(id).sending);
      expect(manager.getSession(id).state).toBe("running");
      expect(events.filter((event) => event.type === "session-turn-rejected")).toHaveLength(1);
      harness.finish();
      expect(responses().map((event) => event.messageId)).toEqual(["first", "second"]);
    } finally {
      send.resolve();
      await manager.close();
    }
  });

  it("keeps a provider-failed turn recoverable and accepts the next message", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-turn-failure-"));
    const workspacePath = join(tempRoot, "workspaces", "demo", "session");
    const persistencePath = join(tempRoot, "sessions.json");
    await mkdir(workspacePath, { recursive: true });

    const clientHarness = createClientHarness();
    const ack = deferred();
    const send = clientHarness.session.send.getMockImplementation();
    clientHarness.session.send.mockImplementationOnce(async (...args) => {
      const accepted = await send(...args);
      await ack.promise;
      return accepted;
    });
    const manager = createDemoSessionManager(clientHarness, {
      persistencePath,
      prepareWorkspace: vi.fn(async () => ({
        workspacePath,
        sessionCwd: workspacePath,
        provisionTargets: [],
      })),
    });
    const events = [];
    manager.onEvent((event) => events.push(event));
    let recoveredManager;

    try {
      const created = await manager.createSession({ projectId: "demo" });
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

      await manager.sendMessage(created.id, "first");
      await waitFor(() => clientHarness.session.send.mock.calls.length === 1);
      clientHarness.finish({ status: "failed", message: "OpenAI is unavailable" });
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      await waitFor(() => events.some((event) => event.type === "session-turn-failed"));

      expect(manager.getSession(created.id)?.error).toBeUndefined();
      expect(clientHarness.client.close).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session-turn-failed",
          sessionId: created.id,
          failure: {
            status: "failed",
            stopReason: "error",
            errorMessage: "OpenAI is unavailable",
          },
        }),
      );

      const pending = JSON.parse(await readFile(persistencePath, "utf8")).sessions[0];
      expect(pending.activeTurnIds).toEqual([]);
      expect(pending.pendingTurnNotifications).toMatchObject([{ kind: "failed" }]);
      ack.resolve();
      await waitFor(() => !manager.getSession(created.id).sending);
      await manager.sendMessage(created.id, "second");
      await waitFor(() => clientHarness.session.send.mock.calls.length === 2);
      clientHarness.finish();
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      await manager.close();

      const storedState = JSON.parse(await readFile(persistencePath, "utf8"));
      expect(storedState.sessions).toEqual([
        expect.objectContaining({ id: created.id, tauSessionId: "session-1" }),
      ]);

      const recoveredClientHarness = createClientHarness();
      recoveredManager = createDemoSessionManager(recoveredClientHarness, {
        persistencePath,
        prepareWorkspace: vi.fn(async () => ({
          workspacePath,
          sessionCwd: workspacePath,
          provisionTargets: [],
        })),
      });
      await recoveredManager.initialize();

      expect(recoveredManager.getSession(created.id)?.state).toBe("waiting-input");
      expect(recoveredClientHarness.client.sessions.observe).toHaveBeenCalledWith("session-1");
    } finally {
      ack.resolve();
      await recoveredManager?.close();
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.each(["running", "idle"])(
    "recovers lost acceptance while %s without sending twice",
    async (lifecycle) => {
      const clientHarness = createClientHarness();
      clientHarness.session.send = vi.fn(async (_text, options) => {
        clientHarness.publish(
          createProtocolSnapshot({
            sessionId: "session-1",
            revision: 3,
            lifecycle,
            idleReason:
              lifecycle === "idle" ? { status: "failed", message: "provider unavailable" } : null,
            clientKeys: { [options.clientKey]: "host-id" },
          }),
        );
        throw new Error("transport disconnected before the response");
      });
      const manager = createDemoSessionManager(clientHarness);
      const events = [];
      manager.onEvent((event) => events.push(event));
      const created = await manager.createSession({ projectId: "demo" });
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      await manager.sendMessage(created.id, "run tasks");
      await waitFor(() => !manager.getSession(created.id).sending);
      if (lifecycle === "running") {
        expect(manager.getSession(created.id)?.state).toBe("running");
        expect((await manager.interruptSession(created.id)).interrupted).toBe(true);
        clientHarness.finish({ status: "failed", message: "provider unavailable" });
      }
      await waitFor(() => events.some((event) => event.type === "session-turn-failed"));
      expect(clientHarness.session.send).toHaveBeenCalledTimes(1);
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      expect(manager.getSession(created.id)?.error).toBeUndefined();
      expect(clientHarness.client.close).not.toHaveBeenCalled();
      await manager.close();
    },
  );

  it("waits for a pending send before interrupting the observed run", async () => {
    const clientHarness = createClientHarness();
    const ready = deferred();
    const send = clientHarness.session.send.getMockImplementation();
    clientHarness.session.send.mockImplementationOnce(async (...args) => {
      await ready.promise;
      return send(...args);
    });
    clientHarness.session.interrupt = vi.fn(async () => {
      clientHarness.finish({ status: "interrupted" });
      return { interrupted: true, cancelled: [] };
    });

    const manager = createDemoSessionManager(clientHarness);

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

    await manager.sendMessage(created.id, "run");
    const interruption = manager.interruptSession(created.id);
    ready.resolve();
    const result = await interruption;
    expect(result.interrupted).toBe(true);
    expect(result.session.id).toBe(created.id);

    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

    expect(clientHarness.session.interrupt).toHaveBeenCalledTimes(1);
    expect(clientHarness.session.unobserve).toHaveBeenCalledTimes(0);
    expect(clientHarness.client.close).toHaveBeenCalledTimes(0);

    const logs = manager.getLogs(created.id) ?? [];
    expect(logs.some((entry) => entry.message === "interrupt requested")).toBe(true);
  });

  it("falls back to computed workspace path when closed during preparation", async () => {
    const workspaceDeferred = deferred();
    const clientHarness = createClientHarness();
    const cleanupWorkspacePath = vi.fn(async () => {});

    const manager = createDemoSessionManager(clientHarness, {
      projects: {
        demo: {
          repo: "git@example.com:demo.git",
        },
      },
      workspaceRoot: "/tmp/global-root",
      prepareWorkspace: vi.fn(async ({ sessionId, projectId, workspaceRoot }) => {
        await workspaceDeferred.promise;
        return {
          workspacePath: `${workspaceRoot}/${projectId}/${sessionId}`,
          sessionCwd: `${workspaceRoot}/${projectId}/${sessionId}`,
          provisionTargets: [],
        };
      }),
      cleanupWorkspacePath,
    });

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "preparing-workspace");

    const closedPromise = manager.closeSession(created.id);
    workspaceDeferred.resolve();
    await closedPromise;

    await waitFor(() => cleanupWorkspacePath.mock.calls.length === 1);
    expect(cleanupWorkspacePath).toHaveBeenCalledWith(`/tmp/global-root/demo/${created.id}`);
    expect(manager.getSession(created.id)).toBeUndefined();
  });

  it("shares and preserves a persistent directory across sessions", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-persistent-directory-"));
    const directory = join(tempRoot, "me");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "notes.txt"), "keep");

    const clientHarness = createClientHarness();
    const createClient = vi.fn(async () => clientHarness.client);
    const cleanupWorkspacePath = vi.fn(async () => {});
    const manager = createTelegramSessionManager({
      projects: {
        me: {
          directory,
        },
      },
      workspaceRoot: join(tempRoot, "managed"),
      createClient,
      cleanupWorkspacePath,
    });

    try {
      const first = await manager.createSession({ projectId: "me" });
      const second = await manager.createSession({ projectId: "me" });
      await waitFor(
        () =>
          manager.getSession(first.id)?.state === "waiting-input" &&
          manager.getSession(second.id)?.state === "waiting-input",
      );

      expect(createClient).toHaveBeenCalledTimes(2);
      expect(createClient).toHaveBeenNthCalledWith(1, {
        cwd: directory,
      });
      expect(createClient).toHaveBeenNthCalledWith(2, {
        cwd: directory,
      });
      expect(clientHarness.client.sessions.create).toHaveBeenCalledTimes(2);
      expect(clientHarness.client.sessions.create).toHaveBeenCalledWith({
        executionEnvironment: { kind: "local", cwd: directory, env: {} },
        attributes: { source: "telegram", project: "me" },
      });

      await manager.closeSession(first.id);
      await manager.closeSession(second.id);

      expect(cleanupWorkspacePath).not.toHaveBeenCalled();
      expect(await readFile(join(directory, "notes.txt"), "utf8")).toBe("keep");
    } finally {
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects recovery when the configured persistent directory changed", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-persistent-mismatch-"));
    const persistedDirectory = join(tempRoot, "old");
    const configuredDirectory = join(tempRoot, "new");
    const persistencePath = join(tempRoot, "sessions.json");
    await Promise.all([mkdir(persistedDirectory), mkdir(configuredDirectory)]);
    await writeFile(
      persistencePath,
      `${JSON.stringify({
        version: 1,
        sessions: [
          {
            id: "active",
            projectId: "me",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            tauSessionId: "session-1",
          },
        ],
      })}\n`,
      "utf8",
    );

    const clientHarness = createClientHarness();
    clientHarness.publish(
      createProtocolSnapshot({
        sessionId: "session-1",
        revision: 1,
        executionEnvironment: { kind: "local", cwd: persistedDirectory, home: tempRoot },
      }),
    );
    const createClient = vi.fn(async () => clientHarness.client);
    const manager = createTelegramSessionManager({
      projects: { me: { directory: configuredDirectory } },
      workspaceRoot: join(tempRoot, "managed"),
      persistencePath,
      createClient,
    });

    try {
      await manager.initialize();

      expect(createClient).toHaveBeenCalledWith({ cwd: configuredDirectory });
      expect(clientHarness.client.sessions.observe).toHaveBeenCalledWith("session-1");
      expect(manager.getSession("active")).toEqual(
        expect.objectContaining({
          workspacePath: configuredDirectory,
          state: "failed",
          error: `recovery failed: persisted Tau session directory '${persistedDirectory}' does not match configured project directory '${configuredDirectory}'`,
        }),
      );
      expect(clientHarness.session.interrupt).toHaveBeenCalledTimes(1);
      expect(clientHarness.session.unobserve).toHaveBeenCalledTimes(1);
      expect(clientHarness.client.close).toHaveBeenCalledTimes(1);
    } finally {
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves configured persistent directories during startup cleanup", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-persistent-cleanup-"));
    const workspaceRoot = join(tempRoot, "workspaces");
    const directory = join(workspaceRoot, "me");
    const persistencePath = join(tempRoot, "sessions.json");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "notes.txt"), "keep");
    await mkdir(join(workspaceRoot, "orphan"), { recursive: true });

    const manager = createTelegramSessionManager({
      projects: { me: { directory } },
      workspaceRoot,
      persistencePath,
      createClient: vi.fn(),
    });

    try {
      await manager.initialize();

      expect(await readFile(join(directory, "notes.txt"), "utf8")).toBe("keep");
      expect(await readdir(workspaceRoot)).toEqual(["me"]);
    } finally {
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("detaches active sessions without deleting recoverable state during manager shutdown", async () => {
    const clientHarness = createClientHarness();
    const cleanupWorkspacePath = vi.fn(async () => {});

    const manager = createDemoSessionManager(clientHarness, {
      cleanupWorkspacePath,
    });

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

    const runningSubmit = manager.sendMessage(created.id, "run");
    await waitFor(() => manager.getSession(created.id)?.state === "running");

    await manager.close();
    await runningSubmit;

    expect(manager.getSession(created.id)?.state).toBe("running");
    expect(clientHarness.session.interrupt).toHaveBeenCalledTimes(1);
    expect(clientHarness.session.unobserve).toHaveBeenCalledTimes(1);
    expect(clientHarness.client.close).toHaveBeenCalledTimes(1);
    expect(cleanupWorkspacePath).not.toHaveBeenCalled();
  });

  it("removes a session when its initial persistence fails", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-session-persist-failure-"));
    const blockingPath = join(tempRoot, "not-a-directory");
    const prepareWorkspace = vi.fn();
    await writeFile(blockingPath, "value");

    const manager = createTelegramSessionManager({
      projects: { demo: { repo: "git@example.com:demo.git" } },
      persistencePath: join(blockingPath, "sessions.json"),
      prepareWorkspace,
      createClient: vi.fn(async () => createClientHarness().client),
    });

    try {
      await expect(manager.createSession({ projectId: "demo" })).rejects.toThrow();
      expect(manager.listSessions()).toEqual([]);
      expect(prepareWorkspace).not.toHaveBeenCalled();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("retains an unresolved client key when recovery cannot read the snapshot", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-session-failure-"));
    const persistencePath = join(tempRoot, "sessions.json");
    const workspaceRoot = join(tempRoot, "workspaces");
    const clientHarness = createClientHarness();
    clientHarness.session.send = vi.fn(async () => {
      Object.defineProperty(clientHarness.session, "state", {
        get() {
          throw new Error("observation unavailable");
        },
      });
      throw new TauSessionProtocolResponseError({
        requestId: "submit-1",
        error: {
          code: "internal_error",
          message: "failed to run session turn",
          data: { cause: "snapshot projection failed" },
        },
      });
    });
    const logs = [];
    const manager = createDemoSessionManager(clientHarness, {
      workspaceRoot,
      persistencePath,
      onLog: (entry) => logs.push(entry),
      prepareWorkspace: vi.fn(async ({ sessionId }) => {
        const workspacePath = join(workspaceRoot, "demo", sessionId);
        await mkdir(workspacePath, { recursive: true });
        return { workspacePath, sessionCwd: workspacePath, provisionTargets: [] };
      }),
    });
    let recoveredManager;

    try {
      const created = await manager.createSession({ projectId: "demo" });
      await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
      await manager.sendMessage(created.id, "fail");
      await waitFor(() => manager.getSession(created.id)?.state === "failed");
      await waitFor(() => clientHarness.client.close.mock.calls.length === 1);
      await manager.close();

      const diagnostic = "failed to run session turn: snapshot projection failed";
      const historyEntryId = clientHarness.session.send.mock.calls[0][1].clientKey;
      const state = JSON.parse(await readFile(persistencePath, "utf8"));
      expect(state).toMatchObject({
        version: 4,
        sessions: [
          {
            id: created.id,
            projectId: "demo",
            state: "failed",
            tauSessionId: "session-1",
            error: diagnostic,
            activeTurnIds: [historyEntryId],
            pendingTurnNotifications: [],
          },
        ],
      });
      expect(logs).toContainEqual({
        level: "error",
        message: "telegram session submit failed",
        data: {
          sessionId: created.id,
          tauSessionId: "session-1",
          source: "user-message",
          cause: diagnostic,
        },
      });
      expect(manager.getLogs(created.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: "internal cleanup interrupt requested",
            data: { reason: "submit failure cleanup" },
          }),
        ]),
      );

      const recoveredClientHarness = createClientHarness();
      const createClient = vi.fn(async () => recoveredClientHarness.client);
      recoveredManager = createTelegramSessionManager({
        projects: { demo: { repo: "git@example.com:demo.git" } },
        workspaceRoot,
        persistencePath,
        createClient,
      });
      await recoveredManager.initialize();

      expect(recoveredManager.getSession(created.id)).toEqual(
        expect.objectContaining({
          id: created.id,
          state: "waiting-input",
          tauSessionId: "session-1",
          error: undefined,
        }),
      );
      expect(createClient).toHaveBeenCalledTimes(1);
      expect(recoveredManager.getPendingTurnNotifications(created.id)).toEqual([
        expect.objectContaining({
          type: "session-turn-rejected",
          historyEntryId,
        }),
      ]);
    } finally {
      await recoveredManager?.close();
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("restores persisted sessions and reconnects their Tau snapshots", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-session-state-"));
    const workspacePath = join(tempRoot, "workspaces", "demo", "session");
    const persistencePath = join(tempRoot, "sessions.json");
    await mkdir(workspacePath, { recursive: true });

    const firstClientHarness = createClientHarness();
    const firstManager = createDemoSessionManager(firstClientHarness, {
      persistencePath,
      prepareWorkspace: vi.fn(async () => ({
        workspacePath,
        sessionCwd: workspacePath,
        provisionTargets: [],
      })),
    });

    try {
      const created = await firstManager.createSession({
        projectId: "demo",
        ownerId: "telegram:bot:chat:42",
      });
      await waitFor(() => firstManager.getSession(created.id)?.state === "waiting-input");
      await firstManager.close();

      const storedState = JSON.parse(await readFile(persistencePath, "utf8"));
      expect(storedState.sessions).toEqual([
        {
          id: created.id,
          projectId: "demo",
          ownerId: "telegram:bot:chat:42",
          state: "waiting-input",
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
          tauSessionId: "session-1",
          activeTurnIds: [],
          pendingTurnNotifications: [],
        },
      ]);
      await rm(workspacePath, { recursive: true, force: true });

      const recoveredClientHarness = createClientHarness();
      const recoveredSnapshot = createProtocolSnapshot({
        sessionId: "session-1",
        revision: 1,
        executionEnvironment: { kind: "local", cwd: workspacePath, home: tempRoot },
        windows: [
          {
            entries: [
              createAssistantProtocolMessage("recovered-assistant", [
                { type: "text", text: "already delivered" },
              ]),
            ],
          },
          {
            entries: [
              {
                id: "handoff",
                message: {
                  role: "user",
                  timestamp: 1,
                  content: [{ type: "text", text: "summary" }],
                },
              },
            ],
          },
        ],
        timeline: [
          {
            type: "message",
            id: "timeline-recovered-assistant",
            messageId: "recovered-assistant",
          },
          {
            type: "notice",
            id: "recovered-warning",
            notice: {
              kind: "historyUnavailable",
              severity: "warn",
              title: "already delivered warning",
            },
          },
        ],
      });
      recoveredClientHarness.publish(recoveredSnapshot);
      const prepareWorkspace = vi.fn(async () => {
        await mkdir(workspacePath, { recursive: true });
        return {
          workspacePath,
          sessionCwd: workspacePath,
          provisionTargets: [
            { projectId: "demo", repositoryRoot: workspacePath, cwd: workspacePath },
          ],
        };
      });
      const recoveredManager = createDemoSessionManager(recoveredClientHarness, {
        persistencePath,
        prepareWorkspace,
      });
      const recoveredEvents = [];
      recoveredManager.onEvent((event) => recoveredEvents.push(event));

      await recoveredManager.initialize();

      expect(recoveredManager.getSession(created.id)).toEqual(
        expect.objectContaining({
          state: "waiting-input",
          workspacePath,
          tauSessionId: "session-1",
          updatedAt: storedState.sessions[0].updatedAt,
        }),
      );
      expect(recoveredClientHarness.client.sessions.observe).toHaveBeenCalledWith("session-1");
      expect(
        recoveredEvents.filter(
          (event) => event.type === "session-notice" || event.type === "session-progress",
        ),
      ).toEqual([]);

      recoveredClientHarness.publish({ ...structuredClone(recoveredSnapshot), revision: 2 });
      expect(
        recoveredEvents.filter(
          (event) => event.type === "session-notice" || event.type === "session-progress",
        ),
      ).toEqual([]);

      await waitFor(() => recoveredClientHarness.session.exec.mock.calls.length === 1);
      expect(prepareWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: created.id, projectId: "demo" }),
      );
      expect(recoveredManager.getSessionSnapshot(created.id)).toEqual(
        expect.objectContaining({ sessionId: "session-1" }),
      );
      await recoveredManager.close();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports one idle failure on recovery when a Telegram input was accepted", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-turn-recovery-"));
    const workspacePath = join(tempRoot, "workspaces", "demo", "session");
    const persistencePath = join(tempRoot, "sessions.json");
    const historyEntryId = "telegram-turn-recovered";
    await mkdir(workspacePath, { recursive: true });
    await writeFile(
      persistencePath,
      `${JSON.stringify({
        version: 3,
        sessions: [
          {
            id: "session",
            projectId: "demo",
            state: "failed",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:01:00.000Z",
            tauSessionId: "session-1",
            error: "transport disconnected before the response",
            activeTurnIds: [historyEntryId],
          },
        ],
      })}\n`,
      "utf8",
    );

    const clientHarness = createClientHarness();
    clientHarness.publish(
      createProtocolSnapshot({
        sessionId: "session-1",
        revision: 3,
        executionEnvironment: { kind: "local", cwd: workspacePath, home: tempRoot },
        clientKeys: { [historyEntryId]: "host-message" },
        idleReason: { status: "failed", message: "connection lost after settlement" },
      }),
    );
    const manager = createDemoSessionManager(clientHarness, {
      persistencePath,
      prepareWorkspace: vi.fn(async () => ({
        workspacePath,
        sessionCwd: workspacePath,
        provisionTargets: [],
      })),
    });
    const events = [];
    manager.onEvent((event) => events.push(event));

    try {
      await manager.initialize();

      expect(manager.getSession("session")?.state).toBe("waiting-input");
      const notificationId = manager.getPendingTurnNotifications("session")[0].historyEntryId;
      expect(manager.getPendingTurnNotifications("session")).toEqual([
        expect.objectContaining({
          historyEntryId: notificationId,
          failure: expect.objectContaining({
            status: "failed",
            errorMessage: "connection lost after settlement",
          }),
        }),
      ]);
      expect(events.filter((event) => event.type === "session-turn-failed")).toHaveLength(1);
      const recoveredState = JSON.parse(await readFile(persistencePath, "utf8"));
      expect(recoveredState.version).toBe(4);
      expect(recoveredState.sessions[0].activeTurnIds).toEqual([]);
      expect(recoveredState.sessions[0].pendingTurnNotifications).toEqual([
        expect.objectContaining({ kind: "failed", historyEntryId: notificationId }),
      ]);

      await manager.acknowledgeTurnNotification("session", notificationId);
      expect(manager.getPendingTurnNotifications("session")).toEqual([]);
      expect(
        JSON.parse(await readFile(persistencePath, "utf8")).sessions[0].pendingTurnNotifications,
      ).toEqual([]);
    } finally {
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconnects persisted sessions concurrently", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "tau-telegram-session-concurrency-"));
    const workspaceRoot = join(tempRoot, "workspaces");
    const persistencePath = join(tempRoot, "sessions.json");
    const sessionIds = ["first", "second"];
    await Promise.all(
      sessionIds.map(async (sessionId) => {
        await mkdir(join(workspaceRoot, "demo", sessionId), { recursive: true });
      }),
    );
    await writeFile(
      persistencePath,
      `${JSON.stringify({
        version: 1,
        sessions: sessionIds.map((id) => ({
          id,
          projectId: "demo",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          tauSessionId: `session-${id}`,
        })),
      })}\n`,
      "utf8",
    );

    const observeDeferred = deferred();
    const clientHarness = createClientHarness();
    clientHarness.client.sessions.observe = vi.fn(async () => {
      await observeDeferred.promise;
      return clientHarness.session;
    });
    const manager = createTelegramSessionManager({
      projects: { demo: { repo: "git@example.com:demo.git" } },
      workspaceRoot,
      persistencePath,
      createClient: vi.fn(async () => clientHarness.client),
    });

    try {
      const initialize = manager.initialize();
      await waitFor(() => clientHarness.client.sessions.observe.mock.calls.length === 2);
      observeDeferred.resolve();
      await initialize;

      expect(clientHarness.client.sessions.observe).toHaveBeenCalledTimes(2);
    } finally {
      observeDeferred.resolve();
      await manager.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("delivers replies from host-owned notification turns without a Telegram submission", async () => {
    const harness = createClientHarness();
    const manager = createDemoSessionManager(harness);
    const events = [];
    manager.onEvent((event) => events.push(event));
    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");
    try {
      harness.apply({ type: "agent.started" });
      expect(manager.getSession(created.id).state).toBe("running");
      expect((await manager.interruptSession(created.id)).interrupted).toBe(true);
      expect(harness.session.interrupt).toHaveBeenCalledTimes(1);
      await manager.sendMessage(created.id, "correction", { mode: "auto" });
      await waitFor(() => harness.session.send.mock.calls.length === 1);
      harness.reply(
        createAssistantProtocolMessage("automatic-answer", [
          { type: "text", text: "worker result" },
        ]),
      );
      expect(assistantProgressTexts(events)).toEqual(["worker result"]);
      expect(events.filter((event) => event.type === "session-response-completed")).toHaveLength(0);
      harness.finish();
      await waitFor(() => manager.getSession(created.id).state === "waiting-input");
      await waitFor(() => events.some((event) => event.type === "session-response-completed"));
      expect(events.filter((event) => event.type === "session-response-completed")).toEqual([
        expect.objectContaining({
          sessionId: created.id,
          messageId: "automatic-answer",
          text: "worker result",
        }),
      ]);
      expect(harness.session.send).toHaveBeenCalledTimes(1);
    } finally {
      await manager.close();
    }
  });

  it("delivers only main replies and warnings once across compaction and resync", async () => {
    const harness = createClientHarness();
    const manager = createDemoSessionManager(harness);
    const events = [];
    manager.onEvent((event) => events.push(event));
    const { created } = await startRunningSession(manager);
    try {
      harness.apply(
        {
          type: "agent.created",
          agentId: "worker",
          parentId: harness.session.id,
          title: "research",
          config: createProtocolConfig({ settings: { notifications: false } }),
        },
        { type: "agent.started", agentId: "worker" },
      );
      harness.reply(
        createAssistantProtocolMessage("private", [{ type: "text", text: "worker reply" }]),
        "worker",
      );
      harness.apply(
        { type: "agent.idle", agentId: "worker", reason: { status: "completed" } },
        {
          type: "notification.recorded",
          messageId: "injected",
          content: [{ type: "text", text: "notification" }],
          titles: ["worker completed"],
          omitted: 0,
        },
        {
          type: "notice.recorded",
          kind: "historyUnavailable",
          noticeId: "warning",
          severity: "warn",
          title: "history unavailable",
          content: ["private details"],
        },
      );
      expect(manager.getSession(created.id).state).toBe("running");
      harness.reply(createAssistantProtocolMessage("main", [{ type: "text", text: "main reply" }]));
      harness.finish();
      await waitFor(() => manager.getSession(created.id).state === "waiting-input");
      harness.apply({
        type: "context.compacted",
        throughMessageId: "main",
        messageId: "handoff",
        content: [{ type: "text", text: "summary" }],
      });
      harness.publish(structuredClone(harness.session.state));
      expect(assistantProgressTexts(events)).toEqual(["main reply"]);
      expect(events.filter((event) => event.type === "session-response-completed")).toHaveLength(1);
      expect(events.filter((event) => event.type === "session-notice")).toEqual([
        expect.objectContaining({
          severity: "warn",
          text: expect.not.stringContaining("private details"),
        }),
      ]);
    } finally {
      await manager.close();
    }
  });

  it("emits committed tool-use assistant preambles without streaming draft text", async () => {
    const clientHarness = createClientHarness();
    const manager = createDemoSessionManager(clientHarness);
    const events = [];
    manager.onEvent((event) => {
      events.push(event);
    });
    const { created, sendPromise } = await startRunningSession(manager);

    const call = {
      type: "toolCall",
      id: "tool-1",
      name: "bash",
      arguments: { command: "npm test" },
    };
    clientHarness.apply(
      { type: "assistant.started", messageId: "assistant-1" },
      { type: "assistant.preview", messageId: "assistant-1", text: { append: "streaming draft" } },
    );
    clientHarness.publish(structuredClone(clientHarness.session.state));
    clientHarness.apply(
      {
        type: "assistant.textCompleted",
        messageId: "assistant-1",
        contentIndex: 0,
        block: { type: "text", text: "I’ll inspect that now." },
      },
      { type: "tool.called", messageId: "assistant-1", contentIndex: 1, call },
      { type: "tool.started", toolCallId: call.id },
      {
        type: "tool.activity",
        activity: {
          type: "bash_started",
          toolCallId: call.id,
          command: call.arguments.command,
          presentation: buildToolRunPresentation({
            toolName: call.name,
            subject: call.arguments.command,
          }),
        },
      },
    );
    expect(assistantProgressTexts(events)).toEqual([]);
    expect(events.filter((event) => event.progress?.type === "bash-command")).toHaveLength(1);
    clientHarness.reply(
      createAssistantProtocolMessage(
        "assistant-1",
        [
          { type: "reference", contentIndex: 0 },
          { type: "reference", contentIndex: 1 },
        ],
        "toolUse",
      ),
    );
    clientHarness.apply(
      {
        type: "tool.completed",
        outcome: "succeeded",
        result: {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 2,
        },
      },
      { type: "tool.recorded", messageId: "tool-result", toolCallId: call.id },
    );
    clientHarness.reply(
      createAssistantProtocolMessage("assistant-2", [{ type: "text", text: "final answer" }]),
    );

    clientHarness.finish();
    await sendPromise;
    await waitFor(() => events.some((event) => event.type === "session-response-completed"));

    expect(assistantProgressTexts(events)).toEqual(["I’ll inspect that now.", "final answer"]);
    expect(events.filter((event) => event.type === "session-response-completed")).toEqual([
      expect.objectContaining({
        sessionId: created.id,
        messageId: "assistant-2",
        text: "final answer",
      }),
    ]);
  });

  it("does not replay already consumed tool facet progress events", async () => {
    const clientHarness = createClientHarness();
    const manager = createDemoSessionManager(clientHarness);

    const events = [];
    manager.onEvent((event) => {
      events.push(event);
    });

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

    const sendPromise = manager.sendMessage(created.id, "run tasks");
    await waitFor(() => manager.getSession(created.id)?.state === "running");

    const bashStarted = {
      type: "bash_started",
      toolCallId: "1",
      command: "npm run check",
      presentation: buildToolRunPresentation({ toolName: "bash", subject: "npm run check" }),
    };
    const writeSuccess = {
      type: "write_success",
      toolCallId: "1",
      path: "docs/telegram.md",
      presentation: buildToolRunPresentation({ toolName: "write", subject: "docs/telegram.md" }),
    };

    clientHarness.toolActivity("1", [bashStarted]);
    clientHarness.toolActivity("1", [bashStarted]);
    clientHarness.toolActivity("1", [writeSuccess]);

    clientHarness.finish();
    await sendPromise;

    const progressEvents = events.filter((event) => event.type === "session-progress");
    expect(
      progressEvents.filter(
        (event) =>
          event.progress.type === "bash-command" && event.progress.command === "npm run check",
      ),
    ).toHaveLength(1);
    expect(
      progressEvents.filter(
        (event) =>
          event.progress.type === "wrote-file" && event.progress.path === "docs/telegram.md",
      ),
    ).toHaveLength(1);
  });

  it("filters session visibility and mutations by allowed projects and owner", async () => {
    const ownerId = "telegram:ops";
    const sessions = [
      {
        id: "s-demo-owned",
        projectId: "demo",
        ownerId,
        state: "waiting-input",
      },
      {
        id: "s-demo-other-owner",
        projectId: "demo",
        ownerId: "telegram:docs",
        state: "waiting-input",
      },
      {
        id: "s-docs-owned",
        projectId: "docs",
        ownerId,
        state: "waiting-input",
      },
    ];

    const manager = {
      createSession: vi.fn(async ({ projectId, ownerId: createOwnerId }) => ({
        id: `created-${projectId}`,
        projectId,
        ownerId: createOwnerId,
        state: "queued",
      })),
      listSessions: vi.fn(() => sessions.map((session) => ({ ...session }))),
      getSession: vi.fn((sessionId) => {
        const session = sessions.find((entry) => entry.id === sessionId);
        return session ? { ...session } : undefined;
      }),
      getLogs: vi.fn(() => []),
      sendMessage: vi.fn(async (sessionId) => ({
        id: sessionId,
        projectId: "demo",
        ownerId,
        state: "running",
      })),
      interruptSession: vi.fn(async (sessionId) => ({
        session: { id: sessionId, projectId: "demo", ownerId, state: "waiting-input" },
        interrupted: true,
      })),
      setPersona: vi.fn(async () => createProtocolSnapshot()),
      setReasoning: vi.fn(async (_sessionId, reasoning) => ({
        revision: 2,
        settings: { personaId: "default", reasoning },
      })),
      closeSession: vi.fn(async (sessionId) => ({
        id: sessionId,
        projectId: "demo",
        ownerId,
        state: "waiting-input",
      })),
      closeInactiveSessions: vi.fn(async () => []),
      close: vi.fn(async () => {}),
      onEvent: vi.fn(() => () => {}),
    };

    const scopedManager = createScopedTelegramSessionManager({
      sessionManager: manager,
      ownerId,
      allowedProjectIds: ["demo"],
    });

    expect(scopedManager.listSessions()).toEqual([
      { id: "s-demo-owned", projectId: "demo", ownerId, state: "waiting-input" },
    ]);
    expect(scopedManager.getSession("s-demo-other-owner")).toBeUndefined();
    expect(scopedManager.getSession("s-docs-owned")).toBeUndefined();

    await expect(scopedManager.sendMessage("s-demo-other-owner", "hello")).rejects.toEqual(
      expect.objectContaining({
        code: "not_found",
      }),
    );

    await scopedManager.sendMessage("s-demo-owned", "hello");
    expect(manager.sendMessage).toHaveBeenCalledWith("s-demo-owned", "hello", undefined);

    await expect(scopedManager.setReasoning("s-demo-other-owner", "high")).rejects.toEqual(
      expect.objectContaining({
        code: "not_found",
      }),
    );
    await scopedManager.setReasoning("s-demo-owned", "high");
    expect(manager.setReasoning).toHaveBeenCalledWith("s-demo-owned", "high");

    await expect(scopedManager.setPersona("s-demo-other-owner", "other")).rejects.toMatchObject({
      code: "not_found",
    });
    await scopedManager.setPersona("s-demo-owned", "other");
    expect(manager.setPersona).toHaveBeenCalledWith("s-demo-owned", "other", undefined);

    await scopedManager.createSession({ projectId: "demo" });
    expect(manager.createSession).toHaveBeenCalledWith({
      projectId: "demo",
      ownerId,
    });
  });

  it("does not deliver a late successful response after closing its session", async () => {
    const clientHarness = createClientHarness();
    const manager = createDemoSessionManager(clientHarness);
    const events = [];
    manager.onEvent((event) => events.push(event));

    const created = await manager.createSession({ projectId: "demo" });
    await waitFor(() => manager.getSession(created.id)?.state === "waiting-input");

    await manager.sendMessage(created.id, "start work");
    clientHarness.reply(
      createAssistantProtocolMessage("assistant-cancelled", [
        { type: "text", text: "answer before cancellation" },
      ]),
    );

    const close = manager.closeSession(created.id);
    clientHarness.finish();
    await close;

    expect(assistantProgressTexts(events)).toEqual(["answer before cancellation"]);
    expect(events.filter((event) => event.type === "session-response-completed")).toEqual([]);
    await manager.close();
  });

  it("bulk-closes only inactive sessions belonging to the allowed owner and project", async () => {
    const sessions = [
      { id: "ready", projectId: "demo", ownerId: "ops", state: "waiting-input" },
      { id: "sending", projectId: "demo", ownerId: "ops", state: "waiting-input", sending: true },
      { id: "running", projectId: "demo", ownerId: "ops", state: "running" },
      { id: "other-owner", projectId: "demo", ownerId: "docs", state: "waiting-input" },
      { id: "other-project", projectId: "docs", ownerId: "ops", state: "waiting-input" },
    ];
    const manager = {
      listSessions: () => sessions,
      getSession: (id) => sessions.find((session) => session.id === id),
      closeSession: vi.fn(async (id) => sessions.find((session) => session.id === id)),
      closeInactiveSessions: vi.fn(),
    };
    const scoped = createScopedTelegramSessionManager({
      sessionManager: manager,
      ownerId: "ops",
      allowedProjectIds: ["demo"],
    });

    expect(await scoped.closeInactiveSessions()).toEqual([sessions[0]]);
    expect(manager.closeSession).toHaveBeenCalledExactlyOnceWith("ready");
    expect(manager.closeInactiveSessions).not.toHaveBeenCalled();
  });
});
