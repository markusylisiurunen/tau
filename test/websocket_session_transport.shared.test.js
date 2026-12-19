import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  runWebSocketSessionServer,
  WebSocketSessionServer,
} from "../dist/core/modes/websocket_server.js";
import { mainAgent, SESSION_PROTOCOL_VERSION } from "../dist/protocol/session_protocol.js";
import { createTauSdkClientFromTransport } from "../dist/sdk/session.js";
import { WebSocketSessionProtocolTransport } from "../dist/transport/websocket_session_transport.js";
import {
  createProtocolConfig,
  createProtocolExecResult,
} from "./helpers/session_protocol_fixtures.js";
import { createHost } from "./helpers/transport_host.js";

const localCreateInput = {
  executionEnvironment: { kind: "local", cwd: "/repo" },
  attributes: { source: "test" },
};

async function withServer(options, run) {
  const { host, sessions } = createHost({ sessionOptions: options?.sessionOptions });
  const abortController = new AbortController();
  let serverPromise;
  const listening = new Promise((resolve) => {
    serverPromise = runWebSocketSessionServer({
      host,
      hostname: "127.0.0.1",
      port: 0,
      authToken: options?.authToken,
      signal: abortController.signal,
      onListening: resolve,
    });
  });
  const address = await listening;

  try {
    return await run(`ws://${address.hostname}:${address.port}`, sessions);
  } finally {
    abortController.abort();
    await serverPromise;
  }
}

function createConnectingSocket() {
  const listeners = new Map();
  const socket = {
    readyState: 0,
    closeCalls: [],
    send: vi.fn(),
    close: vi.fn((code, reason) => {
      socket.closeCalls.push([code, reason]);
      socket.readyState = 2;
      listeners.get("close")?.({ type: "close" });
    }),
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) {
        listeners.delete(type);
      }
    },
  };
  return socket;
}

function createControllableSocket() {
  const listeners = new Map();
  const socket = {
    readyState: 0,
    sent: [],
    send: vi.fn((payload) => {
      socket.sent.push(JSON.parse(payload));
      const request = socket.sent.at(-1);
      if (request.method === "initialize") {
        socket.emitMessage({
          version: SESSION_PROTOCOL_VERSION,
          type: "response",
          id: request.id,
          ok: true,
          result: {
            protocolVersion: SESSION_PROTOCOL_VERSION,
            methods: ["initialize"],
            alreadyInitialized: false,
          },
        });
      }
    }),
    close: vi.fn((code, reason) => {
      void code;
      void reason;
      socket.readyState = 3;
      listeners.get("close")?.({ type: "close" });
    }),
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) {
        listeners.delete(type);
      }
    },
    emitOpen() {
      socket.readyState = 1;
      listeners.get("open")?.({ type: "open" });
    },
    emitMessage(message) {
      listeners.get("message")?.({ data: JSON.stringify(message) });
    },
  };
  return socket;
}

class FakeServerSocket extends EventEmitter {
  OPEN = 1;
  CLOSED = 3;
  readyState = this.OPEN;
  send = vi.fn();
  close = vi.fn((code, reason) => {
    void code;
    void reason;
    this.readyState = this.CLOSED;
    this.emit("close");
  });
  terminate = vi.fn(() => {
    this.readyState = this.CLOSED;
    this.emit("close");
  });
}

describe("WebSocketSessionProtocolTransport", () => {
  it("drives the sdk session facade over websocket", async () => {
    await withServer(undefined, async (url) => {
      const transport = new WebSocketSessionProtocolTransport({ url });
      const client = await createTauSdkClientFromTransport(transport);
      const session = await client.sessions.create(localCreateInput);
      const revisions = [];
      const unsubscribe = session.subscribe((state) => revisions.push(state.revision));

      await expect(session.send("hello")).resolves.toEqual({ messageId: expect.any(String) });
      await expect(session.waitForIdle()).resolves.toEqual({ status: "completed" });
      await expect(session.exec("pwd")).resolves.toEqual(
        createProtocolExecResult({ output: "/repo\n" }),
      );

      expect(revisions).toEqual([1, 2, 3]);

      unsubscribe();
      await client.close();
    });
  });

  it("shows the same native worker draft on live updates and a fresh attach", async () => {
    await withServer(undefined, async (url, sessions) => {
      const client = await createTauSdkClientFromTransport(
        new WebSocketSessionProtocolTransport({ url }),
      );
      try {
        const session = await client.sessions.create(localCreateInput);
        const hosted = sessions.get(session.id);
        const agentId = "worker";
        const updates = [];
        session.subscribe((_state, change) => {
          if (change) updates.push(change);
        });
        hosted.publish([
          {
            type: "agent.created",
            parentId: session.id,
            agentId,
            title: "research",
            config: createProtocolConfig({ settings: { notifications: false } }),
          },
          { type: "agent.started", agentId },
          { type: "assistant.started", agentId, messageId: "answer" },
        ]);
        const preview = {
          type: "assistant.preview",
          agentId,
          messageId: "answer",
          text: { append: "partial" },
        };
        hosted.publish([preview]);
        const live = await hosted.snapshot();
        await vi.waitFor(() => expect(session.state).toEqual(live));
        expect(updates.at(-1)).toMatchObject({ type: "events", events: [preview] });
        expect(live.agents[agentId].draft.message.content).toEqual([
          { type: "text", text: "partial" },
        ]);
        await expect(session.waitForIdle()).resolves.toBeNull();
        await session.unobserve();
        const reattached = await client.sessions.observe(session.id);
        expect(reattached.state).toEqual(live);
      } finally {
        await client.close();
      }
    });
  });

  it("delivers pending user messages over websocket", async () => {
    await withServer({ sessionOptions: { holdWork: true } }, async (url) => {
      const transport = new WebSocketSessionProtocolTransport({ url });
      const client = await createTauSdkClientFromTransport(transport);
      const session = await client.sessions.create(localCreateInput);
      await session.send("start");
      const idle = session.waitForIdle();
      const { messageId } = await session.send("run tests", { mode: "queue" });
      const queued = {
        id: messageId,
        mode: "queue",
        content: [{ type: "text", text: "run tests" }],
      };
      expect(mainAgent(session.state).pendingUserMessages.messages).toEqual([queued]);
      await expect(session.cancelPendingMessages()).resolves.toEqual({ cancelled: [queued] });
      expect(mainAgent(session.state).pendingUserMessages.messages).toEqual([]);
      await session.interrupt();
      await expect(idle).resolves.toEqual({ status: "interrupted" });
      await client.close();
    });
  });

  it("requires the configured websocket auth token", async () => {
    await withServer({ authToken: "secret" }, async (url) => {
      const transport = new WebSocketSessionProtocolTransport({ url, authToken: "wrong" });

      await expect(
        createTauSdkClientFromTransport(transport, { connectTimeoutMs: 200 }),
      ).rejects.toThrow("tau websocket closed unexpectedly");
    });
  });

  it("closes a connecting websocket when transport close races connect", async () => {
    const socket = createConnectingSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });

    const connect = transport
      .connect({ client: { name: "test", version: "1" } }, 10_000)
      .catch((error) => error);
    await Promise.resolve();

    await transport.close();

    await expect(connect).resolves.toMatchObject({
      message: "tau websocket transport was closed",
    });
    expect(socket.close).toHaveBeenCalledWith(1000, "client closed");
  });

  it("notifies failure listeners when the websocket closes unexpectedly", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });
    const onFailure = vi.fn();
    transport.onFailure(onFailure);

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;

    socket.close();

    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "TauTransportError",
        message: "tau websocket closed unexpectedly",
      }),
    );
    await transport.close();
  });

  it("treats websocket send failures as terminal transport failures", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });
    const onFailure = vi.fn();
    transport.onFailure(onFailure);

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;
    socket.send.mockImplementation(() => {
      throw new Error("socket write failed");
    });

    await expect(transport.request("session.list", {})).rejects.toMatchObject({
      name: "TauTransportError",
      message: "failed to write request to tau websocket",
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    await expect(transport.request("session.list", {})).rejects.toMatchObject({
      message: "failed to write request to tau websocket",
    });
    await transport.close();
  });

  it("rejects malformed correlated responses without failing the transport", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;

    const malformedRequest = transport.request("session.list", {});
    const malformedRequestId = socket.sent.at(-1).id;
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: malformedRequestId,
      ok: false,
      error: {
        code: "internal_error",
      },
    });

    await expect(malformedRequest).rejects.toMatchObject({
      name: "TauTransportError",
      message: "received malformed session protocol response",
    });

    const validRequest = transport.request("session.list", {});
    const validRequestId = socket.sent.at(-1).id;
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: validRequestId,
      ok: true,
      result: { sessions: [] },
    });
    await expect(validRequest).resolves.toEqual({ sessions: [] });

    await transport.close();
  });

  it("rejects successful responses with invalid method results", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;

    const snapshotRequest = transport.request("session.snapshot", { sessionId: "session-1" });
    const snapshotRequestId = socket.sent.at(-1).id;
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: snapshotRequestId,
      ok: true,
      result: {
        sessionId: "session-1",
        status: "idle",
        executionEnvironment: { kind: "local", cwd: "/repo", home: "/home/user" },
        historyEntries: [],
      },
    });

    await expect(snapshotRequest).rejects.toMatchObject({
      name: "TauTransportError",
      message: expect.stringContaining(
        "received invalid session protocol response result: session.snapshot result is invalid",
      ),
    });

    await transport.close();
  });

  it("fails websocket transport on responses for unknown request ids", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;

    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: "unknown-request",
      ok: true,
      result: { sessions: [] },
    });
    await Promise.resolve();

    await expect(transport.request("session.list", {})).rejects.toMatchObject({
      name: "TauTransportError",
      message: "received response for unknown session protocol request 'unknown-request'",
    });

    await transport.close();
  });

  it("fails websocket transport on error responses for unknown request ids", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;

    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: "unknown-request",
      ok: false,
      error: {
        code: "internal_error",
        message: "late failure",
      },
    });
    await Promise.resolve();

    await expect(transport.request("session.list", {})).rejects.toMatchObject({
      name: "TauTransportError",
      message: "received response for unknown session protocol request 'unknown-request'",
    });

    await transport.close();
  });

  it("fails websocket transport on malformed responses for unknown request ids", async () => {
    const socket = createControllableSocket();
    const transport = new WebSocketSessionProtocolTransport({
      url: "ws://localhost:1",
      webSocketFactory: () => socket,
    });

    const connect = transport.connect({ client: { name: "test", version: "1" } }, 500);
    socket.emitOpen();
    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: ["initialize"],
    });
    await connect;

    socket.emitMessage({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: "unknown-request",
      ok: false,
      error: {
        code: "internal_error",
      },
    });
    await Promise.resolve();

    await expect(transport.request("session.list", {})).rejects.toMatchObject({
      name: "TauTransportError",
      message: "received malformed response for unknown session protocol request 'unknown-request'",
    });

    await transport.close();
  });

  it("shuts down the host when websocket listen fails", async () => {
    const occupied = createServer();
    await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const address = occupied.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("test server did not expose a TCP address");
    }

    const { host } = createHost();
    host.shutdown = vi.fn(host.shutdown);

    try {
      await expect(
        runWebSocketSessionServer({
          host,
          hostname: "127.0.0.1",
          port: address.port,
        }),
      ).rejects.toThrow();
      expect(host.shutdown).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve, reject) => {
        occupied.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(undefined);
        });
      });
    }
  });

  it("interrupts active turns before websocket host shutdown", async () => {
    const { host, sessions } = createHost({ sessionOptions: { holdWork: true } });
    const abortController = new AbortController();
    let serverPromise;
    const listening = new Promise((resolve) => {
      serverPromise = runWebSocketSessionServer({
        host,
        hostname: "127.0.0.1",
        port: 0,
        signal: abortController.signal,
        onListening: resolve,
      });
    });
    const address = await listening;
    const transport = new WebSocketSessionProtocolTransport({
      url: `ws://${address.hostname}:${address.port}`,
    });
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.create(localCreateInput);
    const hostedSession = sessions.get("session-1");

    await session.send("long websocket task");
    const idle = session.waitForIdle().catch((error) => error);

    abortController.abort();
    await serverPromise;

    await expect(idle).resolves.toBeInstanceOf(Error);
    expect(hostedSession.interruptActiveWork).toHaveBeenCalled();
    expect(mainAgent(await hostedSession.snapshot()).lifecycle).toBe("idle");
    expect(sessions.size).toBe(0);
  });

  it("owns websocket send failures at the server boundary", async () => {
    const { host } = createHost();
    const server = new WebSocketSessionServer({ host });
    const socket = new FakeServerSocket();
    let sendCount = 0;
    socket.send = vi.fn(() => {
      sendCount += 1;
      if (sendCount > 1) {
        throw new Error("socket write failed");
      }
    });

    server.accept(socket, undefined);
    socket.emit("message", Buffer.from("{bad json"), false);
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.close).toHaveBeenCalledWith(1011, "session protocol send failed");
    await server.close();
  });
});
