import { setTimeout as delay } from "node:timers/promises";
import { RemoteHistoryClient, RemoteHistoryError } from "./remote_history_client.js";
import { type HistoryStore, ThreadedHistoryStore } from "./threaded_history_store.js";
import type {
  HistoryEntry,
  HistoryQuery,
  HistoryRemoteTarget,
  HistorySessionRecord,
} from "./types.js";

const REPLICATION_BATCH_SIZE = 10;
const REPLICATION_LANE_BATCH_SIZE = 10;
const REPLICATION_BATCH_BYTES = 6 * 1024 * 1024;
const REPLICATION_TIMEOUT_MS = 15_000;
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const FLUSH_TIMEOUT_MS = 2_000;
const PERMANENT_REPLICATION_ERROR_CODES = new Set([
  "immutable_conflict",
  "invalid_request",
  "not_found",
  "request_too_large",
]);

export type HistoryReplicationFailureDiagnostic = {
  event: "history_replication_failed";
  endpoint: string;
  sessionId?: string;
  operationId?: string;
  quarantined?: true;
  error: {
    status?: number;
    code?: string;
    message: string;
  };
};

export type HistoryRecordingDiagnostic = {
  event: "history_recording";
  status: "delayed" | "dropped" | "recovered";
  sessionId: string;
  pendingOperations: number;
  pendingBytes: number;
  message: string;
};

export type HistoryDiagnostic = HistoryReplicationFailureDiagnostic | HistoryRecordingDiagnostic;

export type HistoryManagerOptions = {
  reportReplicationFailure?: (diagnostic: HistoryReplicationFailureDiagnostic) => void;
  reportRecording?: (diagnostic: HistoryRecordingDiagnostic) => void;
  maxPendingBytes?: number;
  requireCompleteRecording?: boolean;
};

type RecordingChange =
  { type: "register"; sourceId?: string } | { type: "append"; entries: HistoryEntry[] };
type PendingRecording = {
  session: HistorySessionRecord;
  remote?: HistoryRemoteTarget;
  change: RecordingChange;
  bytes: number;
};

export type HistorySessionWriter = {
  append(entries: HistoryEntry[]): string | undefined;
};

export class HistoryManager {
  private readonly replicationRuns = new Map<string, Promise<void>>();
  private readonly replicationRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly targets = new Map<string, HistoryRemoteTarget>();
  private readonly pending: PendingRecording[] = [];
  private pendingBytes = 0;
  private recording: Promise<void> | undefined;
  private closed = false;
  private delayed = false;
  private lastDropDiagnostic = 0;
  private readonly recordingFailures = new Map<string, string>();
  private readonly stop = new AbortController();
  private readonly reportReplicationFailure: NonNullable<
    HistoryManagerOptions["reportReplicationFailure"]
  >;

  constructor(
    private readonly local: HistoryStore,
    private readonly options: HistoryManagerOptions = {},
  ) {
    this.reportReplicationFailure = options.reportReplicationFailure ?? (() => {});
  }

  static open(path: string, options: HistoryManagerOptions = {}): HistoryManager {
    return new HistoryManager(new ThreadedHistoryStore(path), options);
  }

  openSession(
    session: HistorySessionRecord,
    remote?: HistoryRemoteTarget,
    sourceId?: string,
  ): HistorySessionWriter {
    const record = structuredClone(session);
    const target = remote ? { ...remote } : undefined;
    this.enqueue(record, { type: "register", sourceId }, target);
    return {
      append: (entries) =>
        entries.length === 0
          ? undefined
          : this.enqueue(record, { type: "append", entries }, target),
    };
  }

  query(remote?: HistoryRemoteTarget): HistoryQuery {
    if (remote) return new RemoteHistoryClient(remote);
    const beforeQuery = async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      await this.flushRecording();
      signal?.throwIfAborted();
    };
    return {
      list: async (input, signal) => {
        await beforeQuery(signal);
        return this.local.list(input);
      },
      read: async (input, signal) => {
        await beforeQuery(signal);
        return this.local.read(input);
      },
      sessions: async (sessionIds, signal) => {
        await beforeQuery(signal);
        return this.local.sessions(sessionIds);
      },
      get: async (sessionId, entryId, signal) => {
        await beforeQuery(signal);
        return this.local.get(sessionId, entryId);
      },
      tree: async (sessionId, signal) => {
        await beforeQuery(signal);
        return this.local.tree(sessionId);
      },
    };
  }

  async flush(): Promise<void> {
    await this.bounded(async () => {
      await this.recording;
      await Promise.allSettled([...this.replicationRuns.values()]);
    });
    if (
      this.options.requireCompleteRecording &&
      (this.recordingFailures.size > 0 || this.pending.length > 0)
    ) {
      throw new Error("local history recording is incomplete");
    }
  }

  async settleSession(sessionId: string): Promise<void> {
    await this.flushRecording();
    const failure = this.recordingFailures.get(sessionId);
    if (failure) throw new Error(`local history recording failed for '${sessionId}': ${failure}`);
    if (this.pending.some((item) => item.session.sessionId === sessionId)) {
      throw new Error(`local history recording is pending for '${sessionId}'`);
    }
  }

  async retryReplication(target: HistoryRemoteTarget, sessionId: string): Promise<void> {
    await this.replicationRuns.get(target.endpoint);
    await this.local.clearReplicationFailure(target.endpoint, sessionId);
    await this.syncReplication(target);
  }

  async syncReplication(target: HistoryRemoteTarget): Promise<void> {
    this.scheduleReplication(target);
    await this.replicationRuns.get(target.endpoint);
  }

  close(): void {
    if (this.closed) return;
    if (this.pending[0])
      this.reportRecording(
        "dropped",
        this.pending[0].session.sessionId,
        "host closed with pending history",
      );
    this.closed = true;
    this.stop.abort();
    for (const timer of this.replicationRetries.values()) clearTimeout(timer);
    this.replicationRetries.clear();
    this.pending.length = 0;
    this.pendingBytes = 0;
    try {
      void Promise.resolve(this.local.close()).catch(() => {});
    } catch {
      // History shutdown must not prevent the host from closing.
    }
  }

  private enqueue(
    session: HistorySessionRecord,
    change: RecordingChange,
    remote?: HistoryRemoteTarget,
  ): string | undefined {
    if (this.closed) return "history manager is closed";
    const bytes = Buffer.byteLength(JSON.stringify({ session, change }));
    if (this.pendingBytes + bytes > (this.options.maxPendingBytes ?? MAX_PENDING_BYTES)) {
      const message = "history buffer is full; this change was dropped";
      this.reportRecording("dropped", session.sessionId, message);
      return message;
    }
    this.pending.push({ session, change: structuredClone(change), remote, bytes });
    this.pendingBytes += bytes;
    this.startRecording();
    return undefined;
  }

  private startRecording(): void {
    if (this.closed || this.recording || this.pending.length === 0) return;
    this.recording = this.drain().finally(() => {
      this.recording = undefined;
      this.startRecording();
    });
  }

  private async drain(): Promise<void> {
    let attempts = 0;
    while (!this.closed && this.pending[0]) {
      const item = this.pending[0];
      try {
        // Registration may have been dropped during an earlier buffer overflow.
        await this.local.createSession(
          item.session,
          item.remote,
          item.change.type === "register" ? item.change.sourceId : undefined,
        );
        if (item.change.type === "append")
          await this.local.append(item.session.sessionId, item.change.entries, item.remote);
        if (this.closed) return;
        if (this.delayed) {
          this.delayed = false;
          this.reportRecording("recovered", item.session.sessionId, "history recording resumed");
        }
        if (item.remote) this.scheduleReplication(item.remote);
        attempts = 0;
      } catch (error) {
        if (this.closed) return;
        if (isBusy(error)) {
          if (!this.delayed) {
            this.delayed = true;
            this.reportRecording("delayed", item.session.sessionId, formatFailureReason(error));
          }
          const wait = Math.min(100 * 2 ** Math.min(attempts++, 5), 2_000);
          await delay(wait + (Math.random() * wait) / 4, undefined, {
            signal: this.stop.signal,
            ref: false,
          }).catch(() => {});
          continue;
        }
        this.delayed = true;
        this.reportRecording("dropped", item.session.sessionId, formatFailureReason(error));
      }
      if (this.closed) return;
      this.pending.shift();
      this.pendingBytes -= item.bytes;
    }
  }

  private async flushRecording(): Promise<void> {
    await this.bounded(async () => {
      await this.recording;
    });
  }

  private async bounded(action: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        action(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private reportRecording(
    status: HistoryRecordingDiagnostic["status"],
    sessionId: string,
    message: string,
  ): void {
    if (status === "dropped") {
      this.recordingFailures.set(sessionId, message);
      const now = Date.now();
      if (now - this.lastDropDiagnostic < 1_000) return;
      this.lastDropDiagnostic = now;
    }
    try {
      this.options.reportRecording?.({
        event: "history_recording",
        status,
        sessionId,
        pendingOperations: this.pending.length,
        pendingBytes: this.pendingBytes,
        message,
      });
    } catch {
      // Diagnostics must not stop recording or agent work.
    }
  }

  private retryReplicationLater(endpoint: string): void {
    if (this.closed || this.replicationRetries.has(endpoint)) return;
    const timer = setTimeout(
      () => {
        this.replicationRetries.delete(endpoint);
        this.startReplication(endpoint);
      },
      10_000 + Math.random() * 5_000,
    );
    timer.unref();
    this.replicationRetries.set(endpoint, timer);
  }

  scheduleReplication(target: HistoryRemoteTarget): void {
    if (this.closed) return;
    this.targets.set(target.endpoint, target);
    this.startReplication(target.endpoint);
  }

  private startReplication(endpoint: string): void {
    if (this.replicationRetries.has(endpoint) || this.replicationRuns.has(endpoint)) return;
    const run = this.replicate(endpoint).finally(() => {
      if (this.replicationRuns.get(endpoint) === run) {
        this.replicationRuns.delete(endpoint);
      }
    });
    this.replicationRuns.set(endpoint, run);
    void run.catch((error) => {
      this.emitReplicationFailure({ endpoint, error });
      this.retryReplicationLater(endpoint);
    });
  }

  private async replicate(endpoint: string): Promise<void> {
    const target = this.targets.get(endpoint);
    if (!target) return;
    const client = new RemoteHistoryClient(target);
    while (!this.closed) {
      const local = this.local;
      const lanes = await local.listPendingOperationLanes(
        endpoint,
        REPLICATION_LANE_BATCH_SIZE,
        REPLICATION_BATCH_SIZE,
      );
      if (lanes.length === 0) return;
      for (const pending of lanes) {
        const batch = boundedReplicationBatch(pending);
        const first = batch[0]?.operation;
        if (!first) continue;
        try {
          await client.applyOperations(
            batch.map((item) => item.operation),
            AbortSignal.any([this.stop.signal, AbortSignal.timeout(REPLICATION_TIMEOUT_MS)]),
          );
        } catch (error) {
          if (isPermanentReplicationFailure(error)) {
            await local.quarantineReplicationSession({
              endpoint,
              sessionId: first.sessionId,
              operationId: error.operationId ?? null,
              code: error.code,
              message: error.message,
              failedAt: Date.now(),
            });
            this.emitReplicationFailure({
              endpoint,
              sessionId: first.sessionId,
              operationId: error.operationId,
              error,
              quarantined: true,
            });
            continue;
          }
          this.emitReplicationFailure({
            endpoint,
            sessionId: first.sessionId,
            operationId: error instanceof RemoteHistoryError ? error.operationId : undefined,
            error,
          });
          this.retryReplicationLater(endpoint);
          return;
        }
        await local.acknowledgeOperations(batch.map((item) => item.rowId));
      }
    }
  }

  private emitReplicationFailure(input: {
    endpoint: string;
    sessionId?: string;
    operationId?: string;
    error: unknown;
    quarantined?: boolean;
  }): void {
    const error = input.error;
    try {
      this.reportReplicationFailure({
        event: "history_replication_failed",
        endpoint: input.endpoint,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.operationId ? { operationId: input.operationId } : {}),
        ...(input.quarantined ? { quarantined: true } : {}),
        error: {
          ...(error instanceof RemoteHistoryError
            ? { status: error.status, ...(error.code ? { code: error.code } : {}) }
            : {}),
          message: formatFailureReason(error),
        },
      });
    } catch {
      // History diagnostics must not affect replication.
    }
  }
}

function formatFailureReason(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  const text = String(error).trim();
  return text || "unknown failure";
}

function isPermanentReplicationFailure(error: unknown): error is RemoteHistoryError & {
  code: string;
} {
  return (
    error instanceof RemoteHistoryError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.code !== undefined &&
    PERMANENT_REPLICATION_ERROR_CODES.has(error.code)
  );
}

function boundedReplicationBatch<T extends { operation: unknown }>(pending: T[]): T[] {
  const batch: T[] = [];
  let bytes = 0;
  for (const item of pending) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item.operation), "utf8");
    if (batch.length > 0 && bytes + itemBytes > REPLICATION_BATCH_BYTES) break;
    batch.push(item);
    bytes += itemBytes;
  }
  return batch;
}

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown })?.errcode;
  return typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6);
}
