import { randomUUID } from "node:crypto";
import type { SessionProtocolPendingUserMessage } from "../../protocol/session_protocol.js";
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

import { NativeSubagentRuntime } from "./native_subagent_runtime.js";
import {
  createSubagentRuntime,
  type SubagentLaunch,
  type SubagentRuntimeOutcome,
} from "./runtime.js";
import type { SubagentStateStore } from "./state_store.js";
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
  externalSessionId?: string;
  personaId?: string;
  runtime: ReturnType<typeof createSubagentRuntime>;
  run: SubagentRunSnapshot;
  costTotal: number;
  usage: SubagentUsageSnapshot;
  completion: Promise<void>;
  admission: Promise<void>;
  pending: SessionProtocolPendingUserMessage[];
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
    if (callerId === this.mainAgentId) return 0;
    const parent = this.requireRecord(callerId);
    if (!parent.canDelegate || parent.subtreeStops > 0 || parent.run.interruptRequested)
      throw new AgentRequestError("operation_failed", "Agent cannot delegate");
    return parent.launchEpoch;
  }

  /** Stops the workers in memory. Their saved state stays for the next time the session opens. */
  dispose(): void {
    this.disposed = true;
    for (const record of this.records.values()) record.runtime.dispose();
    this.records.clear();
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
    record.pending.push({ id: `history-${randomUUID()}`, mode: "steer", text: options.prompt });
    this.startRun(record, "subagent_spawned");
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
      store: this.options.store,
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
      ...(saved?.externalSessionId ? { externalSessionId: saved.externalSessionId } : {}),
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
      admission: Promise.resolve(),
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
          notifyOnCompletion: state.parentId === this.mainAgentId && options.notifyOnCompletion,
          personaId: agents.persona.id,
        },
        launch,
        state,
      );
      if (record.runtime instanceof NativeSubagentRuntime && state.pendingInput?.length) {
        // A crash between saving the user message and publishing the shorter queue must not duplicate it.
        const savedIds = this.transcript(record.id).positions;
        for (const { id, text } of state.pendingInput) {
          if (!savedIds.has(id)) await record.runtime.record(id, text);
        }
      }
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
      if (!state.externalSessionId) return undefined;
      return {
        kind: "claude-code",
        config,
        restored: {
          sessionId: state.externalSessionId,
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
      if (!state.externalSessionId) return undefined;
      return {
        kind: "antigravity",
        config,
        restored: {
          sessionId: state.externalSessionId,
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
    const restored = await this.options.store.read(state.id);
    return restored || state.pendingInput?.length
      ? { kind: "native", config, restored }
      : undefined;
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
    const externalSteering =
      record.runtime instanceof NativeSubagentRuntime ? 0 : record.runtime.pendingSteering;
    if (record.pending.length + externalSteering >= 64)
      throw new AgentRequestError("operation_failed", "Subagent input queue is full");
    if (
      record.run.status === "running" &&
      options.mode === "steer" &&
      !(record.runtime instanceof NativeSubagentRuntime)
    ) {
      record.runtime.steer(options.prompt);
    } else {
      const input = { id: `history-${randomUUID()}`, text: options.prompt, mode: options.mode };
      if (input.mode === "steer") {
        const queue = record.pending.findIndex((entry) => entry.mode === "queue");
        record.pending.splice(queue < 0 ? record.pending.length : queue, 0, input);
      } else record.pending.push(input);
      if (record.run.status !== "running") this.beginFollowup(record, input);
      else if (record.runtime instanceof NativeSubagentRuntime) {
        record.admission = this.admitInput(record, "subagent_updated", input);
        void record.admission.catch(() => record.runtime.interrupt());
      }
    }
    return this.read(record.id);
  }

  async accepted(state: SubagentConversationState): Promise<SubagentConversationState> {
    await this.requireRecord(state.id).admission;
    return state;
  }

  private async admitInput(
    record: SubagentRecord,
    type: "subagent_spawned" | "subagent_run_started" | "subagent_updated",
    input?: SessionProtocolPendingUserMessage,
  ): Promise<void> {
    try {
      await this.emit({ type, state: this.toSnapshot(record) });
    } catch (error) {
      if (input) record.pending = record.pending.filter((entry) => entry !== input);
      throw error;
    }
  }

  private beginFollowup(record: SubagentRecord, input?: SessionProtocolPendingUserMessage): void {
    record.run = {
      revision: record.run.revision + 1,
      status: "running",
      startedAt: this.deps.clock.now(),
      interruptRequested: false,
    };
    this.startRun(record, "subagent_run_started", input);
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
          (record.runtime instanceof NativeSubagentRuntime ? 0 : record.runtime.pendingSteering) +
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

  private async runWorker(record: SubagentRecord): Promise<SubagentRuntimeOutcome> {
    const { runtime } = record;
    if (!(runtime instanceof NativeSubagentRuntime)) {
      const { outcome, unconsumed } = await runtime.submit(record.pending.shift()!.text);
      if (!record.run.interruptRequested) {
        for (const text of unconsumed)
          record.pending.push({ id: `history-${randomUUID()}`, mode: "steer", text });
      }
      return outcome;
    }
    let allowQueue = true;
    const peek = () => {
      const inputs =
        allowQueue && record.pending[0]?.mode === "queue"
          ? record.pending.slice(0, 1)
          : record.pending.filter(({ mode }) => mode === "steer");
      return inputs.map(({ id, text }) => ({ historyEntryId: id, text }));
    };
    return await runtime.submit({
      peek,
      take: async () => {
        const inputs = peek();
        allowQueue = false;
        await record.admission;
        return record.run.interruptRequested ? [] : inputs;
      },
    });
  }

  private startRun(
    record: SubagentRecord,
    eventType: "subagent_spawned" | "subagent_run_started",
    input?: SessionProtocolPendingUserMessage,
  ): void {
    record.admission = this.admitInput(record, eventType, input);
    record.completion = (async () => {
      let admitted = false;
      try {
        await record.admission;
        admitted = true;
        if (this.records.get(record.id) !== record || record.run.interruptRequested) {
          this.finishInterrupted(record);
        } else {
          const outcome = await this.runWorker(record);
          if (record.runtime instanceof NativeSubagentRuntime && outcome.status !== "succeeded") {
            while (record.pending.length && !record.run.interruptRequested && !this.disposed) {
              const { id, text } = record.pending[0]!;
              await record.admission;
              if (!record.run.interruptRequested && !this.disposed)
                await record.runtime.record(id, text);
            }
          }
          if (record.run.interruptRequested || outcome.status === "interrupted")
            this.finishInterrupted(record);
          else if (outcome.status === "failed") this.finishFailed(record, outcome.failure);
          else this.finishSucceeded(record, outcome.response);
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
        if (!admitted && eventType === "subagent_spawned") {
          this.records.delete(record.id);
          record.runtime.dispose();
          return;
        }
        if (
          admitted &&
          record.pending.length &&
          !record.run.interruptRequested &&
          (record.run.status === "succeeded" || !(record.runtime instanceof NativeSubagentRuntime))
        ) {
          this.beginFollowup(record);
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
    if (event.type === "native_event") {
      await this.emit({
        type: "subagent_event",
        state: this.toSnapshot(record),
        event: event.event,
      });
    } else if (event.type === "native_state") {
      await this.options.store.save(id, event.state, event.through);
      const last = event.state.historyEntries.at(-1);
      if (last?.message.role === "user") {
        const index = record.pending.findIndex((input) => input.id === last.id);
        if (index >= 0) {
          record.pending.splice(index, 1);
          await this.emit({ type: "subagent_updated", state: this.toSnapshot(record) });
        }
      }
    } else if (event.type === "external_session") {
      record.externalSessionId = event.id;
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
      ...(record.externalSessionId ? { externalSessionId: record.externalSessionId } : {}),
      ...(record.runtime instanceof NativeSubagentRuntime && record.pending.length
        ? { pendingInput: structuredClone(record.pending) }
        : {}),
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
    return this.supervisor.accepted(this.supervisor.spawn({ ...options, parentId: this.callerId }));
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
    return this.supervisor.accepted(this.supervisor.sendInput(options));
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
