import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  AcpClient,
  type AcpConfigOption,
  type AcpPromptResult,
  type AcpSessionResult,
  type AcpUpdate,
  formatAcpError,
  isPreConsumptionRejection,
  RpcError,
} from "./antigravity_acp_client.js";
import {
  type AccumulatedToolCall,
  acpTextFromContent,
  createReplayTraceBuilder,
  ToolCallAccumulator,
} from "./antigravity_acp_trace.js";
import {
  type AntigravityEvent,
  type AntigravityInput,
  antigravityInputSchema,
  antigravityReadInputSchema,
} from "./antigravity_protocol.js";
import { AgentRequestError } from "./errors.js";
import { externalWorkerSystemPromptAppend } from "./external_subagent_protocol.js";
import { answerTraceRequest, boundedHistoryText, boundedHistoryValue } from "./trace.js";

export { antigravityTraceItems } from "./antigravity_acp_trace.js";

function asNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

async function applyConfigOptions(
  client: AcpClient,
  sessionId: string,
  initialOptions: AcpConfigOption[] | undefined,
  input: AntigravityInput,
): Promise<void> {
  let options = initialOptions;
  const setOption = async (configId: string, targetValue: string, label: string) => {
    const option = options?.find((item) => item.id === configId);
    if (option?.options && !option.options.some((item) => item.value === targetValue)) {
      throw new Error(`Antigravity ${label} '${targetValue}' is not available for this account.`);
    }
    if (option?.currentValue === targetValue) return;
    const response = (await client.call("session/set_config_option", {
      sessionId,
      configId,
      value: targetValue,
    })) as { configOptions?: AcpConfigOption[] } | undefined;
    if (response?.configOptions) options = response.configOptions;
  };
  await setOption("model", input.model, "model");
  await setOption("thought_level", input.effort, "reasoning effort");
}

export async function runAntigravity(
  raw: unknown,
  emit: (event: AntigravityEvent) => void,
  directory: string,
): Promise<void> {
  const input = antigravityInputSchema.parse(raw);
  const client = new AcpClient(input.cwd);
  let sessionId = input.sessionId;
  let closing = false;
  let cancelled = false;
  let contextTokens: number | undefined;
  let contextWindow: number | undefined;
  let lastAssistantText = "";
  let currentAssistant: { id: string; text: string } | undefined;
  let promptSeq = 0;
  const toolCalls = new ToolCallAccumulator();
  const emittedCalls = new Set<string>();
  const emittedResults = new Set<string>();

  type TrackedPrompt = {
    seq: number;
    uuid: string;
    text: string;
    isInitial: boolean;
    recorded: boolean;
    settled: boolean;
    requeued: boolean;
  };
  const prompts: TrackedPrompt[] = [];
  const inFlight = new Set<number>();
  let wakeAllDone: (() => void) | undefined;
  let fatalError: Error | undefined;
  let lastStopReason: string | undefined;

  const flushAssistant = () => {
    if (!currentAssistant) return;
    const { id, text } = currentAssistant;
    currentAssistant = undefined;
    if (!text) return;
    lastAssistantText = text;
    emit({
      type: "history",
      event: {
        type: "message",
        entry: {
          id,
          sourceIds: [id],
          type: "assistant",
          content: boundedHistoryText(text),
        },
      },
    });
    emit({ type: "assistant", text: text.slice(0, 8192) });
  };

  const recordPromptInput = (entry: TrackedPrompt) => {
    if (entry.recorded) return;
    flushAssistant();
    entry.recorded = true;
    emit({
      type: "history",
      event: {
        type: "message",
        entry: {
          id: entry.uuid,
          sourceIds: [entry.uuid],
          type: "user",
          content: entry.text,
        },
      },
    });
  };

  const markWorkObserved = () => {
    const oldestActive = prompts.find((entry) => !entry.settled);
    if (oldestActive) recordPromptInput(oldestActive);
  };

  const emitToolCallHistory = (call: AccumulatedToolCall) => {
    if (emittedCalls.has(call.callId)) return;
    emittedCalls.add(call.callId);
    emit({
      type: "history",
      event: {
        type: "toolCall",
        callId: call.callId,
        sourceId: call.callId,
        name: call.name,
        arguments: boundedHistoryValue(call.argumentsValue),
      },
    });
  };

  const flushUnfinishedToolCalls = () => {
    for (const call of toolCalls.values()) {
      if (!emittedCalls.has(call.callId)) emitToolCallHistory(call);
    }
  };

  const handleToolUpdate = (update: AcpUpdate) => {
    const call = toolCalls.apply(update);
    if (!call) return;
    flushAssistant();
    markWorkObserved();
    if (
      (call.status === "completed" || call.status === "failed") &&
      !emittedResults.has(call.callId)
    ) {
      emittedResults.add(call.callId);
      emitToolCallHistory(call);
      const failed = call.status === "failed";
      emit({
        type: "history",
        event: {
          type: "toolResult",
          callId: call.callId,
          sourceId: `${call.callId}:result`,
          result: toolCalls.resolveOutput(call),
          outcome: failed ? "failed" : "succeeded",
        },
      });
      emit({ type: "tool", name: call.name, subject: call.subject, failed });
      toolCalls.releasePayload(call.callId);
    }
  };

  client.setUpdateHandler((update) => {
    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        if (update.used > 0) markWorkObserved();
        contextTokens = update.used;
      }
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
        contextWindow = update.size;
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      markWorkObserved();
      return;
    }
    if (kind === "agent_message_chunk") {
      markWorkObserved();
      const text = acpTextFromContent(update.content);
      if (!text) return;
      const messageId =
        typeof update.messageId === "string" && update.messageId
          ? update.messageId
          : (currentAssistant?.id ?? `assistant-${randomUUID()}`);
      if (currentAssistant && currentAssistant.id !== messageId) flushAssistant();
      if (!currentAssistant) currentAssistant = { id: messageId, text };
      else currentAssistant.text += text;
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      handleToolUpdate(update);
    }
  });

  const dispatchPrompt = (text: string, isInitial: boolean): Promise<void> => {
    const entry: TrackedPrompt = {
      seq: ++promptSeq,
      uuid: randomUUID(),
      text,
      isInitial,
      recorded: false,
      settled: false,
      requeued: false,
    };
    prompts.push(entry);
    inFlight.add(entry.seq);
    return (async () => {
      try {
        await client.call<AcpPromptResult>(
          "session/prompt",
          {
            sessionId: sessionId!,
            prompt: [{ type: "text", text }],
          },
          {
            // Settle synchronously inside stdout parsing so any follow-up steer updates
            // in the same chunk see this prompt as settled before running.
            onResult: (result) => {
              entry.settled = true;
              recordPromptInput(entry);
              lastStopReason = result?.stopReason;
              const rawUsage = result?.usage;
              if (rawUsage) {
                // agy acp reports per-prompt token usage on each PromptResponse, not cumulative totals.
                emit({
                  type: "usage",
                  usage: {
                    input: asNonNegativeNumber(rawUsage.inputTokens),
                    output: asNonNegativeNumber(rawUsage.outputTokens),
                    cacheRead: asNonNegativeNumber(rawUsage.cachedReadTokens),
                    cacheWrite: asNonNegativeNumber(rawUsage.cachedWriteTokens),
                  },
                  ...(contextTokens !== undefined
                    ? { contextWindowUsageTokens: contextTokens }
                    : {}),
                  ...(contextWindow !== undefined ? { contextWindow } : {}),
                });
              }
            },
          },
        );
      } catch (error) {
        entry.settled = true;
        if (cancelled) return;
        // Return a steer as unconsumed only when agy acp explicitly rejects it before consumption.
        if (
          !entry.isInitial &&
          !entry.recorded &&
          !entry.requeued &&
          error instanceof RpcError &&
          isPreConsumptionRejection(error)
        ) {
          entry.requeued = true;
          emit({ type: "unconsumed_input", message: entry.text });
          return;
        }
        if (!fatalError) fatalError = formatAcpError(error);
      } finally {
        inFlight.delete(entry.seq);
        if (inFlight.size === 0) wakeAllDone?.();
      }
    })();
  };

  const socketPath = join(directory, "input.sock");
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 1024 * 1024) {
        socket.destroy();
        return;
      }
      if (!buffer.endsWith("\n")) return;
      try {
        const value = JSON.parse(buffer) as { message?: unknown };
        if (
          closing ||
          cancelled ||
          inFlight.size === 0 ||
          typeof value.message !== "string" ||
          prompts.length >= 65
        ) {
          socket.end("closed\n");
          return;
        }
        dispatchPrompt(value.message, false);
        socket.end("accepted\n");
      } catch {
        socket.destroy();
      }
    });
  });

  const onSigterm = () => {
    cancelled = true;
    closing = true;
    if (sessionId) client.notify("session/cancel", { sessionId });
    client.closeSync();
  };
  process.prependOnceListener("SIGTERM", onSigterm);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const meta = {
      antigravity: {
        systemPrompt: {
          append: externalWorkerSystemPromptAppend({
            relay: input.relay,
            extraConstraints: "Do not use interactive question prompts.",
          }),
        },
      },
    };
    let sessionResult: AcpSessionResult;
    try {
      sessionResult = sessionId
        ? await client.call<AcpSessionResult>("session/resume", {
            sessionId,
            cwd: input.cwd,
            mcpServers: [],
            _meta: meta,
          })
        : await client.call<AcpSessionResult>("session/new", {
            cwd: input.cwd,
            mcpServers: [],
            _meta: meta,
          });
    } catch (error) {
      throw formatAcpError(error);
    }
    sessionId = sessionResult?.sessionId ?? sessionId;
    if (!sessionId) throw new Error("Antigravity ACP server did not return a session ID.");
    emit({ type: "session", id: sessionId });
    try {
      await applyConfigOptions(client, sessionId, sessionResult?.configOptions, input);
    } catch (error) {
      throw formatAcpError(error);
    }
    emit({ type: "control", path: socketPath });
    dispatchPrompt(input.prompt, true);
    while (inFlight.size > 0) {
      await new Promise<void>((resolve) => {
        wakeAllDone = resolve;
      });
      wakeAllDone = undefined;
    }
    closing = true;
    flushAssistant();
    flushUnfinishedToolCalls();
    if (cancelled) return;
    if (fatalError) throw fatalError;
    const contextFields = {
      ...(contextTokens !== undefined ? { contextWindowUsageTokens: contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
    if (lastStopReason === "cancelled") {
      emit({
        type: "result",
        response: lastAssistantText,
        failed: false,
        interrupted: true,
        ...contextFields,
      });
      return;
    }
    const failed = lastStopReason !== "end_turn";
    emit({
      type: "result",
      response: failed
        ? lastAssistantText ||
          `Antigravity stopped unexpectedly (${lastStopReason ?? "missing stopReason"})`
        : lastAssistantText,
      failed,
      ...contextFields,
    });
  } finally {
    closing = true;
    process.removeListener("SIGTERM", onSigterm);
    server.close();
    await client.close();
  }
}

/** Answers a trace request by replaying the saved Antigravity session via ACP session/load. */
export async function readAntigravityConversation(
  raw: unknown,
  emit: (event: AntigravityEvent) => void,
): Promise<void> {
  const input = antigravityReadInputSchema.parse(raw);
  const client = new AcpClient(input.cwd);
  const replyOnly = input.request.type === "reply";
  const builder = createReplayTraceBuilder({ replyOnly });
  client.setUpdateHandler((update) => {
    builder.push(update);
  });
  try {
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    try {
      await client.call("session/load", {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: [],
      });
    } catch (error) {
      throw new Error(
        `Antigravity session ${input.sessionId} could not be loaded: ${formatAcpError(error).message}`,
      );
    }
    const items = builder.finish();
    let answer: unknown;
    try {
      answer = answerTraceRequest(items, input.request);
    } catch (error) {
      if (!(error instanceof AgentRequestError)) throw error;
      emit({ type: "trace_error", code: error.code, message: error.message.slice(0, 8192) });
      return;
    }
    type Answer = Extract<AntigravityEvent, { type: "trace_answer" }>["answer"];
    emit({ type: "trace_answer", ...(answer === undefined ? {} : { answer: answer as Answer }) });
  } finally {
    await client.close();
  }
}
