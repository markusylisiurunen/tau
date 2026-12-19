import { randomUUID } from "node:crypto";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import {
  applySessionProtocolDelta,
  createSessionProtocolDeltaMessage,
  currentEntries,
  mainAgent,
} from "../../dist/protocol/session_protocol.js";
import { createProtocolExecResult, createProtocolSnapshot } from "./session_protocol_fixtures.js";

export function createTransportSession(sessionId, { holdWork = false, ephemeralSubmitError } = {}) {
  const listeners = new Set();
  let snapshot = createProtocolSnapshot({ sessionId });
  function publish(events) {
    const delta = createSessionProtocolDeltaMessage({
      sessionId,
      fromRevision: snapshot.revision,
      toRevision: snapshot.revision + 1,
      events: events.map((event) => ({ timestamp: Date.now(), ...event })),
    });
    snapshot = applySessionProtocolDelta(snapshot, delta);
    for (const listener of listeners) listener(delta);
  }
  function cancelPending() {
    const { messages } = mainAgent(snapshot).pendingUserMessages;
    if (messages.length) {
      publish([
        { type: "input.cancelled", agentId: sessionId, messageIds: messages.map((m) => m.id) },
      ]);
    }
    return messages;
  }
  const session = {
    sessionId,
    get isRunning() {
      return mainAgent(snapshot).lifecycle === "running";
    },
    publish,
    onDelta(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    onEphemeral: () => () => {},
    subagentActivities: () => ({ revision: 1, agents: {} }),
    onSubagentActivities: () => () => {},
    async send({ text, mode, clientKey }) {
      const messageId = randomUUID();
      const accepted = {
        type: "input.accepted",
        agentId: sessionId,
        messageId,
        mode,
        content: [{ type: "text", text }],
        ...(clientKey === undefined ? {} : { clientKey }),
      };
      const recorded = { type: "input.recorded", agentId: sessionId, messageId };
      if (session.isRunning) publish([accepted]);
      else if (mode === "record") publish([accepted, recorded]);
      else {
        publish([accepted, { type: "agent.started", agentId: sessionId }]);
        if (holdWork) publish([recorded]);
        else {
          const assistantId = randomUUID();
          const { content, ...metadata } = fauxAssistantMessage("done");
          publish([
            recorded,
            { type: "assistant.started", agentId: sessionId, messageId: assistantId },
            {
              type: "assistant.completed",
              agentId: sessionId,
              messageId: assistantId,
              content,
              metadata,
            },
            { type: "agent.idle", agentId: sessionId, reason: { status: "completed" } },
          ]);
        }
      }
      return { messageId };
    },
    async retry() {},
    async cancelPendingMessages() {
      return { cancelled: cancelPending() };
    },
    async compact() {
      publish([
        {
          type: "context.compacted",
          agentId: sessionId,
          messageId: "summary",
          throughMessageId: currentEntries(mainAgent(snapshot)).at(-1).id,
          content: [{ type: "text", text: "summary" }],
        },
      ]);
      return { revision: snapshot.revision };
    },
    async reload() {
      const { policy, prompt } = mainAgent(snapshot);
      publish([
        {
          type: "instructions.changed",
          agentId: sessionId,
          prompt: { ...prompt, shared: "reloaded" },
          policy,
        },
        { type: "context.keyChanged", agentId: sessionId, modelContextKey: "reloaded-context" },
      ]);
      return {
        revision: snapshot.revision,
        warnings: [],
        counts: { personas: 1, prompts: 1, skills: 0 },
      };
    },
    async setPersona(personaId) {
      const settings = { ...mainAgent(snapshot).settings, personaId };
      publish([{ type: "settings.changed", agentId: sessionId, settings }]);
      return { revision: snapshot.revision };
    },
    async setReasoning(reasoning) {
      const settings = { ...mainAgent(snapshot).settings, reasoning };
      publish([{ type: "settings.changed", agentId: sessionId, settings }]);
      return { revision: snapshot.revision, settings };
    },
    async interrupt() {
      const cancelled = cancelPending();
      const interrupted = session.interruptActiveWork();
      return { interrupted, cancelled };
    },
    interruptActiveWork: vi.fn(() => {
      if (!session.isRunning) return false;
      cancelPending();
      publish([{ type: "agent.idle", agentId: sessionId, reason: { status: "interrupted" } }]);
      return true;
    }),
    async waitForActiveWork() {},
    async exec() {
      return createProtocolExecResult({ output: "/repo\n" });
    },
    async submitEphemeralThread() {
      throw ephemeralSubmitError;
    },
    snapshot: vi.fn(async () => snapshot),
  };
  return session;
}

export function createHost(options = {}) {
  const sessions = new Map();
  let nextSessionId = 1;
  function createSession(sessionOptions = options.sessionOptions) {
    const session = createTransportSession(`session-${nextSessionId++}`, sessionOptions);
    sessions.set(session.sessionId, session);
    return session;
  }
  return {
    sessions,
    createSession,
    host: {
      async createSession() {
        return createSession();
      },
      async observeSession(sessionId) {
        return sessions.get(sessionId);
      },
      releaseSession() {},
      async shutdown() {
        sessions.clear();
      },
    },
  };
}
