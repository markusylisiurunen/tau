import { describe, expect, it, vi } from "vitest";
import { BashJobRegistry } from "../dist/core/tools/bash_jobs.js";
import { ToolCatalog } from "../dist/core/tools/catalog.js";
import { CodeJobRegistry } from "../dist/core/tools/code_jobs.js";
import { codeToolDefaults } from "./helpers/code_mode.js";

function createBackend() {
  return {
    runNodeScript: vi.fn(async (_script, args) => {
      const requests = JSON.parse(args[0]);
      const stdout = JSON.stringify(requests.map(() => null));
      return {
        output: stdout,
        stdout,
        stderr: "",
        exitCode: 0,
        truncated: false,
      };
    }),
    readFile: vi.fn(async (path) => ({ path, content: "old text" })),
    readFileBinary: vi.fn(async (path) => ({ path, content: Buffer.from("not an image") })),
    writeFile: vi.fn(async (path, content) => ({ path, bytes: Buffer.byteLength(content) })),
  };
}

function childOptions(backend, cwd) {
  return {
    ...codeToolDefaults(),
    backend,
    cwd,
    config: {},
    bashJobs: new BashJobRegistry(),
    codeJobs: new CodeJobRegistry(),
  };
}

function executionContext() {
  return {
    agentId: "child-agent",
    turnId: "child-turn",
    signal: new AbortController().signal,
    emitActivity: async () => {},
  };
}

async function execute(registry, name, args) {
  const tool = registry.get(name);
  if (!tool) throw new Error(`missing tool '${name}'`);
  return await tool.execute(
    { type: "toolCall", id: `${name}-call`, name, arguments: args },
    executionContext(),
  );
}

describe("ToolCatalog", () => {
  it("scopes every child filesystem and process tool to the child working directory", async () => {
    const backend = createBackend();
    const registry = ToolCatalog.createSubagentRegistry(childOptions(backend, "/workspace/child"));

    await execute(registry, "write", { path: "created.txt", content: "created" });
    await execute(registry, "edit", {
      path: "edited.txt",
      oldText: "old",
      newText: "new",
    });
    await execute(registry, "view_image", { path: "image.png" });
    await execute(registry, "code", {
      timeout: 10_000,
      code: "import * as web from '@tau/web'; import { printText } from '@tau/core'; printText(JSON.stringify(await web.discover('https://example.com/docs')))",
    });

    expect(backend.writeFile).toHaveBeenCalledWith("/workspace/child/created.txt", "created");
    expect(backend.readFile).toHaveBeenCalledWith("/workspace/child/edited.txt");
    expect(backend.writeFile).toHaveBeenCalledWith("/workspace/child/edited.txt", "new text");
    expect(backend.readFileBinary).toHaveBeenCalledWith(
      "/workspace/child/image.png",
      expect.any(Object),
    );
    expect(backend.runNodeScript).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: "/workspace/child" }),
    );
  });
});
