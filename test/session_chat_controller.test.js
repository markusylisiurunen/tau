import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { HistoryManager } from "../dist/core/history/history_manager.js";
import { LocalHistoryStore } from "../dist/core/history/local_history_store.js";
import { loadModelResolver, resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { buildToolRunPresentation } from "../dist/core/tools/presentation.js";
import { buildProjectContextBlock } from "../dist/core/utils/context_builder.js";
import { SPEECH_TO_TEXT_CLIENT_MAX_DURATION_MS } from "../dist/core/utils/speech_to_text.js";
import {
  formatTauUserText,
  getTauUserDisplayText,
  splitTauUserText,
} from "../dist/core/utils/user_text.js";
import { LocalSessionHost } from "../dist/host/local_session_host.js";
import {
  applySessionProtocolDelta,
  mainAgent,
  SESSION_PROTOCOL_VERSION,
} from "../dist/protocol/session_protocol.js";
import { createTauSdkClientFromTransport } from "../dist/sdk/session.js";
import { MemorySessionStore } from "../dist/store/memory_session_store.js";
import { InProcessSessionProtocolTransport } from "../dist/transport/in_process_session_transport.js";
import * as listenCapture from "../dist/tui/listen_capture.js";
import { SessionChatController } from "../dist/tui/session_chat_controller.js";
import { runSpeechPlaybackTask } from "../dist/tui/speech_playback.js";
import { CustomEditor } from "../dist/tui/ui/custom_editor.js";
import { createUiTheme } from "../dist/tui/ui/theme/index.js";
import {
  createProtocolConfig,
  createProtocolExecResult,
  createProtocolSnapshot,
} from "./helpers/session_protocol_fixtures.js";

function createSnapshot(historyEntries = []) {
  return createProtocolSnapshot({
    catalog: {
      prompts: [{ id: "fix", label: "Fix" }],
      skills: [
        {
          name: "alpha",
          description: "alpha skill",
          path: "/session/skills/alpha/SKILL.md",
        },
      ],
    },
    executionEnvironment: {
      kind: "local",
      cwd: "/session/repo",
      home: "/home/session",
    },
    historyEntries,
  });
}

function createAssistantMessage(text) {
  return {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.5",
    stopReason: "stop",
    content: [{ type: "text", text }],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 1,
  };
}

function createAssistantToolCallMessage(toolCalls) {
  return {
    ...createAssistantMessage(""),
    stopReason: "toolUse",
    content: toolCalls,
  };
}

function pendingInput(id, mode, text) {
  return { id, mode, content: [{ type: "text", text }] };
}

class FakeSession {
  listeners = new Set();
  ephemeralListeners = new Set();
  subagentActivitiesListeners = new Set();
  subagentActivities = { revision: 1, agents: {} };
  operationLog = [];
  send = vi.fn(async (text, options = {}) => {
    const messageId = `user-${this.state.revision}`;
    if (options.mode === "queue") return { messageId };
    this.publish([
      {
        type: "input.accepted",
        messageId,
        mode: options.mode ?? "steer",
        content: [{ type: "text", text }],
        ...(options.clientKey ? { clientKey: options.clientKey } : {}),
      },
      ...(options.mode === "record" ? [] : [{ type: "agent.started" }]),
      { type: "input.recorded", messageId },
    ]);
    if (options.mode !== "record") {
      this.beginReply();
      this.finishReply(`session reply to ${text}`);
    }
    return { messageId };
  });
  setReasoning = vi.fn(async (reasoning) => {
    this.publish([
      { type: "settings.changed", settings: { ...mainAgent(this.state).settings, reasoning } },
    ]);
  });
  retry = vi.fn(async () => {
    this.beginReply();
    this.finishReply("session retry reply");
    return {};
  });
  exec = vi.fn(async (command, options = {}) => {
    const invocation = [command, ...(options.args ?? [])].join(" ");
    let output = "";
    if (invocation.includes("rev-parse") && invocation.includes("--show-toplevel")) {
      output = "/repo\n";
    } else if (invocation.includes("diff") && invocation.includes("--name-status")) {
      output = "M\0src/main.ts\0";
    } else if (invocation.includes("diff")) {
      output = "diff --git a/src/main.ts b/src/main.ts\n";
    }
    return createProtocolExecResult({ output });
  });
  cancelPendingMessages = vi.fn(async () => ({ cancelled: [] }));
  interrupt = vi.fn(async () => ({ interrupted: true, cancelled: [] }));
  resolvePrompt = vi.fn(async (promptId) => {
    if (promptId === "fix") {
      return { promptId, text: "fix the bug" };
    }
    if (promptId === "reloaded") {
      return { promptId, text: "reloaded prompt" };
    }
    throw new Error(`unknown prompt '${promptId}'`);
  });
  autocompletePaths = vi.fn(async ({ query, limit }) => ({
    paths: ["src/main.ts", "src/tui/session_chat_app.ts"]
      .filter((path) => path.includes(query))
      .slice(0, limit),
  }));
  interruptSubagent = vi.fn(async (subagentId) => ({
    found: subagentId === "subagent-1",
  }));
  createEphemeralContext = vi.fn(async () => ({ contextId: "ephemeral-1" }));
  submitEphemeralThread = vi.fn(async ({ contextId, threadId, message }) => {
    for (const listener of this.ephemeralListeners) {
      listener({
        version: SESSION_PROTOCOL_VERSION,
        type: "session.ephemeral",
        sessionId: this.id,
        event: {
          type: "ephemeral-agent.thread-update",
          contextId,
          threadId,
          update: {
            costTotal: 0,
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              contextWindowUsageTokens: 3,
              contextWindow: 400000,
            },
            lastActivityText: "reviewing diff",
          },
        },
      });
    }
    return { threadId, response: `review response: ${message}` };
  });
  closeEphemeralContext = vi.fn(async () => {
    this.operationLog.push("close-ephemeral");
    return { closed: true };
  });
  unobserve = vi.fn(async () => ({ unobserved: true }));

  constructor(snapshot = createSnapshot()) {
    this.state = snapshot;
    this.id = snapshot.sessionId;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.state, null);
    return () => this.listeners.delete(listener);
  }

  onEphemeral(listener) {
    this.ephemeralListeners.add(listener);
    return () => this.ephemeralListeners.delete(listener);
  }

  onSubagentActivities(listener) {
    this.subagentActivitiesListeners.add(listener);
    listener(this.subagentActivities);
    return () => this.subagentActivitiesListeners.delete(listener);
  }

  publish(input) {
    const previous = this.state;
    const events = input.map((event) => ({
      agentId: this.id,
      timestamp: previous.revision,
      ...event,
    }));
    this.state = applySessionProtocolDelta(previous, {
      version: SESSION_PROTOCOL_VERSION,
      type: "session.delta",
      sessionId: this.id,
      fromRevision: previous.revision,
      toRevision: previous.revision + 1,
      events,
    });
    for (const listener of this.listeners)
      listener(this.state, { previous, type: "events", events });
  }

  resync(snapshot) {
    const previous = this.state;
    this.state = snapshot;
    for (const listener of this.listeners) listener(this.state, { previous, type: "resync" });
  }

  beginReply() {
    this.publish([
      ...(mainAgent(this.state).lifecycle === "idle" ? [{ type: "agent.started" }] : []),
      { type: "assistant.started", messageId: `assistant-${this.state.revision}` },
    ]);
  }

  finishReply(text, reason = { status: "completed" }) {
    const { content, ...metadata } = createAssistantMessage(text);
    this.publish([
      {
        type: "assistant.completed",
        messageId: mainAgent(this.state).draft.id,
        content,
        metadata,
      },
      { type: "agent.idle", reason },
    ]);
  }
}

class FakeView {
  messages = [];
  removed = [];
  feedback = [];
  footerNotices = [];
  transcriptNotices = [];
  toolModels = [];
  localToolModels = [];
  status;
  statusUpdates = [];
  editorText = "";
  editorEnabledUpdates = [];
  subagentSelectionCycles = [];
  subagentSnapshots = [];
  selectedSubagentId;
  pendingUserMessages = [];
  terminalNotifications = [];
  programStatuses = [];
  renderRequests = 0;
  workingIconStarts = 0;
  workingIconStops = 0;

  start() {}
  stop() {}
  requestRender() {
    this.renderRequests += 1;
  }
  removeMessages(ids) {
    this.removed.push(...ids);
    this.messages = this.messages.filter((message) => !ids.includes(message.id));
    this.toolModels = this.messages.flatMap((message) =>
      message.model.type === "tool" ? [structuredClone(message.model.tool)] : [],
    );
  }
  addMessage(model, id = `view-${this.messages.length + 1}`) {
    if (model.type === "tool") {
      const index = this.toolModels.findIndex((tool) => tool.toolCallId === model.tool.toolCallId);
      if (index === -1) {
        this.toolModels.push(structuredClone(model.tool));
      } else {
        this.toolModels[index] = structuredClone(model.tool);
      }
    }
    const existing = this.messages.find((message) => message.id === id);
    if (existing) {
      existing.model = model;
    } else {
      this.messages.push({ id, model });
    }
    return id;
  }
  updateMessage(id, model) {
    if (model.type === "tool") {
      const index = this.toolModels.findIndex((tool) => tool.toolCallId === model.tool.toolCallId);
      if (index === -1) {
        this.toolModels.push(structuredClone(model.tool));
      } else {
        this.toolModels[index] = structuredClone(model.tool);
      }
    }
    const message = this.messages.find((item) => item.id === id);
    if (message) {
      message.model = model;
    } else {
      this.messages.push({ id, model });
    }
  }
  updateAssistantMessage(id, model) {
    this.updateMessage(id, model);
  }
  showFooterNotice(text, tone, durationMs = 3000) {
    this.feedback.push({ text, tone });
    this.footerNotices.push({ text, tone, durationMs });
  }
  clearFooterNotice() {
    this.footerNotices = [];
  }
  addTranscriptNotice(text, tone, content) {
    this.feedback.push({ text, tone, ...(content ? { content } : {}) });
    this.transcriptNotices.push({ text, tone, ...(content ? { content } : {}) });
  }
  setThinkingVisibility() {}
  updateStatus(status) {
    this.status = status;
    this.statusUpdates.push(status);
  }
  startWorkingIcon() {
    this.workingIconStarts += 1;
  }
  stopWorkingIcon() {
    this.workingIconStops += 1;
  }
  updateLocalToolUi(model) {
    const copy = structuredClone(model);
    this.localToolModels.push(copy);
    this.toolModels = [copy];
  }
  resetToolUiSession = vi.fn();
  reconcileToolUiSession = vi.fn((models) => {
    this.toolModels = structuredClone(models);
  });
  reconcileSubagentUiSession(snapshots) {
    this.subagentSnapshots = structuredClone(snapshots);
  }
  cycleSubagentSelection(direction) {
    this.subagentSelectionCycles.push(direction);
    return undefined;
  }
  getSelectedSubagentId() {
    return this.selectedSubagentId;
  }
  setProgramStatus(state) {
    this.programStatuses.push(state);
  }
  sendTerminalNotification(title) {
    this.terminalNotifications.push(title);
  }
  setPendingUserMessages(messages) {
    this.pendingUserMessages = structuredClone(messages);
  }
  getEditorText() {
    return this.editorText;
  }
  getExpandedEditorText() {
    return this.editorText;
  }
  setEditorText(text) {
    this.editorText = text;
  }
  insertEditorTextAtCursor(text) {
    this.editorText += text;
  }
  beginEditorTextPreview() {
    const original = this.editorText;
    let active = true;
    return {
      update: (text) => {
        if (active) this.editorText = original + text;
      },
      commit: (text) => {
        if (active) this.editorText = original + text;
        active = false;
      },
      cancel: () => {
        if (active) this.editorText = original;
        active = false;
      },
    };
  }
  setEditorInputEnabled(enabled) {
    this.editorEnabledUpdates.push(enabled);
  }
  getEditorCursor() {
    return { line: 0, col: 0 };
  }
  getEditorLines() {
    return [this.editorText];
  }
  bindInputHandlers() {}
  setAutocompleteProvider() {}
  updateTheme = vi.fn();
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitMs(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await waitMs(10);
  }
}

async function launchInlineDiffTool({ env, uiText = "http://127.0.0.1:4321", returnDelayMs = 0 }) {
  await new Promise((resolve, reject) => {
    const socket = createConnection(env.TAU_DIFF_SOCKET);
    let nextId = 1;
    let buffer = "";
    let stage = "initialize";
    let submitted = false;
    let connected = false;
    const protocolVersion = Number(env.TAU_DIFF_PROTOCOL_VERSION);

    const request = (method, params) => {
      const id = String(nextId++);
      socket.write(
        `${JSON.stringify({ version: protocolVersion, type: "request", id, method, params })}\n`,
      );
    };

    socket.once("connect", () => {
      connected = true;
      resolve();
      request("initialize", { token: env.TAU_DIFF_TOKEN });
    });
    socket.once("error", (error) => {
      if (!connected) {
        reject(error);
      }
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n");
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;

        const message = JSON.parse(line);
        if (message.type === "request" && message.method === "session.close") {
          socket.write(
            `${JSON.stringify({
              version: protocolVersion,
              type: "response",
              id: message.id,
              ok: true,
              result: { status: "closed" },
            })}\n`,
          );
          socket.end();
          continue;
        }

        if (message.type !== "response" || !message.ok) continue;
        if (stage === "initialize") {
          if (uiText) {
            stage = "set-ui";
            request("session.set_ui_text", { text: uiText });
          } else {
            stage = "submit";
            request("thread.submit_message", { message: "explain this diff" });
          }
          continue;
        }
        if (stage === "set-ui") {
          stage = "submit";
          request("thread.submit_message", { message: "explain this diff" });
          continue;
        }
        if (!submitted) {
          submitted = true;
          setTimeout(() => {
            request("session.return_review", {
              outcome: "commented",
              review: "returned review from local diff tool",
            });
          }, returnDelayMs);
        }
      }
    });
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function createMockDeps(spawn = vi.fn(), platform = "darwin") {
  return {
    env: {
      platform: () => platform,
      env: () => ({}),
    },
    spawn,
  };
}

function createIdleSpeechWebSocketFactory() {
  const socket = new EventEmitter();
  socket.send = vi.fn((_data, callback) => callback?.());
  socket.close = vi.fn();
  socket.terminate = vi.fn();
  return vi.fn(() => socket);
}

function createSpawnResult(overrides = {}) {
  return {
    stdout: "",
    stderr: "",
    output: undefined,
    exitCode: 0,
    captureLimitExceeded: false,
    timedOut: false,
    aborted: false,
    closeSignal: null,
    ...overrides,
  };
}

const EMPTY_CLIENT_CONFIG = { speech: { personalVocabulary: [] } };

async function createControllerHarness({
  session = new FakeSession(),
  view = new FakeView(),
  config,
  ...options
} = {}) {
  const controller = new SessionChatController({
    config: { ...config, speech: { ...EMPTY_CLIENT_CONFIG.speech, ...config?.speech } },
    view,
    session,
    targetLabel: "ws://host",
    ...options,
  });
  return { session, view, controller };
}

describe("SessionChatController", () => {
  it("orders startup context by specificity and catalog names alphabetically", async () => {
    const session = new FakeSession();
    const paths = [
      "/home/session/AGENTS.md",
      "/home/session/repo/src/AGENTS.md",
      "/home/session/repo/AGENTS.md",
    ];
    mainAgent(session.state).prompt.environment = buildProjectContextBlock({
      agentsFiles: paths,
      childAgentsFiles: [],
      readFile: () => "instructions",
    });
    session.state.catalog.skills = ["zulu", "alpha", "bravo"].map((name) => ({
      name,
      description: name,
      path: `/skills/${name}/SKILL.md`,
    }));
    session.state.catalog.mcp = { status: "available", servers: ["z-server", "a-server"] };
    const { controller, view } = await createControllerHarness({
      session,
      configuredClientToolNames: ["review", "browser"],
    });
    controller.start();
    const { body } = view.messages.find((message) => message.model.type === "app_intro").model;
    const contextIndex = body.indexOf("context files:");
    expect(body.slice(contextIndex + 1, contextIndex + 4)).toEqual([
      "  ~/repo/src/AGENTS.md",
      "  ~/repo/AGENTS.md",
      "  ~/AGENTS.md",
    ]);
    expect(body[body.indexOf("skills:") + 1]).toEqual({ names: ["alpha", "bravo", "zulu"] });
    expect(body[body.indexOf("MCP servers:") + 1]).toEqual({ names: ["a-server", "z-server"] });
    expect(body[body.indexOf("client tools:") + 1]).toEqual({ names: ["browser", "review"] });
    await controller.dispose();
  });

  it("previews and debounces the saved persona's reasoning choices without the template", async () => {
    const session = new FakeSession(
      createProtocolSnapshot({
        catalog: { personas: [] },
        policy: { personaLabel: "Captured", allowedReasoningLevels: ["medium", "high", "max"] },
        settings: { reasoning: "medium" },
      }),
    );
    const { controller, view } = await createControllerHarness({ session });
    controller.start();
    const { onShiftTab } = controller.getInputHandlers();
    vi.useFakeTimers();
    try {
      onShiftTab();
      await vi.advanceTimersByTimeAsync(200);
      onShiftTab();
      expect(view.status.editor).toMatchObject({
        personaName: "Captured",
        reasoning: "medium",
        reasoningSelection: "max",
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(session.setReasoning).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(session.setReasoning.mock.calls).toEqual([["max"]]);
      expect(view.status.editor.reasoning).toBe("max");
      expect(view.status.editor.reasoningSelection).toBeUndefined();
      onShiftTab();
      onShiftTab();
      onShiftTab();
      await vi.advanceTimersByTimeAsync(300);
      expect(session.setReasoning).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await controller.dispose();
    }
  });

  it("flushes newer reasoning edits after a slow write before sending rapid inputs", async () => {
    const { session, controller, view } = await createControllerHarness();
    controller.start();
    const handlers = controller.getInputHandlers();
    const ack = deferred();
    session.setReasoning.mockImplementationOnce(() => ack.promise);
    session.send.mockResolvedValue({ messageId: "accepted" });
    vi.useFakeTimers();
    try {
      handlers.onShiftTab();
      await vi.advanceTimersByTimeAsync(300);
      handlers.onShiftTab();
      handlers.onShiftTab();
      handlers.onSubmit("first");
      handlers.onQueueSubmit("second");
      session.publish([
        {
          type: "settings.changed",
          settings: { ...mainAgent(session.state).settings, reasoning: "minimal" },
        },
      ]);
      expect(view.status.editor).toMatchObject({
        reasoning: "minimal",
        reasoningSelection: "medium",
      });
      expect(session.setReasoning.mock.calls).toEqual([["minimal"]]);
      expect(session.send).not.toHaveBeenCalled();
      ack.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(session.setReasoning.mock.calls).toEqual([["minimal"], ["medium"]]);
      expect(view.status.editor.reasoning).toBe("medium");
      expect(session.send.mock.calls).toEqual([
        ["first", { mode: "steer" }],
        ["second", { mode: "queue" }],
      ]);
      await vi.advanceTimersByTimeAsync(300);
      expect(session.setReasoning).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await controller.dispose();
    }
  });

  it("restores the input ahead of newer edits when reasoning fails and flushes before retry", async () => {
    const { session, controller, view } = await createControllerHarness();
    controller.start();
    const handlers = controller.getInputHandlers();
    const ack = deferred();
    session.setReasoning.mockImplementationOnce(() => ack.promise);
    handlers.onShiftTab();
    const submit = controller.onUserInput("ask");
    handlers.onQueueSubmit("follow up");
    expect(session.setReasoning).toHaveBeenCalledOnce();
    view.editorText = "draft";
    ack.reject(new Error("rejected"));
    await submit;
    expect(view.editorText).toBe("ask\n\nfollow up\n\ndraft");
    expect(view.feedback.at(-1).tone).toBe("error");
    expect(session.send).not.toHaveBeenCalled();
    expect(view.workingIconStarts).toBe(0);
    session.setReasoning.mockRejectedValueOnce(new Error("rejected"));
    handlers.onShiftTab();
    await controller.onUserInput("");
    await controller.onUserInput("");
    expect(session.setReasoning).toHaveBeenCalledTimes(2);
    expect(session.retry).not.toHaveBeenCalled();
    await controller.dispose();
  });

  it.each(["pending", "in-flight"])(
    "prevents %s reasoning edits from reaching the next persona",
    async (phase) => {
      const session = new FakeSession(createProtocolSnapshot({ settings: { personaId: "old" } }));
      const { controller, view } = await createControllerHarness({ session });
      controller.start();
      const { onShiftTab } = controller.getInputHandlers();
      const saved = deferred();
      const switched = deferred();
      session.setReasoning.mockImplementationOnce(() => saved.promise);
      session.setPersona = vi.fn(() => switched.promise);
      vi.useFakeTimers();
      try {
        onShiftTab();
        if (phase === "in-flight") await vi.advanceTimersByTimeAsync(300);
        const change = controller.onUserInput("/persona:persona-1");
        await vi.advanceTimersByTimeAsync(300);
        expect(view.status.editor.reasoningSelection).toBeUndefined();
        if (phase === "in-flight") expect(session.setPersona).not.toHaveBeenCalled();
        saved.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.setPersona).toHaveBeenCalledWith("persona-1");
        onShiftTab();
        await vi.advanceTimersByTimeAsync(300);
        expect(session.setReasoning).toHaveBeenCalledTimes(phase === "in-flight" ? 1 : 0);
        session.resync(createProtocolSnapshot({ settings: { reasoning: "high" } }));
        switched.resolve();
        await change;
        onShiftTab();
        expect(view.status.editor.reasoningSelection).toBe("xhigh");
      } finally {
        vi.useRealTimers();
        await controller.dispose();
      }
    },
  );

  it("drops stale selections on model and session changes and on disposal", async () => {
    const next = new FakeSession(createProtocolSnapshot({ sessionId: "next" }));
    const { session, controller, view } = await createControllerHarness({
      createSession: async () => next,
    });
    controller.start();
    const { onShiftTab } = controller.getInputHandlers();
    vi.useFakeTimers();
    try {
      onShiftTab();
      session.resync(
        createProtocolSnapshot({ model: { id: "another" }, settings: { reasoning: "high" } }),
      );
      expect(view.status.editor.reasoningSelection).toBeUndefined();
      onShiftTab();
      expect(view.status.editor.reasoningSelection).toBe("xhigh");
      await controller.onUserInput("/new");
      expect(view.status.editor.reasoningSelection).toBeUndefined();
      onShiftTab();
      await controller.dispose();
      await vi.advanceTimersByTimeAsync(300);
      expect(session.setReasoning).not.toHaveBeenCalled();
      expect(next.setReasoning).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps unavailable MCP feedback as an indented text entry", async () => {
    const session = new FakeSession();
    session.state.catalog.mcp = { status: "unavailable", reason: "remoteExecution" };
    const { controller, view } = await createControllerHarness({ session });
    controller.start();
    const { body } = view.messages.find((message) => message.model.type === "app_intro").model;
    const explanation = body[body.indexOf("MCP servers:") + 1];
    expect(typeof explanation).toBe("string");
    expect(explanation.startsWith("  ")).toBe(true);
    expect(explanation.trim().length).toBeGreaterThan(0);
    await controller.dispose();
  });

  it("reports a failed idle reason without speaking the partial answer", async () => {
    const { session, view, controller } = await createControllerHarness({ deps: createMockDeps() });
    const speak = vi.spyOn(controller, "speakLastAssistantMessage").mockResolvedValue();
    controller.start();
    await controller.onUserInput("/auto-speak on");
    session.beginReply();
    expect(view.programStatuses.at(-1)).toBe("working");
    session.finishReply("partial answer", { status: "failed", message: "provider failed" });
    expect(view.programStatuses.at(-1)).toBe("error");
    expect(speak).not.toHaveBeenCalled();
    const reports = view.programStatuses.length;
    session.publish([{ type: "settings.changed", settings: mainAgent(session.state).settings }]);
    expect(view.programStatuses).toHaveLength(reports);
    await controller.dispose();
    expect(view.programStatuses.at(-1)).toBe("clear");
  });

  it.each(["main", "worker"])(
    "invalidates queued speech only for a main compaction (%s)",
    async (target) => {
      const { session, controller } = await createControllerHarness({ deps: createMockDeps() });
      const speak = vi.spyOn(controller, "speakLastAssistantMessage").mockResolvedValue();
      controller.start();
      await controller.onUserInput("/auto-speak on");
      const workerId = "worker";
      const { content, ...metadata } = createAssistantMessage("worker answer");
      session.publish([
        {
          type: "agent.created",
          agentId: workerId,
          parentId: session.id,
          title: "Worker",
          config: createProtocolConfig({ settings: { notifications: false } }),
        },
        { type: "agent.started", agentId: workerId },
        { type: "assistant.started", agentId: workerId, messageId: "worker-answer" },
        {
          type: "assistant.completed",
          agentId: workerId,
          messageId: "worker-answer",
          metadata,
          content,
        },
      ]);
      session.beginReply();
      const mainAnswer = mainAgent(session.state).draft.id;
      // A concurrent shell command keeps speech queued while the compaction arrives.
      const shell = deferred();
      session.exec.mockImplementationOnce(() => shell.promise);
      const command = controller.onUserInput("!!pwd");
      session.finishReply("main answer");
      expect(speak).not.toHaveBeenCalled();
      session.publish([
        {
          type: "context.compacted",
          agentId: target === "main" ? session.id : workerId,
          throughMessageId: target === "main" ? mainAnswer : "worker-answer",
          messageId: "summary",
          content: [{ type: "text", text: "summary" }],
        },
        { type: "settings.changed", settings: mainAgent(session.state).settings },
      ]);
      shell.resolve(createProtocolExecResult());
      await command;
      expect(speak).toHaveBeenCalledTimes(target === "main" ? 0 : 1);
      await controller.dispose();
    },
  );

  it("updates terminal status when a resync reports a completed run", async () => {
    const { session, controller, view } = await createControllerHarness();
    controller.start();
    session.beginReply();
    const messageId = mainAgent(session.state).draft.id;
    session.publish([{ type: "assistant.preview", messageId, text: { append: "stale draft" } }]);
    for (const listener of session.ephemeralListeners) {
      listener({
        version: SESSION_PROTOCOL_VERSION,
        type: "session.ephemeral",
        sessionId: session.id,
        event: {
          type: "feedback.notice",
          presentation: "footer",
          title: "working",
          tone: "default",
          durationMs: 2000,
        },
      });
    }
    expect(view.footerNotices).toHaveLength(1);
    expect(view.messages.slice(1)).toMatchObject([
      { id: messageId, model: { type: "assistant_partial", text: "stale draft" } },
    ]);
    const message = createAssistantMessage("completed");
    session.resync(
      createProtocolSnapshot({
        revision: 5,
        execution: { revision: 1, startedAt: 1000, finishedAt: 8000, interruptRequested: false },
        idleReason: { status: "completed" },
        historyEntries: [{ id: messageId, message }],
      }),
    );
    expect(view.footerNotices).toEqual([]);
    expect(view.messages.slice(1)).toEqual([
      { id: messageId, model: { type: "assistant", message } },
    ]);
    expect(view.programStatuses).toEqual(["idle", "working", "done"]);
    expect(view.status.footer.duration).toBe("7s");
    await controller.dispose();
  });

  it("prevents duplicate exports and aborts on detach", async () => {
    const requests = [];
    const server = createServer((request) => requests.push(request));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const session = new FakeSession(
        createSnapshot([{ id: "reply", message: createAssistantMessage("reply") }]),
      );
      const { controller } = await createControllerHarness({
        session,
        config: { markdownExport: { url: `http://127.0.0.1:${server.address().port}/api` } },
      });
      controller.start();
      controller.getInputHandlers().onSubmit("/export-response");
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      controller.getInputHandlers().onSubmit("/export-response");
      await flush();
      const closed = new Promise((resolve) => requests[0].socket.once("close", resolve));
      await controller.dispose();
      await closed;
      expect(requests).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("replaces a retried draft and drops its preview tools on live updates and attach", async () => {
    const { session, view, controller } = await createControllerHarness();
    controller.start();
    session.beginReply();
    const messageId = mainAgent(session.state).draft.id;
    session.publish([
      {
        type: "assistant.preview",
        messageId,
        text: { append: "first" },
        thinking: { append: "thinking" },
      },
      {
        type: "tool.previewed",
        messageId,
        contentIndex: 1,
        toolName: "bash",
        activity: {
          type: "tool_call_queued",
          toolCallId: "tool-a",
          toolName: "bash",
          presentation: buildToolRunPresentation({ toolName: "bash", subject: "test" }),
        },
      },
    ]);
    const attached = await createControllerHarness({ session });
    attached.controller.start();
    for (const current of [view, attached.view]) {
      expect(current.messages.slice(1)).toMatchObject([
        {
          id: messageId,
          model: { type: "assistant_partial", text: "first", thinking: "thinking" },
        },
        { model: { type: "tool" } },
      ]);
    }
    session.publish([{ type: "assistant.retried", messageId }]);
    for (const current of [view, attached.view]) {
      expect(current.messages.slice(1)).toMatchObject([
        { id: messageId, model: { type: "assistant_partial", text: "", thinking: "" } },
      ]);
    }
    session.publish([{ type: "assistant.preview", messageId, text: { append: "retry" } }]);
    session.finishReply("final");
    for (const current of [view, attached.view]) {
      expect(current.messages.slice(1)).toEqual([
        { id: messageId, model: { type: "assistant", message: createAssistantMessage("final") } },
      ]);
    }
    await attached.controller.dispose();
    await controller.dispose();
  });

  it("keeps compacted messages in the live transcript and on attach, including for copy", async () => {
    const session = new FakeSession(
      createSnapshot([{ id: "original", message: createAssistantMessage("original answer") }]),
    );
    const { controller, view } = await createControllerHarness({ session });
    controller.start();
    session.publish([
      {
        type: "context.compacted",
        throughMessageId: "original",
        messageId: "summary",
        content: [
          { type: "text", text: "<system>continue</system>\n" },
          { type: "text", text: "compacted summary" },
        ],
      },
    ]);
    const attached = await createControllerHarness({
      session: new FakeSession(session.state),
    });
    attached.controller.start();
    for (const current of [view, attached.view]) {
      expect(current.messages.slice(1).map((message) => message.id)).toEqual([
        "original",
        "summary",
      ]);
    }
    await attached.controller.dispose();

    const bin = await mkdtemp(join(tmpdir(), "tau-clipboard-bin-"));
    const clipboard = join(bin, "clipboard.txt");
    const originalPath = process.env.PATH;
    try {
      for (const provider of ["wl-copy", "xclip", "xsel", "pbcopy"]) {
        await writeFile(join(bin, provider), `#!/bin/sh\nexec /bin/cat > '${clipboard}'\n`);
        await chmod(join(bin, provider), 0o755);
      }
      process.env.PATH = bin;
      controller.getInputHandlers().onSubmit("/copy-text");
      await vi.waitFor(async () =>
        expect(await readFile(clipboard, "utf8")).toBe("original answer"),
      );
    } finally {
      process.env.PATH = originalPath;
      await rm(bin, { recursive: true, force: true });
    }
  });

  it("does not start a turn for a pending send or stop another client's turn on rejection", async () => {
    const { session, controller, view } = await createControllerHarness();
    const send = deferred();
    session.send.mockImplementationOnce(() => send.promise);
    controller.start();
    const pending = controller.onUserInput("hello session");
    const handlers = controller.getInputHandlers();
    handlers.onEscape();
    expect(session.interrupt).not.toHaveBeenCalled();
    expect(view.workingIconStarts).toBe(0);
    expect(view.pendingUserMessages).toEqual([]);
    expect(handlers.beforeSubmit("follow up")).toBe(true);
    session.beginReply();
    send.reject(new Error("submit rejected"));
    await pending;
    expect(view.feedback.at(-1)).toMatchObject({ tone: "error", content: ["submit rejected"] });
    expect(view.editorText).toBe("hello session");
    expect(view.workingIconStarts).toBe(1);
    expect(view.workingIconStops).toBe(0);
    expect(view.terminalNotifications).toEqual([]);
    session.finishReply("reply");
    expect(view.workingIconStops).toBe(1);
    expect(view.terminalNotifications).toHaveLength(1);
    await controller.dispose();
  });

  it("hides leading system blocks in user messages from snapshots", async () => {
    const rawText = "<system>hidden</system>\n\nvisible";
    const session = new FakeSession(
      createSnapshot([
        {
          id: "history-raw",
          message: {
            role: "user",
            content: [{ type: "text", text: rawText }],
            timestamp: 1,
          },
        },
      ]),
    );
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });

    controller.start();

    expect(view.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "history-raw",
          model: { type: "user", text: "\nvisible" },
        }),
      ]),
    );
  });

  it("keeps the working indicator until the main agent stops, even after input is accepted", async () => {
    const { session, view, controller } = await createControllerHarness();
    controller.start();
    session.send.mockImplementationOnce(async () => {
      session.beginReply();
      return { messageId: "user" };
    });
    await controller.onUserInput("hello");
    expect(view.workingIconStops).toBe(0);
    controller.getInputHandlers().onQueueSubmit("later");
    await flush();
    expect(session.send).toHaveBeenLastCalledWith("later", { mode: "queue" });
    session.finishReply("reply");
    expect(view.workingIconStops).toBe(1);
    await controller.dispose();
  });

  it("stops the working indicator when the running agent becomes unavailable", async () => {
    const { session, view, controller } = await createControllerHarness();
    controller.start();
    session.beginReply();
    session.publish([{ type: "agent.availabilityChanged", reason: "write failed" }]);
    expect(view.workingIconStops).toBe(1);
    expect(view.programStatuses.at(-1)).toBe("error");
    session.resync(structuredClone(session.state));
    expect(view.workingIconStarts).toBe(1);
    await controller.dispose();
  });

  it("blocks input during observed manual compaction but allows steering during automatic compaction", async () => {
    const session = new FakeSession();
    session.publish([
      { type: "operation.started", operationId: "manual", kind: "manualCompaction" },
    ]);
    const { controller, view } = await createControllerHarness({ session });
    controller.start();
    const handlers = controller.getInputHandlers();
    expect(view.status.footer.type).toBe("activity");
    expect(handlers.beforeSubmit("keep this text")).toBe(false);
    handlers.onEscape();
    expect(session.interrupt).toHaveBeenCalledOnce();
    session.resync(
      createProtocolSnapshot({
        lifecycle: "running",
        operations: {
          automatic: { id: "automatic", kind: "autoCompaction", status: "running", startedAt: 1 },
        },
      }),
    );
    expect(view.status.footer.type).toBe("activity");
    expect(handlers.beforeSubmit("change direction")).toBe(true);
    session.send.mockResolvedValueOnce({ messageId: "steer" });
    await controller.onUserInput("change direction");
    expect(session.send).toHaveBeenCalledWith("change direction", { mode: "steer" });
    await controller.dispose();
  });

  it("preserves hidden instructions through editor restoration and queued resubmission", async () => {
    const { session, view, controller } = await createControllerHarness({});
    const editor = new CustomEditor(createUiTheme("plain"));
    const handlers = controller.getInputHandlers();
    editor.onChange = handlers.onChange;
    editor.beforeSubmit = handlers.beforeSubmit;
    editor.onSubmit = handlers.onSubmit;
    editor.onQueueSubmit = handlers.onQueueSubmit;
    view.getEditorText = () => editor.getText();
    view.setEditorText = (text) => editor.setText(text);
    const pending = (id, mode, text, hiddenSystemMessages) =>
      pendingInput(id, mode, formatTauUserText({ text, hiddenSystemMessages }));
    try {
      session.cancelPendingMessages.mockResolvedValueOnce({
        cancelled: [pending("draft", "queue", "existing draft", ["draft guidance"])],
      });
      await controller.cancelPendingMessagesIntoEditor();
      editor.handleInput(" edited");
      session.cancelPendingMessages.mockResolvedValueOnce({
        cancelled: [
          pending("steer", "steer", "change direction", ["A", "B"]),
          pending("queue", "queue", "keep literal <system>C</system> text", ["A"]),
        ],
      });
      await controller.cancelPendingMessagesIntoEditor();
      const visible =
        "change direction\n\nkeep literal <system>C</system> text\n\nexisting draft edited";
      expect(editor.getText()).toBe(visible);
      const submit = async (count) => {
        editor.handleInput("\x1b[13;5u");
        await waitUntil(() => session.send.mock.calls.length === count);
        return session.send.mock.calls[count - 1][0];
      };
      const first = await submit(1);
      expect(splitTauUserText(first)).toMatchObject({
        displayText: visible,
        hiddenSystemMessages: ["A", "B", "A", "draft guidance"],
      });
      session.cancelPendingMessages.mockResolvedValueOnce({
        cancelled: [pendingInput("restored", "queue", first)],
      });
      await controller.cancelPendingMessagesIntoEditor();
      expect(editor.getText()).toBe(visible);
      expect(await submit(2)).toBe(first);
      editor.handleInput("unrelated text");
      expect(await submit(3)).toBe("unrelated text");
      session.cancelPendingMessages.mockResolvedValueOnce({
        cancelled: [pendingInput("cleared", "queue", first)],
      });
      await controller.cancelPendingMessagesIntoEditor();
      editor.setText("");
      editor.handleInput("fresh draft");
      expect(await submit(4)).toBe("fresh draft");
    } finally {
      await controller.dispose();
    }
  });

  it("restores cancelled input on Escape only in the requesting editor", async () => {
    const messages = [pendingInput("q", "queue", "queued"), pendingInput("s", "steer", "steering")];
    const session = new FakeSession(
      createProtocolSnapshot({
        lifecycle: "running",
        pendingUserMessages: { revision: 1, messages },
      }),
    );
    const requester = await createControllerHarness({ session });
    const observer = await createControllerHarness({ session });
    requester.controller.start();
    observer.controller.start();
    requester.view.editorText = "draft";
    observer.view.editorText = "observer draft";
    session.interrupt.mockImplementationOnce(async () => {
      session.publish([
        { type: "input.cancelled", messageIds: messages.map((message) => message.id) },
      ]);
      return { interrupted: true, cancelled: messages };
    });
    expect(observer.view.pendingUserMessages).toEqual(messages);
    requester.controller.getInputHandlers().onEscape();
    await flush();
    expect(observer.view.pendingUserMessages).toEqual([]);
    expect(observer.view.editorText).toBe("observer draft");
    expect(requester.view.editorText).toBe("steering\n\nqueued\n\ndraft");
    expect(session.cancelPendingMessages).not.toHaveBeenCalled();
    await requester.controller.dispose();
    await observer.controller.dispose();
  });

  it("retries the previous session turn on double empty submit without adding continue", async () => {
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_000);
    const session = new FakeSession(
      createSnapshot([
        {
          id: "history-1",
          message: {
            role: "user",
            content: [{ type: "text", text: "existing request" }],
            timestamp: 1,
          },
        },
      ]),
    );
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });
    controller.start();

    controller.getInputHandlers().onSubmit("");
    await flush();
    now.mockReturnValue(1_100);
    controller.getInputHandlers().onSubmit("");
    await flush();

    expect(session.retry).toHaveBeenCalledTimes(1);
    expect(session.send).not.toHaveBeenCalled();
    expect(view.messages).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: { type: "user", text: "continue" },
        }),
      ]),
    );

    now.mockRestore();
  });

  it("preserves append order for mixed targeted timeline changes", async () => {
    const snapshot = createSnapshot([
      {
        id: "history-1",
        message: { role: "user", timestamp: 1, content: [{ type: "text", text: "first" }] },
      },
    ]);
    const session = new FakeSession(snapshot);
    const view = new FakeView();
    const controller = new SessionChatController({
      config: EMPTY_CLIENT_CONFIG,
      view,
      session,
      targetLabel: "local",
    });

    controller.start();
    const addMessageSpy = vi.spyOn(view, "addMessage");
    session.publish([
      {
        type: "notice.recorded",
        noticeId: "notice-between",
        kind: "historyUnavailable",
        severity: "info",
        title: "between",
      },
      {
        type: "input.accepted",
        mode: "record",
        messageId: "history-2",
        content: [{ type: "text", text: "second" }],
      },
      { type: "input.recorded", messageId: "history-2" },
    ]);
    const noticeId = mainAgent(session.state).timeline.items.find(
      (item) => item.type === "notice",
    ).id;
    expect(addMessageSpy.mock.calls).toEqual([
      [{ type: "transcript_notice", title: "between", tone: "default" }, noticeId],
      [{ type: "user", text: "second" }, "history-2"],
    ]);
    expect(view.messages.slice(-2).map((message) => message.id)).toEqual([noticeId, "history-2"]);
    await controller.dispose();
  });

  it("renders a tool result from a previous window when its presentation facet is unsupported", async () => {
    const result = Array.from({ length: 10 }, (_, index) => `result ${index + 1}`).join("\n");
    const snapshot = createProtocolSnapshot({
      windows: [
        {
          entries: [
            {
              id: "assistant-tools",
              message: createAssistantToolCallMessage([
                {
                  type: "toolCall",
                  id: "tool-a",
                  name: "bash",
                  arguments: { command: "do-not-render-this-command" },
                },
              ]),
            },
            {
              id: "tool-a-result",
              message: {
                role: "toolResult",
                toolCallId: "tool-a",
                toolName: "bash",
                content: [{ type: "text", text: result }],
                isError: false,
                timestamp: 2,
              },
            },
          ],
        },
        { entries: [] },
      ],
      timeline: [
        {
          type: "message",
          id: "timeline-assistant-tools",
          messageId: "assistant-tools",
        },
        { type: "tool", id: "tool:tool-a", toolId: "tool-a" },
        {
          type: "message",
          id: "timeline-tool-a-result",
          messageId: "tool-a-result",
        },
      ],
      tools: {
        "tool-a": {
          id: "tool-a",
          toolCallId: "tool-a",
          toolName: "bash",
          call: { messageId: "assistant-tools", contentIndex: 0 },
          status: "succeeded",
          resultMessageId: "tool-a-result",
          facetIds: ["tool-ui-tool-a"],
        },
      },
      facets: {
        "tool-ui-tool-a": {
          id: "tool-ui-tool-a",
          subject: { type: "tool", id: "tool-a" },
          kind: "tau.tool-ui-events",
          version: 1,
          data: {
            events: [
              {
                type: "bash_execution",
                toolCallId: "tool-a",
                command: "do-not-render-this-command",
                headerTarget: "do-not-render-this-command",
              },
            ],
          },
        },
      },
    });
    const session = new FakeSession(snapshot);
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });

    controller.start();

    expect(view.messages.some((message) => message.id === "tool-a-result")).toBe(false);
    expect(view.toolModels).toEqual([
      expect.objectContaining({
        toolCallId: "tool-a",
        status: "succeeded",
        presentation: expect.objectContaining({
          actionByStatus: expect.objectContaining({ succeeded: "completed" }),
          subject: "bash",
          details: [
            { text: "result 1", wrap: "character" },
            { text: "result 2", wrap: "character" },
            { text: "result 3", wrap: "character" },
            { text: "…4 more lines…", wrap: "word" },
            { text: "result 8", wrap: "character" },
            { text: "result 9", wrap: "character" },
            { text: "result 10", wrap: "character" },
          ],
        }),
      }),
    ]);
    expect(JSON.stringify(view.toolModels)).not.toContain("do-not-render-this-command");
    await controller.dispose();
  });

  it("applies tool status and presentation facet deltas independently", async () => {
    const queuedEvent = {
      type: "tool_call_queued",
      toolCallId: "tool-a",
      toolName: "bash",
      presentation: buildToolRunPresentation({ toolName: "bash", subject: "echo a" }),
    };
    const startedEvent = {
      type: "bash_started",
      toolCallId: "tool-a",
      command: "echo a\necho b",
      presentation: buildToolRunPresentation({ toolName: "bash", subject: "echo a\necho b" }),
    };
    const session = new FakeSession(createProtocolSnapshot({ costTotal: 0.42 }));
    session.beginReply();
    session.publish([
      {
        type: "tool.called",
        messageId: mainAgent(session.state).draft.id,
        contentIndex: 0,
        call: { type: "toolCall", id: "tool-a", name: "bash", arguments: { command: "echo a" } },
      },
      { type: "tool.activity", activity: queuedEvent },
    ]);
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });

    controller.start();
    const resetCount = view.resetToolUiSession.mock.calls.length;
    const updateMessageSpy = vi.spyOn(view, "updateMessage");
    const updateAssistantMessageSpy = vi.spyOn(view, "updateAssistantMessage");
    session.publish([{ type: "tool.started", toolCallId: "tool-a", timestamp: 2 }]);

    expect(view.resetToolUiSession).toHaveBeenCalledTimes(resetCount);
    expect(view.toolModels).toEqual([
      expect.objectContaining({
        toolCallId: "tool-a",
        status: "running",
        presentation: expect.objectContaining({ subject: "echo a" }),
      }),
    ]);
    expect(updateMessageSpy).toHaveBeenCalledTimes(1);
    expect(updateMessageSpy.mock.calls[0]?.[1].type).toBe("tool");
    expect(updateAssistantMessageSpy).not.toHaveBeenCalled();
    updateMessageSpy.mockClear();

    session.publish([{ type: "tool.activity", activity: startedEvent }]);

    expect(view.resetToolUiSession).toHaveBeenCalledTimes(resetCount);
    expect(view.toolModels).toEqual([
      expect.objectContaining({
        toolCallId: "tool-a",
        status: "running",
        presentation: expect.objectContaining({ subject: "echo a\necho b" }),
      }),
    ]);
    expect(updateMessageSpy).toHaveBeenCalledTimes(1);
    expect(updateMessageSpy.mock.calls[0]?.[1].type).toBe("tool");
    expect(updateAssistantMessageSpy).not.toHaveBeenCalled();
    expect(view.status.footer.sessionCost).toBe("$0.42");
    expect(mainAgent(controller.snapshot).tools["tool-a"].status).toBe("running");
    await controller.dispose();
  });

  it("applies typed subagent activities without replaying tool UI state", async () => {
    const session = new FakeSession();
    const agentId = "agent-1";
    session.publish([
      {
        type: "agent.created",
        agentId,
        parentId: session.id,
        title: "Inspect state",
        config: {
          runtime: "claudeCode",
          workingDirectory: "/repo",
          model: { provider: "anthropic", id: "claude-opus-4-8", contextWindow: 200000 },
          settings: { personaId: "persona-1", reasoning: "medium", relay: false },
        },
      },
      { type: "agent.started", agentId },
    ]);
    session.subagentActivities = {
      revision: 2,
      agents: {
        [agentId]: {
          runRevision: 1,
          activities: [{ type: "assistant", text: "reading files" }],
        },
      },
    };
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });

    controller.start();
    const resetCount = view.resetToolUiSession.mock.calls.length;
    session.publish([
      {
        type: "externalAgent.usageReported",
        agentId,
        costTotal: 0.02,
        usage: {
          input: 10,
          output: 15,
          cacheRead: 0,
          cacheWrite: 0,
          contextWindowUsageTokens: 25,
          contextWindow: 200000,
        },
      },
    ]);
    session.subagentActivities = {
      revision: 3,
      agents: {
        [agentId]: {
          runRevision: 1,
          activities: [
            { type: "assistant", text: "reading files" },
            { type: "assistant", text: "checking protocol" },
          ],
        },
      },
    };
    for (const listener of session.subagentActivitiesListeners)
      listener(session.subagentActivities);

    expect(view.resetToolUiSession).toHaveBeenCalledTimes(resetCount);
    expect(view.subagentSnapshots).toEqual([
      expect.objectContaining({
        state: expect.objectContaining({ id: "agent-1", costTotal: 0.02 }),
        activities: [
          { type: "assistant", text: "reading files" },
          { type: "assistant", text: "checking protocol" },
        ],
      }),
    ]);
    session.publish([
      { type: "agent.idle", agentId, reason: { status: "completed" } },
      { type: "agent.started", agentId },
    ]);
    expect(view.subagentSnapshots).toMatchObject([
      { state: { run: { revision: 2 } }, activities: [] },
    ]);
    await controller.dispose();
  });

  it("runs direct shell commands in the session execution environment", async () => {
    const session = new FakeSession();
    const outputLines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
    session.exec.mockResolvedValueOnce(
      createProtocolExecResult({ output: `${outputLines.join("\n")}\n` }),
    );
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });
    controller.start();

    controller.getInputHandlers().onSubmit("!pwd");
    await flush();

    expect(session.exec).toHaveBeenCalledWith("pwd", {
      cwd: "/session/repo",
      timeoutMs: 60000,
    });
    expect(session.send).toHaveBeenCalledWith(
      expect.stringContaining("Bash command output:"),
      expect.objectContaining({
        mode: "record",
        clientKey: view.localToolModels[0].toolCallId,
      }),
    );
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(view.localToolModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "running",
          presentation: expect.objectContaining({ subject: "pwd" }),
        }),
        expect.objectContaining({
          status: "succeeded",
          presentation: expect.objectContaining({
            subject: "pwd",
            actionByStatus: expect.objectContaining({ succeeded: "you ran" }),
            details: [
              ...outputLines.slice(0, 16).map((text) => ({ text, wrap: "character" })),
              { text: "…8 more lines…", wrap: "word" },
              ...outputLines.slice(-16).map((text) => ({ text, wrap: "character" })),
            ],
          }),
        }),
      ]),
    );
    expect(view.messages.some(({ model }) => model.type === "user")).toBe(false);
  });

  it("runs a direct shell command during a turn without waiting for its output to join", async () => {
    const session = new FakeSession();
    session.send.mockImplementationOnce(async () => {
      session.beginReply();
      return { messageId: "task" };
    });
    session.send.mockImplementationOnce(() => new Promise(() => {}));
    const view = new FakeView();
    const { controller } = await createControllerHarness({ view, session });
    controller.start();

    controller.getInputHandlers().onSubmit("task");
    await flush();
    controller.getInputHandlers().onSubmit("!pwd");
    await flush();

    expect(session.exec).toHaveBeenCalledWith("pwd", expect.anything());
    expect(session.send).toHaveBeenCalledTimes(2);
    expect(view.localToolModels.at(-1)).toMatchObject({ status: "succeeded" });
    await controller.dispose();
  });

  it("keeps working while another direct shell command still runs", async () => {
    const session = new FakeSession();
    const first = deferred();
    session.exec
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => new Promise(() => {}));
    const view = new FakeView();
    const { controller } = await createControllerHarness({ view, session });
    controller.start();

    controller.getInputHandlers().onSubmit("!true");
    controller.getInputHandlers().onSubmit("!sleep 60");
    await flush();
    first.resolve(createProtocolExecResult({ output: "" }));
    await flush();
    controller.getInputHandlers().onEscape();
    await flush();

    expect(view.workingIconStarts).toBe(1);
    expect(view.workingIconStops).toBe(0);
    expect(session.interrupt).not.toHaveBeenCalled();
    await controller.dispose();
  });

  it("runs incognito direct shell commands without adding session context", async () => {
    const session = new FakeSession();
    const outputLines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
    session.exec.mockResolvedValueOnce(
      createProtocolExecResult({ output: `${outputLines.join("\n")}\n` }),
    );
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
    });
    controller.start();

    controller.getInputHandlers().onSubmit("!!pwd");
    await flush();

    expect(session.exec).toHaveBeenCalledWith("pwd", {
      cwd: "/session/repo",
      timeoutMs: 60000,
    });
    expect(session.send).not.toHaveBeenCalled();
    expect(view.localToolModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "succeeded",
          presentation: expect.objectContaining({
            subject: "pwd",
            actionByStatus: expect.objectContaining({ succeeded: "incognito" }),
            details: [
              ...outputLines.slice(0, 16).map((text) => ({ text, wrap: "character" })),
              { text: "…8 more lines…", wrap: "word" },
              ...outputLines.slice(-16).map((text) => ({ text, wrap: "character" })),
            ],
          }),
        }),
      ]),
    );
  });

  it("uses observed compaction boundaries even when the command rejects late", async () => {
    const { session, controller, view } = await createControllerHarness();
    const compact = deferred();
    session.compact = vi.fn(() => compact.promise);
    controller.start();
    const handlers = controller.getInputHandlers();
    const pending = controller.onUserInput("/compact");
    expect(view.status.footer.type).toBe("regular");
    expect(handlers.beforeSubmit("/compact")).toBe(false);
    handlers.onEscape();
    expect(session.interrupt).not.toHaveBeenCalled();
    for (const operationId of ["first", "second"]) {
      session.publish([{ type: "operation.started", kind: "manualCompaction", operationId }]);
      if (operationId === "second") {
        compact.reject(new Error("first compaction aborted"));
        await pending;
      }
      expect(view.status.footer.type).toBe("activity");
      handlers.onEscape();
      handlers.onEscape();
      session.publish([
        {
          type: "operation.finished",
          operationId,
          outcome: { status: "cancelled", reason: "interrupted" },
        },
      ]);
      expect(view.status.footer.type).toBe("regular");
      expect(handlers.beforeSubmit("next")).toBe(true);
    }
    expect(session.interrupt).toHaveBeenCalledTimes(2);
    await controller.dispose();
  });

  it("keeps a returned diff review uncommitted when session recording fails", async () => {
    const session = new FakeSession();
    session.send = vi.fn(async () => {
      throw new Error("record failed");
    });
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
      diffToolLauncher: launchInlineDiffTool,
    });
    controller.start();

    await controller.onUserInput("/diff -- src/main.ts");

    expect(view.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: expect.objectContaining({
            type: "diff_review",
            status: "failed",
            detail: "record failed",
          }),
        }),
      ]),
    );
    expect(view.messages.some((message) => message.model.type === "user")).toBe(false);
    expect(view.feedback).toContainEqual(
      expect.objectContaining({
        tone: "error",
        text: "failed to run diff review",
        content: ["record failed"],
      }),
    );
    expect(view.feedback).not.toContainEqual(
      expect.objectContaining({ tone: "default", text: expect.stringContaining("added") }),
    );
  });

  it("keeps a returned diff review committed when its delta arrives before record rejects", async () => {
    const session = new FakeSession();
    session.send = vi.fn(async (text, options = {}) => {
      const historyEntryId = "host-generated-review-id";
      session.publish([
        {
          type: "input.accepted",
          mode: "record",
          messageId: historyEntryId,
          content: [{ type: "text", text }],
          timestamp: 1,
          clientKey: options.clientKey,
        },
        { type: "input.recorded", messageId: historyEntryId },
      ]);
      throw new Error("connection closed");
    });
    const view = new FakeView();
    const { controller } = await createControllerHarness({
      view,
      session,
      diffToolLauncher: launchInlineDiffTool,
    });
    controller.start();

    await controller.onUserInput("/diff -- src/main.ts");

    expect(view.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: {
            type: "user",
            text: "returned review from local diff tool",
          },
        }),
      ]),
    );
    expect(view.messages.some((message) => message.model.status === "failed")).toBe(false);
    expect(view.feedback).toContainEqual(
      expect.objectContaining({
        tone: "default",
        text: "diff review added; no assistant turn started",
      }),
    );
    expect(view.feedback).not.toContainEqual(
      expect.objectContaining({
        tone: "error",
        text: expect.stringContaining("connection closed"),
      }),
    );
  });

  it("blocks prompts and session replacement until a local diff review is recorded", async () => {
    const session = new FakeSession();
    const nextSession = new FakeSession();
    const createSession = vi.fn(async () => nextSession);
    const recordStarted = deferred();
    const releaseRecord = deferred();
    const record = session.send;
    session.send = vi.fn(async (...args) => {
      recordStarted.resolve();
      await releaseRecord.promise;
      return await record(...args);
    });
    const view = new FakeView();
    const controller = new SessionChatController({
      config: EMPTY_CLIENT_CONFIG,
      view,
      session,
      createSession,
      targetLabel: "ws://host",
      diffToolLauncher: launchInlineDiffTool,
    });
    controller.start();

    const review = controller.onUserInput("/diff -- src/main.ts");
    await recordStarted.promise;

    await controller.onUserInput("start another turn");
    await controller.onUserInput("/new");

    expect(session.send).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();
    expect(view.feedback).toContainEqual({
      text: "wait for tau to become idle before submitting input",
      tone: "default",
    });

    releaseRecord.resolve();
    await review;

    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.closeEphemeralContext).toHaveBeenCalledWith("ephemeral-1");
  });

  it("waits for pending-message restoration before starting dictation", async () => {
    const session = new FakeSession();
    const view = new FakeView();
    view.editorText = "draft";
    const { controller } = await createControllerHarness({
      view,
      session,
      targetLabel: "in-process",
    });
    const deferred = Promise.withResolvers();
    session.cancelPendingMessages = () => deferred.promise;
    const task = controller.cancelPendingMessagesIntoEditor();
    controller.startListenCapture = vi.fn(async () => {});
    await controller.toggleListenCapture();
    expect(controller.startListenCapture).not.toHaveBeenCalled();
    deferred.resolve({ cancelled: [] });
    await task;
    await controller.toggleListenCapture();
    expect(controller.startListenCapture).toHaveBeenCalledTimes(1);
    await controller.dispose();
  });

  it.each(["commit", "deadline"])(
    "replaces Scribe previews and unlocks editing on %s",
    async (finalization) => {
      const audioPath = join(tmpdir(), `tau-session-listen-scribe-${Date.now()}.wav`);
      const pcm = Buffer.alloc(6400, 1);
      const socket = new EventEmitter();
      const socketEvents = [];
      const audioSent = Promise.withResolvers();
      socket.send = vi.fn((data, callback) => {
        const event = JSON.parse(data);
        socketEvents.push(event);
        callback?.();
        if (!event.commit) audioSent.resolve();
      });
      socket.close = vi.fn();
      socket.terminate = vi.fn();
      const webSocketFactory = vi.fn(() => {
        queueMicrotask(() =>
          socket.emit("message", JSON.stringify({ message_type: "session_started" })),
        );
        return socket;
      });
      const emitTranscript = (type, text) =>
        socket.emit("message", JSON.stringify({ message_type: `${type}_transcript`, text }));
      const fetchImpl = vi.fn();
      const spawn = vi.fn(async (command, _args, options = {}) => {
        if (command === "mktemp") {
          return createSpawnResult({ stdout: `${audioPath}\n` });
        }
        if (command === "ffmpeg") {
          const stdout = new EventEmitter();
          options.onSpawn({ stdout });
          queueMicrotask(() => stdout.emit("data", pcm));
          return await new Promise((resolve) => {
            options.signal.addEventListener("abort", () => {
              stdout.emit("data", Buffer.from([5, 6]));
              resolve(createSpawnResult({ aborted: true }));
            });
          });
        }
        throw new Error(`unexpected command: ${command}`);
      });
      const session = new FakeSession();
      const view = new FakeView();
      const editor = new CustomEditor(createUiTheme("plain"));
      const prefix = "header\nprefix ";
      const suffix = "suffix\nfooter";
      editor.setText(prefix + suffix);
      editor.handleInput("\x01");
      editor.handleInput("\x1b[A");
      for (let i = 0; i < 7; i++) editor.handleInput("\x1b[C");
      const cursor = editor.getCursor();
      view.beginEditorTextPreview = () => editor.beginTextPreview();
      view.getEditorText = () => editor.getText();
      view.setEditorInputEnabled = (enabled) => {
        view.editorEnabledUpdates.push(enabled);
        editor.setInputEnabled(enabled);
      };
      const { controller } = await createControllerHarness({
        view,
        session,
        deps: createMockDeps(spawn),
        config: {
          apiKeys: { elevenlabs: "eleven-key" },
        },
        speechToTextDeps: { webSocketFactory, fetchImpl },
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        controller.start();
        await controller.onUserInput("/listen");
        expect(view.status.editor.mode).toBe("recording");
        await writeFile(audioPath, Buffer.alloc(2048, 1));

        await audioSent.promise;
        expect(socketEvents).toHaveLength(1);
        for (const [type, text, preview] of [
          ["partial", "English", "English"],
          ["committed", "English.", "English."],
          ["partial", "Suomeksi myös", "English. Suomeksi myös"],
        ]) {
          emitTranscript(type, text);
          expect(editor.getText()).toBe(prefix + preview + suffix);
          const previewCursor = editor.getCursor();
          for (const key of ["x", "\x1b[D", "\r", "\x7f", "\x1b[200~paste\x1b[201~"])
            editor.handleInput(key);
          expect(editor.getText()).toBe(prefix + preview + suffix);
          expect(editor.getCursor()).toEqual(previewCursor);
        }
        controller.getInputHandlers().onToggleRecording();
        await vi.waitFor(() => expect(socketEvents.at(-1).commit).toBe(true), { timeout: 2000 });
        expect(view.editorEnabledUpdates.at(-1)).toBe(false);
        expect(editor.getText()).toBe(`${prefix}English. Suomeksi myös${suffix}`);
        if (finalization === "commit") {
          emitTranscript("committed", "Suomeksi myös.");
          expect(editor.getText()).toBe(`${prefix}English. Suomeksi myös.${suffix}`);
          expect(view.editorEnabledUpdates.at(-1)).toBe(false);
        } else {
          await vi.advanceTimersByTimeAsync(1000);
          expect(socket.close).not.toHaveBeenCalled();
          expect(view.editorEnabledUpdates.at(-1)).toBe(false);
          emitTranscript("partial", "Suomeksi myös!");
          await vi.advanceTimersByTimeAsync(1000);
        }
        expect(socket.close).toHaveBeenCalledOnce();
        await controller.listenTransition;
        expect(view.editorEnabledUpdates.at(-1)).toBe(true);
      } finally {
        try {
          await controller.dispose();
        } finally {
          try {
            await rm(audioPath, { force: true });
          } finally {
            vi.useRealTimers();
          }
        }
      }

      const finalText =
        finalization === "commit" ? "English. Suomeksi myös." : "English. Suomeksi myös!";
      expect(view.editorEnabledUpdates).toContain(true);
      expect(editor.getText()).toBe(`${prefix}${finalText}${suffix}`);
      expect(editor.getCursor()).toEqual({ line: 1, col: 7 + finalText.length });
      editor.handleInput("\x1b[45;5u");
      expect(editor.getText()).toBe(prefix + suffix);
      expect(editor.getCursor()).toEqual(cursor);
      expect(
        Buffer.concat(
          socketEvents.map(({ audio_base_64 }) => Buffer.from(audio_base_64, "base64")),
        ),
      ).toEqual(Buffer.concat([pcm, Buffer.from([5, 6])]));
      expect(socketEvents.slice(0, -1).every(({ commit }) => !commit)).toBe(true);
      expect(socketEvents.at(-1).commit).toBe(true);
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        "ffmpeg",
        expect.arrayContaining(["-ar", "16000", "-f", "s16le", "pipe:1"]),
        expect.objectContaining({
          detached: true,
          killProcessGroup: true,
          captureOutput: "stderr",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      expect(session.send).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  describe("speech cleanup styles", () => {
    const createRecordingHarness = async (cleanupResponse, cleanupStyle) => {
      const audioPath = join(
        tmpdir(),
        `tau-session-listen-style-${Date.now()}-${Math.random()}.wav`,
      );
      await writeFile(audioPath, Buffer.alloc(2048, 1));
      const spawn = vi.fn(async (command, _args, options = {}) => {
        if (command === "mktemp") return createSpawnResult({ stdout: `${audioPath}\n` });
        if (command === "ffmpeg") {
          const stdout = new EventEmitter();
          options.onSpawn({ stdout });
          queueMicrotask(() => stdout.emit("data", Buffer.from([1, 2])));
          return await new Promise((resolve) => {
            options.signal.addEventListener("abort", () => {
              resolve(createSpawnResult({ aborted: true }));
            });
          });
        }
        throw new Error(`unexpected command: ${command}`);
      });
      const cleanupRequests = [];
      const fetchImpl = vi.fn(async (input, options) => {
        expect(String(input)).toBe("https://api.openai.com/v1/responses");
        const request = { body: JSON.parse(options.body), signal: options.signal };
        cleanupRequests.push(request);
        const aborted = new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          });
        });
        return await Promise.race([cleanupResponse(request), aborted]);
      });
      const cleanupSockets = [];
      const webSocketFactory = vi.fn((url) => {
        expect(url).toBe("wss://api.openai.com/v1/responses");
        const socket = new EventEmitter();
        const abortController = new AbortController();
        socket.terminate = vi.fn(() => abortController.abort());
        socket.close = vi.fn();
        socket.send = vi.fn((data) => {
          const body = JSON.parse(data);
          if (body.generate === false) {
            queueMicrotask(() =>
              socket.emit(
                "message",
                JSON.stringify({
                  type: "response.completed",
                  response: { id: "warmup", status: "completed", output: [] },
                }),
              ),
            );
            return;
          }
          const request = { body, signal: abortController.signal };
          cleanupRequests.push(request);
          void cleanupResponse(request).then(async (response) => {
            socket.emit(
              "message",
              JSON.stringify(
                response.ok
                  ? {
                      type: "response.completed",
                      response: await response.json(),
                    }
                  : { type: "error" },
              ),
            );
          });
        });
        cleanupSockets.push(socket);
        queueMicrotask(() => socket.emit("open"));
        return socket;
      });
      const harness = await createControllerHarness({
        deps: createMockDeps(spawn),
        config: {
          apiKeys: { elevenlabs: "eleven-key", openai: "openai-key" },
          speech: { cleanupStyle },
        },
        speechToTextDeps: { fetchImpl, webSocketFactory },
      });
      const editor = new CustomEditor(createUiTheme("plain"));
      const handlers = harness.controller.getInputHandlers();
      editor.onDisabledTab = handlers.onCycleRecordingStyle;
      editor.onDisabledSubmit = handlers.onDisabledSubmit;
      editor.beforeSubmit = handlers.beforeSubmit;
      editor.onChange = handlers.onChange;
      editor.onSubmit = handlers.onSubmit;
      editor.onQueueSubmit = handlers.onQueueSubmit;
      harness.view.beginEditorTextPreview = () => editor.beginTextPreview();
      harness.view.getEditorText = () => editor.getText();
      harness.view.setEditorInputEnabled = (enabled) => {
        harness.view.editorEnabledUpdates.push(enabled);
        editor.setInputEnabled(enabled);
      };
      harness.view.submitEditor = vi.fn((mode) => editor.submit(mode));
      harness.controller.createSpeechTranscription = vi.fn(() => ({
        appendAudio: vi.fn(),
        finish: vi.fn(async () => "um so fix the bug"),
        abort: vi.fn(),
      }));
      return { ...harness, audioPath, editor, cleanupRequests, cleanupSockets };
    };
    const cleanedResponse = (text) =>
      Response.json({
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: JSON.stringify({ transcript: text }) }],
          },
        ],
      });

    it("cycles the style with Tab only while recording and applies it on stop", async () => {
      const cleanup = Promise.withResolvers();
      const { controller, view, session, editor, audioPath, cleanupRequests, cleanupSockets } =
        await createRecordingHarness(() => cleanup.promise);
      try {
        controller.start();
        controller.getInputHandlers().onCycleRecordingStyle();
        expect(view.status.editor).toEqual(expect.objectContaining({ mode: "normal" }));
        expect(view.status.editor).not.toHaveProperty("recordingStyle");
        editor.setText("draft ");
        await controller.onUserInput("/listen");
        expect(view.status.editor).toMatchObject({ mode: "recording", recordingStyle: "off" });
        editor.handleInput("\t");
        expect(view.status.editor.recordingStyle).toBe("default");
        editor.handleInput("\t");
        expect(view.status.editor.recordingStyle).toBe("off");
        editor.handleInput("\t");
        expect(view.status.editor.recordingStyle).toBe("default");
        expect(editor.getText()).toBe("draft ");
        await flush();
        expect(cleanupSockets).toHaveLength(2);
        expect(cleanupSockets[0].terminate).toHaveBeenCalledOnce();
        expect(JSON.parse(cleanupSockets[1].send.mock.calls[0][0])).toMatchObject({
          generate: false,
          input: [],
          store: false,
        });
        expect(cleanupRequests).toEqual([]);
        expect(controller.createSpeechTranscription).toHaveBeenCalledOnce();

        editor.handleInput("\r");
        await waitUntil(() => cleanupRequests.length === 1);
        expect(view.status.editor.mode).toBe("normal");
        expect(view.status.footer).toEqual({ type: "activity", label: expect.any(String) });
        expect(editor.getText()).toBe("draft um so fix the bug");
        expect(view.editorEnabledUpdates.at(-1)).toBe(false);
        editor.handleInput("\t");
        expect(cleanupRequests[0].body.previous_response_id).toBe("warmup");
        expect(cleanupRequests[0].body.model).toBe("gpt-6.1-terra");
        expect(JSON.parse(cleanupRequests[0].body.input).transcript).toBe("um so fix the bug");
        expect(session.send).not.toHaveBeenCalled();

        cleanup.resolve(cleanedResponse("So, fix the bug."));
        await controller.listenTransition;
        await waitUntil(() => session.send.mock.calls.length === 1);
        expect(getTauUserDisplayText(session.send.mock.calls[0][0])).toBe("draft So, fix the bug.");
        expect(view.status.footer.type).toBe("regular");
        expect(view.transcriptNotices).toEqual([]);

        await controller.toggleListenCapture();
        expect(view.status.editor).toMatchObject({ mode: "recording", recordingStyle: "off" });
        await controller.cancelListenCapture();
      } finally {
        await controller.dispose();
        await rm(audioPath, { force: true });
      }
    });

    it("keeps the transcript and does not submit when cleanup fails", async () => {
      const { controller, view, session, editor, audioPath } = await createRecordingHarness(
        async () => new Response(null, { status: 500 }),
      );
      try {
        await controller.onUserInput("/listen");
        editor.handleInput("\t");
        editor.handleInput("\r");
        await waitUntil(() => controller.listenTransition === undefined);
        expect(editor.getText()).toBe("um so fix the bug");
        expect(view.editorEnabledUpdates.at(-1)).toBe(true);
        expect(view.transcriptNotices).toEqual([
          expect.objectContaining({ text: "failed to clean up speech", tone: "error" }),
        ]);
        expect(controller.retainedListenAudio).toBeUndefined();
        expect(view.submitEditor).not.toHaveBeenCalled();
        expect(session.send).not.toHaveBeenCalled();
        expect(controller.editorHiddenSystemMessages).toHaveLength(1);
      } finally {
        await controller.dispose();
        await rm(audioPath, { force: true });
      }
    });

    it("drops pending cleanup on disposal without inserting stale text", async () => {
      const cleanup = Promise.withResolvers();
      const { controller, view, session, editor, audioPath, cleanupRequests } =
        await createRecordingHarness(() => cleanup.promise);
      try {
        editor.setText("draft");
        await controller.onUserInput("/listen");
        editor.handleInput("\t");
        controller.getInputHandlers().onToggleRecording();
        await waitUntil(() => cleanupRequests.length === 1);
        await controller.dispose();
        expect(cleanupRequests[0].signal.aborted).toBe(true);
        expect(editor.getText()).toBe("draft");
        cleanup.resolve(cleanedResponse("Stale."));
        await controller.listenTransition;
        await flush();
        expect(editor.getText()).toBe("draft");
        expect(view.editorEnabledUpdates.at(-1)).toBe(true);
        expect(view.transcriptNotices).toEqual([]);
        expect(controller.editorHiddenSystemMessages).toEqual([]);
        expect(session.send).not.toHaveBeenCalled();
        await expect(readFile(audioPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await controller.dispose();
        await rm(audioPath, { force: true });
      }
    });
  });

  it("restores the draft after a failed preview and retries without duplicating it", async () => {
    const audioPath = join(tmpdir(), `tau-preview-retry-${Date.now()}.wav`);
    await writeFile(audioPath, Buffer.alloc(2048, 1));
    const session = new FakeSession();
    const view = new FakeView();
    view.editorText = "draft ";
    const { controller } = await createControllerHarness({
      view,
      session,
    });
    const result = Promise.withResolvers();
    const transcription = { finish: () => result.promise, abort: vi.fn() };
    try {
      controller.beginListenPreview();
      const preview = controller.listenPreview;
      preview.update("provisional");
      const task = controller.transcribeListenAudioFile(
        { audioPath, durationMs: 1000, cleanupStyle: "off" },
        transcription,
      );
      await waitUntil(() => controller.activeListenTranscription === transcription);
      result.reject(new Error("disconnected"));
      await task;
      expect(view.editorText).toBe("draft ");
      expect(view.editorEnabledUpdates.at(-1)).toBe(true);
      preview.update("stale");
      expect(view.editorText).toBe("draft ");
      controller.createSpeechTranscription = () => ({ finish: async () => "final", abort() {} });
      await controller.onUserInput("/listen retry");
      expect(view.editorText).toBe("draft final");
      expect(controller.retainedListenAudio).toBeUndefined();
      expect(session.send).not.toHaveBeenCalled();
    } finally {
      await controller.dispose();
      await rm(audioPath, { force: true });
    }
  });

  it("rejects retained voice input longer than 20 minutes before provider work", async () => {
    const audioPath = join(tmpdir(), `tau-session-listen-too-long-${Date.now()}.wav`);
    await writeFile(audioPath, Buffer.alloc(2048, 1));
    const { view, controller } = await createControllerHarness({
      targetLabel: "in-process",
      deps: createMockDeps(),
    });
    controller.retainedListenAudio = {
      audioPath,
      durationMs: SPEECH_TO_TEXT_CLIENT_MAX_DURATION_MS + 1,
      cleanupStyle: "off",
    };
    controller.createSpeechTranscription = vi.fn();

    try {
      await controller.onUserInput("/listen retry");
    } finally {
      await rm(audioPath, { force: true });
    }

    expect(controller.createSpeechTranscription).not.toHaveBeenCalled();
    expect(view.transcriptNotices.at(-1)).toMatchObject({
      text: "failed to transcribe speech",
      tone: "error",
      content: [
        "audio is longer than 20 minutes",
        `recording retained at ${audioPath}`,
        "run /listen discard to delete it",
      ],
    });
  });

  it("discards retained voice input only when requested", async () => {
    const audioPath = join(tmpdir(), `tau-session-listen-discard-${Date.now()}.wav`);
    await writeFile(audioPath, Buffer.alloc(2048, 1));
    const { view, controller } = await createControllerHarness({
      targetLabel: "in-process",
      deps: createMockDeps(),
    });
    controller.retainedListenAudio = { audioPath, durationMs: 1_000, cleanupStyle: "off" };

    try {
      await controller.onUserInput("/listen discard");
      await expect(readFile(audioPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(audioPath, { force: true });
    }

    expect(view.footerNotices.at(-1)).toEqual({
      text: "discarded retained speech recording",
      tone: "default",
      durationMs: 3000,
    });
    expect(controller.retainedListenAudio).toBeUndefined();
  });

  it("keeps the previous recording when microphone startup fails", async () => {
    const retainedPath = join(tmpdir(), `tau-session-listen-failure-retained-${Date.now()}.wav`);
    const nextPath = join(tmpdir(), `tau-session-listen-failure-next-${Date.now()}.wav`);
    await writeFile(retainedPath, Buffer.alloc(2048, 1));
    const spawn = vi.fn(async (command) => {
      if (command === "mktemp") return createSpawnResult({ stdout: `${nextPath}\n` });
      if (command === "ffmpeg") {
        return createSpawnResult({ stderr: "audio device unavailable", exitCode: 1 });
      }
      throw new Error(`unexpected command: ${command}`);
    });
    const { view, controller } = await createControllerHarness({
      targetLabel: "in-process",
      deps: createMockDeps(spawn),
      config: { apiKeys: { elevenlabs: "eleven-key" } },
      speechToTextDeps: { webSocketFactory: createIdleSpeechWebSocketFactory() },
    });
    controller.retainedListenAudio = {
      audioPath: retainedPath,
      durationMs: 1_000,
      cleanupStyle: "off",
    };

    try {
      await controller.onUserInput("/listen");
      await expect(readFile(retainedPath)).resolves.toHaveLength(2048);
      expect(controller.retainedListenAudio).toEqual({
        audioPath: retainedPath,
        durationMs: 1_000,
        cleanupStyle: "off",
      });
      expect(view.transcriptNotices.at(-1).tone).toBe("error");
    } finally {
      await rm(retainedPath, { force: true });
      await rm(nextPath, { force: true });
    }
  });

  it("discards stopped voice input when interrupted during audio reading", async () => {
    const audioPath = join(tmpdir(), `tau-session-listen-stopping-${Date.now()}.wav`);
    const audio = Buffer.alloc(2048, 1);
    await writeFile(audioPath, audio);
    const session = new FakeSession();
    const view = new FakeView();
    view.editorText = "draft ";
    const { controller } = await createControllerHarness({
      view,
      session,
      targetLabel: "in-process",
    });
    const capture = Promise.withResolvers();
    const read = Promise.withResolvers();
    const readSpy = vi.spyOn(listenCapture, "readListenAudio").mockReturnValueOnce(read.promise);
    const transcription = { finish: vi.fn(), abort: vi.fn() };
    const abortController = new AbortController();
    controller.beginListenPreview();
    controller.listenPreview.update("provisional");
    controller.listenRecording = {
      audioPath,
      startedAt: Date.now(),
      stopRequested: false,
      cleanupStyle: "off",
      abortController,
      completion: capture.promise,
      transcription,
    };

    try {
      const stop = controller.runListenTransition(() => controller.stopListenCapture());
      expect(abortController.signal.aborted).toBe(true);
      expect(controller.listenRecording).toBeUndefined();
      capture.resolve();
      await waitUntil(() => readSpy.mock.calls.length > 0);
      const disposal = controller.interrupt();
      expect(view.editorText).toBe("draft ");
      capture.resolve();
      read.resolve(audio);
      await Promise.all([stop, disposal]);

      await expect(readFile(audioPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(transcription.abort).toHaveBeenCalled();
      expect(transcription.finish).not.toHaveBeenCalled();
      expect(controller.retainedListenAudio).toBeUndefined();
      expect(view.transcriptNotices).toEqual([]);
      expect(view.editorText).toBe("draft ");
      expect(view.editorEnabledUpdates.at(-1)).toBe(true);
      expect(session.send).not.toHaveBeenCalled();
    } finally {
      capture.resolve();
      read.resolve(audio);
      readSpy.mockRestore();
      await controller.dispose();
      await rm(audioPath, { force: true });
    }
  });

  it("cancels before the microphone starts when temporary file creation is pending", async () => {
    const audioPath = join(tmpdir(), `tau-session-listen-start-cancel-${Date.now()}.wav`);
    await writeFile(audioPath, Buffer.alloc(0));
    const created = Promise.withResolvers();
    const spawn = vi.fn(() => created.promise);
    const { view, controller } = await createControllerHarness({
      deps: createMockDeps(spawn),
      config: { apiKeys: { elevenlabs: "key" } },
    });
    view.editorText = "draft";
    try {
      const start = controller.onUserInput("/listen");
      await waitUntil(() => spawn.mock.calls.length === 1);
      await controller.interrupt();
      await controller.interrupt();
      expect(view.editorText).toBe("draft");
      expect(view.editorEnabledUpdates.at(-1)).toBe(true);
      created.resolve(createSpawnResult({ stdout: `${audioPath}\n` }));
      await start;
      expect(spawn).toHaveBeenCalledOnce();
      expect(view.transcriptNotices).toEqual([]);
      await expect(readFile(audioPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      created.resolve(createSpawnResult({ stdout: `${audioPath}\n` }));
      await controller.dispose();
      await rm(audioPath, { force: true });
    }
  });

  it("projects real host retry completion into speech and terminal status", async () => {
    const environment = {
      inspectSession: async ({ includeAgentContext, modelResolver }) => ({
        machine: "test",
        runtime: { bootstrap: { modelResolver } },
        promptBootstrap: {
          promptContext: {
            cwd: "/repo",
            home: "/home/user",
            platform: "linux",
            includeAgentContext,
          },
          agentsFiles: [],
          warnings: [],
          unknownSkills: [],
        },
      }),
      getToolExecutionBackend: () => createLocalToolExecutionBackend(),
      snapshot: () => ({ kind: "local", cwd: "/repo", home: "/home/user" }),
      dispose: async () => {},
    };
    const host = new LocalSessionHost({
      store: new MemorySessionStore(),
      history: new HistoryManager(new LocalHistoryStore(":memory:")),
      defaultBootstrap: {
        persona: personas[0],
        personas: [personas[0]],
        discoveredSkills: [],
        prompts: [],
        modelResolver: resolveModel,
        config: { mcpServers: {}, speechVocabulary: [] },
      },
      environment: { now: () => Date.now() },
      executionEnvironmentResolver: { resolve: async () => environment },
      includeAgentContext: false,
      getModelResolver: loadModelResolver,
    });
    let controller;
    const view = new FakeView();
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    try {
      const hosted = await host.createSession({
        executionEnvironment: { kind: "local", cwd: "/repo" },
        attributes: { source: "test" },
      });
      const session = await client.sessions.observe(hosted.sessionId);
      ({ controller } = await createControllerHarness({ session, view, deps: createMockDeps() }));
      const speak = vi.spyOn(controller, "speakLastAssistantMessage").mockResolvedValue();
      controller.start();
      await controller.onUserInput("/auto-speak on");
      const responses = [fauxAssistantMessage("first"), fauxAssistantMessage("retry")];
      hosted.runtime.agent.spec.model.stream = () => {
        const response = responses.shift();
        return {
          async *[Symbol.asyncIterator]() {},
          async result() {
            return response;
          },
        };
      };
      await hosted.send({ text: "question", mode: "steer" });
      await hosted.waitForActiveWork();
      expect(speak).toHaveBeenCalledTimes(1);
      expect(view.programStatuses.at(-1)).toBe("done");
      const reports = view.programStatuses.length;
      await hosted.retry();
      await hosted.waitForActiveWork();
      expect(speak).toHaveBeenCalledTimes(2);
      expect(view.programStatuses.slice(reports)).toEqual(["working", "done"]);
    } finally {
      await controller?.dispose();
      await client.close();
      await host.shutdown();
    }
  });

  it("stops speech on auto-speak off and before recording starts", async () => {
    const { controller } = await createControllerHarness({ deps: createMockDeps() });
    controller.start();
    const abortController = new AbortController();
    controller.speakTask = { abortController, completion: Promise.resolve() };
    await controller.onUserInput("/auto-speak off");
    expect(abortController.signal.aborted).toBe(true);
    const recordingAbort = new AbortController();
    controller.speakTask = { abortController: recordingAbort, completion: Promise.resolve() };
    const start = vi.spyOn(controller, "startListenCapture").mockImplementation(async () => {
      expect(recordingAbort.signal.aborted).toBe(true);
    });
    await controller.onUserInput("/listen");
    expect(start).toHaveBeenCalledTimes(1);
    controller.speakTask = undefined;
    await controller.dispose();
  });

  it("waits for ffplay shutdown when speech is cancelled before a write", async () => {
    const abortController = new AbortController();
    const stdin = new EventEmitter();
    stdin.destroyed = false;
    stdin.writableEnded = false;
    stdin.write = vi.fn();
    let releasePlayback;
    const spawn = vi.fn(
      (_command, _args, options) =>
        new Promise((resolve) => {
          options.signal.addEventListener(
            "abort",
            () => {
              releasePlayback = () =>
                resolve(
                  createSpawnResult({ exitCode: null, aborted: true, closeSignal: "SIGTERM" }),
                );
            },
            { once: true },
          );
          options.onSpawn?.({ stdin });
          abortController.abort();
        }),
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                status: "completed",
                content: [{ type: "output_text", text: "Spoken version." }],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(Response.json({ voice_id: "QtY3JBOUKEB5xzrRfOKc" }))
      .mockResolvedValueOnce(
        new Response(Buffer.alloc(24_000, 1), { headers: { "Content-Type": "audio/pcm" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const playback = runSpeechPlaybackTask({
        deps: createMockDeps(spawn),
        openAIApiKey: "openai-key",
        elevenLabsApiKey: "eleven-key",
        sourceText: "Original response.",
        signal: abortController.signal,
        onActivityLabel: vi.fn(),
      });
      let settled = false;
      void playback.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      await vi.waitFor(() => expect(releasePlayback).toBeTypeOf("function"));
      await Promise.resolve();
      expect(settled).toBe(false);
      releasePlayback();
      await playback;
    } finally {
      vi.unstubAllGlobals();
    }

    expect(stdin.write).not.toHaveBeenCalled();
  });

  it("aborts speech generation when ffplay exits early", async () => {
    const stdin = new EventEmitter();
    stdin.destroyed = false;
    stdin.writableEnded = false;
    stdin.write = vi.fn((_audio, callback) => {
      callback();
      return true;
    });
    const player = deferred();
    const spawn = vi.fn((_command, _args, options) => {
      options.onSpawn?.({ stdin });
      return player.promise;
    });
    const streamAborted = vi.fn();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                status: "completed",
                content: [{ type: "output_text", text: "Spoken version." }],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(Response.json({ voice_id: "QtY3JBOUKEB5xzrRfOKc" }))
      .mockImplementationOnce(async (_url, init) => {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.alloc(24_000, 1));
              init.signal.addEventListener(
                "abort",
                () => {
                  streamAborted();
                  const error = new Error("aborted");
                  error.name = "AbortError";
                  controller.error(error);
                },
                { once: true },
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "audio/pcm" } },
        );
      });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const playback = runSpeechPlaybackTask({
        deps: createMockDeps(spawn),
        openAIApiKey: "openai-key",
        elevenLabsApiKey: "eleven-key",
        sourceText: "Original response.",
        signal: new AbortController().signal,
        onActivityLabel: vi.fn(),
      });
      const rejection = expect(playback).rejects.toThrow("ffplay failed: audio sink closed");

      await vi.waitFor(() => expect(stdin.write).toHaveBeenCalledOnce());
      player.resolve(createSpawnResult({ stderr: "audio sink closed", exitCode: 1 }));

      await rejection;
    } finally {
      vi.unstubAllGlobals();
    }

    expect(streamAborted).toHaveBeenCalledOnce();
  });

  it("shows the replacement session's current state after the divider", async () => {
    const session = new FakeSession(createProtocolSnapshot({ revision: 10 }));
    const message = {
      id: "next-session-message",
      message: {
        role: "user",
        content: [{ type: "text", text: "arrived during handoff" }],
        timestamp: 1,
      },
    };
    const nextSession = new FakeSession(
      createProtocolSnapshot({ sessionId: "session-2", historyEntries: [message] }),
    );
    const view = new FakeView();
    const controller = new SessionChatController({
      config: EMPTY_CLIENT_CONFIG,
      view,
      session,
      createSession: vi.fn(async () => nextSession),
      targetLabel: "ws://host",
    });
    controller.start();

    await controller.onUserInput("/new");

    const dividerIndex = view.messages.findIndex((entry) => entry.model.type === "session_divider");
    const messageIndex = view.messages.findIndex((entry) => entry.id === message.id);
    expect(dividerIndex).toBeGreaterThanOrEqual(0);
    expect(messageIndex).toBeGreaterThan(dividerIndex);
    expect(view.messages[messageIndex]).toEqual({
      id: message.id,
      model: { type: "user", text: "arrived during handoff" },
    });
  });

  it("serializes concurrent new-session requests", async () => {
    const session = new FakeSession();
    const nextSession = new FakeSession(createProtocolSnapshot({ sessionId: "session-2" }));
    const sessionCreated = deferred();
    const createSession = vi.fn(async () => await sessionCreated.promise);
    const view = new FakeView();
    const controller = new SessionChatController({
      config: EMPTY_CLIENT_CONFIG,
      view,
      session,
      createSession,
      targetLabel: "ws://host",
    });
    controller.start();

    const firstNewSession = controller.onUserInput("/new");
    await waitUntil(() => createSession.mock.calls.length === 1);
    await controller.onUserInput("/new");

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(session.unobserve).not.toHaveBeenCalled();
    expect(view.feedback).toContainEqual({
      text: "wait for tau to become idle before submitting input",
      tone: "default",
    });

    sessionCreated.resolve(nextSession);
    await firstNewSession;

    expect(session.unobserve).toHaveBeenCalledTimes(1);
    expect(nextSession.listeners.size).toBe(1);
    expect(nextSession.ephemeralListeners.size).toBe(1);
  });

  it("keeps the current observation when session creation fails", async () => {
    const session = new FakeSession();
    const createSession = vi.fn(async () => {
      throw new Error("snapshot unavailable");
    });
    const view = new FakeView();
    const controller = new SessionChatController({
      config: EMPTY_CLIENT_CONFIG,
      view,
      session,
      createSession,
      targetLabel: "ws://host",
    });
    controller.start();

    await controller.onUserInput("/new");

    expect(session.unobserve).not.toHaveBeenCalled();
    expect(session.listeners.size).toBe(1);
    expect(view.feedback).toContainEqual({
      text: "failed to create session",
      tone: "error",
      content: ["snapshot unavailable"],
    });
  });
});
