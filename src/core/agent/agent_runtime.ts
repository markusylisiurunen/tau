import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  type IntermediateSystemMessage,
  parseIntermediateSystemMessage,
  projectSystemMessage,
  type SystemMessageMetadata,
} from "../../protocol/system_message.js";
import type { CoreClock } from "../runtime/deps.js";
import type { ModelExecutor } from "../runtime/model_executor.js";
import { formatSteeringUserMessage } from "../runtime/steering.js";
import { getEffectiveAutoCompactThresholdTokens } from "../session/auto_compaction_threshold.js";
import {
  buildSessionCompactionPrompt,
  COMPACTION_CONTINUATION_GUIDANCE,
  prepareSessionCompaction,
} from "../session/compaction.js";
import type { AssistantPartialSnapshot } from "../session/message_accumulator.js";
import {
  ProviderStreamError,
  runModelSubturn,
  SequentialToolCallRunner,
} from "../session/runner.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ReasoningEffort } from "../types.js";
import { shouldAutoRetry } from "../utils/auto_retry.js";
import { extractAssistantText } from "../utils/messages.js";
import { prependModelNotice } from "../utils/model_notices.js";
import type { TauStreamOptions } from "../utils/streaming_settings.js";
import { bytesToTokens, estimateMessageTokens } from "../utils/token.js";
import {
  formatTauUserText,
  isTauUserMessageHidden,
  prependTauHiddenSystemMessages,
  stripTauUserMetadataFromMessage,
} from "../utils/user_metadata.js";
import type {
  AgentCompactionResult,
  AgentEvent,
  AgentEventSink,
  CompletedToolRun,
} from "./events.js";
import {
  createNotificationDelivery,
  formatNotificationDelivery,
  type NotificationInbox,
} from "./notification_inbox.js";
import { buildToolRecoveryUserMessage, completeToolResults } from "./tool_recovery.js";

const DEFAULT_RETRY_POLICY = { maxRetries: 1, delayMs: 3_000 } as const;
const COMPACTION_MAX_ATTEMPTS = 2;
const COMPACTION_REQUEST_TEXT = "Compact the context.";

const DEFAULT_MAX_MODEL_SUBTURNS = 1024;

export type HistoryEntry = {
  id: string;
  message: Message;
};

export type AgentUsageCheckpoint = {
  historyEntryId: string;
  modelContextKey: string;
  tokens: number;
};

export type AgentState = {
  agentId: string;
  revision: number;
  historyEntries: HistoryEntry[];
  modelContextKey: string;
  usageCheckpoint?: AgentUsageCheckpoint;
};

export type AgentStateRecovery = {
  state: AgentState;
  recoveredToolResults: Array<{
    historyEntryId: string;
    message: ToolResultMessage;
  }>;
};

export type AgentSpec = {
  model: ModelExecutor;
  modelNotice?: string;
  attribution: {
    personaId: string;
    reasoningEffort: ReasoningEffort | "none";
  };
  systemPrompt: string;
  tools: ToolRegistry;
  streamOptions: TauStreamOptions;
  retryPolicy: {
    maxRetries: number;
    delayMs: number;
  };
  maxModelSubturns: number;
  autoCompactThresholdTokens: number | null;
};

type AgentRuntimeOptions = {
  notifications?: NotificationInbox;
  agentId?: string;
  spec: AgentSpec;
  eventSink: AgentEventSink;
  clock: CoreClock;
  state?: AgentState;
};

class CompactionSummaryError extends Error {}

type AutoCompactionBlockedTurn = {
  reason: "auto-compaction-failed";
  message: string;
};

type ModelSubturnLimit = {
  reason: "model-subturn-limit";
  message: string;
};

export type AgentTurnResult = {
  skipped?: true;
  aborted: boolean;
  blocked?: AutoCompactionBlockedTurn;
  limitReached?: ModelSubturnLimit;
  finalMessage?: AssistantMessage;
};

export type AgentInput = { historyEntryId: string; text: string; record?: boolean };

export type AgentRunOptions = {
  notificationHistoryEntryId?: string;
  retry?: boolean;
  /** The owner keeps input cancellable during compaction. Only take() reserves it. */
  pendingInput?: {
    peek(): readonly AgentInput[];
    take(): Promise<readonly AgentInput[]>;
  };
};

type ModelCallSettings = AgentSpec & { modelContextKey: string };

type SingleSubturnResult = {
  finalMessage?: AssistantMessage;
  continueAfterToolRecovery: boolean;
};

export function createAgentSpec(options: {
  autoCompactThresholdTokens: number | null;
  model: ModelExecutor;
  modelNotice?: string;
  attribution: AgentSpec["attribution"];
  systemPrompt: string;
  tools: ToolRegistry;
  streamOptions: TauStreamOptions;
}): AgentSpec {
  return {
    model: options.model,
    ...(options.modelNotice ? { modelNotice: options.modelNotice } : {}),
    attribution: { ...options.attribution },
    systemPrompt: options.systemPrompt,
    tools: options.tools,
    streamOptions: structuredClone(options.streamOptions),
    retryPolicy: { ...DEFAULT_RETRY_POLICY },
    maxModelSubturns: DEFAULT_MAX_MODEL_SUBTURNS,
    autoCompactThresholdTokens: options.autoCompactThresholdTokens,
  };
}

function getModelContextKey(spec: AgentSpec): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        systemPrompt: spec.systemPrompt,
        provider: spec.model.model.provider,
        model: spec.model.model.id,
        tools: spec.tools.schemas,
      }),
    )
    .digest("hex");
}

export function recoverAgentState(state: AgentState, timestamp: number): AgentStateRecovery {
  const sourceEntries = structuredClone(state.historyEntries);
  for (const entry of sourceEntries) {
    if (entry.message.role === "system") {
      entry.message = parseIntermediateSystemMessage(entry.message);
    }
  }
  const historyEntries: HistoryEntry[] = [];
  const recoveredToolResults: AgentStateRecovery["recoveredToolResults"] = [];
  const historyEntryIds = new Set(sourceEntries.map((entry) => entry.id));
  const createRecoveryHistoryEntryId = () => {
    let id: string;
    do {
      id = `history-${randomUUID()}`;
    } while (historyEntryIds.has(id));
    historyEntryIds.add(id);
    return id;
  };

  for (let index = 0; index < sourceEntries.length; index += 1) {
    const entry = sourceEntries[index]!;
    historyEntries.push(entry);
    if (
      entry.message.role !== "assistant" ||
      entry.message.stopReason === "error" ||
      entry.message.stopReason === "aborted"
    ) {
      continue;
    }

    const toolCalls = entry.message.content.filter(
      (content): content is ToolCall => content.type === "toolCall",
    );
    if (toolCalls.length === 0) {
      continue;
    }

    const toolCallIds = new Set(toolCalls.map((toolCall) => toolCall.id));
    const toolResultsByCallId = new Map<string, ToolResultMessage>();
    while (sourceEntries[index + 1]?.message.role === "toolResult") {
      const resultEntry = sourceEntries[index + 1]!;
      const toolResult = resultEntry.message as ToolResultMessage;
      if (!toolCallIds.has(toolResult.toolCallId)) {
        break;
      }
      index += 1;
      historyEntries.push(resultEntry);
      toolResultsByCallId.set(toolResult.toolCallId, toolResult);
    }

    const missingToolCalls = toolCalls.filter((toolCall) => !toolResultsByCallId.has(toolCall.id));
    if (missingToolCalls.length === 0) {
      continue;
    }

    for (const toolCall of missingToolCalls) {
      const message: ToolResultMessage = {
        role: "toolResult",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: [
          {
            type: "text",
            text: "Tool execution was interrupted before a result was persisted; completion status is unknown.",
          },
        ],
        isError: true,
        timestamp,
      };
      const historyEntryId = createRecoveryHistoryEntryId();
      historyEntries.push({ id: historyEntryId, message });
      recoveredToolResults.push({ historyEntryId, message });
      toolResultsByCallId.set(toolCall.id, message);
    }

    historyEntries.push({
      id: createRecoveryHistoryEntryId(),
      message: buildToolRecoveryUserMessage({
        errorMessage: "Session recovery found tool calls without persisted results.",
        toolCalls,
        toolResults: toolCalls.map((toolCall) => toolResultsByCallId.get(toolCall.id)!),
        continueOriginalRequest: false,
        timestamp,
      }),
    });
  }

  if (recoveredToolResults.length === 0) {
    return { state: { ...state, historyEntries: sourceEntries }, recoveredToolResults };
  }

  return {
    state: {
      agentId: state.agentId,
      revision: state.revision + historyEntries.length - sourceEntries.length,
      historyEntries,
      modelContextKey: state.modelContextKey,
      ...(state.usageCheckpoint ? { usageCheckpoint: { ...state.usageCheckpoint } } : {}),
    },
    recoveredToolResults,
  };
}

export class AgentRuntime {
  private currentSpec: AgentSpec;
  private readonly clock: CoreClock;
  private readonly eventSink: AgentEventSink;
  private historyEntries: HistoryEntry[];
  private revision: number;
  private modelContextKey: string;
  private usageCheckpoint?: AgentUsageCheckpoint;
  private activeAbortController?: AbortController;
  private historyCommitPending?: "user" | "system" | "assistant";
  private manualCompactionPending = false;
  private readonly notifications?: NotificationInbox;
  private disposed = false;
  private agentId: string;

  constructor(options: AgentRuntimeOptions) {
    this.notifications = options.notifications;
    this.currentSpec = options.spec;
    this.eventSink = options.eventSink;
    this.clock = options.clock;
    const modelContextKey = getModelContextKey(options.spec);
    if (options.state) {
      const recovered = recoverAgentState(options.state, this.clock.now()).state;
      this.agentId = recovered.agentId;
      this.revision = recovered.revision;
      this.historyEntries = recovered.historyEntries;
      this.modelContextKey = modelContextKey;
      this.usageCheckpoint =
        recovered.modelContextKey === modelContextKey && recovered.usageCheckpoint
          ? { ...recovered.usageCheckpoint }
          : undefined;
    } else {
      this.agentId = options.agentId ?? randomUUID();
      this.revision = 0;
      this.historyEntries = [];
      this.modelContextKey = modelContextKey;
    }
  }

  get status(): "idle" | "running" {
    return this.activeAbortController ? "running" : "idle";
  }

  get state(): Readonly<AgentState> {
    return this.snapshot();
  }

  get spec(): Readonly<AgentSpec> {
    return this.currentSpec;
  }

  snapshot(): AgentState {
    return {
      agentId: this.agentId,
      revision: this.revision,
      historyEntries: structuredClone(this.historyEntries),
      modelContextKey: this.modelContextKey,
      ...(this.usageCheckpoint ? { usageCheckpoint: { ...this.usageCheckpoint } } : {}),
    };
  }

  updateSpec(spec: AgentSpec): void {
    this.assertActive();
    this.currentSpec = spec;
    this.modelContextKey = getModelContextKey(spec);
    if (this.usageCheckpoint?.modelContextKey !== this.modelContextKey) {
      this.usageCheckpoint = undefined;
    }
  }

  restoreState(state: AgentState): AgentStateRecovery {
    this.assertHistoryMutable();
    if (this.status === "running") {
      throw new Error("cannot restore a running agent");
    }
    this.closeProviderSessions();
    const recovery = recoverAgentState(state, this.clock.now());
    this.agentId = recovery.state.agentId;
    this.revision = recovery.state.revision;
    this.historyEntries = recovery.state.historyEntries;
    this.usageCheckpoint =
      recovery.state.modelContextKey === this.modelContextKey && recovery.state.usageCheckpoint
        ? { ...recovery.state.usageCheckpoint }
        : undefined;
    return recovery;
  }

  private replaceHistoryEntries(entries: readonly HistoryEntry[]): void {
    this.closeProviderSessions();
    this.historyEntries = entries.map((entry) => structuredClone(entry));
    this.revision += 1;
    this.usageCheckpoint = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.interrupt();
    this.closeProviderSessions();
  }

  private closeProviderSessions(): void {
    this.currentSpec.model.cleanupSession(this.agentId);
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error(`agent '${this.agentId}' is disposed`);
    }
  }

  private assertHistoryMutable(): void {
    this.assertActive();
    if (this.manualCompactionPending) {
      throw new Error("manual compaction is pending");
    }
    if (this.historyCommitPending) {
      throw new Error(`${this.historyCommitPending} message commit is pending`);
    }
  }

  async commitSystemMessage(content: string, metadata: SystemMessageMetadata): Promise<string> {
    this.assertHistoryMutable();
    if (this.status !== "idle") {
      throw new Error("cannot commit a system message while an agent turn is pending or running");
    }
    const message = parseIntermediateSystemMessage({
      role: "system",
      content,
      metadata,
      timestamp: this.clock.now(),
    });
    return await this.commitHistoryMessage(message, undefined, (historyEntryId, revision) => ({
      type: "system_message",
      historyEntryId,
      message,
      revision,
    }));
  }

  async commitUserText(
    textForModel: string,
    options?: { historyEntryId?: string },
  ): Promise<string> {
    return await this.commitUserTextWithModelNotice(
      textForModel,
      this.currentSpec.modelNotice,
      options,
    );
  }

  private async commitUserTextWithModelNotice(
    textForModel: string,
    modelNotice: string | undefined,
    options?: { historyEntryId?: string; origin?: "input" | "steering" },
  ): Promise<string> {
    this.assertHistoryMutable();
    const message: UserMessage = {
      role: "user",
      content: [
        {
          type: "text",
          text: prependModelNotice(textForModel, modelNotice),
        },
      ],
      timestamp: this.clock.now(),
    };
    return await this.commitHistoryMessage(
      message,
      options?.historyEntryId,
      (historyEntryId, revision) => ({
        type: "user_message",
        historyEntryId,
        message,
        origin: options?.origin ?? "input",
        revision,
      }),
    );
  }

  private addMessage(message: Message, options?: { historyEntryId?: string }): string {
    return this.appendHistoryEntry(message, options?.historyEntryId).id;
  }

  async commitInterruptedAssistant(
    message: AssistantMessage,
    historyEntryId: string,
  ): Promise<void> {
    this.assertHistoryMutable();
    if (this.status !== "idle" || message.stopReason !== "aborted") {
      throw new Error("only an idle agent can commit an interrupted assistant message");
    }
    await this.commitHistoryMessage(message, historyEntryId, (id, revision) => ({
      type: "assistant_final",
      historyEntryId: id,
      message,
      personaId: this.currentSpec.attribution.personaId,
      reasoningEffort: this.currentSpec.attribution.reasoningEffort,
      revision,
    }));
  }

  private async commitHistoryMessage(
    message: UserMessage | IntermediateSystemMessage | AssistantMessage,
    preferredId: string | undefined,
    createEvent: (historyEntryId: string, revision: number) => AgentEvent,
  ): Promise<string> {
    const previousRevision = this.revision;
    const entry = this.appendHistoryEntry(message, preferredId);
    this.historyCommitPending = message.role;
    try {
      await this.deliver(createEvent(entry.id, this.revision));
      return entry.id;
    } catch (error) {
      if (this.historyEntries.at(-1) !== entry || this.revision !== previousRevision + 1) {
        throw new Error(`cannot roll back uncommitted history entry '${entry.id}'`, {
          cause: error,
        });
      }
      this.historyEntries.pop();
      this.revision = previousRevision;
      throw error;
    } finally {
      this.historyCommitPending = undefined;
    }
  }

  get history(): readonly Message[] {
    return this.visibleHistoryEntries.map((entry) =>
      structuredClone(stripTauUserMetadataFromMessage(entry.message)),
    );
  }

  private get modelHistory(): readonly Message[] {
    return this.modelHistoryEntries.map((entry) => entry.message);
  }

  private get modelHistoryEntries(): readonly HistoryEntry[] {
    return this.historyEntries.flatMap((entry) => {
      const message = projectSystemMessage(stripTauUserMetadataFromMessage(entry.message));
      if (
        message.role === "assistant" &&
        (message.stopReason === "error" || message.stopReason === "aborted")
      ) {
        return [];
      }
      return [{ id: entry.id, message }];
    });
  }

  private get visibleHistoryEntries(): readonly HistoryEntry[] {
    return this.historyEntries.filter((entry) => !isTauUserMessageHidden(entry.message));
  }

  get rawHistory(): readonly Message[] {
    return this.historyEntries.map((entry) => structuredClone(entry.message));
  }

  get rawHistoryEntriesSnapshot(): readonly HistoryEntry[] {
    return this.historyEntries.map((entry) => ({
      id: entry.id,
      message: structuredClone(entry.message),
    }));
  }

  get historyEntriesSnapshot(): readonly HistoryEntry[] {
    return this.visibleHistoryEntries.map((entry) => ({
      ...entry,
      message: structuredClone(stripTauUserMetadataFromMessage(entry.message)),
    }));
  }

  get agentIdValue(): string {
    return this.agentId;
  }

  async submit(text: string, options?: { historyEntryId?: string }): Promise<AgentTurnResult> {
    const inputs = [{ text, historyEntryId: this.createHistoryEntryId(options?.historyEntryId) }];
    const result = await this.runTurn({
      pendingInput: {
        peek: () => inputs,
        take: async () => inputs.splice(0),
      },
    });
    if (result.blocked && inputs.length) await this.commitUserText(text, options);
    return result;
  }

  async commitNotifications(historyEntryId?: string): Promise<boolean> {
    this.assertHistoryMutable();
    const inbox = this.notifications;
    if (!inbox) return false;
    const notifications = inbox.signal();
    if (!notifications) return false;
    const delivery = createNotificationDelivery(notifications);
    const message: UserMessage = {
      role: "user",
      content: [{ type: "text", text: formatNotificationDelivery(delivery) }],
      timestamp: this.clock.now(),
    };
    await this.commitHistoryMessage(message, historyEntryId, (id, revision) => ({
      type: "user_message",
      historyEntryId: id,
      message,
      origin: "notification",
      notificationTitles: delivery.listed.map((entry) => entry.title),
      omittedNotifications: delivery.omitted,
      revision,
    }));
    inbox.delivered(notifications);
    return true;
  }

  interrupt(): boolean {
    const controller = this.activeAbortController;
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  async runTurn(options: AgentRunOptions = {}): Promise<AgentTurnResult> {
    if (this.activeAbortController) throw new Error("agent is already running");
    this.assertHistoryMutable();
    const controller = new AbortController();
    this.activeAbortController = controller;
    try {
      const result = await this.runModelLoop(controller, options);
      const failure = result.blocked ?? result.limitReached;
      await this.deliver({
        type: "run_finished",
        outcome: result.aborted
          ? "interrupted"
          : result.blocked
            ? "blocked"
            : result.limitReached || result.finalMessage?.stopReason === "error"
              ? "failed"
              : "completed",
        ...(failure ? { failure } : {}),
      });
      return result;
    } finally {
      this.activeAbortController = undefined;
    }
  }

  private async deliver(event: AgentEvent): Promise<void> {
    await this.eventSink(event);
  }

  async compact(options: { signal?: AbortSignal } = {}): Promise<void> {
    this.assertHistoryMutable();
    if (this.status !== "idle") throw new Error("cannot compact a running agent");
    this.manualCompactionPending = true;
    try {
      const result = await this.compactWindow("manual", options.signal, this.currentSpec);
      if (!result) throw new Error("no conversation to compact.");
    } finally {
      this.manualCompactionPending = false;
    }
  }

  private async compactWindow(
    reason: "manual" | "threshold",
    signal: AbortSignal | undefined,
    settings: Pick<AgentSpec, "model" | "systemPrompt" | "streamOptions" | "tools">,
  ): Promise<AgentCompactionResult | undefined> {
    const preparation = prepareSessionCompaction(this.historyEntries);
    if (!preparation) return undefined;
    const { covered, pending } = preparation;
    await this.deliver({ type: "compaction_start", reason });
    let summary: string;
    try {
      summary = await this.runCompactionSummary(
        buildSessionCompactionPrompt(covered),
        {
          sessionId: `summary-${randomUUID()}`,
          signal,
          streamOptions: settings.streamOptions,
          systemPrompt: settings.systemPrompt,
          tools: settings.tools,
          messages: covered.map((entry) => entry.message),
          contextTokens: this.getFreshContextUsageEstimateTokens(this.modelContextKey, covered),
        },
        settings.model,
      );
      signal?.throwIfAborted();
    } catch (error) {
      await this.deliver(
        signal?.aborted
          ? { type: "compaction_end", reason, outcome: "aborted" }
          : {
              type: "compaction_end",
              reason,
              outcome: "failed",
              errorMessage: error instanceof Error ? error.message : String(error),
            },
      );
      throw new CompactionSummaryError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    const id = this.createHistoryEntryId();
    const text = formatTauUserText({
      text: `<summary>\n${summary}\n</summary>`,
      metadata: [{ type: "compaction", version: 1, summary }],
      hiddenSystemMessages: [COMPACTION_CONTINUATION_GUIDANCE],
    });
    const entry: HistoryEntry = {
      id,
      message: { role: "user", content: [{ type: "text", text }], timestamp: this.clock.now() },
    };
    const result = { summaryHistoryEntryId: id, through: covered.at(-1)!.id };
    this.replaceHistoryEntries([entry, ...pending]);
    await this.deliver({
      type: "compaction_end",
      reason,
      outcome: "compacted",
      result,
      revision: this.revision,
    });
    return result;
  }

  private async runCompactionSummary(
    summaryPrompt: string,
    options: {
      sessionId: string;
      signal?: AbortSignal;
      streamOptions: Readonly<TauStreamOptions>;
      systemPrompt: string;
      tools: ToolRegistry;
      messages: readonly Message[];
      contextTokens: number | undefined;
    },
    model: ModelExecutor = this.currentSpec.model,
  ): Promise<string> {
    const instruction: UserMessage = {
      role: "user",
      content: [
        {
          type: "text",
          text: prependTauHiddenSystemMessages(COMPACTION_REQUEST_TEXT, [summaryPrompt]),
        },
      ],
      timestamp: this.clock.now(),
    };
    const context: Context = {
      systemPrompt: options.systemPrompt,
      tools: options.tools.schemas,
      messages: [
        ...options.messages.flatMap((message) => {
          if (
            message.role === "assistant" &&
            (message.stopReason === "error" || message.stopReason === "aborted")
          ) {
            return [];
          }
          return [structuredClone(projectSystemMessage(stripTauUserMetadataFromMessage(message)))];
        }),
        instruction,
      ],
    };
    const instructionTokens = estimateMessageTokens(instruction);
    const inputTokens =
      (options.contextTokens ??
        bytesToTokens(Buffer.byteLength(options.systemPrompt, "utf8")) +
          context.messages
            .slice(0, -1)
            .reduce((total, message) => total + estimateMessageTokens(message), 0)) +
      instructionTokens;
    if (inputTokens >= model.model.contextWindow) {
      throw new Error("native compaction context exceeds the model context budget");
    }
    try {
      for (let attempt = 1; attempt <= COMPACTION_MAX_ATTEMPTS; attempt += 1) {
        options.signal?.throwIfAborted();

        let final: AssistantMessage;
        try {
          const stream = model.stream(structuredClone(context), {
            ...options.streamOptions,
            sessionId: options.sessionId,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          final = await stream.result();
        } catch (error) {
          if (options.signal?.aborted || attempt === COMPACTION_MAX_ATTEMPTS) {
            throw error;
          }
          continue;
        }

        if (final.stopReason === "aborted") {
          options.signal?.throwIfAborted();
          throw new Error(final.errorMessage || "summarization was aborted.");
        }

        const toolCall =
          final.content.some((block) => block.type === "toolCall") ||
          final.stopReason === "toolUse";
        const summary = extractAssistantText(final).trim();
        if (!toolCall && final.stopReason === "stop" && summary) {
          return summary;
        }

        if (attempt === COMPACTION_MAX_ATTEMPTS) {
          throw new Error(
            toolCall
              ? "compaction returned a tool call instead of a checkpoint"
              : final.errorMessage ||
                  (summary ? "summarization failed." : "summarization returned an empty response."),
          );
        }
      }

      throw new Error("summarization failed.");
    } finally {
      model.cleanupSession(options.sessionId);
    }
  }

  private appendHistoryEntry(message: Message, preferredId?: string): HistoryEntry {
    const id = this.createHistoryEntryId(preferredId);
    const entry: HistoryEntry = { id, message: structuredClone(message) };
    this.historyEntries.push(entry);
    this.revision += 1;
    return entry;
  }

  private createHistoryEntryId(preferredId?: string): string {
    if (preferredId !== undefined) {
      const preferred = preferredId.trim();
      if (!preferred) {
        throw new Error("history entry id must not be empty");
      }
      if (this.historyEntries.some((entry) => entry.id === preferred)) {
        throw new Error(`history entry id '${preferred}' already exists`);
      }
      return preferred;
    }

    let generated = `history-${randomUUID()}`;
    while (this.historyEntries.some((entry) => entry.id === generated)) {
      generated = `history-${randomUUID()}`;
    }
    return generated;
  }

  private async runModelLoop(
    controller: AbortController,
    options: AgentRunOptions,
  ): Promise<AgentTurnResult> {
    const { signal } = controller;
    const { pendingInput, notificationHistoryEntryId, retry } = options;
    let lastFinalMessage: AssistantMessage | undefined;
    let needsContinuation = false;
    const { maxModelSubturns } = this.currentSpec;
    for (let step = 0; step < maxModelSubturns && !signal.aborted; step++) {
      const incoming = pendingInput?.peek() ?? [];
      const notifications = this.notifications?.signal();
      if (
        step > 0 &&
        !needsContinuation &&
        !incoming.some((input) => !input.record) &&
        !notifications
      )
        break;
      if (this.shouldRunAutoCompaction(incoming, step > 0)) {
        const failure = await this.compactAtBoundary(signal);
        if (failure) return failure;
        if (signal.aborted) break;
      }

      const inputs = (await pendingInput?.take()) ?? [];
      const hasInput = inputs.some((input) => !input.record);
      for (const { text, historyEntryId, record } of inputs) {
        const steering = step > 0 && !record;
        await this.commitUserTextWithModelNotice(
          steering ? formatSteeringUserMessage(text) : text,
          this.currentSpec.modelNotice,
          { historyEntryId, origin: steering ? "steering" : "input" },
        );
      }
      const notified = await this.commitNotifications(
        step === 0 ? notificationHistoryEntryId : undefined,
      );
      if (!hasInput && !notified && !needsContinuation) {
        if (step > 0) break;
        if (!retry && (pendingInput || notificationHistoryEntryId))
          return { aborted: signal.aborted, skipped: true };
      }
      if (signal.aborted) break;
      if (!this.historyEntries.some(({ message }) => message.role === "user"))
        throw new Error("cannot process a request without a user history entry");

      // A call and the tools it admits use the same settings. The next call sees live changes.
      const stream = this.runSingleSubturn(signal, {
        ...this.currentSpec,
        modelContextKey: this.modelContextKey,
      });
      let result: SingleSubturnResult;
      try {
        while (true) {
          const next = await stream.next();
          if (next.done) {
            result = next.value;
            break;
          }
          await this.deliver(next.value);
        }
      } catch (error) {
        controller.abort();
        await stream.return({ continueAfterToolRecovery: false });
        throw error;
      }
      const { finalMessage, continueAfterToolRecovery } = result;
      if (finalMessage) lastFinalMessage = finalMessage;
      if (signal.aborted || finalMessage?.stopReason === "aborted")
        return { aborted: true, finalMessage };
      if (!continueAfterToolRecovery && finalMessage?.stopReason === "error") break;
      needsContinuation =
        continueAfterToolRecovery ||
        (finalMessage?.stopReason === "toolUse" &&
          finalMessage.content.some((content) => content.type === "toolCall"));
      if (step + 1 === maxModelSubturns && needsContinuation) {
        return {
          aborted: false,
          finalMessage,
          limitReached: {
            reason: "model-subturn-limit",
            message: `stopped after ${maxModelSubturns} model attempt${maxModelSubturns === 1 ? "" : "s"} without producing a final response`,
          },
        };
      }
    }
    return {
      aborted: signal.aborted,
      ...(lastFinalMessage ? { finalMessage: lastFinalMessage } : {}),
    };
  }

  private async compactAtBoundary(signal: AbortSignal): Promise<AgentTurnResult | undefined> {
    try {
      await this.compactWindow("threshold", signal, this.currentSpec);
    } catch (error) {
      if (!(error instanceof CompactionSummaryError)) throw error;
      if (signal.aborted) return { aborted: true };
      return {
        aborted: false,
        blocked: { reason: "auto-compaction-failed", message: error.message },
      };
    }
    return undefined;
  }

  private shouldRunAutoCompaction(incoming: readonly AgentInput[], steering: boolean): boolean {
    const { model, autoCompactThresholdTokens, systemPrompt, modelNotice } = this.currentSpec;
    const threshold = getEffectiveAutoCompactThresholdTokens(
      model.model.contextWindow,
      autoCompactThresholdTokens,
    );
    if (threshold <= 0) return this.historyEntries.length > 0;
    let estimate =
      this.getFreshContextUsageEstimateTokens(this.modelContextKey) ??
      bytesToTokens(Buffer.byteLength(systemPrompt)) +
        this.modelHistory.reduce((total, message) => total + estimateMessageTokens(message), 0);
    const tokenCount = (text: string) =>
      estimateMessageTokens(
        stripTauUserMetadataFromMessage({
          role: "user",
          content: [{ type: "text", text }],
          timestamp: this.clock.now(),
        }),
      );
    for (const { text, record } of incoming)
      estimate += tokenCount(
        prependModelNotice(
          steering && !record ? formatSteeringUserMessage(text) : text,
          modelNotice,
        ),
      );
    const notifications = this.notifications?.signal();
    if (notifications)
      estimate += tokenCount(formatNotificationDelivery(createNotificationDelivery(notifications)));
    return estimate >= threshold;
  }

  private getFreshContextUsageEstimateTokens(
    modelContextKey: string,
    entries: readonly HistoryEntry[] = this.historyEntries,
  ): number | undefined {
    const checkpoint = this.usageCheckpoint;
    if (!checkpoint || checkpoint.modelContextKey !== modelContextKey) {
      return undefined;
    }
    const checkpointIndex = entries.findIndex((entry) => entry.id === checkpoint.historyEntryId);
    if (checkpointIndex < 0) {
      return undefined;
    }

    return entries.slice(checkpointIndex + 1).reduce((total, entry) => {
      const message = projectSystemMessage(stripTauUserMetadataFromMessage(entry.message));
      if (
        message.role === "assistant" &&
        (message.stopReason === "error" || message.stopReason === "aborted")
      ) {
        return total;
      }
      return total + estimateMessageTokens(message);
    }, checkpoint.tokens);
  }

  private async *runSingleSubturn(
    signal: AbortSignal,
    settings: ModelCallSettings,
  ): AsyncGenerator<AgentEvent, SingleSubturnResult, void> {
    const historyEntryId = this.createHistoryEntryId();
    const startEvent: AgentEvent = { type: "assistant_start", historyEntryId };
    yield startEvent;
    const context: Context = {
      systemPrompt: settings.systemPrompt,
      messages: [...this.modelHistory],
      tools: settings.tools.schemas,
    };

    const baseOptions: TauStreamOptions = {
      ...settings.streamOptions,
      signal,
      sessionId: this.agentId,
    };

    const subturnAbortController = new AbortController();
    const abortSubturn = () => subturnAbortController.abort();
    if (signal.aborted) {
      abortSubturn();
    } else {
      signal.addEventListener("abort", abortSubturn, { once: true });
    }
    baseOptions.signal = subturnAbortController.signal;
    const modelStream = runModelSubturn({
      model: settings.model.model,
      streamModel: (modelContext, options) => settings.model.stream(modelContext, options),
      context,
      streamOptions: baseOptions,
      signal: subturnAbortController.signal,
      emitPartials: true,
      retry: {
        shouldRetryAfterError: ({ error, model }) =>
          shouldAutoRetry({
            model,
            error:
              error instanceof Error
                ? createFailedAssistantMessage({
                    model,
                    snapshot: undefined,
                    toolCalls: [],
                    errorMessage: error.message,
                    aborted: signal.aborted,
                    timestamp: this.clock.now(),
                  })
                : error,
          }),
        maxRetries: settings.retryPolicy.maxRetries,
        delayMs: settings.retryPolicy.delayMs,
        feedback: {
          tone: "default",
          title: "retrying after transient error",
          presentation: "footer",
          durationMs: 3_000,
        },
      },
    });
    const toolRunner = new SequentialToolCallRunner(
      {
        toolRegistry: settings.tools,
        executionContext: {
          agentId: this.agentId,
          turnId: historyEntryId,
        },
        now: this.clock.now,
      },
      subturnAbortController.signal,
    );
    const toolStream = toolRunner[Symbol.asyncIterator]();
    const pendingToolResults: CompletedToolRun[] = [];
    const recoveryToolResults: ToolResultMessage[] = [];
    const admittedToolCalls: ToolCall[] = [];
    const admittedToolCallIds = new Set<string>();
    const streamingToolCallIdsByContentIndex = new Map<number, string>();
    let modelDone = false;
    let toolDone = false;
    let toolRecoveryMode: "continue" | "stop" | undefined;
    let finalMessage: AssistantMessage | undefined;
    let latestAssistantSnapshot: AssistantPartialSnapshot | undefined;
    const readModelEvent = () =>
      modelStream.next().then(
        (result) => ({ source: "model" as const, result }),
        (error: unknown) => ({ source: "model_error" as const, error }),
      );
    const readToolEvent = () =>
      toolStream.next().then(
        (result) => ({ source: "tool" as const, result }),
        (error: unknown) => ({ source: "tool_error" as const, error }),
      );
    let modelNext = readModelEvent();
    let toolNext = readToolEvent();

    try {
      while (!modelDone || !toolDone) {
        const next = await Promise.race([
          ...(modelDone ? [] : [modelNext]),
          ...(toolDone ? [] : [toolNext]),
        ]);

        if (next.source === "model_error") {
          if (!(next.error instanceof ProviderStreamError)) {
            throw next.error;
          }
          const errorMessage = next.error.message;
          finalMessage = createFailedAssistantMessage({
            model: settings.model.model,
            snapshot: latestAssistantSnapshot,
            toolCalls: admittedToolCalls,
            errorMessage,
            aborted: signal.aborted,
            timestamp: this.clock.now(),
          });
          modelDone = true;
          void toolRunner.finish().catch(() => undefined);
          if (admittedToolCalls.length > 0) {
            toolRecoveryMode = signal.aborted ? "stop" : "continue";
            recoveryToolResults.push(
              ...pendingToolResults.splice(0).map((result) => result.message),
            );
          }
          this.addMessage(finalMessage, { historyEntryId });
          yield {
            type: "assistant_final",
            historyEntryId,
            message: finalMessage,
            personaId: settings.attribution.personaId,
            reasoningEffort: settings.attribution.reasoningEffort,
            revision: this.revision,
          };
          continue;
        }
        if (next.source === "tool_error") {
          throw next.error;
        }

        if (next.source === "model") {
          if (next.result.done) {
            modelDone = true;
            finalMessage = signal.aborted
              ? { ...next.result.value, stopReason: "aborted" }
              : next.result.value;
            void toolRunner.finish().catch(() => undefined);

            const reconciliation = reconcileAdmittedToolCalls(finalMessage, admittedToolCalls);
            finalMessage = reconciliation.message;
            toolRecoveryMode = reconciliation.recover
              ? finalMessage.stopReason === "aborted" || signal.aborted
                ? "stop"
                : "continue"
              : undefined;
            if (toolRecoveryMode) {
              recoveryToolResults.push(
                ...pendingToolResults.splice(0).map((result) => result.message),
              );
            }

            this.addMessage(finalMessage, { historyEntryId });
            const usage = finalMessage.usage;
            if (
              finalMessage.stopReason !== "error" &&
              finalMessage.stopReason !== "aborted" &&
              usage &&
              settings.modelContextKey === this.modelContextKey &&
              finalMessage.provider === settings.model.model.provider &&
              finalMessage.model === settings.model.model.id
            ) {
              this.usageCheckpoint = {
                historyEntryId,
                modelContextKey: settings.modelContextKey,
                tokens:
                  (usage.input ?? 0) +
                  (usage.cacheRead ?? 0) +
                  (usage.cacheWrite ?? 0) +
                  (usage.output ?? 0),
              };
            }
            yield {
              type: "assistant_final",
              historyEntryId,
              message: finalMessage,
              personaId: settings.attribution.personaId,
              reasoningEffort: settings.attribution.reasoningEffort,
              revision: this.revision,
            };
            if (this.usageCheckpoint?.historyEntryId === historyEntryId) {
              yield {
                type: "usage_checkpoint",
                historyEntryId,
                modelContextKey: this.usageCheckpoint.modelContextKey,
                tokens: this.usageCheckpoint.tokens,
                revision: this.revision,
              };
            }

            if (!toolRecoveryMode) {
              for (const toolResult of pendingToolResults.splice(0)) {
                const toolHistoryEntryId = this.addMessage(toolResult.message);
                const toolEvent: AgentEvent = {
                  type: "tool_result",
                  historyEntryId: toolHistoryEntryId,
                  message: toolResult.message,
                  outcome: toolResult.outcome,
                  revision: this.revision,
                };
                yield toolEvent;
              }
            }
            continue;
          }

          const event = next.result.value;
          try {
            if (event.type === "assistant_text_completed") {
              if (!signal.aborted) yield { ...event, historyEntryId };
              continue;
            }
            if (event.type === "model_retry_started") {
              latestAssistantSnapshot = undefined;
            }
            if (event.type === "tool_call_streaming") {
              const replacesToolCallId = streamingToolCallIdsByContentIndex.get(event.contentIndex);
              if (signal.aborted || admittedToolCallIds.has(event.toolCallId)) {
                if (replacesToolCallId) {
                  streamingToolCallIdsByContentIndex.delete(event.contentIndex);
                  const discardedEvent: AgentEvent = {
                    type: "tool_call_discarded",
                    historyEntryId,
                    toolCallId: replacesToolCallId,
                    contentIndex: event.contentIndex,
                  };
                  yield discardedEvent;
                }
                continue;
              }
              streamingToolCallIdsByContentIndex.set(event.contentIndex, event.toolCallId);
              const streamingEvent: AgentEvent = {
                type: "tool_call_streaming",
                historyEntryId,
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                contentIndex: event.contentIndex,
                ...(replacesToolCallId ? { replacesToolCallId } : {}),
              };
              yield streamingEvent;
              continue;
            }
            if (event.type === "tool_call_discarded") {
              if (streamingToolCallIdsByContentIndex.get(event.contentIndex) !== event.toolCallId) {
                continue;
              }
              streamingToolCallIdsByContentIndex.delete(event.contentIndex);
              const discardedEvent: AgentEvent = {
                type: "tool_call_discarded",
                historyEntryId,
                toolCallId: event.toolCallId,
                contentIndex: event.contentIndex,
              };
              yield discardedEvent;
              continue;
            }
            if (event.type === "assistant_partial") {
              if (signal.aborted) {
                continue;
              }
              const admissions: Array<{ events: AgentEvent[]; start: () => void }> = [];
              for (const admittedToolCall of event.snapshot.toolCalls.slice(
                admittedToolCalls.length,
              )) {
                const invalidId = !admittedToolCall.id.trim();
                const duplicateId = admittedToolCallIds.has(admittedToolCall.id);
                if (!invalidId && !duplicateId) {
                  admittedToolCallIds.add(admittedToolCall.id);
                  admittedToolCalls.push(admittedToolCall);
                  for (const [contentIndex, toolCallId] of streamingToolCallIdsByContentIndex) {
                    if (toolCallId === admittedToolCall.id) {
                      streamingToolCallIdsByContentIndex.delete(contentIndex);
                      break;
                    }
                  }
                  const admission = toolRunner.prepare(admittedToolCall);
                  yield { type: "tool_call_admitted", historyEntryId, toolCall: admittedToolCall };
                  admissions.push({
                    events: [admission.lifecycleEvent, admission.activityEvent],
                    start: admission.start,
                  });
                  continue;
                }

                const toolCall = {
                  ...admittedToolCall,
                  id: `invalid-tool-call-${randomUUID()}`,
                };
                const message = invalidId
                  ? "model returned a tool call with an empty ID"
                  : `model returned duplicate tool call ID '${admittedToolCall.id}'`;
                admittedToolCalls.push(toolCall);
                admittedToolCallIds.add(toolCall.id);
                const admission = toolRunner.prepareRejected(toolCall, message);
                yield { type: "tool_call_admitted", historyEntryId, toolCall };
                admissions.push({
                  events: [admission.lifecycleEvent, admission.activityEvent],
                  start: admission.start,
                });
              }
              latestAssistantSnapshot = {
                ...event.snapshot,
                toolCalls: [...admittedToolCalls],
              };
              const partialEvent: AgentEvent = {
                type: "assistant_partial",
                historyEntryId,
                snapshot: latestAssistantSnapshot,
              };
              yield partialEvent;
              for (const admission of admissions) {
                for (const admissionEvent of admission.events) {
                  yield admissionEvent;
                }
                admission.start();
              }
              continue;
            }
            yield event;
          } finally {
            modelNext = readModelEvent();
          }
          continue;
        }

        if (next.result.done) {
          toolDone = true;
          continue;
        }

        const event = next.result.value;
        try {
          if ("acknowledge" in event) {
            const { acknowledge, ...semanticEvent } = event;
            let delivered = false;
            try {
              yield semanticEvent;
              delivered = true;
            } finally {
              acknowledge(
                delivered ? undefined : new Error("tool activity event delivery was interrupted"),
              );
            }
            continue;
          }
          if (event.type === "tool_result") {
            if (
              (!modelDone || toolRecoveryMode) &&
              admittedToolCallIds.has(event.message.toolCallId)
            ) {
              yield {
                type: "tool_result_buffered",
                historyEntryId,
                message: event.message,
                outcome: event.outcome,
              };
            }
            if (!modelDone) {
              pendingToolResults.push(event);
              continue;
            }
            if (toolRecoveryMode) {
              recoveryToolResults.push(event.message);
              continue;
            }

            const toolHistoryEntryId = this.addMessage(event.message);
            const toolEvent: AgentEvent = {
              ...event,
              historyEntryId: toolHistoryEntryId,
              revision: this.revision,
            };
            yield toolEvent;
            continue;
          }
          yield event;
        } finally {
          toolNext = readToolEvent();
        }
      }

      if (toolRecoveryMode && finalMessage) {
        const timestamp = this.clock.now();
        const completeRecoveryToolResults = completeToolResults(
          admittedToolCalls,
          recoveryToolResults,
          timestamp,
        );
        const recoveryMessage = buildToolRecoveryUserMessage({
          errorMessage: finalMessage.errorMessage,
          toolCalls: admittedToolCalls,
          toolResults: completeRecoveryToolResults,
          continueOriginalRequest: toolRecoveryMode === "continue" && !signal.aborted,
          timestamp,
        });
        const recoveryHistoryEntryId = this.addMessage(recoveryMessage);
        const recoveryEvent: AgentEvent = {
          type: "tool_recovery",
          historyEntryId: recoveryHistoryEntryId,
          message: recoveryMessage,
          toolResults: completeRecoveryToolResults,
          revision: this.revision,
        };
        yield recoveryEvent;
      }

      return {
        finalMessage,
        continueAfterToolRecovery: toolRecoveryMode === "continue",
      };
    } catch (err) {
      abortSubturn();
      toolRunner.cancelPendingAcknowledgements(err instanceof Error ? err : new Error(String(err)));
      try {
        await toolRunner.finish();
      } catch {}
      if (signal.aborted) {
        return { finalMessage: undefined, continueAfterToolRecovery: false };
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", abortSubturn);
      if (!modelDone || !toolDone) {
        abortSubturn();
        toolRunner.cancelPendingAcknowledgements(
          new Error("tool event consumption stopped before acknowledgement"),
        );
        try {
          await toolRunner.finish();
        } catch {}
      }
    }
  }
}

function createFailedAssistantMessage(options: {
  model: Model<Api>;
  snapshot: AssistantPartialSnapshot | undefined;
  toolCalls: readonly ToolCall[];
  errorMessage: string;
  aborted: boolean;
  timestamp: number;
}): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (options.snapshot?.thinking.trim()) {
    content.push({ type: "thinking", thinking: options.snapshot.thinking });
  }
  if (options.snapshot?.text.trim()) {
    content.push({ type: "text", text: options.snapshot.text });
  }
  content.push(...structuredClone(options.toolCalls));

  return {
    role: "assistant",
    content,
    api: options.model.api,
    provider: options.model.provider,
    model: options.model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: options.aborted ? "aborted" : "error",
    errorMessage: options.errorMessage,
    timestamp: options.timestamp,
  };
}

function reconcileAdmittedToolCalls(
  message: AssistantMessage,
  admittedToolCalls: readonly ToolCall[],
): { message: AssistantMessage; recover: boolean } {
  const finalToolCalls = message.content.filter(
    (content): content is ToolCall => content.type === "toolCall",
  );
  const isTerminalFailure = message.stopReason === "error" || message.stopReason === "aborted";

  if (admittedToolCalls.length === 0) {
    if (!isTerminalFailure && finalToolCalls.length > 0) {
      throw new Error(`model stream completed without toolcall_end for '${finalToolCalls[0]!.id}'`);
    }
    return {
      message: isTerminalFailure
        ? {
            ...message,
            content: message.content.filter((content) => content.type !== "toolCall"),
          }
        : message,
      recover: false,
    };
  }

  if (message.stopReason === "toolUse" && isDeepStrictEqual(finalToolCalls, admittedToolCalls)) {
    return { message, recover: false };
  }

  const errorMessage = isTerminalFailure
    ? (message.errorMessage ?? `model stream ended with stop reason '${message.stopReason}'`)
    : message.stopReason === "toolUse"
      ? "model stream tool calls did not match the final assistant message"
      : `model stream ended with stop reason '${message.stopReason}' after tool execution`;
  return {
    message: {
      ...message,
      content: [
        ...message.content.filter((content) => content.type !== "toolCall"),
        ...admittedToolCalls,
      ],
      ...(isTerminalFailure ? {} : { stopReason: "error" as const, errorMessage }),
    },
    recover: true,
  };
}
