import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  applySessionBatch,
  type SessionProtocolAgent,
  type SessionProtocolBatch,
  type SessionProtocolHeader,
  type SessionProtocolSnapshot,
  sessionProtocolExecutionEnvironmentSnapshotSchema,
  storedSessionBatchSchema,
} from "../protocol/session_protocol.js";

export type SessionHeader = SessionProtocolHeader & Pick<SessionProtocolAgent, "lifecycle">;

export interface SessionStore {
  acquireSession(sessionId: string): Promise<() => Promise<void>>;
  commitSessionBatch(header: SessionProtocolHeader, batch: SessionProtocolBatch): Promise<void>;
  loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined>;
  listSessionHeaders(): Promise<SessionHeader[]>;
}

export class SessionStoreConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `stored session revision conflict for ${sessionId}: expected ${expectedRevision}, found ${actualRevision}`,
    );
    this.name = "SessionStoreConflictError";
  }
}

export const sessionHeaderSchema = z.strictObject({
  sessionId: z.string().min(1),
  executionEnvironment: sessionProtocolExecutionEnvironmentSnapshotSchema,
});

export function prepareSessionCommit(
  { sessionId, executionEnvironment }: SessionProtocolHeader,
  batch: SessionProtocolBatch,
  previous: SessionProtocolSnapshot | undefined,
) {
  const actualRevision = previous?.revision ?? 0;
  if (actualRevision !== batch.fromRevision) {
    throw new SessionStoreConflictError(sessionId, batch.fromRevision, actualRevision);
  }
  if (previous && !isDeepStrictEqual(previous.executionEnvironment, executionEnvironment)) {
    throw new Error(`session execution environment changed: ${sessionId}`);
  }
  const base = previous ?? sessionHeaderSchema.parse({ sessionId, executionEnvironment });
  // Reduce the bytes we persist so even opaque provider fields are detached from the caller.
  const line = `${JSON.stringify(storedSessionBatchSchema.parse(batch))}\n`;
  return { snapshot: applySessionBatch(base, JSON.parse(line)), line };
}
