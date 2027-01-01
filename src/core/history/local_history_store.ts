import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { batchHistoryEntriesForRemote } from "./replication.js";
import {
  buildTree,
  descriptorFromRow,
  MAX_PAGE_BYTES,
  MAX_SESSION_BATCH,
  MAX_SESSION_PAGE,
  sessionFilter,
  sessionMetadata,
  sessionPage,
  treeQuery,
} from "./retrieval.js";
import type {
  HistoryEntry,
  HistoryListInput,
  HistoryListResult,
  HistoryReadInput,
  HistoryReadResult,
  HistoryRemoteTarget,
  HistoryReplicationOperation,
  HistorySessionDescriptor,
  HistorySessionRecord,
  HistoryTree,
} from "./types.js";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const SESSION_METADATA_COLUMNS = sessionMetadata("history_");

type SqlValue = string | number | null;
type SqlRow = Record<string, SqlValue>;

export type PendingReplicationOperation = {
  rowId: number;
  operation: HistoryReplicationOperation;
};

export type HistoryReplicationFailure = {
  endpoint: string;
  sessionId: string;
  operationId: string | null;
  code: string;
  message: string;
  failedAt: number;
};

export function getDefaultHistoryDatabasePath(homeDir?: string): string {
  return join(homeDir ?? homedir(), ".config", "tau", "history.sqlite");
}

export class LocalHistoryStore {
  private readonly database: DatabaseSync;

  constructor(path: string, options: { busyTimeoutMs?: number } = {}) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
      chmodSync(dirname(path), PRIVATE_DIRECTORY_MODE);
    }
    this.database = new DatabaseSync(path);
    try {
      this.database.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000}`);
      if (path !== ":memory:") chmodSync(path, PRIVATE_FILE_MODE);
      this.initialize();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  createSession(
    session: HistorySessionRecord,
    remote?: HistoryRemoteTarget,
    sourceId?: string,
  ): void {
    if (session.parentSessionId === session.sessionId) {
      throw new Error(`history session '${session.sessionId}' cannot be its own parent`);
    }
    const parentSessionId = session.parentSessionId ?? null;
    this.transaction(() => {
      const existing = this.database
        .prepare(
          "SELECT attributes_json, created_at, parent_session_id FROM history_sessions WHERE session_id = ?",
        )
        .get(session.sessionId) as SqlRow | undefined;
      const attributesJson = stableJson(session.attributes);
      if (existing) {
        if (
          existing.attributes_json !== attributesJson ||
          existing.created_at !== session.createdAt ||
          existing.parent_session_id !== parentSessionId
        ) {
          throw new Error(`history session '${session.sessionId}' has conflicting immutable data`);
        }
      } else {
        this.database
          .prepare(
            "INSERT INTO history_sessions (session_id, attributes_json, created_at, updated_at, parent_session_id) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            session.sessionId,
            attributesJson,
            session.createdAt,
            session.createdAt,
            parentSessionId,
          );
        const insertAttribute = this.database.prepare(
          "INSERT INTO history_attributes (session_id, key, value) VALUES (?, ?, ?)",
        );
        for (const [key, value] of Object.entries(session.attributes)) {
          insertAttribute.run(session.sessionId, key, value);
        }
      }

      if (remote) {
        const targetInsert = this.database
          .prepare(
            "INSERT OR IGNORE INTO history_replication_targets (session_id, endpoint) VALUES (?, ?)",
          )
          .run(session.sessionId, remote.endpoint);
        if (Number(targetInsert.changes) > 0) {
          this.enqueue(remote.endpoint, {
            id: randomUUID(),
            sessionId: session.sessionId,
            type: "create",
            session,
          });
        }
      }
      if (!existing && sourceId) {
        this.requireSession(sourceId);
        this.database
          .prepare(`INSERT INTO history_entries
          (session_id, position, entry_id, type, timestamp, payload_json, search_text)
          SELECT ?, position, entry_id, type, timestamp, payload_json, search_text
          FROM history_entries WHERE session_id = ?`)
          .run(session.sessionId, sourceId);
        if (remote) {
          const rows = this.database
            .prepare(
              "SELECT payload_json FROM history_entries WHERE session_id = ? ORDER BY position",
            )
            .iterate(session.sessionId);
          this.enqueueEntries(
            remote.endpoint,
            session.sessionId,
            rows.map((row) => JSON.parse(String(row.payload_json)) as HistoryEntry),
          );
        }
      }
    });
  }

  private enqueueEntries(endpoint: string, sessionId: string, entries: Iterable<HistoryEntry>) {
    for (const batch of batchHistoryEntriesForRemote(sessionId, entries)) {
      this.enqueue(endpoint, { id: randomUUID(), sessionId, type: "append", entries: batch });
    }
  }

  hasEntry(sessionId: string, entryId: string): boolean {
    return (
      this.database
        .prepare("SELECT 1 FROM history_entries WHERE session_id = ? AND entry_id = ?")
        .get(sessionId, entryId) !== undefined
    );
  }

  append(
    sessionId: string,
    entries: HistoryEntry[],
    remote?: HistoryRemoteTarget,
    { preserveTimestamps = false } = {},
  ): HistoryEntry[] {
    if (entries.length === 0) return [];
    return this.transaction(() => {
      this.requireSession(sessionId);
      const existingIds = new Set(
        (
          this.database
            .prepare(
              `SELECT entry_id FROM history_entries WHERE session_id = ? AND entry_id IN (${entries.map(() => "?").join(", ")})`,
            )
            .all(sessionId, ...entries.map((entry) => entry.id)) as SqlRow[]
        ).map((row) => String(row.entry_id)),
      );
      const inserted = entries.filter((entry) => !existingIds.has(entry.id));
      if (inserted.length === 0) return [];

      const lastPosition = this.database
        .prepare(
          "SELECT COALESCE(MAX(position), 0) AS position FROM history_entries WHERE session_id = ?",
        )
        .get(sessionId) as SqlRow;
      let position = Number(lastPosition.position);
      // Existing databases require a non-null search_text even without a local index.
      const insertEntry = this.database.prepare(
        "INSERT INTO history_entries (session_id, position, entry_id, type, timestamp, payload_json, search_text) VALUES (?, ?, ?, ?, ?, ?, '')",
      );
      for (const entry of inserted) {
        position += 1;
        insertEntry.run(
          sessionId,
          position,
          entry.id,
          entry.type,
          entry.timestamp,
          JSON.stringify(entry),
        );
      }
      const updatedAt = Math.max(
        ...inserted.map((entry) => entry.timestamp),
        preserveTimestamps ? 0 : Date.now(),
      );
      this.database
        .prepare("UPDATE history_sessions SET updated_at = MAX(updated_at, ?) WHERE session_id = ?")
        .run(updatedAt, sessionId);
      if (remote) this.enqueueEntries(remote.endpoint, sessionId, inserted);
      return inserted;
    });
  }

  async list(input: HistoryListInput): Promise<HistoryListResult> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_SESSION_PAGE)
      throw new Error("invalid history list limit");
    const offset = decodeOffsetCursor(input.cursor);
    const { where, order, values } = sessionFilter("history_", input);
    const rows = this.database
      .prepare(`SELECT s.*, ${SESSION_METADATA_COLUMNS}
        FROM history_sessions s ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .iterate(...values, input.limit + 1, offset);
    return sessionPage(rows, input.limit, descriptorFromRow, (count) =>
      encodeOffsetCursor(offset + count),
    );
  }

  async sessions(sessionIds: string[]): Promise<HistorySessionDescriptor[]> {
    if (sessionIds.length > MAX_SESSION_BATCH) throw new Error("too many history session IDs");
    if (!sessionIds.length) return [];
    return this.database
      .prepare(`SELECT s.*, ${SESSION_METADATA_COLUMNS} FROM history_sessions s
      WHERE s.session_id IN (${sessionIds.map(() => "?").join(", ")})`)
      .all(...sessionIds)
      .map(descriptorFromRow);
  }

  async get(sessionId: string, entryId: string): Promise<HistoryEntry> {
    const row = this.database
      .prepare("SELECT payload_json FROM history_entries WHERE session_id = ? AND entry_id = ?")
      .get(sessionId, entryId);
    if (!row) throw new Error(`history entry '${entryId}' was not found in session '${sessionId}'`);
    return JSON.parse(String(row.payload_json)) as HistoryEntry;
  }

  async tree(sessionId: string): Promise<HistoryTree> {
    return buildTree(this.database.prepare(treeQuery("history_")).all(sessionId), sessionId);
  }

  async read(input: HistoryReadInput): Promise<HistoryReadResult> {
    return this.transaction(() => {
      const sessionRow = this.database
        .prepare(
          `SELECT s.*, ${SESSION_METADATA_COLUMNS} FROM history_sessions s WHERE s.session_id = ?`,
        )
        .get(input.sessionId) as SqlRow | undefined;
      if (!sessionRow) {
        throw new Error(`history session '${input.sessionId}' was not found`);
      }
      let position = 0;
      if (input.afterEntryId !== undefined) {
        const anchor = this.database
          .prepare("SELECT position FROM history_entries WHERE session_id = ? AND entry_id = ?")
          .get(input.sessionId, input.afterEntryId);
        if (!anchor) throw new Error("history read anchor was not found");
        position = Number(anchor.position);
      } else if (input.cursor !== undefined) {
        const cursor = decodeReadCursor(input.cursor);
        const anchor = this.database
          .prepare("SELECT entry_id FROM history_entries WHERE session_id = ? AND position = ?")
          .get(input.sessionId, cursor.position);
        if (!anchor || hashEntryId(String(anchor.entry_id)) !== cursor.entryHash) {
          throw new Error("history read anchor was not found");
        }
        position = cursor.position;
      }
      const candidates = this.database
        .prepare(
          "SELECT position, octet_length(payload_json) AS payload_bytes FROM history_entries WHERE session_id = ? AND position > ? ORDER BY position LIMIT ?",
        )
        .all(input.sessionId, position, input.limit + 1) as SqlRow[];
      const selectedCount = selectHistoryReadPage(candidates, input.limit);
      const rows = this.database
        .prepare(
          "SELECT position, entry_id, payload_json FROM history_entries WHERE session_id = ? AND position > ? ORDER BY position LIMIT ?",
        )
        .all(input.sessionId, position, selectedCount) as SqlRow[];
      const last = rows.at(-1);
      return {
        session: descriptorFromRow(sessionRow),
        entries: rows.map((row) => JSON.parse(String(row.payload_json)) as HistoryEntry),
        ...(candidates.length > selectedCount && last
          ? { nextCursor: `entry:${last.position}:${hashEntryId(String(last.entry_id))}` }
          : {}),
      };
    }, "BEGIN");
  }

  listPendingOperations(endpoint: string, limit: number): PendingReplicationOperation[] {
    return (
      this.database
        .prepare(
          "SELECT id, payload_json FROM history_outbox WHERE endpoint = ? ORDER BY id LIMIT ?",
        )
        .all(endpoint, limit) as SqlRow[]
    ).map((row) => ({
      rowId: Number(row.id),
      operation: JSON.parse(String(row.payload_json)) as HistoryReplicationOperation,
    }));
  }

  acknowledgeOperations(rowIds: number[]): void {
    if (rowIds.length === 0) return;
    this.database
      .prepare(`DELETE FROM history_outbox WHERE id IN (${rowIds.map(() => "?").join(", ")})`)
      .run(...rowIds);
  }

  listPendingOperationLanes(
    endpoint: string,
    laneLimit: number,
    operationLimit: number,
  ): PendingReplicationOperation[][] {
    const lanes = this.database
      .prepare(
        `SELECT o.session_id
         FROM history_outbox o
         WHERE o.endpoint = ?
           AND NOT EXISTS (
             SELECT 1 FROM history_replication_failures f
             WHERE f.endpoint = o.endpoint AND f.session_id = o.session_id
           )
         GROUP BY o.session_id
         ORDER BY MIN(o.id)
         LIMIT ?`,
      )
      .all(endpoint, laneLimit) as SqlRow[];
    const selectOperations = this.database.prepare(
      "SELECT id, payload_json FROM history_outbox WHERE endpoint = ? AND session_id = ? ORDER BY id LIMIT ?",
    );
    return lanes.map((lane) =>
      (selectOperations.all(endpoint, String(lane.session_id), operationLimit) as SqlRow[]).map(
        (row) => ({
          rowId: Number(row.id),
          operation: JSON.parse(String(row.payload_json)) as HistoryReplicationOperation,
        }),
      ),
    );
  }

  quarantineReplicationSession(failure: HistoryReplicationFailure): void {
    this.database
      .prepare(
        `INSERT INTO history_replication_failures
           (endpoint, session_id, operation_id, code, message, failed_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint, session_id) DO UPDATE SET
           operation_id = excluded.operation_id,
           code = excluded.code,
           message = excluded.message,
           failed_at = excluded.failed_at`,
      )
      .run(
        failure.endpoint,
        failure.sessionId,
        // The persisted column is NOT NULL; an empty ID represents an unattributed failure.
        failure.operationId ?? "",
        failure.code,
        failure.message,
        failure.failedAt,
      );
  }

  clearReplicationFailure(endpoint: string, sessionId: string): void {
    this.database
      .prepare("DELETE FROM history_replication_failures WHERE endpoint = ? AND session_id = ?")
      .run(endpoint, sessionId);
  }

  listReplicationFailures(endpoint: string): HistoryReplicationFailure[] {
    return (
      this.database
        .prepare(
          `SELECT endpoint, session_id, operation_id, code, message, failed_at
           FROM history_replication_failures WHERE endpoint = ? ORDER BY failed_at, session_id`,
        )
        .all(endpoint) as SqlRow[]
    ).map((row) => ({
      endpoint: String(row.endpoint),
      sessionId: String(row.session_id),
      operationId: row.operation_id ? String(row.operation_id) : null,
      code: String(row.code),
      message: String(row.message),
      failedAt: Number(row.failed_at),
    }));
  }

  private initialize(): void {
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS history_sessions (
        session_id TEXT PRIMARY KEY,
        attributes_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        digest_title TEXT,
        digest_summary TEXT,
        digest_through_entry_id TEXT,
        parent_session_id TEXT
      );
      CREATE TABLE IF NOT EXISTS history_attributes (
        session_id TEXT NOT NULL REFERENCES history_sessions(session_id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (session_id, key)
      );
      CREATE INDEX IF NOT EXISTS history_attributes_lookup
        ON history_attributes(key, value, session_id);
      CREATE TABLE IF NOT EXISTS history_entries (
        session_id TEXT NOT NULL REFERENCES history_sessions(session_id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        entry_id TEXT NOT NULL,
        type TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        search_text TEXT NOT NULL,
        PRIMARY KEY (session_id, entry_id),
        UNIQUE (session_id, position)
      );
      CREATE INDEX IF NOT EXISTS history_entries_order
        ON history_entries(session_id, position);
      CREATE TABLE IF NOT EXISTS history_replication_targets (
        session_id TEXT NOT NULL REFERENCES history_sessions(session_id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        PRIMARY KEY (session_id, endpoint)
      );
      CREATE TABLE IF NOT EXISTS history_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint TEXT NOT NULL,
        session_id TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history_outbox_target ON history_outbox(endpoint, id);
      CREATE TABLE IF NOT EXISTS history_replication_failures (
        endpoint TEXT NOT NULL,
        session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        failed_at INTEGER NOT NULL,
        PRIMARY KEY (endpoint, session_id)
      );
    `);
    if (!this.hasColumn("history_sessions", "parent_session_id")) {
      this.transaction(() => {
        if (this.hasColumn("history_sessions", "parent_session_id")) return;
        this.database.exec("ALTER TABLE history_sessions ADD COLUMN parent_session_id TEXT");
      });
    }
    this.database.exec(
      "CREATE INDEX IF NOT EXISTS history_sessions_parent ON history_sessions(parent_session_id) WHERE parent_session_id IS NOT NULL",
    );
    const outboxColumns = new Set(
      (this.database.prepare("PRAGMA table_info(history_outbox)").all() as SqlRow[]).map((row) =>
        String(row.name),
      ),
    );
    if (!outboxColumns.has("session_id")) {
      this.transaction(() => {
        const lockedOutboxColumns = new Set(
          (this.database.prepare("PRAGMA table_info(history_outbox)").all() as SqlRow[]).map(
            (row) => String(row.name),
          ),
        );
        if (lockedOutboxColumns.has("session_id")) return;
        this.database.exec("ALTER TABLE history_outbox ADD COLUMN session_id TEXT");
        this.database.exec(
          "UPDATE history_outbox SET session_id = json_extract(payload_json, '$.sessionId')",
        );
      });
    }
    const missingSessionId = this.database
      .prepare("SELECT 1 AS found FROM history_outbox WHERE session_id IS NULL LIMIT 1")
      .get();
    if (missingSessionId) {
      throw new Error("history outbox contains an operation without a session ID");
    }
    this.database.exec(
      "CREATE INDEX IF NOT EXISTS history_outbox_lanes ON history_outbox(endpoint, session_id, id)",
    );
  }

  private hasColumn(table: string, column: string): boolean {
    return (this.database.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[]).some(
      (row) => row.name === column,
    );
  }

  private requireSession(sessionId: string): void {
    const row = this.database
      .prepare("SELECT 1 AS found FROM history_sessions WHERE session_id = ?")
      .get(sessionId);
    if (!row) throw new Error(`history session '${sessionId}' was not created`);
  }

  private enqueue(endpoint: string, operation: HistoryReplicationOperation): void {
    this.database
      .prepare("INSERT INTO history_outbox (endpoint, session_id, payload_json) VALUES (?, ?, ?)")
      .run(endpoint, operation.sessionId, JSON.stringify(operation));
  }

  private transaction<T>(
    handler: () => T,
    begin: "BEGIN" | "BEGIN IMMEDIATE" = "BEGIN IMMEDIATE",
  ): T {
    this.database.exec(begin);
    try {
      const result = handler();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function stableJson(value: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))),
  );
}

function selectHistoryReadPage(candidates: SqlRow[], limit: number): number {
  let count = 0;
  let bytes = 0;
  for (const candidate of candidates.slice(0, limit)) {
    const nextBytes = bytes + Number(candidate.payload_bytes) + 1;
    if (count > 0 && nextBytes > MAX_PAGE_BYTES) break;
    count += 1;
    bytes = nextBytes;
  }
  return count;
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset })).toString("base64url");
}

function decodeOffsetCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      offset?: unknown;
    };
    if (Number.isSafeInteger(parsed.offset) && Number(parsed.offset) >= 0) {
      return Number(parsed.offset);
    }
  } catch {}
  throw new Error("invalid history list cursor");
}

function hashEntryId(entryId: string): string {
  return createHash("sha256").update(entryId).digest("hex");
}

function decodeReadCursor(cursor: string): { position: number; entryHash: string } {
  const match = /^entry:([1-9][0-9]{0,15}):([0-9a-f]{64})$/.exec(cursor);
  const position = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(position)) throw new Error("invalid history read cursor");
  return { position, entryHash: match[2]! };
}
