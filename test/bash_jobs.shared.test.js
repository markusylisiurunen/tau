import { expect, it, vi } from "vitest";
import { createJobToolDefinitions } from "../dist/core/tools/background_jobs.js";
import { createBashToolDefinition } from "../dist/core/tools/bash.js";
import { BashJobRegistry } from "../dist/core/tools/bash_jobs.js";

const context = (signal = new AbortController().signal) => ({
  signal,
  emitActivity: async () => {},
  agentId: "agent",
  turnId: "turn",
});
const outputMetadata = (text) => [
  `~${Math.floor(Buffer.byteLength(text, "utf8") / 6)} tokens`,
  `${text.split("\n").length} line${text.includes("\n") ? "s" : ""}`,
];
const jobId = (text) => text.match(/job ([^ ]+)/)[1];

function createPendingBackend() {
  return {
    runBash: vi.fn(
      (_command, options) =>
        new Promise((resolve) => {
          options.onStarted();
          options.onOutput(Buffer.from("ready"));
          options.signal.addEventListener(
            "abort",
            () => {
              resolve({ exitCode: null, aborted: true, closeSignal: "SIGTERM", truncated: false });
            },
            { once: true },
          );
        }),
    ),
  };
}

it("rejects timeout options on background jobs before launch", async () => {
  const runBash = vi.fn(async (_command, options) => {
    options.onStarted?.();
    return { exitCode: 0, aborted: false, timedOut: false, closeSignal: null, truncated: false };
  });
  const jobs = new BashJobRegistry();
  const bash = createBashToolDefinition(
    { runBash },
    { cwd: "/remote/work", home: "/remote", bashJobs: jobs },
  );
  try {
    for (const timeout of [1000, undefined]) {
      const events = [];
      const result = await bash.execute(
        {
          id: "invalid-launch",
          name: "bash",
          arguments: { command: "server", background: true, timeout },
        },
        { ...context(), emitActivity: async (event) => events.push(event) },
      );
      expect(result.outcome).toBe("blocked");
      expect(result.content[0].text).toContain("timeout is only available for foreground commands");
      expect(events.at(-1).presentation.details[0].text).toContain("timeout");
    }
    expect(runBash).not.toHaveBeenCalled();
    expect((await jobs.inspect()).text).toBe("No Bash jobs.");
    const events = [];
    const command = 'echo "ready"\nserver';
    await bash.execute(
      { id: "launch", name: "bash", arguments: { command, background: true } },
      { ...context(), emitActivity: async (event) => events.push(event) },
    );
    expect(runBash.mock.calls[0][1].timeoutMs).toBeUndefined();
    expect(events.at(-1).presentation.metadata).toContain("~/work");
    expect(events.at(-1).presentation).toMatchObject({
      operation: "background",
      subject: expect.stringContaining("bash job "),
      details: [{ text: `command: ${JSON.stringify(command)}` }],
      actionByStatus: { succeeded: "started" },
    });
  } finally {
    await jobs.dispose();
  }
});

it("propagates the turn's abort reason when interrupted during background launch", async () => {
  const turn = new AbortController();
  const jobs = new BashJobRegistry();
  const reason = new Error("interrupted");
  const backend = {
    async runBash(_command, { signal }) {
      turn.abort(reason);
      return { exitCode: null, aborted: signal.aborted, closeSignal: "SIGTERM", truncated: false };
    },
  };
  try {
    const bash = createBashToolDefinition(backend, {
      cwd: process.cwd(),
      home: "/remote",
      bashJobs: jobs,
    });
    const launch = bash.execute(
      { id: "launch", name: "bash", arguments: { command: "server", background: true } },
      context(turn.signal),
    );
    await expect(launch).rejects.toBe(reason);
    expect(jobs.read()).toMatchObject([{ status: "stopped" }]);
  } finally {
    await jobs.dispose();
  }
});

it("survives turn cancellation, waits without killing, and stops independently", async () => {
  vi.useFakeTimers();
  const backend = createPendingBackend();
  const jobs = new BashJobRegistry();
  const other = new BashJobRegistry();
  const turn = new AbortController();
  try {
    const bash = createBashToolDefinition(backend, {
      cwd: process.cwd(),
      home: "/remote",
      bashJobs: jobs,
    });
    const outcome = await bash.execute(
      {
        id: "start",
        name: "bash",
        arguments: { command: "server", background: true },
      },
      context(turn.signal),
    );
    expect(outcome.outcome).toBe("succeeded");
    const id = jobId(outcome.content[0].text);
    turn.abort();
    expect(backend.runBash.mock.calls[0][1].signal.aborted).toBe(false);
    expect(jobs.read([id])).toEqual([
      expect.objectContaining({ status: "running", output: "ready" }),
    ]);
    const expiry = jobs.waitJobs([id], 10, context().signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(await expiry).toBe(true);
    expect(jobs.hasRunning).toBe(true);
    const wait = new AbortController();
    const waiting = jobs.waitJobs([id], 60_000, wait.signal);
    wait.abort();
    await expect(waiting).rejects.toBeDefined();
    expect(backend.runBash.mock.calls[0][1].signal.aborted).toBe(false);
    const second = await other.start(backend, "other server", process.cwd(), context().signal);
    const stopTool = createJobToolDefinitions(jobs, "bash").find(
      (tool) => tool.schema.name === "stop_bash_job",
    );
    const stopped = await stopTool.execute(
      { id: "stop", name: "stop_bash_job", arguments: { id, includeOutput: false } },
      context(),
    );
    expect(stopped.outcome).toBe("succeeded");
    expect(stopped.content[0].text).not.toContain("\nready");
    expect(jobs.read([id])).toEqual([
      expect.objectContaining({ status: "stopped", aborted: true }),
    ]);
    expect(other.read([second])).toEqual([expect.objectContaining({ status: "running" })]);
    expect(backend.runBash.mock.calls[1][1].signal.aborted).toBe(false);
    expect(() => other.read([id])).toThrow();
    expect(() => jobs.read([second])).toThrow();
  } finally {
    try {
      await Promise.all([jobs.dispose(), other.dispose()]);
    } finally {
      vi.useRealTimers();
    }
  }
});

it("requires a wait timeout, validates the cap, and retains a running job on expiry", async () => {
  const jobs = new BashJobRegistry();
  const backend = createPendingBackend();
  const id = await jobs.start(backend, "server", process.cwd(), context().signal);
  try {
    const tool = createJobToolDefinitions(jobs, "bash").find(
      (tool) => tool.schema.name === "wait_for_bash_jobs",
    );
    for (const timeout of [undefined, 0, -1, 0.5, 300001]) {
      expect((await tool.execute({ arguments: { ids: [id], timeout } }, context())).outcome).toBe(
        "blocked",
      );
    }
    vi.useFakeTimers();
    const events = [];
    const waiting = tool.execute(
      { arguments: { ids: [id], includeOutput: false, timeout: 60_000 } },
      {
        ...context(),
        emitActivity: async (event) => events.push(event),
      },
    );
    await vi.advanceTimersByTimeAsync(59999);
    expect((await jobs.inspect([id])).text).toContain("running");
    await vi.advanceTimersByTimeAsync(1);
    const result = await waiting;
    expect(result.outcome).toBe("succeeded");
    expect(result.content[0].text).toContain("<tool-info>");
    expect(events.at(-1).presentation.details[0].text).toBe(`id: ${id}`);
    expect(result.content[0].text).not.toContain("\nready");
    expect(events.at(-1).presentation.metadata).toEqual([
      "timed out",
      "60s",
      ...outputMetadata(result.content[0].text),
    ]);
    expect((await jobs.inspect([id])).text).toContain("running");
  } finally {
    vi.useRealTimers();
    await jobs.dispose();
  }
});

it("bounds job records and reports backend cleanup failures", async () => {
  const jobs = new BashJobRegistry();
  const backend = {
    runBash: (_command, options) =>
      new Promise((_resolve, reject) => {
        options.onStarted();
        options.signal.addEventListener(
          "abort",
          () => reject(new Error("failed to terminate process group")),
          { once: true },
        );
      }),
  };
  try {
    for (let i = 0; i < 64; i++)
      await jobs.start(backend, "server", "/workspace", context().signal);
    await expect(jobs.start(backend, "overflow", "/workspace", context().signal)).rejects.toThrow(
      "limit reached",
    );
    await expect(jobs.dispose()).rejects.toThrow("failed to stop Bash jobs");
    expect((await jobs.inspect()).text).toContain("failed to terminate process group");
    await expect(jobs.start(backend, "closed", "/workspace", context().signal)).rejects.toThrow(
      "closed",
    );
  } finally {
    await jobs.dispose();
  }
});

it("marks model-tail truncation across multiple jobs without counting hidden output", async () => {
  const jobs = new BashJobRegistry();
  const backend = {
    async runBash(_command, options) {
      options.onStarted();
      options.onOutput(Buffer.from("日本語\n".repeat(6000)));
      return { exitCode: 0, aborted: false, closeSignal: null, truncated: false };
    },
  };
  try {
    const ids = await Promise.all(
      ["one", "two"].map((command) => jobs.start(backend, command, "/Workspace", context().signal)),
    );
    await jobs.waitForIdle();
    const tool = createJobToolDefinitions(jobs, "bash").find(
      (tool) => tool.schema.name === "wait_for_bash_jobs",
    );
    for (const includeOutput of [true, false]) {
      const events = [];
      const result = await tool.execute(
        {
          id: "wait",
          name: tool.schema.name,
          arguments: { ids, includeOutput, timeout: 5000 },
        },
        { ...context(), emitActivity: async (event) => events.push(event) },
      );
      expect(events.at(-1).presentation.metadata).toEqual([
        ...(includeOutput ? ["◆"] : []),
        expect.stringMatching(/^\d+(?:\.\d+)?(?:ms|s)$/),
        ...outputMetadata(result.content[0].text),
      ]);
    }
  } finally {
    await jobs.dispose();
  }
});

it("retries failed log writes and reuses the first successful path", async () => {
  const jobs = new BashJobRegistry();
  let emit;
  const backend = {
    runBash: vi.fn((_command, options) => {
      emit = (text) => options.onOutput(Buffer.from(text));
      options.onStarted();
      return new Promise((resolve) => {
        options.signal.addEventListener("abort", () => {
          resolve({ exitCode: null, aborted: true, closeSignal: "SIGTERM", truncated: false });
        });
      });
    }),
    runNodeScript: vi.fn(async () => ({ exitCode: 0, stdout: "/remote/output.txt" })),
    writeFile: vi.fn(async () => {
      throw new Error("offline");
    }),
  };
  try {
    const id = await jobs.start(backend, "server", "/workspace", context().signal);
    emit(`oldest${"é".repeat(13 * 1024 * 1024)}\u001b[31mlatest\u001b[0m`);
    const first = await jobs.inspect([id]);
    const retained = jobs.read([id])[0].output;
    expect(Buffer.byteLength(retained)).toBeLessThanOrEqual(24 * 1024 * 1024);
    expect(Buffer.byteLength(retained)).toBeGreaterThan(23 * 1024 * 1024);
    expect(retained).not.toContain("oldest");
    expect(retained).not.toContain("\u001b");
    expect(first.truncated).toBe(true);
    expect(first.text).toContain("latest");
    expect(first.text).not.toContain("text_log:");
    expect(backend.runNodeScript).not.toHaveBeenCalled();
    emit("next");
    await jobs.stopJob(id);
    const completed = await jobs.inspect([id]);
    expect(completed.text).not.toContain("/remote/output.txt");
    expect(backend.writeFile).toHaveBeenCalledExactlyOnceWith(
      "/remote/output.txt",
      jobs.read([id])[0].output,
    );
    backend.writeFile.mockResolvedValue({ path: "/remote/output.txt" });
    const retried = await jobs.inspect([id, id]);
    expect(retried.text).toContain("/remote/output.txt");
    expect(await jobs.inspect([id])).toEqual(retried);
    expect(backend.writeFile).toHaveBeenCalledTimes(2);
  } finally {
    await jobs.dispose();
  }
});

it("snapshots running jobs before writing logs and cancels only the interrupted reader", async () => {
  const jobs = new BashJobRegistry();
  const finish = Promise.withResolvers();
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const backend = {
    async runBash(command, options) {
      options.onStarted();
      if (command === "later") {
        options.onOutput(Buffer.from("initial"));
        await finish.promise;
        options.onOutput(Buffer.from("final"));
      } else options.onOutput(Buffer.from("x".repeat(60_000)));
      return { exitCode: 0, aborted: false, closeSignal: null, truncated: false };
    },
    runNodeScript: vi.fn(async () => ({ exitCode: 0, stdout: "/remote/log" })),
    async writeFile(path) {
      writing.resolve();
      await release.promise;
      return { path };
    },
  };
  try {
    const [first, second, later] = await Promise.all(
      ["one", "two", "later"].map((command) =>
        jobs.start(backend, command, "/workspace", context().signal),
      ),
    );
    const controller = new AbortController();
    const wait = createJobToolDefinitions(jobs, "bash").find(
      (tool) => tool.schema.name === "wait_for_bash_jobs",
    );
    const interrupted = wait.execute(
      { arguments: { ids: [first, second], timeout: 5000 } },
      context(controller.signal),
    );
    await writing.promise;
    const other = jobs.inspect([first, later]);
    controller.abort();
    expect((await interrupted).outcome).toBe("cancelled");
    finish.resolve();
    await jobs.waitForFinished([later], 5000, context().signal);
    expect(jobs.hasRunning).toBe(true);
    const idle = jobs.waitForIdle();
    const disposed = jobs.dispose();
    const done = vi.fn();
    idle.then(done);
    disposed.then(done);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([idle, disposed]);
    expect(jobs.hasRunning).toBe(false);
    const snapshot = await other;
    expect(snapshot.text).toContain("/remote/log");
    expect(snapshot.text).toContain("status: running");
    expect(snapshot.text).toContain("initial");
    expect(snapshot.text).not.toContain("final");
    expect(backend.runNodeScript).toHaveBeenCalledOnce();
  } finally {
    finish.resolve();
    release.resolve();
    await jobs.dispose();
  }
});
