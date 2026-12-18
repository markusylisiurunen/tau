import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runHeadlessCommand } from "../dist/core/modes/run.js";

function harness(idleReason = { status: "completed" }, response = "final\nanswer") {
  const session = {
    id: "saved-session",
    send: vi.fn(async () => ({ messageId: "user" })),
    waitForIdle: vi.fn(async () => idleReason),
    state: {
      sessionId: "saved-session",
      agents: {
        "saved-session": {
          messages: [
            {
              id: "earlier",
              state: "committed",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "earlier" }],
                stopReason: "stop",
              },
            },
            { id: "user", state: "committed", message: { role: "user" } },
            ...(response
              ? [
                  {
                    id: "assistant",
                    state: "committed",
                    message: {
                      role: "assistant",
                      content: [{ type: "text", text: response }],
                      stopReason: "stop",
                    },
                  },
                ]
              : []),
          ],
        },
      },
    },
    interrupt: vi.fn(async () => ({})),
  };
  const client = {
    sessions: { create: vi.fn(async () => session), observe: vi.fn(async () => session) },
    close: vi.fn(async () => {}),
  };
  const options = {
    stdin: Readable.from(["task\n"]),
    stdout: vi.fn(),
    stderr: vi.fn(),
    createClient: vi.fn(async () => client),
    cwd: "/repo",
  };
  return { session, client, options };
}

describe("headless run", () => {
  it("creates one normal session, reports its ID before submitting, and writes only the final text", async () => {
    const { session, client, options } = harness();
    session.send.mockImplementation(async () => {
      expect(options.stderr).toHaveBeenCalledWith(expect.stringContaining(session.id));
      expect(options.stdout).not.toHaveBeenCalled();
      return { messageId: "user" };
    });
    expect(await runHeadlessCommand(["--persona", "example:high"], options)).toBe(0);
    expect(client.sessions.create).toHaveBeenCalledWith({
      executionEnvironment: { kind: "local", cwd: "/repo" },
      attributes: { source: "cli" },
      notifications: false,
      personaId: "example",
      reasoning: "high",
    });
    expect(session.send).toHaveBeenCalledWith("task\n");
    expect(options.stdout).toHaveBeenCalledExactlyOnceWith("final\nanswer");
    expect(client.close.mock.invocationCallOrder[0]).toBeLessThan(
      options.stdout.mock.invocationCallOrder[0],
    );
  });

  it.each([
    { status: "completed" },
    { status: "failed", message: "provider failed" },
    { status: "interrupted" },
    { status: "blocked", message: "blocked" },
  ])("continues without creating a session and preserves outcome $status", async (idleReason) => {
    const response = idleReason.status === "failed" ? "" : "final\nanswer\n";
    const { client, options } = harness(idleReason, response);
    expect(await runHeadlessCommand(["--session", "saved-session", "--json"], options)).toBe(
      idleReason.status === "completed" ? 0 : 1,
    );
    expect(client.sessions.create).not.toHaveBeenCalled();
    expect(client.sessions.observe).toHaveBeenCalledExactlyOnceWith("saved-session");
    expect(JSON.parse(options.stdout.mock.calls[0][0])).toEqual({
      sessionId: "saved-session",
      idleReason,
      response,
    });
  });

  it("interrupts active work and closes the host before returning", async () => {
    const { session, client, options } = harness();
    const controller = new AbortController();
    let finish;
    session.waitForIdle.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          controller.abort();
        }),
    );
    session.interrupt.mockImplementation(async () => finish({ status: "interrupted" }));
    expect(await runHeadlessCommand([], { ...options, signal: controller.signal })).toBe(1);
    expect(session.interrupt).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it.each([{ args: [] }, { args: ["--json"] }])(
    "preserves the completed response on shutdown failure ($args)",
    async ({ args }) => {
      const { client, options } = harness();
      const cause = new Error("disk failure");
      client.close.mockRejectedValue(new AggregateError([cause], "shutdown failed"));
      expect(await runHeadlessCommand(args, options)).toBe(1);
      const output = options.stdout.mock.calls[0][0];
      if (args.includes("--json")) {
        expect(JSON.parse(output)).toEqual({
          sessionId: "saved-session",
          idleReason: { status: "completed" },
          response: "final\nanswer",
        });
      } else {
        expect(output).toBe("final\nanswer");
      }
      expect(options.stderr.mock.calls.flat().join("")).toContain(cause.message);
      expect(client.close).toHaveBeenCalledTimes(1);
    },
  );

  it("does not invent a turn result when interrupted before submission", async () => {
    const { session, client, options } = harness();
    const controller = new AbortController();
    client.sessions.create.mockImplementation(async () => {
      controller.abort();
      return session;
    });
    await expect(
      runHeadlessCommand(["--json"], { ...options, signal: controller.signal }),
    ).rejects.toThrow();
    expect(session.send).not.toHaveBeenCalled();
    expect(options.stdout).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("rejects empty input and conflicting continuation options before creating a client", async () => {
    const { options } = harness();
    await expect(
      runHeadlessCommand([], { ...options, stdin: Readable.from([" \n"]) }),
    ).rejects.toThrow();
    await expect(
      runHeadlessCommand(["--session", "id", "--persona", "other"], options),
    ).rejects.toThrow();
    expect(options.createClient).not.toHaveBeenCalled();
  });
});
