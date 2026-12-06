import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { McpManager } from "../dist/core/mcp/manager.js";
import { resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { ChatRuntime } from "../dist/core/runtime/chat_runtime.js";
import { createDefaultCoreDeps } from "../dist/core/runtime/deps.js";
import { ToolCatalog } from "../dist/core/tools/catalog.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { ModelRuntime } from "../dist/core/utils/model_stream.js";
import { MemorySessionStore } from "../dist/store/memory_session_store.js";

function createPersona(overrides = {}) {
  return {
    id: "test-persona",
    label: "test persona",
    description: "test",
    model: personas[0].model,
    systemPrompt: "main system prompt",
    settings: {},
    source: "project",
    tools: personas[0].tools,
    subagentLaunchModels: ["openai/gpt-5.4:high"],
    ...overrides,
  };
}

function createPromptContext(overrides = {}) {
  return {
    cwd: "/repo",
    home: "/home/user",
    repoRoot: "/repo",
    repository: "github.com/example/repo",
    platform: "linux",
    includeAgentContext: true,
    ...overrides,
  };
}

function createRuntime(overrides = {}) {
  return ChatRuntime.create({
    subagentStates: new MemorySessionStore().subagentStates("main"),
    sessionId: "session-1",
    createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
    persona: createPersona(),
    backend: createLocalToolExecutionBackend(),
    modelResolver: resolveModel,
    promptContext: createPromptContext(),
    eventSink: async () => {},
    subagentEventSink: async () => {},
    openSubagentHistory: () => async () => {},
    history: {
      search: async () => ({ sessions: [] }),
      read: async () => {
        throw new Error("missing history session");
      },
    },
    mcp: new McpManager(),
    config: {},
    ...overrides,
  });
}

describe("ChatRuntime", () => {
  it("resolves persona defaults separately from session overrides and captures launch budgets", async () => {
    const runtime = createRuntime({
      persona: createPersona({ autoCompactThresholdTokens: 200000 }),
    });
    const spawn = vi
      .spyOn(runtime.supervisor, "spawn")
      .mockReturnValue({ ok: false, reason: "test" });
    try {
      expect(runtime.autoCompactOverrideTokens).toBeNull();
      expect(runtime.agent.spec.autoCompactThresholdTokens).toBe(200000);
      runtime.setAutoCompactThreshold(120000);
      const launchingTools = runtime.agent.spec.tools;
      runtime.setAutoCompactThreshold(60000);
      await launchingTools.get("code").execute(
        {
          id: "spawn",
          name: "code",
          arguments: {
            timeout: 10_000,
            code: 'import * as agents from "@tau/agents"; await agents.spawn("work", { title: "child" });',
          },
        },
        {
          signal: new AbortController().signal,
          agentId: "parent",
          turnId: "turn",
          assistantMessageId: "assistant",
          emitActivity: async () => {},
        },
      );
      expect(spawn.mock.calls[0][0].runtimeConfig.autoCompactThresholdTokens).toBe(
        Math.min(120000, runtime.persona.model.contextWindow - 16384),
      );
      runtime.setPersona(createPersona({ autoCompactThresholdTokens: 80000 }));
      expect(runtime.agent.spec.autoCompactThresholdTokens).toBe(60000);
      runtime.setAutoCompactThreshold(null);
      expect(runtime.autoCompactOverrideTokens).toBeNull();
      expect(runtime.agent.spec.autoCompactThresholdTokens).toBe(80000);
      runtime.setPersona(createPersona());
      expect(runtime.agent.spec.autoCompactThresholdTokens).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  it.each([{}, { OPENAI_API_KEY: "environment-key" }])(
    "uses host credentials for model and tool consumers after reload with env %j",
    async (env) => {
      const home = mkdtempSync(join(tmpdir(), "tau-runtime-credentials-"));
      const deps = createDefaultCoreDeps();
      deps.env = { ...deps.env, home: () => home, env: () => env };
      const registry = vi.spyOn(ToolCatalog, "createSessionRegistry");
      let auth;
      const stream = vi
        .spyOn(ModelRuntime.prototype, "streamModel")
        .mockImplementation(function (model) {
          auth = this.getAuth(model);
        });
      try {
        const persona = createPersona({ model: resolveModel("openai", "gpt-5.4") });
        const runtime = createRuntime({
          persona,
          deps,
          config: { apiKeys: { openai: "host-key", exa: "host-tool-key" } },
        });
        runtime.setRuntimeConfig(
          { apiKeys: { openai: "target-key", exa: "target-tool-key" } },
          resolveModel,
        );
        runtime.setPersona(persona);
        runtime.agent.spec.model.stream({ messages: [] }, {});
        expect((await auth).auth.apiKey).toBe(env.OPENAI_API_KEY ?? "host-key");
        expect(registry.mock.calls.at(-1)[0].config.apiKeys.exa).toBe("host-tool-key");
      } finally {
        stream.mockRestore();
        registry.mockRestore();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("samples with the current persona model settings without changing agent state", async () => {
    const runtime = createRuntime({
      persona: createPersona({ settings: { reasoning: "low" } }),
    });
    const sampledMessage = fauxAssistantMessage("sampled");
    const stream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return sampledMessage;
      },
    }));
    runtime.agent.spec.model.stream = stream;
    const stateBeforeSample = runtime.snapshot();

    await expect(
      runtime.sample({
        context: { systemPrompt: "Sample in isolation.", messages: [] },
        options: {},
      }),
    ).resolves.toEqual(sampledMessage);

    expect(stream).toHaveBeenCalledWith(
      { systemPrompt: "Sample in isolation.", messages: [] },
      expect.objectContaining({ reasoning: "low" }),
    );

    runtime.setReasoning("high");
    const updatedStream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {},
      async result() {
        return sampledMessage;
      },
    }));
    runtime.agent.spec.model.stream = updatedStream;
    await runtime.sample({
      context: { systemPrompt: "Sample again.", messages: [] },
      options: {},
    });

    expect(updatedStream).toHaveBeenCalledWith(
      { systemPrompt: "Sample again.", messages: [] },
      expect.objectContaining({ reasoning: "high" }),
    );
    expect(runtime.snapshot()).toEqual(stateBeforeSample);
  });
});
