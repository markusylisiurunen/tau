import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SubagentStateStore } from "../core/subagents/state_store.js";
import { getSummaryCompactionMetadataFromMessage } from "../core/utils/user_metadata.js";
import type { SessionProtocolSnapshot } from "../protocol/session_protocol.js";
import { currentProcessIdentity, isProcessAlive, readProcessIdentity } from "./process_identity.js";
import { readSessionHeader, SessionLog } from "./session_log.js";
import {
  parseStoredSessionDocument,
  parseSubagentStateDocument,
  UnsupportedStoredSessionVersionError,
} from "./session_snapshot_migrations.js";
import {
  assertExpectedSessionRevision,
  conversationEntries,
  type SessionHeader,
  type SessionStore,
  type SessionStoreCommitOptions,
  validateSessionStoreSnapshot,
} from "./session_store.js";

export type FileSessionStoreOptions = {
  directory: string;
};

type SnapshotLockOwner = {
  pid: number;
  processIdentity?: string;
  token: string;
  createdAt: number;
};

const SNAPSHOT_FILE_EXTENSION = ".json";
const SNAPSHOT_TEMP_FILE_PATTERN =
  /^([A-Za-z0-9_-]+\.jsonl?)\.(\d+)\.(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$/;
const SNAPSHOT_LOCK_OWNER_FILENAME = "owner.json";
const SNAPSHOT_LOCK_TIMEOUT_MS = 30_000;
const SNAPSHOT_LOCK_RETRY_MS = 10;
const SNAPSHOT_INCOMPLETE_LOCK_STALE_MS = 1_000;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export function getDefaultSessionStoreDirectory(homeDir?: string): string {
  return join(homeDir ?? homedir(), ".config", "tau", "sessions");
}

export class FileSessionStore implements SessionStore {
  private readonly directory: string;
  private initialization?: Promise<void>;

  constructor(options: FileSessionStoreOptions) {
    this.directory = options.directory;
  }

  private readonly leased = new Set<string>();
  private readonly logs = new Map<string, SessionLog>();
  private readonly writers = new Map<string, Promise<void>>();

  private async withLog<T>(
    sessionId: string,
    operation: (log: SessionLog) => Promise<T>,
    readOnly = false,
  ): Promise<T> {
    const run = async () => {
      const existing = this.logs.get(sessionId);
      if (existing) return operation(existing);
      return this.withSnapshotLock(sessionId, async () => {
        const otherWriter =
          !this.leased.has(sessionId) &&
          (await readSnapshotLockOwner(this.sessionLeasePath(sessionId)));
        if (otherWriter && !readOnly) throw new Error(`session is already in use: ${sessionId}`);
        const log = await this.openLog(sessionId, !otherWriter);
        if (this.leased.has(sessionId)) this.logs.set(sessionId, log);
        return operation(log);
      });
    };
    const result = (this.writers.get(sessionId) ?? Promise.resolve()).then(run);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.writers.set(sessionId, settled);
    try {
      return await result;
    } finally {
      if (this.writers.get(sessionId) === settled) this.writers.delete(sessionId);
    }
  }

  subagentStates(sessionId: string): SubagentStateStore {
    return {
      transcript: (id) => {
        const log = this.logs.get(sessionId);
        if (!log) throw new Error("session is not open");
        return log.transcript(id);
      },
      admit: (agentId, messageId, call) =>
        this.withLog(sessionId, (log) => log.admit(agentId, messageId, call)),
      bufferResult: (agentId, messageId, message) =>
        this.withLog(sessionId, (log) => log.bufferResult(agentId, messageId, message)),
      read: (id) => this.withLog(sessionId, async (log) => structuredClone(log.workers.get(id))),
      save: (id, state, through) =>
        this.withLog(sessionId, async (log) => {
          if (id !== state.agentId || !log.snapshot)
            throw new Error("missing parent session or mismatched worker id");
          await log.saveWorker(state, through);
        }),
    };
  }

  async acquireSession(sessionId: string): Promise<() => Promise<void>> {
    await this.ensureDirectoryPermissions();
    const lockPath = this.sessionLeasePath(sessionId);
    const processIdentity = await currentProcessIdentity();
    const owner = await this.withSnapshotLockRaw(sessionId, () =>
      acquireSnapshotLock(lockPath, sessionId, { wait: false, processIdentity }),
    );
    this.leased.add(sessionId);
    return async () => {
      await this.writers.get(sessionId);
      this.leased.delete(sessionId);
      this.logs.delete(sessionId);
      await this.withSnapshotLockRaw(sessionId, () => releaseSnapshotLock(lockPath, owner));
    };
  }

  async commitSessionSnapshot(
    snapshot: SessionProtocolSnapshot,
    options: SessionStoreCommitOptions = {},
  ): Promise<void> {
    const validated = validateSessionStoreSnapshot(snapshot);
    await this.withLog(validated.sessionId, async (log) => {
      assertExpectedSessionRevision(validated.sessionId, options.expectedRevision, log.snapshot);
      await log.commit(validated, options.through);
    });
  }

  async loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined> {
    return this.withLog(sessionId, async (log) => structuredClone(log.snapshot), true);
  }

  async listSessionHeaders(): Promise<SessionHeader[]> {
    await this.ensureInitialized();
    const ids = new Set<string>();
    for (const name of await readdir(this.directory)) {
      const base = name.endsWith(".jsonl") ? name.slice(0, -1) : name;
      if (isSnapshotFilename(base)) ids.add(sessionIdFromSnapshotFilename(base));
    }
    const headers: SessionHeader[] = [];
    for (const id of [...ids].sort((a, b) =>
      snapshotFilename(a).localeCompare(snapshotFilename(b)),
    )) {
      const snapshot =
        this.logs.get(id)?.snapshot ??
        (await readSessionHeader(`${this.snapshotPath(id)}l`, id).catch(async (error) => {
          if (!isNotFound(error)) throw error;
          return await this.loadSessionUnlocked(id);
        }));
      if (snapshot)
        headers.push({
          sessionId: id,
          executionEnvironment: structuredClone(snapshot.executionEnvironment),
          lifecycle: snapshot.lifecycle,
        });
    }
    return headers;
  }

  private async openLog(sessionId: string, writable: boolean): Promise<SessionLog> {
    const legacyPath = this.snapshotPath(sessionId);
    const log = new SessionLog(sessionId, `${legacyPath}l`);
    const owned = this.leased.has(sessionId);
    const file = await open(log.path, writable ? "r+" : "r").catch((error) => {
      if (isNotFound(error)) return undefined;
      throw error;
    });
    if (file) {
      try {
        if (writable) await file.chmod(PRIVATE_FILE_MODE);
        await log.scan(file, writable && owned);
      } finally {
        await file.close();
      }
      if (writable && owned) await log.recoverCalls();
      return log;
    }
    const snapshot = await this.loadSessionUnlocked(sessionId);
    if (!snapshot) return log;
    if (!writable) {
      log.snapshot = snapshot;
      return log;
    }
    for (const id of Object.keys(snapshot.agents)) {
      const path = join(`${legacyPath}.subagents`, snapshotFilename(id));
      const raw = await readFile(path, "utf8").catch((error) => {
        if (isNotFound(error)) return undefined;
        throw error;
      });
      if (raw === undefined) continue;
      // An unreadable worker stays on disk, and host recovery reports it as unavailable.
      const state = (() => {
        try {
          return parseSubagentStateDocument(JSON.parse(raw));
        } catch (error) {
          if (error instanceof UnsupportedStoredSessionVersionError) throw error;
          return undefined;
        }
      })();
      if (state?.agentId === id) log.workers.set(id, state);
    }
    // A summary in an older conversation means its earlier windows were discarded.
    const incomplete = new Set<string>();
    if (
      snapshot.timeline.epoch > 1 ||
      conversationEntries(snapshot).some((entry) =>
        getSummaryCompactionMetadataFromMessage(entry.message),
      )
    )
      incomplete.add(sessionId);
    for (const [id, state] of log.workers)
      if (
        state.historyEntries.some((entry) => getSummaryCompactionMetadataFromMessage(entry.message))
      )
        incomplete.add(id);
    await log.initialize(snapshot, incomplete);
    await rm(legacyPath);
    for (const id of log.workers.keys())
      await rm(join(`${legacyPath}.subagents`, snapshotFilename(id)));
    return log;
  }

  private async ensureInitialized(): Promise<void> {
    await this.ensureDirectoryPermissions();
    if (!this.initialization) {
      this.initialization = this.initialize().catch((error) => {
        this.initialization = undefined;
        throw error;
      });
    }
    await this.initialization;
  }

  private async initialize(): Promise<void> {
    const entries = await readdir(this.directory);
    const sessionIds = new Set<string>();
    for (const entry of entries) {
      const sessionId = sessionIdFromSnapshotTempFilename(entry);
      if (sessionId !== undefined) {
        sessionIds.add(sessionId);
      }
    }

    for (const sessionId of sessionIds) {
      await this.withSnapshotLockRaw(sessionId, () => this.cleanupSessionTemporaryFiles(sessionId));
    }
  }

  private async ensureDirectoryPermissions(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await chmod(this.directory, PRIVATE_DIRECTORY_MODE);
  }

  private async loadSessionUnlocked(
    sessionId: string,
  ): Promise<SessionProtocolSnapshot | undefined> {
    const path = this.snapshotPath(sessionId);
    let raw: string;
    try {
      await chmod(path, PRIVATE_FILE_MODE);
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }

    return parseStoredSnapshot(sessionId, raw);
  }

  private snapshotPath(sessionId: string): string {
    return join(this.directory, snapshotFilename(sessionId));
  }

  private sessionLeasePath(sessionId: string): string {
    return `${this.snapshotPath(sessionId)}.lease`;
  }

  private snapshotLockPath(sessionId: string): string {
    return `${this.snapshotPath(sessionId)}.lock`;
  }

  private async cleanupSessionTemporaryFiles(sessionId: string): Promise<void> {
    if (
      !this.leased.has(sessionId) &&
      (await readSnapshotLockOwner(this.sessionLeasePath(sessionId)))
    )
      return;
    const expectedSnapshotFilename = snapshotFilename(sessionId);
    const entries = await readdir(this.directory);
    for (const entry of entries) {
      const match = SNAPSHOT_TEMP_FILE_PATTERN.exec(entry);
      if (
        !match ||
        (match[1] !== expectedSnapshotFilename && match[1] !== `${expectedSnapshotFilename}l`)
      ) {
        continue;
      }
      const path = join(this.directory, entry);
      const metadata = await lstat(path).catch((error) => {
        if (isNotFound(error)) return undefined;
        throw error;
      });
      if (!metadata?.isFile() || !isOwnedByCurrentUser(metadata.uid)) {
        continue;
      }
      await rm(path, { force: true });
    }
  }

  private async withSnapshotLock<T>(sessionId: string, handler: () => Promise<T>): Promise<T> {
    await this.ensureInitialized();
    return await this.withSnapshotLockRaw(sessionId, async () => {
      await this.cleanupSessionTemporaryFiles(sessionId);
      return await handler();
    });
  }

  private async withSnapshotLockRaw<T>(sessionId: string, handler: () => Promise<T>): Promise<T> {
    await this.ensureDirectoryPermissions();
    const lockPath = this.snapshotLockPath(sessionId);
    const owner = await acquireSnapshotLock(lockPath, sessionId);
    try {
      return await handler();
    } finally {
      await releaseSnapshotLock(lockPath, owner);
    }
  }
}

async function acquireSnapshotLock(
  lockPath: string,
  sessionId: string,
  options: { wait: boolean; processIdentity?: string } = { wait: true },
): Promise<SnapshotLockOwner> {
  const owner: SnapshotLockOwner = {
    pid: process.pid,
    ...(options.processIdentity ? { processIdentity: options.processIdentity } : {}),
    token: randomUUID(),
    createdAt: Date.now(),
  };
  const candidatePath = `${lockPath}.candidate.${owner.token}`;
  const startedAt = Date.now();

  try {
    await mkdir(candidatePath, { mode: PRIVATE_DIRECTORY_MODE });
    await chmod(candidatePath, PRIVATE_DIRECTORY_MODE);
    const ownerPath = join(candidatePath, SNAPSHOT_LOCK_OWNER_FILENAME);
    await writeFile(ownerPath, JSON.stringify(owner), {
      encoding: "utf8",
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    });
    await chmod(ownerPath, PRIVATE_FILE_MODE);

    while (true) {
      try {
        await rename(candidatePath, lockPath);
        return owner;
      } catch (error) {
        if (!isLockExists(error)) {
          throw error;
        }
        if (await recoverStaleSnapshotLock(lockPath)) {
          continue;
        }
        if (!options.wait) throw new Error(`session is already in use: ${sessionId}`);
        if (Date.now() - startedAt >= SNAPSHOT_LOCK_TIMEOUT_MS) {
          throw new Error(`timed out waiting for stored session snapshot lock: ${sessionId}`);
        }
        await sleep(SNAPSHOT_LOCK_RETRY_MS);
      }
    }
  } finally {
    await rm(candidatePath, { recursive: true, force: true });
  }
}

async function recoverStaleSnapshotLock(lockPath: string): Promise<boolean> {
  const owner = await readSnapshotLockOwner(lockPath);
  if (owner) {
    if (
      isProcessAlive(owner.pid) &&
      (owner.processIdentity === undefined ||
        (await readProcessIdentity(owner.pid)) === owner.processIdentity)
    ) {
      return false;
    }
    return await quarantineStaleSnapshotLock(lockPath);
  }

  let lockStat: Stats;
  try {
    lockStat = await stat(lockPath);
  } catch (error) {
    if (isNotFound(error)) {
      return true;
    }
    throw error;
  }
  if (Date.now() - lockStat.mtimeMs < SNAPSHOT_INCOMPLETE_LOCK_STALE_MS) {
    return false;
  }
  return await quarantineStaleSnapshotLock(lockPath);
}

async function quarantineStaleSnapshotLock(lockPath: string): Promise<boolean> {
  const stalePath = `${lockPath}.stale.${randomUUID()}`;
  try {
    await rename(lockPath, stalePath);
  } catch (error) {
    if (isNotFound(error)) {
      return true;
    }
    throw error;
  }
  await rm(stalePath, { recursive: true, force: true });
  return true;
}

async function releaseSnapshotLock(
  lockPath: string,
  expectedOwner: SnapshotLockOwner,
): Promise<void> {
  const owner = await readSnapshotLockOwner(lockPath);
  if (owner?.token !== expectedOwner.token) {
    return;
  }
  await rm(lockPath, { recursive: true, force: true });
}

async function readSnapshotLockOwner(lockPath: string): Promise<SnapshotLockOwner | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(lockPath, SNAPSHOT_LOCK_OWNER_FILENAME), "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }

  try {
    const value = JSON.parse(raw) as Partial<SnapshotLockOwner>;
    if (
      !Number.isInteger(value.pid) ||
      (value.pid ?? 0) <= 0 ||
      (value.processIdentity !== undefined &&
        (typeof value.processIdentity !== "string" || value.processIdentity.length === 0)) ||
      typeof value.token !== "string" ||
      value.token.length === 0 ||
      typeof value.createdAt !== "number" ||
      !Number.isFinite(value.createdAt)
    ) {
      return undefined;
    }
    return value as SnapshotLockOwner;
  } catch {
    return undefined;
  }
}

function parseStoredSnapshot(sessionId: string, raw: string): SessionProtocolSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`stored session snapshot is not valid JSON: ${sessionId}`, { cause: error });
  }

  let snapshot: SessionProtocolSnapshot;
  try {
    snapshot = parseStoredSessionDocument(parsed).snapshot;
  } catch (error) {
    if (error instanceof UnsupportedStoredSessionVersionError) {
      throw new Error(`${error.message}: ${sessionId}`, { cause: error });
    }
    throw new Error(`stored session snapshot is invalid: ${sessionId}`, { cause: error });
  }

  if (snapshot.sessionId !== sessionId) {
    throw new Error(`stored session snapshot id mismatch: ${sessionId}`);
  }

  return snapshot;
}

function isSnapshotFilename(filename: string): boolean {
  if (!filename.endsWith(SNAPSHOT_FILE_EXTENSION)) {
    return false;
  }
  const sessionId = sessionIdFromSnapshotFilename(filename);
  return snapshotFilename(sessionId) === filename;
}

function snapshotFilename(sessionId: string): string {
  return `${Buffer.from(sessionId, "utf8").toString("base64url")}${SNAPSHOT_FILE_EXTENSION}`;
}

function sessionIdFromSnapshotFilename(filename: string): string {
  const encoded = basename(filename, SNAPSHOT_FILE_EXTENSION);
  return Buffer.from(encoded, "base64url").toString("utf8");
}

function sessionIdFromSnapshotTempFilename(filename: string): string | undefined {
  const match = SNAPSHOT_TEMP_FILE_PATTERN.exec(filename);
  if (!match?.[1]) {
    return undefined;
  }
  const base = match[1].replace(/\.jsonl$/, ".json");
  const sessionId = sessionIdFromSnapshotFilename(base);
  return snapshotFilename(sessionId) === base ? sessionId : undefined;
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isLockExists(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "EEXIST" || error.code === "ENOTEMPTY")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
