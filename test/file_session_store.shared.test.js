import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, appendFile, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { splitTauUserText } from "../dist/core/utils/user_metadata.js";
import { FileSessionStore } from "../dist/store/file_session_store.js";
import {
  LEGACY_SESSION_MODEL_CONTEXT_KEY,
  STORED_SESSION_DOCUMENT_FORMAT,
  STORED_SESSION_DOCUMENT_VERSION,
} from "../dist/store/session_snapshot_migrations.js";
import { SessionStoreConflictError } from "../dist/store/session_store.js";
import { createProtocolSnapshot } from "./helpers/session_protocol_fixtures.js";

function createSnapshot(sessionId, text, revision = 1) {
  const message = {
    role: "user",
    content: [{ type: "text", text }],
  };

  return createProtocolSnapshot({
    sessionId,
    revision,
    historyEntries: [{ id: "entry-1", message }],
  });
}

function createVersionFiveSnapshot(snapshot) {
  const legacy = structuredClone(snapshot);
  legacy.timeline = legacy.timeline.items.flatMap((item) => {
    if (item.type !== "message") return [];
    const { sequence: _sequence, createdAt: _createdAt, ...messageItem } = item;
    return [messageItem];
  });
  delete legacy.operations;
  legacy.agentState.contextEpoch = legacy.agentState.modelContextKey;
  delete legacy.agentState.modelContextKey;
  if (legacy.agentState.usageCheckpoint) {
    legacy.agentState.usageCheckpoint.contextEpoch =
      legacy.agentState.usageCheckpoint.modelContextKey;
    delete legacy.agentState.usageCheckpoint.modelContextKey;
  }
  return legacy;
}

async function withTempStore(test) {
  const directory = join(
    tmpdir(),
    `tau-file-session-store-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  try {
    await test(new FileSessionStore({ directory }), directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("FileSessionStore", () => {
  it("stores a native worker in the parent session log", async () => {
    await withTempStore(async (store) => {
      await store.commitSessionSnapshot(createSnapshot("session-1", "parent"));
      const states = store.subagentStates("session-1");
      const state = {
        agentId: "child",
        revision: 3,
        modelContextKey: "openai/gpt:medium",
        historyEntries: [
          { id: "u", message: { role: "user", content: "task", timestamp: 1 } },
          {
            id: "a",
            message: {
              role: "assistant",
              content: [
                { type: "text", text: "running" },
                { type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } },
              ],
              api: "openai-responses",
              provider: "openai",
              model: "gpt",
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "toolUse",
              timestamp: 2,
            },
          },
          {
            id: "r",
            message: {
              role: "toolResult",
              toolCallId: "call",
              toolName: "bash",
              content: [{ type: "text", text: "/repo" }],
              isError: false,
              timestamp: 3,
            },
          },
        ],
      };
      await states.save("child", state);
      await expect(store.subagentStates("session-1").read("child")).resolves.toEqual(state);
    });
  });

  it("discards only an unterminated tail, recovering an admitted call once without replaying it", async () => {
    await withTempStore(async (store, directory) => {
      const path = join(directory, "c2Vzc2lvbi0x.jsonl");
      const id = "session-1";
      await store.commitSessionSnapshot(createSnapshot(id, "parent"));
      await store.subagentStates(id).admit(id, "uncommitted", {
        type: "toolCall",
        id: "call",
        name: "test",
        arguments: { key: "specific value" },
      });
      await store
        .subagentStates(id)
        .admit(id, "uncommitted", { type: "toolCall", id: "call2", name: "test", arguments: {} });
      await store.subagentStates(id).bufferResult(id, "uncommitted", {
        role: "toolResult",
        toolCallId: "call2",
        toolName: "test",
        isError: false,
        timestamp: 2,
        content: [{ type: "text", text: "already finished" }],
      });
      await appendFile(path, '{"type":"session",');
      for (let i = 0; i < 2; i++) {
        const release = await store.acquireSession(id);
        try {
          const recovered = await store.loadSession(id);
          expect(recovered.messages).toHaveLength(3);
          expect(recovered.messages.at(-1).message.content[0].text).toContain("specific value");
          expect(recovered.messages.at(-1).message.content[0].text).toContain("already finished");
          expect(recovered.messages.at(-1).message.content[0].text).toContain(
            "completion status is unknown",
          );
          expect((await readFile(path, "utf8")).endsWith("\n")).toBe(true);
        } finally {
          await release();
        }
      }
      await appendFile(path, '{"type":"broken"}\n');
      await expect(store.loadSession(id)).rejects.toThrow();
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

  it.each([true, false])(
    "preserves compacted goal history and unrelated metadata from version 10 (marker: %s)",
    async (withMarker) => {
      await withTempStore(async (store, directory) => {
        const summary = "The earlier objective was shipped using update_goal.";
        const metadata = [
          { type: "compaction", version: 1, summary },
          ...(withMarker ? [{ type: "goal-turn", version: 1 }] : []),
        ];
        const encoded = Buffer.from(JSON.stringify(metadata)).toString("base64url");
        const text = `\u001eTAU_METADATA_V1:${encoded}\u001e${summary}`;
        const snapshot = createSnapshot("old-compacted-goal", text);
        snapshot.goal = null;
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.json`),
          JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 10, snapshot }),
        );
        const loaded = await store.loadSession(snapshot.sessionId);
        expect(loaded).not.toHaveProperty("goal");
        const entry = loaded.messages.find((message) => message.id === "entry-1");
        const projected = splitTauUserText(entry.message.content[0].text);
        expect(projected.metadata).toEqual([{ type: "compaction", version: 1, summary }]);
        expect(projected.modelText).toBe(summary);
        const retirement = loaded.messages.at(-1).message;
        expect(retirement.role).toBe("user");
        const instruction = splitTauUserText(retirement.content);
        expect(instruction.hiddenSystemBlocks).toHaveLength(1);
        expect(instruction.displayText).toBe("");
        expect(loaded.messages).toHaveLength(snapshot.messages.length + 1);
        expect(loaded.timeline).toEqual(snapshot.timeline);
      });
    },
  );

  it("normalizes obsolete Fly selection and presentation metadata from version 9", async () => {
    await withTempStore(async (store, directory) => {
      await mkdir(directory, { recursive: true });
      const snapshot = createSnapshot("legacy-fly", "recoverable text");
      snapshot.executionEnvironment = {
        kind: "fly-sprite",
        apiId: "old-api",
        spriteName: "existing",
        cwd: "/repo",
        home: "/home/sprite",
      };
      delete snapshot.catalog.mcpServers;
      snapshot.catalog.prompts = [{ id: "review", description: "old description" }];
      for (const persona of snapshot.catalog.personas) persona.skills = ["old-selection"];
      await writeFile(
        join(directory, `${Buffer.from(snapshot.sessionId).toString("base64url")}.json`),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 9, snapshot }),
      );
      const loaded = await store.loadSession(snapshot.sessionId);
      expect(loaded.messages).toEqual(snapshot.messages);
      expect(loaded.executionEnvironment).toEqual({
        kind: "fly-sprite",
        spriteName: "existing",
        cwd: "/repo",
        home: "/home/sprite",
      });
      expect(loaded.catalog.prompts).toEqual([{ id: "review", label: "review" }]);
      expect(loaded.catalog.mcp).toEqual({ status: "unavailable", reason: "remote-execution" });
      expect(loaded.catalog.speechVocabulary).toEqual([]);
      for (const persona of loaded.catalog.personas) expect(persona).not.toHaveProperty("skills");
    });
  });

  it("persists, loads, and lists snapshots", async () => {
    await withTempStore(async (store) => {
      await expect(
        store.commitSessionSnapshot(createSnapshot("session/one", "hello")),
      ).resolves.toBeUndefined();
      await expect(
        store.commitSessionSnapshot(createSnapshot("session-two", "hi", 2)),
      ).resolves.toBeUndefined();

      await expect(store.loadSession("session/one")).resolves.toEqual(
        createSnapshot("session/one", "hello"),
      );
      await expect(store.listSessionHeaders()).resolves.toEqual([
        expect.objectContaining({ sessionId: "session-two" }),
        expect.objectContaining({ sessionId: "session/one" }),
      ]);

      await expect(store.loadSession("session-two")).resolves.toEqual(
        createSnapshot("session-two", "hi", 2),
      );
    });
  });

  it("drops stored persona tool selections without changing conversation messages", async () => {
    await withTempStore(async (store, directory) => {
      const snapshot = createSnapshot("session-1", "retained conversation");
      snapshot.catalog.personas[0].tools = [
        "bash",
        "spawn_agent",
        "list_agents",
        "wait_for_agents",
      ];
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 12, snapshot }),
      );
      const loaded = await store.loadSession("session-1");
      expect(loaded.catalog.personas[0]).not.toHaveProperty("tools");
      expect(loaded.messages).toEqual(snapshot.messages);
    });
  });

  it("loads version 2 sessions", async () => {
    await withTempStore(async (store, directory) => {
      const snapshot = createSnapshot("session-1", "hello");
      const versionTwoSnapshot = createVersionFiveSnapshot(snapshot);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: 2,
          snapshot: versionTwoSnapshot,
        }),
        "utf8",
      );

      await expect(store.loadSession("session-1")).resolves.toEqual(snapshot);
    });
  });

  it("migrates unversioned snapshots and removes legacy pruning presentation", async () => {
    await withTempStore(async (store, directory) => {
      const toolCall = {
        type: "toolCall",
        id: "tool-1",
        name: "bash",
        arguments: { command: "pwd" },
      };
      const current = createProtocolSnapshot({
        sessionId: "session-1",
        revision: 7,
        historyEntries: [
          {
            id: "assistant-1",
            message: {
              role: "assistant",
              api: "openai-responses",
              provider: "openai",
              model: "gpt-5.5",
              stopReason: "toolUse",
              content: [toolCall],
            },
          },
        ],
        timeline: [
          { type: "message", id: "timeline-assistant-1", messageId: "assistant-1" },
          {
            type: "operation",
            id: "operation-prune",
            operation: { kind: "prune", status: "succeeded", startedAt: 1, finishedAt: 2 },
          },
        ],
        tools: {
          "tool-1": {
            id: "tool-1",
            toolCallId: "tool-1",
            toolName: "bash",
            call: { messageId: "assistant-1", contentIndex: 0 },
            status: "queued",
            facetIds: ["tool-ui-tool-1"],
          },
        },
        facets: {
          "tool-ui-tool-1": {
            id: "tool-ui-tool-1",
            subject: { type: "tool", id: "tool-1" },
            kind: "tau.tool-ui-events",
            version: 1,
            data: {
              events: [{ type: "tool_pruned", toolCallId: "tool-1", content: "pruned" }],
            },
          },
          "operation-prune-facet": {
            id: "operation-prune-facet",
            subject: { type: "operation", id: "operation-prune" },
            kind: "tau.operation",
            version: 1,
            data: {},
          },
        },
      });
      const {
        agentState: _agentState,
        costTotal: _costTotal,
        operations: _operations,
        ...legacy
      } = current;
      legacy.timeline = [
        { type: "message", id: "timeline-assistant-1", messageId: "assistant-1" },
        {
          type: "operation",
          id: "operation-prune",
          operation: { kind: "prune", status: "succeeded", startedAt: 1, finishedAt: 2 },
        },
      ];
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "c2Vzc2lvbi0x.json"), JSON.stringify(legacy), "utf8");

      await expect(store.loadSession("session-1")).resolves.toEqual({
        ...current,
        agentState: {
          revision: current.revision,
          modelContextKey: LEGACY_SESSION_MODEL_CONTEXT_KEY,
        },
        timeline: {
          epoch: 1,
          sequence: 2,
          items: current.timeline.items.filter((item) => item.type !== "operation"),
        },
        operations: {},
        tools: {
          "tool-1": {
            ...current.tools["tool-1"],
            facetIds: [],
          },
        },
        facets: {},
      });
    });
  });

  it("migrates version 5 array timelines and legacy notices", async () => {
    await withTempStore(async (store, directory) => {
      const snapshot = createSnapshot("session-1", "hello");
      const expected = {
        ...snapshot,
        timeline: {
          epoch: 1,
          sequence: 2,
          items: [
            ...snapshot.timeline.items,
            {
              type: "notice",
              id: "legacy-notice",
              sequence: 2,
              createdAt: 2,
              notice: {
                kind: "tau.recovered.notice",
                version: 1,
                severity: "warn",
                subject: { type: "session" },
                presentation: {
                  title: "history unavailable",
                  content: ["the session will continue"],
                },
                data: {},
              },
            },
          ],
        },
      };
      const legacy = createVersionFiveSnapshot(snapshot);
      legacy.timeline.push({
        type: "notice",
        id: "legacy-notice",
        notice: {
          severity: "warn",
          text: "history unavailable\nthe session will continue",
          timestamp: 2,
        },
      });
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 5, snapshot: legacy }),
        "utf8",
      );

      await expect(store.loadSession("session-1")).resolves.toEqual(expected);
    });
  });

  it("migrates persisted blocked turn outcomes to ordered notices", async () => {
    await withTempStore(async (store, directory) => {
      const snapshot = createSnapshot("session-1", "hello");
      const legacy = createVersionFiveSnapshot(snapshot);
      legacy.messages.find((message) => message.id === "entry-1").turn = {
        status: "blocked",
        reason: "auto-compaction-failed",
        message: "summary unavailable",
      };
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: 5,
          snapshot: legacy,
        }),
        "utf8",
      );

      await expect(store.loadSession("session-1")).resolves.toEqual({
        ...snapshot,
        turns: {
          "entry-1": {
            userHistoryEntryId: "entry-1",
            state: "settled",
            outcome: legacy.messages.find((message) => message.id === "entry-1").turn,
          },
        },
        timeline: {
          epoch: 1,
          sequence: 2,
          items: [
            ...snapshot.timeline.items,
            {
              type: "notice",
              id: "recovered-turn-blocked-entry-1",
              sequence: 2,
              createdAt: 0,
              notice: {
                kind: "tau.turn.blocked",
                version: 1,
                severity: "error",
                subject: { type: "message", id: "entry-1" },
                presentation: {
                  title: "turn blocked",
                  content: ["summary unavailable"],
                },
                data: { reason: "auto-compaction-failed" },
              },
            },
          ],
        },
      });
    });
  });

  it("does not duplicate persisted failures represented by an assistant error", async () => {
    await withTempStore(async (store, directory) => {
      const snapshot = createProtocolSnapshot({
        sessionId: "session-1",
        historyEntries: [
          {
            id: "entry-1",
            message: { role: "user", content: [{ type: "text", text: "hello" }] },
          },
          {
            id: "entry-2",
            message: {
              role: "assistant",
              content: [],
              provider: "openai",
              model: "gpt-5.5",
              stopReason: "error",
              errorMessage: "provider unavailable",
            },
          },
        ],
      });
      const legacy = createVersionFiveSnapshot(snapshot);
      legacy.messages.find((message) => message.id === "entry-1").turn = {
        status: "failed",
        stopReason: "error",
        errorMessage: "provider unavailable",
      };
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: 5,
          snapshot: legacy,
        }),
        "utf8",
      );

      snapshot.turns["entry-1"] = {
        userHistoryEntryId: "entry-1",
        state: "settled",
        outcome: legacy.messages.find((message) => message.id === "entry-1").turn,
      };
      await expect(store.loadSession("session-1")).resolves.toEqual(snapshot);
    });
  });

  it("drops subagents saved before they could be reopened, keeping session history", async () => {
    await withTempStore(async (store, directory) => {
      const snapshot = createSnapshot("session-1", "hello");
      const legacy = structuredClone(snapshot);
      legacy.agents.child = {};
      legacy.facets.child = { subject: { type: "agent", id: "child" } };
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 17, snapshot: legacy }),
      );
      await expect(store.loadSession("session-1")).resolves.toEqual(snapshot);
    });
  });

  it("converts an older session without obsolete continuations or unreadable workers", async () => {
    await withTempStore(async (store, directory) => {
      const continuation = (id) => ({
        id,
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `\u001eTAU_METADATA_V1:${Buffer.from(
                JSON.stringify([{ type: "auto-compaction-continuation", version: 1 }]),
              ).toString("base64url")}\u001e`,
            },
          ],
          timestamp: 2,
        },
      });
      const agent = (id) => ({
        id,
        parentId: "main",
        depth: 1,
        title: id,
        model: { provider: "openai", id: "gpt", reasoning: "medium" },
        workingDirectory: "/tmp/project",
        availability: "idle",
        createdAt: 1,
        run: {
          revision: 1,
          status: "succeeded",
          startedAt: 1,
          finishedAt: 2,
          interruptRequested: false,
          response: "done",
        },
        costTotal: 0,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          contextWindowUsageTokens: 2,
          contextWindow: 200_000,
        },
      });
      const expected = createSnapshot("session-1", "hello");
      expected.agents = { child: agent("child"), broken: agent("broken") };
      const legacy = structuredClone(expected);
      legacy.messages.push({
        ...continuation("continuation"),
        state: "committed",
        modelVisible: true,
      });
      const child = {
        agentId: "child",
        revision: 2,
        modelContextKey: "openai/gpt:medium",
        historyEntries: [
          { id: "task", message: { role: "user", content: "task", timestamp: 1 } },
          continuation("child-continuation"),
        ],
      };
      const subagents = join(directory, "c2Vzc2lvbi0x.json.subagents");
      await mkdir(subagents, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 19, snapshot: legacy }),
      );
      await writeFile(
        join(subagents, "Y2hpbGQ.json"),
        JSON.stringify({ version: 1, state: child }),
      );
      await writeFile(join(subagents, "YnJva2Vu.json"), "{");

      await expect(store.loadSession("session-1")).resolves.toEqual(expected);
      const states = store.subagentStates("session-1");
      await expect(states.read("child")).resolves.toEqual({
        ...child,
        historyEntries: child.historyEntries.slice(0, 1),
      });
      await expect(states.read("broken")).resolves.toBeUndefined();
      await expect(readFile(join(subagents, "YnJva2Vu.json"), "utf8")).resolves.toBe("{");
      await expect(access(join(subagents, "Y2hpbGQ.json"))).rejects.toThrow();
    });
  });

  it("migrates v18 claudeCodeSessionId on saved subagents to externalSessionId", async () => {
    await withTempStore(async (store, directory) => {
      const sessionId = "11111111-2222-4333-8444-555555555555";
      const baseAgent = {
        id: "agent-1",
        parentId: "main",
        depth: 1,
        title: "claude worker",
        model: { provider: "claude-code", id: "claude-opus-5-5", reasoning: "medium" },
        workingDirectory: "/tmp/project",
        availability: "idle",
        createdAt: 1,
        run: {
          revision: 1,
          status: "succeeded",
          startedAt: 1,
          finishedAt: 2,
          interruptRequested: false,
          response: "done",
        },
        costTotal: 0,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          contextWindowUsageTokens: 15,
          contextWindow: 200_000,
        },
      };
      const expected = createSnapshot("session-1", "hello");
      expected.agents["agent-1"] = { ...baseAgent, externalSessionId: sessionId };
      const legacy = createSnapshot("session-1", "hello");
      legacy.agents["agent-1"] = {
        ...baseAgent,
        originHistoryEntryId: "entry-1",
        claudeCodeSessionId: sessionId,
      };
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({ format: STORED_SESSION_DOCUMENT_FORMAT, version: 18, snapshot: legacy }),
      );
      await expect(store.loadSession("session-1")).resolves.toEqual(expected);
    });
  });

  it("rejects noncanonical current-version snapshots", async () => {
    await withTempStore(async (store, directory) => {
      const legacy = createVersionFiveSnapshot(createSnapshot("session-1", "hello"));
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: STORED_SESSION_DOCUMENT_VERSION,
          snapshot: legacy,
        }),
        "utf8",
      );

      await expect(store.loadSession("session-1")).rejects.toThrow(
        "stored session snapshot is invalid: session-1",
      );
    });
  });

  it("rejects stored sessions written by a newer storage version", async () => {
    await withTempStore(async (store, directory) => {
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: STORED_SESSION_DOCUMENT_VERSION + 1,
          snapshot: createSnapshot("session-1", "future"),
        }),
        "utf8",
      );

      await expect(store.loadSession("session-1")).rejects.toThrow(
        "stored session was created by a newer Tau version",
      );
    });
  });

  it("rejects corrupt stored snapshots", async () => {
    await withTempStore(async (store, directory) => {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "c2Vzc2lvbi0x.json"), "{bad-json", "utf8");

      await expect(store.loadSession("session-1")).rejects.toThrow(
        "stored session snapshot is not valid JSON: session-1",
      );
    });
  });

  it("rejects stored snapshots under the wrong session id", async () => {
    await withTempStore(async (store, directory) => {
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "c2Vzc2lvbi0x.json"),
        JSON.stringify({
          format: STORED_SESSION_DOCUMENT_FORMAT,
          version: STORED_SESSION_DOCUMENT_VERSION,
          snapshot: createSnapshot("session-2", "wrong"),
        }),
        "utf8",
      );

      await expect(store.loadSession("session-1")).rejects.toThrow(
        "stored session snapshot id mismatch: session-1",
      );
    });
  });

  it("rejects invalid snapshots before committing them", async () => {
    await withTempStore(async (store) => {
      await expect(
        store.commitSessionSnapshot({
          ...createSnapshot("session-1", "entry"),
          settings: "invalid",
        }),
      ).rejects.toThrow("session snapshot is invalid");

      await expect(store.loadSession("session-1")).resolves.toBeUndefined();
      await expect(store.listSessionHeaders()).resolves.toEqual([]);
    });
  });

  it("rejects stale expected revisions under the session file lock", async () => {
    await withTempStore(async (store) => {
      await store.commitSessionSnapshot(createSnapshot("session-1", "hello", 1), {
        expectedRevision: 0,
      });
      await store.commitSessionSnapshot(createSnapshot("session-1", "updated", 2), {
        expectedRevision: 1,
      });

      await expect(
        store.commitSessionSnapshot(createSnapshot("session-1", "stale", 3), {
          expectedRevision: 1,
        }),
      ).rejects.toBeInstanceOf(SessionStoreConflictError);
      await expect(store.loadSession("session-1")).resolves.toEqual(
        createSnapshot("session-1", "updated", 2),
      );
    });
  });

  it("recovers a lock owned by a process that no longer exists", async () => {
    await withTempStore(async (store, directory) => {
      const lockPath = join(directory, "c2Vzc2lvbi0x.json.lock");
      await mkdir(lockPath, { recursive: true });
      await writeFile(
        join(lockPath, "owner.json"),
        JSON.stringify({
          pid: 2_147_483_647,
          processIdentity: "exited-owner",
          token: "stale-owner",
          createdAt: 1,
        }),
        "utf8",
      );

      await expect(
        store.commitSessionSnapshot(createSnapshot("session-1", "recovered")),
      ).resolves.toBeUndefined();
      await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(store.loadSession("session-1")).resolves.toEqual(
        createSnapshot("session-1", "recovered"),
      );
    });
  });

  it("recovers a session lease whose PID belongs to a different process", async () => {
    await withTempStore(async (store, directory) => {
      const leasePath = join(directory, "c2Vzc2lvbi0x.json.lease");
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

  it("uses owner-only permissions for snapshot directories and files", async () => {
    await withTempStore(async (store, directory) => {
      const previousUmask = process.umask(0o777);
      try {
        await store.commitSessionSnapshot(createSnapshot("session-1", "private"));
      } finally {
        process.umask(previousUmask);
      }

      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(join(directory, "c2Vzc2lvbi0x.jsonl"))).mode & 0o777).toBe(0o600);

      await chmod(directory, 0o755);
      await chmod(join(directory, "c2Vzc2lvbi0x.jsonl"), 0o644);
      await store.loadSession("session-1");

      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(join(directory, "c2Vzc2lvbi0x.jsonl"))).mode & 0o777).toBe(0o600);
    });
  });

  it("cleans store-owned snapshot temporaries on startup and commit", async () => {
    await withTempStore(async (_store, directory) => {
      await mkdir(directory, { recursive: true });
      const startupTemp = join(
        directory,
        "c2Vzc2lvbi0x.json.100.100.00000000-0000-4000-8000-000000000001.tmp",
      );
      await writeFile(startupTemp, "stale", { mode: 0o600 });

      const store = new FileSessionStore({ directory });
      await store.listSessionHeaders();
      await expect(access(startupTemp)).rejects.toMatchObject({ code: "ENOENT" });

      await store.commitSessionSnapshot(createSnapshot("session-1", "private"));
      const commitTemp = join(
        directory,
        "c2Vzc2lvbi0x.json.100.200.00000000-0000-4000-8000-000000000002.tmp",
      );
      await writeFile(commitTemp, "stale", { mode: 0o600 });

      await store.commitSessionSnapshot(createSnapshot("session-1", "updated", 2));
      await expect(access(commitTemp)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
