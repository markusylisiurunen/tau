import {
  applySessionProtocolDelta,
  mainAgent,
  type SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import {
  assertExpectedSessionRevision,
  durableSnapshot,
  type SessionHeader,
  type SessionStore,
  type SessionStoreCommitOptions,
  validateSessionStoreSnapshot,
} from "./session_store.js";

export class MemorySessionStore implements SessionStore {
  private readonly snapshots = new Map<string, SessionProtocolSnapshot>();
  private readonly leases = new Set<string>();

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
    const previous = this.snapshots.get(snapshot.sessionId);
    assertExpectedSessionRevision(snapshot.sessionId, options.expectedRevision, previous);
    if (options.event && (!previous || options.event.toRevision !== snapshot.revision))
      throw new Error("session event does not match stored state");
    const next =
      previous && options.event
        ? applySessionProtocolDelta(previous, options.event)
        : durableSnapshot(validateSessionStoreSnapshot(snapshot));
    this.snapshots.set(snapshot.sessionId, next);
  }

  async loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined> {
    return structuredClone(this.snapshots.get(sessionId));
  }

  async listSessionHeaders(): Promise<SessionHeader[]> {
    return [...this.snapshots.values()].map((snapshot) => ({
      sessionId: snapshot.sessionId,
      executionEnvironment: structuredClone(snapshot.executionEnvironment),
      lifecycle: mainAgent(snapshot).lifecycle,
    }));
  }
}
