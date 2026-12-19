import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { loadAllContent } from "../dist/core/config/content_loader.js";
import { createDefaultConfigDeps } from "../dist/core/config/deps.js";
import { HistoryRecorder } from "../dist/core/history/recorder.js";
import { resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { AgentSupervisor } from "../dist/core/subagents/agent_supervisor.js";
import { createAcpTranscript } from "../dist/core/subagents/antigravity_acp_transcript.js";
import { AntigravityRuntime } from "../dist/core/subagents/antigravity_runtime.js";
import { parseSubagentLaunchModel } from "../dist/core/subagents/launch_model.js";
import { resolveSubagentEffectiveSettings } from "../dist/core/subagents/registry.js";
import { createMemorySubagentStateStore } from "../dist/core/subagents/state_store.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import {
  createSessionProtocolDeltaMessage,
  parseSessionProtocolOutgoingLine,
} from "../dist/protocol/session_protocol.js";
import { savedWorker } from "./helpers/saved_worker.js";

function writeFakeAgy(directory, mode = "normal") {
  const logPath = join(directory, "acp-log.json");
  const scriptPath = join(directory, "agy");
  writeFileSync(
    scriptPath,
    `#!${process.execPath}
const readline = require("node:readline");
const fs = require("node:fs");
const mode = ${JSON.stringify(mode)};
const logPath = ${JSON.stringify(logPath)};
const calls = [];
const writeLog = () => fs.writeFileSync(logPath, JSON.stringify({ calls, args: process.argv.slice(2), envHasGeminiKey: "GEMINI_API_KEY" in process.env, tauSubagent: process.env.TAU_SUBAGENT ?? null }));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const sessionId = "f394bb70-07c3-4d70-936b-d670ba2e766d";
let config = { model: "gemini-4-neon", thought_level: "medium" };
let activePromptId = null;
const configOptions = () => [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: config.model,
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-helium", name: "Gemini Helium" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    currentValue: config.thought_level,
    options: config.model === "gemini-4-carbon"
      ? [{ value: "low" }, { value: "medium" }, { value: "high" }]
      : [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
  },
];

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  calls.push({ method: msg.method, params: msg.params });
  writeLog();
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/resume") {
    if (mode === "auth-error") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? sessionId, configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    config[msg.params.configId] = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "first task" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "tool_call", toolCallId: "call-1", name: "run_command", title: "echo hi",
      status: "completed", rawInput: { CommandLine: "echo hi" },
      content: [{ type: "content", content: { type: "text", text: "hi" } }],
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-2", content: { type: "text", text: "all " } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-2", content: { type: "text", text: "done" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/cancel") {
    writeLog();
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (mode === "steer" || mode === "steer-reject" || mode === "steer-crash" || mode === "steer-flush" || mode === "steer-single-chunk") {
      if (activePromptId === null) {
        activePromptId = msg.id;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 100, size: 1048576 } } });
        if (mode === "steer-flush" || mode === "steer-single-chunk") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-p1", content: { type: "text", text: "before steer" } } } });
        } else {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "call-slow", name: "run_command", title: "sleep 1", status: "in_progress", rawInput: { CommandLine: "sleep 1" } } } });
        }
        return;
      }
      if (mode === "steer-crash") {
        process.exit(1);
      }
      if (mode === "steer-reject") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Can't add this prompt to session" } });
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "call-slow", name: "run_command", title: "sleep 1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-p1", content: { type: "text", text: "first done" } } } });
          send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
          activePromptId = null;
        }, 20);
        return;
      }
      // Simulate real agy acp v1.5+ mid-turn steering: P1 resolves immediately, P2 continues to finish.
      const firstId = activePromptId;
      activePromptId = msg.id;
      if (mode === "steer-single-chunk") {
        process.stdout.write(
          [
            JSON.stringify({ jsonrpc: "2.0", id: firstId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } }),
            JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-steered", content: { type: "text", text: "steered: " + text } } } }),
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 8, cachedReadTokens: 5, cachedWriteTokens: 0 } } }),
          ].join("\\n") + "\\n",
        );
        return;
      }
      send({ jsonrpc: "2.0", id: firstId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      setTimeout(() => {
        if (mode !== "steer-flush") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "call-slow", name: "run_command", title: "sleep 1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] } } });
        }
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-steered", content: { type: "text", text: "steered: " + text } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 220, size: 1048576 } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 8, cachedReadTokens: 5, cachedWriteTokens: 0 } } });
      }, 20);
      return;
    }
    if (mode === "git-credentials-error") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "git failed: could not read credentials" } });
      return;
    }
    if (mode === "cancelled-stop") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m-c", content: { type: "text", text: "partial" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled", usage: { inputTokens: 5, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      return;
    }
    if (mode === "missing-stop") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m-m", content: { type: "text", text: "partial" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { usage: { inputTokens: 5, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      return;
    }
    if (mode === "no-context-update") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m-nc", content: { type: "text", text: "ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      return;
    }
    if (mode === "hang-stubborn-child") {
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(join(directory, "child.pid"))}, String(child.pid));
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "call-hung", name: "run_command", title: "stubborn", status: "in_progress", rawInput: {} } } });
      return;
    }
    if (mode === "partial-and-no-id") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "call-p", name: "run_command", status: "in_progress" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "call-p", rawInput: { CommandLine: "echo partial" }, content: [{ type: "content", content: { type: "text", text: "partial-out" } }], status: "in_progress" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "call-p", status: "completed" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "no-id: " + text } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
      return;
    }
    if (mode === "hang") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "call-hung", name: "run_command", title: "sleep 99", status: "in_progress", rawInput: { CommandLine: "sleep 99" } } } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 120, size: 1048576 } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "call-1", name: "run_command", title: "echo hi", status: "in_progress", rawInput: { CommandLine: "echo hi" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", name: "run_command", title: "echo hi", status: "completed", content: [{ type: "content", content: { type: "text", text: "hi" } }] } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "reply: " } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 12, cachedReadTokens: 4, cachedWriteTokens: 0 } } });
  }
});
`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return { logPath };
}

function makeBackend(dir) {
  return createLocalToolExecutionBackend({
    env: {
      cwd: () => dir,
      env: () => ({
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        GEMINI_API_KEY: "should-be-stripped",
      }),
    },
  });
}

describe("Antigravity launch models and presets", () => {
  it("parses supported Gemini 4 models and enforces per-model effort limits", () => {
    for (const spec of [
      "antigravity/gemini-helium:low",
      "antigravity/gemini-helium:xhigh",
      "antigravity/gemini-4-neon:medium",
      "antigravity/gemini-4-neon:xhigh",
      "antigravity/gemini-4-carbon:high",
    ]) {
      const parsed = parseSubagentLaunchModel(spec, { resolveModel });
      expect(parsed.error).toBeUndefined();
      expect(parsed.launchModel?.kind).toBe("antigravity");
      expect(parsed.launchModel?.normalized).toBe(spec);
    }

    expect(
      parseSubagentLaunchModel("antigravity/gemini-4-carbon:xhigh", { resolveModel }).error,
    ).toBeDefined();
    expect(
      parseSubagentLaunchModel("antigravity/gemini-4-neon:none", { resolveModel }).error,
    ).toBeDefined();
    expect(
      parseSubagentLaunchModel("antigravity/unknown-model:medium", { resolveModel }).error,
    ).toBeDefined();
  });

  it("exposes Neon relay personas only when their launch model is allowed", async () => {
    const virtualBundle = { personas, prompts: [], skills: [], themes: [] };
    const options = {
      deps: createDefaultConfigDeps(),
      levels: [],
      modelResolver: resolveModel,
      virtualBundle,
    };
    const withoutAllowlist = await loadAllContent({}, options);
    expect(
      withoutAllowlist.personas.some((p) => p.id.startsWith("antigravity-gemini-4-neon-")),
    ).toBe(false);

    const withAllowlist = await loadAllContent(
      { subagents: { launchModels: ["antigravity/gemini-4-neon:high"] } },
      options,
    );
    const highPreset = withAllowlist.personas.find(
      (p) => p.id === "antigravity-gemini-4-neon-high",
    );
    expect(highPreset).toBeDefined();
    expect(withAllowlist.personas.some((p) => p.id === "antigravity-gemini-4-neon-low")).toBe(
      false,
    );

    const parsed = parseSubagentLaunchModel("antigravity/gemini-4-neon:high", { resolveModel });
    const effective = resolveSubagentEffectiveSettings({
      persona: highPreset,
      launchModel: parsed.launchModel,
    });
    expect(effective).toMatchObject({ kind: "antigravity", relay: true, effort: "high" });
  });
});

describe("Antigravity ACP runner and runtime", () => {
  it("runs a turn, strips API keys, records history and usage, resumes, and reads the transcript via session/load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-agy-run-"));
    try {
      const { logPath } = writeFakeAgy(dir, "normal");
      const backend = makeBackend(dir);
      const events = [];
      const historyEvents = [];
      const history = new HistoryRecorder({
        append: (entries) => {
          historyEvents.push(...entries);
        },
      });
      const recordUsage = vi.fn();
      const supervisor = new AgentSupervisor({
        store: createMemorySubagentStateStore(),
        mainAgentId: "main",
        onEvent: (event) => events.push(event),
        onCompletion: vi.fn(),
        recordUsage,
        openHistory: () => (event) => history.record(event),
      });
      const launchModel = parseSubagentLaunchModel("antigravity/gemini-helium:low", {
        resolveModel,
      }).launchModel;
      const spawned = supervisor.spawn({
        parentId: "main",
        launchEpoch: supervisor.prepareSpawn("main"),
        runtimeConfig: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        prompt: "first task",
        title: "agy worker",
        personaId: personas[0].id,
        config: {},
        backend,
      });
      const waited = await supervisor.waitForAgents([spawned.id]);
      expect(waited[0].status).toBe("idle");
      expect(waited[0].reason).toBe("completed");
      const finished = events.findLast((e) => e.type === "subagent_finished");
      expect(historyEvents.some((entry) => entry.content === "reply: first task")).toBe(true);

      const log = JSON.parse(readFileSync(logPath, "utf8"));
      expect(log.envHasGeminiKey).toBe(false);
      expect(log.tauSubagent).toBe("1");
      expect(log.args).toContain("--dangerously-skip-permissions");
      expect(log.calls.some((c) => c.method === "session/new")).toBe(true);
      expect(
        log.calls.find((c) => c.method === "session/new").params._meta.antigravity.systemPrompt
          .append,
      ).toContain("headless subagent");

      expect(finished.state.externalSessionId).toBe("f394bb70-07c3-4d70-936b-d670ba2e766d");
      expect(finished.state.usage).toMatchObject({
        input: 30,
        output: 12,
        cacheRead: 4,
        contextWindowUsageTokens: 120,
        contextWindow: 1_048_576,
      });
      expect(recordUsage).toHaveBeenCalledTimes(1);
      expect(
        historyEvents.some(
          (e) => e.type === "tool" && e.name === "run_command" && e.outcome === "succeeded",
        ),
      ).toBe(true);

      // Reopen in a fresh supervisor to test snapshot recovery and session/resume + session/load.
      const restoredEvents = [];
      const restoredSupervisor = new AgentSupervisor({
        store: createMemorySubagentStateStore(),
        mainAgentId: "main",
        onEvent: (event) => restoredEvents.push(event),
        onCompletion: vi.fn(),
      });
      const agents = { persona: personas[0], modelResolver: resolveModel, backend };
      await restoredSupervisor.restore(agents, [savedWorker(events, spawned.id)], {
        resolveRestoredModel: resolveModel,
        notifyOnCompletion: true,
      });
      expect(restoredSupervisor.getSnapshot(spawned.id).externalSessionId).toBe(
        "f394bb70-07c3-4d70-936b-d670ba2e766d",
      );

      const read = (request) => restoredSupervisor.readTranscript(spawned.id, request);
      expect(await read({ type: "reply" })).toBe("all done");
      const { entries } = await read({ type: "read", options: {} });
      expect(entries.map((entry) => entry.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(await read({ type: "get", id: entries[0].id })).toEqual(entries[0]);
      expect(await read({ type: "readContent", id: entries[1].id })).toEqual([
        {
          type: "toolCall",
          id: "call-1",
          name: "run_command",
          arguments: { CommandLine: "echo hi" },
        },
      ]);
      expect(await read({ type: "readText", id: entries[2].id })).toBe("hi");
      await expect(read({ type: "get", id: "missing" })).rejects.toMatchObject({
        code: "unknown_entry",
      });

      await restoredSupervisor.sendInput({ id: spawned.id, prompt: "follow up", mode: "queue" });
      await restoredSupervisor.waitForAgents([spawned.id]);
      const secondFinished = restoredEvents.findLast((e) => e.type === "subagent_finished");
      expect(secondFinished.state.run).toMatchObject({ status: "succeeded", revision: 2 });
      const resumeLog = JSON.parse(readFileSync(logPath, "utf8"));
      expect(resumeLog.calls.some((c) => c.method === "session/resume")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers mid-turn steering via concurrent session/prompt and falls back to unconsumed on rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-agy-steer-"));
    try {
      writeFakeAgy(dir, "steer");
      const backend = makeBackend(dir);
      const launchModel = parseSubagentLaunchModel("antigravity/gemini-4-neon:medium", {
        resolveModel,
      }).launchModel;
      const runtime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      const promise = runtime.submit("start slow work");
      await setTimeout(120);
      runtime.steer("redirect work");
      const settlement = await promise;
      expect(settlement.outcome).toEqual({
        status: "succeeded",
      });
      expect(settlement.unconsumed).toEqual([]);

      // If ACP rejects a concurrent steer, it is returned unconsumed so supervisor runs it next.
      writeFakeAgy(dir, "steer-reject");
      const runtime2 = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      const promise2 = runtime2.submit("start slow work");
      await setTimeout(120);
      runtime2.steer("deferred steer");
      const settlement2 = await promise2;
      expect(settlement2.outcome).toEqual({ status: "succeeded" });
      expect(settlement2.unconsumed).toEqual(["deferred steer"]);

      // An ambiguous crash after steering fails without requeuing the steer.
      writeFakeAgy(dir, "steer-crash");
      const runtime3 = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      const promise3 = runtime3.submit("start slow work");
      await setTimeout(120);
      runtime3.steer("ambiguous steer");
      const settlement3 = await promise3;
      expect(settlement3.outcome.status).toBe("failed");
      expect(settlement3.unconsumed).toEqual([]);

      // Steering flushes buffered assistant text from P1 before recording P2 in history.
      writeFakeAgy(dir, "steer-flush");
      const flushHistory = [];
      const runtime4 = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
        history: async (event) => {
          if (event.type === "message")
            flushHistory.push(`${event.entry.type}:${event.entry.content}`);
        },
      });
      const promise4 = runtime4.submit("p1");
      await setTimeout(120);
      runtime4.steer("p2");
      const settlement4 = await promise4;
      expect(settlement4.outcome).toEqual({ status: "succeeded" });
      expect(flushHistory).toEqual([
        "user:p1",
        "assistant:before steer",
        "user:p2",
        "assistant:steered: p2",
      ]);

      // Single-chunk stdout write containing P1 result + P2 text + P2 result keeps P2 before its answer.
      writeFakeAgy(dir, "steer-single-chunk");
      const singleChunkHistory = [];
      const runtime5 = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
        history: async (event) => {
          if (event.type === "message") {
            singleChunkHistory.push(`${event.entry.type}:${event.entry.content}`);
          }
        },
      });
      const promise5 = runtime5.submit("p1");
      await setTimeout(120);
      runtime5.steer("p2");
      const settlement5 = await promise5;
      expect(settlement5.outcome).toEqual({ status: "succeeded" });
      expect(singleChunkHistory).toEqual([
        "user:p1",
        "assistant:before steer",
        "user:p2",
        "assistant:steered: p2",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accumulates partial tool updates in live history and transcript replay, and gives missing messageIds unique IDs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-agy-partial-"));
    try {
      writeFakeAgy(dir, "partial-and-no-id");
      const backend = makeBackend(dir);
      const launchModel = parseSubagentLaunchModel("antigravity/gemini-4-neon:medium", {
        resolveModel,
      }).launchModel;
      const recorded = [];
      const runtime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
        history: async (event) => recorded.push(event),
      });
      await runtime.submit("turn 1");
      await runtime.submit("turn 2");

      const toolCall = recorded.find((e) => e.type === "toolCall");
      const toolResult = recorded.find((e) => e.type === "toolResult");
      expect(toolCall.arguments).toEqual({ CommandLine: "echo partial" });
      expect(toolResult.result).toEqual([{ type: "text", text: "partial-out" }]);

      const assistantIds = recorded
        .filter((e) => e.type === "message" && e.entry.type === "assistant")
        .map((e) => e.entry.id);
      expect(assistantIds).toHaveLength(2);
      expect(new Set(assistantIds).size).toBe(2);

      const updates = [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } },
        {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          name: "run_command",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          rawInput: { CommandLine: "echo ok" },
          content: [{ type: "content", content: { type: "text", text: "ok" } }],
          status: "in_progress",
        },
        { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "final reply" },
        },
      ];
      const replay = (updates, replyOnly = false) => {
        const transcript = createAcpTranscript(replyOnly);
        for (const update of updates) transcript.push(update);
        return transcript.entries;
      };
      const entries = replay(updates);
      expect(entries[1].content).toEqual([
        { type: "toolCall", id: "c1", name: "run_command", arguments: { CommandLine: "echo ok" } },
      ]);
      expect(entries[2]).toMatchObject({
        role: "toolResult",
        toolCallId: "c1",
        toolName: "run_command",
        outcome: "succeeded",
        content: [{ type: "text", text: "ok" }],
      });
      expect(replay(updates, true)).toEqual([entries.at(-1)]);
      expect(entries.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "final reply" }],
      });

      // Distinct user messageIds stay separate, and content: [] clears preview so rawOutput is used.
      const distinctAndCleared = replay([
        {
          sessionUpdate: "user_message_chunk",
          messageId: "u1",
          content: { type: "text", text: "first instruction" },
        },
        {
          sessionUpdate: "user_message_chunk",
          messageId: "u2",
          content: { type: "text", text: "follow-up steer" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "c2",
          name: "run_command",
          status: "in_progress",
          content: [{ type: "content", content: { type: "text", text: "stale preview" } }],
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c2",
          status: "completed",
          content: [],
          rawOutput: "final raw output",
        },
      ]);
      expect(distinctAndCleared.filter((i) => i.role === "user")).toHaveLength(2);
      expect(distinctAndCleared.find((i) => i.role === "toolResult").content).toEqual([
        { type: "text", text: "final raw output" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps ACP anchors distinct across unnamed chunks, reused message IDs and partially available tools", () => {
    const transcript = createAcpTranscript(false);
    const chunk = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } };
    transcript.push(chunk);
    transcript.push(chunk);
    transcript.push({ ...chunk, messageId: "1" });
    transcript.push({
      sessionUpdate: "tool_call",
      toolCallId: "1",
      rawInput: "x".repeat(6 * 1024 * 1024),
      status: "failed",
    });
    transcript.push({ ...chunk, messageId: "1" });
    transcript.push(chunk);
    const { entries } = transcript;
    expect(entries).toHaveLength(6);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    expect(entries[0].content).toEqual([{ type: "text", text: "aa" }]);
    expect(entries[2].content).toEqual([
      { type: "toolCall", id: "1", arguments: null },
      { type: "unavailable", reason: expect.any(String) },
    ]);
    expect(entries[3]).toEqual({
      id: expect.any(String),
      role: "toolResult",
      toolCallId: "1",
      outcome: "failed",
      content: [],
    });
  });

  it("reports auth errors clearly and interrupts active runs without inventing tool results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-agy-err-"));
    try {
      const backend = makeBackend(dir);
      const launchModel = parseSubagentLaunchModel("antigravity/gemini-4-neon:medium", {
        resolveModel,
      }).launchModel;

      writeFakeAgy(dir, "auth-error");
      const authRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      const authResult = await authRuntime.submit("hello");
      expect(authResult.outcome.status).toBe("failed");
      expect(authResult.outcome.failure.message).toContain("agy login");

      writeFakeAgy(dir, "hang");
      const historyEvents = [];
      const hangRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
        history: async (event) => {
          historyEvents.push(event);
        },
      });
      const pending = hangRuntime.submit("hang");
      await setTimeout(150);
      hangRuntime.interrupt();
      const interrupted = await pending;
      expect(interrupted.outcome).toEqual({ status: "interrupted" });
      expect(historyEvents.some((e) => e.type === "toolResult")).toBe(false);

      // Non-auth RPC error mentioning "credentials" passes through without agy login guidance.
      writeFakeAgy(dir, "git-credentials-error");
      const gitErrRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      const gitErr = await gitErrRuntime.submit("push");
      expect(gitErr.outcome.status).toBe("failed");
      expect(gitErr.outcome.failure.message).toContain("could not read credentials");
      expect(gitErr.outcome.failure.message).not.toContain("agy login");

      // Unexpected cancelled stopReason settles as interrupted; missing stopReason fails.
      writeFakeAgy(dir, "cancelled-stop");
      const cancelStopRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      expect((await cancelStopRuntime.submit("go")).outcome).toEqual({ status: "interrupted" });

      writeFakeAgy(dir, "missing-stop");
      const missingStopRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      expect((await missingStopRuntime.submit("go")).outcome.status).toBe("failed");

      // Follow-up without usage_update preserves previous contextTokens instead of resetting to 0.
      writeFakeAgy(dir, "no-context-update");
      const usageEvents = [];
      const resumedRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        restored: {
          sessionId: "f394bb70-07c3-4d70-936b-d670ba2e766d",
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
          contextTokens: 5000,
          contextSize: 1048576,
        },
        backend,
        onEvent: async (event) => {
          if (event.type === "usage") usageEvents.push(event);
        },
        now: () => 1,
      });
      const noCtxRes = await resumedRuntime.submit("follow up");
      expect(noCtxRes.outcome).toEqual({ status: "succeeded" });
      expect(usageEvents.at(-1).contextTokens).toBe(5000);
      expect(usageEvents.at(-1).contextWindow).toBe(1048576);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills stubborn descendants ignoring SIGTERM when interrupted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-agy-stubborn-"));
    try {
      const backend = makeBackend(dir);
      const launchModel = parseSubagentLaunchModel("antigravity/gemini-4-neon:medium", {
        resolveModel,
      }).launchModel;
      writeFakeAgy(dir, "hang-stubborn-child");
      const stubbornRuntime = new AntigravityRuntime({
        config: {
          kind: "antigravity",
          relay: false,
          model: launchModel.model,
          effort: launchModel.reasoning,
          workingDirectory: dir,
        },
        backend,
        onEvent: async () => {},
        now: () => 1,
      });
      const stubbornPending = stubbornRuntime.submit("stubborn");
      const pidPath = join(dir, "child.pid");
      for (let attempt = 0; attempt < 150 && !existsSync(pidPath); attempt++) {
        await setTimeout(20);
      }
      const childPid = Number(readFileSync(pidPath, "utf8"));
      stubbornRuntime.interrupt();
      expect((await stubbornPending).outcome).toEqual({ status: "interrupted" });
      let alive = true;
      for (let attempt = 0; attempt < 25 && alive; attempt++) {
        try {
          process.kill(childPid, 0);
          await setTimeout(20);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("preserves externalSessionId in protocol agent deltas", () => {
    const message = createSessionProtocolDeltaMessage({
      sessionId: "sess-1",
      fromRevision: 1,
      toRevision: 2,
      events: [
        {
          type: "externalAgent.sessionBound",
          agentId: "sub-1",
          timestamp: 100,
          externalSessionId: "f394bb70-07c3-4d70-936b-d670ba2e766d",
        },
      ],
    });
    const parsed = parseSessionProtocolOutgoingLine(JSON.stringify(message));
    expect(parsed.ok).toBe(true);
    expect(parsed.message.events[0].externalSessionId).toBe("f394bb70-07c3-4d70-936b-d670ba2e766d");
  });
});
