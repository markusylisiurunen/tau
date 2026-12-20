import { describe, expect, it, vi } from "vitest";
import { currentEntries, mainAgent } from "../dist/protocol/session_protocol.js";
import { createTauSdkClientFromTransport } from "../dist/sdk/session.js";
import { InProcessSessionProtocolTransport } from "../dist/transport/in_process_session_transport.js";
import { createHost } from "./helpers/transport_host.js";

const localCreateInput = {
  executionEnvironment: { kind: "local", cwd: "/repo" },
  attributes: { source: "test" },
};

describe("InProcessSessionProtocolTransport", () => {
  it("uses only local state for repeated sends, idle waits and settings commands", async () => {
    const { host, sessions } = createHost();
    const client = await createTauSdkClientFromTransport(
      new InProcessSessionProtocolTransport({ host }),
    );
    try {
      const session = await client.sessions.create(localCreateInput);
      const hosted = sessions.get(session.id);
      hosted.snapshot.mockClear();
      for (let n = 0; n < 3; n++) {
        const { messageId } = await session.send(`task ${n}`);
        expect(await session.waitForIdle()).toEqual({ status: "completed" });
        expect(currentEntries(mainAgent(session.state)).at(-2).id).toBe(messageId);
      }
      expect(await session.compact()).toEqual({ revision: session.state.revision });
      expect(currentEntries(mainAgent(session.state)).at(-1).id).toBe("summary");
      expect(mainAgent(session.state).windows[0].entries).toHaveLength(6);
      expect(await session.reload()).toEqual({
        revision: session.state.revision,
        counts: { personas: 1, prompts: 1, skills: 0 },
        warnings: [],
      });
      expect(mainAgent(session.state).prompt.shared).toBe("reloaded");
      expect(await session.setPersona("another")).toEqual({ revision: session.state.revision });
      expect(mainAgent(session.state).settings.personaId).toBe("another");
      expect(hosted.snapshot).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("keeps transport event delivery isolated from listener failures", async () => {
    const { host } = createHost();
    const transport = new InProcessSessionProtocolTransport({ host });
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.create(localCreateInput);
    const revisions = [];
    session.subscribe(() => {
      throw new Error("listener failed");
    });
    session.subscribe((state) => revisions.push(state.revision));

    await expect(session.send("hello")).resolves.toEqual({ messageId: expect.any(String) });
    await expect(session.waitForIdle()).resolves.toEqual({ status: "completed" });

    expect(revisions).toEqual([1, 2, 3]);
    await client.close();
  });

  it("detaches without interrupting an active hosted turn", async () => {
    const { createSession, host, sessions } = createHost();
    const heldSession = createSession({ holdWork: true });
    const transport = new InProcessSessionProtocolTransport({ host });
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe(heldSession.sessionId);

    await session.send("long turn");
    const submit = session.waitForIdle();
    const submitClosed = expect(submit).rejects.toBeInstanceOf(Error);

    await transport.close();
    await submitClosed;
    await client.close();
    expect(mainAgent(await heldSession.snapshot()).lifecycle).toBe("running");
    expect(heldSession.interruptActiveWork).not.toHaveBeenCalled();
    expect(sessions.size).toBe(1);

    const reconnectedTransport = new InProcessSessionProtocolTransport({ host });
    const reconnectedClient = await createTauSdkClientFromTransport(reconnectedTransport);
    const reconnectedSession = await reconnectedClient.sessions.observe("session-1");

    expect(reconnectedSession.state).toEqual(await heldSession.snapshot());
    await expect(reconnectedSession.interrupt()).resolves.toEqual({
      interrupted: true,
      cancelled: [],
    });
    expect(mainAgent(await heldSession.snapshot()).lifecycle).toBe("idle");

    await reconnectedSession.unobserve();
    await reconnectedClient.close();
    expect(sessions.size).toBe(1);
  });

  it("returns ephemeral submit failures without handler-level wrapping", async () => {
    const { createSession, host } = createHost();
    const hostedSession = createSession({
      ephemeralSubmitError: new Error("model provider rejected the request"),
    });
    const transport = new InProcessSessionProtocolTransport({ host });
    const client = await createTauSdkClientFromTransport(transport);
    const session = await client.sessions.observe(hostedSession.sessionId);

    await expect(
      session.submitEphemeralThread({
        contextId: "ephemeral-1",
        threadId: "thread-1",
        message: "review this",
      }),
    ).rejects.toMatchObject({
      code: "internal_error",
      message: "model provider rejected the request",
    });

    await client.close();
  });

  it("rejects oversized creation metadata before calling the host", async () => {
    const { host } = createHost();
    const create = vi.spyOn(host, "createSession");
    const transport = new InProcessSessionProtocolTransport({ host });
    const client = await createTauSdkClientFromTransport(transport);
    try {
      for (const input of [
        {
          ...localCreateInput,
          attributes: Object.fromEntries(
            Array.from({ length: 31 }, (_, i) => [`key${i}`, "value"]),
          ),
        },
        {
          ...localCreateInput,
          executionEnvironment: { kind: "local", cwd: `/${"a".repeat(1024)}` },
        },
      ]) {
        await expect(client.sessions.create(input)).rejects.toMatchObject({
          code: "invalid_params",
        });
      }
      expect(create).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});
