import type { AssistantMessage, Message, SystemMessage } from "@earendil-works/pi-ai";
import {
  agentSystemPrompt,
  modelSnapshot,
  type SessionProtocolNativeAgentConfig,
  type SessionProtocolPolicy,
  type SessionProtocolPrompt,
  type SessionProtocolSettingsSnapshot,
} from "../../protocol/session_protocol.js";
import {
  type AgentRunOptions,
  type AgentRuntime,
  type AgentState,
  type AgentTurnResult,
  createAgentSpec,
  type HistoryEntry,
} from "../agent/agent_runtime.js";
import { type AgentCapabilities, mainAgentCapabilities } from "../agent/capabilities.js";
import type { AgentEventSink } from "../agent/events.js";
import {
  createMemoryInboxStore,
  type InboxStore,
  NotificationInbox,
} from "../agent/notification_inbox.js";
import { Automations } from "../automations.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { OpenSubagentHistory } from "../history/recorder.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { ModelResolver } from "../models/catalog.js";
import type { AutoCompactDefaults } from "../session/auto_compaction_threshold.js";
import { AgentSupervisor } from "../subagents/agent_supervisor.js";
import type { SubagentStateStore } from "../subagents/state_store.js";
import type { ResolveSubagentPrompt, SubagentEvent } from "../subagents/types.js";
import { AgentJobRegistry } from "../tools/agent_jobs.js";
import { ToolCatalog } from "../tools/catalog.js";
import { codeEnvironment } from "../tools/code.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { scopeToolExecutionBackend } from "../tools/execution_backend.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Persona, ReasoningEffort } from "../types.js";
import type { UsageRecorder } from "../usage/logs.js";
import { resolveModelNotice } from "../utils/model_notices.js";
import { capturePolicy, captureSettings, personaFromConfig } from "./agent_config.js";
import { type ResolvedAgentModel, resolveAgentModel } from "./agent_model.js";
import { type CoreDeps, createDefaultCoreDeps } from "./deps.js";
import { type ModelSampleInput, sampleModel } from "./model_sampler.js";

import { composeEnvironment, composeMainPrompt } from "./session_prompt_composer.js";

export { personaFromConfig };

export type ChatRuntimePromptContext = {
  cwd: string;
  home: string;
  repoRoot?: string;
  repository?: string;
  platform: NodeJS.Platform;
  includeAgentContext: boolean;
  projectContextBlock?: string;
  skillsBlock?: string;
};

export type ChatRuntimeEnvironment = { now: () => number };

export type CreateChatRuntimeOptions = {
  sessionId: string;
  createdAt: number;
  persona: Persona;
  restored?: SessionProtocolNativeAgentConfig;
  autoCompactDefaults?: AutoCompactDefaults;
  /** Whether the main agent gets notifications and starts turns on its own for them. */
  notifications: boolean;
  inboxStore: InboxStore;
  automations: boolean;
  backend: ToolExecutionBackend;
  clientTools?: () => ReturnType<ToolRegistry["getEnabledTools"]>;
  modelResolver: ModelResolver;
  resolveSubagentPrompt?: ResolveSubagentPrompt;
  promptContext: ChatRuntimePromptContext;
  eventSink: AgentEventSink;
  subagentEventSink: (event: SubagentEvent) => void | Promise<void>;
  history: HistoryQuery;
  subagentStates: SubagentStateStore;
  openSubagentHistory: OpenSubagentHistory;
  mcp: McpManager;
  recordUsage?: UsageRecorder;
  config: SessionRuntimeSettings;
  deps?: CoreDeps;
};

export class ChatRuntime {
  readonly agent: AgentRuntime;
  readonly jobs = new AgentJobRegistry();
  readonly automations: Automations | undefined;
  readonly backgroundJobs = this.jobs.create();
  readonly supervisor: AgentSupervisor;
  /** Absent when the session has notifications turned off. */
  readonly notifications: NotificationInbox | undefined;
  private readonly userInterruptedSubagents = new Set<string>();
  private currentPersona: Persona;
  private readonly autoCompactDefaults: AutoCompactDefaults | undefined;
  private settings: SessionProtocolSettingsSnapshot;
  private prompt: SessionProtocolPrompt;
  private policy: SessionProtocolPolicy;
  private currentConfig: SessionRuntimeSettings;
  private readonly hostProviderConfig: Pick<SessionRuntimeSettings, "apiKeys" | "googleAiUltra">;
  private currentModelResolver: ModelResolver;
  private currentPromptContext: ChatRuntimePromptContext;
  private readonly sessionIdValue: string;
  private readonly createdAt: number;
  private readonly backend: ToolExecutionBackend;
  private readonly deps: CoreDeps;
  private resolvedModel: ResolvedAgentModel;
  private readonly clientTools?: CreateChatRuntimeOptions["clientTools"];
  private readonly resolveSubagentPrompt?: ResolveSubagentPrompt;
  readonly historyQuery: HistoryQuery;
  private currentMcp: McpManager;

  static create(options: CreateChatRuntimeOptions): ChatRuntime {
    return new ChatRuntime(options);
  }

  private constructor(options: CreateChatRuntimeOptions) {
    const { restored } = options;
    this.currentPersona = restored ? personaFromConfig(restored) : structuredClone(options.persona);
    if (
      restored &&
      options.persona.model.headers &&
      options.persona.model.id === restored.model.id &&
      options.persona.model.provider === restored.model.provider
    ) {
      this.currentPersona.model.headers = { ...options.persona.model.headers };
    }
    this.notifications =
      (restored?.settings.notifications ?? options.notifications)
        ? new NotificationInbox(options.inboxStore)
        : undefined;
    this.autoCompactDefaults = structuredClone(options.autoCompactDefaults);
    this.currentConfig = options.config;
    this.hostProviderConfig = structuredClone({
      apiKeys: options.config.apiKeys,
      googleAiUltra: options.config.googleAiUltra,
    });
    this.currentModelResolver = options.modelResolver;
    this.currentPromptContext = {
      ...options.promptContext,
      ...(restored && {
        cwd: restored.workingDirectory,
        includeAgentContext: restored.policy.includeAgentContext,
      }),
    };
    this.sessionIdValue = options.sessionId;
    this.createdAt = options.createdAt;
    this.backend = options.backend;
    this.deps = options.deps ?? createDefaultCoreDeps();
    this.resolvedModel = this.bindModel();
    this.clientTools = options.clientTools;
    this.resolveSubagentPrompt = options.resolveSubagentPrompt;
    this.historyQuery = options.history;
    this.currentMcp = options.mcp;
    this.policy = restored ? structuredClone(restored.policy) : this.capturePolicy();
    this.settings = restored ? structuredClone(restored.settings) : this.captureSettings(null);
    this.prompt = restored
      ? structuredClone(restored.prompt)
      : this.composePrompt(composeEnvironment(this.environmentArgs(this.mcp)));
    this.supervisor = new AgentSupervisor({
      mainAgentId: options.sessionId,
      onEvent: options.subagentEventSink,
      onCompletion: (state) => {
        const byUser = this.userInterruptedSubagents.delete(state.id);
        const status =
          byUser && state.run.status === "interrupted"
            ? "interrupted by the user"
            : state.run.status;
        this.notifications?.add(`subagent ${state.id} is idle (${status})`);
      },
      store: options.subagentStates,
      openHistory: options.openSubagentHistory,
      ...(options.recordUsage ? { recordUsage: options.recordUsage } : {}),
      deps: this.deps,
    });
    if (options.automations) {
      const { cwd, home } = this.promptContext;
      const backend = scopeToolExecutionBackend(this.backend, cwd);
      this.automations = new Automations({
        backend,
        cwd,
        home,
        sessionId: options.sessionId,
        inbox: this.notifications,
        packages: (run) => {
          const tools = this.toolOptions();
          return codeEnvironment({
            ...tools,
            backend,
            transcript: this.supervisor.scope(this.sessionId),
            agents: { ...tools, callerId: this.sessionId },
          }).packagesFor({ type: "automation", run });
        },
      });
    }
    this.agent = this.supervisor.createMainRuntime({
      agentId: options.sessionId,
      notifications: this.notifications,
      spec: this.createSpec(),
      bindTools: () => ToolCatalog.createSessionRegistry(this.toolOptions()),
      readState: () => options.subagentStates.read(options.sessionId),
      eventSink: async (event) => {
        await options.eventSink(event);
        options.subagentStates.observeMain?.(options.sessionId, event);
      },
      clock: this.deps.clock,
    });
  }

  get isTurnRunning(): boolean {
    return this.agent.status === "running";
  }

  get promptContext(): Readonly<ChatRuntimePromptContext> {
    return this.currentPromptContext;
  }

  get agentConfig(): SessionProtocolNativeAgentConfig {
    return structuredClone({
      runtime: "native",
      workingDirectory: this.promptContext.cwd,
      model: modelSnapshot(this.currentPersona.model),
      modelContextKey: this.agent.modelContextKey,
      settings: this.settings,
      policy: this.policy,
      prompt: this.prompt,
    });
  }

  get mcp(): McpManager {
    return this.currentMcp;
  }

  setMcp(manager: McpManager): void {
    this.currentMcp = manager;
  }

  get config(): SessionRuntimeSettings {
    return structuredClone({ ...this.currentConfig, ...this.hostProviderConfig });
  }

  get persona(): Persona {
    return this.currentPersona;
  }

  get sessionId(): string {
    return this.sessionIdValue;
  }

  get history(): readonly Message[] {
    return this.agent.history;
  }

  get rawHistory(): readonly Message[] {
    return this.agent.rawHistory;
  }

  get rawHistoryEntries(): readonly HistoryEntry[] {
    return this.agent.rawHistoryEntriesSnapshot;
  }

  get historyEntries(): readonly HistoryEntry[] {
    return this.agent.historyEntriesSnapshot;
  }

  async commitSystemMessage(content: SystemMessage["content"]): Promise<string> {
    return await this.agent.commitSystemMessage(content);
  }

  async commitUserText(
    text: string,
    options?: { historyEntryId?: string; clientKey?: string },
  ): Promise<string> {
    return await this.agent.commitUserText(text, options);
  }

  runTurn(options: AgentRunOptions = {}): Promise<AgentTurnResult> {
    return this.agent.runTurn(options);
  }

  interruptTurn(): boolean {
    return this.agent.interrupt();
  }

  dispose(): void {
    this.supervisor.dispose();
  }

  /** Interrupts a subagent for the user, so its completion notification can say so. */
  async interruptSubagent(id: string): Promise<boolean> {
    if (!this.supervisor.hasRuntime(id)) return false;
    if (this.supervisor.read(id).status === "idle") return true;
    this.userInterruptedSubagents.add(id);
    await this.supervisor.interrupt(id);
    return true;
  }

  async sample(input: ModelSampleInput): Promise<AssistantMessage> {
    return await sampleModel(
      {
        model: this.resolvedModel.model,
        streamOptions: this.resolvedModel.streamOptions,
      },
      input,
    );
  }

  compact(options: Parameters<AgentRuntime["compact"]>[0]) {
    return this.agent.compact(options);
  }

  snapshot(): AgentState {
    return this.agent.snapshot();
  }

  setRuntimeConfig(config: SessionRuntimeSettings, modelResolver: ModelResolver): void {
    this.currentConfig = config;
    this.currentModelResolver = modelResolver;
    this.refreshSpec();
  }

  restoreConfiguration(config: SessionProtocolNativeAgentConfig): void {
    this.currentPersona = personaFromConfig(config);
    const model = this.currentModelResolver(config.model.provider, config.model.id);
    if (model?.headers) this.currentPersona.model.headers = { ...model.headers };
    this.settings = structuredClone(config.settings);
    this.policy = structuredClone(config.policy);
    this.prompt = structuredClone(config.prompt);
    this.currentPromptContext = {
      ...this.currentPromptContext,
      cwd: config.workingDirectory,
      includeAgentContext: config.policy.includeAgentContext,
    };
    this.refreshSpec();
  }

  get autoCompactOverrideTokens(): number | null {
    return this.settings.autoCompactThresholdTokens;
  }

  private get resolvedAutoCompactThresholdTokens(): number | null {
    return this.autoCompactOverrideTokens ?? this.policy.defaultAutoCompactThresholdTokens;
  }

  private capturePolicy(): SessionProtocolPolicy {
    return capturePolicy(
      this.currentPersona,
      this.autoCompactDefaults?.thresholdTokens ??
        this.currentPersona.autoCompactThresholdTokens ??
        null,
      this.promptContext.includeAgentContext,
    );
  }

  private captureSettings(override: number | null): SessionProtocolSettingsSnapshot {
    return captureSettings(
      this.currentPersona,
      this.policy,
      override,
      this.notifications !== undefined,
    );
  }

  setAutoCompactThreshold(thresholdTokens: number | null): void {
    this.settings = this.captureSettings(thresholdTokens);
    this.refreshSpec();
  }

  setReasoning(reasoning: ReasoningEffort): void {
    this.currentPersona = {
      ...this.currentPersona,
      settings: { ...this.currentPersona.settings, reasoning },
    };
    this.settings = { ...this.settings, reasoning };
    this.refreshSpec();
  }

  setPersona(persona: Persona): void {
    const override =
      persona.id.toLowerCase() === this.currentPersona.id.toLowerCase()
        ? this.autoCompactOverrideTokens
        : null;
    this.currentPersona = structuredClone(persona);
    this.policy = this.capturePolicy();
    this.settings = this.captureSettings(override);
    this.prompt = this.composePrompt(this.prompt.environment);
    this.refreshSpec();
  }

  updatePromptContext(context: ChatRuntimePromptContext, mcp = this.mcp): void {
    this.currentPromptContext = { ...context };
    this.policy = { ...this.policy, includeAgentContext: context.includeAgentContext };
    this.prompt = { ...this.prompt, environment: composeEnvironment(this.environmentArgs(mcp)) };
    this.refreshSpec();
  }

  private bindModel(): ResolvedAgentModel {
    return resolveAgentModel(this.currentPersona, this.config, {
      deps: this.deps,
    });
  }

  private refreshSpec(): void {
    this.resolvedModel = this.bindModel();
    this.agent.updateSpec(this.createSpec());
  }

  private createSpec() {
    return createAgentSpec({
      ...this.resolvedModel,
      modelNotice: this.prompt.modelNotice,
      autoCompactThresholdTokens: this.resolvedAutoCompactThresholdTokens,
      systemPrompt: agentSystemPrompt(this.prompt),
      tools: ToolCatalog.createSessionRegistry(this.toolOptions()),
    });
  }

  restoreSubagents(
    saved: Parameters<AgentSupervisor["restore"]>[1],
    resolveRestoredModel: ModelResolver,
  ) {
    return this.supervisor.restore({ ...this.toolOptions(), callerId: this.sessionId }, saved, {
      notifyOnCompletion: this.capabilities.completionNotifications.available,
      resolveRestoredModel,
    });
  }

  private toolOptions() {
    return {
      backend: this.backend,
      cwd: this.promptContext.cwd,
      home: this.promptContext.home,
      config: this.config,
      persona: this.currentPersona,
      autoCompactThresholdTokens: this.autoCompactOverrideTokens,
      defaultAutoCompactThresholdTokens: this.policy.defaultAutoCompactThresholdTokens,
      parentPrompt: this.prompt,
      includeAgentContext: this.policy.includeAgentContext,
      modelResolver: (provider: string, id: string) => this.currentModelResolver(provider, id),
      supervisor: this.supervisor,
      automations: this.automations,
      notifications: this.notifications ?? new NotificationInbox(createMemoryInboxStore()),
      capabilities: this.capabilities,
      jobs: this.jobs,
      ...this.backgroundJobs,
      history: this.historyQuery,
      clientTools: this.clientTools,
      mcp: () => this.mcp,
      ...(this.resolveSubagentPrompt ? { resolveSubagentPrompt: this.resolveSubagentPrompt } : {}),
    };
  }

  private get capabilities(): AgentCapabilities {
    return mainAgentCapabilities({
      notifications: this.notifications !== undefined,
      config: this.config,
    });
  }

  private environmentArgs(mcp: McpManager) {
    return {
      ...this.promptContext,
      sessionId: this.sessionIdValue,
      sessionStartedAt: new Date(this.createdAt).toISOString(),
      mcpServers: mcp.listServers(),
    };
  }

  private composePrompt(environment: string): SessionProtocolPrompt {
    return composeMainPrompt(
      {
        persona: this.currentPersona,
        capabilities: this.capabilities,
        modelNotice: resolveModelNotice(this.config, this.currentPersona.model),
      },
      environment,
    );
  }
}
