import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applySessionBatch, durableSessionBatch } from "../dist/protocol/session_protocol.js";
import { FileSessionStore } from "../dist/store/file_session_store.js";
import { SessionStoreConflictError } from "../dist/store/session_store.js";
import {
  createProtocolConfig,
  createProtocolSession,
} from "./helpers/session_protocol_fixtures.js";

async function withTempStore(test) {
  const directory = await mkdtemp(join(tmpdir(), "tau-file-session-store-"));
  try {
    await test(new FileSessionStore({ directory }), directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function logPath(directory, sessionId) {
  return join(directory, `${Buffer.from(sessionId).toString("base64url")}.jsonl`);
}

function startBatch(agentId) {
  return {
    fromRevision: 1,
    toRevision: 2,
    events: [{ type: "agent.started", agentId, timestamp: 1 }],
  };
}

describe("FileSessionStore", () => {
  it("appends one durable batch per line and replays the same worker state across live revisions", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch, snapshot } = createProtocolSession({ sessionId: "session/one" });
      const sessionId = header.sessionId;
      const path = logPath(directory, sessionId);
      const agentId = "worker";
      const messageId = "task";
      const started = {
        fromRevision: 1,
        toRevision: 2,
        events: [
          {
            type: "agent.created",
            agentId,
            parentId: sessionId,
            title: "review",
            timestamp: 1,
            config: createProtocolConfig({ settings: { notifications: false } }),
          },
          {
            type: "input.accepted",
            agentId,
            messageId,
            timestamp: 1,
            mode: "queue",
            content: [{ type: "text", text: "check π" }],
          },
          { type: "agent.started", agentId, timestamp: 1 },
        ],
      };
      const live = {
        fromRevision: 2,
        toRevision: 3,
        events: [{ type: "agent.availabilityChanged", agentId, reason: "offline", timestamp: 2 }],
      };
      const recorded = {
        fromRevision: 3,
        toRevision: 4,
        events: [
          { type: "agent.availabilityChanged", agentId, reason: null, timestamp: 3 },
          { type: "input.recorded", agentId, messageId, timestamp: 3 },
        ],
      };
      const expected = [started, live, recorded].reduce(applySessionBatch, snapshot);
      const release = await store.acquireSession(sessionId);
      try {
        const supplied = structuredClone(batch);
        supplied.events[1].config.model.headers = { Authorization: "private" };
        await store.commitSessionBatch(snapshot, supplied);
        const initial = await readFile(path, "utf8");
        expect(initial.trimEnd().split("\n").map(JSON.parse)).toEqual([
          { format: "tau-session-log", version: 1, ...header },
          batch,
        ]);
        await store.commitSessionBatch(header, started);
        expect(durableSessionBatch(live, 2)).toBeUndefined();
        await store.commitSessionBatch(header, durableSessionBatch(recorded, 2));
        expect(await store.loadSession(sessionId)).toEqual(expected);
        const text = await readFile(path, "utf8");
        expect(text.startsWith(initial)).toBe(true);
        expect(text.slice(initial.length).trimEnd().split("\n").map(JSON.parse)).toEqual([
          started,
          { fromRevision: 2, toRevision: 4, events: [recorded.events[1]] },
        ]);
      } finally {
        await release();
      }
      expect(await new FileSessionStore({ directory }).loadSession(sessionId)).toEqual(expected);
    });
  });

  it("reopens v1 logs from before the automation switch and preserves notification counts", async () => {
    await withTempStore(async (_, directory) => {
      const { header, batch } = createProtocolSession();
      delete batch.events[0].automationsEnabled;
      const path = logPath(directory, header.sessionId);
      const first = { format: "tau-session-log", version: 1, ...header };
      await writeFile(path, `${JSON.stringify(first)}\n${JSON.stringify(batch)}\n`);
      const events = [{ omitted: 0 }, { omitted: 3 }, {}].map((fields, index) => ({
        type: "notification.recorded",
        agentId: header.sessionId,
        timestamp: index + 1,
        messageId: `notice-${index}`,
        content: [{ type: "text", text: "notification" }],
        titles: [`job ${index}`],
        ...fields,
      }));
      await appendFile(path, `${JSON.stringify({ fromRevision: 1, toRevision: 2, events })}\n`);
      const original = await readFile(path, "utf8");
      const restored = await new FileSessionStore({ directory }).loadSession(header.sessionId);
      expect(restored.automationsEnabled).toBe(true);
      const notices = restored.agents[header.sessionId].timeline.items.filter(
        (item) => item.type === "notice",
      );
      expect(notices.map((item) => item.notice.content)).toEqual([
        ["job 0"],
        ["job 1", "and 3 more"],
        ["job 2"],
      ]);
      expect(await readFile(path, "utf8")).toBe(original);
    });
  });

  it("leaves incompatible logs, snapshots and worker files untouched and out of listings", async () => {
    await withTempStore(async (store, directory) => {
      const old = join(directory, "b2xk.json");
      const worker = join(`${old}.subagents`, "Y2hpbGQ.json");
      await mkdir(`${old}.subagents`);
      await writeFile(old, "old snapshot");
      await writeFile(worker, "old worker");
      const { header, batch } = createProtocolSession();
      await store.commitSessionBatch(header, batch);
      for (const version of [0, 2]) {
        const incompatible = createProtocolSession({ sessionId: `version-${version}` });
        const path = logPath(directory, incompatible.header.sessionId);
        const first = { format: "tau-session-log", version, ...incompatible.header };
        const raw = `${JSON.stringify(first)}\n${JSON.stringify(incompatible.batch)}\n{`;
        await writeFile(path, raw);
        await chmod(path, 0o644);
        await expect(store.loadSession(incompatible.header.sessionId)).rejects.toThrow();
        await expect(
          store.commitSessionBatch(incompatible.header, incompatible.batch),
        ).rejects.toThrow();
        expect((await stat(path)).mode & 0o777).toBe(0o644);
        expect(await readFile(path, "utf8")).toBe(raw);
      }
      expect(await store.loadSession("old")).toBeUndefined();
      expect(await store.listSessionHeaders()).toEqual([{ ...header, lifecycle: "idle" }]);
      expect(await readFile(old, "utf8")).toBe("old snapshot");
      expect(await readFile(worker, "utf8")).toBe("old worker");
    });
  });

  it("repairs only a torn tail and only when no other store holds the lease", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch, snapshot } = createProtocolSession();
      const path = logPath(directory, header.sessionId);
      await store.commitSessionBatch(header, batch);
      const before = await readFile(path);
      const torn = Buffer.from([0x7b, 0xe2, 0x82]);
      await appendFile(path, torn);
      const release = await store.acquireSession(header.sessionId);
      try {
        const reader = new FileSessionStore({ directory });
        expect(await reader.loadSession(header.sessionId)).toEqual(snapshot);
        expect(await readFile(path)).toEqual(Buffer.concat([before, torn]));
        await expect(
          reader.commitSessionBatch(header, startBatch(header.sessionId)),
        ).rejects.toThrow();
        expect(await store.loadSession(header.sessionId)).toEqual(snapshot);
        expect(await readFile(path)).toEqual(before);
      } finally {
        await release();
      }
    });
  });

  it("rejects malformed, live or discontinuous records without truncating them", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch } = createProtocolSession();
      const path = logPath(directory, header.sessionId);
      await store.commitSessionBatch(header, batch);
      const before = await readFile(path, "utf8");
      const started = startBatch(header.sessionId);
      const live = {
        type: "agent.availabilityChanged",
        agentId: header.sessionId,
        reason: "offline",
        timestamp: 2,
      };
      for (const tail of [
        "{",
        JSON.stringify({ ...started, fromRevision: 2, toRevision: 3 }),
        JSON.stringify({ ...started, events: [live] }),
      ]) {
        const data = `${before}${tail}\n`;
        await writeFile(path, data);
        await expect(store.loadSession(header.sessionId)).rejects.toThrow();
        expect(await readFile(path, "utf8")).toBe(data);
      }
      const wrongId = "other";
      await writeFile(logPath(directory, wrongId), before);
      await expect(store.loadSession(wrongId)).rejects.toThrow();
    });
  });

  it("rejects invalid initialization and conflicting writes under the file lock", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch, snapshot } = createProtocolSession();
      await expect(
        store.commitSessionBatch(header, { ...batch, events: batch.events.slice(0, 1) }),
      ).rejects.toThrow();
      expect(await store.listSessionHeaders()).toEqual([]);
      await store.commitSessionBatch(header, batch);
      const started = startBatch(header.sessionId);
      const outcomes = await Promise.allSettled([
        store.commitSessionBatch(header, started),
        new FileSessionStore({ directory }).commitSessionBatch(header, started),
      ]);
      expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(outcomes.find(({ status }) => status === "rejected").reason).toBeInstanceOf(
        SessionStoreConflictError,
      );
      expect(await store.loadSession(header.sessionId)).toEqual(
        applySessionBatch(snapshot, started),
      );
    });
  });

  it("rolls back a partial append before allowing a retry", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch, snapshot } = createProtocolSession();
      const path = logPath(directory, header.sessionId);
      const started = startBatch(header.sessionId);
      const release = await store.acquireSession(header.sessionId);
      try {
        await store.commitSessionBatch(header, batch);
        const initial = await readFile(path);
        const handle = await open(path, "r");
        await handle.close();
        const failure = new Error("partial write");
        const write = vi
          .spyOn(Object.getPrototypeOf(handle), "writeFile")
          .mockImplementationOnce(async function () {
            await this.write("{partial");
            throw failure;
          });
        try {
          await expect(store.commitSessionBatch(header, started)).rejects.toBe(failure);
        } finally {
          write.mockRestore();
        }
        expect(await readFile(path)).toEqual(initial);
        expect(await store.loadSession(header.sessionId)).toEqual(snapshot);
        await store.commitSessionBatch(header, started);
      } finally {
        await release();
      }
      expect(await store.loadSession(header.sessionId)).toEqual(
        applySessionBatch(snapshot, started),
      );
    });
  });

  it("excludes another process and recovers ownership after its exit", async () => {
    await withTempStore(async (store, directory) => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import { FileSessionStore } from ${JSON.stringify(new URL("../dist/store/file_session_store.js", import.meta.url).href)};
        const store = new FileSessionStore({ directory: process.argv[1] });
        await store.acquireSession("leased");
        process.stdout.write("ready");
        setInterval(() => {}, 1000);
      `,
          directory,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        await once(child.stdout, "data");
        await expect(store.acquireSession("leased")).rejects.toThrow();
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
        const releases = await Promise.allSettled([
          store.acquireSession("leased"),
          new FileSessionStore({ directory }).acquireSession("leased"),
        ]);
        expect(releases.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        for (const result of releases) if (result.status === "fulfilled") await result.value();
        const release = await store.acquireSession("leased");
        await release();
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
      }
    });
  });

  it("recovers a session lease whose PID belongs to a different process", async () => {
    await withTempStore(async (store, directory) => {
      const leasePath = join(directory, "c2Vzc2lvbi0x.jsonl.lease");
      await mkdir(leasePath, { recursive: true });
      await writeFile(
        join(leasePath, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          processIdentity: "previous-process",
          token: "stale-owner",
          createdAt: 1,
        }),
      );
      const release = await store.acquireSession("session-1");
      await expect(store.acquireSession("session-1")).rejects.toThrow();
      await release();
      await expect(access(leasePath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("uses owner-only permissions for directories and logs", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch } = createProtocolSession();
      const path = logPath(directory, header.sessionId);
      const previousUmask = process.umask(0o777);
      try {
        await store.commitSessionBatch(header, batch);
      } finally {
        process.umask(previousUmask);
      }
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await chmod(directory, 0o755);
      await chmod(path, 0o644);
      await store.loadSession(header.sessionId);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    });
  });

  it("cleans abandoned log temporaries on startup and before commit", async () => {
    await withTempStore(async (store, directory) => {
      const { header, batch } = createProtocolSession();
      const path = `${logPath(directory, header.sessionId)}.00000000-0000-4000-8000-000000000001.tmp`;
      await writeFile(path, "stale");
      await store.listSessionHeaders();
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
      await writeFile(path, "stale");
      await store.commitSessionBatch(header, batch);
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
