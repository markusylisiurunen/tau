import { describe, expect, it } from "vitest";
import { applySessionBatch, mainAgent } from "../dist/protocol/session_protocol.js";
import { MemorySessionStore } from "../dist/store/memory_session_store.js";
import { SessionStoreConflictError } from "../dist/store/session_store.js";
import { createProtocolSession } from "./helpers/session_protocol_fixtures.js";

describe("MemorySessionStore", () => {
  it("isolates durable state from callers and exposes the current lifecycle", async () => {
    const store = new MemorySessionStore();
    const { header, batch, snapshot } = createProtocolSession();
    const started = {
      fromRevision: 1,
      toRevision: 3,
      events: [{ type: "agent.started", agentId: header.sessionId, timestamp: 5 }],
    };
    await store.commitSessionBatch(header, batch);
    await store.commitSessionBatch(snapshot, started);
    const expected = structuredClone(applySessionBatch(snapshot, started));
    const headers = await store.listSessionHeaders();
    expect(headers).toEqual([{ ...header, lifecycle: "running" }]);
    headers[0].executionEnvironment.cwd = "/changed";
    batch.events[1].config.prompt.shared = "new prompt";
    const loaded = await store.loadSession(header.sessionId);
    expect(loaded).toEqual(expected);
    mainAgent(loaded).windows.length = 0;
    expect(await store.loadSession(header.sessionId)).toEqual(expected);
  });

  it("rejects stale, live-only and invalid batches without applying earlier facts", async () => {
    const store = new MemorySessionStore();
    const { header, batch, snapshot } = createProtocolSession();
    const agentId = header.sessionId;
    await store.commitSessionBatch(header, batch);
    await expect(store.commitSessionBatch(header, batch)).rejects.toBeInstanceOf(
      SessionStoreConflictError,
    );
    const started = { type: "agent.started", agentId, timestamp: 5 };
    for (const event of [
      { type: "agent.availabilityChanged", agentId, timestamp: 6, reason: "offline" },
      { type: "input.recorded", agentId, timestamp: 6, messageId: "unknown" },
    ]) {
      await expect(
        store.commitSessionBatch(header, {
          fromRevision: 1,
          toRevision: 2,
          events: [started, event],
        }),
      ).rejects.toThrow();
      expect(await store.loadSession(agentId)).toEqual(snapshot);
    }
  });
});
