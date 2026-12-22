import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, type FileHandle, link, open, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  applySessionBatch,
  SESSION_PROTOCOL_NOTICE_CONTENT_MAX_ENTRIES,
  type SessionProtocolBatch,
  type SessionProtocolHeader,
  type SessionProtocolSnapshot,
  sessionProtocolSnapshotSchema,
  storedSessionBatchSchema,
} from "../protocol/session_protocol.js";
import { prepareSessionCommit, sessionHeaderSchema } from "./session_store.js";

const format = "tau-session-log";
const version = 1;
const logHeaderSchema = sessionHeaderSchema.extend({
  format: z.literal(format),
  version: z.literal(version),
});

function parseHeader(value: unknown, sessionId: string): SessionProtocolHeader {
  const header = logHeaderSchema.parse(value);
  if (header.sessionId !== sessionId) throw new Error(`session log id mismatch: ${sessionId}`);
  return { sessionId, executionEnvironment: header.executionEnvironment };
}

function parseStoredBatch(raw: unknown) {
  // Earlier v1 logs stored the number of unlisted titles separately.
  if (raw && typeof raw === "object" && "events" in raw && Array.isArray(raw.events)) {
    for (const event of raw.events) {
      if (event?.type !== "notification.recorded" || !("omitted" in event)) continue;
      const omitted = z.number().int().nonnegative().parse(event.omitted);
      delete event.omitted;
      if (omitted && Array.isArray(event.titles)) {
        const shown = Math.min(
          event.titles.length,
          SESSION_PROTOCOL_NOTICE_CONTENT_MAX_ENTRIES - 1,
        );
        event.titles.splice(shown, 0, `and ${omitted + event.titles.length - shown} more`);
      }
    }
  }
  return storedSessionBatchSchema.parse(raw);
}

export async function readSessionHeader(path: string, sessionId: string) {
  const file = await open(path, "r");
  try {
    for await (const line of file.readLines()) {
      const raw = JSON.parse(line);
      if (raw?.format !== format || raw.version !== version) return undefined;
      return { ...parseHeader(raw, sessionId), lifecycle: "idle" as const };
    }
    throw new Error(`missing session log header: ${sessionId}`);
  } finally {
    await file.close();
  }
}

export class SessionLog {
  snapshot?: SessionProtocolSnapshot;
  private length = 0;
  constructor(
    readonly sessionId: string,
    readonly path: string,
  ) {}

  async scan(file: FileHandle, repair: boolean) {
    const bytes = await file.readFile();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let state: SessionProtocolHeader | SessionProtocolSnapshot | undefined;
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (end === -1) break;
      const raw = JSON.parse(decoder.decode(bytes.subarray(offset, end)));
      state = state
        ? applySessionBatch(state, parseStoredBatch(raw))
        : parseHeader(raw, this.sessionId);
      offset = end + 1;
    }
    if (!state || !("revision" in state)) throw new Error("missing initial session batch");
    sessionProtocolSnapshotSchema.parse(state);
    if (repair && offset < bytes.length) await file.truncate(offset);
    this.snapshot = state;
    this.length = offset;
  }

  async commit(header: SessionProtocolHeader, batch: SessionProtocolBatch) {
    const { snapshot, line } = prepareSessionCommit(header, batch, this.snapshot);
    if (this.snapshot) {
      await this.append(line);
      this.length += Buffer.byteLength(line);
    } else {
      const { sessionId, executionEnvironment } = snapshot;
      const first = { format, version, sessionId, executionEnvironment };
      const data = `${JSON.stringify(first)}\n${line}`;
      await this.initialize(data);
      this.length = Buffer.byteLength(data);
    }
    this.snapshot = snapshot;
  }

  private async append(line: string) {
    const file = await open(this.path, constants.O_WRONLY | constants.O_APPEND);
    try {
      if ((await file.stat()).size !== this.length) throw new Error("session log length changed");
      try {
        await file.writeFile(line);
      } catch (error) {
        await file.truncate(this.length);
        throw error;
      }
    } finally {
      await file.close();
    }
  }

  private async initialize(data: string) {
    const path = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(path, data, { flag: "wx", mode: 0o600 });
      await chmod(path, 0o600);
      // Publish both lines atomically without replacing a log that appeared after open.
      await link(path, this.path);
    } finally {
      await rm(path, { force: true });
    }
  }
}
