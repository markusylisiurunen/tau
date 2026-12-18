import type { HistoryEntry } from "../core/agent/agent_runtime.js";
import type {
  SessionProtocolAgent,
  SessionProtocolDeltaMessage,
  SessionProtocolMessage,
  SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import { mainAgent, validateSessionProtocolResult } from "../protocol/session_protocol.js";

export type SessionHeader = Pick<SessionProtocolSnapshot, "sessionId" | "executionEnvironment"> &
  Pick<SessionProtocolAgent, "lifecycle">;

export type SessionStoreCommitOptions = {
  event?: SessionProtocolDeltaMessage;
  expectedRevision?: number;
};

export interface SessionStore {
  acquireSession(sessionId: string): Promise<() => Promise<void>>;
  commitSessionSnapshot(
    snapshot: SessionProtocolSnapshot,
    options?: SessionStoreCommitOptions,
  ): Promise<void>;
  loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined>;
  listSessionHeaders(): Promise<SessionHeader[]>;
}

export function conversationEntries(snapshot: Pick<SessionProtocolAgent, "messages">, all = false) {
  return snapshot.messages.flatMap(({ id, message, modelVisible, state }) => {
    if (
      (!all && !modelVisible) ||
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

export function storedMessage(entry: HistoryEntry): SessionProtocolMessage {
  return {
    id: entry.id,
    message: entry.message as SessionProtocolMessage["message"],
    state: "committed",
    modelVisible: true,
  };
}

// A stored session has no bound environment. Opening it supplies these live fields.
export function unboundEnvironment(model: SessionProtocolSnapshot["bootstrap"]["model"]) {
  return {
    unavailable: {},
    catalog: {
      personas: [],
      prompts: [],
      skills: [],
      mcp: { status: "available" as const, servers: [] },
      speechVocabulary: [],
    },
    bootstrap: { model, prompt: { environmentTag: "" } },
  };
}

export function durableSnapshot(snapshot: SessionProtocolSnapshot): SessionProtocolSnapshot {
  const main = mainAgent(snapshot);
  return {
    ...snapshot,
    ...unboundEnvironment(snapshot.bootstrap.model),
    agents: {
      ...snapshot.agents,
      [main.id]: { ...main, messages: main.messages.filter((entry) => entry.id !== "system") },
    },
  };
}
