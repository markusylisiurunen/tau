import {
  mainAgent,
  type SessionProtocolBatch,
  type SessionProtocolHeader,
  type SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import { prepareSessionCommit, type SessionHeader, type SessionStore } from "./session_store.js";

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

  async commitSessionBatch(
    header: SessionProtocolHeader,
    batch: SessionProtocolBatch,
  ): Promise<void> {
    const { snapshot } = prepareSessionCommit(header, batch, this.snapshots.get(header.sessionId));
    this.snapshots.set(header.sessionId, snapshot);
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
