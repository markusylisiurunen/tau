import { randomUUID } from "node:crypto";
import {
  pendingUserText,
  type SessionProtocolAgent,
  type SessionProtocolExternalAgentConfig,
  type SessionProtocolIdleReason,
  type SessionProtocolPendingUserMessage,
  workerRun,
} from "../../protocol/session_protocol.js";
import { AgentRuntime } from "../agent/agent_runtime.js";
import { AVAILABLE, unavailable } from "../agent/capabilities.js";
import { AgentScheduler, pendingUserInput } from "../agent/scheduler.js";
import { type AgentsPackageOptions, resolveSavedSubagentConfig } from "../code_mode/agents.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { OpenSubagentHistory } from "../history/recorder.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { ModelResolver } from "../models/catalog.js";
import { type CoreDeps, createDefaultCoreDeps } from "../runtime/deps.js";
import {
  answerTranscriptRequest,
  type TranscriptAnswers,
  type TranscriptRequest,
} from "../session/transcript_query.js";
import type { AgentJobRegistry } from "../tools/agent_jobs.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { appendUsageLogEntry, type UsageRecorder } from "../usage/logs.js";
import { AgentRequestError, runtimeFailure } from "./errors.js";
import type { SubagentRuntimeEvent } from "./events.js";

import { NativeSubagentRuntime } from "./native_subagent_runtime.js";
import { createSubagentRuntime, type SubagentRuntimeOutcome } from "./runtime.js";
import type { SubagentStateStore } from "./state_store.js";
import type {
  SubagentCapacitySnapshot,
  SubagentConversationState,
  SubagentEvent,
  SubagentRuntimeConfig,
  SubagentStateSnapshot,
  SubagentUsageSnapshot,
} from "./types.js";

type RegisterOptions = {
  parentId: string;
  notifyOnCompletion: boolean;
  agents: AgentsPackageOptions;
  title: string;
  config: SessionRuntimeSettings;
  backend: ToolExecutionBackend;
  jobs: AgentJobRegistry;
  history: HistoryQuery;
  mcp: () => McpManager;
  personaId: string;
};

type ForkOptions = Omit<RegisterOptions, "parentId" | "personaId">;

type SpawnOptions = RegisterOptions & {
  launchEpoch: number;
  runtimeConfig: SubagentRuntimeConfig;
  prompt: string;
};

const MAX_ACTIVE_SUBAGENTS = 16;

type ExternalWorker = {
  scheduler: undefined;
  runtime: Exclude<ReturnType<typeof createSubagentRuntime>, NativeSubagentRuntime>;
  unconsumed: string[];
  submitting: boolean;
  operations: Promise<void>;
  completion: Promise<void>;
};

type SubagentRecord = (
  | ExternalWorker
  | {
      scheduler: AgentScheduler;
      runtime: NativeSubagentRuntime;
      modelUnavailable?: string;
    }
) & {
  id: string;
  parentId: string;
  depth: number;
  launchEpoch: number;
  canDelegate: boolean;
  notifyOnCompletion: boolean;
  /** The main agent interrupted this run itself, so its completion is not news to it. */
  interruptedByMain: boolean;
  subtreeStops: number;
  kind: "delegated";
  title: string;
  model: SubagentStateSnapshot["model"];
  workingDirectory: string;
  createdAt: number;
  externalSessionId?: string;
  personaId: string;
  run: SubagentStateSnapshot["run"];
  costTotal: number;
  usage: SubagentUsageSnapshot;
  admission: Promise<void>;
  starting: boolean;
};

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Workers at this depth cannot start workers of their own. */
const MAX_DELEGATION_DEPTH = 2;
export class AgentSupervisor {
  private readonly records = new Map<
    string,
    SubagentRecord | { kind: "main"; id: string; parentId: null; depth: 0; runtime: AgentRuntime }
  >();
  private readonly unavailable = new Map<
    string,
    { state: SubagentStateSnapshot; reason: string }
  >();
  private readonly deps: CoreDeps;
  private disposed = false;

  constructor(
    private readonly options: {
      mainAgentId: string;
      onEvent: (event: SubagentEvent) => void | Promise<void>;
      onCompletion: (state: SubagentStateSnapshot) => void;
      recordUsage?: UsageRecorder;
      openHistory?: OpenSubagentHistory;
      store: SubagentStateStore;
      deps?: CoreDeps;
    },
  ) {
    this.deps = options.deps ?? createDefaultCoreDeps();
  }

  transcript(id: string) {
    return this.options.store.transcript(id);
  }

  get mainAgentId(): string {
    return this.options.mainAgentId;
  }

  createMainRuntime(options: ConstructorParameters<typeof AgentRuntime>[0]): AgentRuntime {
    if (this.records.has(this.mainAgentId)) throw new Error("Main agent already registered");
    const runtime = new AgentRuntime({ ...options, agentId: this.mainAgentId });
    this.records.set(this.mainAgentId, {
      kind: "main",
      id: this.mainAgentId,
      parentId: null,
      depth: 0,
      runtime,
    });
    return runtime;
  }

  private delegatedRecords(): SubagentRecord[] {
    return [...this.records.values()].filter(
      (record): record is SubagentRecord => record.kind === "delegated",
    );
  }

  isDescendant(id: string, callerId: string): boolean {
    let record = this.records.get(id) ?? this.unavailable.get(id)?.state;
    while (record?.parentId) {
      if (record.parentId === callerId) return true;
      record = this.records.get(record.parentId) ?? this.unavailable.get(record.parentId)?.state;
    }
    return false;
  }

  scope(callerId: string): ScopedAgentSupervisor {
    return new ScopedAgentSupervisor(this, callerId);
  }

  prepareSpawn(callerId: string): number {
    if (this.disposed) throw new AgentRequestError("operation_failed", "Agent pool is disposed");
    if (callerId === this.mainAgentId) return 0;
    const parent = this.requireRecord(callerId);
    if (parent.scheduler && parent.modelUnavailable)
      throw new AgentRequestError("unavailable", parent.modelUnavailable);
    if (!parent.canDelegate || parent.subtreeStops > 0 || parent.run.interruptRequested)
      throw new AgentRequestError("operation_failed", "Agent cannot delegate");
    return parent.launchEpoch;
  }

  /** Stops the workers in memory. Their saved state stays for the next time the session opens. */
  dispose(): void {
    this.disposed = true;
    for (const record of this.records.values()) record.runtime.dispose();
    this.records.clear();
    this.unavailable.clear();
  }

  getCapacity(): SubagentCapacitySnapshot {
    return { running: this.getActiveCount(), limit: MAX_ACTIVE_SUBAGENTS };
  }

  async waitForIdle(): Promise<void> {
    do {
      await Promise.all(this.delegatedRecords().map(({ id }) => this.waitForRecord(id)));
    } while (this.getActiveCount() > 0);
  }

  getActiveCount(): number {
    return this.delegatedRecords().filter(
      (record) => record.run.status === "running" || record.starting,
    ).length;
  }

  spawn(options: SpawnOptions): SubagentConversationState {
    if (options.notifyOnCompletion && options.parentId !== this.mainAgentId)
      throw new AgentRequestError("invalid_arguments", "Only main can subscribe to completions");
    if (this.getActiveCount() >= MAX_ACTIVE_SUBAGENTS) {
      throw new AgentRequestError(
        "operation_failed",
        `Subagent limit reached (max ${MAX_ACTIVE_SUBAGENTS} active). Wait for existing agents to finish.`,
      );
    }

    const epoch = this.prepareSpawn(options.parentId);
    if (options.launchEpoch !== epoch)
      throw new AgentRequestError("operation_failed", "Delegation was interrupted");
    const record = this.register(options, options.runtimeConfig);
    if (record.scheduler) {
      record.admission = record.scheduler.admit(async () => {
        await record.scheduler.send(options.prompt, "steer");
      });
    } else {
      const config = options.runtimeConfig;
      if (config.kind === "native") throw new Error("expected an external worker");
      const captured: SessionProtocolExternalAgentConfig = {
        runtime: config.kind === "claude-code" ? "claudeCode" : "antigravity",
        workingDirectory: record.workingDirectory,
        model: {
          provider: config.model.provider,
          id: config.model.id,
          contextWindow: record.runtime.contextWindow,
        },
        settings: { personaId: record.personaId, reasoning: config.effort, relay: config.relay },
      };
      record.admission = this.externalOperation(record, async () => {
        const input = pendingUserInput(options.prompt, "steer");
        await this.emit({
          type: "subagent_spawned",
          state: { ...this.toSnapshot(record), pendingInput: [input] },
          config: captured,
          recordedInput: input.id,
        });
        if (!this.disposed) this.startExternal(record, options.prompt);
      });
    }
    void record.admission.catch(() => {
      this.records.delete(record.id);
      record.runtime.dispose();
    });
    return this.read(record.id);
  }

  async fork(callerId: string, sourceId: string, options: ForkOptions, signal: AbortSignal) {
    const source = this.requireRecord(sourceId);
    if (options.notifyOnCompletion && callerId !== this.mainAgentId)
      throw new AgentRequestError("invalid_arguments", "Only main can subscribe to completions");
    if (source.parentId !== callerId)
      throw new AgentRequestError("unknown_agent", `Unknown direct child: ${sourceId}`);
    if (!source.scheduler)
      throw new AgentRequestError("operation_failed", "Only native workers can be forked");
    const epoch = this.prepareSpawn(callerId);
    const fork = async () => {
      signal.throwIfAborted();
      if (epoch !== this.prepareSpawn(callerId) || source.subtreeStops)
        throw new AgentRequestError("operation_failed", "Delegation was interrupted");
      this.requireRecord(sourceId);
      if (source.modelUnavailable)
        throw new AgentRequestError("unavailable", source.modelUnavailable);
      if (source.run.status === "running" || this.options.store.pending(sourceId).length)
        throw new AgentRequestError("operation_failed", "Only idle workers can be forked");
      const record = this.createRecord(
        { ...options, parentId: callerId, personaId: source.personaId },
        source.runtime,
      );
      if (!record.scheduler) throw new Error("expected a native worker");
      record.run = structuredClone(source.run);
      record.usage.contextWindowUsageTokens = source.usage.contextWindowUsageTokens;
      try {
        await this.emit({
          type: "subagent_forked",
          state: this.toSnapshot(record),
          sourceId,
          identity: record.runtime.agentConfig.prompt.identity,
          modelContextKey: record.runtime.agent.modelContextKey,
        });
        if (this.disposed)
          throw new AgentRequestError("operation_failed", "Agent pool is disposed");
        record.runtime.openHistory(sourceId);
        this.records.set(record.id, record);
        return this.read(record.id);
      } catch (error) {
        record.runtime.dispose();
        throw error;
      }
    };
    // Source input must wait for the history copy. Reload must see the fork or finish before it binds.
    return source.scheduler.admit(() => this.options.store.admitFork(fork));
  }

  private register(
    options: RegisterOptions,
    config: SubagentRuntimeConfig,
    saved?: SubagentStateSnapshot,
  ): SubagentRecord {
    const record = this.createRecord(options, config, saved);
    if (record.scheduler) record.runtime.openHistory();
    this.records.set(record.id, record);
    return record;
  }

  private createRecord(
    options: RegisterOptions,
    launch: SubagentRuntimeConfig | NativeSubagentRuntime,
    saved?: SubagentStateSnapshot,
  ): SubagentRecord {
    const parentId = options.parentId;
    const depth =
      saved?.depth ?? (parentId === this.mainAgentId ? 1 : this.requireRecord(parentId).depth + 1);
    const id = saved?.id ?? randomUUID();
    const delegation =
      depth < MAX_DELEGATION_DEPTH
        ? AVAILABLE
        : unavailable(`subagents at depth ${MAX_DELEGATION_DEPTH} cannot start their own`);
    const sessionIds: string[] = [id];
    let ancestorId = parentId;
    while (ancestorId !== this.mainAgentId) {
      sessionIds.unshift(ancestorId);
      ancestorId =
        this.unavailable.get(ancestorId)?.state.parentId ?? this.requireRecord(ancestorId).parentId;
    }
    sessionIds.unshift(this.mainAgentId);
    const forking = launch instanceof NativeSubagentRuntime;
    const config = forking ? launch.forkConfig(sessionIds) : launch;
    const workingDirectory = config.workingDirectory;
    if (!workingDirectory.trim()) {
      throw new AgentRequestError(
        "invalid_arguments",
        "Subagent workingDirectory must not be blank.",
      );
    }

    const createdAt = saved?.createdAt ?? this.deps.clock.now();
    const openHistory = this.options.openHistory;
    const runtime = createSubagentRuntime(
      config,
      {
        ...options,
        id,
        sessionIds,
        store: this.options.store,
        supervisor: this,
        delegation,
        deps: this.deps,
        openHistory: openHistory
          ? (sourceId) =>
              openHistory({
                sessionId: id,
                parentSessionId: parentId,
                workingDirectory,
                createdAt,
                ...(sourceId && { forkFrom: sourceId }),
              })
          : undefined,
        onEvent: (event) => this.recordRuntimeEvent(id, event),
      },
      saved,
    );
    const record: SubagentRecord = {
      id,
      parentId,
      depth,
      launchEpoch: 0,
      notifyOnCompletion: options.notifyOnCompletion,
      interruptedByMain: false,
      canDelegate: config.kind === "native" && delegation.available,
      subtreeStops: 0,
      kind: "delegated",
      title: options.title,
      model: runtime.model,
      workingDirectory,
      createdAt,
      ...(saved?.externalSessionId ? { externalSessionId: saved.externalSessionId } : {}),
      personaId: options.personaId,
      ...(runtime instanceof NativeSubagentRuntime
        ? {
            runtime,
            scheduler: this.nativeScheduler(id, runtime, !saved && !forking),
          }
        : {
            runtime,
            scheduler: undefined,
            unconsumed: [],
            submitting: false,
            operations: Promise.resolve(),
            completion: Promise.resolve(),
          }),
      run: saved
        ? structuredClone(saved.run)
        : { revision: 1, status: "running", startedAt: createdAt, interruptRequested: false },
      costTotal: saved?.costTotal ?? 0,
      usage: saved
        ? { ...saved.usage }
        : {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            contextWindowUsageTokens: 0,
            contextWindow: runtime.contextWindow,
          },
      admission: Promise.resolve(),
      starting: false,
    };
    return record;
  }

  /** Recovery has already settled input and tool calls for every agent before we bind runtimes. */
  async restore(
    agents: AgentsPackageOptions,
    saved: readonly SessionProtocolAgent[],
    options: { notifyOnCompletion: boolean; resolveRestoredModel: ModelResolver },
  ) {
    const modelContextKeys: Record<string, string> = {};
    for (const agent of saved.toSorted((a, b) => a.depth - b.depth)) {
      const state = workerRun(agent);
      try {
        const config = await resolveSavedSubagentConfig(agents, agent);
        const record = this.register(
          {
            ...agents,
            agents,
            parentId: state.parentId,
            title: state.title,
            notifyOnCompletion: state.parentId === this.mainAgentId && options.notifyOnCompletion,
            personaId: agent.settings.personaId,
          },
          config,
          state,
        );
        this.unavailable.delete(state.id);
        if (record.scheduler) modelContextKeys[state.id] = record.runtime.agent.modelContextKey;
      } catch (error) {
        const reason = `subagent ${state.id} could not be reopened: ${error instanceof Error ? error.message : String(error)}`;
        this.unavailable.set(state.id, { state, reason });
      }
    }
    const models = this.prepareModelRefresh(options.resolveRestoredModel);
    models.apply();
    return { unavailable: models.unavailable, modelContextKeys };
  }

  /** A missing model can return on reload. Other failed restores have no runtime to rebind. */
  prepareModelRefresh(resolve: ModelResolver) {
    const unavailable: Record<string, string> = {};
    for (const [id, failure] of this.unavailable) unavailable[id] = failure.reason;
    const updates: (() => void)[] = [];
    for (const record of this.delegatedRecords()) {
      if (!record.scheduler) continue;
      const { provider, id } = record.model;
      const model = resolve(provider, id);
      if (!model) unavailable[record.id] = `model '${provider}/${id}' is unavailable`;
      updates.push(() => {
        record.modelUnavailable = unavailable[record.id];
        record.runtime.setModelHeaders(model?.headers);
      });
    }
    return {
      unavailable,
      apply() {
        for (const update of updates) update();
      },
    };
  }

  /** Only a direct child of main can notify, and only while it runs. */
  noteInterruptBy(callerId: string, id: string): void {
    const record = this.requireRecord(id);
    if (
      callerId === this.mainAgentId &&
      record.parentId === callerId &&
      record.run.status === "running"
    ) {
      record.interruptedByMain = true;
    }
  }

  setCompletionNotification(callerId: string, id: string, enabled: boolean): void {
    const record = this.requireRecord(id);
    if (callerId !== this.mainAgentId || record.parentId !== callerId)
      throw new AgentRequestError("unknown_agent", `Unknown subagent ID: ${id}`);
    record.notifyOnCompletion = enabled;
  }

  sendInput(options: {
    id: string;
    prompt: string;
    mode: "queue" | "steer";
  }): Promise<SubagentConversationState> {
    const record = this.requireRecord(options.id);
    this.assertCanSend(record);
    if (record.scheduler) {
      return record.scheduler.admit(async () => {
        this.assertCanSend(record);
        await record.scheduler.send(options.prompt, options.mode);
        return this.read(record.id);
      });
    }
    return this.externalOperation(record, async () => {
      this.assertCanSend(this.requireRecord(record.id));
      const input = pendingUserInput(options.prompt, options.mode);
      if (record.run.status !== "running") {
        await this.startRun(record, input);
        this.startExternal(record, options.prompt);
      } else {
        await this.emit({
          type: "subagent_updated",
          state: this.toSnapshot(record),
          input,
          ...(options.mode === "steer" && { recordedInput: input.id }),
        });
        if (options.mode === "steer") {
          if (record.submitting) record.runtime.steer(options.prompt);
          else record.unconsumed.push(options.prompt);
        }
      }
      return this.read(record.id);
    });
  }

  private assertCanSend(record: SubagentRecord) {
    if (record.scheduler && record.modelUnavailable)
      throw new AgentRequestError("unavailable", record.modelUnavailable);
    if (
      record.subtreeStops > 0 ||
      (record.run.interruptRequested && record.run.status === "running")
    )
      throw new AgentRequestError("operation_failed", "Subagent is stopping");
    if (record.run.status !== "running" && this.getActiveCount() >= MAX_ACTIVE_SUBAGENTS)
      throw new AgentRequestError("operation_failed", "Subagent capacity reached");
    const queued =
      this.options.store.pending(record.id).length +
      (record.scheduler ? 0 : record.unconsumed.length + record.runtime.pendingSteering);
    if (queued >= 64)
      throw new AgentRequestError("operation_failed", "Subagent input queue is full");
  }

  async accepted(state: SubagentConversationState): Promise<SubagentConversationState> {
    await this.requireRecord(state.id).admission;
    return this.read(state.id);
  }

  read(id: string): SubagentConversationState {
    const available = this.records.get(id);
    const record = this.unavailable.get(id)?.state ?? this.requireRecord(id);
    const { run } = record;
    const pending =
      available?.kind === "delegated" && !available.scheduler
        ? {
            queue: this.options.store.pending(id).length,
            steer: available.runtime.pendingSteering + available.unconsumed.length,
          }
        : {
            queue: this.options.store.pending(id).filter((input) => input.mode === "queue").length,
            steer: this.options.store.pending(id).filter((input) => input.mode === "steer").length,
          };
    return {
      id,
      parentId: record.parentId,
      depth: record.depth,
      title: record.title,
      model: `${record.model.provider}/${record.model.id}:${record.model.reasoning}`,
      workingDirectory: record.workingDirectory,
      notifyOnCompletion: available?.kind === "delegated" && available.notifyOnCompletion,
      ...(run.status === "running"
        ? { status: run.interruptRequested ? "stopping" : "working" }
        : run.status === "failed"
          ? {
              status: "idle",
              reason: "failed",
              error: { code: run.failure.kind, message: run.failure.message },
            }
          : { status: "idle", reason: run.status === "succeeded" ? "completed" : "interrupted" }),
      pending,
      usage: {
        input: record.usage.input,
        output: record.usage.output,
        cacheRead: record.usage.cacheRead,
        cacheWrite: record.usage.cacheWrite,
        contextTokens: record.usage.contextWindowUsageTokens,
        contextWindow: record.usage.contextWindow,
        cost: record.costTotal,
      },
    };
  }

  async readTranscript<R extends TranscriptRequest>(
    id: string,
    request: R,
    signal?: AbortSignal,
  ): Promise<TranscriptAnswers[R["type"]]> {
    signal?.throwIfAborted();
    if (id === this.mainAgentId || (this.unavailable.has(id) && this.options.store.read(id))) {
      return answerTranscriptRequest(this.transcript(id).entries(), request);
    }
    return this.requireRecord(id).runtime.readTranscript(request, signal);
  }

  async waitForAgents(ids: string[], signal?: AbortSignal): Promise<SubagentConversationState[]> {
    const missing = ids.filter((id) => !this.records.has(id) && !this.unavailable.has(id));
    if (missing.length > 0)
      throw new AgentRequestError("unknown_agent", `Unknown subagent ID(s): ${missing.join(", ")}`);
    await raceWithAbort(Promise.race(ids.map((id) => this.waitForRecord(id))), signal);
    return ids.map((id) => this.read(id));
  }

  async interrupt(
    id: string,
    signal?: AbortSignal,
    wait = true,
    scope: "agent" | "subtree" = "agent",
  ): Promise<SubagentConversationState> {
    const record = this.requireRecord(id);
    if (scope === "subtree") {
      const targets = this.delegatedRecords().filter(
        (target) => target.id === id || this.isDescendant(target.id, id),
      );
      for (const target of targets) {
        target.launchEpoch++;
        target.subtreeStops++;
      }
      const requested = Promise.all(
        targets.map((target) => this.interrupt(target.id, undefined, false)),
      );
      const stopped = requested.finally(async () => {
        await Promise.allSettled(targets.map((target) => this.waitForRecord(target.id)));
        for (const target of targets) target.subtreeStops--;
      });
      if (wait) await raceWithAbort(stopped, signal);
      else {
        void stopped.catch(() => {});
        await raceWithAbort(requested, signal);
      }
      return this.read(id);
    }
    if (record.scheduler) {
      await record.scheduler.admit(async () => {
        await record.scheduler.cancel(true);
      });
    } else {
      await this.externalOperation(record, async () => {
        if (record.run.status !== "running" || record.run.interruptRequested) return;
        const run = { ...record.run, interruptRequested: true };
        await this.emit({
          type: "subagent_interrupt_requested",
          state: { ...this.toSnapshot(record), run },
          cancelled: this.options.store.pending(id).map((input) => input.id),
        });
        record.run = run;
        record.unconsumed = [];
        record.runtime.interrupt();
      });
    }
    if (wait) await raceWithAbort(this.waitForRecord(id), signal);
    return this.read(id);
  }

  /**
   * The reply of the latest turn, read from the worker's conversation. Only a completed turn has
   * one, because the conversation of a failed turn may not show where that turn began.
   */
  async getLastResponse(id: string, signal?: AbortSignal): Promise<string | undefined> {
    const record = this.unavailable.get(id)?.state ?? this.requireRecord(id);
    const { run } = record;
    if (run.status !== "succeeded") return undefined;
    const reply = await this.readTranscript(id, { type: "reply" }, signal);
    // An external read can race with the next turn writing to the same conversation.
    if (record.run.revision !== run.revision)
      throw new AgentRequestError("unavailable", "The agent started another turn during the read.");
    return reply;
  }

  hasRuntime(id: string): boolean {
    return this.records.get(id)?.kind === "delegated";
  }

  getSnapshot(id: string): SubagentStateSnapshot | undefined {
    const record = this.records.get(id);
    if (record?.kind !== "delegated") return this.unavailable.get(id)?.state;
    const snapshot = this.toSnapshot(record);
    const pending = this.options.store.pending(id);
    if (pending.length) snapshot.pendingInput = structuredClone([...pending]);
    return snapshot;
  }

  private nativeScheduler(id: string, runtime: NativeSubagentRuntime, spawning: boolean) {
    const { store } = this.options;
    return new AgentScheduler({
      pending: () => store.pending(id),
      accept: async (input) => {
        const record = this.requireRecord(id);
        if (spawning) {
          await this.emit({
            type: "subagent_spawned",
            state: { ...this.toSnapshot(record), pendingInput: [input] },
            config: runtime.agentConfig,
          });
          if (this.disposed)
            throw new AgentRequestError("operation_failed", "Agent pool is disposed");
          spawning = false;
          return;
        }
        if (record.run.status !== "running") await this.startRun(record, input);
        else await this.emit({ type: "subagent_updated", state: this.toSnapshot(record), input });
      },
      cancel: async (cancelled) => {
        const record = this.requireRecord(id);
        await this.emit({
          type: "subagent_interrupt_requested",
          state: { ...this.toSnapshot(record), run: { ...record.run, interruptRequested: true } },
          cancelled,
        });
        record.run.interruptRequested = true;
      },
      runTurn: (options) => runtime.runTurn(options),
      interrupt: () => runtime.interrupt(),
      record: async (input) => {
        await runtime.agent.commitUserText(pendingUserText(input), { historyEntryId: input.id });
      },
      recover: () => store.recover(id),
      idle: async (reason) => {
        if (!this.disposed)
          await this.finish(this.requireRecord(id), nativeOutcome(reason), reason);
      },
      failure: (error) => this.markUnavailable(id, error),
    });
  }

  private async startRun(
    record: SubagentRecord,
    input: SessionProtocolPendingUserMessage,
  ): Promise<void> {
    const run = {
      revision: record.run.revision + 1,
      startedAt: this.deps.clock.now(),
      interruptRequested: false,
      status: "running" as const,
    };
    // Reserve capacity while the host commits, without reporting the new run early.
    record.starting = true;
    try {
      await this.emit({
        type: "subagent_run_started",
        state: { ...this.toSnapshot(record), availability: "running", run },
        input,
        ...(!record.scheduler && { recordedInput: input.id }),
      });
      record.run = run;
    } finally {
      record.starting = false;
    }
  }

  private externalOperation<T>(record: ExternalWorker, operation: () => Promise<T>): Promise<T> {
    const result = record.operations.then(operation);
    record.operations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private startExternal(record: SubagentRecord & ExternalWorker, prompt: string): void {
    record.completion = this.runExternal(record, prompt).catch((error) =>
      this.markUnavailable(record.id, error),
    );
  }

  private async markUnavailable(id: string, error: unknown): Promise<void> {
    if (this.disposed) return;
    const record = this.requireRecord(id);
    record.run = this.finishedRun(record, runtimeFailure(error));
    const state = this.toSnapshot(record);
    const reason = error instanceof Error ? error.message : String(error);
    this.unavailable.set(id, { state, reason });
    this.records.delete(id);
    record.runtime.dispose();
    try {
      await this.emit({ type: "subagent_unavailable", state, reason });
    } catch {
      // The same sink that failed to save the run may also reject the live diagnostic.
    }
    if (record.notifyOnCompletion && !this.disposed) this.options.onCompletion(state);
  }

  private async runExternal(
    record: SubagentRecord & ExternalWorker,
    prompt: string,
  ): Promise<void> {
    while (!this.disposed) {
      let outcome: SubagentRuntimeOutcome;
      record.submitting = true;
      try {
        const result = await record.runtime.submit(prompt);
        if (!record.run.interruptRequested) record.unconsumed.push(...result.unconsumed);
        outcome = result.outcome;
      } catch (error) {
        outcome = runtimeFailure(error);
      } finally {
        record.submitting = false;
      }
      const next = await this.externalOperation(record, async () => {
        if (this.disposed) return;
        try {
          if (record.run.interruptRequested) outcome = { status: "interrupted" };
          else {
            const steer = record.unconsumed.shift();
            if (steer !== undefined) return steer;
            const queued = this.options.store.pending(record.id)[0];
            if (queued) {
              await this.recordExternalInput(record, queued.id);
              return pendingUserText(queued);
            }
          }
          await this.finish(record, outcome, idleReason(outcome));
        } catch (error) {
          if (record.run.status !== "running") throw error;
          // A rejected handoff or idle write must never rerun the provider action.
          record.unconsumed = [];
          for (const input of this.options.store.pending(record.id))
            await this.recordExternalInput(record, input.id);
          const failure = runtimeFailure(error);
          await this.finish(record, failure, idleReason(failure));
        }
      });
      if (next === undefined) return;
      prompt = next;
    }
  }

  private async recordExternalInput(record: SubagentRecord, recordedInput: string): Promise<void> {
    await this.emit({ type: "subagent_updated", state: this.toSnapshot(record), recordedInput });
  }

  private finishedRun(
    record: SubagentRecord,
    outcome: SubagentRuntimeOutcome,
  ): SubagentStateSnapshot["run"] {
    const base = {
      revision: record.run.revision,
      startedAt: record.run.startedAt,
      finishedAt: this.deps.clock.now(),
      interruptRequested: record.run.interruptRequested,
    };
    return outcome.status === "interrupted"
      ? {
          ...base,
          status: "interrupted",
          failure: { kind: "interrupted", message: "Subagent run was interrupted." },
        }
      : { ...base, ...outcome };
  }

  private async finish(
    record: SubagentRecord,
    outcome: SubagentRuntimeOutcome,
    reason: SessionProtocolIdleReason,
  ) {
    const run = this.finishedRun(record, outcome);
    const state = { ...this.toSnapshot(record), availability: "idle" as const, run };
    await this.emit({ type: "subagent_finished", state, reason });
    record.run = run;
    const ignored = record.interruptedByMain && outcome.status === "interrupted";
    record.interruptedByMain = false;
    if (record.notifyOnCompletion && !ignored) this.options.onCompletion(state);
  }

  private async recordRuntimeEvent(id: string, event: SubagentRuntimeEvent): Promise<void> {
    const record = this.records.get(id);
    if (record?.kind !== "delegated") return;
    if (event.type === "native_event") {
      await this.emit({
        type: "subagent_event",
        state: this.toSnapshot(record),
        event: event.event,
      });
    } else if (event.type === "external_session") {
      await this.emit({
        type: "subagent_session_bound",
        state: { ...this.toSnapshot(record), externalSessionId: event.id },
      });
      record.externalSessionId = event.id;
    } else if (event.type === "activity") {
      await this.emit({
        type: "subagent_activity",
        state: this.toSnapshot(record),
        activity: event.activity,
      });
    } else {
      const { usage, cost } = event.entry;
      const costTotal = record.costTotal + cost.total;
      const totals = {
        input: record.usage.input + usage.input,
        output: record.usage.output + usage.output,
        cacheRead: record.usage.cacheRead + usage.cacheRead,
        cacheWrite: record.usage.cacheWrite + usage.cacheWrite,
        contextWindowUsageTokens: event.contextTokens,
        contextWindow: event.contextWindow,
      };
      // Native usage is committed with the assistant response.
      if (!record.scheduler)
        await this.emit({
          type: "subagent_usage",
          state: { ...this.toSnapshot(record), usage: totals, costTotal },
        });
      record.costTotal = costTotal;
      record.usage = totals;
      (this.options.recordUsage ?? appendUsageLogEntry)({
        ...event.entry,
        sessionId: record.id,
        personaId: record.personaId,
        agent: { type: "subagent" },
      });
    }
  }

  private requireRecord(id: string): SubagentRecord {
    const failure = this.unavailable.get(id);
    if (failure) throw new AgentRequestError("unavailable", failure.reason);
    const record = this.records.get(id);
    if (record?.kind !== "delegated")
      throw new AgentRequestError("unknown_agent", `Unknown subagent ID: ${id}`);
    return record;
  }

  list(): SubagentConversationState[] {
    return [
      ...this.delegatedRecords().map((record) => this.read(record.id)),
      ...Array.from(this.unavailable.keys(), (id) => this.read(id)),
    ];
  }

  private async waitForRecord(id: string): Promise<void> {
    if (this.unavailable.has(id)) return;
    const record = this.requireRecord(id);
    if (record.scheduler) return await record.scheduler.waitForIdle();
    await record.admission;
    do {
      await record.operations;
      await record.completion;
    } while (record.run.status === "running" && !this.disposed);
  }

  private toSnapshot(record: SubagentRecord): SubagentStateSnapshot {
    return {
      id: record.id,
      parentId: record.parentId,
      depth: record.depth,
      title: record.title,
      availability: record.run.status === "running" ? "running" : "idle",
      model: { ...record.model },
      workingDirectory: record.workingDirectory,
      createdAt: record.createdAt,
      ...(record.externalSessionId ? { externalSessionId: record.externalSessionId } : {}),
      run: structuredClone(record.run),
      costTotal: record.costTotal,
      usage: { ...record.usage },
    };
  }

  private async emit(event: SubagentEvent): Promise<void> {
    await this.options.onEvent(event);
    this.options.store.observe?.(event);
  }
}

function nativeOutcome(reason: SessionProtocolIdleReason): SubagentRuntimeOutcome {
  if (reason.status === "completed") return { status: "succeeded" };
  if (reason.status === "interrupted") return { status: "interrupted" };
  return {
    status: "failed",
    failure: { ...(reason.details ?? { kind: "runtimeError" as const }), message: reason.message },
  };
}

function idleReason(outcome: SubagentRuntimeOutcome): SessionProtocolIdleReason {
  if (outcome.status === "succeeded") return { status: "completed" };
  if (outcome.status === "interrupted") return { status: "interrupted" };
  const { message, ...details } = outcome.failure;
  return { status: "failed", message, details };
}

type TranscriptTree = {
  agentId: string;
  title: string;
  isSelf: boolean;
  children: TranscriptTree[];
};

export class ScopedAgentSupervisor {
  constructor(
    private readonly supervisor: AgentSupervisor,
    readonly callerId: string,
  ) {}
  private check(id: string): void {
    if (!this.supervisor.isDescendant(id, this.callerId))
      throw new AgentRequestError("unknown_agent", `Unknown subagent ID: ${id}`);
  }
  prepareSpawn(): number {
    return this.supervisor.prepareSpawn(this.callerId);
  }
  spawn(options: Omit<Parameters<AgentSupervisor["spawn"]>[0], "parentId">) {
    return this.supervisor.accepted(this.supervisor.spawn({ ...options, parentId: this.callerId }));
  }
  fork(id: string, options: ForkOptions, signal: AbortSignal) {
    this.check(id);
    return this.supervisor.fork(this.callerId, id, options, signal);
  }
  list() {
    return this.supervisor
      .list()
      .filter((state) => this.supervisor.isDescendant(state.id, this.callerId));
  }
  getCapacity() {
    return this.supervisor.getCapacity();
  }
  read(id: string) {
    this.check(id);
    return this.supervisor.read(id);
  }
  setCompletionNotification(id: string, enabled: boolean): void {
    this.supervisor.setCompletionNotification(this.callerId, id, enabled);
  }
  sendInput(options: Parameters<AgentSupervisor["sendInput"]>[0]) {
    this.check(options.id);
    return this.supervisor.sendInput(options);
  }
  interrupt(id: string, signal?: AbortSignal, wait = true, scope: "agent" | "subtree" = "agent") {
    this.check(id);
    this.supervisor.noteInterruptBy(this.callerId, id);
    return this.supervisor.interrupt(id, signal, wait, scope);
  }
  waitForAgents(ids: string[], signal?: AbortSignal) {
    for (const id of ids) this.check(id);
    return this.supervisor.waitForAgents(ids, signal);
  }
  transcriptTree(): TranscriptTree {
    const children = Map.groupBy(this.supervisor.list(), (agent) => agent.parentId);
    const node = (agentId: string, title: string): TranscriptTree => ({
      agentId,
      title,
      isSelf: agentId === this.callerId,
      children: (children.get(agentId) ?? []).map((child) => node(child.id, child.title)),
    });
    return node(this.supervisor.mainAgentId, "Main agent");
  }
  readTranscript<R extends TranscriptRequest>(id: string, request: R, signal?: AbortSignal) {
    return this.supervisor.readTranscript(id, request, signal);
  }
  getSnapshot(id: string) {
    this.check(id);
    return this.supervisor.getSnapshot(id);
  }
  getLastResponse(id: string, signal?: AbortSignal) {
    this.check(id);
    return this.supervisor.getLastResponse(id, signal);
  }
}
