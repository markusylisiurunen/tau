import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentEvent } from "../core/agent/events.js";
import type { InboxStore } from "../core/agent/notification_inbox.js";
import { AgentScheduler, formatErrorDiagnostic } from "../core/agent/scheduler.js";
import { AutomationError } from "../core/automations.js";
import { parsePrompt } from "../core/config/content_loader.js";
import type { SessionRuntimeConfigResult } from "../core/config/runtime.js";
import { AgentHistoryRecorder } from "../core/history/agent_history_recorder.js";
import type { HistoryManager } from "../core/history/history_manager.js";
import { HistoryRecorder } from "../core/history/recorder.js";
import type { HistoryRemoteTarget } from "../core/history/types.js";
import { McpManager } from "../core/mcp/manager.js";
import type { LoadedModelResolver, ModelResolver } from "../core/models/catalog.js";
import { PersonaSelectionError, resolvePersonaSelection } from "../core/persona_selection.js";
import { captureSettings } from "../core/runtime/agent_config.js";
import {
  ChatRuntime,
  type ChatRuntimeEnvironment,
  personaFromConfig,
} from "../core/runtime/chat_runtime.js";
import type { CoreDeps } from "../core/runtime/deps.js";
import { createRuntimePromptContext } from "../core/runtime/runtime_bootstrap.js";
import type { AutoCompactDefaults } from "../core/session/auto_compaction_threshold.js";
import { AgentRequestError } from "../core/subagents/errors.js";
import { parseSubagentLaunchModel } from "../core/subagents/launch_model.js";
import type { ResolveSubagentPrompt, SubagentEvent } from "../core/subagents/types.js";
import type { ToolActivity } from "../core/tools/activity.js";
import { MAX_COMMAND_CAPTURE_BYTES } from "../core/tools/execution_backend.js";
import { buildToolRunPresentation } from "../core/tools/presentation.js";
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
} from "../execution/execution_environment.js";
import type { AutomationCommand } from "../protocol/automations.js";
import { type NotificationBatch, NotificationsDisabledError } from "../protocol/notifications.js";
import type {
  SessionProtocolAutocompletePathsParams,
  SessionProtocolAutocompletePathsResult,
  SessionProtocolCancelPendingMessagesResult,
  SessionProtocolClientToolPresentation,
  SessionProtocolClientToolResult,
  SessionProtocolCompactResult,
  SessionProtocolContentCatalogSnapshot,
  SessionProtocolCreateParams,
  SessionProtocolDeltaMessage,
  SessionProtocolEphemeralCloseResult,
  SessionProtocolEphemeralCreateParams,
  SessionProtocolEphemeralCreateResult,
  SessionProtocolEphemeralMessage,
  SessionProtocolEphemeralSubmitParams,
  SessionProtocolEphemeralSubmitResult,
  SessionProtocolEvent,
  SessionProtocolExecParams,
  SessionProtocolExecResult,
  SessionProtocolIdleReason,
  SessionProtocolInterruptResult,
  SessionProtocolInterruptSubagentResult,
  SessionProtocolLoadStatus,
  SessionProtocolNativeAgentConfig,
  SessionProtocolPendingUserMessage,
  SessionProtocolPersonaOverrides,
  SessionProtocolPersonaSnapshot,
  SessionProtocolReloadResult,
  SessionProtocolResolvePromptParams,
  SessionProtocolResolvePromptResult,
  SessionProtocolResultByMethod,
  SessionProtocolSampleParams,
  SessionProtocolSampleResult,
  SessionProtocolSendParams,
  SessionProtocolSendResult,
  SessionProtocolSessionSummary,
  SessionProtocolSettingsUpdateResult,
  SessionProtocolSnapshot,
  SessionProtocolSubagentActivitiesEvent,
  SessionProtocolSubagentActivitiesMessage,
  SessionProtocolSubagentActivitiesState,
} from "../protocol/session_protocol.js";
import {
  applySessionBatch,
  applySessionProtocolDelta,
  createInitialSessionBatch,
  createSessionProtocolDeltaMessage,
  createSessionProtocolEphemeralMessage,
  createSessionProtocolSubagentActivitiesMessage,
  durableSessionBatch,
  mainAgent,
  nativeAgent,
  parseAutoCompactThresholdTokens,
  parseSessionAttributes,
  pendingUserText,
  projectSessionProtocolNoticePresentation,
  projectSessionProtocolSubagentActivity,
  SESSION_PROTOCOL_MAX_RETENTION_MS,
  SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES,
} from "../protocol/session_protocol.js";
import type { SessionStore } from "../store/session_store.js";
import { ClientToolBroker } from "./client_tool_broker.js";
import { createExecutionEnvironmentSubagentPromptResolver } from "./execution_runtime.js";
import { HostedEphemeralAgentSession } from "./hosted_ephemeral_agent_session.js";
import { type ReadOnlySession, readOnlySession } from "./read_only_session.js";
import { promptReferences, type SessionBootstrap } from "./session_bootstrap.js";
import {
  assistantCompleted,
  readAgent,
  recoverSession,
  recoveryEvents,
  sessionTranscript,
  toolCompleted,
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

export type LocalSessionResolvedBootstrap = SessionBootstrap & {
  selectionError?: string;
  resolveSavedModel: ModelResolver;
};

export type LocalSessionBootstrapResolver = (args: {
  cwd: string;
  runtime: SessionRuntimeConfigResult;
  recoveredPersona?: Persona;
}) => SessionBootstrap;

export type LocalSessionHostSessionOptions = {
  autoCompactDefaults?: AutoCompactDefaults;
  executionEnvironmentResolver: ExecutionEnvironmentResolver;
  includeAgentContext: boolean;
  environment: ChatRuntimeEnvironment;
  getModelResolver: () => LoadedModelResolver;
  recordUsage?: UsageRecorder;
  deps?: CoreDeps;
} & (
  | { defaultBootstrap: SessionBootstrap; resolveSessionBootstrap?: never }
  | { defaultBootstrap?: never; resolveSessionBootstrap: LocalSessionBootstrapResolver }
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

type SessionHandle = LocalHostedSessionHandle | ReadOnlySession;

function hasActivity(values: Record<string, number | boolean | null>) {
  return Object.values(values).some(Boolean);
}

type SessionSource =
  | { input: SessionProtocolCreateParams; snapshot?: never }
  | { input?: never; snapshot: SessionProtocolSnapshot };

export class LocalSessionHost implements TauSessionHost {
  private readonly sessions = new Map<string, SessionHandle>();
  private readonly sessionReferences = new Map<SessionHandle, number>();
  private readonly sessionEvictions = new Map<string, Promise<void>>();
  private readonly disposalFailures = new Map<string, unknown>();
  private readonly retention = new Map<
    SessionHandle,
    { until: number; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly openingSessions = new Map<string, Promise<SessionHandle | undefined>>();
  private readonly store: SessionStore;
  private readonly leaseReleases = new Map<string, Promise<void>>();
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
      hostedSession = await this.createLocalSessionHandle(sessionId, lease, executionEnvironment, {
        input,
      });
    } catch (error) {
      await lease?.release();
      if (!this.sessionsHasExecutionEnvironment(executionEnvironment)) {
        await executionEnvironment.dispose();
      }
      throw error;
    }

    if (this.shuttingDown) {
      await hostedSession.dispose();
      throw new Error("local session host is shut down");
    }

    this.sessions.set(sessionId, hostedSession);
    return this.retainSession(hostedSession);
  }

  private async restoreRuntime(
    snapshot: SessionProtocolSnapshot,
    lease: SessionLease,
  ): Promise<SessionHandle | undefined> {
    const { sessionId } = snapshot;
    let environment: ExecutionEnvironment | undefined;
    try {
      environment = await this.sessionOptions.executionEnvironmentResolver.restore(
        snapshot.executionEnvironment,
      );
      if (!this.shuttingDown) {
        return await this.createLocalSessionHandle(sessionId, lease, environment, { snapshot });
      }
    } catch (error) {
      if (environment) await this.disposeRecoveredEnvironment(sessionId, environment);
      const reason = `failed to start session runtime: ${formatErrorDiagnostic(error)}`;
      const session = readOnlySession(snapshot, reason, async () => {
        this.removeSession(session);
        try {
          await lease.release();
        } catch (error) {
          this.disposalFailures.set(sessionId, error);
          throw error;
        }
      });
      return session;
    }
    await this.disposeRecoveredEnvironment(sessionId, environment);
    return undefined;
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
    { input, snapshot }: SessionSource,
  ): Promise<LocalHostedSessionHandle> {
    const {
      machine,
      runtime: config,
      promptBootstrap,
    } = await executionEnvironment.inspectSession({
      includeAgentContext: !snapshot && this.sessionOptions.includeAgentContext,
      modelResolver: this.sessionOptions.getModelResolver(),
    });
    const { cwd, kind } = executionEnvironment.snapshot();
    const attributes = snapshot
      ? snapshot.attributes
      : parseSessionAttributes({ ...input.attributes, machine, cwd });
    const createdAt = snapshot?.createdAt ?? this.sessionOptions.environment.now();
    const { defaultBootstrap, resolveSessionBootstrap } = this.sessionOptions;
    const restored = snapshot && mainAgent(snapshot);
    const resolveSavedModel = savedModelResolver(
      config.bootstrap.modelResolver,
      defaultBootstrap ?? config,
    );
    const selection = restored && restoreSelection(restored, resolveSavedModel);
    const bootstrap = cloneResolvedBootstrap(
      defaultBootstrap ??
        resolveSessionBootstrap({ cwd, runtime: config, recoveredPersona: selection?.persona }),
      resolveSavedModel,
    );
    if (selection) Object.assign(bootstrap, selection);
    if (input) this.applyCreateParamsToBootstrap(bootstrap, input);

    const mcp = new McpManager(kind === "local" ? bootstrap.config.mcpServers : {});
    let hostedSession: LocalHostedSessionHandle;
    const resolveSubagentPrompt = createExecutionEnvironmentSubagentPromptResolver({
      sessionId,
      executionEnvironment,
      sessionStartedAt: createdAt,
      mcpServers: () => runtime.mcp.listServers(),
    });
    const automationsEnabled = snapshot?.automationsEnabled ?? input?.automations ?? true;
    const runtime: ChatRuntime = ChatRuntime.create({
      automations: automationsEnabled,
      restored,
      sessionId,
      createdAt,
      persona: bootstrap.persona,
      autoCompactDefaults: this.sessionOptions.autoCompactDefaults,
      notifications: restored?.settings.notifications ?? input?.notifications ?? true,
      backend: executionEnvironment.getToolExecutionBackend(),
      clientTools: () => this.clientToolBroker.getToolDefinitions(sessionId),
      modelResolver: bootstrap.modelResolver,
      resolveSubagentPrompt,
      promptContext: createRuntimePromptContext(promptBootstrap, bootstrap.discoveredSkills),
      eventSink: async (event) => await hostedSession.enqueueRuntimeEvent(event),
      subagentEventSink: async (event) => await hostedSession.recordSubagentEvent(event),
      history: this.history.query(this.historyRemote),
      inboxStore: {
        entries: () => hostedSession.inboxStore.entries(),
        commit: (change) => hostedSession.inboxStore.commit(change),
        onError: (error) => hostedSession.inboxStore.onError(error),
      },
      subagentStates: {
        transcript: (id) => hostedSession.transcript(id),
        read: (id) => hostedSession?.readAgent(id),
        pending: (id) => hostedSession.pendingInputs(id),
        recover: (id) => hostedSession.recoverExecution(id),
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

    try {
      let initial: SessionProtocolSnapshot;
      if (snapshot) initial = snapshot;
      else {
        runtime.setAutoCompactThreshold(
          input.autoCompactThresholdTokens !== undefined
            ? input.autoCompactThresholdTokens
            : (bootstrap.initialAutoCompactThresholdTokens ?? null),
        );
        const header = { sessionId, executionEnvironment: executionEnvironment.snapshot() };
        const batch = createInitialSessionBatch({
          automationsEnabled,
          sessionId,
          attributes,
          timestamp: createdAt,
          catalog: createContentCatalogSnapshot(bootstrap, kind, mcp),
          config: runtime.agentConfig,
        });
        initial = applySessionBatch(header, batch);
        await this.store.commitSessionBatch(header, batch);
      }
      const historyWriter = this.history.openSession(
        { sessionId, attributes, createdAt },
        this.historyRemote,
      );
      hostedSession = new LocalHostedSessionHandle(
        runtime,
        bootstrap,
        this.sessionOptions.getModelResolver,
        this.sessionOptions.includeAgentContext,
        executionEnvironment,
        this.store,
        new AgentHistoryRecorder(historyWriter),
        resolveSubagentPrompt,
        initial,
        (session) => this.scheduleEviction(session),
        this.sessionOptions.recordUsage ?? appendUsageLogEntry,
        lease,
        (session, error) => this.removeSession(session, error),
      );
      runtime.notifications?.start();
      return hostedSession;
    } catch (error) {
      runtime.dispose();
      await Promise.all([runtime.jobs.dispose(), mcp.close()]);
      throw error;
    }
  }

  private async acquireSessionLease(sessionId: string): Promise<SessionLease> {
    await this.leaseReleases.get(sessionId);
    const release = await this.store.acquireSession(sessionId);
    return {
      release: async () => {
        // A failed history write must keep the lease and block a second writer.
        const settlement = this.history.settleSession(sessionId).then(release);
        this.leaseReleases.set(sessionId, settlement);
        await settlement;
        this.leaseReleases.delete(sessionId);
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

  async observeSession(sessionId: string): Promise<TauHostedSession | undefined> {
    this.assertHostActive();
    const liveSession = this.sessions.get(sessionId);
    if (liveSession) {
      return this.retainSession(liveSession);
    }

    const opening = this.openingSessions.get(sessionId) ?? this.openSession(sessionId);
    this.openingSessions.set(sessionId, opening);
    try {
      const session = await opening;
      return session ? this.retainSession(session) : undefined;
    } finally {
      this.openingSessions.delete(sessionId);
    }
  }

  private async openSession(sessionId: string): Promise<SessionHandle | undefined> {
    await this.sessionEvictions.get(sessionId);
    if (this.shuttingDown) return undefined;

    const lease = await this.acquireSessionLease(sessionId);
    let session: SessionHandle | undefined;
    try {
      const stored = await this.store.loadSession(sessionId);
      if (!stored) return undefined;
      const snapshot = await recoverSession(this.store, stored);
      if (this.shuttingDown) return undefined;

      session = await this.restoreRuntime(snapshot, lease);
      if (!session) return undefined;
      if (session instanceof LocalHostedSessionHandle) await session.reconcileRecoveredState();
      if (this.shuttingDown) return undefined;
      this.sessions.set(sessionId, session);
      return session;
    } finally {
      if (!session) await lease.release();
      else if (!this.sessions.has(sessionId)) await session.dispose();
    }
  }

  private removeSession(session: SessionHandle, error?: unknown): void {
    if (error) this.disposalFailures.set(session.sessionId, error);
    this.sessions.delete(session.sessionId);
    this.sessionReferences.delete(session);
    const retention = this.retention.get(session);
    if (retention) clearTimeout(retention.timer);
    this.retention.delete(session);
  }

  private retainSession<T extends SessionHandle>(session: T): T {
    this.sessionReferences.set(session, (this.sessionReferences.get(session) ?? 0) + 1);
    return session;
  }

  releaseSession(session: TauHostedSession): void {
    const hostedSession = this.sessions.get(session.sessionId);
    if (hostedSession !== session) return;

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
    const session = this.sessions.get(sessionId);
    if (!(session instanceof LocalHostedSessionHandle)) {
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

  loadStatus(sessionId: string): SessionProtocolLoadStatus {
    this.assertHostActive();
    const live = this.liveStatus(sessionId);
    if (live) return live;
    if (this.sessionEvictions.has(sessionId)) return { state: "disposing" };
    if (this.disposalFailures.has(sessionId)) return { state: "disposalFailed" };
    return { state: "unloaded" };
  }

  async collectSession(
    sessionId: string,
  ): Promise<SessionProtocolResultByMethod["session.collect"]> {
    this.assertHostActive();
    const status = this.liveStatus(sessionId);
    if (status) {
      if (status.state === "opening" || hasActivity(status.holds) || hasActivity(status.work))
        return { disposed: false, status };
      this.scheduleEviction(this.sessions.get(sessionId)!);
    }
    while (this.sessionEvictions.has(sessionId)) await this.sessionEvictions.get(sessionId);
    if (this.disposalFailures.has(sessionId)) throw this.disposalFailures.get(sessionId);
    const remaining = this.liveStatus(sessionId);
    return remaining ? { disposed: false, status: remaining } : { disposed: true };
  }

  private liveStatus(sessionId: string) {
    if (this.openingSessions.has(sessionId)) return { state: "opening" } as const;
    const session = this.sessions.get(sessionId);
    if (session)
      return { state: "loaded", holds: this.holds(session), work: session.work } as const;
  }

  private holds(session: SessionHandle) {
    const runtime = session instanceof LocalHostedSessionHandle ? session.runtime : undefined;
    const until = this.retention.get(session)?.until;
    return {
      clients: this.sessionReferences.get(session) ?? 0,
      retainedUntil: until !== undefined && until > Date.now() ? until : null,
      automations: runtime?.automations?.activeCount ?? 0,
      scheduledReminders: runtime?.notifications?.scheduledCount ?? 0,
    };
  }

  private scheduleEviction(session: SessionHandle): void {
    const { sessionId } = session;
    if (
      this.sessionEvictions.has(sessionId) ||
      hasActivity(this.holds(session)) ||
      this.shuttingDown
    )
      return;
    const eviction = this.evictReleasedSession(session);
    this.sessionEvictions.set(sessionId, eviction);
    void eviction.then(
      () => {
        this.sessionEvictions.delete(sessionId);
        if (this.sessions.get(sessionId) === session && !session.isDisposed) {
          this.scheduleEviction(session);
        }
      },
      () => this.sessionEvictions.delete(sessionId),
    );
  }

  private async evictReleasedSession(session: SessionHandle): Promise<void> {
    if (session instanceof LocalHostedSessionHandle) {
      do {
        await session.runtime.jobs.waitForIdle();
        await session.runtime.supervisor.waitForIdle();
        await session.waitForActiveWork();
        if (this.shuttingDown || session.isDisposed || hasActivity(this.holds(session))) return;
      } while (hasActivity(session.work));
    }

    this.removeSession(session);
    await session.dispose();
  }

  async listSessions(): Promise<SessionProtocolSessionSummary[]> {
    this.assertHostActive();
    for (const session of this.sessions.values()) {
      if (session instanceof LocalHostedSessionHandle) await session.waitForMutations();
    }
    const snapshots = await this.store.listSessionHeaders();
    return snapshots.map(({ sessionId, lifecycle }) => ({
      sessionId,
      lifecycle: this.sessions.has(sessionId) ? lifecycle : "idle",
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

    const recoveryResults = await Promise.allSettled(this.openingSessions.values());
    for (const result of recoveryResults) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }

    for (const session of this.sessions.values()) {
      session.interruptActiveWork();
    }

    const settlementResults = await Promise.allSettled(
      [...this.sessions.values()].map((session) => session.waitForActiveWork()),
    );
    for (const result of settlementResults) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }

    for (const session of this.sessions.values()) {
      try {
        if (session instanceof LocalHostedSessionHandle) await session.snapshot();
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

  private assertHostActive(): void {
    if (this.shuttingDown) {
      throw new Error("local session host is shut down");
    }
  }

  private sessionsHasExecutionEnvironment(executionEnvironment: ExecutionEnvironment): boolean {
    for (const session of this.sessions.values()) {
      if (
        session instanceof LocalHostedSessionHandle &&
        session.hasExecutionEnvironment(executionEnvironment)
      ) {
        return true;
      }
    }
    return false;
  }
}

type SessionLease = { release(): Promise<void> };

function previewUpdate(previous: string, next: string) {
  return next.startsWith(previous) ? { append: next.slice(previous.length) } : { replace: next };
}

function inputAccepted(
  agentId: string,
  input: SessionProtocolPendingUserMessage,
  timestamp: number,
  clientKey?: string,
): SessionProtocolEvent {
  return {
    type: "input.accepted",
    agentId,
    timestamp,
    messageId: input.id,
    mode: input.mode,
    content: input.content,
    ...(clientKey !== undefined ? { clientKey } : {}),
  };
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
  private readonly scheduler = new AgentScheduler({
    pending: () => this.pendingInputs(this.sessionId),
    accept: async (input, clientKey) => {
      await this.enqueueMutation(() => {
        const agentId = this.sessionId;
        const timestamp = Date.now();
        const events = [inputAccepted(agentId, input, timestamp, clientKey)];
        if (!this.isRunning) events.push({ type: "agent.started", agentId, timestamp });
        return this.commitEvents(events);
      });
      this.notificationWakePaused = false;
    },
    cancel: async (messageIds, interrupt) => {
      await this.enqueueMutation(() => {
        const agentId = this.sessionId;
        const timestamp = Date.now();
        const events: SessionProtocolEvent[] = [];
        if (messageIds.length)
          events.push({ type: "input.cancelled", agentId, timestamp, messageIds });
        if (interrupt && !mainAgent(this.committedSnapshot).execution?.interruptRequested)
          events.push({ type: "agent.interruptRequested", agentId, timestamp });
        return this.commitEvents(events);
      });
    },
    runTurn: (options) => this.runtime.runTurn(options),
    interrupt: () => {
      this.notificationWakePaused = true;
      this.runtime.interruptTurn();
    },
    record: async (input, clientKey) => {
      await this.runtime.commitUserText(pendingUserText(input), {
        historyEntryId: input.id,
        clientKey,
      });
    },
    recover: () => this.recoverExecution(this.sessionId),
    idle: (reason) => this.setIdle(reason),
    failure: (error) =>
      this.enqueueMutation(() =>
        this.markUnavailable(this.sessionId, formatErrorDiagnostic(error)),
      ).catch((cause) => this.invalidateProjection(cause)),
  });
  private maintenance?: AbortController;
  // A missing model also makes the agent unavailable, but a persona switch can repair it.
  private recoveryRequired = false;
  private disposePromise?: Promise<void>;
  private disposing = false;
  private projectionFailure?: Error;
  private disposed = false;

  constructor(
    readonly runtime: ChatRuntime,
    private bootstrap: LocalSessionResolvedBootstrap,
    private readonly getModelResolver: () => LoadedModelResolver,
    private readonly includeAgentContext: boolean,
    private readonly executionEnvironment: ExecutionEnvironment,
    private readonly store: SessionStore,
    private readonly historyRecorder: AgentHistoryRecorder,
    private readonly resolveSubagentPrompt: ResolveSubagentPrompt,
    committedSnapshot: SessionProtocolSnapshot,
    release: (session: LocalHostedSessionHandle) => void,
    private readonly recordUsage: UsageRecorder,
    private readonly lease: SessionLease,
    private readonly removeFromHost: (
      session: LocalHostedSessionHandle,
      error?: AggregateError,
    ) => void,
  ) {
    const reason = mainAgent(committedSnapshot).idleReason;
    this.committedSnapshot = committedSnapshot;
    // Recovery pauses even reminders whose deadlines are still in the future.
    this.notificationWakePaused =
      committedSnapshot.inbox.some((entry) => !entry.read && !entry.delivered) ||
      (!!reason && reason.status !== "completed");
    const automations = runtime.automations;
    automations?.bind(async (instances, failure) => {
      const timestamp = Date.now();
      const update: SessionProtocolEvent = {
        type: "automations.changed",
        agentId: this.sessionId,
        timestamp,
        instances,
      };
      const events: SessionProtocolEvent[] = [update];
      if (failure) {
        const { instanceId, runId, error } = failure;
        events.push({
          type: "notice.recorded",
          agentId: this.sessionId,
          timestamp,
          noticeId: `automation:${runId}`,
          kind: "automationFailed",
          instanceId,
          runId,
          severity: "error",
          ...projectSessionProtocolNoticePresentation(`automation ${instanceId} failed`, [
            `run ${runId}`,
            error.trim(),
          ]),
        });
      }
      try {
        await this.enqueueMutation(async () => {
          try {
            await this.commitEvents(events);
          } catch (error) {
            if (!failure) throw error;
            // Live state must advance even if the durable notice could not be saved.
            await this.commitEvents([update]);
            this.reportError("save automation failure notice", error);
          }
        });
      } finally {
        if (!this.disposing) release(this);
      }
    });
    this.unsubscribeNotifications =
      runtime.notifications?.subscribe(() => {
        this.scheduleNotificationWake();
        release(this);
      }) ?? (() => {});
    this.persistedRevision = committedSnapshot.revision;
  }

  readonly inboxStore: InboxStore = {
    entries: () => this.committedSnapshot.inbox,
    commit: (change) =>
      this.trackActiveWork(() =>
        this.enqueueMutation(() =>
          this.commitEvents([
            { type: "inbox.changed", agentId: this.sessionId, timestamp: Date.now(), change },
          ]),
        ),
      ),
    onError: (error) => this.reportError("save notification", error),
  };

  get work() {
    return {
      mainAgent: this.scheduler.running || this.runtime.isTurnRunning,
      subagents: this.runtime.supervisor.getActiveCount(),
      ...this.runtime.jobs.activity,
      operations: this.activeWorkPromises.size,
    };
  }

  private get isRunning(): boolean {
    return this.committedSnapshot.agents[this.sessionId]!.lifecycle === "running";
  }

  private assertExecutionAvailable(): void {
    if (this.recoveryRequired)
      throw new SessionRuntimeNotLoadedError(this.committedSnapshot.unavailable[this.sessionId]);
  }

  private assertIdle(): void {
    this.assertActive();
    this.assertExecutionAvailable();
    if (this.isRunning || this.runtime.isTurnRunning || this.maintenance)
      throw new SessionBusyError("session is busy");
  }

  private assertSelectionAvailable(): void {
    if (this.bootstrap.selectionError)
      throw new PersonaSelectionError(this.bootstrap.selectionError);
  }

  private reportError(operation: string, error: unknown) {
    this.emitEphemeral(
      createSessionProtocolEphemeralMessage({
        sessionId: this.sessionId,
        event: {
          type: "feedback.notice",
          presentation: "footer",
          tone: "error",
          durationMs: 5000,
          title: projectSessionProtocolNoticePresentation(
            `failed to ${operation}: ${formatErrorDiagnostic(error)}`,
          ).title,
        },
      }),
    );
  }

  private canWakeForNotifications(): boolean {
    return (
      !this.disposing &&
      !this.disposed &&
      !this.notificationWakePaused &&
      !this.maintenance &&
      !this.isRunning &&
      !this.committedSnapshot.unavailable[this.sessionId] &&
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
          await this.start("notification");
        } catch (error) {
          this.notificationWakePaused = true;
          this.reportError("start notification", error);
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

  pendingInputs(id: string): readonly SessionProtocolPendingUserMessage[] {
    return this.committedSnapshot.agents[id]?.pendingUserMessages.messages ?? [];
  }

  recoverExecution(id: string): Promise<void> {
    return this.enqueueMutation(() => this.recoverAgent(id));
  }

  private admit<T>(operation: () => Promise<T>): Promise<T> {
    return this.scheduler.admit(operation);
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
        this.assertExecutionAvailable();
        if (this.maintenance) throw new SessionBusyError("session is compacting");
        if (this.scheduler.stopping) throw new SessionBusyError("session is stopping");
        if (mode !== "record") this.assertSelectionAvailable();
        return { messageId: await this.scheduler.send(text, mode, clientKey) };
      }),
    );
  }

  async notify(messages: NotificationBatch) {
    this.assertActive();
    const inbox = this.runtime.notifications;
    if (!inbox)
      throw new NotificationsDisabledError("notifications are turned off for this session");
    await inbox.send(messages);
    return null;
  }

  async cancelNotification(notificationId: string) {
    this.assertActive();
    return this.runtime.notifications?.cancel(notificationId) ?? false;
  }

  async processPendingNotifications() {
    return this.admit(async () => {
      this.assertActive();
      this.notificationWakePaused = false;
      if (!this.canWakeForNotifications()) return false;
      await this.start("notification");
      return true;
    });
  }

  private requireAutomations() {
    this.assertActive();
    if (!this.runtime.automations)
      throw new AutomationError("automations are turned off for this session");
    return this.runtime.automations;
  }

  async automations(command: AutomationCommand) {
    const automations = this.requireAutomations();
    if (command.action === "enable" || command.action === "run") this.assertExecutionAvailable();
    return this.trackActiveWork(async () => {
      switch (command.action) {
        case "list":
          return automations.list();
        case "enable":
          return [
            await automations.enable(
              "options" in command ? command.options : { name: command.id },
              "user",
            ),
          ];
        case "run":
          return [await automations.run(command.id, "user")];
        case "disable":
          return [await automations.disable(command.id, "user")];
        case "inspect":
          return [automations.inspect(command.id)];
      }
    });
  }

  async listAutomationRuns(instanceId?: string) {
    return this.requireAutomations().runs.list(instanceId);
  }

  async readAutomationRun(runId: string) {
    return this.requireAutomations().runs.read(runId);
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
        await this.start("retry");
      }),
    );
  }

  private async start(source: "notification" | "retry"): Promise<void> {
    await this.enqueueMutation(() =>
      this.commitEvents([
        { type: "agent.started", agentId: this.sessionId, timestamp: Date.now() },
      ]),
    );
    this.notificationWakePaused = false;
    this.scheduler.start(source);
  }

  private async setIdle(reason: SessionProtocolIdleReason): Promise<void> {
    this.notificationWakePaused = reason.status !== "completed";
    await this.enqueueMutation(() =>
      this.commitEvents([
        { type: "agent.idle", agentId: this.sessionId, reason, timestamp: Date.now() },
      ]),
    );
    this.scheduleNotificationWake();
  }

  async cancelPendingMessages(): Promise<SessionProtocolCancelPendingMessagesResult> {
    this.assertActive();
    return await this.admit(async () => ({ cancelled: await this.scheduler.cancel(false) }));
  }

  async interrupt(): Promise<SessionProtocolInterruptResult> {
    this.assertActive();
    return await this.admit(async () => {
      if (this.maintenance) return { interrupted: this.stopMain(), cancelled: [] };
      const interrupted = this.scheduler.running;
      return { interrupted, cancelled: await this.scheduler.cancel(true) };
    });
  }

  private stopMain(): boolean {
    if (this.maintenance) {
      this.maintenance.abort();
      return true;
    }
    return this.scheduler.stop();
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
    do {
      await Promise.allSettled([...this.activeWorkPromises]);
      await this.scheduler.waitForIdle();
    } while (this.activeWorkPromises.size);
    await this.waitForMutations();
  }

  waitForMutations(): Promise<void> {
    return this.mutationQueue;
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
    return await this.runActiveWork(async (signal) => {
      const { sample } = await this.enqueueMutation(() => {
        this.assertSelectionAvailable();
        return { sample: this.runtime.sample({ ...options, signal }) };
      });
      return { message: await sample };
    }, options.signal);
  }

  async setAutoCompactThreshold(
    thresholdTokens: number | null,
  ): Promise<SessionProtocolSettingsUpdateResult> {
    parseAutoCompactThresholdTokens(thresholdTokens);
    return await this.updateSettings({ thresholdTokens });
  }

  async setReasoning(reasoning: ReasoningEffort): Promise<SessionProtocolSettingsUpdateResult> {
    return await this.updateSettings({ reasoning });
  }

  private async updateSettings(
    update: { reasoning: ReasoningEffort } | { thresholdTokens: number | null },
  ): Promise<SessionProtocolSettingsUpdateResult> {
    this.assertActive();
    return await this.enqueueMutation(async () => {
      this.assertExecutionAvailable();
      const agent = mainAgent(this.committedSnapshot);
      const settings =
        "reasoning" in update
          ? { ...agent.settings, reasoning: update.reasoning }
          : captureSettings(
              this.runtime.persona,
              agent.policy,
              update.thresholdTokens,
              agent.settings.notifications,
            );
      if (!isDeepStrictEqual(settings, agent.settings)) {
        // An active turn can bind the next model call while persistence is pending.
        await this.commitEvents([
          { type: "settings.changed", agentId: agent.id, timestamp: Date.now(), settings },
        ]);
        if ("reasoning" in update) this.runtime.setReasoning(update.reasoning);
        else this.runtime.setAutoCompactThreshold(update.thresholdTokens);
      }
      return { revision: this.committedSnapshot.revision, settings: structuredClone(settings) };
    });
  }

  async setPersona(
    personaId: string | null,
    overrides?: SessionProtocolPersonaOverrides,
  ): Promise<SessionProtocolResultByMethod["session.setPersona"]> {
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

  private assertReloadIdle(): void {
    this.assertIdle();
    if (
      this.runtime.supervisor.getActiveCount() ||
      Object.values(this.committedSnapshot.agents).some((agent) => agent.lifecycle !== "idle") ||
      [...this.ephemeralAgentSessions.values()].some((session) => session.running)
    )
      throw new SessionBusyError("all agents must be idle to reload");
  }

  async reload(): Promise<SessionProtocolReloadResult> {
    this.assertActive();
    return await this.trackActiveWork(async () => {
      const operationId = randomUUID();
      const agentId = this.sessionId;
      await this.admit(() =>
        this.enqueueMutation(() => {
          this.assertReloadIdle();
          return this.commitEvents([
            {
              type: "operation.started",
              agentId,
              operationId,
              timestamp: Date.now(),
              kind: "reload",
            },
          ]);
        }),
      );
      let previous: McpManager;
      let result: SessionProtocolReloadResult;
      try {
        const { runtime, promptBootstrap } = await this.executionEnvironment.inspectSession({
          includeAgentContext: this.includeAgentContext,
          modelResolver: this.getModelResolver(),
        });
        const {
          config,
          personas,
          skills,
          prompts,
          bootstrap: { modelResolver },
        } = runtime;
        const { kind } = this.executionEnvironment.snapshot();
        const candidate = new McpManager(kind === "local" ? config.mcpServers : {});
        try {
          const committed = await this.admit(() =>
            this.enqueueConfigurationMutation(async () => {
              this.assertReloadIdle();
              const resolveSavedModel = savedModelResolver(modelResolver, runtime);
              const persona = reloadSelection(
                mainAgent(this.committedSnapshot),
                personas,
                resolveSavedModel,
              );
              const previous = this.runtime.mcp;
              this.runtime.setRuntimeConfig(config, modelResolver.resolveModel);
              this.runtime.updatePromptContext(
                createRuntimePromptContext(promptBootstrap, skills),
                candidate,
              );
              this.runtime.setPersona(persona);
              this.bootstrap = {
                persona,
                discoveredSkills: structuredClone(skills),
                personas: personas.map(clonePersona),
                prompts: promptReferences(prompts),
                modelResolver: modelResolver.resolveModel,
                resolveSavedModel,
                config,
              };
              const catalog = createContentCatalogSnapshot(this.bootstrap, kind, candidate);
              const models = this.runtime.supervisor.prepareModelRefresh(resolveSavedModel);
              const { revision } = await this.commitConfiguration({
                catalog,
                operationId,
                unavailableWorkers: models.unavailable,
              });
              models.apply();
              this.runtime.setMcp(candidate);
              return { previous, revision };
            }),
          );
          previous = committed.previous;
          result = {
            revision: committed.revision,
            warnings: [...runtime.warnings],
            counts: { personas: personas.length, prompts: prompts.length, skills: skills.length },
          };
        } catch (error) {
          await candidate.close();
          throw error;
        }
      } catch (error) {
        await this.failOperation(operationId, error);
        throw error;
      }
      try {
        await previous.close();
      } catch (error) {
        result.warnings.push(formatErrorDiagnostic(error));
      }
      return result;
    });
  }

  async resolvePrompt(
    promptId: SessionProtocolResolvePromptParams["promptId"],
  ): Promise<SessionProtocolResolvePromptResult> {
    this.assertActive();
    return await this.trackActiveWork(async () => {
      const entry = await this.enqueueMutation(() =>
        this.bootstrap.prompts.find((p) => p.id.toLowerCase() === promptId.toLowerCase()),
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
        await this.runtime.compact({ signal: controller.signal });
        return { revision: this.committedSnapshot.revision };
      } catch (error) {
        // A failed handoff write leaves the start visible. Summary errors already have an outcome.
        const operation = Object.values(mainAgent(this.committedSnapshot).operations).findLast(
          (op) => op.status === "running" && op.kind === "manualCompaction",
        );
        if (operation) await this.failOperation(operation.id, error);
        throw error;
      } finally {
        this.maintenance = undefined;
        this.scheduleNotificationWake();
      }
    });
  }

  private failOperation(operationId: string, error: unknown): Promise<void> {
    return this.admit(() =>
      this.enqueueMutation(async () => {
        try {
          await this.commitEvents([
            {
              type: "operation.finished",
              agentId: this.sessionId,
              operationId,
              timestamp: Date.now(),
              outcome: {
                status: "failed",
                error: formatErrorDiagnostic(error) || "operation failed",
              },
            },
          ]);
        } catch (failure) {
          await this.markUnavailable(this.sessionId, formatErrorDiagnostic(failure));
          throw failure;
        }
      }),
    );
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
    return await this.runActiveWork(async (signal) => {
      const contextId = randomUUID();
      const { agent, persona, config } = await this.enqueueMutation(() => {
        this.assertSelectionAvailable();
        return {
          agent: mainAgent(this.committedSnapshot),
          persona: this.runtime.persona,
          config: this.runtime.config,
        };
      });
      const cwd = resolve(agent.workingDirectory, options.workingDirectory ?? ".");
      const environment =
        cwd === agent.workingDirectory
          ? agent.prompt.environment
          : await this.resolveSubagentPrompt({
              cwd,
              includeAgentContext: agent.policy.includeAgentContext,
            });
      const session = HostedEphemeralAgentSession.create({
        cwd,
        prompt: { shared: agent.prompt.shared, environment },
        jobs: this.runtime.jobs,
        contextId,
        persona,
        config,
        executionEnvironment: this.executionEnvironment,
        instructions: options.instructions,
        history: this.runtime.historyQuery,
        mcp: () => this.runtime.mcp,
        reasoning: options.reasoning ?? agent.settings.reasoning ?? "none",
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
    return await this.runActiveWork(async (signal) => {
      const { submission } = await this.enqueueMutation(() => ({
        submission: session.submitThreadMessage(options, signal),
      }));
      return await submission;
    });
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
    return await this.enqueueMutation(() => structuredClone(this.committedSnapshot));
  }

  transcript(id: string) {
    return sessionTranscript(this.committedSnapshot, id);
  }
  readAgent(id: string) {
    return readAgent(this.committedSnapshot, id);
  }

  async reconcileRecoveredState(): Promise<void> {
    const workers = Object.values(this.committedSnapshot.agents).filter(
      (agent) => agent.parentId !== null,
    );
    const restored = await this.runtime.restoreSubagents(workers, this.bootstrap.resolveSavedModel);
    const catalog = createContentCatalogSnapshot(
      this.bootstrap,
      this.executionEnvironment.snapshot().kind,
      this.runtime.mcp,
    );
    await this.enqueueMutation(() => this.commitConfiguration({ restored, catalog }));
  }

  private async recoverAgent(id: string) {
    const agent = this.committedSnapshot.agents[id]!;
    await this.commitEvents(recoveryEvents(agent, false));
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
      await this.runtime.automations?.dispose();
      this.runtime.notifications?.dispose();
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
      await this.runtime.mcp.close();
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

  private async commitConfiguration({
    restored,
    catalog,
    operationId,
    unavailableWorkers = restored?.unavailable,
  }: {
    restored?: Awaited<ReturnType<ChatRuntime["restoreSubagents"]>>;
    unavailableWorkers?: Record<string, string>;
    catalog?: SessionProtocolContentCatalogSnapshot;
    operationId?: string;
  } = {}) {
    const previous = this.committedSnapshot;
    const agent = mainAgent(previous);
    const agentId = this.sessionId;
    const timestamp = Date.now();
    const events: SessionProtocolEvent[] = [];
    const { settings, prompt, policy, model, modelContextKey } = this.runtime.agentConfig;
    if (!restored) {
      if (!isDeepStrictEqual(agent.settings, settings))
        events.push({ type: "settings.changed", agentId, timestamp, settings });
      if (!isDeepStrictEqual(agent.model, model))
        events.push({ type: "model.changed", agentId, timestamp, model });
      if (!isDeepStrictEqual(agent.prompt, prompt) || !isDeepStrictEqual(agent.policy, policy))
        events.push({ type: "instructions.changed", agentId, timestamp, prompt, policy });
    }
    if (catalog && !isDeepStrictEqual(previous.catalog, catalog))
      events.push({ type: "catalog.changed", timestamp, catalog });
    for (const [id, key] of Object.entries({
      ...restored?.modelContextKeys,
      [agentId]: modelContextKey,
    })) {
      if (nativeAgent(previous, id).modelContextKey !== key)
        events.push({ type: "context.keyChanged", agentId: id, timestamp, modelContextKey: key });
    }
    const unavailable = { ...(unavailableWorkers ?? previous.unavailable) };
    if (this.bootstrap.selectionError) unavailable[agentId] = this.bootstrap.selectionError;
    else delete unavailable[agentId];
    for (const id of new Set([...Object.keys(previous.unavailable), ...Object.keys(unavailable)])) {
      if (previous.unavailable[id] !== unavailable[id])
        events.push({
          type: "agent.availabilityChanged",
          agentId: id,
          timestamp,
          reason: unavailable[id] ?? null,
        });
    }
    if (operationId)
      events.push({
        type: "operation.finished",
        agentId,
        operationId,
        timestamp,
        outcome: { status: "succeeded" },
      });
    await this.commitEvents(events);
    return { revision: this.committedSnapshot.revision };
  }

  private async enqueueConfigurationMutation<T>(mutation: () => Promise<T>): Promise<T> {
    return await this.enqueueMutation(async () => {
      const { bootstrap } = this;
      const { promptContext } = this.runtime;
      try {
        return await mutation();
      } catch (error) {
        if (error instanceof SessionBusyError || error instanceof PersonaSelectionError)
          throw error;
        this.bootstrap = bootstrap;
        this.runtime.setRuntimeConfig(bootstrap.config, bootstrap.modelResolver);
        this.runtime.updatePromptContext(promptContext);
        this.runtime.restoreConfiguration(mainAgent(this.committedSnapshot));
        throw error;
      }
    });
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
      await this.recordRuntimeEvent(this.sessionId, event);
      await this.recordHistoryFailure(this.historyRecorder.record(event));
    });
  }

  async recordSubagentHistoryFailure(reason: string): Promise<void> {
    if (this.disposing || this.disposed) return;
    try {
      await this.enqueueMutation(() => this.recordHistoryFailure(reason));
    } catch {
      // A history diagnostic must not fail a worker when its parent is unavailable.
    }
  }

  private async recordHistoryFailure(reason: string | undefined): Promise<void> {
    if (
      !reason ||
      mainAgent(this.committedSnapshot).timeline.items.some(
        (item) => item.type === "notice" && item.notice.kind === "historyUnavailable",
      )
    )
      return;
    await this.commitEvents([
      {
        type: "notice.recorded",
        agentId: this.sessionId,
        timestamp: Date.now(),
        noticeId: randomUUID(),
        kind: "historyUnavailable",
        severity: "warn",
        ...projectSessionProtocolNoticePresentation("some history was not recorded", [
          reason,
          "agent work continues; later history changes can still be recorded",
        ]),
      },
    ]);
  }

  private async recordRuntimeEvent(agentId: string, event: AgentEvent): Promise<void> {
    const agent = nativeAgent(this.committedSnapshot, agentId);
    const timestamp = Date.now();
    const events: SessionProtocolEvent[] = [];
    switch (event.type) {
      case "assistant_start":
        if (agent.modelContextKey !== event.modelContextKey)
          events.push({
            type: "context.keyChanged",
            agentId,
            timestamp,
            modelContextKey: event.modelContextKey,
          });
        events.push({
          type: "assistant.started",
          agentId,
          timestamp,
          messageId: event.historyEntryId,
        });
        break;
      case "model_retry_started":
        if (agent.draft)
          events.push({ type: "assistant.retried", agentId, timestamp, messageId: agent.draft.id });
        break;
      case "assistant_text_completed":
        events.push({
          type: "assistant.textCompleted",
          agentId,
          timestamp,
          messageId: event.historyEntryId,
          contentIndex: event.contentIndex,
          block: event.block,
        });
        break;
      case "assistant_partial": {
        const draft = agent.draft;
        if (draft?.id !== event.historyEntryId) throw new Error("partial without assistant draft");
        const priorText = draft.message.content.find((b) => b.type === "text")?.text ?? "";
        const priorThinking =
          draft.message.content.find((b) => b.type === "thinking")?.thinking ?? "";
        const { text, thinking } = event.snapshot;
        if (text === priorText && thinking === priorThinking) return;
        events.push({
          type: "assistant.preview",
          agentId,
          timestamp,
          messageId: event.historyEntryId,
          ...(text !== priorText ? { text: previewUpdate(priorText, text) } : {}),
          ...(thinking !== priorThinking
            ? { thinking: previewUpdate(priorThinking, thinking) }
            : {}),
        });
        break;
      }
      case "system_message":
        events.push({
          type: "system.recorded",
          agentId,
          timestamp: event.message.timestamp,
          messageId: event.historyEntryId,
          message: event.message,
        });
        break;
      case "user_message": {
        const { historyEntryId: messageId, message } = event;
        const accepted = agent.pendingUserMessages.messages.find((input) => input.id === messageId);
        const content = accepted?.content ?? [{ type: "text" as const, text: event.text }];
        if (!accepted) {
          if (agent.lifecycle !== "idle")
            throw new Error("agent attempted to record unaccepted input");
          events.push(
            inputAccepted(
              agentId,
              { id: messageId, mode: "record", content },
              message.timestamp,
              event.clientKey,
            ),
          );
        }
        events.push({
          type: "input.recorded",
          agentId,
          messageId,
          timestamp: message.timestamp,
          ...(!isDeepStrictEqual(message.content, content) ? { content: message.content } : {}),
        });
        break;
      }
      case "notification_message":
        events.push(
          {
            type: "inbox.changed",
            agentId,
            timestamp: event.message.timestamp,
            change: { type: "deliver", ids: event.notificationIds },
          },
          {
            type: "notification.recorded",
            agentId,
            timestamp: event.message.timestamp,
            messageId: event.historyEntryId,
            content: event.message.content,
            titles: event.notificationTitles,
          },
        );
        break;
      case "assistant_final": {
        await this.commitEvents([
          assistantCompleted(agent, event.historyEntryId, event.message, timestamp),
        ]);
        if (agentId === this.sessionId)
          this.recordUsage({
            timestamp: event.message.timestamp,
            sessionId: this.sessionId,
            personaId: event.personaId,
            provider: event.message.provider,
            model: event.message.model,
            api: event.message.api,
            reasoningEffort: event.reasoningEffort,
            usage: getUsageTotals(event.message.usage),
            cost: { total: getUsageCostTotal(event.message.usage) },
            agent: { type: "main" },
          });
        return;
      }
      case "tool_call_streaming": {
        const { toolCallId, toolName, contentIndex, replacesToolCallId } = event;
        const activity: ToolActivity = {
          type: "tool_call_streaming",
          toolCallId,
          toolName,
          presentation: buildToolRunPresentation({ toolName, subject: toolName }),
        };
        if (replacesToolCallId)
          events.push({
            type: "tool.discarded",
            agentId,
            timestamp,
            toolCallId: replacesToolCallId,
          });
        events.push({
          type: "tool.previewed",
          agentId,
          timestamp,
          messageId: event.historyEntryId,
          contentIndex,
          toolName,
          activity,
        });
        break;
      }
      case "tool_call_discarded":
        events.push({ type: "tool.discarded", agentId, timestamp, toolCallId: event.toolCallId });
        break;
      case "tool_call_admitted":
        events.push({
          type: "tool.called",
          agentId,
          timestamp,
          messageId: event.historyEntryId,
          contentIndex: event.contentIndex,
          call: event.toolCall,
        });
        if (event.blocked) events.push(toolCompleted(agentId, event.blocked));
        break;
      case "tool_run_started":
        events.push({
          type: "tool.started",
          agentId,
          toolCallId: event.toolCallId,
          timestamp: event.timestamp,
        });
        break;
      case "tool_activity":
        if (Object.hasOwn(agent.tools, event.activity.toolCallId))
          events.push({ type: "tool.activity", agentId, timestamp, activity: event.activity });
        break;
      case "tool_result_buffered":
      case "tool_result": {
        const toolCallId = event.message.toolCallId;
        const pending = agent.pendingCalls.find((p) => p.call.id === toolCallId);
        if (!pending?.result) events.push(toolCompleted(agentId, event));
        if (event.type === "tool_result")
          events.push({
            type: "tool.recorded",
            agentId,
            timestamp,
            messageId: event.historyEntryId,
            toolCallId,
          });
        break;
      }
      case "tool_recovery":
        events.push({
          type: "toolRecovery.recorded",
          agentId,
          messageId: event.historyEntryId,
          timestamp: event.message.timestamp,
          toolCallIds: event.toolResults.map((result) => result.toolCallId),
          continueOriginalRequest: event.continueOriginalRequest,
          ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
        });
        break;
      case "feedback":
        if (agentId === this.sessionId) {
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
        }
        return;
      case "compaction_start":
        events.push({
          type: "operation.started",
          agentId,
          timestamp,
          operationId: randomUUID(),
          kind: event.reason === "manual" ? "manualCompaction" : "autoCompaction",
        });
        break;
      case "compaction_end": {
        const operation = Object.values(agent.operations).findLast(
          (op) => op.status === "running" && op.kind !== "reload",
        );
        if (!operation) throw new Error("compaction finished without a start");
        if (event.outcome === "compacted") {
          const { summary, through } = event.result;
          events.push({
            type: "context.compacted",
            agentId,
            timestamp: summary.message.timestamp,
            throughMessageId: through,
            messageId: summary.id,
            content: summary.message.content,
          });
        }
        events.push({
          type: "operation.finished",
          agentId,
          timestamp,
          operationId: operation.id,
          outcome:
            event.outcome === "compacted"
              ? { status: "succeeded" }
              : event.outcome === "failed"
                ? { status: "failed", error: event.errorMessage }
                : { status: "cancelled", reason: "interrupted" },
        });
        break;
      }
      case "tool_run_queued":
      case "tool_run_finished":
      case "run_finished":
      case "model_retry_scheduled":
        return;
    }
    await this.commitEvents(events);
  }

  private markUnavailable(agentId: string, diagnostic: string): Promise<void> {
    if (agentId === this.sessionId) this.recoveryRequired = true;
    return this.commitEvents([
      {
        type: "agent.availabilityChanged",
        agentId,
        timestamp: Date.now(),
        reason: `failed to save agent state. reopen the session to recover: ${diagnostic}`,
      },
    ]);
  }

  private async applySubagentEvent(event: SubagentEvent) {
    const agent = event.state;
    const agentId = agent.id;
    if (event.type === "subagent_unavailable") return this.markUnavailable(agentId, event.reason);
    if (event.type === "subagent_event") return this.recordRuntimeEvent(agentId, event.event);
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

    const events: SessionProtocolEvent[] = [];
    const worker = this.committedSnapshot.agents[agentId];
    const timestamp = Date.now();
    if (event.type === "subagent_spawned") {
      events.push({
        type: "agent.created",
        agentId,
        parentId: agent.parentId,
        timestamp: agent.createdAt,
        title: agent.title,
        config: event.config,
      });
      for (const input of agent.pendingInput ?? [])
        events.push(inputAccepted(agentId, input, agent.run.startedAt));
      events.push({ type: "agent.started", agentId, timestamp: agent.run.startedAt });
    } else {
      if (!worker || worker.parentId === null) throw new Error(`unknown worker '${agentId}'`);
      if (event.type === "subagent_session_bound") {
        events.push({
          type: "externalAgent.sessionBound",
          agentId,
          timestamp,
          externalSessionId: event.state.externalSessionId,
        });
      }
      if (event.type === "subagent_usage")
        events.push({
          type: "externalAgent.usageReported",
          agentId,
          timestamp,
          usage: agent.usage,
          costTotal: agent.costTotal,
        });
      if (
        (event.type === "subagent_run_started" || event.type === "subagent_updated") &&
        event.input
      )
        events.push(inputAccepted(agentId, event.input, timestamp));
      if (event.type === "subagent_run_started") {
        // A background job can request a run while a reload is committing.
        const reason = this.committedSnapshot.unavailable[agentId];
        if (reason) throw new AgentRequestError("unavailable", reason);
        events.push({ type: "agent.started", agentId, timestamp: agent.run.startedAt });
      }
      if (event.type === "subagent_interrupt_requested") {
        if (event.cancelled.length)
          events.push({ type: "input.cancelled", agentId, timestamp, messageIds: event.cancelled });
        if (!worker.execution?.interruptRequested)
          events.push({ type: "agent.interruptRequested", agentId, timestamp });
      }
      if (event.type === "subagent_finished") {
        if (agent.run.status === "running") throw new Error("worker finished without an outcome");
        events.push({
          type: "agent.idle",
          agentId,
          timestamp: agent.run.finishedAt,
          reason: event.reason,
        });
      }
    }
    if ("recordedInput" in event && event.recordedInput)
      events.push({ type: "input.recorded", agentId, messageId: event.recordedInput, timestamp });
    await this.commitEvents(events);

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

  private publishSubagentActivities(events: SessionProtocolSubagentActivitiesEvent[]): void {
    this.subagentActivitiesRevision += 1;
    const message = createSessionProtocolSubagentActivitiesMessage({
      sessionId: this.sessionId,
      revision: this.subagentActivitiesRevision,
      events,
    });
    for (const listener of [...this.subagentActivitiesListeners]) {
      try {
        listener(structuredClone(message));
      } catch {
        // Subagent activity observers must not be able to fail hosted session work.
      }
    }
  }

  private async commitEvents(events: SessionProtocolEvent[]): Promise<void> {
    if (!events.length) return;
    this.assertNotDisposed();
    const previous = this.committedSnapshot;
    const delta = createSessionProtocolDeltaMessage({
      sessionId: this.sessionId,
      fromRevision: previous.revision,
      toRevision: previous.revision + 1,
      events,
    });
    const next = applySessionProtocolDelta(previous, delta);
    const batch = durableSessionBatch(delta, this.persistedRevision);
    if (batch) {
      await this.store.commitSessionBatch(previous, batch);
      this.persistedRevision = next.revision;
    }
    this.committedSnapshot = next;
    this.emitDelta(delta);
  }

  private emitDelta(delta: SessionProtocolDeltaMessage): void {
    for (const listener of [...this.deltaListeners]) {
      try {
        listener(structuredClone(delta));
      } catch {
        // Observers cannot fail hosted work.
      }
    }
  }

  private emitEphemeral(message: SessionProtocolEphemeralMessage): void {
    for (const listener of [...this.ephemeralListeners]) {
      try {
        listener(structuredClone(message));
      } catch {
        // Ephemeral observers must not be able to fail hosted session work.
      }
    }
  }
}

function cloneResolvedBootstrap(
  bootstrap: SessionBootstrap,
  resolveSavedModel: ModelResolver,
): LocalSessionResolvedBootstrap {
  return {
    resolveSavedModel,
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
  kind: SessionProtocolSnapshot["executionEnvironment"]["kind"],
  mcp: McpManager,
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
    mcp:
      kind === "local"
        ? {
            status: "available",
            servers: mcp
              .listServers()
              .map(({ name }) => name)
              .sort(),
          }
        : { status: "unavailable", reason: "remoteExecution" },
    speechVocabulary: [...bootstrap.config.speechVocabulary],
  };
}

// A saved ID alone cannot authorize a synthetic model. Current personas and launch lists can.
function savedModelResolver(
  resolver: LoadedModelResolver,
  { personas, config }: Pick<SessionBootstrap, "personas" | "config">,
): ModelResolver {
  const explicit = new Map(personas.map(({ model }) => [`${model.provider}/${model.id}`, model]));
  const launches = new Set([
    ...(config.subagents?.launchModels ?? []),
    ...personas.flatMap((p) => p.subagentLaunchModels),
  ]);
  for (const raw of launches) {
    const { launchModel } = parseSubagentLaunchModel(raw, resolver);
    if (launchModel?.kind === "native") {
      const { model } = launchModel;
      const key = `${model.provider}/${model.id}`;
      if (!explicit.has(key)) explicit.set(key, model);
    }
  }
  return (provider, id) =>
    explicit.get(`${provider}/${id}`) ?? resolver.resolveConfiguredModel(provider, id);
}

function restoreSelection(
  agent: SessionProtocolNativeAgentConfig,
  resolveSavedModel: ModelResolver,
): Pick<LocalSessionResolvedBootstrap, "persona" | "selectionError"> {
  const persona = personaFromConfig(agent);
  const { provider, id } = agent.model;
  const current = resolveSavedModel(provider, id);
  if (!current)
    return {
      persona,
      selectionError: `model '${provider}/${id}' is unavailable. select a persona to continue`,
    };
  if (current.headers) persona.model.headers = { ...current.headers };
  return { persona };
}

function reloadSelection(
  agent: SessionProtocolNativeAgentConfig,
  personas: Persona[],
  resolveSavedModel: ModelResolver,
): Persona {
  const { personaId, reasoning, serviceTier } = agent.settings;
  const selected = personas.find((persona) => persona.id.toLowerCase() === personaId.toLowerCase());
  if (!selected)
    throw new PersonaSelectionError(
      `persona '${personaId}' is unavailable. select a persona to continue`,
    );
  const persona = clonePersona(selected);
  const { provider, id } = agent.model;
  if (persona.model.provider !== provider || persona.model.id !== id) {
    const pinned = resolveSavedModel(provider, id);
    if (!pinned)
      throw new PersonaSelectionError(
        `model '${provider}/${id}' is unavailable. select a persona to continue`,
      );
    persona.model = pinned;
  }
  if (reasoning !== undefined) persona.settings.reasoning = reasoning;
  else delete persona.settings.reasoning;
  if (serviceTier !== undefined) persona.settings.serviceTier = serviceTier;
  else delete persona.settings.serviceTier;
  return persona;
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
