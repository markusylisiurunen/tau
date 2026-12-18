import { vi } from "vitest";
import { SESSION_PROTOCOL_VERSION } from "../../dist/protocol/session_protocol.js";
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
    function publish(update) {
      const fromRevision = snapshot.revision;
      snapshot = { ...snapshot, ...update, revision: fromRevision + 1 };
      for (const listener of listeners) {
        listener({
          version: SESSION_PROTOCOL_VERSION,
          type: "session.delta",
          sessionId,
          fromRevision,
          toRevision: snapshot.revision,
          cause: { type: "resync" },
          delta: { type: "snapshot.reset", snapshot },
        });
      }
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
        if (snapshot.lifecycle === "running") {
          publish({
            pendingUserMessages: {
              revision: snapshot.pendingUserMessages.revision + 1,
              messages: [...snapshot.pendingUserMessages.messages, { id: messageId, text, mode }],
            },
          });
        } else {
          publish(
            createProtocolSnapshot({
              sessionId,
              lifecycle: holdWork ? "running" : "idle",
              idleReason: holdWork ? null : { status: "completed" },
              historyEntries: [
                { id: messageId, message: { role: "user", content: [{ type: "text", text }] } },
              ],
            }),
          );
        }
        return { messageId };
      },
      async retry() {},
      async cancelPendingMessages() {
        const { messages: cancelled, revision } = snapshot.pendingUserMessages;
        publish({ pendingUserMessages: { revision: revision + 1, messages: [] } });
        return { cancelled };
      },
      async interrupt() {
        const interrupted = session.interruptActiveWork();
        return { interrupted, cancelled: [] };
      },
      interruptActiveWork: vi.fn(() => {
        if (snapshot.lifecycle !== "running") return false;
        publish({ lifecycle: "idle", idleReason: { status: "interrupted" } });
        return true;
      }),
      async waitForActiveWork() {},
      async exec() {
        return createProtocolExecResult({ output: "/repo\n" });
      },
      async submitEphemeralThread() {
        throw ephemeralSubmitError;
      },
      async snapshot() {
        return snapshot;
      },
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
