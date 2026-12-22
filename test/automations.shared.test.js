import { expect, it } from "vitest";
import { Automations } from "../dist/core/automations.js";
import { createAutomationsPackage } from "../dist/core/code_mode/automations.js";

it.each(["enable", "run"])(
  "cancels a nested %s during definition lookup before it can start a watcher",
  async (action) => {
    const reading = Promise.withResolvers();
    const manifest = Promise.withResolvers();
    const backend = {
      listDir: async () => ({ entries: [{ name: "watch", isDirectory: true }] }),
      readFile: async () => {
        reading.resolve();
        return manifest.promise;
      },
    };
    const registry = new Automations({ backend, cwd: "/project", home: "/home" });
    const { api } = createAutomationsPackage(registry, { instanceId: "parent" });
    const controller = new AbortController();
    try {
      const pending = api[action](["watch"], { signal: controller.signal });
      await reading.promise;
      controller.abort();
      manifest.resolve({ content: JSON.stringify({ execution: { type: "continuous" } }) });
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(registry.active).toBe(false);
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
      Array.from({ length: 64 }, (_, i) =>
        registry.command({ action: "enable", options: options(String(i)) }, "user"),
      ),
    );
    await api.enable([options("0")], context);
    await expect(api.enable([options("next")], context)).rejects.toThrow();
    await registry.command({ action: "disable", id: "0" }, "user");
    await expect(api.enable([options("next")], context)).resolves.toMatchObject({ enabled: true });
  } finally {
    await registry.dispose();
  }
});
