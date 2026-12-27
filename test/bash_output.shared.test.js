import { describe, expect, it, vi } from "vitest";
import { createBashToolDefinition } from "../dist/core/tools/bash.js";
import { tokensToBytes } from "../dist/core/utils/token.js";

const backend = {
  async runBash() {
    return {
      output: "command output\n",
      stdout: "command output\n",
      exitCode: 0,
      truncated: false,
      timedOut: false,
      aborted: false,
      closeSignal: null,
    };
  },
  async runNodeScript() {
    return {
      output: "/tmp/tau-bash-output-test.log",
      stdout: "/tmp/tau-bash-output-test.log",
      exitCode: 0,
      truncated: false,
    };
  },
  async writeFile(path, content) {
    return {
      path,
      bytes: Buffer.byteLength(content, "utf-8"),
      lines: content.split("\n").length,
    };
  },
};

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

describe("bash output policy", () => {
  it("rejects a foreground call without a timeout before launching it", async () => {
    const runBash = vi.fn();
    const tool = createBashToolDefinition(
      { ...backend, runBash },
      { cwd: "/project", home: "/remote" },
    );
    const result = await runTool(tool, {
      id: "missing-timeout",
      name: "bash",
      arguments: { command: "pwd" },
    });
    expect(result.toolResult.outcome).toBe("blocked");
    expect(runBash).not.toHaveBeenCalled();
  });

  it.each([
    ["cancellation", { aborted: true }, {}, "cancelled", "Command was cancelled.", "cancelled"],
    [
      "timeout",
      { timedOut: true, closeSignal: "SIGTERM" },
      { timeout: 1500 },
      "cancelled",
      "Command timed out after 1500ms.",
      "timed out",
    ],
    [
      "signal termination",
      { closeSignal: "SIGKILL" },
      {},
      "failed",
      "Command was terminated by signal SIGKILL.",
      "SIGKILL",
    ],
  ])(
    "reports %s from structured termination state",
    async (_name, execution, args, outcome, notice, label) => {
      const tool = createBashToolDefinition(
        {
          ...backend,
          async runBash() {
            return {
              output: "partial output\n",
              stdout: "partial output\n",
              stderr: "",
              exitCode: null,
              truncated: false,
              timedOut: false,
              aborted: false,
              closeSignal: null,
              ...execution,
            };
          },
        },
        { cwd: "/project", home: "/remote" },
      );
      const result = await runTool(tool, {
        id: "bash-terminated",
        name: "bash",
        arguments: { command: "worker", timeout: 5000, ...args },
      });

      expect(result.toolResult.outcome).toBe(outcome);
      expect(result.toolResult.content[0].text).toBe(
        `<tool-info>${notice}</tool-info>\npartial output\n`,
      );
      expect(result.uiEvent.presentation.details).toEqual([
        { text: "partial output", wrap: "character" },
      ]);
      expect(result.uiEvent.presentation.metadata[0]).toBe(label);
      expect(result.uiEvent.presentation.metadata.slice(-2)).toEqual([
        `~${Math.floor(Buffer.byteLength(result.toolResult.content[0].text) / 6)} tokens`,
        "3 lines",
      ]);
    },
  );

  it.each([
    ["standard", 8192],
    ["extended", 32768],
  ])("spills only beyond the %s limit and keeps both ends", async (outputSize, tokens) => {
    const half = "a".repeat(tokensToBytes(tokens) / 2);
    const writeFile = vi.fn(backend.writeFile);
    const run = async (middle) => {
      const output = half + middle + half;
      const tool = createBashToolDefinition(
        { ...backend, writeFile, runBash: async () => ({ ...(await backend.runBash()), output }) },
        { cwd: "/project", home: "/remote" },
      );
      const result = await runTool(tool, {
        id: "call",
        name: "bash",
        arguments: { command: "test", timeout: 5000, outputSize },
      });
      return result.toolResult.content[0].text;
    };
    expect(await run("")).toContain(half + half);
    expect(writeFile).not.toHaveBeenCalled();
    const preview = await run("😀😀😀");
    expect(preview).toContain(`</tool-info>\n${half}…2 tokens truncated…${half}`);
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(
      "/tmp/tau-bash-output-test.log",
      `${half}😀😀😀${half}`,
    );
    expect(preview).toContain("/tmp/tau-bash-output-test.log");
  });
});
