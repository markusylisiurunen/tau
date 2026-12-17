import {
  createMemorySubagentStateStore,
  type SubagentStateStore,
} from "../core/subagents/state_store.js";
import type { SessionProtocolSnapshot } from "../protocol/session_protocol.js";
import {
  assertExpectedSessionRevision,
  conversationEntries,
  type SessionHeader,
  type SessionStore,
  type SessionStoreCommitOptions,
  validateSessionStoreSnapshot,
} from "./session_store.js";

export class MemorySessionStore implements SessionStore {
  private readonly snapshots = new Map<string, SessionProtocolSnapshot>();
  private readonly leases = new Set<string>();

  private readonly states = new Map<string, SubagentStateStore>();
  subagentStates(sessionId: string): SubagentStateStore {
    const states = this.states.get(sessionId) ?? createMemorySubagentStateStore();
    this.states.set(sessionId, states);
    return states;
  }

  async acquireSession(sessionId: string): Promise<() => Promise<void>> {
    if (this.leases.has(sessionId)) throw new Error(`session is already in use: ${sessionId}`);
    this.leases.add(sessionId);
    return async () => {
      this.leases.delete(sessionId);
    };
  }

  async commitSessionSnapshot(
    snapshot: SessionProtocolSnapshot,
    options: SessionStoreCommitOptions = {},
  ): Promise<void> {
    const validated = validateSessionStoreSnapshot(snapshot);
    assertExpectedSessionRevision(
      validated.sessionId,
      options.expectedRevision,
      this.snapshots.get(validated.sessionId),
    );
    this.subagentStates(validated.sessionId)
      .transcript(validated.sessionId)
      .update(
        conversationEntries(validated),
        options.window?.type === "handoff" ? options.window.through : undefined,
      );
    this.snapshots.set(validated.sessionId, cloneSessionSnapshot(validated));
  }

  async loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined> {
    const snapshot = this.snapshots.get(sessionId);
    return snapshot ? cloneSessionSnapshot(snapshot) : undefined;
  }

  async listSessionHeaders(): Promise<SessionHeader[]> {
    return [...this.snapshots.values()].map(({ sessionId, executionEnvironment, lifecycle }) => ({
      sessionId,
      executionEnvironment: structuredClone(executionEnvironment),
      lifecycle,
    }));
  }
}

function cloneSessionSnapshot(snapshot: SessionProtocolSnapshot): SessionProtocolSnapshot {
  return structuredClone(snapshot);
}
