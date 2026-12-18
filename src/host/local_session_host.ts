import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import type { AgentStateRecovery, AgentTurnResult } from "../core/agent/agent_runtime.js";
import type { AgentEvent } from "../core/agent/events.js";
import { parsePrompt } from "../core/config/content_loader.js";
import type { SessionConfig } from "../core/config/index.js";
import type { SessionRuntimeConfigResult } from "../core/config/runtime.js";
import { AgentHistoryRecorder } from "../core/history/agent_history_recorder.js";
import type { HistoryManager } from "../core/history/history_manager.js";
import { HistoryRecorder } from "../core/history/recorder.js";
import type { HistoryRemoteTarget } from "../core/history/types.js";
import { McpManager } from "../core/mcp/manager.js";
import type { LoadedModelResolver } from "../core/models/catalog.js";
import { PersonaSelectionError, resolvePersonaSelection } from "../core/persona_selection.js";
import { ChatRuntime, type ChatRuntimeEnvironment } from "../core/runtime/chat_runtime.js";
import type { CoreDeps } from "../core/runtime/deps.js";
import { createRuntimePromptContext } from "../core/runtime/runtime_bootstrap.js";
import {
  type AutoCompactDefaults,
  getEffectiveAutoCompactThresholdTokens,
} from "../core/session/auto_compaction_threshold.js";
import type { SubagentStateStore } from "../core/subagents/state_store.js";
import type { SubagentEvent } from "../core/subagents/types.js";
import type { ToolActivity } from "../core/tools/activity.js";
import { MAX_COMMAND_CAPTURE_BYTES } from "../core/tools/execution_backend.js";
import { buildToolRunPresentation, TOOL_UI_FACET_VERSION } from "../core/tools/presentation.js";
import type { Persona, ReasoningEffort } from "../core/types.js";
import {
  appendUsageLogEntry,
  getUsageCostTotal,
  getUsageTotals,
  type UsageRecorder,
} from "../core/usage/logs.js";
import {
  filterProjectPathAutocompleteEntries,
  loadProjectPathAutocompleteEntriesWithBackend,
} from "../core/utils/project_files.js";
import type {
  ExecutionEnvironment,
  ExecutionEnvironmentResolver,
  ExecutionRuntimeContext,
} from "../execution/execution_environment.js";
import type {
  SessionProtocolAgentRun,
  SessionProtocolAutocompletePathsParams,
  SessionProtocolAutocompletePathsResult,
  SessionProtocolCancelPendingMessagesResult,
  SessionProtocolChange,
  SessionProtocolClientToolPresentation,
  SessionProtocolClientToolResult,
  SessionProtocolCompactResult,
  SessionProtocolContentCatalogSnapshot,
  SessionProtocolCreateParams,
  SessionProtocolDeltaCause,
  SessionProtocolDeltaMessage,
  SessionProtocolDraftAssistantMessage,
  SessionProtocolEphemeralCloseResult,
  SessionProtocolEphemeralCreateParams,
  SessionProtocolEphemeralCreateResult,
  SessionProtocolEphemeralMessage,
  SessionProtocolEphemeralSubmitParams,
  SessionProtocolEphemeralSubmitResult,
  SessionProtocolExecParams,
  SessionProtocolExecResult,
  SessionProtocolFacet,
  SessionProtocolIdleReason,
  SessionProtocolInterruptResult,
  SessionProtocolInterruptSubagentResult,
  SessionProtocolMessage,
  SessionProtocolModelSnapshot,
  SessionProtocolOperation,
  SessionProtocolPendingUserMessage,
  SessionProtocolPersonaOverrides,
  SessionProtocolPersonaSnapshot,
  SessionProtocolReloadResult,
  SessionProtocolResolvePromptParams,
  SessionProtocolResolvePromptResult,
  SessionProtocolSampleParams,
  SessionProtocolSampleResult,
  SessionProtocolSendParams,
  SessionProtocolSendResult,
  SessionProtocolSessionSummary,
  SessionProtocolSettingsUpdateResult,
  SessionProtocolSnapshot,
  SessionProtocolSubagentActivitiesChange,
  SessionProtocolSubagentActivitiesMessage,
  SessionProtocolSubagentActivitiesState,
  SessionProtocolTimelineItem,
  SessionProtocolTimelineNotice,
  SessionProtocolToolRun,
} from "../protocol/session_protocol.js";
import {
  applySessionProtocolDelta,
  createSessionProtocolDeltaMessage,
  createSessionProtocolEphemeralMessage,
  createSessionProtocolSubagentActivitiesMessage,
  parseAutoCompactThresholdTokens,
  parseSessionAttributes,
  projectSessionProtocolNoticePresentation,
  projectSessionProtocolSubagentActivity,
  SESSION_PROTOCOL_MAX_RETENTION_MS,
  SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES,
} from "../protocol/session_protocol.js";
import type { SessionStore } from "../store/session_store.js";
import { storedMessage } from "../store/session_store.js";
import { ClientToolBroker } from "./client_tool_broker.js";
import {
  createExecutionEnvironmentSubagentPromptResolver,
  resolveDirectoryPromptContext,
} from "./execution_runtime.js";
import { HostedEphemeralAgentSession } from "./hosted_ephemeral_agent_session.js";
import { promptReferences, type SessionBootstrap } from "./session_bootstrap.js";
import {
  readAgent,
  recoverToolCalls,
  sessionTranscript,
  workerChanges,
} from "./session_conversation.js";
import {
  SessionBusyError,
  SessionExecBusyError,
  SessionRetryUnavailableError,
  SessionRuntimeNotLoadedError,
  type TauHostedSession,
  type TauSessionHost,
} from "./session_host.js";

const PATH_AUTOCOMPLETE_CACHE_TTL_MS = 5_000;
const HISTORY_UNAVAILABLE_NOTICE_ID = "notice-history-unavailable";

export type LocalSessionResolvedBootstrap = SessionBootstrap & { selectionError?: string };

export type LocalSessionBootstrapResolver = (args: {
  cwd: string;
  runtime: SessionRuntimeConfigResult;
  recovering: boolean;
  recoveredPersona?: Persona;
}) => LocalSessionResolvedBootstrap;

export type LocalSessionHostSessionOptions = {
  autoCompactDefaults?: AutoCompactDefaults;
  executionEnvironmentResolver: ExecutionEnvironmentResolver;
  includeAgentContext: boolean;
  environment: ChatRuntimeEnvironment;
  getModelResolver: () => LoadedModelResolver;
  recordUsage?: UsageRecorder;
  deps?: CoreDeps;
} & (
  | {
      defaultBootstrap: LocalSessionResolvedBootstrap;
      resolveSessionBootstrap?: LocalSessionBootstrapResolver;
    }
  | {
      defaultBootstrap?: LocalSessionResolvedBootstrap;
      resolveSessionBootstrap: LocalSessionBootstrapResolver;
    }
);

export type LocalSessionHostOptions = LocalSessionHostSessionOptions & {
  store: SessionStore;
  history: HistoryManager;
  historyRemote?: HistoryRemoteTarget;
  onShutdown?: () => Promise<void>;
};

export type LocalHostedSession = TauHostedSession & {
  runtime: ChatRuntime;
};

export class LocalSessionHost implements TauSessionHost {
  private readonly sessions = new Set<LocalHostedSessionHandle>();
  private readonly sessionReferences = new Map<LocalHostedSessionHandle, number>();
  private readonly sessionEvictions = new Map<LocalHostedSessionHandle, Promise<void>>();
  private readonly disposalFailures = new Map<string, unknown>();
  private readonly retention = new Map<
    LocalHostedSessionHandle,
    { until: number; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly sessionRecoveryPromises = new Map<
    string,
    Promise<LocalHostedSessionHandle | undefined>
  >();
  private readonly store: SessionStore;
  private readonly sessionLeases = new Map<
    string,
    { release: () => Promise<void>; references: number; settlement?: Promise<void> }
  >();
  private readonly history: HistoryManager;
  private readonly historyRemote?: HistoryRemoteTarget;
  private readonly onShutdown?: () => Promise<void>;
  private readonly clientToolBroker = new ClientToolBroker();
  private readonly sessionOptions: LocalSessionHostSessionOptions;
  private shutdownPromise?: Promise<void>;
  private shuttingDown = false;

  constructor(options: LocalSessionHostOptions) {
    const { store, history, historyRemote, onShutdown, ...sessionOptions } = options;
    this.store = store;
    this.history = history;
    this.historyRemote = historyRemote;
    if (historyRemote) history.scheduleReplication(historyRemote);
    this.onShutdown = onShutdown;
    this.sessionOptions = sessionOptions;
  }

  registerClientTools(options: Parameters<NonNullable<TauSessionHost["registerClientTools"]>>[0]) {
    return this.clientToolBroker.registerClient(options);
  }

  async acknowledgeClientToolCall(
    sessionId: string,
    callId: string,
    presentation?: SessionProtocolClientToolPresentation,
  ): Promise<boolean> {
    return await this.clientToolBroker.ack(sessionId, callId, presentation);
  }

  completeClientToolCall(
    sessionId: string,
    callId: string,
    result: SessionProtocolClientToolResult,
  ): boolean {
    return this.clientToolBroker.result(sessionId, callId, result);
  }

  async createSession(input: SessionProtocolCreateParams): Promise<LocalHostedSession> {
    this.assertHostActive();
    parseAutoCompactThresholdTokens(input.autoCompactThresholdTokens ?? null);
    const executionEnvironment = await this.sessionOptions.executionEnvironmentResolver.resolve(
      input.executionEnvironment,
    );
    if (this.shuttingDown) {
      await executionEnvironment.dispose();
      throw new Error("local session host is shut down");
    }

    let hostedSession: LocalHostedSessionHandle;
    const sessionId = randomUUID();
    let lease: SessionLease | undefined;
    try {
      lease = await this.acquireSessionLease(sessionId);
      hostedSession = await this.createLocalSessionHandle(
        sessionId,
        lease,
        executionEnvironment,
        undefined,
        input,
      );
    } catch (error) {
      await lease?.release();
      if (!this.sessionsHasExecutionEnvironment(executionEnvironment)) {
        await executionEnvironment.dispose();
      }
      throw error;
    }

    if (this.shuttingDown) {
      await hostedSession.dispose();
      this.sessions.delete(hostedSession);
      throw new Error("local session host is shut down");
    }

    return this.retainSession(hostedSession);
  }

  private async createRecoveredSession(
    snapshot: SessionProtocolSnapshot,
    executionEnvironment: ExecutionEnvironment,
    lease: SessionLease,
  ): Promise<LocalHostedSessionHandle> {
    let hostedSession: LocalHostedSessionHandle | undefined;
    try {
      hostedSession = await this.createLocalSessionHandle(
        snapshot.sessionId,
        lease,
        executionEnvironment,
        snapshot,
      );
      await hostedSession.reconcileRecoveredState();
      return hostedSession;
    } catch (error) {
      if (hostedSession) {
        await hostedSession.dispose();
      } else {
        await this.disposeRecoveredEnvironment(snapshot.sessionId, executionEnvironment);
      }
      throw error;
    }
  }

  private async disposeRecoveredEnvironment(
    sessionId: string,
    executionEnvironment: ExecutionEnvironment,
  ): Promise<void> {
    try {
      await executionEnvironment.dispose();
    } catch (error) {
      this.disposalFailures.set(sessionId, error);
      throw error;
    }
  }

  private async createLocalSessionHandle(
    sessionId: string,
    lease: SessionLease,
    executionEnvironment: ExecutionEnvironment,
    committedSnapshot?: SessionProtocolSnapshot,
    createParams?: SessionProtocolCreateParams,
  ): Promise<LocalHostedSessionHandle> {
    const runtimeContext = await executionEnvironment.inspectSession({
      includeAgentContext: this.sessionOptions.includeAgentContext,
      modelResolver: this.sessionOptions.getModelResolver(),
    });
    const cwd = executionEnvironment.snapshot().cwd;
    if (createParams) {
      createParams = {
        ...createParams,
        attributes: parseSessionAttributes({
          ...createParams.attributes,
          machine: runtimeContext.machine,
          cwd,
        }),
      };
    }
    const resolver = this.sessionOptions.resolveSessionBootstrap;
    const bootstrap = resolver
      ? cloneResolvedBootstrap(
          resolver({
            cwd,
            runtime: runtimeContext.runtime,
            recovering: committedSnapshot !== undefined,
            ...(committedSnapshot && !runtimeContext.runtime.personas.length
              ? { recoveredPersona: unavailablePersona(committedSnapshot) }
              : {}),
          }),
        )
      : this.defaultSessionBootstrap();
    if (committedSnapshot) {
      Object.assign(
        bootstrap,
        restoreSelection(
          committedSnapshot,
          bootstrap.personas,
          runtimeContext.runtime.bootstrap.modelResolver,
        ),
      );
    } else if (createParams) {
      this.applyCreateParamsToBootstrap(bootstrap, createParams);
    }
    const mcp = new McpManager(
      executionEnvironment.snapshot().kind === "local" ? bootstrap.config.mcpServers : {},
    );
    const mcpState: SessionProtocolContentCatalogSnapshot["mcp"] =
      executionEnvironment.snapshot().kind === "local"
        ? {
            status: "available",
            servers: mcp
              .listServers()
              .map(({ name }) => name)
              .sort(),
          }
        : { status: "unavailable", reason: "remote-execution" };
    const catalog = createContentCatalogSnapshot(bootstrap, mcpState);
    return this.createLocalSessionHandleFromRuntimeContext(
      sessionId,
      lease,
      executionEnvironment,
      runtimeContext,
      bootstrap,
      catalog,
      mcp,
      committedSnapshot,
      createParams,
    );
  }

  private async createLocalSessionHandleFromRuntimeContext(
    sessionId: string,
    lease: SessionLease,
    executionEnvironment: ExecutionEnvironment,
    runtimeContext: ExecutionRuntimeContext,
    bootstrap: LocalSessionResolvedBootstrap,
    catalog: SessionProtocolContentCatalogSnapshot,
    mcp: McpManager,
    committedSnapshot?: SessionProtocolSnapshot,
    createParams?: SessionProtocolCreateParams,
  ): Promise<LocalHostedSessionHandle> {
    let hostedSession: LocalHostedSessionHandle;
    const createdAt = committedSnapshot?.createdAt ?? this.sessionOptions.environment.now();
    const attributes = committedSnapshot?.attributes ?? createParams?.attributes;
    if (!attributes) {
      throw new Error("session attributes are required");
    }
    const resolveSubagentPrompt = createExecutionEnvironmentSubagentPromptResolver({
      sessionId,
      executionEnvironment,
      includeAgentContext: this.sessionOptions.includeAgentContext,
      sessionStartedAt: createdAt,
      mcpServers: mcp.listServers(),
    });
    const runtime = ChatRuntime.create({
      sessionId,
      createdAt,
      persona: bootstrap.persona,
      autoCompactDefaults: this.sessionOptions.autoCompactDefaults,
      notifications:
        committedSnapshot?.settings.notifications ?? createParams?.notifications ?? true,
      backend: executionEnvironment.getToolExecutionBackend(),
      clientTools: () => this.clientToolBroker.getToolDefinitions(sessionId),
      modelResolver: bootstrap.modelResolver,
      resolveSubagentPrompt,
      promptContext: createRuntimePromptContext(
        runtimeContext.promptBootstrap,
        bootstrap.discoveredSkills,
      ),
      eventSink: async (event) => await hostedSession.enqueueRuntimeEvent(event),
      subagentEventSink: async (event) => await hostedSession.recordSubagentEvent(event),
      history: this.history.query(this.historyRemote),
      subagentStates: {
        transcript: (id) => hostedSession.transcript(id),
        read: async (id) => hostedSession.readAgent(id),
        save: (id, state, through) => hostedSession.saveWorker(id, state, through),
      },
      openSubagentHistory: (child) => {
        const recorder = new HistoryRecorder(
          this.history.openSession(
            {
              sessionId: child.sessionId,
              parentSessionId: child.parentSessionId,
              attributes: { ...attributes, cwd: child.workingDirectory },
              createdAt: child.createdAt,
            },
            this.historyRemote,
          ),
        );
        return async (event) => {
          const failure = recorder.record(event);
          if (failure) await hostedSession.recordSubagentHistoryFailure(failure);
        };
      },
      mcp,
      config: bootstrap.config,
      recordUsage: this.sessionOptions.recordUsage,
      deps: this.sessionOptions.deps,
    });

    runtime.setAutoCompactThreshold(
      committedSnapshot
        ? committedSnapshot.settings.autoCompactThresholdTokens
        : createParams?.autoCompactThresholdTokens !== undefined
          ? createParams.autoCompactThresholdTokens
          : (bootstrap.initialAutoCompactThresholdTokens ?? null),
    );

    const historyWriter = this.history.openSession(
      { sessionId, attributes, createdAt },
      this.historyRemote,
    );
    hostedSession = new LocalHostedSessionHandle(
      runtime,
      catalog,
      mcp,
      bootstrap,
      this.sessionOptions.getModelResolver,
      this.sessionOptions.includeAgentContext,
      executionEnvironment,
      this.store,
      new AgentHistoryRecorder(historyWriter),
      attributes,
      createdAt,
      committedSnapshot,
      this.sessionOptions.recordUsage ?? appendUsageLogEntry,
      lease,
      (session, error) => {
        if (error) this.disposalFailures.set(session.sessionId, error);
        this.sessions.delete(session);
        this.sessionReferences.delete(session);
      },
    );
    this.sessions.add(hostedSession);
    return hostedSession;
  }

  private async acquireSessionLease(sessionId: string): Promise<SessionLease> {
    let lease = this.sessionLeases.get(sessionId);
    if (lease?.settlement) {
      await lease.settlement;
      lease = undefined;
    }
    if (lease) {
      lease.references += 1;
    } else {
      lease = { release: await this.store.acquireSession(sessionId), references: 1 };
      this.sessionLeases.set(sessionId, lease);
    }
    const owned = lease;
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        if (--owned.references > 0) return;
        owned.settlement = (async () => {
          await this.history.settleSession(sessionId);
          await owned.release();
          this.sessionLeases.delete(sessionId);
        })();
        await owned.settlement;
      },
    };
  }

  private applyCreateParamsToBootstrap(
    bootstrap: LocalSessionResolvedBootstrap,
    createParams: SessionProtocolCreateParams,
  ): void {
    if (createParams.personaId !== undefined) {
      const requested = createParams.personaId.toLowerCase();
      const persona = bootstrap.personas.find(
        (candidate) => candidate.id.toLowerCase() === requested,
      );
      if (!persona) {
        throw new Error(`unknown persona '${createParams.personaId}'`);
      }
      bootstrap.persona = clonePersona(persona);
    }

    if (createParams.reasoning !== undefined) {
      bootstrap.persona.settings.reasoning = createParams.reasoning;
    }
  }

  private defaultSessionBootstrap(): LocalSessionResolvedBootstrap {
    const bootstrap = this.sessionOptions.defaultBootstrap;
    if (!bootstrap) {
      throw new Error("local session host has no default session bootstrap");
    }
    return cloneResolvedBootstrap(bootstrap);
  }

  async observeSession(sessionId: string): Promise<LocalHostedSession | undefined> {
    this.assertHostActive();
    const liveSession = this.findLiveSession(sessionId);
    if (liveSession) {
      return this.retainSession(liveSession);
    }

    const existingRecovery = this.sessionRecoveryPromises.get(sessionId);
    if (existingRecovery) {
      const recovered = await existingRecovery;
      return recovered ? this.retainSession(recovered) : undefined;
    }

    const recovery = this.recoverSession(sessionId);
    this.sessionRecoveryPromises.set(sessionId, recovery);
    try {
      const recovered = await recovery;
      return recovered ? this.retainSession(recovered) : undefined;
    } finally {
      if (this.sessionRecoveryPromises.get(sessionId) === recovery) {
        this.sessionRecoveryPromises.delete(sessionId);
      }
    }
  }

  private async recoverSession(sessionId: string): Promise<LocalHostedSessionHandle | undefined> {
    await Promise.all(
      [...this.sessionEvictions]
        .filter(([session]) => session.sessionId === sessionId)
        .map(([, eviction]) => eviction),
    );
    await this.refreshStore();
    if (this.shuttingDown) {
      return undefined;
    }

    const liveSession = this.findLiveSession(sessionId);
    if (liveSession) {
      return liveSession;
    }

    const lease = await this.acquireSessionLease(sessionId);
    try {
      const snapshot = await this.store.loadSession(sessionId);
      if (!snapshot || !this.canRestoreSnapshot(snapshot)) {
        await lease.release();
        return undefined;
      }

      const executionEnvironment = await this.sessionOptions.executionEnvironmentResolver.restore(
        snapshot.executionEnvironment,
      );

      if (this.shuttingDown) {
        await this.disposeRecoveredEnvironment(sessionId, executionEnvironment);
        await lease.release();
        return undefined;
      }

      const restoredLiveSession = this.findLiveSession(sessionId);
      if (restoredLiveSession) {
        await this.disposeRecoveredEnvironment(sessionId, executionEnvironment);
        await lease.release();
        return restoredLiveSession;
      }

      return await this.createRecoveredSession(snapshot, executionEnvironment, lease);
    } catch (error) {
      await lease.release();
      throw error;
    }
  }

  private canRestoreSnapshot(
    snapshot: Pick<SessionProtocolSnapshot, "executionEnvironment">,
  ): boolean {
    return this.sessionOptions.executionEnvironmentResolver.canRestore(
      snapshot.executionEnvironment,
    );
  }

  private findLiveSession(sessionId: string): LocalHostedSessionHandle | undefined {
    for (const session of this.sessions) {
      if (session.sessionId === sessionId) {
        return session;
      }
    }
    return undefined;
  }

  private retainSession(session: LocalHostedSessionHandle): LocalHostedSessionHandle {
    this.sessionReferences.set(session, (this.sessionReferences.get(session) ?? 0) + 1);
    return session;
  }

  releaseSession(session: TauHostedSession): void {
    const hostedSession = [...this.sessions].find((candidate) => candidate === session);
    if (!hostedSession) return;

    const references = this.sessionReferences.get(hostedSession);
    if (references === undefined) return;
    if (references > 1) {
      this.sessionReferences.set(hostedSession, references - 1);
      return;
    }

    this.sessionReferences.delete(hostedSession);
    this.scheduleEviction(hostedSession);
  }

  setRetention(sessionId: string, durationMs: number | null): { retainedUntil: number | null } {
    this.assertHostActive();
    if (
      durationMs !== null &&
      (!Number.isInteger(durationMs) ||
        durationMs < 1 ||
        durationMs > SESSION_PROTOCOL_MAX_RETENTION_MS)
    ) {
      throw new Error("invalid retention duration");
    }
    const session = this.findLiveSession(sessionId);
    if (!session) {
      if (durationMs === null) return { retainedUntil: null };
      throw new SessionRuntimeNotLoadedError("session runtime is not loaded");
    }
    const previous = this.retention.get(session);
    if (previous) clearTimeout(previous.timer);
    this.retention.delete(session);
    if (durationMs === null) {
      this.scheduleEviction(session);
      return { retainedUntil: null };
    }
    const until = Date.now() + durationMs;
    const timer = setTimeout(() => {
      this.retention.delete(session);
      this.scheduleEviction(session);
    }, durationMs);
    timer.unref();
    this.retention.set(session, { until, timer });
    return { retainedUntil: until };
  }

  async collectSession(sessionId: string): Promise<{ disposed: boolean }> {
    this.assertHostActive();
    if (this.sessionRecoveryPromises.has(sessionId)) return { disposed: false };
    const session = this.findLiveSession(sessionId);
    if (session) {
      if (this.isHeld(session) || session.hasActiveWork) return { disposed: false };
      this.scheduleEviction(session);
    }
    while (true) {
      const evictions = [...this.sessionEvictions]
        .filter(([candidate]) => candidate.sessionId === sessionId)
        .map(([, promise]) => promise);
      if (evictions.length === 0) break;
      await Promise.all(evictions);
    }
    if (this.disposalFailures.has(sessionId)) throw this.disposalFailures.get(sessionId);
    return {
      disposed: !this.findLiveSession(sessionId) && !this.sessionRecoveryPromises.has(sessionId),
    };
  }

  private isHeld(session: LocalHostedSessionHandle): boolean {
    return (
      (this.sessionReferences.get(session) ?? 0) > 0 ||
      (this.retention.get(session)?.until ?? 0) > Date.now()
    );
  }

  private scheduleEviction(session: LocalHostedSessionHandle): void {
    if (this.sessionEvictions.has(session) || this.isHeld(session) || this.shuttingDown) return;
    const eviction = this.evictReleasedSession(session);
    this.sessionEvictions.set(session, eviction);
    void eviction.then(
      () => {
        this.sessionEvictions.delete(session);
        if (this.sessions.has(session) && !session.isDisposed) this.scheduleEviction(session);
      },
      () => this.sessionEvictions.delete(session),
    );
  }

  private async evictReleasedSession(session: LocalHostedSessionHandle): Promise<void> {
    while (true) {
      await session.runtime.jobs.waitForIdle();
      await session.runtime.supervisor.waitForIdle();
      await session.waitForActiveWork().catch(() => undefined);
      if (this.shuttingDown || session.isDisposed || this.isHeld(session)) return;
      if (session.hasActiveWork) continue;

      await session.snapshot();
      if (this.shuttingDown || session.isDisposed || this.isHeld(session)) return;
      if (!session.hasActiveWork) break;
    }

    this.sessions.delete(session);
    this.sessionReferences.delete(session);
    const retention = this.retention.get(session);
    if (retention) clearTimeout(retention.timer);
    this.retention.delete(session);
    await session.dispose();
  }

  async listSessions(): Promise<SessionProtocolSessionSummary[]> {
    this.assertHostActive();
    await this.refreshStore();
    const snapshots = await this.store.listSessionHeaders();
    return snapshots
      .filter((snapshot) => this.canRestoreSnapshot(snapshot))
      .map((snapshot) => ({
        sessionId: snapshot.sessionId,
        lifecycle: this.findLiveSession(snapshot.sessionId) ? snapshot.lifecycle : "idle",
      }));
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return await this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.shutdownPromise = this.shutdownNow();
    return await this.shutdownPromise;
  }

  private async shutdownNow(): Promise<void> {
    for (const hold of this.retention.values()) clearTimeout(hold.timer);
    this.retention.clear();
    const errors: unknown[] = [];
    const resourceShutdown = this.onShutdown
      ? Promise.resolve()
          .then(this.onShutdown)
          .catch((error) => {
            errors.push(error);
          })
      : undefined;

    const recoveryResults = await Promise.allSettled(this.sessionRecoveryPromises.values());
    for (const result of recoveryResults) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }

    for (const session of this.sessions) {
      session.interruptActiveWork();
    }

    const settlementResults = await Promise.allSettled(
      [...this.sessions].map((session) => session.waitForActiveWork()),
    );
    for (const result of settlementResults) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }

    for (const session of this.sessions) {
      try {
        await session.snapshot();
      } catch (error) {
        errors.push(error);
      }

      try {
        await session.dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    this.sessions.clear();
    this.sessionReferences.clear();

    const evictionResults = await Promise.allSettled(this.sessionEvictions.values());
    for (const result of evictionResults) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }
    this.sessionEvictions.clear();
    errors.push(...this.disposalFailures.values());

    try {
      await this.history.flush();
    } catch (error) {
      errors.push(error);
    }
    try {
      this.history.close();
    } catch (error) {
      errors.push(error);
    }
    await resourceShutdown;

    if (errors.length > 0) {
      throw new AggregateError([...new Set(errors)], "failed to shut down local session host");
    }
  }

  private async refreshStore(): Promise<void> {
    for (const session of this.sessions) {
      await session.snapshot();
    }
  }

  private assertHostActive(): void {
    if (this.shuttingDown) {
      throw new Error("local session host is shut down");
    }
  }

  private sessionsHasExecutionEnvironment(executionEnvironment: ExecutionEnvironment): boolean {
    for (const session of this.sessions) {
      if (session.hasExecutionEnvironment(executionEnvironment)) {
        return true;
      }
    }
    return false;
  }
}

type SessionLease = { release(): Promise<void> };

type SessionProtocolSimpleDeltaCause = Exclude<
  SessionProtocolDeltaCause,
  { type: "compaction" | "resync" }
>["type"];

type LocalDeltaCause = SessionProtocolSimpleDeltaCause | SessionProtocolDeltaCause;

function normalizeDeltaCause(cause: LocalDeltaCause): SessionProtocolDeltaCause {
  return typeof cause === "string" ? { type: cause } : cause;
}

class LocalHostedSessionHandle implements LocalHostedSession {
  private committedSnapshot: SessionProtocolSnapshot;
  private persistedRevision: number;
  private readonly deltaListeners = new Set<(delta: SessionProtocolDeltaMessage) => void>();
  private readonly ephemeralListeners = new Set<
    (message: SessionProtocolEphemeralMessage) => void
  >();
  private readonly subagentActivitiesByAgent = new Map<
    string,
    SessionProtocolSubagentActivitiesState["agents"][string]
  >();
  private readonly subagentActivitiesListeners = new Set<
    (message: SessionProtocolSubagentActivitiesMessage) => void
  >();
  private subagentActivitiesRevision = 1;
  private readonly ephemeralAgentSessions = new Map<string, HostedEphemeralAgentSession>();
  private pathAutocompleteCache?: {
    expiresAt: number;
    entries: string[];
  };
  private pathAutocompleteLoad?: Promise<string[]>;
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly activeWorkAbortControllers = new Set<AbortController>();
  private readonly activeWorkPromises = new Set<Promise<unknown>>();
  private readonly activeExecAbortControllers = new Map<string, AbortController>();
  private readonly unsubscribeNotifications: () => void;
  private notificationWakePaused = false;
  private notificationWakeScheduled = false;
  private admissionQueue: Promise<void> = Promise.resolve();
  private recording?: { messageId: string; clientKey: string };
  private readonly applyingInput = new Set<string>();
  private interrupted = false;
  private maintenance?: AbortController;
  private disposePromise?: Promise<void>;
  private disposing = false;
  private readonly boundMcpServers: SessionConfig["mcpServers"];
  private projectionFailure?: Error;
  private disposed = false;

  constructor(
    readonly runtime: ChatRuntime,
    private catalog: SessionProtocolContentCatalogSnapshot,
    private readonly mcp: McpManager,
    private bootstrap: LocalSessionResolvedBootstrap,
    private readonly getModelResolver: () => LoadedModelResolver,
    private readonly includeAgentContext: boolean,
    private readonly executionEnvironment: ExecutionEnvironment,
    private readonly store: SessionStore,
    private readonly historyRecorder: AgentHistoryRecorder,
    attributes: Record<string, string>,
    private readonly createdAt: number,
    committedSnapshot: SessionProtocolSnapshot | undefined,
    private readonly recordUsage: UsageRecorder,
    private readonly lease: SessionLease,
    private readonly removeFromHost: (
      session: LocalHostedSessionHandle,
      error?: AggregateError,
    ) => void,
  ) {
    this.notificationWakePaused = Boolean(
      committedSnapshot?.idleReason && committedSnapshot.idleReason.status !== "completed",
    );
    this.unsubscribeNotifications =
      runtime.notifications?.subscribe(() => {
        this.scheduleNotificationWake();
      }) ?? (() => {});
    this.boundMcpServers = structuredClone(
      catalog.mcp.status === "available" ? bootstrap.config.mcpServers : {},
    );
    this.persistedRevision = committedSnapshot?.revision ?? 0;
    this.committedSnapshot = committedSnapshot ?? {
      revision: 1,
      sessionId: runtime.sessionId,
      attributes: structuredClone(attributes),
      createdAt,
      ...this.configuration(),
      executionEnvironment: executionEnvironment.snapshot(),
      agentState: this.agentStateChange().agentState,
      lifecycle: "idle",
      idleReason: null,
      costTotal: 0,
      messages: [this.systemMessage()],
      pendingUserMessages: { revision: 0, messages: [] },
      clientKeys: {},
      conversations: {},
      pendingCalls: {},
      timeline: { sequence: 0, items: [] },
      tools: {},
      operations: {},
      agents: {},
      facets: {},
    };
  }

  private get draftAssistantMessage() {
    return this.committedSnapshot.messages.findLast((entry) => entry.state === "draft");
  }

  get hasActiveWork(): boolean {
    return (
      this.isRunning ||
      this.activeWorkPromises.size > 0 ||
      this.runtime.isTurnRunning ||
      this.runtime.jobs.hasRunning ||
      this.runtime.supervisor.getActiveCount() > 0
    );
  }

  private get isRunning(): boolean {
    return this.committedSnapshot.lifecycle === "running";
  }

  private assertIdle(): void {
    this.assertActive();
    if (this.isRunning || this.maintenance) throw new SessionBusyError("session is busy");
  }

  private assertSelectionAvailable(): void {
    if (this.bootstrap.selectionError)
      throw new PersonaSelectionError(this.bootstrap.selectionError);
  }

  private canWakeForNotifications(): boolean {
    return (
      !this.disposing &&
      !this.disposed &&
      !this.notificationWakePaused &&
      !this.maintenance &&
      !this.isRunning &&
      !this.bootstrap.selectionError &&
      this.runtime.notifications?.hasUndelivered() === true
    );
  }

  // Give client input released at the same time priority over an automatic wake.
  private scheduleNotificationWake(): void {
    if (this.notificationWakeScheduled || !this.canWakeForNotifications()) return;
    this.notificationWakeScheduled = true;
    void this.trackActiveWork(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await this.admit(async () => {
        this.notificationWakeScheduled = false;
        if (!this.canWakeForNotifications()) return;
        try {
          await this.start([], "notification");
        } catch (error) {
          this.notificationWakePaused = true;
          await this.setIdle({ status: "failed", message: formatErrorDiagnostic(error) });
        }
      });
    }).catch((error) => this.invalidateProjection(error));
  }

  get sessionId(): string {
    return this.runtime.sessionId;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  hasExecutionEnvironment(executionEnvironment: ExecutionEnvironment): boolean {
    return this.executionEnvironment === executionEnvironment;
  }

  onDelta(handler: (delta: SessionProtocolDeltaMessage) => void): () => void {
    this.deltaListeners.add(handler);
    return () => {
      this.deltaListeners.delete(handler);
    };
  }

  onEphemeral(handler: (message: SessionProtocolEphemeralMessage) => void): () => void {
    this.ephemeralListeners.add(handler);
    return () => {
      this.ephemeralListeners.delete(handler);
    };
  }

  subagentActivities(): SessionProtocolSubagentActivitiesState {
    return {
      revision: this.subagentActivitiesRevision,
      agents: structuredClone(Object.fromEntries(this.subagentActivitiesByAgent)),
    };
  }

  onSubagentActivities(
    handler: (message: SessionProtocolSubagentActivitiesMessage) => void,
  ): () => void {
    this.subagentActivitiesListeners.add(handler);
    return () => {
      this.subagentActivitiesListeners.delete(handler);
    };
  }

  // Input decisions serialize across clients and automatic wakes. Runtime callbacks use the
  // mutation queue independently, so an admission can wait for a user_message to be durable.
  private admit<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.admissionQueue.then(operation);
    this.admissionQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async send({
    text,
    mode,
    clientKey,
  }: Omit<SessionProtocolSendParams, "sessionId">): Promise<SessionProtocolSendResult> {
    this.assertActive();
    return await this.trackActiveWork(() =>
      this.admit(async () => {
        this.assertActive();
        const { clientKeys } = this.committedSnapshot;
        if (clientKey !== undefined && Object.hasOwn(clientKeys, clientKey)) {
          return { messageId: clientKeys[clientKey]! };
        }
        if (this.maintenance) throw new SessionBusyError("session is compacting");
        if (this.interrupted && this.isRunning) throw new SessionBusyError("session is stopping");
        const messageId = `history-${randomUUID()}`;
        if (mode === "record" && !this.isRunning) {
          if (clientKey !== undefined) this.recording = { messageId, clientKey };
          try {
            await this.runtime.commitUserText(text, { historyEntryId: messageId });
          } finally {
            this.recording = undefined;
          }
        } else {
          if (mode !== "record") this.assertSelectionAvailable();
          const changes = (): SessionProtocolChange[] => {
            const pending = this.committedSnapshot.pendingUserMessages.messages;
            const input: SessionProtocolPendingUserMessage = { id: messageId, mode, text };
            const messages =
              mode === "queue"
                ? [...pending, input]
                : [
                    ...pending.filter((item) => item.mode !== "queue"),
                    input,
                    ...pending.filter((item) => item.mode === "queue"),
                  ];
            const changes: SessionProtocolChange[] = [this.pendingChange(messages)];
            if (clientKey !== undefined)
              changes.push({ type: "client-key.set", clientKey, messageId });
            return changes;
          };
          if (this.isRunning) {
            await this.enqueueMutation(() => this.emitPatch("user-message", changes()));
          } else {
            await this.start(changes(), "input");
          }
        }
        return { messageId };
      }),
    );
  }

  private pendingChange(messages: SessionProtocolPendingUserMessage[]): SessionProtocolChange {
    return {
      type: "pending.set",
      pendingUserMessages: {
        revision: this.committedSnapshot.pendingUserMessages.revision + 1,
        messages,
      },
    };
  }

  async retry(): Promise<void> {
    this.assertActive();
    await this.trackActiveWork(() =>
      this.admit(async () => {
        this.assertIdle();
        this.assertSelectionAvailable();
        if (!this.runtime.rawHistoryEntries.some((entry) => entry.message.role === "user")) {
          throw new SessionRetryUnavailableError("no user message is available to retry");
        }
        await this.start([], "retry");
      }),
    );
  }

  private async start(
    changes: SessionProtocolChange[],
    source: "input" | "notification" | "retry",
  ): Promise<void> {
    await this.enqueueMutation(() =>
      this.emitPatch("user-message", [
        { type: "lifecycle.set", lifecycle: "running" },
        { type: "idle-reason.set", idleReason: null },
        ...changes,
      ]),
    );
    this.notificationWakePaused = false;
    this.interrupted = false;
    void this.trackActiveWork(() => this.runLoop(source)).catch((error) =>
      this.invalidateProjection(error),
    );
  }

  private async runLoop(source: "input" | "notification" | "retry"): Promise<void> {
    while (true) {
      let reason: SessionProtocolIdleReason;
      try {
        const result = await this.runtime.runTurn({
          ...(source === "notification"
            ? { notificationHistoryEntryId: `history-${randomUUID()}` }
            : {}),
          retry: source === "retry",
          pendingInput: this.pendingInput(source === "input"),
        });
        if (result.aborted && this.draftAssistantMessage)
          await this.interruptDraftAssistantMessage();
        reason = idleReasonFromResult(result);
      } catch (error) {
        reason = await this.cleanupFailure(error);
      }
      const done = await this.admit(async () => {
        this.applyingInput.clear();
        if (this.interrupted) reason = { status: "interrupted" };
        const { messages } = this.committedSnapshot.pendingUserMessages;
        if (reason.status === "completed" && messages.some((m) => m.mode !== "record"))
          return false;
        try {
          await this.setIdle(reason);
        } catch (error) {
          await this.setIdle({ status: "failed", message: formatErrorDiagnostic(error) });
        }
        return true;
      });
      if (done) return;
      source = "input";
    }
  }

  private pendingInput(allowQueue: boolean) {
    const peek = () => {
      if (this.interrupted) return [];
      const { messages } = this.committedSnapshot.pendingUserMessages;
      const selected = messages.filter((m) => m.mode !== "queue");
      if (allowQueue && !selected.some((m) => m.mode === "steer")) {
        const queued = messages.find((m) => m.mode === "queue");
        if (queued) selected.push(queued);
      }
      return selected.map(({ id, text, mode }) => ({
        historyEntryId: id,
        text,
        record: mode === "record",
      }));
    };
    return {
      peek,
      take: () =>
        this.admit(async () => {
          const selected = peek();
          allowQueue = false;
          for (const { historyEntryId } of selected) this.applyingInput.add(historyEntryId);
          return selected;
        }),
    };
  }

  private async setIdle(idleReason: SessionProtocolIdleReason): Promise<void> {
    this.notificationWakePaused = idleReason.status !== "completed";
    for (const { id, text } of this.committedSnapshot.pendingUserMessages.messages) {
      await this.runtime.commitUserText(text, { historyEntryId: id });
    }
    await this.enqueueMutation(() =>
      this.emitPatch("assistant-message", [
        { type: "idle-reason.set", idleReason },
        { type: "lifecycle.set", lifecycle: "idle" },
      ]),
    );
    this.scheduleNotificationWake();
  }

  async cancelPendingMessages(): Promise<SessionProtocolCancelPendingMessagesResult> {
    this.assertActive();
    return await this.admit(() => this.cancelPending());
  }

  private async cancelPending(): Promise<SessionProtocolCancelPendingMessagesResult> {
    return await this.enqueueMutation(async () => {
      const { messages } = this.committedSnapshot.pendingUserMessages;
      const keep = ({ id, mode }: SessionProtocolPendingUserMessage) =>
        mode === "record" || this.applyingInput.has(id);
      const cancelled = messages.filter((message) => !keep(message));
      if (cancelled.length > 0) {
        const remaining = messages.filter(keep);
        await this.emitPatch("user-message", [this.pendingChange(remaining)]);
      }
      return { cancelled: structuredClone(cancelled) };
    });
  }

  async interrupt(): Promise<SessionProtocolInterruptResult> {
    this.assertActive();
    return await this.admit(async () => {
      const { cancelled } = await this.cancelPending();
      const interrupted = this.stopMain();
      return { interrupted, cancelled };
    });
  }

  private stopMain(): boolean {
    if (this.maintenance) {
      this.maintenance.abort();
      return true;
    }
    if (!this.isRunning) return false;
    this.interrupted = true;
    this.notificationWakePaused = true;
    this.runtime.interruptTurn();
    return true;
  }

  interruptActiveWork(): boolean {
    let interrupted = this.stopMain();
    // A shutdown can race with the write that admits the first input.
    if (!interrupted) void this.admit(async () => this.stopMain());
    for (const abortController of this.activeWorkAbortControllers) {
      if (!abortController.signal.aborted) {
        abortController.abort();
        interrupted = true;
      }
    }
    return interrupted;
  }

  async waitForActiveWork(): Promise<void> {
    await this.admissionQueue;
    while (this.activeWorkPromises.size) await Promise.allSettled([...this.activeWorkPromises]);
    await this.mutationQueue;
    this.assertProjectionValid();
  }

  async exec(
    options: Omit<SessionProtocolExecParams, "sessionId"> & {
      signal?: AbortSignal;
    },
  ): Promise<SessionProtocolExecResult> {
    return await this.runExec(options.execId, options.signal, async (signal) => {
      const backend = this.executionEnvironment.getToolExecutionBackend();
      const result = await backend.runBash(options.command, {
        ...(options.args !== undefined ? { args: options.args } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.stdinBase64 !== undefined
          ? { stdin: Buffer.from(options.stdinBase64, "base64") }
          : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxCaptureBytes !== undefined
          ? { maxCaptureBytes: options.maxCaptureBytes }
          : {}),
        signal,
      });
      signal.throwIfAborted();
      return result;
    });
  }

  cancelExec(execId: string): boolean {
    const controller = this.activeExecAbortControllers.get(execId);
    if (!controller || controller.signal.aborted) {
      return false;
    }
    controller.abort();
    return true;
  }

  async sample(
    options: Omit<SessionProtocolSampleParams, "sessionId"> & {
      signal?: AbortSignal;
    },
  ): Promise<SessionProtocolSampleResult> {
    this.assertActive();
    this.assertSelectionAvailable();
    return await this.runActiveWork(
      async (signal) => ({
        message: await this.runtime.sample({ ...options, signal }),
      }),
      options.signal,
    );
  }

  private settingsSnapshot(): SessionProtocolSnapshot["settings"] {
    return {
      autoCompactThresholdTokens: this.runtime.autoCompactOverrideTokens,
      effectiveAutoCompactThresholdTokens: getEffectiveAutoCompactThresholdTokens(
        this.runtime.agent.spec.model.model.contextWindow,
        this.runtime.agent.spec.autoCompactThresholdTokens,
      ),
      personaId: this.runtime.persona.id,
      ...(this.runtime.persona.settings.reasoning !== undefined
        ? { reasoning: this.runtime.persona.settings.reasoning }
        : {}),
      ...(this.runtime.persona.settings.serviceTier !== undefined
        ? { serviceTier: this.runtime.persona.settings.serviceTier }
        : {}),
      notifications: this.runtime.notifications !== undefined,
    };
  }

  async setAutoCompactThreshold(
    thresholdTokens: number | null,
  ): Promise<SessionProtocolSettingsUpdateResult> {
    parseAutoCompactThresholdTokens(thresholdTokens);
    return await this.updateSettings(() => this.runtime.setAutoCompactThreshold(thresholdTokens));
  }

  async setReasoning(reasoning: ReasoningEffort): Promise<SessionProtocolSettingsUpdateResult> {
    return await this.updateSettings(() => {
      this.runtime.setReasoning(reasoning);
      this.bootstrap = { ...this.bootstrap, persona: clonePersona(this.runtime.persona) };
    });
  }

  private async updateSettings(update: () => void): Promise<SessionProtocolSettingsUpdateResult> {
    this.assertActive();
    return await this.enqueueConfigurationMutation(async () => {
      update();
      const settings = this.settingsSnapshot();
      if (!isDeepStrictEqual(settings, this.committedSnapshot.settings)) {
        await this.emitPatch("configuration", [{ type: "settings.set", settings }]);
      }
      return { revision: this.committedSnapshot.revision, settings };
    });
  }

  async setPersona(
    personaId: string | null,
    overrides?: SessionProtocolPersonaOverrides,
  ): Promise<SessionProtocolSnapshot> {
    this.assertActive();
    return await this.admit(() =>
      this.enqueueConfigurationMutation(async () => {
        this.assertIdle();
        const selectedPersona = resolvePersonaSelection(
          this.bootstrap.personas,
          this.bootstrap.config.defaultPersona,
          personaId,
          overrides,
        );
        this.runtime.setPersona(selectedPersona);
        this.runtime.setAutoCompactThreshold(overrides?.autoCompactThresholdTokens ?? null);
        this.bootstrap = {
          ...this.bootstrap,
          persona: clonePersona(selectedPersona),
          selectionError: undefined,
        };
        return await this.commitConfiguration();
      }),
    );
  }

  async reload(): Promise<SessionProtocolReloadResult> {
    this.assertIdle();
    return await this.trackActiveWork(async () => {
      const runtimeContext = await this.executionEnvironment.inspectSession({
        includeAgentContext: this.includeAgentContext,
        modelResolver: this.getModelResolver(),
      });
      const runtimeConfig = runtimeContext.runtime;
      if (runtimeConfig.personas.length === 0) {
        throw new Error("reload failed: no personas available");
      }

      const personas = runtimeConfig.personas.map(clonePersona);
      return await this.admit(() =>
        this.enqueueConfigurationMutation(async () => {
          this.assertIdle();
          const selection = restoreSelection(
            this.committedSnapshot,
            personas,
            runtimeConfig.bootstrap.modelResolver,
          );
          this.runtime.setRuntimeConfig(
            runtimeConfig.config,
            runtimeConfig.bootstrap.modelResolver.resolveModel,
          );
          this.runtime.updatePromptContext(
            createRuntimePromptContext(runtimeContext.promptBootstrap, runtimeConfig.skills),
          );
          this.runtime.setPersona(selection.persona);
          this.bootstrap = {
            ...selection,
            discoveredSkills: structuredClone(runtimeConfig.skills),
            personas: personas.map(clonePersona),
            prompts: promptReferences(runtimeConfig.prompts),
            modelResolver: runtimeConfig.bootstrap.modelResolver.resolveModel,
            config: runtimeConfig.config,
          };

          this.catalog = createContentCatalogSnapshot(this.bootstrap, this.catalog.mcp);

          const snapshot = await this.commitConfiguration();
          return {
            snapshot,
            warnings: [
              ...runtimeConfig.warnings,
              ...(selection.selectionError ? [selection.selectionError] : []),
              ...(this.catalog.mcp.status === "available" &&
              !isDeepStrictEqual(this.boundMcpServers, runtimeConfig.config.mcpServers)
                ? [
                    "MCP configuration changed; new definitions take effect after this session unloads and is opened again.",
                  ]
                : []),
            ],
            counts: {
              personas: runtimeConfig.personas.length,
              prompts: runtimeConfig.prompts.length,
              skills: runtimeConfig.skills.length,
            },
          };
        }),
      );
    });
  }

  async resolvePrompt(
    promptId: SessionProtocolResolvePromptParams["promptId"],
  ): Promise<SessionProtocolResolvePromptResult> {
    this.assertActive();
    return await this.trackActiveWork(async () => {
      const entry = this.bootstrap.prompts.find(
        (p) => p.id.toLowerCase() === promptId.toLowerCase(),
      );
      if (!entry) throw new Error(`unknown prompt '${promptId}'`);
      const file = await this.executionEnvironment
        .getToolExecutionBackend()
        .readFileBinary(entry.path, { maxBytes: MAX_COMMAND_CAPTURE_BYTES });
      const { prompt, error } = parsePrompt(entry.path, file.content.toString("utf8"));
      if (!prompt) {
        throw new Error(error);
      }
      return { promptId: prompt.id, text: prompt.template };
    });
  }

  async autocompletePaths(
    options: Omit<SessionProtocolAutocompletePathsParams, "sessionId">,
  ): Promise<SessionProtocolAutocompletePathsResult> {
    this.assertActive();
    return await this.trackActiveWork(async () => {
      const entries = await this.getPathAutocompleteEntries();
      return {
        paths: filterProjectPathAutocompleteEntries(entries, options),
      };
    });
  }

  private async getPathAutocompleteEntries(): Promise<string[]> {
    const now = Date.now();
    if (this.pathAutocompleteCache && this.pathAutocompleteCache.expiresAt > now) {
      return this.pathAutocompleteCache.entries;
    }

    this.pathAutocompleteLoad ??= loadProjectPathAutocompleteEntriesWithBackend(
      this.executionEnvironment.getToolExecutionBackend(),
    )
      .then((entries) => {
        this.pathAutocompleteCache = {
          entries,
          expiresAt: Date.now() + PATH_AUTOCOMPLETE_CACHE_TTL_MS,
        };
        return entries;
      })
      .catch(() => [])
      .finally(() => {
        this.pathAutocompleteLoad = undefined;
      });

    return await this.pathAutocompleteLoad;
  }

  async compact(): Promise<SessionProtocolCompactResult> {
    this.assertActive();
    return await this.trackActiveWork(async () => {
      const controller = await this.admit(async () => {
        this.assertIdle();
        this.assertSelectionAvailable();
        this.maintenance = new AbortController();
        return this.maintenance;
      });
      try {
        await this.runAgentStateMutation(() => this.runtime.compact({ signal: controller.signal }));
        return { snapshot: await this.snapshot() };
      } finally {
        this.maintenance = undefined;
        this.scheduleNotificationWake();
      }
    });
  }

  private async runExec<T>(
    execId: string,
    externalSignal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertActive();
    if (this.activeExecAbortControllers.has(execId)) {
      throw new SessionExecBusyError(execId);
    }
    const abortController = new AbortController();
    this.activeExecAbortControllers.set(execId, abortController);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, abortController.signal])
      : abortController.signal;
    try {
      signal.throwIfAborted();
      return await this.runActiveWork(operation, signal);
    } finally {
      if (this.activeExecAbortControllers.get(execId) === abortController) {
        this.activeExecAbortControllers.delete(execId);
      }
    }
  }

  private async runActiveWork<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    const abortController = new AbortController();
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, abortController.signal])
      : abortController.signal;
    this.activeWorkAbortControllers.add(abortController);
    try {
      return await this.trackActiveWork(() => operation(signal));
    } finally {
      this.activeWorkAbortControllers.delete(abortController);
    }
  }

  private async trackActiveWork<T>(operation: () => Promise<T>): Promise<T> {
    const promise = operation();
    this.activeWorkPromises.add(promise);
    try {
      return await promise;
    } finally {
      this.activeWorkPromises.delete(promise);
    }
  }

  async interruptSubagent(subagentId: string): Promise<SessionProtocolInterruptSubagentResult> {
    this.assertActive();
    return { found: await this.runtime.interruptSubagent(subagentId) };
  }

  async createEphemeralContext(
    options: Omit<SessionProtocolEphemeralCreateParams, "sessionId">,
  ): Promise<SessionProtocolEphemeralCreateResult> {
    this.assertActive();
    this.assertSelectionAvailable();
    return await this.runActiveWork(async (signal) => {
      const contextId = `ephemeral-${randomUUID()}`;
      const cwd = resolve(this.runtime.promptContext.cwd, options.workingDirectory ?? ".");
      const session = HostedEphemeralAgentSession.create({
        promptContext:
          cwd === this.runtime.promptContext.cwd
            ? this.runtime.promptContext
            : await resolveDirectoryPromptContext(
                this.executionEnvironment,
                cwd,
                this.includeAgentContext,
              ),
        jobs: this.runtime.jobs,
        contextId,
        sessionId: this.sessionId,
        sessionStartedAt: this.createdAt,
        persona: this.runtime.persona,
        config: this.runtime.config,
        executionEnvironment: this.executionEnvironment,
        instructions: options.instructions,
        history: this.runtime.historyQuery,
        mcp: this.runtime.mcp,
        reasoning: options.reasoning ?? this.runtime.agent.spec.attribution.reasoningEffort,
        recordUsage: this.recordUsage,
        emitUpdate: (threadId, update) => {
          this.emitEphemeral(
            createSessionProtocolEphemeralMessage({
              sessionId: this.runtime.sessionId,
              event: {
                type: "ephemeral-agent.thread-update",
                contextId,
                threadId,
                update,
              },
            }),
          );
        },
      });
      if (signal.aborted) {
        session.dispose();
        signal.throwIfAborted();
      }
      this.ephemeralAgentSessions.set(contextId, session);
      return { contextId };
    });
  }

  async submitEphemeralThread(
    options: Omit<SessionProtocolEphemeralSubmitParams, "sessionId">,
  ): Promise<SessionProtocolEphemeralSubmitResult> {
    this.assertActive();
    const session = this.ephemeralAgentSessions.get(options.contextId);
    if (!session) {
      throw new Error(`unknown ephemeral context '${options.contextId}'`);
    }
    return await this.runActiveWork((signal) => session.submitThreadMessage(options, signal));
  }

  async closeEphemeralContext(contextId: string): Promise<SessionProtocolEphemeralCloseResult> {
    const session = this.ephemeralAgentSessions.get(contextId);
    if (!session) {
      return { closed: false };
    }
    this.ephemeralAgentSessions.delete(contextId);
    session.dispose();
    return { closed: true };
  }

  async snapshot(): Promise<SessionProtocolSnapshot> {
    this.assertActive();
    return await this.enqueueMutation(() => this.commitProjectedSnapshot());
  }

  transcript(id: string) {
    return sessionTranscript(this.committedSnapshot, id);
  }
  readAgent(id: string) {
    return readAgent(this.committedSnapshot, id);
  }

  async reconcileRecoveredState(): Promise<void> {
    await this.emitPatch({ type: "resync" }, recoveryChanges(this.committedSnapshot));
    const recovery = this.runtime.restoreState(this.readAgent(this.sessionId)!);
    const { idleReason } = this.committedSnapshot;
    this.notificationWakePaused = idleReason !== null && idleReason.status !== "completed";
    const restored = await this.runtime.restoreSubagents(
      Object.values(this.committedSnapshot.agents),
    );
    await this.enqueueMutation(async () => {
      const snapshot = this.committedSnapshot;
      const changes = this.configurationChanges();
      if (recovery.recoveredToolResults.length) {
        // Legacy sessions can be missing results in the middle of the conversation.
        const saved = new Set(snapshot.messages.map((m) => m.id));
        let after = "system";
        for (const entry of recovery.state.historyEntries) {
          if (!saved.has(entry.id))
            changes.push({ type: "message.insert", after, message: storedMessage(entry) });
          after = entry.id;
        }
      }
      for (const agent of restored) {
        if (!isDeepStrictEqual(snapshot.agents[agent.id], agent))
          changes.push({ type: "agent.set", agent });
      }
      let sequence = snapshot.timeline.sequence;
      for (const id of Object.keys(snapshot.agents)) {
        if (this.runtime.hasSubagent(id)) continue;
        changes.push({ type: "agent.remove", id });
        for (const facet of Object.values(snapshot.facets)) {
          if (facet.subject.type === "agent" && facet.subject.id === id)
            changes.push({ type: "facet.remove", id: facet.id });
        }
        for (const item of snapshot.timeline.items) {
          if (
            item.type === "notice" &&
            item.notice.subject.type === "agent" &&
            item.notice.subject.id === id
          )
            changes.push({ type: "timeline.remove", id: item.id });
        }
        changes.push({
          type: "timeline.append",
          item: {
            id: `subagent-unavailable-${id}`,
            type: "notice",
            createdAt: Date.now(),
            sequence: ++sequence,
            notice: {
              kind: "tau.subagent.unavailable",
              version: 1,
              severity: "warn",
              subject: { type: "session" },
              presentation: projectSessionProtocolNoticePresentation(
                "subagent could not be reopened",
                [id],
              ),
              data: { id },
            },
          },
        });
      }
      const recoveredTools: Array<{
        tool: Exclude<SessionProtocolToolRun, { status: "streaming" }>;
        result: AgentStateRecovery["recoveredToolResults"][number];
      }> = [];
      const unknown = new Set(recovery.recoveredToolResults.map((r) => r.historyEntryId));
      // A result saved after its assistant message but before the card was linked is already in
      // the conversation, so only the card and searchable history still need it.
      const unlinkedResults = new Map(
        this.runtime.rawHistoryEntries.flatMap(({ id, message }) =>
          message.role === "toolResult" ? [[message.toolCallId, { id, message }] as const] : [],
        ),
      );
      for (const tool of Object.values(snapshot.tools)) {
        if (tool.status === "streaming" || tool.resultMessageId !== undefined) continue;
        const result = unlinkedResults.get(tool.toolCallId);
        if (!result) continue;
        const nextTool: Exclude<SessionProtocolToolRun, { status: "streaming" }> =
          tool.status === "queued" || tool.status === "running"
            ? {
                ...tool,
                status: unknown.has(result.id)
                  ? "cancelled"
                  : result.message.isError
                    ? "failed"
                    : "succeeded",
                ...(unknown.has(result.id)
                  ? { error: "Tool completion status is unknown after session recovery." }
                  : {}),
                finishedAt: result.message.timestamp,
                resultMessageId: result.id,
              }
            : { ...tool, resultMessageId: result.id };
        changes.push({ type: "tool.set", tool: nextTool });
        recoveredTools.push({
          tool: nextTool,
          result: { historyEntryId: result.id, message: result.message },
        });
      }
      await this.emitPatch({ type: "resync" }, changes);
      this.removeMissingSubagentActivities();
      for (const { tool, result } of recoveredTools) {
        await this.appendToolHistory(tool, result.historyEntryId, result.message);
      }
    });
  }

  async dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposing = true;
      this.unsubscribeNotifications();
      this.disposePromise = this.disposeNow();
    }
    return await this.disposePromise;
  }

  private async disposeNow(): Promise<void> {
    if (this.disposed) {
      return;
    }

    const errors: unknown[] = [];
    this.interruptActiveWork();
    try {
      await this.runtime.jobs.dispose();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.waitForActiveWork();
    } catch (error) {
      errors.push(error);
    }

    this.disposed = true;
    for (const session of this.ephemeralAgentSessions.values()) {
      try {
        session.dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    this.ephemeralAgentSessions.clear();
    try {
      this.runtime.dispose();
    } catch (error) {
      errors.push(error);
    }

    try {
      await this.mcp.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.executionEnvironment.dispose();
    } catch (error) {
      errors.push(error);
    }

    try {
      await this.lease.release();
    } catch (error) {
      errors.push(error);
    }
    const error =
      errors.length > 0
        ? new AggregateError(errors, "failed to dispose hosted session")
        : undefined;
    this.removeFromHost(this, error);
    if (error) throw error;
  }

  private async commitProjectedSnapshot(): Promise<SessionProtocolSnapshot> {
    this.assertNotDisposed();
    if (!this.persistedRevision) {
      await this.store.commitSessionSnapshot(this.committedSnapshot, { expectedRevision: 0 });
      this.persistedRevision = this.committedSnapshot.revision;
    }
    return cloneSessionProtocolSnapshot(this.committedSnapshot);
  }

  async saveWorker(id: string, state: Parameters<SubagentStateStore["save"]>[1], through?: string) {
    if (id !== state.agentId) throw new Error("mismatched worker id");
    await this.enqueueMutation(() =>
      this.emitPatch("agent-run", workerChanges(this.committedSnapshot, state, through)),
    );
  }

  private configuration() {
    return {
      settings: this.settingsSnapshot(),
      bootstrap: {
        model: modelSnapshotFromModel(this.runtime.persona.model),
        prompt: {
          environmentTag: this.runtime.promptComposition.environmentTag,
          ...(this.runtime.promptComposition.subagentSystemPrompt !== undefined
            ? { subagentSystemPrompt: this.runtime.promptComposition.subagentSystemPrompt }
            : {}),
        },
      },
      catalog: structuredClone(this.catalog),
    };
  }

  private configurationChanges(): SessionProtocolChange[] {
    const { settings, bootstrap, catalog } = this.configuration();
    const previous = this.committedSnapshot;
    const changes: SessionProtocolChange[] = [];
    if (
      !isDeepStrictEqual(previous.bootstrap, bootstrap) ||
      !isDeepStrictEqual(previous.catalog, catalog)
    )
      changes.push({ type: "configuration.set", bootstrap, catalog });
    if (!isDeepStrictEqual(previous.settings, settings))
      changes.push({ type: "settings.set", settings });
    const state = this.agentStateChange();
    if (!isDeepStrictEqual(previous.agentState, state.agentState)) changes.push(state);
    const message = this.systemMessage();
    if (!isDeepStrictEqual(previous.messages[0], message))
      changes.push({ type: "message.replace", message });
    return changes;
  }

  private async commitConfiguration() {
    await this.emitPatch("configuration", this.configurationChanges());
    return cloneSessionProtocolSnapshot(this.committedSnapshot);
  }

  private systemMessage(): SessionProtocolMessage {
    return {
      id: "system",
      state: "committed",
      modelVisible: true,
      message: {
        role: "system",
        content: this.runtime.promptComposition.baseSystemPrompt,
        timestamp: 0,
      },
    };
  }

  private nextTimelineItemBase(
    id: string,
    createdAt: number,
  ): {
    id: string;
    sequence: number;
    createdAt: number;
  } {
    return { id, createdAt, sequence: this.committedSnapshot.timeline.sequence + 1 };
  }

  private messageTimelineItem(messageId: string, createdAt: number): SessionProtocolTimelineItem {
    const item: SessionProtocolTimelineItem = {
      ...this.nextTimelineItemBase(`timeline-message-${messageId}`, createdAt),
      type: "message",
      messageId,
    };
    return item;
  }

  private toolTimelineItem(toolId: string, createdAt: number): SessionProtocolTimelineItem {
    const item: SessionProtocolTimelineItem = {
      ...this.nextTimelineItemBase(`timeline-tool-${toolId}`, createdAt),
      type: "tool",
      toolId,
    };
    return item;
  }

  private noticeTimelineItem(
    id: string,
    createdAt: number,
    notice: SessionProtocolTimelineNotice,
  ): SessionProtocolTimelineItem {
    const item: SessionProtocolTimelineItem = {
      ...this.nextTimelineItemBase(id, createdAt),
      type: "notice",
      notice,
    };
    return item;
  }

  private operationTimelineItem(operation: SessionProtocolOperation): SessionProtocolTimelineItem {
    const item: SessionProtocolTimelineItem = {
      ...this.nextTimelineItemBase(`timeline-operation-${operation.id}`, operation.startedAt),
      type: "operation",
      operationId: operation.id,
    };
    return item;
  }

  private async enqueueConfigurationMutation<T>(mutation: () => Promise<T>): Promise<T> {
    return await this.enqueueMutation(async () => {
      const { bootstrap, catalog } = this;
      const { promptContext, autoCompactOverrideTokens } = this.runtime;
      try {
        return await mutation();
      } catch (error) {
        if (error instanceof SessionBusyError || error instanceof PersonaSelectionError)
          throw error;
        this.bootstrap = bootstrap;
        this.catalog = catalog;
        this.runtime.setRuntimeConfig(bootstrap.config, bootstrap.modelResolver);
        this.runtime.updatePromptContext(promptContext);
        this.runtime.setPersona(bootstrap.persona);
        this.runtime.setAutoCompactThreshold(autoCompactOverrideTokens);
        throw error;
      }
    });
  }

  private async runAgentStateMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const runtimeState = this.runtime.snapshot();
    try {
      return await mutation();
    } catch (error) {
      if (!isDeepStrictEqual(this.runtime.snapshot(), runtimeState)) {
        this.invalidateProjection(error);
      }
      throw error;
    }
  }

  private enqueueMutation<T>(mutation: () => Promise<T> | T): Promise<T> {
    const result = this.mutationQueue.then(() => {
      this.assertProjectionValid();
      return mutation();
    });
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private invalidateProjection(error: unknown): void {
    this.projectionFailure ??= new Error("session state is inconsistent after a failed mutation", {
      cause: error,
    });
  }

  private assertProjectionValid(): void {
    if (this.projectionFailure) {
      throw this.projectionFailure;
    }
  }

  private assertActive(): void {
    if (this.disposing || this.disposed) {
      throw new Error(`session is shut down: ${this.sessionId}`);
    }
    this.assertProjectionValid();
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`session is shut down: ${this.sessionId}`);
    }
    this.assertProjectionValid();
  }

  async recordSubagentEvent(event: SubagentEvent): Promise<void> {
    await this.enqueueMutation(() => this.applySubagentEvent(event));
  }

  async enqueueRuntimeEvent(event: AgentEvent): Promise<void> {
    await this.enqueueMutation(async () => {
      await this.recordRuntimeEvent(event);
      await this.recordHistoryFailure(this.historyRecorder.record(event));
    });
  }

  private removeToolRun(tool: SessionProtocolToolRun, changes: SessionProtocolChange[]): void {
    const timelineItemId = `timeline-tool-${tool.id}`;
    for (const facetId of tool.facetIds) {
      changes.push({ type: "facet.remove", id: facetId });
    }
    changes.push(
      { type: "tool.remove", id: tool.id },
      { type: "timeline.remove", id: timelineItemId },
    );
  }

  async recordSubagentHistoryFailure(reason: string): Promise<void> {
    if (this.disposing || this.disposed) return;
    try {
      await this.enqueueMutation(() => this.recordHistoryFailure(reason));
    } catch {
      // A history diagnostic must not fail a worker when its parent is unavailable.
    }
  }

  async recordHistoryFailure(reason: string | undefined): Promise<void> {
    if (
      !reason ||
      this.committedSnapshot.timeline.items.some(
        (item) => item.id === HISTORY_UNAVAILABLE_NOTICE_ID,
      )
    ) {
      return;
    }
    const item = this.noticeTimelineItem(HISTORY_UNAVAILABLE_NOTICE_ID, Date.now(), {
      kind: "tau.history.unavailable",
      version: 1,
      severity: "warn",
      subject: { type: "session" },
      presentation: projectSessionProtocolNoticePresentation("some history was not recorded", [
        reason,
        "agent work continues; later history changes can still be recorded",
      ]),
      data: {},
    });
    await this.emitPatch({ type: "notice" }, [
      { type: "timeline.append", item: structuredClone(item) },
    ]);
  }

  private async appendToolHistory(
    tool: Exclude<SessionProtocolToolRun, { status: "streaming" }>,
    resultHistoryEntryId: string,
    result: Extract<AgentEvent, { type: "tool_result" }>["message"],
  ): Promise<void> {
    const callMessage = this.committedSnapshot.messages.find(
      (message) => message.id === tool.call.messageId,
    );
    const call =
      callMessage?.message.role === "assistant"
        ? callMessage.message.content[tool.call.contentIndex]
        : undefined;
    if (call?.type !== "toolCall" || call.id !== tool.toolCallId) {
      throw new Error(`missing transcript tool call '${tool.toolCallId}'`);
    }
    if (tool.status === "queued" || tool.status === "running") {
      throw new Error(`transcript tool call '${tool.toolCallId}' is not terminal`);
    }
    await this.recordHistoryFailure(
      this.historyRecorder.recordTool({
        callHistoryEntryId: tool.call.messageId,
        resultHistoryEntryId,
        call,
        result,
        outcome: tool.status,
      }),
    );
  }

  private agentStateChange(): Extract<SessionProtocolChange, { type: "agent-state.set" }> {
    const state = this.runtime.snapshot();
    return {
      type: "agent-state.set",
      agentState: {
        revision: state.revision,
        modelContextKey: state.modelContextKey,
        ...(state.usageCheckpoint ? { usageCheckpoint: { ...state.usageCheckpoint } } : {}),
      },
    };
  }

  private async recordRuntimeEvent(event: AgentEvent): Promise<void> {
    switch (event.type) {
      case "assistant_start": {
        const draft: SessionProtocolMessage = {
          id: event.historyEntryId,
          state: "draft",
          modelVisible: false,
          message: { role: "assistant", content: [], timestamp: Date.now() },
        };
        const timelineItem = this.messageTimelineItem(draft.id, draft.message.timestamp);
        await this.emitPatch("assistant-stream", [
          {
            type: "message.append",
            message: structuredClone(draft),
          },
          { type: "timeline.append", item: structuredClone(timelineItem) },
        ]);
        return;
      }
      case "tool_call_streaming": {
        const changes: SessionProtocolChange[] = [];
        if (event.replacesToolCallId) {
          const replaced = this.committedSnapshot.tools[event.replacesToolCallId];
          if (
            replaced?.status === "streaming" &&
            replaced.origin.messageId === event.historyEntryId &&
            replaced.origin.contentIndex === event.contentIndex
          ) {
            this.removeToolRun(replaced, changes);
          }
        }

        if (Object.hasOwn(this.committedSnapshot.tools, event.toolCallId)) {
          throw new Error(`duplicate protocol tool run '${event.toolCallId}'`);
        }
        const facetId = `tool-ui-${event.toolCallId}`;
        const uiEvent: ToolActivity = {
          type: "tool_call_streaming",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          presentation: buildToolRunPresentation({
            toolName: event.toolName,
            subject: event.toolName,
          }),
        };
        const facet: SessionProtocolFacet = {
          id: facetId,
          subject: { type: "tool", id: event.toolCallId },
          kind: "tau.tool-ui-events",
          version: TOOL_UI_FACET_VERSION,
          data: { events: [uiEvent] },
        };
        const tool: SessionProtocolToolRun = {
          id: event.toolCallId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          status: "streaming",
          origin: {
            messageId: event.historyEntryId,
            contentIndex: event.contentIndex,
          },
          facetIds: [facetId],
        };
        const timelineItem = this.toolTimelineItem(tool.id, Date.now());
        changes.push(
          { type: "tool.set", tool: structuredClone(tool) },
          { type: "facet.set", facet: structuredClone(facet) },
          { type: "timeline.append", item: structuredClone(timelineItem) },
        );
        await this.emitPatch("tool-run", changes);
        return;
      }
      case "tool_call_discarded": {
        const tool = this.committedSnapshot.tools[event.toolCallId];
        if (
          tool?.status !== "streaming" ||
          tool.origin.messageId !== event.historyEntryId ||
          tool.origin.contentIndex !== event.contentIndex
        ) {
          return;
        }
        const changes: SessionProtocolChange[] = [];
        this.removeToolRun(tool, changes);
        await this.emitPatch("tool-run", changes);
        return;
      }
      case "assistant_text_completed": {
        const draft = this.draftAssistantMessage;
        if (!draft || draft.id !== event.historyEntryId || draft.message.role !== "assistant")
          throw new Error("text without assistant draft");
        await this.emitPatch("assistant-stream", [{ type: "message.replace", message: draft }]);
        return;
      }
      case "assistant_partial": {
        const previousDraft = this.draftAssistantMessage;
        const message: SessionProtocolDraftAssistantMessage = {
          role: "assistant",
          content: [
            ...(event.snapshot.hasAnyThinking
              ? [
                  {
                    type: "thinking" as const,
                    thinking: event.snapshot.thinking,
                  },
                ]
              : []),
            ...(event.snapshot.hasTextStarted
              ? [{ type: "text" as const, text: event.snapshot.text }]
              : []),
            ...event.snapshot.toolCalls,
          ],
          timestamp: Date.now(),
        };
        const nextDraft: SessionProtocolMessage = {
          id: event.historyEntryId,
          state: "draft",
          modelVisible: false,
          message,
        };
        const changes = this.buildAssistantPartialChanges(previousDraft, nextDraft);
        const toolChanges = this.syncToolRunsFromAssistantMessage(event.historyEntryId, message);
        if (changes.length === 0 && toolChanges.length === 0) {
          return;
        }
        // The call's content index must be replayable without any live text deltas.
        if (toolChanges.length)
          await this.emitPatch("assistant-stream", [
            { type: "message.replace", message: nextDraft },
            ...toolChanges,
          ]);
        else await this.emitPatch("assistant-stream", changes, { persist: false });
        return;
      }
      case "system_message": {
        await this.emitPatch("system-message", [
          this.agentStateChange(),
          {
            type: "message.append",
            message: {
              id: event.historyEntryId,
              state: "committed",
              modelVisible: true,
              message: event.message,
            },
          },
        ]);
        return;
      }
      case "user_message": {
        const changes: SessionProtocolChange[] = [];
        const { messages } = this.committedSnapshot.pendingUserMessages;
        if (messages.some(({ id }) => id === event.historyEntryId)) {
          changes.push(
            this.pendingChange(messages.filter(({ id }) => id !== event.historyEntryId)),
          );
        }
        if (this.recording?.messageId === event.historyEntryId)
          changes.push({ type: "client-key.set", ...this.recording });
        const timelineItem =
          event.origin === "notification"
            ? this.noticeTimelineItem(
                `notification-${event.historyEntryId}`,
                event.message.timestamp,
                {
                  kind: "tau.notifications",
                  version: 1,
                  severity: "info",
                  subject: { type: "message", id: event.historyEntryId },
                  presentation: projectSessionProtocolNoticePresentation(
                    event.notificationTitles.length === 1 && event.omittedNotifications === 0
                      ? "notification"
                      : "notifications",
                    [
                      ...event.notificationTitles,
                      ...(event.omittedNotifications > 0
                        ? [`and ${event.omittedNotifications} more`]
                        : []),
                    ],
                  ),
                  data: {},
                },
              )
            : this.messageTimelineItem(event.historyEntryId, event.message.timestamp);
        await this.emitPatch("user-message", [
          this.agentStateChange(),
          ...changes,
          {
            type: "message.append",
            message: {
              id: event.historyEntryId,
              state: "committed",
              modelVisible: true,
              message: event.message,
            },
          },
          { type: "timeline.append", item: structuredClone(timelineItem) },
        ]);
        return;
      }
      case "assistant_final": {
        const messageState = event.message.stopReason === "aborted" ? "interrupted" : "committed";
        const toolChanges = this.syncToolRunsFromAssistantMessage(
          event.historyEntryId,
          event.message,
        );
        const usage = getUsageTotals(event.message.usage);
        const cost = getUsageCostTotal(event.message.usage);
        this.recordUsage({
          timestamp: event.message.timestamp,
          sessionId: this.sessionId,
          personaId: event.personaId,
          provider: event.message.provider,
          model: event.message.model,
          api: event.message.api,
          reasoningEffort: event.reasoningEffort,
          usage,
          cost: { total: cost },
          agent: { type: "main" },
        });
        await this.emitPatch("assistant-message", [
          this.agentStateChange(),
          { type: "cost.set", costTotal: this.committedSnapshot.costTotal + cost },
          {
            type: "message.replace",
            message: {
              id: event.historyEntryId,
              state: messageState,
              modelVisible: true,
              message: event.message,
            },
          },
          ...toolChanges,
        ]);
        return;
      }
      case "tool_run_queued":
      case "tool_run_blocked":
      case "tool_run_started": {
        const existing = this.committedSnapshot.tools[event.toolCallId];
        if (!existing || existing.status === "streaming") {
          throw new Error(`missing completed protocol tool run for '${event.toolCallId}'`);
        }
        const nextTool: SessionProtocolToolRun = {
          ...existing,
          status:
            event.type === "tool_run_queued"
              ? "queued"
              : event.type === "tool_run_blocked"
                ? "blocked"
                : "running",
          ...(event.type === "tool_run_started"
            ? { startedAt: existing.startedAt ?? event.timestamp }
            : {}),
          ...(event.type === "tool_run_blocked" ? { finishedAt: event.timestamp } : {}),
        };
        const changes: SessionProtocolChange[] = [{ type: "tool.set", tool: nextTool }];
        if (event.type === "tool_run_started")
          changes.push({
            type: "tool.started",
            agentId: this.sessionId,
            toolCallId: event.toolCallId,
          });
        await this.emitPatch("tool-run", changes);
        return;
      }
      case "tool_result":
      case "tool_recovery": {
        const ids =
          event.type === "tool_result"
            ? [event.message.toolCallId]
            : event.toolResults.map((result) => result.toolCallId);
        const changes: SessionProtocolChange[] = [
          { type: "tool.settled", agentId: this.sessionId, ids },
          this.agentStateChange(),
          {
            type: "message.append",
            message: storedMessage({ id: event.historyEntryId, message: event.message }),
          },
        ];
        if (event.type === "tool_result") changes.push(...this.finishedToolChanges(event));
        await this.emitPatch("tool-result", changes);
        return;
      }
      case "feedback": {
        if (event.presentation === "footer") {
          this.emitEphemeral(
            createSessionProtocolEphemeralMessage({
              sessionId: this.sessionId,
              event: {
                type: "feedback.notice",
                title: projectSessionProtocolNoticePresentation(event.title).title,
                tone: event.tone,
                presentation: "footer",
                durationMs: event.durationMs,
              },
            }),
          );
          return;
        }

        const createdAt = Date.now();
        const item: SessionProtocolTimelineItem = {
          ...this.nextTimelineItemBase(`ephemeral-notice-${randomUUID()}`, createdAt),
          type: "notice",
          notice: {
            kind: "tau.runtime.feedback",
            version: 1,
            severity: event.tone === "error" ? "error" : "info",
            subject: { type: "session" },
            presentation: projectSessionProtocolNoticePresentation(event.title, event.content),
            data: {},
          },
        };
        await this.emitPatch("notice", [
          {
            type: "timeline.advance",
            sequence: item.sequence,
          },
        ]);
        this.emitEphemeral(
          createSessionProtocolEphemeralMessage({
            sessionId: this.sessionId,
            event: { type: "timeline.item", item },
          }),
        );
        return;
      }
      case "compaction_start": {
        const kind = event.reason === "manual" ? "manual-compaction" : "auto-compaction";
        const operation: SessionProtocolOperation = {
          id: `${kind}-${randomUUID()}`,
          kind,
          status: "running",
          startedAt: Date.now(),
        };
        const item = this.operationTimelineItem(operation);
        await this.emitPatch("maintenance", [
          { type: "operation.set", operation: structuredClone(operation) },
          { type: "timeline.append", item: structuredClone(item) },
        ]);
        return;
      }
      case "compaction_end": {
        const operation = Object.values(this.committedSnapshot.operations).findLast(
          (candidate) =>
            (candidate.kind === "auto-compaction" || candidate.kind === "manual-compaction") &&
            candidate.status === "running",
        );
        if (operation && event.outcome !== "compacted") {
          const finishedAt = Date.now();
          const finishedOperation: SessionProtocolOperation =
            event.outcome === "failed"
              ? {
                  ...operation,
                  status: "failed",
                  finishedAt,
                  error: event.errorMessage,
                }
              : {
                  ...operation,
                  status: "cancelled",
                  finishedAt,
                  reason: "interrupted",
                };
          await this.emitPatch("maintenance", [
            { type: "operation.set", operation: structuredClone(finishedOperation) },
          ]);
        }

        if (event.outcome !== "compacted") {
          return;
        }

        const summary = this.runtime.rawHistoryEntries[0];
        if (!summary || summary.id !== event.result.summaryHistoryEntryId)
          throw new Error("missing handoff entry");
        const changes: SessionProtocolChange[] = [
          this.agentStateChange(),
          {
            type: "context.compacted",
            through: event.result.through,
            summary: storedMessage(summary),
          },
        ];
        if (operation) {
          const finished: SessionProtocolOperation = {
            ...operation,
            status: "succeeded",
            finishedAt: Date.now(),
          };
          changes.push({ type: "operation.set", operation: finished });
        }
        const item = this.messageTimelineItem(summary.id, summary.message.timestamp);
        changes.push({ type: "timeline.append", item });
        await this.emitPatch(
          {
            type: "compaction",
            kind: event.reason === "manual" ? "manual" : "auto",
          },
          changes,
        );
        return;
      }
      case "tool_activity":
        await this.recordToolUiEvent(event.activity);
        return;
      case "tool_call_admitted":
      case "tool_result_buffered":
        await this.recordToolExecution(this.sessionId, event);
        return;
      case "tool_run_finished":
      case "run_finished":
      case "model_retry_scheduled":
      case "model_retry_started":
      case "usage_checkpoint":
        return;
    }
  }

  // Save the final card with the result, even if the provider is still streaming.
  private finishedToolChanges(
    event: Extract<AgentEvent, { type: "tool_result" | "tool_result_buffered" }>,
  ): SessionProtocolChange[] {
    const tool = this.committedSnapshot.tools[event.message.toolCallId];
    if (!tool || tool.status === "streaming")
      throw new Error(`missing tool run for '${event.message.toolCallId}'`);
    const changes: SessionProtocolChange[] = [
      {
        type: "tool.set",
        tool: {
          ...tool,
          status: event.outcome,
          finishedAt: event.message.timestamp,
          ...(event.type === "tool_result" ? { resultMessageId: event.historyEntryId } : {}),
        },
      },
    ];
    for (const id of tool.facetIds) {
      const facet = this.committedSnapshot.facets[id];
      if (
        facet?.kind === "tau.tool-ui-events" &&
        Array.isArray(facet.data.events) &&
        facet.data.events.length > 1
      )
        changes.push({
          type: "facet.set",
          facet: { ...facet, data: { events: facet.data.events.slice(-1) } },
        });
    }
    return changes;
  }

  private async recordToolExecution(
    agentId: string,
    event: Extract<AgentEvent, { type: "tool_call_admitted" | "tool_result_buffered" }>,
  ) {
    const messageId = event.historyEntryId;
    await this.emitPatch("tool-run", [
      event.type === "tool_call_admitted"
        ? { type: "tool.admitted", agentId, messageId, call: event.toolCall }
        : { type: "tool.buffered", agentId, messageId, result: event.message },
      ...(agentId === this.sessionId && event.type === "tool_result_buffered"
        ? this.finishedToolChanges(event)
        : []),
    ]);
  }

  private async recordToolUiEvent(event: ToolActivity): Promise<void> {
    const toolCallId = event.toolCallId;
    const existingTool = this.committedSnapshot.tools[toolCallId];
    if (!existingTool) {
      return;
    }

    const facetId = `tool-ui-${toolCallId}`;
    const existing = this.committedSnapshot.facets[facetId];
    const events =
      existing?.version === TOOL_UI_FACET_VERSION && Array.isArray(existing.data.events)
        ? existing.data.events
        : [];
    const facet: SessionProtocolFacet = {
      id: facetId,
      subject: { type: "tool", id: toolCallId },
      kind: "tau.tool-ui-events",
      version: TOOL_UI_FACET_VERSION,
      data: { events: existingTool.status === "blocked" ? [event] : [...events, event] },
    };

    const tool: SessionProtocolToolRun = {
      ...existingTool,
      facetIds: existingTool.facetIds.includes(facetId)
        ? existingTool.facetIds
        : [...existingTool.facetIds, facetId],
    };

    await this.emitPatch(
      "tool-run",
      [
        { type: "tool.set", tool },
        { type: "facet.set", facet: structuredClone(facet) },
      ],
      { persist: existingTool.status === "blocked" || !existingTool.facetIds.includes(facetId) },
    );
  }

  private async applySubagentEvent(event: SubagentEvent): Promise<void> {
    const agent = agentRunFromSubagentEvent(event);
    if (!this.runtime.hasSubagent(agent.id)) {
      return;
    }

    if (event.type === "subagent_event") {
      const stream = event.event;
      if (stream.type === "tool_call_admitted" || stream.type === "tool_result_buffered")
        return this.recordToolExecution(agent.id, stream);
      if (stream.type === "tool_run_started") {
        await this.emitPatch("agent-run", [
          { type: "tool.started", agentId: agent.id, toolCallId: stream.toolCallId },
        ]);
        return;
      }
      const prior = this.committedSnapshot.conversations[agent.id];
      const last = prior?.messages.at(-1);
      if (!prior || (last?.id === stream.historyEntryId && last.state !== "draft")) return;
      const content: AssistantMessage["content"] = [];
      if (stream.type === "assistant_partial") {
        if (stream.snapshot.hasAnyThinking)
          content.push({ type: "thinking", thinking: stream.snapshot.thinking });
        if (stream.snapshot.hasTextStarted)
          content.push({ type: "text", text: stream.snapshot.text });
        content.push(...stream.snapshot.toolCalls);
      } else if (stream.type === "assistant_text_completed" && last?.message.role === "assistant")
        content.push(...last.message.content);
      const message: SessionProtocolMessage = {
        id: stream.historyEntryId,
        state: "draft",
        modelVisible: false,
        message: { role: "assistant", content, timestamp: Date.now() },
      };
      await this.emitPatch(
        "agent-run",
        [
          {
            type: "agent.messages",
            agentId: agent.id,
            agentState: prior.agentState,
            messages: [message],
          },
        ],
        { persist: stream.type !== "assistant_partial" },
      );
      return;
    }
    if (event.type === "subagent_activity") {
      const current = this.subagentActivitiesByAgent.get(agent.id);
      if (!current || current.runRevision !== agent.run.revision) {
        throw new Error(`missing activity state for subagent run '${agent.id}'`);
      }
      current.activities.push(projectSessionProtocolSubagentActivity(event.activity));
      if (current.activities.length > SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES) {
        current.activities.splice(
          0,
          current.activities.length - SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES,
        );
      }
      this.publishSubagentActivities([
        { type: "agent.set", agentId: agent.id, state: structuredClone(current) },
      ]);
      return;
    }

    const previousCost = this.committedSnapshot.agents[agent.id]?.costTotal ?? 0;
    const costTotal =
      this.committedSnapshot.costTotal + Math.max(0, agent.costTotal - previousCost);
    await this.emitPatch("agent-run", [
      { type: "cost.set", costTotal },
      { type: "agent.set", agent: structuredClone(agent) },
    ]);

    if (event.type === "subagent_spawned" || event.type === "subagent_run_started") {
      const state = {
        runRevision: agent.run.revision,
        activities: [],
      };
      this.subagentActivitiesByAgent.set(agent.id, state);
      this.publishSubagentActivities([
        { type: "agent.set", agentId: agent.id, state: structuredClone(state) },
      ]);
    }
  }

  private removeMissingSubagentActivities(): void {
    const changes: SessionProtocolSubagentActivitiesChange[] = [];
    for (const id of this.subagentActivitiesByAgent.keys()) {
      if (!this.runtime.hasSubagent(id)) {
        this.subagentActivitiesByAgent.delete(id);
        changes.push({ type: "agent.remove", agentId: id });
      }
    }
    if (changes.length > 0) {
      this.publishSubagentActivities(changes);
    }
  }

  private publishSubagentActivities(changes: SessionProtocolSubagentActivitiesChange[]): void {
    this.subagentActivitiesRevision += 1;
    const message = createSessionProtocolSubagentActivitiesMessage({
      sessionId: this.sessionId,
      revision: this.subagentActivitiesRevision,
      changes,
    });
    for (const listener of [...this.subagentActivitiesListeners]) {
      try {
        listener(message);
      } catch {
        // Subagent activity observers must not be able to fail hosted session work.
      }
    }
  }

  private buildAssistantPartialChanges(
    previousDraft: SessionProtocolMessage | undefined,
    nextDraft: SessionProtocolMessage,
  ): SessionProtocolChange[] {
    if (!previousDraft) {
      const timelineItem = this.messageTimelineItem(nextDraft.id, nextDraft.message.timestamp);
      return [
        {
          type: "message.append",
          message: structuredClone(nextDraft),
        },
        { type: "timeline.append", item: structuredClone(timelineItem) },
      ];
    }

    const appendChange = buildAssistantContentAppendChange(previousDraft, nextDraft);
    if (appendChange) {
      return [appendChange];
    }

    if (assistantDraftContentEquals(previousDraft, nextDraft)) {
      return [];
    }

    return [{ type: "message.replace", message: structuredClone(nextDraft) }];
  }

  private async emitPatch(
    cause: LocalDeltaCause,
    changes: SessionProtocolChange[],
    options: { persist?: boolean } = {},
  ): Promise<void> {
    if (changes.length === 0) {
      return;
    }
    this.assertNotDisposed();
    const delta = createSessionProtocolDeltaMessage({
      sessionId: this.committedSnapshot.sessionId,
      fromRevision: this.committedSnapshot.revision,
      toRevision: this.committedSnapshot.revision + 1,
      cause: normalizeDeltaCause(cause),
      delta: { type: "snapshot.patch", changes },
    });
    const next = applySessionProtocolDelta(this.committedSnapshot, delta);
    if (options.persist !== false) {
      await this.store.commitSessionSnapshot(next, {
        expectedRevision: this.persistedRevision,
        event: delta,
      });
      this.persistedRevision = next.revision;
    }
    this.committedSnapshot = next;
    this.emitDelta(delta);
  }

  private emitDelta(delta: SessionProtocolDeltaMessage): void {
    for (const listener of [...this.deltaListeners]) {
      try {
        listener(delta);
      } catch {
        // Observers cannot fail hosted work.
      }
    }
  }

  private emitEphemeral(message: SessionProtocolEphemeralMessage): void {
    for (const listener of [...this.ephemeralListeners]) {
      try {
        listener(message);
      } catch {
        // Ephemeral observers must not be able to fail hosted session work.
      }
    }
  }

  private syncToolRunsFromAssistantMessage(
    messageId: string,
    message: Pick<AssistantMessage, "content">,
  ): SessionProtocolChange[] {
    const changes: SessionProtocolChange[] = [];
    let sequence = this.committedSnapshot.timeline.sequence;
    const toolCalls = message.content
      .map((content, index) => ({ content, index }))
      .filter(
        (item): item is { content: ToolCall; index: number } => item.content.type === "toolCall",
      );
    for (const { content, index } of toolCalls) {
      const existing = this.committedSnapshot.tools[content.id];
      const call = { messageId, contentIndex: index };
      if (
        existing &&
        existing.status !== "streaming" &&
        existing.toolName === content.name &&
        existing.call.messageId === call.messageId &&
        existing.call.contentIndex === call.contentIndex
      ) {
        continue;
      }

      const nextTool: SessionProtocolToolRun =
        existing && existing.status !== "streaming"
          ? { ...existing, toolName: content.name, call }
          : {
              id: content.id,
              toolCallId: content.id,
              toolName: content.name,
              status: "queued",
              call,
              facetIds: existing?.facetIds ?? [],
            };
      changes.push({ type: "tool.set", tool: structuredClone(nextTool) });
      if (!existing) {
        const timelineItem = this.toolTimelineItem(content.id, Date.now());
        timelineItem.sequence = ++sequence;
        changes.push({ type: "timeline.append", item: structuredClone(timelineItem) });
      }
    }

    return changes;
  }

  private async interruptDraftAssistantMessage(): Promise<void> {
    const draft = this.draftAssistantMessage;
    if (draft?.message.role !== "assistant") {
      return;
    }

    const interruptedMessage = createInterruptedAssistantMessage(draft, this.runtime.persona.model);
    await this.runAgentStateMutation(() =>
      this.runtime.commitInterruptedAssistant(interruptedMessage, draft.id),
    );
  }

  private async cleanupFailure(error: unknown): Promise<SessionProtocolIdleReason> {
    const diagnostic = formatErrorDiagnostic(error);
    await this.enqueueMutation(async () => {
      await this.emitPatch("tool-run", recoveryChanges(this.committedSnapshot, true));
      // A sink failure can leave the runtime ahead of its last committed message.
      this.runtime.restoreState(this.readAgent(this.sessionId)!);
    });
    return { status: "failed", message: diagnostic };
  }
}

function formatErrorDiagnostic(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages.filter((message, index) => message && message !== messages[index - 1]).join(": ");
}

function idleReasonFromResult(result: AgentTurnResult): SessionProtocolIdleReason {
  if (result.blocked) return { status: "blocked", message: result.blocked.message };
  if (result.limitReached) return { status: "failed", message: result.limitReached.message };
  const message = result.finalMessage;
  if (result.aborted || message?.stopReason === "aborted") return { status: "interrupted" };
  if (result.skipped) return { status: "completed" };
  if (!message || message.stopReason === "pending" || message.stopReason === "deferred") {
    throw new Error("agent stopped without a final assistant message");
  }
  if (message.stopReason === "error") {
    return { status: "failed", message: message.errorMessage ?? "model request failed" };
  }
  return { status: "completed" };
}

function cloneSessionProtocolSnapshot(snapshot: SessionProtocolSnapshot): SessionProtocolSnapshot {
  return structuredClone(snapshot);
}

function buildAssistantContentAppendChange(
  previousDraft: SessionProtocolMessage,
  nextDraft: SessionProtocolMessage,
): SessionProtocolChange | undefined {
  if (
    previousDraft.id !== nextDraft.id ||
    previousDraft.message.role !== "assistant" ||
    nextDraft.message.role !== "assistant"
  ) {
    return undefined;
  }

  const previousContent = previousDraft.message.content;
  const nextContent = nextDraft.message.content;
  const previousStaticContent = previousContent.filter(
    (content) => content.type !== "text" && content.type !== "thinking",
  );
  const nextStaticContent = nextContent.filter(
    (content) => content.type !== "text" && content.type !== "thinking",
  );
  if (!isDeepStrictEqual(previousStaticContent, nextStaticContent)) {
    return undefined;
  }
  if (
    previousStaticContent.length > 0 &&
    (previousContent.length !== nextContent.length ||
      previousContent.some((content, index) => content.type !== nextContent[index]!.type))
  ) {
    return undefined;
  }

  const previousText = getAssistantDraftBlockText(previousDraft, "text");
  const nextText = getAssistantDraftBlockText(nextDraft, "text");
  const previousThinking = getAssistantDraftBlockText(previousDraft, "thinking");
  const nextThinking = getAssistantDraftBlockText(nextDraft, "thinking");
  if (!nextText.startsWith(previousText) || !nextThinking.startsWith(previousThinking)) {
    return undefined;
  }

  const text = nextText.slice(previousText.length);
  const thinking = nextThinking.slice(previousThinking.length);
  if (!text && !thinking) {
    return undefined;
  }

  return {
    type: "message.content.append",
    messageId: nextDraft.id,
    ...(text ? { text } : {}),
    ...(thinking ? { thinking } : {}),
    timestamp: nextDraft.message.timestamp,
  };
}

function assistantDraftContentEquals(
  previousDraft: SessionProtocolMessage,
  nextDraft: SessionProtocolMessage,
): boolean {
  return (
    previousDraft.id === nextDraft.id &&
    previousDraft.message.role === "assistant" &&
    nextDraft.message.role === "assistant" &&
    isDeepStrictEqual(previousDraft.message.content, nextDraft.message.content)
  );
}

function getAssistantDraftBlockText(
  message: SessionProtocolMessage,
  type: "text" | "thinking",
): string {
  if (message.message.role !== "assistant") {
    return "";
  }
  if (type === "text") {
    return message.message.content.find((item) => item.type === "text")?.text ?? "";
  }
  return message.message.content.find((item) => item.type === "thinking")?.thinking ?? "";
}

function recoveryChanges(
  snapshot: SessionProtocolSnapshot,
  mainOnly = false,
): SessionProtocolChange[] {
  const changes = recoverToolCalls(snapshot, snapshot.sessionId);
  const timestamp = Date.now();
  let revision =
    changes.find((c) => c.type === "agent-state.set")?.agentState.revision ??
    snapshot.agentState.revision;
  for (const entry of snapshot.messages) {
    if (entry.state !== "draft") continue;
    revision++;
    changes.push({
      type: "message.replace",
      message: interruptedDraft(entry, snapshot.bootstrap.model),
    });
  }
  for (const tool of Object.values(snapshot.tools)) {
    if (tool.status !== "streaming") continue;
    for (const id of tool.facetIds) changes.push({ type: "facet.remove", id });
    for (const item of snapshot.timeline.items) {
      if (
        (item.type === "tool" && item.toolId === tool.id) ||
        (item.type === "notice" &&
          item.notice.subject.type === "tool" &&
          item.notice.subject.id === tool.id)
      )
        changes.push({ type: "timeline.remove", id: item.id });
    }
    changes.push({ type: "tool.remove", id: tool.id });
  }
  for (const operation of Object.values(snapshot.operations)) {
    if (operation.status === "running")
      changes.push({
        type: "operation.set",
        operation: {
          ...operation,
          status: "cancelled",
          finishedAt: timestamp,
          reason: "session-recovered",
        },
      });
  }
  if (!mainOnly) {
    if (snapshot.lifecycle === "running")
      changes.push(
        { type: "lifecycle.set", lifecycle: "idle" },
        { type: "idle-reason.set", idleReason: { status: "interrupted" } },
      );
    for (const [id, conversation] of Object.entries(snapshot.conversations)) {
      const worker = snapshot.agents[id];
      const model = worker
        ? { ...snapshot.bootstrap.model, provider: worker.model.provider, id: worker.model.id }
        : snapshot.bootstrap.model;
      const recovered = recoverToolCalls(snapshot, id);
      changes.push(...recovered);
      const drafts = conversation.messages
        .filter((entry) => entry.state === "draft")
        .map((entry) => interruptedDraft(entry, model));
      const state =
        recovered.find((c) => c.type === "agent.messages")?.agentState ?? conversation.agentState;
      if (drafts.length)
        changes.push({
          type: "agent.messages",
          agentId: id,
          agentState: { ...state, revision: state.revision + drafts.length },
          messages: drafts,
        });
    }
    let sequence = snapshot.timeline.sequence;
    for (const { id, text } of snapshot.pendingUserMessages.messages) {
      revision++;
      changes.push(
        {
          type: "message.append",
          message: storedMessage({
            id,
            message: { role: "user", content: [{ type: "text", text }], timestamp },
          }),
        },
        {
          type: "timeline.append",
          item: {
            id: `timeline-message-${id}`,
            type: "message",
            messageId: id,
            createdAt: timestamp,
            sequence: ++sequence,
          },
        },
      );
    }
    if (snapshot.pendingUserMessages.messages.length)
      changes.push({
        type: "pending.set",
        pendingUserMessages: { revision: snapshot.pendingUserMessages.revision + 1, messages: [] },
      });
  }
  if (revision !== snapshot.agentState.revision)
    changes.push({ type: "agent-state.set", agentState: { ...snapshot.agentState, revision } });
  return changes;
}

function interruptedDraft(
  entry: SessionProtocolMessage,
  model: SessionProtocolModelSnapshot,
): SessionProtocolMessage {
  return {
    id: entry.id,
    state: "interrupted",
    modelVisible: true,
    message: createInterruptedAssistantMessage(entry, model),
  };
}

function createInterruptedAssistantMessage(
  draft: SessionProtocolMessage,
  model: Pick<SessionProtocolModelSnapshot, "api" | "provider" | "id">,
): AssistantMessage {
  if (draft.message.role !== "assistant") {
    throw new Error(`cannot interrupt non-assistant message '${draft.id}'`);
  }
  return {
    role: "assistant",
    content: structuredClone(draft.message.content),
    api: model.api as AssistantMessage["api"],
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "aborted",
    timestamp: draft.message.timestamp,
  };
}

function agentRunFromSubagentEvent(event: SubagentEvent): SessionProtocolAgentRun {
  return structuredClone(event.state);
}

function cloneResolvedBootstrap(
  bootstrap: LocalSessionResolvedBootstrap,
): LocalSessionResolvedBootstrap {
  return {
    initialAutoCompactThresholdTokens: bootstrap.initialAutoCompactThresholdTokens,
    persona: clonePersona(bootstrap.persona),
    discoveredSkills: structuredClone(bootstrap.discoveredSkills),
    personas: bootstrap.personas.map(clonePersona),
    prompts: promptReferences(bootstrap.prompts),
    modelResolver: bootstrap.modelResolver,
    config: structuredClone(bootstrap.config),
  };
}

function createContentCatalogSnapshot(
  bootstrap: LocalSessionResolvedBootstrap,
  mcp: SessionProtocolContentCatalogSnapshot["mcp"],
): SessionProtocolContentCatalogSnapshot {
  return {
    personas: bootstrap.personas.map(personaSnapshotFromPersona),
    prompts: bootstrap.prompts.map((prompt) => ({
      id: prompt.id,
      label: prompt.label,
    })),
    skills: bootstrap.discoveredSkills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      path: skill.path,
    })),
    mcp: structuredClone(mcp),
    speechVocabulary: [...bootstrap.config.speechVocabulary],
  };
}

function unavailablePersona(snapshot: SessionProtocolSnapshot): Persona {
  const id = snapshot.settings.personaId;
  return {
    id,
    label: id,
    source: "user",
    systemPrompt: "",
    settings: {},
    subagentLaunchModels: [],
    model: snapshot.bootstrap.model as Model<Api>,
  };
}

function restoreSelection(
  snapshot: SessionProtocolSnapshot,
  personas: Persona[],
  resolver: LoadedModelResolver,
): Pick<LocalSessionResolvedBootstrap, "persona" | "selectionError"> {
  const { personaId, reasoning, serviceTier } = snapshot.settings;
  const selected = personas.find((persona) => persona.id.toLowerCase() === personaId.toLowerCase());
  const model = snapshot.bootstrap.model;
  const persona = selected ? clonePersona(selected) : unavailablePersona(snapshot);
  let selectionError: string | undefined;
  if (!selected) {
    selectionError = `persona '${personaId}' is unavailable. select a persona to continue`;
  } else if (persona.model.provider !== model.provider || persona.model.id !== model.id) {
    // resolveModel can synthesize unknown model IDs. Only a catalog entry can restore a pin.
    const pinned = resolver.resolveConfiguredModel(model.provider, model.id);
    if (!pinned)
      selectionError = `model '${model.provider}/${model.id}' is unavailable. select a persona to continue`;
    persona.model = pinned ?? (model as Model<Api>);
  }
  if (reasoning !== undefined) persona.settings.reasoning = reasoning;
  if (serviceTier !== undefined) persona.settings.serviceTier = serviceTier;
  return { persona, selectionError };
}

function clonePersona(persona: Persona): Persona {
  return structuredClone(persona);
}

function personaSnapshotFromPersona(persona: Persona): SessionProtocolPersonaSnapshot {
  return {
    id: persona.id,
    label: persona.label,
    ...(persona.description !== undefined ? { description: persona.description } : {}),
    ...(persona.allowedReasoningLevels
      ? { allowedReasoningLevels: [...persona.allowedReasoningLevels] }
      : {}),
    subagentLaunchModels: [...persona.subagentLaunchModels],
    source: persona.source,
  };
}

function modelSnapshotFromModel(model: Model<Api>): SessionProtocolModelSnapshot {
  const thinkingLevelMap = model.thinkingLevelMap
    ? Object.fromEntries(
        Object.entries(model.thinkingLevelMap).filter((entry) => entry[1] !== undefined),
      )
    : undefined;
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    provider: model.provider,
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    ...(thinkingLevelMap && Object.keys(thinkingLevelMap).length > 0 ? { thinkingLevelMap } : {}),
    input: [...model.input],
    cost: {
      ...model.cost,
      ...(model.cost.tiers ? { tiers: model.cost.tiers.map((tier) => ({ ...tier })) } : {}),
    },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.compat !== undefined ? { compat: structuredClone(model.compat) } : {}),
  };
}
