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
import {
  mainAgent,
  type SessionProtocolBatch,
  type SessionProtocolHeader,
  type SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import { currentProcessIdentity, isProcessAlive, readProcessIdentity } from "./process_identity.js";
import { readSessionHeader, SessionLog } from "./session_log.js";
import type { SessionHeader, SessionStore } from "./session_store.js";

export type FileSessionStoreOptions = {
  directory: string;
};

type SessionLockOwner = {
  pid: number;
  processIdentity?: string;
  token: string;
  createdAt: number;
};

const SESSION_FILE_EXTENSION = ".jsonl";
const SESSION_TEMP_FILE_PATTERN =
  /^([A-Za-z0-9_-]+\.jsonl)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$/;
const SESSION_LOCK_OWNER_FILENAME = "owner.json";
const SESSION_LOCK_TIMEOUT_MS = 30_000;
const SESSION_LOCK_RETRY_MS = 10;
const SESSION_INCOMPLETE_LOCK_STALE_MS = 1_000;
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
      return this.withSessionLock(sessionId, async () => {
        const otherWriter =
          !this.leased.has(sessionId) &&
          (await readSessionLockOwner(this.sessionLeasePath(sessionId)));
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

  async acquireSession(sessionId: string): Promise<() => Promise<void>> {
    await this.ensureDirectoryPermissions();
    const lockPath = this.sessionLeasePath(sessionId);
    const processIdentity = await currentProcessIdentity();
    const owner = await this.withSessionLockRaw(sessionId, () =>
      acquireSessionLock(lockPath, sessionId, { wait: false, processIdentity }),
    );
    this.leased.add(sessionId);
    return async () => {
      await this.writers.get(sessionId);
      this.leased.delete(sessionId);
      this.logs.delete(sessionId);
      await this.withSessionLockRaw(sessionId, () => releaseSessionLock(lockPath, owner));
    };
  }

  async commitSessionBatch(
    header: SessionProtocolHeader,
    batch: SessionProtocolBatch,
  ): Promise<void> {
    await this.withLog(header.sessionId, (log) => log.commit(header, batch));
  }

  async loadSession(sessionId: string): Promise<SessionProtocolSnapshot | undefined> {
    return this.withLog(sessionId, async (log) => structuredClone(log.snapshot), true);
  }

  async listSessionHeaders(): Promise<SessionHeader[]> {
    await this.ensureInitialized();
    const files = (await readdir(this.directory)).filter(isLogFilename);
    const headers: SessionHeader[] = [];
    for (const name of files.sort((a, b) => a.localeCompare(b))) {
      const sessionId = sessionIdFromLogFilename(name);
      const snapshot = this.logs.get(sessionId)?.snapshot;
      if (snapshot) {
        headers.push({
          sessionId,
          executionEnvironment: structuredClone(snapshot.executionEnvironment),
          lifecycle: mainAgent(snapshot).lifecycle,
        });
      } else {
        const header = await readSessionHeader(join(this.directory, name), sessionId);
        if (header) headers.push(header);
      }
    }
    return headers;
  }

  private async openLog(sessionId: string, writable: boolean): Promise<SessionLog> {
    const log = new SessionLog(sessionId, this.logPath(sessionId));
    const file = await open(log.path, writable ? "r+" : "r").catch((error) => {
      if (isNotFound(error)) return undefined;
      throw error;
    });
    if (!file) return log;
    try {
      await log.scan(file, writable);
      if (writable) await file.chmod(PRIVATE_FILE_MODE);
    } finally {
      await file.close();
    }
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
      const sessionId = sessionIdFromLogTempFilename(entry);
      if (sessionId !== undefined) {
        sessionIds.add(sessionId);
      }
    }

    for (const sessionId of sessionIds) {
      await this.withSessionLockRaw(sessionId, () => this.cleanupSessionTemporaryFiles(sessionId));
    }
  }

  private async ensureDirectoryPermissions(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await chmod(this.directory, PRIVATE_DIRECTORY_MODE);
  }

  private logPath(sessionId: string): string {
    return join(this.directory, logFilename(sessionId));
  }

  private sessionLeasePath(sessionId: string): string {
    return `${this.logPath(sessionId)}.lease`;
  }

  private sessionLockPath(sessionId: string): string {
    return `${this.logPath(sessionId)}.lock`;
  }

  private async cleanupSessionTemporaryFiles(sessionId: string): Promise<void> {
    if (
      !this.leased.has(sessionId) &&
      (await readSessionLockOwner(this.sessionLeasePath(sessionId)))
    )
      return;
    const expectedLogFilename = logFilename(sessionId);
    const entries = await readdir(this.directory);
    for (const entry of entries) {
      const match = SESSION_TEMP_FILE_PATTERN.exec(entry);
      if (match?.[1] !== expectedLogFilename) continue;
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

  private async withSessionLock<T>(sessionId: string, handler: () => Promise<T>): Promise<T> {
    await this.ensureInitialized();
    return await this.withSessionLockRaw(sessionId, async () => {
      await this.cleanupSessionTemporaryFiles(sessionId);
      return await handler();
    });
  }

  private async withSessionLockRaw<T>(sessionId: string, handler: () => Promise<T>): Promise<T> {
    await this.ensureDirectoryPermissions();
    const lockPath = this.sessionLockPath(sessionId);
    const owner = await acquireSessionLock(lockPath, sessionId);
    try {
      return await handler();
    } finally {
      await releaseSessionLock(lockPath, owner);
    }
  }
}

async function acquireSessionLock(
  lockPath: string,
  sessionId: string,
  options: { wait: boolean; processIdentity?: string } = { wait: true },
): Promise<SessionLockOwner> {
  const owner: SessionLockOwner = {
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
    const ownerPath = join(candidatePath, SESSION_LOCK_OWNER_FILENAME);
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
        if (await recoverStaleSessionLock(lockPath)) {
          continue;
        }
        if (!options.wait) throw new Error(`session is already in use: ${sessionId}`);
        if (Date.now() - startedAt >= SESSION_LOCK_TIMEOUT_MS) {
          throw new Error(`timed out waiting for stored session lock: ${sessionId}`);
        }
        await sleep(SESSION_LOCK_RETRY_MS);
      }
    }
  } finally {
    await rm(candidatePath, { recursive: true, force: true });
  }
}

async function recoverStaleSessionLock(lockPath: string): Promise<boolean> {
  const owner = await readSessionLockOwner(lockPath);
  if (owner) {
    if (
      isProcessAlive(owner.pid) &&
      (owner.processIdentity === undefined ||
        (await readProcessIdentity(owner.pid)) === owner.processIdentity)
    ) {
      return false;
    }
    return await quarantineStaleSessionLock(lockPath);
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
  if (Date.now() - lockStat.mtimeMs < SESSION_INCOMPLETE_LOCK_STALE_MS) {
    return false;
  }
  return await quarantineStaleSessionLock(lockPath);
}

async function quarantineStaleSessionLock(lockPath: string): Promise<boolean> {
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

async function releaseSessionLock(
  lockPath: string,
  expectedOwner: SessionLockOwner,
): Promise<void> {
  const owner = await readSessionLockOwner(lockPath);
  if (owner?.token !== expectedOwner.token) {
    return;
  }
  await rm(lockPath, { recursive: true, force: true });
}

async function readSessionLockOwner(lockPath: string): Promise<SessionLockOwner | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(lockPath, SESSION_LOCK_OWNER_FILENAME), "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }

  try {
    const value = JSON.parse(raw) as Partial<SessionLockOwner>;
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
    return value as SessionLockOwner;
  } catch {
    return undefined;
  }
}

function isLogFilename(filename: string): boolean {
  if (!filename.endsWith(SESSION_FILE_EXTENSION)) {
    return false;
  }
  const sessionId = sessionIdFromLogFilename(filename);
  return logFilename(sessionId) === filename;
}

function logFilename(sessionId: string): string {
  return `${Buffer.from(sessionId, "utf8").toString("base64url")}${SESSION_FILE_EXTENSION}`;
}

function sessionIdFromLogFilename(filename: string): string {
  const encoded = basename(filename, SESSION_FILE_EXTENSION);
  return Buffer.from(encoded, "base64url").toString("utf8");
}

function sessionIdFromLogTempFilename(filename: string): string | undefined {
  const match = SESSION_TEMP_FILE_PATTERN.exec(filename);
  if (!match?.[1]) {
    return undefined;
  }
  const base = match[1];
  const sessionId = sessionIdFromLogFilename(base);
  return logFilename(sessionId) === base ? sessionId : undefined;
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
