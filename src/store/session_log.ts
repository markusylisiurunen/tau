import { randomUUID } from "node:crypto";
import { chmod, type FileHandle, open, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  applySessionProtocolDelta,
  createSessionProtocolDeltaMessage,
  type SessionProtocolDeltaMessage,
  type SessionProtocolSnapshot as Snapshot,
  sessionSnapshotFields,
} from "../protocol/session_protocol.js";
import {
  durableSnapshot,
  unboundEnvironment,
  validateSessionStoreSnapshot,
} from "./session_store.js";

const header = z.strictObject({
  format: z.literal("tau-session-log"),
  version: z.literal(3),
  sessionId: z.string().min(1),
  executionEnvironment: sessionSnapshotFields.executionEnvironment,
});

export async function readSessionHeader(path: string, sessionId: string) {
  const file = await open(path, "r");
  try {
    for await (const line of file.readLines()) {
      const value = header.parse(JSON.parse(line));
      if (value.sessionId !== sessionId) throw new Error("session id mismatch");
      return { executionEnvironment: value.executionEnvironment, lifecycle: "idle" as const };
    }
    throw new Error("missing session log header");
  } finally {
    await file.close();
  }
}

export class SessionLog {
  snapshot?: Snapshot;
  private length = 0;
  constructor(
    readonly sessionId: string,
    readonly path: string,
  ) {}

  async scan(file: FileHandle, repair: boolean) {
    const bytes = await file.readFile();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (this.length < bytes.length) {
      const end = bytes.indexOf(10, this.length);
      if (end === -1) {
        if (repair) await file.truncate(this.length);
        break;
      }
      const raw = JSON.parse(decoder.decode(bytes.subarray(this.length, end)));
      if (this.length === 0) {
        if (header.parse(raw).sessionId !== this.sessionId) throw new Error("session id mismatch");
      } else if (!this.snapshot) {
        if (raw.type !== "session.created" || raw.sessionId !== this.sessionId)
          throw new Error("invalid initial session state");
        this.snapshot = validateSessionStoreSnapshot({ ...raw, ...unboundEnvironment(raw.model) });
      } else {
        const event = createSessionProtocolDeltaMessage({ ...raw, sessionId: this.sessionId });
        this.snapshot = applySessionProtocolDelta(this.snapshot, event);
      }
      this.length = end + 1;
    }
    if (!this.snapshot) throw new Error("missing initial session state");
    validateSessionStoreSnapshot(this.snapshot);
  }

  async commit(next: Snapshot, event?: SessionProtocolDeltaMessage) {
    if (this.snapshot && next.revision <= this.snapshot.revision)
      throw new Error("session revision did not advance");
    if (!event) return this.initialize(next);
    if (!this.snapshot || event.sessionId !== this.sessionId || event.toRevision !== next.revision)
      throw new Error("session event does not match stored state");
    const stored = applySessionProtocolDelta(this.snapshot, event);
    const { fromRevision, toRevision, cause, changes } = event;
    const bytes = Buffer.from(`${JSON.stringify({ fromRevision, toRevision, cause, changes })}\n`);
    const file = await open(this.path, "a");
    try {
      try {
        await file.writeFile(bytes);
      } catch (error) {
        await file.truncate(this.length);
        throw error;
      }
    } finally {
      await file.close();
    }
    this.length += bytes.length;
    this.snapshot = stored;
  }

  async initialize(snapshot: Snapshot) {
    const next = durableSnapshot(snapshot);
    const path = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const first = header.parse({
      format: "tau-session-log",
      version: 3,
      sessionId: this.sessionId,
      executionEnvironment: next.executionEnvironment,
    });
    const { catalog: _, unavailable: __, bootstrap, ...state } = next;
    const initial = { type: "session.created", ...state, model: bootstrap.model };
    const data = `${JSON.stringify(first)}\n${JSON.stringify(initial)}\n`;
    try {
      await writeFile(path, data, { flag: "wx", mode: 0o600 });
      await chmod(path, 0o600);
      await rename(path, this.path);
      this.length = Buffer.byteLength(data);
      this.snapshot = next;
    } finally {
      await rm(path, { force: true });
    }
  }
}
