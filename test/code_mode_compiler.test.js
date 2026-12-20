import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { runTauCodeMode } from "../dist/code_mode/runtime.js";

// Run in an isolated test process so all zombie children belong to these calls.
it("leaves no zombie children after successful, invalid and timed-out programs", async () => {
  const run = async (code, timeoutMs = 10_000) =>
    (await runTauCodeMode({ packages: [], code, timeoutMs })).status;
  expect(await run("1")).toBe("succeeded");
  expect(await run("const =")).toBe("failed");
  expect(await run("while (true) {}", 500)).toBe("timed-out");

  const processes = execFileSync("ps", ["-axo", "ppid=,stat="], { encoding: "utf8" });
  const zombies = processes.split("\n").filter((line) => {
    const [parent, state] = line.trim().split(/\s+/);
    return Number(parent) === process.pid && state.startsWith("Z");
  });
  expect(zombies).toEqual([]);
});

it.each(["cancelled", "timed-out"])("isolates a %s build with a blocked import", async (status) => {
  const controller = new AbortController();
  const main = vi.fn(() => null);
  const start = (options) => {
    const started = Promise.withResolvers();
    const source = Promise.withResolvers();
    const run = runTauCodeMode({
      code: 'import "./dependency.js"; import { main } from "test"; await main();',
      packages: [{ name: "test", documentation: "# test", api: { main } }],
      sources: {
        cwd: "/workspace",
        read: (_path, signal) => {
          started.resolve(signal);
          return source.promise;
        },
      },
      timeoutMs: null,
      ...options,
    });
    return { run, started: started.promise, release: () => source.resolve("export {};") };
  };

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const blocked = start({ signal: controller.signal, timeoutMs: 3000 });
  const other = start();
  try {
    const [readSignal] = await Promise.all([blocked.started, other.started]);
    if (status === "cancelled") controller.abort();
    else await vi.advanceTimersByTimeAsync(3000);
    expect((await blocked.run).status).toBe(status);
    expect(readSignal.aborted).toBe(true);
    other.release();
    expect((await other.run).status).toBe("succeeded");
    expect(main).toHaveBeenCalledOnce();
  } finally {
    blocked.release();
    other.release();
    vi.useRealTimers();
  }
});

it("stops pending and queued reads when the compiler dies", async () => {
  const started = Promise.withResolvers();
  const source = Promise.withResolvers();
  const read = vi.fn((_path, signal) => {
    started.resolve(signal);
    return source.promise;
  });
  const run = runTauCodeMode({
    code: 'import "./a.js"; import "./b.js"; import "./c.js";',
    packages: [],
    sources: { cwd: "/workspace", read },
    timeoutMs: 10_000,
  });
  try {
    const signal = await started.promise;
    const pid = execFileSync("pgrep", ["-P", String(process.pid), "-x", "esbuild"], {
      encoding: "utf8",
    });
    process.kill(Number(pid), "SIGKILL");
    expect((await run).status).toBe("failed");
    expect(signal.aborted).toBe(true);
  } finally {
    source.resolve("export {};");
  }
  expect((await runTauCodeMode({ packages: [], code: "1", timeoutMs: 10_000 })).status).toBe(
    "succeeded",
  );
  expect(read).toHaveBeenCalledOnce();
});
