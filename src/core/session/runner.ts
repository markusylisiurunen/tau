import { setTimeout as delay } from "node:timers/promises";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  TextContent,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentEvent,
  AgentFeedback,
  BlockedToolRun,
  CompletedToolRun,
} from "../agent/events.js";
import { cancelledToolRun } from "../agent/tool_recovery.js";
import type { ToolActivity } from "../tools/activity.js";
import { buildToolRunPresentation } from "../tools/presentation.js";
import type {
  AgentTool,
  ToolExecutionContext,
  ToolExecutionOutcome,
  ToolRegistry,
} from "../tools/registry.js";
import type { TauStreamOptions } from "../utils/streaming_settings.js";
import { type AssistantPartialSnapshot, MessageAccumulator } from "./message_accumulator.js";

const ASSISTANT_PARTIAL_MIN_INTERVAL_MS = 33;

type FeedbackEvent = Extract<AgentEvent, { type: "feedback" }>;
type ModelRetryEvent = Extract<
  AgentEvent,
  { type: "model_retry_scheduled" | "model_retry_started" }
>;
type ToolActivityAgentEvent = {
  type: "tool_activity";
  activity: ToolActivity;
};
type ToolRunAgentEvent = Extract<
  AgentEvent,
  {
    type: "tool_run_queued" | "tool_run_started" | "tool_run_finished";
  }
>;
type AcknowledgedToolRunnerEvent = (ToolActivityAgentEvent | ToolRunAgentEvent) & {
  acknowledge: (error?: Error) => void;
};
type RunnerAssistantPartialEvent = {
  type: "assistant_partial";
  snapshot: AssistantPartialSnapshot;
};
type RunnerToolCallStreamingEvent = {
  type: "tool_call_streaming";
  toolCallId: string;
  toolName: string;
  contentIndex: number;
};
type RunnerToolCallDiscardedEvent = {
  type: "tool_call_discarded";
  toolCallId: string;
  contentIndex: number;
};
type RunnerToolResultEvent = { type: "tool_result"; alreadyBuffered: boolean } & CompletedToolRun;

type ModelRunnerEvent =
  | FeedbackEvent
  | ModelRetryEvent
  | RunnerAssistantPartialEvent
  | Omit<Extract<AgentEvent, { type: "assistant_text_completed" }>, "historyEntryId">
  | { type: "tool_call_completed"; contentIndex: number; toolCall: ToolCall }
  | RunnerToolCallStreamingEvent
  | RunnerToolCallDiscardedEvent;
type ToolRunnerEvent = AcknowledgedToolRunnerEvent | RunnerToolResultEvent;
type RetryOptions = {
  feedback?: AgentFeedback;
  shouldRetryAfterError?: (args: { error: unknown; model: Model<Api> }) => boolean;
  maxRetries?: number;
  delayMs?: number;
};

type RunModelSubturnOptions = {
  model: Model<Api>;
  context: Context;
  streamModel: (context: Context, options: TauStreamOptions) => AssistantMessageEventStream;
  streamOptions: TauStreamOptions;
  signal: AbortSignal;
  emitPartials: boolean;
  retry?: RetryOptions;
};

export class ProviderStreamError extends Error {
  constructor(readonly providerError: unknown) {
    super(
      providerError instanceof Error
        ? providerError.message
        : providerError &&
            typeof providerError === "object" &&
            "errorMessage" in providerError &&
            typeof providerError.errorMessage === "string"
          ? providerError.errorMessage
          : String(providerError),
    );
    this.name = "ProviderStreamError";
  }
}

type StreamingToolCallIdentity = {
  toolCallId: string;
  toolName: string;
};

function getStreamingToolCallIdentity(
  event: Extract<
    AssistantMessageEvent,
    { type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
  >,
): StreamingToolCallIdentity | undefined {
  const content = event.partial.content[event.contentIndex];
  if (content?.type !== "toolCall" || !content.id.trim() || !content.name.trim()) {
    return undefined;
  }
  return { toolCallId: content.id, toolName: content.name };
}

export async function* runModelSubturn(
  options: RunModelSubturnOptions,
): AsyncGenerator<ModelRunnerEvent, AssistantMessage, void> {
  const { model, context, streamModel, streamOptions, signal, emitPartials, retry } = options;

  let hasEmittedCompletedToolCall = false;

  const runAttempt = async function* (
    attemptOptions: TauStreamOptions,
  ): AsyncGenerator<ModelRunnerEvent, AssistantMessage, void> {
    let stream: AssistantMessageEventStream;
    try {
      stream = streamModel(structuredClone(context), attemptOptions);
    } catch (error) {
      throw new ProviderStreamError(error);
    }
    const accumulator = emitPartials ? new MessageAccumulator() : undefined;
    let lastPartialEmittedAt = 0;
    let hasPendingPartial = false;
    const toolCallOrder: number[] = [];
    const completedCallIds = new Set<string>();
    const completedToolCalls = new Map<
      number,
      Extract<AssistantMessageEvent, { type: "toolcall_end" }>
    >();
    const streamingToolCalls = new Map<number, StreamingToolCallIdentity>();

    const trackStreamingToolCall = (
      event: Extract<
        AssistantMessageEvent,
        { type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
      >,
    ): RunnerToolCallStreamingEvent | RunnerToolCallDiscardedEvent | undefined => {
      const contentIndex = event.contentIndex;
      const current = streamingToolCalls.get(contentIndex);
      const next = getStreamingToolCallIdentity(event);
      if (
        current &&
        next &&
        current.toolCallId === next.toolCallId &&
        current.toolName === next.toolName
      ) {
        return undefined;
      }

      const duplicate = next
        ? [...streamingToolCalls].some(
            ([index, identity]) =>
              index !== contentIndex && identity.toolCallId === next.toolCallId,
          )
        : false;
      if (!next || duplicate) {
        if (!current) {
          return undefined;
        }
        streamingToolCalls.delete(contentIndex);
        return { type: "tool_call_discarded", toolCallId: current.toolCallId, contentIndex };
      }

      streamingToolCalls.set(contentIndex, next);
      return { type: "tool_call_streaming", ...next, contentIndex };
    };

    const discardStreamingToolCalls = (): RunnerToolCallDiscardedEvent[] => {
      const events = [...streamingToolCalls]
        .sort(([left], [right]) => left - right)
        .map(([contentIndex, identity]) => ({
          type: "tool_call_discarded" as const,
          toolCallId: identity.toolCallId,
          contentIndex,
        }));
      streamingToolCalls.clear();
      return events;
    };

    const emitPartialIfPending = async function* (): AsyncGenerator<ModelRunnerEvent, void, void> {
      if (!accumulator || !hasPendingPartial) {
        return;
      }
      const snapshot = accumulator.snapshot;
      hasPendingPartial = false;
      if (!snapshot.hasTextStarted && !snapshot.hasAnyThinking && snapshot.toolCalls.length === 0) {
        return;
      }
      yield { type: "assistant_partial", snapshot };
      lastPartialEmittedAt = Date.now();
    };

    const streamIterator = stream[Symbol.asyncIterator]();
    const readStreamEvent = async () => {
      try {
        return { type: "stream_event" as const, result: await streamIterator.next() };
      } catch (error) {
        throw new ProviderStreamError(error);
      }
    };
    let pendingStreamEvent: ReturnType<typeof readStreamEvent> | undefined;

    try {
      while (true) {
        pendingStreamEvent ??= readStreamEvent();
        let next: Awaited<ReturnType<typeof readStreamEvent>> | { type: "partial_flush" };
        if (accumulator && hasPendingPartial && lastPartialEmittedAt !== 0) {
          const delayMs = Math.max(
            0,
            ASSISTANT_PARTIAL_MIN_INTERVAL_MS - (Date.now() - lastPartialEmittedAt),
          );
          if (delayMs === 0) {
            yield* emitPartialIfPending();
            continue;
          }

          let timer: ReturnType<typeof setTimeout> | undefined;
          const partialFlush = new Promise<{ type: "partial_flush" }>((resolve) => {
            timer = setTimeout(() => resolve({ type: "partial_flush" }), delayMs);
          });
          try {
            next = await Promise.race([pendingStreamEvent, partialFlush]);
          } finally {
            if (timer) {
              clearTimeout(timer);
            }
          }
        } else {
          next = await pendingStreamEvent;
        }

        if (next.type === "partial_flush") {
          yield* emitPartialIfPending();
          continue;
        }
        if (next.result.done) {
          break;
        }
        pendingStreamEvent = undefined;
        const event = next.result.value;
        if (accumulator && event.type !== "toolcall_end") {
          accumulator.processEvent(event);
        }

        if (event.type === "text_end") {
          if (accumulator) {
            // Pi shares the mutable partial across events. Capture this block before yielding.
            const partial = event.partial.content[event.contentIndex];
            const block: TextContent =
              partial?.type === "text"
                ? structuredClone({ ...partial, text: event.content })
                : { type: "text", text: event.content };
            hasPendingPartial = true;
            yield* emitPartialIfPending();
            yield { type: "assistant_text_completed", contentIndex: event.contentIndex, block };
          }
          continue;
        }

        if (event.type === "text_delta" || event.type.startsWith("thinking_")) {
          if (accumulator) {
            hasPendingPartial = true;
            const now = Date.now();
            if (
              lastPartialEmittedAt === 0 ||
              now - lastPartialEmittedAt >= ASSISTANT_PARTIAL_MIN_INTERVAL_MS
            ) {
              yield* emitPartialIfPending();
            }
          }
          continue;
        }

        if (event.type === "toolcall_start") {
          yield* emitPartialIfPending();
          if (!accumulator) {
            continue;
          }
          const streamingEvent = trackStreamingToolCall(event);
          if (streamingEvent) {
            yield streamingEvent;
          }
          if (toolCallOrder.includes(event.contentIndex)) {
            throw new ProviderStreamError(
              `model stream started tool call index ${event.contentIndex} twice`,
            );
          }
          toolCallOrder.push(event.contentIndex);
          toolCallOrder.sort((left, right) => left - right);
          continue;
        }

        if (event.type === "toolcall_delta") {
          if (!accumulator) {
            continue;
          }
          const streamingEvent = trackStreamingToolCall(event);
          if (streamingEvent) {
            yield streamingEvent;
          }
          continue;
        }

        if (event.type === "toolcall_end") {
          if (!accumulator) {
            continue;
          }
          const streamingEvent = trackStreamingToolCall(event);
          if (streamingEvent) {
            yield streamingEvent;
          }
          if (!toolCallOrder.includes(event.contentIndex)) {
            throw new ProviderStreamError(
              `model stream completed tool call at index ${event.contentIndex} without starting it`,
            );
          }
          completedToolCalls.set(event.contentIndex, {
            ...event,
            toolCall: structuredClone(event.toolCall),
          });

          while (toolCallOrder.length > 0) {
            const contentIndex = toolCallOrder[0]!;
            const completed = completedToolCalls.get(contentIndex);
            if (!completed) {
              break;
            }
            const { id } = completed.toolCall;
            if (!id.trim())
              throw new ProviderStreamError("model returned a tool call with an empty ID");
            if (!completed.toolCall.name.trim())
              throw new ProviderStreamError("model returned a tool call with an empty name");
            if (completedCallIds.has(id))
              throw new ProviderStreamError(`model returned duplicate tool call ID '${id}'`);
            completedCallIds.add(id);
            toolCallOrder.shift();
            completedToolCalls.delete(contentIndex);
            streamingToolCalls.delete(contentIndex);
            hasEmittedCompletedToolCall = true;
            yield { type: "tool_call_completed", contentIndex, toolCall: completed.toolCall };
            accumulator.processEvent(completed);
            hasPendingPartial = true;
            yield* emitPartialIfPending();
          }
        }
      }
    } catch (error) {
      yield* emitPartialIfPending();
      for (const discarded of discardStreamingToolCalls()) {
        yield discarded;
      }
      throw error;
    } finally {
      await streamIterator.return?.();
    }

    yield* emitPartialIfPending();
    for (const discarded of discardStreamingToolCalls()) {
      yield discarded;
    }
    try {
      return await stream.result();
    } catch (error) {
      throw new ProviderStreamError(error);
    }
  };

  const retryFeedback = retry?.feedback
    ? {
        type: "feedback" as const,
        ...retry.feedback,
      }
    : undefined;
  const maxRetries = retry?.maxRetries ?? 1;
  const delayMs = retry?.delayMs ?? 0;

  for (let attempt = 0; ; attempt++) {
    let result: AssistantMessage | ProviderStreamError;
    try {
      result = yield* runAttempt(streamOptions);
    } catch (error) {
      if (!(error instanceof ProviderStreamError)) throw error;
      result = error;
    }
    if (
      signal.aborted ||
      hasEmittedCompletedToolCall ||
      attempt >= maxRetries ||
      !retry?.shouldRetryAfterError?.({
        error: result instanceof ProviderStreamError ? result.providerError : result,
        model,
      })
    ) {
      if (result instanceof ProviderStreamError) throw result;
      return result;
    }
    yield { type: "model_retry_scheduled", attempt: attempt + 1, delayMs };
    if (retryFeedback) yield retryFeedback;
    if (delayMs > 0) {
      try {
        await delay(delayMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
    if (signal.aborted) throw new ProviderStreamError("Request was aborted");
    yield { type: "model_retry_started", attempt: attempt + 1 };
  }
}

type SequentialToolCallRunnerOptions = {
  toolRegistry: ToolRegistry;
  executionContext: Omit<ToolExecutionContext, "signal" | "emitActivity">;
  now?: () => number;
};

type ToolAdmission = { start(): void } & (
  | { blocked: BlockedToolRun }
  | { lifecycleEvent: ToolRunAgentEvent; activityEvent: ToolActivityAgentEvent }
);

function blockedActivity(toolCall: ToolCall, reason: string): ToolActivity {
  const toolName = toolCall.name.replace(/\s+/g, " ").trim();
  return {
    type: "tool_call_blocked",
    toolCallId: toolCall.id,
    toolName,
    presentation: buildToolRunPresentation({
      toolName,
      subject: toolName,
      details: [{ text: reason }],
    }),
    reason,
  };
}

export class SequentialToolCallRunner implements AsyncIterable<ToolRunnerEvent> {
  private readonly events: ToolRunnerEvent[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<ToolRunnerEvent>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private execution: Promise<void> = Promise.resolve();
  private readonly pendingAcknowledgements = new Set<(error?: Error) => void>();
  private completion?: Promise<void>;
  private finished = false;
  private closed = false;
  private failure?: { error: unknown };
  private acknowledgementFailure?: Error;

  constructor(
    private readonly options: SequentialToolCallRunnerOptions,
    private readonly signal: AbortSignal,
  ) {}

  prepare(toolCall: ToolCall): ToolAdmission {
    const timestamp = this.options.now?.() ?? Date.now();
    const definition = this.options.toolRegistry.get(toolCall.name);
    if (toolCall.argumentsError !== undefined || !definition) {
      const reason =
        toolCall.argumentsError ?? `tool '${toolCall.name}' is not available for this turn`;
      const blocked: BlockedToolRun = {
        outcome: "blocked",
        message: toolResultMessage(
          toolCall,
          { content: [{ type: "text", text: reason }], outcome: "blocked" },
          timestamp,
        ),
        activity: blockedActivity(toolCall, reason),
      };
      // Admission saves the rejection immediately. Only its place in the conversation waits for earlier calls.
      return {
        blocked,
        start: () =>
          this.enqueue(async () => {
            this.publish({ type: "tool_result", alreadyBuffered: true, ...blocked });
          }),
      };
    }
    const identity = { toolCallId: toolCall.id, toolName: toolCall.name };
    const queued: ToolActivity = {
      type: "tool_call_queued",
      ...identity,
      ...definition.describe(toolCall),
    };
    return {
      lifecycleEvent: { type: "tool_run_queued", ...identity, timestamp },
      activityEvent: { type: "tool_activity", activity: queued },
      start: () =>
        this.enqueue(async () => {
          const now = this.options.now ?? Date.now;
          if (!this.signal.aborted) {
            await this.publishAwaited({ type: "tool_run_started", ...identity, timestamp: now() });
          }
          let activity: ToolActivity = queued;
          const result = await runPreparedToolCall(
            toolCall,
            definition,
            {
              ...this.options.executionContext,
              signal: this.signal,
              emitActivity: async (next) => {
                await this.publishAwaited({ type: "tool_activity", activity: next });
                activity = next;
              },
            },
            now,
          );
          await this.publishAwaited({
            type: "tool_run_finished",
            ...identity,
            outcome: result.outcome,
            timestamp: result.message.timestamp,
          });
          this.publish({ type: "tool_result", alreadyBuffered: false, ...result, activity });
        }),
    };
  }

  private enqueue(run: () => Promise<void>): void {
    if (this.finished) throw new Error("cannot enqueue a tool call after finishing the runner");
    this.execution = this.execution.then(run);
    void this.execution.catch((error: unknown) => {
      this.failure = { error };
      for (const waiter of this.waiters.splice(0)) {
        waiter.reject(error);
      }
    });
  }

  private async publishAwaited(event: ToolRunAgentEvent | ToolActivityAgentEvent): Promise<void> {
    if (this.acknowledgementFailure) throw this.acknowledgementFailure;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const acknowledge = (error?: Error) => {
      if (!this.pendingAcknowledgements.delete(acknowledge)) return;
      if (error) {
        this.acknowledgementFailure = error;
        reject(error);
      } else resolve();
    };
    this.pendingAcknowledgements.add(acknowledge);
    this.publish({ ...event, acknowledge });
    await promise;
  }

  cancelPendingAcknowledgements(error: Error): void {
    this.acknowledgementFailure = error;
    for (const acknowledge of this.pendingAcknowledgements) acknowledge(error);
  }

  private publish(event: ToolRunnerEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
    } else {
      this.events.push(event);
    }
  }

  finish(): Promise<void> {
    if (!this.completion) {
      this.finished = true;
      this.completion = this.execution.then(() => {
        this.closed = true;
        for (const waiter of this.waiters.splice(0)) {
          waiter.resolve({ done: true, value: undefined });
        }
      });
    }
    return this.completion;
  }

  next(): Promise<IteratorResult<ToolRunnerEvent>> {
    const event = this.events.shift();
    if (event) {
      return Promise.resolve({ done: false, value: event });
    }
    if (this.failure) {
      return Promise.reject(this.failure.error);
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<ToolRunnerEvent> {
    return this;
  }
}

function toolResultMessage(
  toolCall: ToolCall,
  outcome: ToolExecutionOutcome,
  timestamp: number,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    content: structuredClone(outcome.content),
    isError: outcome.outcome !== "succeeded",
    timestamp,
  };
}

/** A tool that reports no activity of its own gets a card previewing the text sent to the model. */
function createDefaultResultActivity(
  toolCall: ToolCall,
  definition: AgentTool,
  outcome: ToolExecutionOutcome,
): ToolActivity {
  const text = outcome.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const presentation = buildToolRunPresentation({
    toolName: toolCall.name,
    subject: definition.describe(toolCall).presentation.subject,
    details: text ? [{ text }] : [],
  });
  const base = { toolCallId: toolCall.id, toolName: toolCall.name, presentation };
  return outcome.outcome === "blocked"
    ? { ...base, type: "tool_call_blocked", reason: text }
    : {
        ...base,
        type: "tool_call_finished",
        status: outcome.outcome === "succeeded" ? "success" : "error",
      };
}

async function runPreparedToolCall(
  toolCall: ToolCall,
  definition: AgentTool,
  context: ToolExecutionContext,
  now: () => number,
): Promise<CompletedToolRun> {
  const { signal } = context;
  if (signal.aborted) return cancelledToolRun(toolCall, "notStarted", now());
  let reportedActivity = false;
  let outcome: ToolExecutionOutcome;
  try {
    outcome = await definition.execute(toolCall, {
      ...context,
      emitActivity: async (activity) => {
        await context.emitActivity(activity);
        reportedActivity = true;
      },
    });
    if (!outcome) throw new Error(`tool '${toolCall.name}' returned no outcome`);
  } catch (error) {
    if (
      (signal.aborted && error === signal.reason) ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      return cancelledToolRun(toolCall, "mayHaveRun", now());
    }
    const message = error instanceof Error ? error.message : String(error);
    outcome = {
      content: [{ type: "text", text: `tool '${toolCall.name}' execution failed: ${message}` }],
      outcome: "failed",
    };
    reportedActivity = false;
  }
  if (!reportedActivity) {
    await context.emitActivity(createDefaultResultActivity(toolCall, definition, outcome));
  }
  const message = toolResultMessage(toolCall, outcome, now());
  return outcome.outcome === "cancelled"
    ? { message, outcome: "cancelled", cancellation: "mayHaveRun" }
    : { message, outcome: outcome.outcome };
}
