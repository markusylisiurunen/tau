import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";

import type { AgentEvent } from "../core/agent/events.js";
import { AgentScheduler, formatErrorDiagnostic } from "../core/agent/scheduler.js";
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
import type { SubagentEvent } from "../core/subagents/types.js";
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
import type {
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
  SessionProtocolEphemeralCloseResult,
  SessionProtocolEphemeralCreateParams,
  SessionProtocolEphemeralCreateResult,
  SessionProtocolEphemeralMessage,
  SessionProtocolEphemeralSubmitParams,
  SessionProtocolEphemeralSubmitResult,
  SessionProtocolExecParams,
  SessionProtocolExecResult,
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
  SessionProtocolResultByMethod,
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
} from "../protocol/session_protocol.js";
import {
  applySessionProtocolDelta,
  createSessionAgent,
  createSessionProtocolDeltaMessage,
  createSessionProtocolEphemeralMessage,
  createSessionProtocolSubagentActivitiesMessage,
  mainAgent,
  parseAutoCompactThresholdTokens,
  parseSessionAttributes,
  projectSessionProtocolNoticePresentation,
  projectSessionProtocolSubagentActivity,
  SESSION_PROTOCOL_MAX_RETENTION_MS,
  SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES,
  workerRuns,
} from "../protocol/session_protocol.js";
import { applySessionChanges } from "../protocol/session_reducer.js";
import type { SessionStore } from "../store/session_store.js";
import { ClientToolBroker } from "./client_tool_broker.js";
import {
  createExecutionEnvironmentSubagentPromptResolver,
  resolveDirectoryPromptContext,
} from "./execution_runtime.js";
import { HostedEphemeralAgentSession } from "./hosted_ephemeral_agent_session.js";
import { type ReadOnlySession, readOnlySession } from "./read_only_session.js";
import { promptReferences, type SessionBootstrap } from "./session_bootstrap.js";
import {
  assistantCompleted,
  readAgent,
  recoverSession,
  recoveryChanges,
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
const HISTORY_UNAVAILABLE_NOTICE_ID = "notice-history-unavailable";

export type LocalSessionResolvedBootstrap = SessionBootstrap & { selectionError?: string };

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
      includeAgentContext: this.sessionOptions.includeAgentContext,
      modelResolver: this.sessionOptions.getModelResolver(),
    });
    const { cwd, kind } = executionEnvironment.snapshot();
    const attributes = snapshot
      ? snapshot.attributes
      : parseSessionAttributes({ ...input.attributes, machine, cwd });
    const createdAt = snapshot?.createdAt ?? this.sessionOptions.environment.now();
    const { defaultBootstrap, resolveSessionBootstrap } = this.sessionOptions;
    const selection =
      snapshot &&
      restoreSelection(
        snapshot,
        defaultBootstrap?.personas ?? config.personas,
        config.bootstrap.modelResolver,
      );
    const bootstrap = cloneResolvedBootstrap(
      defaultBootstrap ??
        resolveSessionBootstrap({ cwd, runtime: config, recoveredPersona: selection?.persona }),
    );
    if (selection) Object.assign(bootstrap, selection);
    if (input) this.applyCreateParamsToBootstrap(bootstrap, input);

    const mcp = new McpManager(kind === "local" ? bootstrap.config.mcpServers : {});
    const mcpServers = mcp.listServers();
    const catalog = createContentCatalogSnapshot(
      bootstrap,
      kind === "local"
        ? { status: "available", servers: mcpServers.map(({ name }) => name).sort() }
        : { status: "unavailable", reason: "remote-execution" },
    );
    let hostedSession: LocalHostedSessionHandle;
    const resolveSubagentPrompt = createExecutionEnvironmentSubagentPromptResolver({
      sessionId,
      executionEnvironment,
      includeAgentContext: this.sessionOptions.includeAgentContext,
      sessionStartedAt: createdAt,
      mcpServers,
    });
    const runtime = ChatRuntime.create({
      sessionId,
      createdAt,
      persona: bootstrap.persona,
      autoCompactDefaults: this.sessionOptions.autoCompactDefaults,
      notifications: snapshot?.settings.notifications ?? input?.notifications ?? true,
      backend: executionEnvironment.getToolExecutionBackend(),
      clientTools: () => this.clientToolBroker.getToolDefinitions(sessionId),
      modelResolver: bootstrap.modelResolver,
      resolveSubagentPrompt,
      promptContext: createRuntimePromptContext(promptBootstrap, bootstrap.discoveredSkills),
      eventSink: async (event) => await hostedSession.enqueueRuntimeEvent(event),
      subagentEventSink: async (event) => await hostedSession.recordSubagentEvent(event),
      history: this.history.query(this.historyRemote),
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

    runtime.setAutoCompactThreshold(
      snapshot
        ? snapshot.settings.autoCompactThresholdTokens
        : input.autoCompactThresholdTokens !== undefined
          ? input.autoCompactThresholdTokens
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
      snapshot,
      this.sessionOptions.recordUsage ?? appendUsageLogEntry,
      lease,
      (session, error) => this.removeSession(session, error),
    );
    return hostedSession;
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

  async collectSession(sessionId: string): Promise<{ disposed: boolean }> {
    this.assertHostActive();
    if (this.openingSessions.has(sessionId)) return { disposed: false };
    const session = this.sessions.get(sessionId);
    if (session) {
      if (this.isHeld(session) || session.hasActiveWork) return { disposed: false };
      this.scheduleEviction(session);
    }
    while (this.sessionEvictions.has(sessionId)) await this.sessionEvictions.get(sessionId);
    if (this.disposalFailures.has(sessionId)) throw this.disposalFailures.get(sessionId);
    return {
      disposed: !this.sessions.has(sessionId) && !this.openingSessions.has(sessionId),
    };
  }

  private isHeld(session: SessionHandle): boolean {
    return (
      (this.sessionReferences.get(session) ?? 0) > 0 ||
      (this.retention.get(session)?.until ?? 0) > Date.now()
    );
  }

  private scheduleEviction(session: SessionHandle): void {
    const { sessionId } = session;
    if (this.sessionEvictions.has(sessionId) || this.isHeld(session) || this.shuttingDown) return;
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
        await session.waitForActiveWork().catch(() => undefined);
        if (this.shuttingDown || session.isDisposed || this.isHeld(session)) return;
        if (session.hasActiveWork) continue;

        await session.snapshot();
        if (this.shuttingDown || session.isDisposed || this.isHeld(session)) return;
      } while (session.hasActiveWork);
    }

    this.removeSession(session);
    await session.dispose();
  }

  async listSessions(): Promise<SessionProtocolSessionSummary[]> {
    this.assertHostActive();
    for (const session of this.sessions.values()) {
      if (session instanceof LocalHostedSessionHandle) await session.snapshot();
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
  private readonly scheduler = new AgentScheduler({
    pending: () => this.pendingInputs(this.sessionId),
    accept: async (input, clientKey) => {
      await this.enqueueMutation(() =>
        this.commitChanges("user-message", [
          { type: "input.accepted", agentId: this.sessionId, input, clientKey },
        ]),
      );
      this.notificationWakePaused = false;
    },
    cancel: async (ids) => {
      if (ids.length)
        await this.enqueueMutation(() =>
          this.commitChanges("user-message", [
            { type: "input.cancelled", agentId: this.sessionId, ids },
          ]),
        );
    },
    runTurn: (options) => this.runtime.runTurn(options),
    interrupt: () => {
      this.notificationWakePaused = true;
      this.runtime.interruptTurn();
    },
    record: async ({ id, text }, clientKey) => {
      await this.runtime.commitUserText(text, { historyEntryId: id, clientKey });
    },
    recover: () => this.recoverExecution(this.sessionId),
    idle: (reason) => this.setIdle(reason),
    failure: (error) => this.invalidateProjection(error),
  });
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
    const reason = committedSnapshot && mainAgent(committedSnapshot).idleReason;
    this.notificationWakePaused = !!reason && reason.status !== "completed";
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
      costTotal: 0,
      clientKeys: {},
      unavailable: {},
      agents: {
        [runtime.sessionId]: {
          ...createSessionAgent(runtime.sessionId, {
            revision: 0,
            modelContextKey: runtime.agent.modelContextKey,
          }),
          messages: [this.systemMessage()],
        },
      },
    };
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
    return this.committedSnapshot.agents[this.sessionId]!.lifecycle === "running";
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
          await this.start("notification");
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
        if (this.maintenance) throw new SessionBusyError("session is compacting");
        if (this.scheduler.stopping) throw new SessionBusyError("session is stopping");
        if (mode !== "record") this.assertSelectionAvailable();
        return { messageId: await this.scheduler.send(text, mode, clientKey) };
      }),
    );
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
      this.commitChanges("user-message", [{ type: "agent.started", agentId: this.sessionId }]),
    );
    this.notificationWakePaused = false;
    this.scheduler.start(source);
  }

  private async setIdle(reason: SessionProtocolIdleReason): Promise<void> {
    this.notificationWakePaused = reason.status !== "completed";
    await this.enqueueMutation(() =>
      this.commitChanges("assistant-message", [
        { type: "agent.idle", agentId: this.sessionId, reason },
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
      const interrupted = this.isRunning;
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
        await this.commitChanges("configuration", [{ type: "settings.changed", settings }]);
      }
      return { revision: this.committedSnapshot.revision, settings };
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

          const { revision } = await this.commitConfiguration();
          return {
            revision,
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
        await this.runtime.compact({ signal: controller.signal });
        return { revision: this.committedSnapshot.revision };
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
    return await this.enqueueMutation(async () => {
      await this.persistInitialState();
      return structuredClone(this.committedSnapshot);
    });
  }

  transcript(id: string) {
    return sessionTranscript(this.committedSnapshot, id);
  }
  readAgent(id: string) {
    return readAgent(this.committedSnapshot, id);
  }

  async reconcileRecoveredState(): Promise<void> {
    const restored = await this.runtime.restoreSubagents(workerRuns(this.committedSnapshot));
    await this.commitConfiguration(restored);
  }

  private async recoverAgent(id: string) {
    const agent = this.committedSnapshot.agents[id]!;
    await this.commitChanges("tool-run", recoveryChanges(this.committedSnapshot, agent, false));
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

  private async persistInitialState(): Promise<void> {
    this.assertNotDisposed();
    if (!this.persistedRevision) {
      await this.store.commitSessionSnapshot(this.committedSnapshot, { expectedRevision: 0 });
      this.persistedRevision = this.committedSnapshot.revision;
    }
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

  private async commitConfiguration(
    restored?: Awaited<ReturnType<ChatRuntime["restoreSubagents"]>>,
  ) {
    const { settings, bootstrap, catalog } = this.configuration();
    const previous = this.committedSnapshot;
    const changes: SessionProtocolChange[] = [];
    for (const [agentId, modelContextKey] of Object.entries(restored?.modelContextKeys ?? {})) {
      if (previous.agents[agentId]!.agentState.modelContextKey !== modelContextKey)
        changes.push({ type: "context.changed", agentId, modelContextKey });
    }
    if (!isDeepStrictEqual(previous.settings, settings))
      changes.push({ type: "settings.changed", settings });
    const modelContextKey = this.runtime.agent.modelContextKey;
    if (
      !isDeepStrictEqual(previous.bootstrap.model, bootstrap.model) ||
      mainAgent(previous).agentState.modelContextKey !== modelContextKey
    )
      changes.push({ type: "model.selected", model: bootstrap.model, modelContextKey });
    const unavailable = { ...(restored?.unavailable ?? previous.unavailable) };
    if (this.bootstrap.selectionError) unavailable[this.sessionId] = this.bootstrap.selectionError;
    else delete unavailable[this.sessionId];
    const environment: SessionProtocolChange = {
      type: "environment.resolved",
      catalog,
      unavailable,
      prompt: bootstrap.prompt,
      systemPrompt: this.runtime.promptComposition.baseSystemPrompt,
    };
    if (restored) {
      // The first observation includes the live environment, without advancing the log.
      this.committedSnapshot = applySessionChanges(previous, [environment]);
    } else if (
      !isDeepStrictEqual(previous.bootstrap.prompt, bootstrap.prompt) ||
      !isDeepStrictEqual(previous.catalog, catalog) ||
      !isDeepStrictEqual(mainAgent(previous).messages[0], this.systemMessage()) ||
      !isDeepStrictEqual(previous.unavailable, unavailable)
    )
      changes.push(environment);
    await this.commitChanges("configuration", changes);
    return { revision: this.committedSnapshot.revision };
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
    return { id, createdAt, sequence: mainAgent(this.committedSnapshot).timeline.sequence + 1 };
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

  async recordHistoryFailure(reason: string | undefined): Promise<void> {
    if (
      !reason ||
      mainAgent(this.committedSnapshot).timeline.items.some(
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
    await this.commitChanges({ type: "notice" }, [
      { type: "notice", agentId: this.sessionId, item },
    ]);
  }

  private async recordRuntimeEvent(agentId: string, event: AgentEvent): Promise<void> {
    const agent = this.committedSnapshot.agents[agentId]!;
    switch (event.type) {
      case "assistant_start":
        return this.commitChanges("assistant-stream", [
          {
            type: "assistant.started",
            agentId,
            messageId: event.historyEntryId,
            timestamp: Date.now(),
          },
        ]);
      case "model_retry_started": {
        const draft = agent.messages.findLast((entry) => entry.state === "draft");
        if (draft)
          await this.commitChanges("assistant-stream", [
            { type: "assistant.retried", agentId, messageId: draft.id },
          ]);
        return;
      }
      case "assistant_text_completed":
        return this.commitChanges("assistant-stream", [
          {
            type: "text.completed",
            agentId,
            messageId: event.historyEntryId,
            contentIndex: event.contentIndex,
            text: event.text,
          },
        ]);
      case "assistant_partial": {
        const draft = agent.messages.findLast(
          (entry) => entry.id === event.historyEntryId,
        )?.message;
        if (draft?.role !== "assistant") throw new Error("partial without assistant draft");
        const priorText = draft.content.find((b) => b.type === "text")?.text ?? "";
        const priorThinking = draft.content.find((b) => b.type === "thinking")?.thinking ?? "";
        const { text, thinking } = event.snapshot;
        if (text === priorText && thinking === priorThinking) return;
        const replace = !text.startsWith(priorText) || !thinking.startsWith(priorThinking);
        return this.commitChanges("assistant-stream", [
          {
            type: "text.delta",
            agentId,
            messageId: event.historyEntryId,
            text: replace ? text : text.slice(priorText.length),
            thinking: replace ? thinking : thinking.slice(priorThinking.length),
            ...(replace ? { replace } : {}),
          },
        ]);
      }
      case "system_message":
        return this.commitChanges("system-message", [
          {
            type: "system.received",
            agentId,
            messageId: event.historyEntryId,
            message: event.message,
          },
        ]);
      case "user_message": {
        const {
          historyEntryId: messageId,
          clientKey,
          message: { content, timestamp },
        } = event;
        const accepted = agent.pendingUserMessages.messages.find((input) => input.id === messageId);
        const notification: SessionProtocolTimelineNotice | undefined =
          event.origin === "notification"
            ? {
                kind: "tau.notifications",
                version: 1,
                severity: "info",
                subject: { type: "message", id: messageId },
                data: {},
                presentation: projectSessionProtocolNoticePresentation(
                  event.notificationTitles.length === 1 && !event.omittedNotifications
                    ? "notification"
                    : "notifications",
                  [
                    ...event.notificationTitles,
                    ...(event.omittedNotifications
                      ? [`and ${event.omittedNotifications} more`]
                      : []),
                  ],
                ),
              }
            : undefined;
        return this.commitChanges("user-message", [
          {
            type: "input.consumed",
            agentId,
            messageId,
            timestamp,
            ...(clientKey ? { clientKey } : {}),
            ...(notification ? { notification } : {}),
            ...(accepted && isDeepStrictEqual(content, [{ type: "text", text: accepted.text }])
              ? {}
              : { content }),
          },
        ]);
      }
      case "assistant_final": {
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
        return this.commitChanges("assistant-message", [
          assistantCompleted(agent, event.historyEntryId, event.message, event.usageCheckpoint),
        ]);
      }
      case "tool_call_streaming": {
        const { toolCallId, toolName, contentIndex, replacesToolCallId } = event;
        const activity: ToolActivity = {
          type: "tool_call_streaming",
          toolCallId,
          toolName,
          presentation: buildToolRunPresentation({ toolName, subject: toolName }),
        };
        const changes: SessionProtocolChange[] = [];
        if (replacesToolCallId)
          changes.push({ type: "tool.discarded", agentId, toolCallId: replacesToolCallId });
        changes.push({
          type: "tool.streaming",
          agentId,
          messageId: event.historyEntryId,
          contentIndex,
          toolName,
          activity,
          timestamp: Date.now(),
        });
        return this.commitChanges("tool-run", changes);
      }
      case "tool_call_discarded":
        return this.commitChanges("tool-run", [
          { type: "tool.discarded", agentId, toolCallId: event.toolCallId },
        ]);
      case "tool_call_admitted":
        return this.commitChanges("tool-run", [
          {
            type: "tool.called",
            agentId,
            messageId: event.historyEntryId,
            contentIndex: event.contentIndex,
            call: event.toolCall,
            timestamp: Date.now(),
          },
        ]);
      case "tool_run_started":
      case "tool_run_blocked":
        return this.commitChanges("tool-run", [
          {
            type: event.type === "tool_run_started" ? "tool.started" : "tool.blocked",
            agentId,
            toolCallId: event.toolCallId,
            timestamp: event.timestamp,
          },
        ]);
      case "tool_activity":
        if (agent.tools[event.activity.toolCallId])
          await this.commitChanges("tool-run", [
            { type: "tool.activity", agentId, activity: event.activity },
          ]);
        return;
      case "tool_result_buffered":
      case "tool_result": {
        const changes: SessionProtocolChange[] = [];
        const toolCallId = event.message.toolCallId;
        const pending = agent.pendingCalls.find((p) => p.call.id === toolCallId);
        if (!pending?.result) changes.push(toolCompleted(agentId, event));
        if (event.type === "tool_result")
          changes.push({
            type: "tool.recorded",
            agentId,
            messageId: event.historyEntryId,
            toolCallId,
          });
        return this.commitChanges(
          event.type === "tool_result" ? "tool-result" : "tool-run",
          changes,
        );
      }
      case "tool_recovery": {
        const changes: SessionProtocolChange[] = [];
        for (const result of event.toolResults)
          if (!agent.pendingCalls.find((p) => p.call.id === result.toolCallId)?.result)
            changes.push({ type: "tool.completed", agentId, result, outcome: "cancelled" });
        changes.push({
          type: "tools.recovered",
          agentId,
          messageId: event.historyEntryId,
          timestamp: event.message.timestamp,
          continueOriginalRequest: event.continueOriginalRequest,
          ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
        });
        return this.commitChanges("tool-result", changes);
      }
      case "feedback": {
        if (agentId !== this.sessionId) return;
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
        await this.commitChanges("notice", [{ type: "feedback.shown", agentId }]);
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
        return this.commitChanges("maintenance", [
          {
            type: "operation.started",
            agentId,
            operation: {
              id: `${kind}-${randomUUID()}`,
              kind,
              status: "running",
              startedAt: Date.now(),
            },
          },
        ]);
      }
      case "compaction_end": {
        const operation = Object.values(agent.operations).findLast(
          (op) => op.status === "running" && op.kind !== "reload",
        );
        const changes: SessionProtocolChange[] = [];
        if (event.outcome === "compacted") {
          const { summary, through } = event.result;
          if (summary.message.role !== "user") throw new Error("invalid handoff message");
          changes.push({
            type: "context.compacted",
            agentId,
            through,
            messageId: summary.id,
            summary: summary.message,
          });
        }
        if (operation) {
          const finishedAt = Date.now();
          const finished: SessionProtocolOperation =
            event.outcome === "compacted"
              ? { ...operation, status: "succeeded", finishedAt }
              : event.outcome === "failed"
                ? { ...operation, status: "failed", error: event.errorMessage, finishedAt }
                : { ...operation, status: "cancelled", reason: "interrupted", finishedAt };
          changes.push({ type: "operation.finished", agentId, operation: finished });
        }
        return this.commitChanges(
          event.outcome === "compacted"
            ? { type: "compaction", kind: event.reason === "manual" ? "manual" : "auto" }
            : "maintenance",
          changes,
        );
      }
      case "tool_run_queued":
      case "tool_run_finished":
      case "run_finished":
      case "model_retry_scheduled":
        return;
    }
  }

  private async applySubagentEvent(event: SubagentEvent) {
    const agent = event.state;
    const agentId = agent.id;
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

    const changes: SessionProtocolChange[] = [];
    const worker = this.committedSnapshot.agents[agentId]?.worker;
    if (event.type === "subagent_spawned") {
      const { id: _, parentId, availability: __, pendingInput, ...descriptor } = agent;
      changes.push({
        type: "agent.spawned",
        agentId,
        parentId,
        worker: descriptor,
        modelContextKey: event.modelContextKey ?? "external",
      });
      for (const input of pendingInput ?? [])
        changes.push({ type: "input.accepted", agentId, input });
    } else {
      if (!worker) throw new Error(`unknown worker '${agentId}'`);
      if (event.type === "subagent_updated" && !event.input)
        changes.push({
          type: "agent.usage",
          agentId,
          usage: agent.usage,
          costTotal: agent.costTotal,
          ...(agent.externalSessionId ? { externalSessionId: agent.externalSessionId } : {}),
        });
      if (event.type === "subagent_run_started")
        changes.push({ type: "agent.started", agentId, run: agent.run });
      if (
        (event.type === "subagent_run_started" || event.type === "subagent_updated") &&
        event.input
      )
        changes.push({ type: "input.accepted", agentId, input: event.input });
      if (event.type === "subagent_interrupt_requested") {
        if (event.cancelled.length)
          changes.push({ type: "input.cancelled", agentId, ids: event.cancelled });
        changes.push({ type: "agent.interruptRequested", agentId });
      }
      if (event.type === "subagent_finished") {
        const run = agent.run;
        if (run.status === "succeeded" && this.committedSnapshot.agents[agentId]!.messages.length) {
          const { response: _, ...completed } = run;
          changes.push({ type: "agent.idle", agentId, reason: event.reason, run: completed });
        } else changes.push({ type: "agent.idle", agentId, reason: event.reason, run });
      }
    }
    await this.commitChanges("agent-run", changes);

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

  private async commitChanges(
    cause: LocalDeltaCause,
    changes: SessionProtocolChange[],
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
      changes,
    });
    const next = applySessionProtocolDelta(this.committedSnapshot, delta);
    const durable = changes.filter(
      (event) =>
        event.type !== "text.delta" &&
        event.type !== "tool.activity" &&
        event.type !== "environment.resolved",
    );
    if (durable.length) {
      await this.persistInitialState();
      // Chain writes to the last durable revision, skipping live-only previews.
      await this.store.commitSessionSnapshot(next, {
        expectedRevision: this.persistedRevision,
        event: {
          ...delta,
          fromRevision: this.persistedRevision,
          changes: durable,
        },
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
  else delete persona.settings.reasoning;
  if (serviceTier !== undefined) persona.settings.serviceTier = serviceTier;
  else delete persona.settings.serviceTier;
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
