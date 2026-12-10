import { randomUUID } from "node:crypto";
import { AgentRuntime } from "../agent/agent_runtime.js";
import { AVAILABLE, unavailable } from "../agent/capabilities.js";
import { type AgentsPackageOptions, resolveSavedSubagentConfig } from "../code_mode/agents.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { OpenSubagentHistory } from "../history/recorder.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import { type CoreDeps, createDefaultCoreDeps } from "../runtime/deps.js";
import type { AgentJobRegistry } from "../tools/agent_jobs.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { appendUsageLogEntry, type UsageRecorder } from "../usage/logs.js";
import { AgentRequestError } from "./errors.js";
import type { SubagentRuntimeEvent } from "./events.js";
import { formatActiveSubagentsForCompaction } from "./format.js";
import { createSubagentRuntime, type SubagentLaunch, type SubagentRuntime } from "./runtime.js";
import { InvalidSubagentStateError, type SubagentStateStore } from "./state_store.js";
import type { TraceAnswers, TraceRequest } from "./trace.js";
import type {
  SubagentCapacitySnapshot,
  SubagentConversationState,
  SubagentEvent,
  SubagentRunFailure,
  SubagentRunSnapshot,
  SubagentRuntimeConfig,
  SubagentStateSnapshot,
  SubagentUsageSnapshot,
} from "./types.js";

type RegisterOptions = {
  parentId: string;
  notifyOnCompletion: boolean;
  agents: AgentsPackageOptions;
  title: string;
  originHistoryEntryId: string;
  config: SessionRuntimeSettings;
  backend: ToolExecutionBackend;
  jobs: AgentJobRegistry;
  history: HistoryQuery;
  mcp: McpManager;
  personaId?: string;
};

type SpawnOptions = RegisterOptions & {
  launchEpoch: number;
  runtimeConfig: SubagentRuntimeConfig;
  prompt: string;
};

const MAX_ACTIVE_SUBAGENTS = 16;

type SubagentRecord = {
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
  originHistoryEntryId: string;
  claudeCodeSessionId?: string;
  antigravitySessionId?: string;
  personaId?: string;
  runtime: SubagentRuntime;
  run: SubagentRunSnapshot;
  costTotal: number;
  usage: SubagentUsageSnapshot;
  completion: Promise<void>;
  pending: { prompt: string; mode: "queue" | "steer" }[];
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
  private readonly deps: CoreDeps;
  private mainLaunchEpoch = 0;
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
    let record = this.records.get(id);
    while (record?.parentId) {
      if (record.parentId === callerId) return true;
      record = this.records.get(record.parentId);
    }
    return false;
  }

  scope(callerId: string): ScopedAgentSupervisor {
    return new ScopedAgentSupervisor(this, callerId);
  }

  prepareSpawn(callerId: string): number {
    if (this.disposed) throw new AgentRequestError("operation_failed", "Agent pool is disposed");
    if (callerId === this.mainAgentId) return this.mainLaunchEpoch;
    const parent = this.requireRecord(callerId);
    if (!parent.canDelegate || parent.subtreeStops > 0 || parent.run.interruptRequested)
      throw new AgentRequestError("operation_failed", "Agent cannot delegate");
    return parent.launchEpoch;
  }

  /** Stops the workers in memory. Their saved state stays for the next time the session opens. */
  dispose(): void {
    this.disposed = true;
    this.mainLaunchEpoch++;
    for (const record of this.records.values()) record.runtime.dispose();
    this.records.clear();
  }

  /** Drops workers whose origin is gone and returns their IDs for {@link forget}. */
  retainOrigins(originHistoryEntryIds: ReadonlySet<string>): string[] {
    const removed: string[] = [];
    this.mainLaunchEpoch++;
    for (const record of this.delegatedRecords()) {
      const id = record.id;
      if (originHistoryEntryIds.has(record.originHistoryEntryId)) continue;
      removed.push(id);
      this.records.delete(id);
      record.runtime.dispose();
    }
    return removed;
  }

  /** Deletes the saved state of removed workers, after the parent has committed their removal. */
  async forget(ids: readonly string[]): Promise<void> {
    for (const id of ids) await this.options.store.remove(id);
  }

  getCapacity(): SubagentCapacitySnapshot {
    return { running: this.getActiveCount(), limit: MAX_ACTIVE_SUBAGENTS };
  }

  async waitForIdle(): Promise<void> {
    while (this.getActiveCount() > 0) {
      await Promise.allSettled(this.delegatedRecords().map((record) => record.completion));
    }
  }

  getActiveCount(): number {
    return this.delegatedRecords().filter((record) => record.run.status === "running").length;
  }

  getActiveCompactionContext(callerId: string): string | undefined {
    const active = this.scope(callerId)
      .list()
      .filter((state) => state.status !== "idle");
    if (active.length === 0) return undefined;
    const state = formatActiveSubagentsForCompaction(active);
    return `<active-subagents>\n${state}\n</active-subagents>`;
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
    const launch: SubagentLaunch =
      options.runtimeConfig.kind === "native"
        ? { kind: "native", config: options.runtimeConfig }
        : options.runtimeConfig.kind === "antigravity"
          ? { kind: "antigravity", config: options.runtimeConfig }
          : { kind: "claude-code", config: options.runtimeConfig };
    const record = this.register(options, launch);
    this.startRun(record, options.prompt, "subagent_spawned");
    return this.read(record.id);
  }

  private register(
    options: RegisterOptions,
    launch: SubagentLaunch,
    saved?: SubagentStateSnapshot,
  ): SubagentRecord {
    const parentId = options.parentId;
    const parent = parentId === this.mainAgentId ? undefined : this.requireRecord(parentId);
    const depth = (parent?.depth ?? 0) + 1;
    const workingDirectory = launch.config.workingDirectory.trim();
    if (!workingDirectory) {
      throw new AgentRequestError(
        "invalid_arguments",
        "Subagent workingDirectory must not be blank.",
      );
    }
    launch.config = { ...launch.config, workingDirectory };

    const id = saved?.id ?? randomUUID();
    const delegation =
      depth < MAX_DELEGATION_DEPTH
        ? AVAILABLE
        : unavailable(`subagents at depth ${MAX_DELEGATION_DEPTH} cannot start their own`);
    const sessionIds: string[] = [id];
    let ancestorId = parentId;
    while (ancestorId !== this.mainAgentId) {
      sessionIds.unshift(ancestorId);
      ancestorId = this.requireRecord(ancestorId).parentId;
    }
    sessionIds.unshift(this.mainAgentId);
    const createdAt = saved?.createdAt ?? this.deps.clock.now();
    const openHistory = this.options.openHistory;
    const runtime = createSubagentRuntime(launch, {
      ...options,
      id,
      sessionIds,
      supervisor: this,
      delegation,
      agents: options.agents,
      deps: this.deps,
      openHistory: openHistory
        ? () =>
            openHistory({ sessionId: id, parentSessionId: parentId, workingDirectory, createdAt })
        : undefined,
      onEvent: async (event) => await this.recordRuntimeEvent(id, event),
    });
    const record: SubagentRecord = {
      id,
      parentId,
      depth,
      launchEpoch: 0,
      notifyOnCompletion: options.notifyOnCompletion,
      interruptedByMain: false,
      canDelegate: launch.kind === "native" && delegation.available,
      subtreeStops: 0,
      kind: "delegated",
      title: options.title,
      model: runtime.model,
      workingDirectory,
      createdAt,
      originHistoryEntryId: parent?.originHistoryEntryId ?? options.originHistoryEntryId,
      ...(saved?.claudeCodeSessionId ? { claudeCodeSessionId: saved.claudeCodeSessionId } : {}),
      ...(saved?.antigravitySessionId ? { antigravitySessionId: saved.antigravitySessionId } : {}),
      personaId: options.personaId,
      runtime,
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
      completion: Promise.resolve(),
      pending: [],
    };
    this.records.set(id, record);
    return record;
  }

  /**
   * Reopens the saved workers of a recovered session as idle workers, parents first.
   * Returns the workers it reopened; the others have no saved conversation. A worker whose
   * configuration cannot be rebuilt fails the reopen.
   */
  async restore(
    agents: AgentsPackageOptions,
    saved: readonly SubagentStateSnapshot[],
    options: { notifyOnCompletion: boolean },
  ): Promise<SubagentStateSnapshot[]> {
    const restored: SubagentStateSnapshot[] = [];
    for (const state of saved.toSorted((a, b) => a.depth - b.depth)) {
      if (state.parentId !== this.mainAgentId && !this.records.has(state.parentId)) continue;
      const launch = await this.savedLaunch(agents, state);
      if (!launch) continue;
      const record = this.register(
        {
          ...agents,
          agents,
          parentId: state.parentId,
          title: state.title,
          originHistoryEntryId: state.originHistoryEntryId,
          notifyOnCompletion: state.parentId === this.mainAgentId && options.notifyOnCompletion,
          personaId: agents.persona.id,
        },
        launch,
        state,
      );
      if (record.run.status === "running")
        this.finishInterrupted(record, "Subagent run was interrupted by a restart.");
      restored.push(this.toSnapshot(record));
    }
    return restored;
  }

  private async savedLaunch(
    agents: AgentsPackageOptions,
    state: SubagentStateSnapshot,
  ): Promise<SubagentLaunch | undefined> {
    let config: SubagentRuntimeConfig;
    try {
      config = await resolveSavedSubagentConfig(agents, state);
    } catch (error) {
      // The conversation is intact, so the session must stay openable once this is fixed.
      throw new Error(
        `subagent ${state.id} could not be reopened: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (config.kind === "claude-code") {
      if (!state.claudeCodeSessionId) return undefined;
      return {
        kind: "claude-code",
        config,
        restored: {
          sessionId: state.claudeCodeSessionId,
          usage: {
            input: state.usage.input,
            output: state.usage.output,
            cacheRead: state.usage.cacheRead,
            cacheWrite: state.usage.cacheWrite,
          },
          cost: state.costTotal,
          contextTokens: state.usage.contextWindowUsageTokens,
          contextSize: state.usage.contextWindow,
        },
      };
    }
    if (config.kind === "antigravity") {
      if (!state.antigravitySessionId) return undefined;
      return {
        kind: "antigravity",
        config,
        restored: {
          sessionId: state.antigravitySessionId,
          usage: {
            input: state.usage.input,
            output: state.usage.output,
            cacheRead: state.usage.cacheRead,
            cacheWrite: state.usage.cacheWrite,
          },
          contextTokens: state.usage.contextWindowUsageTokens,
          contextSize: state.usage.contextWindow,
        },
      };
    }
    try {
      const restored = await this.options.store.read(state.id);
      return restored ? { kind: "native", config, restored } : undefined;
    } catch (error) {
      if (error instanceof InvalidSubagentStateError) return undefined;
      throw error;
    }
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
  }): SubagentConversationState {
    const record = this.requireRecord(options.id);
    if (
      record.subtreeStops > 0 ||
      (record.run.interruptRequested && record.run.status === "running")
    )
      throw new AgentRequestError("operation_failed", "Subagent is stopping");
    if (record.run.status !== "running" && this.getActiveCount() >= MAX_ACTIVE_SUBAGENTS)
      throw new AgentRequestError("operation_failed", "Subagent capacity reached");
    if (record.pending.length + record.runtime.pendingSteering >= 64)
      throw new AgentRequestError("operation_failed", "Subagent input queue is full");
    if (record.run.status === "running") {
      if (options.mode === "steer") record.runtime.steer(options.prompt);
      else record.pending.push({ prompt: options.prompt, mode: options.mode });
    } else {
      this.beginFollowup(record, options.prompt);
    }
    return this.read(record.id);
  }

  private beginFollowup(record: SubagentRecord, prompt: string): void {
    record.run = {
      revision: record.run.revision + 1,
      status: "running",
      startedAt: this.deps.clock.now(),
      interruptRequested: false,
    };
    this.startRun(record, prompt, "subagent_run_started");
  }

  read(id: string): SubagentConversationState {
    const record = this.requireRecord(id);
    const { run } = record;
    return {
      id,
      parentId: record.parentId,
      depth: record.depth,
      title: record.title,
      model: `${record.model.provider}/${record.model.id}:${record.model.reasoning}`,
      workingDirectory: record.workingDirectory,
      notifyOnCompletion: record.notifyOnCompletion,
      ...(run.status === "running"
        ? { status: run.interruptRequested ? "stopping" : "working" }
        : run.status === "failed"
          ? {
              status: "idle",
              reason: "failed",
              error: { code: run.failure.kind, message: run.failure.message },
            }
          : { status: "idle", reason: run.status === "succeeded" ? "completed" : "interrupted" }),
      pending: {
        queue: record.pending.filter((input) => input.mode === "queue").length,
        steer:
          record.runtime.pendingSteering +
          record.pending.filter((input) => input.mode === "steer").length,
      },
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

  /** Answers a read of the worker's conversation from the worker itself. */
  readTrace<R extends TraceRequest>(
    id: string,
    request: R,
    signal?: AbortSignal,
  ): Promise<TraceAnswers[R["type"]]> {
    return this.requireRecord(id).runtime.readTrace(request, signal);
  }

  async waitForAgents(ids: string[], signal?: AbortSignal): Promise<SubagentConversationState[]> {
    const missing = ids.filter((id) => !this.records.has(id));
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
      const stopping = Promise.allSettled(
        targets.map(async (target) => {
          try {
            await this.interrupt(target.id, undefined, false);
          } finally {
            await this.waitForRecord(target.id);
          }
        }),
      )
        .then((results) => {
          const failure = results.find((result) => result.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
        })
        .finally(() => {
          for (const target of targets) target.subtreeStops--;
        });
      if (wait) await raceWithAbort(stopping, signal);
      else void stopping.catch(() => {});
      return this.read(id);
    }
    if (record.run.status === "running") {
      record.pending = [];
      record.run.interruptRequested = true;
      record.runtime.interrupt();
      await this.emit({ type: "subagent_interrupt_requested", state: this.toSnapshot(record) });
    }
    if (wait) await raceWithAbort(this.waitForRecord(id), signal);
    return this.read(id);
  }

  /**
   * The reply of the latest turn, read from the worker's conversation. Only a completed turn has
   * one, because the conversation of a failed turn may not show where that turn began.
   */
  async getLastResponse(id: string, signal?: AbortSignal): Promise<string | undefined> {
    const record = this.requireRecord(id);
    if (record.run.status !== "succeeded") return undefined;
    return await record.runtime.readTrace({ type: "reply" }, signal);
  }

  getSnapshot(id: string): SubagentStateSnapshot | undefined {
    const record = this.records.get(id);
    return record?.kind === "delegated" ? this.toSnapshot(record) : undefined;
  }

  private startRun(
    record: SubagentRecord,
    prompt: string,
    eventType: "subagent_spawned" | "subagent_run_started",
  ): void {
    record.completion = (async () => {
      try {
        await this.emit({ type: eventType, state: this.toSnapshot(record) });
        if (this.records.get(record.id) !== record || record.run.interruptRequested) {
          this.finishInterrupted(record);
        } else {
          const { outcome, unconsumed } = await record.runtime.submit(prompt);
          if (record.run.interruptRequested || outcome.status === "interrupted") {
            this.finishInterrupted(record);
          } else {
            record.pending.push(
              ...unconsumed.map((prompt) => ({ prompt, mode: "steer" as const })),
            );
            if (outcome.status === "failed") this.finishFailed(record, outcome.failure);
            else this.finishSucceeded(record, outcome.response);
          }
        }
      } catch (error) {
        if (record.run.interruptRequested) this.finishInterrupted(record);
        else
          this.finishFailed(record, {
            kind: "runtime-error",
            message: error instanceof Error ? error.message : String(error),
          });
      }
      if (this.records.get(record.id) === record) {
        const next = record.pending.shift();
        if (next && !record.run.interruptRequested) {
          this.beginFollowup(record, next.prompt);
          return await record.completion;
        }
        const interruptedByMain = record.interruptedByMain && record.run.status === "interrupted";
        record.interruptedByMain = false;
        if (record.notifyOnCompletion && !interruptedByMain) {
          this.options.onCompletion(this.toSnapshot(record));
        }
        await this.emit({ type: "subagent_finished", state: this.toSnapshot(record) });
      }
    })();
  }

  private finishSucceeded(record: SubagentRecord, response: string): void {
    record.run = {
      revision: record.run.revision,
      status: "succeeded",
      startedAt: record.run.startedAt,
      finishedAt: this.deps.clock.now(),
      interruptRequested: false,
      response,
    };
  }

  private finishInterrupted(
    record: SubagentRecord,
    message = "Subagent run was interrupted.",
  ): void {
    record.run = {
      revision: record.run.revision,
      status: "interrupted",
      startedAt: record.run.startedAt,
      finishedAt: this.deps.clock.now(),
      interruptRequested: true,
      failure: { kind: "interrupted", message },
    };
  }

  private finishFailed(
    record: SubagentRecord,
    failure: Exclude<SubagentRunFailure, { kind: "interrupted" }>,
  ): void {
    record.run = {
      revision: record.run.revision,
      status: "failed",
      startedAt: record.run.startedAt,
      finishedAt: this.deps.clock.now(),
      interruptRequested: record.run.interruptRequested,
      failure,
    };
  }

  private async recordRuntimeEvent(id: string, event: SubagentRuntimeEvent): Promise<void> {
    const record = this.records.get(id);
    if (record?.kind !== "delegated") return;
    if (event.type === "native_state") {
      await this.options.store.save(id, event.state);
    } else if (event.type === "claude_code_session") {
      record.claudeCodeSessionId = event.id;
      await this.emit({ type: "subagent_updated", state: this.toSnapshot(record) });
    } else if (event.type === "antigravity_session") {
      record.antigravitySessionId = event.id;
      await this.emit({ type: "subagent_updated", state: this.toSnapshot(record) });
    } else if (event.type === "activity") {
      await this.emit({
        type: "subagent_activity",
        state: this.toSnapshot(record),
        activity: event.activity,
      });
    } else {
      const { usage, cost } = event.entry;
      record.costTotal += cost.total;
      record.usage = {
        input: record.usage.input + usage.input,
        output: record.usage.output + usage.output,
        cacheRead: record.usage.cacheRead + usage.cacheRead,
        cacheWrite: record.usage.cacheWrite + usage.cacheWrite,
        contextWindowUsageTokens: event.contextTokens,
        contextWindow: event.contextWindow,
      };
      (this.options.recordUsage ?? appendUsageLogEntry)({
        ...event.entry,
        sessionId: record.id,
        personaId: record.personaId ?? event.entry.personaId,
        agent: { type: "subagent" },
      });
      await this.emit({ type: "subagent_updated", state: this.toSnapshot(record) });
    }
  }

  private requireRecord(id: string): SubagentRecord {
    const record = this.records.get(id);
    if (record?.kind !== "delegated")
      throw new AgentRequestError("unknown_agent", `Unknown subagent ID: ${id}`);
    return record;
  }

  list(): SubagentConversationState[] {
    return this.delegatedRecords().map((record) => this.read(record.id));
  }

  private async waitForRecord(id: string): Promise<SubagentRecord> {
    const record = this.requireRecord(id);
    do {
      await record.completion;
    } while (record.run.status === "running");
    return record;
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
      originHistoryEntryId: record.originHistoryEntryId,
      ...(record.claudeCodeSessionId ? { claudeCodeSessionId: record.claudeCodeSessionId } : {}),
      ...(record.antigravitySessionId ? { antigravitySessionId: record.antigravitySessionId } : {}),
      run: structuredClone(record.run),
      costTotal: record.costTotal,
      usage: { ...record.usage },
    };
  }

  private async emit(event: SubagentEvent): Promise<void> {
    await this.options.onEvent(event);
  }
}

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
    return this.supervisor.spawn({ ...options, parentId: this.callerId });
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
  readTrace<R extends TraceRequest>(id: string, request: R, signal?: AbortSignal) {
    this.check(id);
    return this.supervisor.readTrace(id, request, signal);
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
