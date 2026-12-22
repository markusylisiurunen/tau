import { expect, it, vi } from "vitest";
import { Automations } from "../dist/core/automations.js";
import { createAutomationsPackage } from "../dist/core/code_mode/automations.js";

it.each(["enable", "run"])(
  "cancels a nested %s during definition lookup before it can start a watcher",
  async (action) => {
    const reading = Promise.withResolvers();
    const manifest = Promise.withResolvers();
    const backend = {
      listDir: async () => ({ entries: [{ name: "watch", isDirectory: true }] }),
      readFileBinary: async () => {
        reading.resolve();
        return manifest.promise;
      },
    };
    const registry = new Automations({ backend, cwd: "/project", home: "/home" });
    const { api } = createAutomationsPackage(registry, { instanceId: "parent" });
    const controller = new AbortController();
    try {
      const pending = api[action]([action === "enable" ? { name: "watch" } : "watch"], {
        signal: controller.signal,
      });
      await reading.promise;
      controller.abort();
      manifest.resolve({
        content: Buffer.from(JSON.stringify({ execution: { type: "continuous" } })),
      });
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(registry.activeCount).toBe(0);
      expect(registry.runs.list()).toEqual([]);
    } finally {
      await registry.dispose();
    }
  },
);

it("shares the active limit across callers and frees capacity when a schedule stops", async () => {
  const registry = new Automations({});
  const execution = { type: "once", at: new Date(Date.now() + 3600000).toISOString() };
  const options = (id) => ({ id, execution, code: "1;" });
  const { api } = createAutomationsPackage(registry, { instanceId: "parent" });
  const context = { signal: new AbortController().signal };
  try {
    await Promise.all(
      Array.from({ length: 64 }, (_, i) => registry.enable(options(String(i)), "user")),
    );
    await api.enable([options("0")], context);
    await expect(api.enable([options("next")], context)).rejects.toThrow();
    await registry.disable("0", "user");
    await expect(api.enable([options("next")], context)).resolves.toMatchObject({ enabled: true });
  } finally {
    await registry.dispose();
  }
});

it("bounds inline source and shares the activation budget with JSON inputs until disable", async () => {
  const registry = new Automations({});
  const execution = { type: "once", at: new Date(Date.now() + 3600000).toISOString() };
  const source = "é".repeat(4 * 1024 * 1024);
  const enable = (id, code, input) => registry.enable({ id, code, input, execution }, "user");
  try {
    await expect(enable("large", `${source}x`)).rejects.toThrow();
    for (let i = 0; i < 7; i++) await enable(String(i), source);
    await expect(enable("last", source, null)).rejects.toThrow();
    await enable("last", source);
    await enable("last", source);
    await expect(enable("next", "1;")).rejects.toThrow();
    await registry.disable("last", "user");
    await enable("next", "1;");
  } finally {
    await registry.dispose();
  }
});

it("stops a recurring automation before execution if publishing its start fails", async () => {
  const inbox = { add: vi.fn() };
  const registry = new Automations({ inbox });
  registry.bind(async () => {
    throw new Error("publication failed");
  });
  try {
    await expect(
      registry.enable(
        { id: "watch", code: "1;", execution: { type: "interval", every: "1h" } },
        "user",
      ),
    ).rejects.toThrow();
    expect(registry.activeCount).toBe(0);
    expect(registry.runs.list()).toMatchObject([{ status: "cancelled" }]);
    expect(inbox.add).not.toHaveBeenCalled();
  } finally {
    await registry.dispose();
  }
});

it.each([true, false])(
  "keeps a single timer when a manual run races with enable (spans deadline: %s)",
  async (spansDeadline) => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: Date.parse("2026-01-01T10:00:00Z"),
    });
    const registry = new Automations({
      backend: {},
      cwd: "/project",
      home: "/home",
      sessionId: "test",
      packages: () => [],
    });
    const enabling = Promise.withResolvers();
    const releaseEnable = Promise.withResolvers();
    const started = Promise.withResolvers();
    const releaseRun = Promise.withResolvers();
    const finished = Promise.withResolvers();
    registry.bind(async ([instance]) => {
      if (!instance) return;
      if (!instance.runId) {
        enabling.resolve();
        await releaseEnable.promise;
      } else if (instance.running) {
        started.resolve();
        await releaseRun.promise;
      } else finished.resolve();
    });
    const id = "test";
    try {
      const enable = registry.enable(
        {
          id,
          code: "1;",
          execution: { type: "cron", expression: "* * * * *", timezone: "UTC" },
        },
        "user",
      );
      await enabling.promise;
      const run = registry.run(id, "user");
      await started.promise;
      releaseEnable.resolve();
      await enable;
      if (spansDeadline) await vi.advanceTimersByTimeAsync(60000);
      releaseRun.resolve();
      await run;
      await finished.promise;
      await registry.disable(id, "user");
      await vi.advanceTimersByTimeAsync(120000);
      expect(registry.runs.list()).toMatchObject([{ status: "succeeded" }]);
    } finally {
      releaseEnable.resolve();
      releaseRun.resolve();
      await registry.dispose();
      vi.useRealTimers();
    }
  },
);
