import { describe, expect, it } from "vitest";
import { buildToolRunPresentation } from "../dist/core/tools/presentation.js";
import { ToolUiRouter } from "../dist/tui/tool_ui_router.js";

function createHarness() {
  const added = [];
  const updated = [];
  const removed = [];
  const messageIds = new Set();

  const chatContainer = {
    addMessage: (message, id) => {
      added.push({ message, id });
      messageIds.add(id);
      return id;
    },
    updateMessage: (id, message) => {
      if (!messageIds.has(id)) return "missing";
      updated.push({ id, message });
      return "updated";
    },
    removeMessages: (ids) => {
      removed.push(...ids);
      for (const id of ids) messageIds.delete(id);
    },
  };
  const router = new ToolUiRouter({
    chatContainer,
    requestRender: () => {},
  });
  return {
    router,
    added,
    updated,
    removed,
  };
}

function toolModel(toolCallId, status) {
  return {
    toolCallId,
    status,
    presentation: buildToolRunPresentation({ toolName: "write", subject: "file.txt" }),
  };
}

describe("ToolUiRouter", () => {
  it("reconciles complete session tool models while preserving local cards", () => {
    const harness = createHarness();
    harness.router.updateLocal({
      toolCallId: "local-call",
      status: "running",
      presentation: buildToolRunPresentation({ toolName: "bash", subject: "pwd" }),
    });
    harness.router.reconcileSession([
      toolModel("stale-call", "queued"),
      toolModel("current-call", "running"),
    ]);

    harness.router.reconcileSession([toolModel("current-call", "succeeded")]);

    expect(harness.removed).toEqual(["stale-call"]);
    expect(harness.added.map((entry) => entry.id)).toEqual([
      "local-call",
      "stale-call",
      "current-call",
    ]);
    expect(harness.updated.findLast((entry) => entry.id === "current-call")?.message.tool).toEqual(
      expect.objectContaining({ status: "succeeded" }),
    );

    harness.router.reconcileSession([]);
    expect(harness.removed).toEqual(["stale-call", "current-call"]);
  });
});
