import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEditToolDefinition } from "../dist/core/tools/edit.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { TOOL_NAME_EDIT } from "../dist/core/tools/tool_names.js";

function setupFixture() {
  const dir = mkdtempSync(join(tmpdir(), "tau-edit-tool-"));
  return {
    dir: resolve(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function runTool(tool, toolCall, signal = new AbortController().signal) {
  const activities = [];
  const outcome = await tool.execute(toolCall, {
    agentId: "test-agent",
    turnId: "test-turn",
    signal,
    emitActivity: async (activity) => activities.push(activity),
  });
  return {
    toolResult: { ...outcome, toolCallId: toolCall.id, toolName: toolCall.name },
    uiEvent: activities.at(-1),
    activities,
  };
}

describe("edit tool", () => {
  it("enforces single-line paths in the tool contract", async () => {
    const backend = { readFile: vi.fn(), writeFile: vi.fn() };
    const editTool = createEditToolDefinition(backend);

    const result = await runTool(editTool, {
      id: "tool-invalid-path",
      name: TOOL_NAME_EDIT,
      arguments: {
        path: "one\ntwo",
        oldText: "one",
        newText: "two",
      },
    });

    expect(result.toolResult.outcome).toBe("blocked");

    const emptyOldText = await runTool(editTool, {
      id: "tool-empty-old-text",
      name: TOOL_NAME_EDIT,
      arguments: {
        path: "file.txt",
        oldText: "",
        newText: "two",
      },
    });

    expect(emptyOldText.toolResult.outcome).toBe("blocked");
    expect(backend.readFile).not.toHaveBeenCalled();
    expect(backend.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    ["target", "  target  "],
    ["banana", "ana"],
  ])("rejects inexact or ambiguous matches without writing (%#)", async (content, oldText) => {
    const fx = setupFixture();
    try {
      const filePath = join(fx.dir, "example.txt");
      writeFileSync(filePath, content);
      const tool = createEditToolDefinition(createLocalToolExecutionBackend());
      const result = await runTool(tool, {
        id: "edit",
        name: TOOL_NAME_EDIT,
        arguments: { path: filePath, oldText, newText: "replacement" },
      });
      expect(result.toolResult.outcome).not.toBe("succeeded");
      expect(readFileSync(filePath, "utf8")).toBe(content);
    } finally {
      fx.cleanup();
    }
  });
});
