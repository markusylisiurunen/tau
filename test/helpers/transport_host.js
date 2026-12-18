import { vi } from "vitest";
import {
  applySessionProtocolDelta,
  mainAgent,
  SESSION_PROTOCOL_VERSION,
} from "../../dist/protocol/session_protocol.js";
import { createProtocolExecResult, createProtocolSnapshot } from "./session_protocol_fixtures.js";

export function createHost(options = {}) {
  const sessions = new Map();
  let nextSessionId = 1;
  function createSession(
    { holdWork = false, ephemeralSubmitError } = options.sessionOptions ?? {},
  ) {
    const sessionId = `session-${nextSessionId++}`;
    const listeners = new Set();
    let snapshot = createProtocolSnapshot({ sessionId });
    let nextMessageId = 1;
    function publish(changes, cause = { type: "user-message" }) {
      const delta = {
        version: SESSION_PROTOCOL_VERSION,
        type: "session.delta",
        sessionId,
        fromRevision: snapshot.revision,
        toRevision: snapshot.revision + 1,
        cause,
        changes,
      };
      snapshot = applySessionProtocolDelta(snapshot, delta);
      for (const listener of listeners) listener(delta);
    }
    const session = {
      sessionId,
      onDelta(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      onEphemeral: () => () => {},
      subagentActivities: () => ({ revision: 1, agents: {} }),
      onSubagentActivities: () => () => {},
      async send({ text, mode }) {
        const messageId = `history-${nextMessageId++}`;
        const running = mainAgent(snapshot).lifecycle === "running";
        const accepted = {
          type: "input.accepted",
          agentId: sessionId,
          input: { id: messageId, text, mode },
        };
        const consumed = { type: "input.consumed", agentId: sessionId, messageId, timestamp: 1 };
        publish(running ? [accepted] : [accepted, consumed]);
        if (!running && !holdWork)
          publish([{ type: "agent.idle", agentId: sessionId, reason: { status: "completed" } }]);
        return { messageId };
      },
      async retry() {},
      async cancelPendingMessages() {
        const { messages: cancelled } = mainAgent(snapshot).pendingUserMessages;
        publish([{ type: "input.cancelled", agentId: sessionId, ids: cancelled.map((m) => m.id) }]);
        return { cancelled };
      },
      async compact() {
        publish(
          [
            {
              type: "context.compacted",
              agentId: sessionId,
              messageId: "summary",
              through: mainAgent(snapshot).messages.at(-1).id,
              summary: { role: "user", content: [{ type: "text", text: "summary" }], timestamp: 2 },
            },
          ],
          { type: "compaction", kind: "manual" },
        );
        return { revision: snapshot.revision };
      },
      async reload() {
        publish(
          [
            {
              type: "environment.resolved",
              catalog: snapshot.catalog,
              unavailable: {},
              prompt: snapshot.bootstrap.prompt,
              systemPrompt: "reloaded",
            },
          ],
          { type: "configuration" },
        );
        return {
          revision: snapshot.revision,
          warnings: [],
          counts: { personas: 1, prompts: 1, skills: 0 },
        };
      },
      async setPersona(personaId) {
        publish([{ type: "settings.changed", settings: { ...snapshot.settings, personaId } }], {
          type: "configuration",
        });
        return { revision: snapshot.revision };
      },
      async interrupt() {
        const interrupted = session.interruptActiveWork();
        return { interrupted, cancelled: [] };
      },
      interruptActiveWork: vi.fn(() => {
        if (mainAgent(snapshot).lifecycle !== "running") return false;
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
    sessions.set(sessionId, session);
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
