import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createMemoryInboxStore } from "../dist/core/agent/notification_inbox.js";
import { McpManager } from "../dist/core/mcp/manager.js";
import { resolveModel } from "../dist/core/models/catalog.js";
import { personas } from "../dist/core/personas.js";
import { ChatRuntime } from "../dist/core/runtime/chat_runtime.js";
import { createDefaultCoreDeps } from "../dist/core/runtime/deps.js";
import { createMemorySubagentStateStore } from "../dist/core/subagents/state_store.js";
import { ToolCatalog } from "../dist/core/tools/catalog.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { ModelRuntime } from "../dist/core/utils/model_stream.js";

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
    subagentStates: createMemorySubagentStateStore(),
    inboxStore: createMemoryInboxStore(),
    sessionId: "session-1",
    createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
    persona: createPersona(),
    notifications: true,
    automations: true,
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
  it("keeps captured instructions and policy through reopen, reasoning changes and rollback", () => {
    const model = { ...resolveModel("openai", "gpt-5.4"), headers: { authorization: "private" } };
    const first = createRuntime({
      persona: createPersona({
        model,
        settings: { reasoning: "low", serviceTier: "priority", interleavedThinking: false },
        autoCompactThresholdTokens: 70000,
      }),
      promptContext: createPromptContext({ projectContextBlock: "captured instructions" }),
      config: { modelSystemNotices: { "openai/gpt-5.4": "captured notice" } },
    });
    first.setAutoCompactThreshold(60000);
    const config = first.agentConfig;
    const systemPrompt = first.agent.spec.systemPrompt;
    first.dispose();
    expect(config.model).not.toHaveProperty("headers");
    const restored = createRuntime({
      restored: { ...config, windows: [{ entries: [] }], id: "session-1" },
      persona: createPersona({ id: "another", systemPrompt: "different persona" }),
      autoCompactDefaults: { thresholdTokens: 40000 },
      promptContext: createPromptContext({ projectContextBlock: "changed instructions" }),
      config: { modelSystemNotices: { "openai/gpt-5.4": "new notice" } },
    });
    try {
      expect(restored.agentConfig).toEqual(config);
      restored.setReasoning("high");
      expect(restored.agentConfig).toEqual({
        ...config,
        settings: { ...config.settings, reasoning: "high" },
      });
      expect(restored.agent.spec.systemPrompt).toBe(systemPrompt);
      expect(restored.agent.spec.modelNotice).toBe("captured notice");
      restored.setAutoCompactThreshold(null);
      expect(restored.agent.spec.autoCompactThresholdTokens).toBe(70000);
      restored.setPersona(createPersona({ id: "different" }));
      restored.restoreConfiguration(config);
      expect(restored.agentConfig).toEqual(config);
    } finally {
      restored.dispose();
    }
  });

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
          emitActivity: async () => {},
        },
      );
      expect(
        spawn.mock.calls[0][0].runtimeConfig.settings.effectiveAutoCompactThresholdTokens,
      ).toBe(Math.min(120000, runtime.persona.model.contextWindow - 16384));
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
