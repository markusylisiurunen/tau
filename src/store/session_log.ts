import { randomUUID } from "node:crypto";
import { chmod, type FileHandle, open, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  applySessionProtocolDelta,
  createSessionProtocolDeltaMessage,
  type SessionProtocolDeltaMessage,
  type SessionProtocolSnapshot as Snapshot,
  sessionProtocolDeltaMessageSchema,
  sessionSnapshotFields,
} from "../protocol/session_protocol.js";
import { validateSessionStoreSnapshot } from "./session_store.js";

const header = z.strictObject({
  format: z.literal("tau-session-log"),
  version: z.literal(2),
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

function reset(snapshot: Snapshot) {
  return createSessionProtocolDeltaMessage({
    sessionId: snapshot.sessionId,
    fromRevision: null,
    toRevision: snapshot.revision,
    cause: { type: "resync" },
    delta: { type: "snapshot.reset", snapshot },
  });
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
      } else {
        const event = sessionProtocolDeltaMessageSchema.parse(raw) as SessionProtocolDeltaMessage;
        if (
          event.sessionId !== this.sessionId ||
          event.toRevision <= (this.snapshot?.revision ?? 0)
        )
          throw new Error("invalid session event order");
        if (event.delta.type === "snapshot.reset") this.snapshot = event.delta.snapshot;
        else {
          if (
            !this.snapshot ||
            event.fromRevision === null ||
            event.fromRevision < this.snapshot.revision
          )
            throw new Error("missing session event predecessor");
          // Live text deltas advance the wire revision but are never written to disk.
          this.snapshot.revision = event.fromRevision;
          this.snapshot = applySessionProtocolDelta(this.snapshot, event);
        }
      }
      this.length = end + 1;
    }
    if (!this.snapshot) throw new Error("missing initial session state");
    validateSessionStoreSnapshot(this.snapshot);
  }

  async commit(next: Snapshot, event: SessionProtocolDeltaMessage = reset(next)) {
    if (event.sessionId !== this.sessionId || event.toRevision !== next.revision)
      throw new Error("session event does not match stored state");
    if (!this.snapshot) return this.initialize(next);
    if (next.revision <= this.snapshot.revision)
      throw new Error("session revision did not advance");
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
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
    this.snapshot = next;
  }

  async initialize(next: Snapshot) {
    const path = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const first = header.parse({
      format: "tau-session-log",
      version: 2,
      sessionId: this.sessionId,
      executionEnvironment: next.executionEnvironment,
    });
    const data = `${JSON.stringify(first)}\n${JSON.stringify(reset(next))}\n`;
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
