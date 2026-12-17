import type { SubagentStateStore } from "../core/subagents/state_store.js";
import type { SessionProtocolSnapshot } from "../protocol/session_protocol.js";
import { validateSessionProtocolResult } from "../protocol/session_protocol.js";

export type SessionHeader = Pick<
  SessionProtocolSnapshot,
  "sessionId" | "executionEnvironment" | "lifecycle"
>;

export type SessionWindowChange =
  { type: "rewind"; id: string } | { type: "handoff"; through: string };

export type SessionStoreCommitOptions = {
  window?: SessionWindowChange;
  expectedRevision?: number;
};

export interface SessionStore {
  subagentStates(sessionId: string): SubagentStateStore;
  acquireSession(sessionId: string): Promise<() => Promise<void>>;
  commitSessionSnapshot(
    snapshot: SessionProtocolSnapshot,
    options?: SessionStoreCommitOptions,
  ): Promise<void>;
  loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined>;
  listSessionHeaders(): Promise<SessionHeader[]>;
}

export function conversationEntries(snapshot: SessionProtocolSnapshot) {
  return snapshot.messages.flatMap(({ id, message, modelVisible, state }) => {
    if (
      !modelVisible ||
      state === "draft" ||
      (message.role === "system" && !("metadata" in message)) ||
      (message.role === "assistant" && !("stopReason" in message))
    )
      return [];
    return [{ id, message }];
  });
}

export class SessionStoreConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `stored session snapshot revision conflict for ${sessionId}: expected ${expectedRevision}, found ${actualRevision}`,
    );
    this.name = "SessionStoreConflictError";
  }
}

export function validateSessionStoreSnapshot(
  snapshot: SessionProtocolSnapshot,
): SessionProtocolSnapshot {
  const parsed = validateSessionProtocolResult("session.snapshot", snapshot);
  if (!parsed.ok) {
    throw new Error("session snapshot is invalid", {
      cause: new Error(parsed.error.message),
    });
  }

  return parsed.value;
}

export function assertExpectedSessionRevision(
  sessionId: string,
  expectedRevision: number | undefined,
  current: SessionProtocolSnapshot | undefined,
): void {
  if (expectedRevision === undefined) {
    return;
  }

  const actualRevision = current?.revision ?? 0;
  if (actualRevision !== expectedRevision) {
    throw new SessionStoreConflictError(sessionId, expectedRevision, actualRevision);
  }
}
