import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { HistoryRecorder } from "../dist/core/history/recorder.js";
import { AgentSupervisor } from "../dist/core/subagents/agent_supervisor.js";
import { readClaudeCodeConversation } from "../dist/core/subagents/claude_code_runner.js";
import { ClaudeCodeRuntime } from "../dist/core/subagents/claude_code_runtime.js";
import { createMemorySubagentStateStore } from "../dist/core/subagents/state_store.js";
import { spawnWithCapture } from "../dist/core/utils/spawn_capture.js";

// A protocol peer, not an Anthropic client. Exercises the shipped SDK bundle's
// initialization, deferred prompt, message decoding, and process cleanup offline.
function fakeClaude(directory, subscription, hang = false, outcome = "success") {
  const marker = join(directory, "prompt.json");
  writeFileSync(
    join(directory, "claude"),
    `#!${process.execPath}
const readline = require("node:readline");
const fs = require("node:fs");
let initialization;
let firstUuid;
process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(join(directory, "terminated"))}, "yes"); process.exit(0); });
const send = (message) => {
  if (${JSON.stringify(hang)} === "missing-ack") {
    delete message.user_message_uuid;
    delete message.user_message_uuids;
  }
  process.stdout.write(JSON.stringify(message) + "\\n");
};
readline.createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    if (message.request.subtype === "get_context_usage") {
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { totalTokens: 17, maxTokens: 1000000 } } });
      return;
    }
    if (message.request.subtype === "initialize") initialization = message.request;
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {
      commands: [], agents: [], models: [], output_style: "default", available_output_styles: [],
      account: ${JSON.stringify(subscription ? { subscriptionType: "max", apiKeySource: "none" } : { apiKeySource: "ANTHROPIC_API_KEY" })}
    } } });
  } else if (message.type === "user") {
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ message, initialization, cwd: process.cwd(), args: process.argv.slice(2) }));
    const session_id = "ce4518fa-4b3f-44ef-a1a3-2f7edc024b8d";
    send({ type: "system", subtype: "init", session_id });
    if (${JSON.stringify(outcome)} === "startup-error") {
      send({ type: "result", subtype: "error_during_execution", is_error: true, session_id, errors: ["startup failed"], total_cost_usd: 0, modelUsage: {} });
      return;
    }
    if (${JSON.stringify(hang)} === "steering" && (firstUuid || message.message.content === "initial instruction")) {
      if (!firstUuid) {
        firstUuid = message.uuid;
        send({ uuid: "first", user_message_uuid: message.uuid, type: "assistant", parent_tool_use_id: null, session_id, message: { id: "first", model: "claude-sonnet-5-5", role: "assistant", content: [{ type: "text", text: "working" }], usage: { input_tokens: 1, output_tokens: 1 } } });
        return;
      }
      const finish = (uuid, text) => send({ type: "result", subtype: "success", is_error: false, session_id, result: text, total_cost_usd: 0, modelUsage: {}, user_message_uuid: uuid, user_message_uuids: [uuid] });
      send({ ...message, session_id, isReplay: true });
      if (${JSON.stringify(outcome)} === "queued") {
        send({ uuid: "still-working", type: "assistant", parent_tool_use_id: null, session_id, message: { id: "still-working", role: "assistant", content: [{ type: "text", text: "still working on initial instruction" }], usage: { input_tokens: 1, output_tokens: 1 } } });
        return;
      }
      if (${JSON.stringify(outcome)} === "folded") {
        send({ uuid: "folded-reply", user_message_uuids: [firstUuid, message.uuid], type: "assistant", parent_tool_use_id: null, session_id, message: { id: "folded-reply", role: "assistant", content: [{ type: "text", text: "acted on steering" }], usage: { input_tokens: 1, output_tokens: 1 } } });
        return;
      }
      if (${JSON.stringify(outcome)} !== "success") {
        send({ type: "result", subtype: "error_during_execution", is_error: true, session_id, errors: ["stopped"], total_cost_usd: 0, modelUsage: {}, user_message_uuids: [firstUuid] });
        return;
      }
      finish(firstUuid, "old result");
      setTimeout(() => {
        send({ uuid: "second", user_message_uuid: message.uuid, type: "assistant", parent_tool_use_id: null, session_id, message: { id: "second", model: "claude-sonnet-5-5", role: "assistant", content: [{ type: "text", text: message.message.content }], usage: { input_tokens: 1, output_tokens: 1 } } });
        finish(message.uuid, message.message.content);
      }, 20);
      return;
    }
    if (${JSON.stringify(hang)} === true) { setInterval(() => {}, 1000); return; }
    const stream = (event) => send({ user_message_uuid: message.uuid, type: "stream_event", parent_tool_use_id: null, session_id, event });
    stream({ type: "message_start", message: { id: "message-1", usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 7, cache_creation_input_tokens: 2 } } });
    const assistant = (content, parent_tool_use_id = null) => send({ uuid: "assistant-" + JSON.stringify(content), type: "assistant", parent_tool_use_id, session_id,
      message: { id: "message-1", model: "claude-sonnet-5-5", role: "assistant", content, stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 7, cache_creation_input_tokens: 2 } } });
    assistant([{ type: "text", text: "finished" }]);
    assistant([{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } }]);
    assistant([{ type: "tool_use", id: "tool-2", name: "Read", input: null }]);
    assistant([{ type: "text", text: "nested text" }], "nested-call");
    send({ type: "user", isReplay: true, parent_tool_use_id: null, session_id, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tool-1", content: "replay", is_error: true }
    ] } });
    send({ type: "user", parent_tool_use_id: "nested-call", session_id, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tool-1", content: "nested result", is_error: true }
    ] } });
    send({ uuid: "tool-results", type: "user", parent_tool_use_id: null, session_id, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tool-1", content: "large-output".repeat(100000), is_error: false },
      { type: "tool_result", tool_use_id: "tool-2", content: "bad input", is_error: true },
      { type: "tool_result", tool_use_id: "unknown", content: "unknown result" }
    ] } });
    stream({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3, input_tokens: null } });
    stream({ type: "message_stop" });
    if (${JSON.stringify(hang)} === "after-usage") { setInterval(() => {}, 1000); return; }
    const outcome = ${JSON.stringify(hang)} === "steering" ? "success" : ${JSON.stringify(outcome)};
    send({ type: "result", subtype: outcome === "api_error" ? "success" : outcome,
      is_error: outcome !== "success", user_message_uuid: message.uuid, session_id, result: "finished", errors: ["stopped"],
      total_cost_usd: 0.01, modelUsage: outcome === "error_during_execution" ? {} : {
        "claude-sonnet-5-5": { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 7, cacheCreationInputTokens: 2, contextWindow: 1000000 },
        "helper": { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 200000 }
      } });
  }
});
`,
    { mode: 0o700 },
  );
  return marker;
}

function createRuntimeOptions(directory, events) {
  const model = { id: "claude-sonnet-5-5", provider: "claude-code" };
  return {
    now: Date.now,
    config: {
      model,
      kind: "claude-code",
      relay: false,
      effort: "medium",
      workingDirectory: directory,
    },
    onEvent: async (event) => {
      events.push(event);
    },
    backend: {
      runNodeScript: async (script, args, options) => {
        const result = await spawnWithCapture(process.execPath, ["-e", script, ...args], {
          cwd: options.cwd,
          env: { ...process.env, PATH: directory },
          input: options.stdin,
          signal: options.signal,
          onOutput: options.onOutput,
          detached: true,
          killProcessGroup: true,
          killGraceMs: 100,
          timeoutMs: 15_000,
          maxCaptureBytes: options.maxCaptureBytes,
          maxCaptureMode: "ignore",
          maxCaptureStrategy: "tail",
          captureOutput: "combined-and-split",
        });
        return { ...result, truncated: result.captureLimitExceeded };
      },
    },
  };
}

describe("bundled Claude Agent SDK runner", () => {
  it("reads saved Claude Code responses in block order, including full tool results", async () => {
    const config = mkdtempSync(join(tmpdir(), "tau-claude-config-"));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "tau-claude-workspace-")));
    const sessionId = "ce4518fa-4b3f-44ef-a1a3-2f7edc024b8d";
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
    try {
      const project = join(config, "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(project, { recursive: true });
      let parentUuid = null;
      const output = "line of output\n".repeat(5000);
      const lines = [
        ["user", { role: "user", content: "fix the bug" }],
        [
          "assistant",
          {
            id: "msg_1",
            role: "assistant",
            content: [
              { type: "thinking", thinking: "private" },
              { type: "text", text: "Looking." },
            ],
          },
        ],
        [
          "assistant",
          {
            id: "msg_1",
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } },
            ],
          },
        ],
        [
          "assistant",
          {
            id: "msg_1",
            role: "assistant",
            stop_reason: "tool_use",
            content: [{ type: "text", text: "Running it." }],
          },
        ],
        [
          "user",
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: "1 failed", is_error: true },
            ],
          },
        ],
        [
          "assistant",
          { id: "msg_2", role: "assistant", content: [{ type: "text", text: "Fixed it. " }] },
        ],
        [
          "assistant",
          { id: "msg_2", role: "assistant", content: [{ type: "text", text: "Done." }] },
        ],
        [
          "assistant",
          {
            id: "msg_3",
            role: "assistant",
            content: [
              { type: "text", text: "Checking again." },
              { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "git status" } },
              { type: "text", text: "Clean." },
            ],
          },
        ],
        [
          "user",
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_2", content: output }],
          },
        ],
        [
          "assistant",
          {
            id: "msg_4",
            role: "assistant",
            content: [{ type: "text", text: "All done." }],
            stop_reason: "end_turn",
          },
        ],
        ["system", { content: "informational notice" }],
      ].map(([type, message], index) => {
        const uuid = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
        const line = { type, uuid, parentUuid, sessionId, cwd: workspace, message };
        parentUuid = uuid;
        return JSON.stringify({ ...line, timestamp: new Date().toISOString(), isSidechain: false });
      });
      writeFileSync(join(project, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);
      const ask = async (request) => {
        const events = [];
        await readClaudeCodeConversation({ sessionId, cwd: workspace, request }, (event) =>
          events.push(event),
        );
        expect(events).toHaveLength(1);
        return events[0];
      };
      const { answer } = await ask({ type: "read", options: {} });
      const { entries } = answer;
      expect(entries).toMatchObject([
        { role: "user", content: [{ type: "text", text: "fix the bug" }] },
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Looking." },
            { type: "toolCall", id: "toolu_1", name: "Bash", arguments: { command: "npm test" } },
            { type: "text", text: "Running it." },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "toolu_1",
          toolName: "Bash",
          outcome: "failed",
          content: [{ type: "text", text: "1 failed" }],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Fixed it. " },
            { type: "text", text: "Done." },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Checking again." },
            { type: "toolCall", id: "toolu_2", name: "Bash", arguments: { command: "git status" } },
            { type: "text", text: "Clean." },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "toolu_2",
          toolName: "Bash",
          outcome: "succeeded",
          truncated: true,
        },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] },
      ]);
      expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
      expect(await ask({ type: "readText", id: entries[4].id })).toEqual({
        type: "transcriptAnswer",
        answer: "Checking again.Clean.",
      });
      expect(await ask({ type: "readContent", id: entries[5].id })).toEqual({
        type: "transcriptAnswer",
        answer: [{ type: "text", text: output }],
      });
      expect(await ask({ type: "reply" })).toEqual({
        type: "transcriptAnswer",
        answer: "All done.",
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(config, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each(["success", "error_during_execution"])(
    "preserves streamed steering across an earlier %s result",
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), "tau-claude-steer-"));
      const options = createRuntimeOptions(directory, []);
      const history = [];
      let sent = false;
      const supervisor = new AgentSupervisor({
        store: createMemorySubagentStateStore(),
        mainAgentId: "main",
        openHistory: () => async (event) => history.push(event),
        recordUsage: vi.fn(),
        onEvent: async (event) => {
          if (event.type === "subagent_activity" && event.activity.type === "assistant" && !sent) {
            sent = true;
            expect(
              (
                await supervisor.sendInput({
                  id: event.state.id,
                  prompt: "updated instruction",
                  mode: "steer",
                })
              ).status,
            ).toBe("working");
          }
        },
      });
      try {
        const marker = fakeClaude(directory, true, "steering", outcome);
        const state = supervisor.spawn({
          parentId: supervisor.mainAgentId,
          launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
          runtimeConfig: options.config,
          backend: options.backend,
          config: {},
          title: "steering test",
          personaId: "parent",
          prompt: "initial instruction",
        });
        const [settled] = await supervisor.waitForAgents([state.id]);
        expect(settled).toMatchObject({ status: "idle", reason: "completed" });
        expect(supervisor.getSnapshot(state.id).run.revision).toBe(1);
        expect(JSON.parse(readFileSync(marker, "utf8")).message.message.content).toBe(
          "updated instruction",
        );
        expect(supervisor.read(state.id).pending).toEqual({ queue: 0, steer: 0 });
        expect(
          history
            .filter((event) => event.type === "message" && event.entry.type === "user")
            .map((event) => event.entry.content),
        ).toEqual(["initial instruction", "updated instruction"]);
      } finally {
        supervisor.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.each(["success", "error_during_execution", "startup-error"])(
    "reports missing input evidence only after execution on %s",
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), "tau-claude-evidence-"));
      const history = [];
      const runtime = new ClaudeCodeRuntime({
        ...createRuntimeOptions(directory, []),
        history: async (event) => history.push(event),
      });
      try {
        fakeClaude(directory, true, "missing-ack", outcome);
        await runtime.submit("task");
        expect(history.some((event) => event.type === "diagnostic")).toBe(
          outcome !== "startup-error",
        );
        expect(
          history.some((event) => event.type === "message" && event.entry.type === "user"),
        ).toBe(false);
      } finally {
        runtime.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.each(["folded", "queued"])(
    "records only consumed %s steering on interruption",
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), "tau-claude-fold-"));
      const history = [];
      const runtime = new ClaudeCodeRuntime({
        ...createRuntimeOptions(directory, []),
        history: async (event) => history.push(event),
      });
      let pending;
      try {
        fakeClaude(directory, true, "steering", outcome);
        pending = runtime.submit("initial instruction");
        await vi.waitFor(
          () => expect(history.some((event) => event.entry?.content === "working")).toBe(true),
          { timeout: 5000 },
        );
        runtime.steer("updated instruction");
        const reply =
          outcome === "folded" ? "acted on steering" : "still working on initial instruction";
        await vi.waitFor(() =>
          expect(history.some((event) => event.entry?.content === reply)).toBe(true),
        );
        runtime.interrupt();
        await pending;
        expect(
          history.filter((event) => event.type === "message").map((event) => event.entry.content),
        ).toEqual([
          "initial instruction",
          "working",
          ...(outcome === "folded" ? ["updated instruction"] : []),
          reply,
        ]);
      } finally {
        runtime.dispose();
        await pending;
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("initializes the real SDK and sends the prompt only after subscription authentication", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-claude-runner-"));
    const events = [];
    const entries = [];
    const recorder = new HistoryRecorder({
      append: (batch) => {
        entries.push(...batch);
      },
    });
    const runtime = new ClaudeCodeRuntime({
      ...createRuntimeOptions(directory, events),
      history: async (event) => {
        expect(recorder.record(event)).toBeUndefined();
      },
    });
    try {
      const marker = fakeClaude(directory, true);
      const result = await runtime.submit("perform the task");
      expect(result).toMatchObject({
        outcome: { status: "succeeded" },
        unconsumed: [],
      });
      expect(entries.map((entry) => entry.type)).toEqual(["user", "assistant", "tool", "tool"]);
      expect(entries[0].content).toBe("perform the task");
      expect(
        entries
          .filter((entry) => entry.type === "tool")
          .map(({ name, arguments: args, outcome }) => ({ name, args, outcome })),
      ).toEqual([
        { name: "Bash", args: { command: "npm test" }, outcome: "succeeded" },
        { name: "Read", args: null, outcome: "failed" },
      ]);
      const sent = JSON.parse(readFileSync(marker, "utf8"));
      expect(sent.message.message.content).toBe("perform the task");
      expect(JSON.stringify(sent.args)).toContain("claude-sonnet-5-5");
      expect(sent.initialization.systemPrompt).toBeUndefined();
      expect(sent.args).toContain("--permission-mode=bypassPermissions");
      expect(sent.args).toContain("--allow-dangerously-skip-permissions");
      expect(sent.args).toContain("--setting-sources=user,project,local");
      expect(sent.args).not.toContain("--strict-mcp-config");
      expect(sent.args.some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
      expect(sent.args).toContain(
        "--tools=Read,Glob,Grep,Bash,Write,Edit,WebSearch,WebFetch,Skill",
      );
      expect(sent.initialization).not.toHaveProperty("skills");
      expect(sent.cwd).toBe(realpathSync(directory));
      const activities = events
        .filter((event) => event.type === "activity")
        .map((event) => event.activity);
      expect(activities.filter((activity) => activity.type === "tool")).toEqual([
        expect.objectContaining({
          toolName: "Bash",
          outcome: "succeeded",
          presentation: expect.objectContaining({ subject: "npm test" }),
        }),
        expect.objectContaining({ toolName: "Read", outcome: "failed" }),
      ]);
      expect(activities.filter((activity) => activity.type === "assistant")).toEqual([
        { type: "assistant", text: "finished" },
      ]);
      const usage = events.filter((event) => event.type === "usage");
      expect(usage.reduce((total, event) => total + event.entry.usage.input, 0)).toBe(7);
      expect(usage.reduce((total, event) => total + event.entry.usage.output, 0)).toBe(4);
      expect(usage.at(-1)).toMatchObject({ contextTokens: 17, contextWindow: 1000000 });
      await runtime.submit("follow up");
      expect(entries.map((entry) => entry.type)).toEqual([
        "user",
        "assistant",
        "tool",
        "tool",
        "user",
        "assistant",
        "tool",
        "tool",
      ]);
      expect(entries.at(-4).content).toBe("follow up");
    } finally {
      runtime.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["api_error", "error_during_execution"])(
    "preserves SDK failure %s",
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), "tau-claude-failure-"));
      const events = [];
      const runtime = new ClaudeCodeRuntime(createRuntimeOptions(directory, events));
      try {
        fakeClaude(directory, true, false, outcome);
        const result = await runtime.submit("task");
        expect(result).toMatchObject({
          outcome: { status: "failed", failure: { kind: "providerError" } },
          unconsumed: [],
        });
        const finalUsage = events.filter((event) => event.type === "usage").at(-1);
        expect(finalUsage.contextWindow).toBe(0);
        if (outcome === "error_during_execution") expect(finalUsage.entry.usage.input).toBe(0);
      } finally {
        runtime.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("interrupts the SDK process group while a task is running", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-claude-interrupt-"));
    const events = [];
    const runtime = new ClaudeCodeRuntime(createRuntimeOptions(directory, events));
    let pending;
    try {
      const marker = fakeClaude(directory, true, true);
      pending = runtime.submit("wait for interruption");
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 });
      runtime.interrupt();
      expect(await pending).toEqual({ outcome: { status: "interrupted" }, unconsumed: [] });
      expect(readFileSync(join(directory, "terminated"), "utf8")).toBe("yes");
    } finally {
      runtime.dispose();
      await pending?.catch(() => {});
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves usage in the supervisor and log when interrupted before a result", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-claude-usage-"));
    const recordUsage = vi.fn();
    const events = [];
    const supervisor = new AgentSupervisor({
      store: createMemorySubagentStateStore(),
      mainAgentId: "main",
      recordUsage,
      onEvent: (event) => events.push(event),
    });
    const options = createRuntimeOptions(directory, []);
    let id;
    try {
      fakeClaude(directory, true, "after-usage");
      const spawned = supervisor.spawn({
        parentId: supervisor.mainAgentId,
        launchEpoch: supervisor.prepareSpawn(supervisor.mainAgentId),
        runtimeConfig: options.config,
        backend: options.backend,
        config: {},
        title: "usage test",
        prompt: "complete a model call then wait",
      });

      id = spawned.id;
      for (
        let attempt = 0;
        attempt < 500 && supervisor.getSnapshot(id).usage.output !== 3;
        attempt++
      ) {
        await setTimeout(10);
      }
      expect(supervisor.getSnapshot(id).usage.output).toBe(3);
      const stopped = await supervisor.interrupt(id);
      expect(stopped.reason).toBe("interrupted");
      expect(stopped.usage).toEqual({
        input: 5,
        output: 3,
        cacheRead: 7,
        cacheWrite: 2,
        contextTokens: 17,
        cost: 0,
        contextWindow: 0,
      });
      expect(recordUsage.mock.calls.map(([entry]) => entry.usage)).toEqual([
        { input: 5, output: 0, cacheRead: 7, cacheWrite: 2, total: 14 },
        { input: 0, output: 3, cacheRead: 0, cacheWrite: 0, total: 3 },
      ]);
      expect(stopped.usage.cost).toBe(0);
      expect(readFileSync(join(directory, "terminated"), "utf8")).toBe("yes");
    } finally {
      if (id) await supervisor.interrupt(id);
      supervisor.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects API authentication before giving the CLI a task", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-claude-auth-"));
    const events = [];
    const entries = [];
    const recorder = new HistoryRecorder({
      append: (batch) => {
        entries.push(...batch);
      },
    });
    const runtime = new ClaudeCodeRuntime({
      ...createRuntimeOptions(directory, events),
      history: async (event) => {
        expect(recorder.record(event)).toBeUndefined();
      },
    });
    try {
      const marker = fakeClaude(directory, false);
      await expect(runtime.submit("must not run")).resolves.toMatchObject({
        outcome: {
          status: "failed",
          failure: { kind: "runtimeError", message: expect.stringMatching(/subscription/) },
        },
      });
      expect(() => readFileSync(marker)).toThrow();
      expect(events).toEqual([]);
    } finally {
      runtime.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);
});
