import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  SystemMessage,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { SessionProtocolMessage } from "../../protocol/session_protocol.js";
import type { CoreClock } from "../runtime/deps.js";
import type { ModelExecutor } from "../runtime/model_executor.js";
import { formatSteeringUserMessage } from "../runtime/steering.js";
import { getEffectiveAutoCompactThresholdTokens } from "../session/auto_compaction_threshold.js";
import {
  buildSessionCompactionPrompt,
  COMPACTION_CONTINUATION_GUIDANCE,
  type CompactionEntry,
  prepareSessionCompaction,
  resolveCompactionCitations,
} from "../session/compaction.js";
import type { AssistantPartialSnapshot } from "../session/message_accumulator.js";
import {
  ProviderStreamError,
  runModelSubturn,
  SequentialToolCallRunner,
} from "../session/runner.js";
import { isModelMessage } from "../session/transcript.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ReasoningEffort } from "../types.js";
import { shouldAutoRetry } from "../utils/auto_retry.js";
import { extractAssistantText } from "../utils/messages.js";
import { prependModelNotice } from "../utils/model_notices.js";
import type { TauStreamOptions } from "../utils/streaming_settings.js";
import { bytesToTokens, estimateMessageTokens } from "../utils/token.js";
import {
  formatTauHiddenSystemBlock,
  formatTauUserText,
  isTauUserMessageHidden,
} from "../utils/user_text.js";
import type {
  AgentCompactionResult,
  AgentContext,
  AgentEvent,
  AgentEventSink,
  CompletedToolRun,
  TextUserMessage,
} from "./events.js";
import { memoryConversation } from "./memory.js";
import {
  createNotificationDelivery,
  formatNotificationDelivery,
  type NotificationInbox,
} from "./notification_inbox.js";
import { buildToolRecoveryUserMessage } from "./tool_recovery.js";

const DEFAULT_RETRY_POLICY = { maxRetries: 1, delayMs: 3_000 } as const;
const COMPACTION_MAX_ATTEMPTS = 2;
const COMPACTION_REQUEST_TEXT = "Compact the context.";

const DEFAULT_MAX_MODEL_SUBTURNS = 1024;

export type HistoryEntry = SessionProtocolMessage;

export type AgentUsageCheckpoint = {
  historyEntryId: string;
  modelContextKey: string;
  tokens: number;
};

export type AgentState = AgentContext & {
  agentId: string;
  historyEntries: HistoryEntry[];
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
  bindTools?: () => ToolRegistry;
  spec: AgentSpec;
  eventSink: AgentEventSink;
  clock: CoreClock;
} & (
  | { agentId: string; readState: () => AgentState | undefined; state?: never }
  | { agentId?: string; state?: AgentState; readState?: never }
);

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
  pendingInput?: {
    peek(): readonly AgentInput[];
    /** Input stays cancellable during compaction. A changed selection must be budgeted again. */
    reserve(expected: readonly AgentInput[]): Promise<boolean>;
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

export class AgentRuntime {
  private currentSpec: AgentSpec;
  private readonly clock: CoreClock;
  private readonly eventSink: AgentEventSink;
  private readonly readState: () => AgentState | undefined;
  private currentModelContextKey: string;
  private activeAbortController?: AbortController;
  private historyCommitPending?: "user" | "system";
  private manualCompactionPending = false;
  private readonly notifications?: NotificationInbox;
  private readonly bindTools?: () => ToolRegistry;
  private disposed = false;
  private readonly agentId: string;

  constructor(options: AgentRuntimeOptions) {
    this.notifications = options.notifications;
    this.bindTools = options.bindTools;
    this.currentSpec = options.spec;
    this.clock = options.clock;
    this.currentModelContextKey = getModelContextKey(options.spec);
    this.agentId = options.state?.agentId ?? options.agentId ?? randomUUID();
    const conversation = options.readState
      ? { read: options.readState, emit: options.eventSink }
      : memoryConversation(this.agentId, options.eventSink, options.state);
    this.readState = conversation.read;
    this.eventSink = conversation.emit;
  }

  get modelContextKey(): string {
    return this.currentModelContextKey;
  }

  private get historyEntries(): readonly HistoryEntry[] {
    return this.readState()?.historyEntries ?? [];
  }

  private nextContext(): AgentContext {
    const state = this.readState();
    const usageCheckpoint = state?.usageCheckpoint;
    return {
      revision: (state?.revision ?? 0) + 1,
      modelContextKey: this.modelContextKey,
      ...(usageCheckpoint?.modelContextKey === this.modelContextKey ? { usageCheckpoint } : {}),
    };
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
    const state = this.readState();
    const usageCheckpoint = state?.usageCheckpoint;
    return {
      agentId: this.agentId,
      revision: state?.revision ?? 0,
      historyEntries: structuredClone(state?.historyEntries ?? []),
      modelContextKey: this.modelContextKey,
      ...(usageCheckpoint?.modelContextKey === this.modelContextKey
        ? { usageCheckpoint: { ...usageCheckpoint } }
        : {}),
    };
  }

  updateSpec(spec: AgentSpec): void {
    this.assertActive();
    this.currentSpec = spec;
    this.currentModelContextKey = getModelContextKey(spec);
  }

  private refreshTools(): void {
    if (this.bindTools) this.updateSpec({ ...this.currentSpec, tools: this.bindTools() });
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

  async commitSystemMessage(content: SystemMessage["content"]): Promise<string> {
    this.assertHistoryMutable();
    if (this.status !== "idle") {
      throw new Error("cannot commit a system message while an agent turn is pending or running");
    }
    const message: SystemMessage = {
      role: "system",
      content: structuredClone(content),
      timestamp: this.clock.now(),
    };
    return await this.commitHistoryMessage({
      type: "system_message",
      historyEntryId: this.createHistoryEntryId(),
      message,
      ...this.nextContext(),
    });
  }

  async commitUserText(
    text: string,
    options?: { historyEntryId?: string; clientKey?: string },
  ): Promise<string> {
    this.assertHistoryMutable();
    const message: TextUserMessage = {
      role: "user",
      content: [{ type: "text", text: prependModelNotice(text, this.currentSpec.modelNotice) }],
      timestamp: this.clock.now(),
    };
    return await this.commitHistoryMessage({
      type: "user_message",
      historyEntryId: this.createHistoryEntryId(options?.historyEntryId),
      message,
      text,
      ...(options?.clientKey !== undefined ? { clientKey: options.clientKey } : {}),
      ...this.nextContext(),
    });
  }

  private async commitHistoryMessage(
    event: Extract<
      AgentEvent,
      { type: "user_message" | "system_message" | "notification_message" }
    >,
  ): Promise<string> {
    this.historyCommitPending = event.message.role;
    try {
      await this.deliver(event);
      return event.historyEntryId;
    } finally {
      this.historyCommitPending = undefined;
    }
  }

  get history(): readonly Message[] {
    return this.visibleHistoryEntries.map(({ message }) => structuredClone(message));
  }

  private get modelHistory(): Message[] {
    return this.historyEntries.map(({ message }) => message).filter(isModelMessage);
  }

  private get visibleHistoryEntries(): readonly HistoryEntry[] {
    return this.historyEntries.filter((entry) => !isTauUserMessageHidden(entry.message));
  }

  get rawHistory(): readonly Message[] {
    return this.historyEntries.map((entry) => structuredClone(entry.message));
  }

  get rawHistoryEntriesSnapshot(): readonly HistoryEntry[] {
    return structuredClone(this.historyEntries);
  }

  get historyEntriesSnapshot(): readonly HistoryEntry[] {
    return structuredClone(this.visibleHistoryEntries);
  }

  get agentIdValue(): string {
    return this.agentId;
  }

  async submit(text: string, options?: { historyEntryId?: string }): Promise<AgentTurnResult> {
    let inputs = [{ text, historyEntryId: this.createHistoryEntryId(options?.historyEntryId) }];
    const result = await this.runTurn({
      pendingInput: {
        peek: () => inputs,
        reserve: async () => {
          inputs = [];
          return true;
        },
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
    const message: TextUserMessage = {
      role: "user",
      content: [{ type: "text", text: formatNotificationDelivery(delivery) }],
      timestamp: this.clock.now(),
    };
    await this.commitHistoryMessage({
      type: "notification_message",
      historyEntryId: this.createHistoryEntryId(historyEntryId),
      message,
      notificationIds: notifications.map((item) => item.id),
      notificationTitles: delivery.listed.map((entry) => entry.title),
      omittedNotifications: delivery.omitted,
      ...this.nextContext(),
    });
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
      this.refreshTools();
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
    const covered = prepareSessionCompaction(this.historyEntries);
    if (!covered) return undefined;
    await this.deliver({ type: "compaction_start", reason });
    let summary: string;
    try {
      summary = await this.runCompactionSummary(
        covered,
        {
          sessionId: randomUUID(),
          signal,
          streamOptions: settings.streamOptions,
          systemPrompt: settings.systemPrompt,
          tools: settings.tools,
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
    const result: AgentCompactionResult = {
      through: covered.at(-1)!.id,
      summary: {
        id: this.createHistoryEntryId(),
        message: {
          role: "user",
          content: [
            { type: "text", text: formatTauHiddenSystemBlock(COMPACTION_CONTINUATION_GUIDANCE) },
            { type: "text", text: `<summary>\n${summary}\n</summary>` },
          ],
          timestamp: this.clock.now(),
        },
      },
    };
    this.closeProviderSessions();
    await this.deliver({
      type: "compaction_end",
      reason,
      outcome: "compacted",
      result,
      modelContextKey: this.modelContextKey,
      revision: this.nextContext().revision,
    });
    return result;
  }

  private async runCompactionSummary(
    entries: readonly CompactionEntry[],
    options: {
      sessionId: string;
      signal?: AbortSignal;
      streamOptions: Readonly<TauStreamOptions>;
      systemPrompt: string;
      tools: ToolRegistry;
      contextTokens: number | undefined;
    },
    model: ModelExecutor = this.currentSpec.model,
  ): Promise<string> {
    const instruction: UserMessage = {
      role: "user",
      content: [
        {
          type: "text",
          text: formatTauUserText({
            text: COMPACTION_REQUEST_TEXT,
            hiddenSystemMessages: [buildSessionCompactionPrompt(entries)],
          }),
        },
      ],
      timestamp: this.clock.now(),
    };
    const context: Context = {
      systemPrompt: options.systemPrompt,
      tools: options.tools.schemas,
      messages: [...entries.map(({ message }) => message), instruction],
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
          return resolveCompactionCitations(summary, entries);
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

    return randomUUID();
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
    let step = 0;
    while (step < maxModelSubturns && !signal.aborted) {
      const incoming = pendingInput?.peek() ?? [];
      const hasInput = incoming.some((input) => !input.record);
      if (step > 0 && !needsContinuation && !hasInput && !this.notifications?.signal()) break;
      this.refreshTools();
      if (this.shouldRunAutoCompaction(incoming, step > 0)) {
        const failure = await this.compactAtBoundary(signal);
        if (failure) return failure;
        if (signal.aborted) break;
      }

      if (pendingInput && !(await pendingInput.reserve(incoming))) continue;
      for (const { text, historyEntryId, record } of incoming) {
        const steering = step > 0 && !record;
        await this.commitUserText(steering ? formatSteeringUserMessage(text) : text, {
          historyEntryId,
        });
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

      // Clients can attach or detach while we compact or commit pending input.
      this.refreshTools();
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
      step++;
      if (step === maxModelSubturns && needsContinuation) {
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
      estimateMessageTokens({
        role: "user",
        content: [{ type: "text", text }],
        timestamp: this.clock.now(),
      });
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
    const checkpoint = this.readState()?.usageCheckpoint;
    if (!checkpoint || checkpoint.modelContextKey !== modelContextKey) {
      return undefined;
    }
    const checkpointIndex = entries.findIndex((entry) => entry.id === checkpoint.historyEntryId);
    if (checkpointIndex < 0) {
      return undefined;
    }

    return entries.slice(checkpointIndex + 1).reduce((total, { message }) => {
      return isModelMessage(message) ? total + estimateMessageTokens(message) : total;
    }, checkpoint.tokens);
  }

  private async *runSingleSubturn(
    signal: AbortSignal,
    settings: ModelCallSettings,
  ): AsyncGenerator<AgentEvent, SingleSubturnResult, void> {
    const historyEntryId = this.createHistoryEntryId();
    yield { type: "assistant_start", historyEntryId, modelContextKey: settings.modelContextKey };
    const context: Context = {
      systemPrompt: settings.systemPrompt,
      messages: this.modelHistory,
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
                    completedBlocks: [],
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
    let completedBlocks: Record<number, TextContent | ToolCall> = {};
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
            completedBlocks: Object.values(completedBlocks),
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
          yield {
            type: "assistant_final",
            historyEntryId,
            message: finalMessage,
            personaId: settings.attribution.personaId,
            reasoningEffort: settings.attribution.reasoningEffort,
            ...this.nextContext(),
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
            finalMessage = isModelMessage(reconciliation.message)
              ? reconciliation.message
              : restoreFailedBlocks(reconciliation.message, Object.values(completedBlocks));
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

            const context = this.nextContext();
            const usage = finalMessage.usage;
            if (
              isModelMessage(finalMessage) &&
              settings.modelContextKey === this.modelContextKey &&
              finalMessage.provider === settings.model.model.provider &&
              finalMessage.model === settings.model.model.id
            ) {
              context.usageCheckpoint = {
                historyEntryId,
                modelContextKey: settings.modelContextKey,
                tokens: usage.input + usage.cacheRead + usage.cacheWrite + usage.output,
              };
            }
            yield {
              type: "assistant_final",
              historyEntryId,
              message: finalMessage,
              personaId: settings.attribution.personaId,
              reasoningEffort: settings.attribution.reasoningEffort,
              ...context,
            };

            if (!toolRecoveryMode) {
              for (const toolResult of pendingToolResults.splice(0)) {
                const toolHistoryEntryId = this.createHistoryEntryId();
                const toolEvent: AgentEvent = {
                  type: "tool_result",
                  historyEntryId: toolHistoryEntryId,
                  ...toolResult,
                  ...this.nextContext(),
                };
                yield toolEvent;
              }
            }
            continue;
          }

          const event = next.result.value;
          try {
            if (event.type === "assistant_text_completed") {
              if (signal.aborted) continue;
              completedBlocks[event.contentIndex] = event.block;
              yield { ...event, historyEntryId };
              continue;
            }
            if (event.type === "model_retry_started") {
              completedBlocks = {};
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
            if (event.type === "tool_call_completed") {
              const { contentIndex, toolCall } = event;
              const previewId = streamingToolCallIdsByContentIndex.get(contentIndex);
              streamingToolCallIdsByContentIndex.delete(contentIndex);
              if (previewId && (signal.aborted || previewId !== toolCall.id)) {
                yield {
                  type: "tool_call_discarded",
                  historyEntryId,
                  toolCallId: previewId,
                  contentIndex,
                };
              }
              if (signal.aborted) continue;
              admittedToolCallIds.add(toolCall.id);
              admittedToolCalls.push(toolCall);
              completedBlocks[contentIndex] = toolCall;
              const admission = toolRunner.prepare(toolCall);
              const call = {
                type: "tool_call_admitted" as const,
                historyEntryId,
                contentIndex,
                toolCall,
              };
              if ("blocked" in admission) {
                yield { ...call, blocked: admission.blocked };
              } else {
                yield call;
                yield admission.lifecycleEvent;
                yield admission.activityEvent;
              }
              admission.start();
              continue;
            }
            if (event.type === "assistant_partial") {
              if (signal.aborted) continue;
              latestAssistantSnapshot = { ...event.snapshot, toolCalls: [...admittedToolCalls] };
              yield {
                type: "assistant_partial",
                historyEntryId,
                snapshot: latestAssistantSnapshot,
              };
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
          const { type, alreadyBuffered, ...result } = event;
          if (!alreadyBuffered && (!modelDone || toolRecoveryMode)) {
            yield { type: "tool_result_buffered", historyEntryId, ...result };
          }
          if (!modelDone) {
            pendingToolResults.push(result);
          } else if (toolRecoveryMode) {
            recoveryToolResults.push(result.message);
          } else {
            yield {
              type,
              ...result,
              historyEntryId: this.createHistoryEntryId(),
              ...this.nextContext(),
            };
          }
        } finally {
          toolNext = readToolEvent();
        }
      }

      if (toolRecoveryMode && finalMessage) {
        const timestamp = this.clock.now();
        const continueOriginalRequest = toolRecoveryMode === "continue" && !signal.aborted;
        const recoveryMessage = buildToolRecoveryUserMessage({
          errorMessage: finalMessage.errorMessage,
          toolCalls: admittedToolCalls,
          toolResults: recoveryToolResults,
          continueOriginalRequest,
          timestamp,
        });
        const recoveryHistoryEntryId = this.createHistoryEntryId();
        const recoveryEvent: AgentEvent = {
          type: "tool_recovery",
          historyEntryId: recoveryHistoryEntryId,
          message: recoveryMessage,
          continueOriginalRequest,
          ...(finalMessage.errorMessage !== undefined
            ? { errorMessage: finalMessage.errorMessage }
            : {}),
          toolResults: recoveryToolResults,
          ...this.nextContext(),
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
  completedBlocks: AssistantMessage["content"];
  errorMessage: string;
  aborted: boolean;
  timestamp: number;
}): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (options.snapshot?.thinking.trim()) {
    content.push({ type: "thinking", thinking: options.snapshot.thinking });
  }
  // A preview flattens text across calls. Prefer the ordered blocks when any completed.
  if (options.completedBlocks.length) content.push(...options.completedBlocks);
  else if (options.snapshot?.text.trim())
    content.push({ type: "text", text: options.snapshot.text });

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

// Failed streams can return an empty or partial terminal message despite earlier text_end events.
function restoreFailedBlocks(
  message: AssistantMessage,
  completed: (TextContent | ToolCall)[],
): AssistantMessage {
  if (!completed.some((block) => block.type === "text")) return message;
  const visible = message.content.filter((block) => block.type !== "thinking");
  const intact = completed.every((block, index) => {
    const final = visible[index];
    return block.type === "text"
      ? final?.type === "text" && block.text === final.text
      : final?.type === "toolCall" && block.id === final.id;
  });
  if (intact) return message;
  return {
    ...message,
    content: [...message.content.filter((block) => block.type === "thinking"), ...completed],
  };
}

function reconcileAdmittedToolCalls(
  message: AssistantMessage,
  admittedToolCalls: readonly ToolCall[],
): { message: AssistantMessage; recover: boolean } {
  const finalToolCalls = message.content.filter(
    (content): content is ToolCall => content.type === "toolCall",
  );
  const isTerminalFailure = !isModelMessage(message);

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

  // Providers can add signatures or reorder blocks at finish. Only the calls we actually
  // admitted can be paired with results; changed arguments need an explicit recovery.
  const remaining = new Map(admittedToolCalls.map((call) => [call.id, call]));
  const matches =
    finalToolCalls.every((block) => {
      const call = remaining.get(block.id);
      remaining.delete(block.id);
      return (
        call &&
        call.name === block.name &&
        call.namespace === block.namespace &&
        call.argumentsError === block.argumentsError &&
        isDeepStrictEqual(call.arguments, block.arguments)
      );
    }) && remaining.size === 0;
  if (matches && message.stopReason === "toolUse") return { message, recover: false };
  if (matches && isTerminalFailure) return { message, recover: true };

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
