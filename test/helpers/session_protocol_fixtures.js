import {
  applySessionBatch,
  createInitialSessionBatch,
} from "../../dist/protocol/session_protocol.js";

const model = {
  id: "gpt-5.5",
  name: "GPT 5.5",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 32000,
};

export function createProtocolConfig(overrides = {}) {
  const selectedModel = { ...model, ...overrides.model };
  return {
    runtime: "native",
    workingDirectory: overrides.workingDirectory ?? "/repo",
    model: selectedModel,
    modelContextKey: overrides.modelContextKey ?? "fixture-context",
    settings: {
      autoCompactThresholdTokens: null,
      effectiveAutoCompactThresholdTokens: selectedModel.contextWindow - 16_384,
      personaId: "persona-1",
      reasoning: "none",
      notifications: true,
      ...overrides.settings,
    },
    prompt: {
      identity: "",
      shared: "system prompt",
      environment: "<environment></environment>",
      agent: "",
      ...overrides.prompt,
    },
    policy: {
      personaSource: "builtin",
      personaLabel: "Persona 1",
      subagentLaunchModels: [],
      defaultAutoCompactThresholdTokens: null,
      includeAgentContext: true,
      ...overrides.policy,
    },
  };
}

export function createProtocolCatalog(overrides = {}) {
  return {
    personas: [
      { id: "persona-1", label: "Persona 1", source: "builtin", subagentLaunchModels: [] },
    ],
    prompts: [{ id: "prompt-1", label: "Prompt 1" }],
    skills: [],
    mcp: { status: "available", servers: [] },
    speechVocabulary: [],
    ...overrides,
  };
}

export function createProtocolSession(overrides = {}) {
  const header = {
    sessionId: overrides.sessionId ?? "session-1",
    executionEnvironment: overrides.executionEnvironment ?? {
      kind: "local",
      cwd: "/repo",
      home: "/home/user",
    },
  };
  const batch = createInitialSessionBatch({
    sessionId: header.sessionId,
    automationsEnabled: overrides.automationsEnabled ?? true,
    timestamp: overrides.createdAt ?? 0,
    attributes: overrides.attributes ?? { source: "test" },
    catalog: createProtocolCatalog(overrides.catalog),
    config:
      overrides.config ??
      createProtocolConfig({
        workingDirectory: header.executionEnvironment.cwd,
        ...overrides,
      }),
  });
  return { header, batch, snapshot: applySessionBatch(header, batch) };
}

export function createProtocolSnapshot(overrides = {}) {
  const { snapshot } = createProtocolSession(overrides);
  const agent = snapshot.agents[snapshot.sessionId];
  const windows = overrides.windows ?? [{ entries: overrides.historyEntries ?? [] }];
  const entries = windows.flatMap((window) => window.entries);
  const lifecycle = overrides.lifecycle ?? "idle";
  const idleReason = overrides.idleReason ?? null;
  const execution =
    lifecycle === "running" || idleReason
      ? {
          revision: 1,
          startedAt: snapshot.createdAt,
          interruptRequested: false,
          ...(idleReason ? { finishedAt: snapshot.createdAt } : {}),
        }
      : undefined;
  const items =
    overrides.timeline ??
    [...entries, ...(overrides.draft ? [overrides.draft] : [])]
      .filter((entry) => entry.message.role === "assistant" || entry.message.role === "user")
      .map((entry) => ({
        type: "message",
        id: `message:${entry.id}`,
        messageId: entry.id,
        createdAt: entry.message.timestamp,
      }));
  Object.assign(agent, {
    lifecycle,
    idleReason,
    ...(execution ? { execution } : {}),
    windows,
    timeline: Array.isArray(items)
      ? {
          sequence: items.length,
          items: items.map((item, index) => ({ createdAt: 0, sequence: index + 1, ...item })),
        }
      : items,
  });
  for (const key of [
    "execution",
    "pendingUserMessages",
    "draft",
    "pendingCalls",
    "usage",
    "usageCheckpoint",
    "tools",
    "operations",
    "facets",
  ]) {
    if (key in overrides) agent[key] = overrides[key];
  }
  Object.assign(snapshot.agents, overrides.agents);
  for (const key of ["revision", "costTotal", "clientKeys", "unavailable"]) {
    if (key in overrides) snapshot[key] = overrides[key];
  }
  return snapshot;
}

export function createProtocolExecResult(overrides = {}) {
  const { command: _command, ...resultOverrides } = overrides;
  const output = resultOverrides.output ?? "/repo\n";
  const stdout = resultOverrides.stdout ?? output;
  const stderr = resultOverrides.stderr ?? "";
  return {
    output,
    stdout,
    stderr,
    exitCode: 0,
    truncated: false,
    timedOut: false,
    aborted: false,
    closeSignal: null,
    ...resultOverrides,
  };
}

export function createProtocolImage(overrides = {}) {
  return {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMQMgkTMgljgFAAEA4CcV2GZ44AAAAASUVORK5CYII=",
    ...overrides,
  };
}
