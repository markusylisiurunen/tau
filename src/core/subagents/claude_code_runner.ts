import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import {
  getSessionMessages,
  type Options,
  query,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKUserMessage,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { TranscriptBlock, TranscriptEntry } from "../session/transcript_query.js";
import {
  type ClaudeCodeEvent,
  type ClaudeCodeInput,
  claudeCodeInputSchema,
  claudeCodeReadInputSchema,
} from "./claude_code_protocol.js";
import { externalWorkerSystemPromptAppend } from "./external_subagent_protocol.js";
import {
  boundedExternalContent,
  boundedHistoryText,
  boundedHistoryValue,
  externalTranscriptAnswer,
} from "./external_transcript.js";

type ClaudeMessageContent = SDKUserMessage["message"]["content"];
type ClaudeToolResult = Extract<
  Exclude<ClaudeMessageContent, string>[number],
  { type: "tool_result" }
>;
function claudeContent(
  content: ClaudeMessageContent | ClaudeToolResult["content"],
): TranscriptBlock[] {
  if (content === undefined) return [{ type: "unavailable", reason: "Unsupported content" }];
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((block): TranscriptBlock => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image" && block.source.type === "base64")
      return { type: "image", data: block.source.data, mimeType: block.source.media_type };
    return { type: "unavailable", reason: `Unsupported content block: ${block.type}` };
  });
}

// Every Claude Code worker gets the same tools, as native workers do.
const CLAUDE_CODE_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Bash",
  "Write",
  "Edit",
  "WebSearch",
  "WebFetch",
  "Skill",
];

export function claudeCodeOptions(input: ClaudeCodeInput, executable: string): Options {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("ANTHROPIC_") ||
      key.startsWith("CLAUDE_CODE_USE_") ||
      key === "CLAUDE_CODE_OAUTH_TOKEN" ||
      key === "CLAUDE_CODE_SUBAGENT_MODEL"
    )
      delete env[key];
  }
  return {
    cwd: input.cwd,
    model: input.model,
    effort: input.effort,
    maxTurns: 1024,
    includePartialMessages: true,
    pathToClaudeCodeExecutable: executable,
    env,
    tools: CLAUDE_CODE_TOOLS,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    disallowedTools: ["Agent", "Task", "AskUserQuestion"],
    settingSources: ["user", "project", "local"],
    skills: "all",
    settings: {
      fastMode: false,
      autoMemoryEnabled: false,
      disableAllHooks: true,
      sandbox: { enabled: false },
    },
    persistSession: true,
    ...(input.sessionId ? { resume: input.sessionId } : {}),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: externalWorkerSystemPromptAppend({ relay: input.relay }),
    },
    stderr: () => {},
  };
}

function findClaudeExecutable(): string {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const path = join(directory, "claude");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  throw new Error(
    "Claude Code is not installed on the execution environment. Install it and sign in there with your Claude subscription before launching a Claude Code subagent.",
  );
}

export async function runClaudeCode(
  raw: unknown,
  emit: (event: ClaudeCodeEvent) => void,
  directory: string,
): Promise<void> {
  const input = claudeCodeInputSchema.parse(raw);
  let authorized = false;
  let allowPrompt!: () => void;
  const ready = new Promise<void>((resolve) => {
    allowPrompt = resolve;
  });
  let finishPrompt!: () => void;
  const finished = new Promise<void>((resolve) => {
    finishPrompt = resolve;
  });
  const pending: { message: string; uuid: ReturnType<typeof randomUUID> }[] = [];
  const outstanding = new Map<string, string>();
  const delivered = new Map<string, string>();
  let wake: (() => void) | undefined;
  let closing = false;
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
        const value = JSON.parse(buffer);
        if (closing || typeof value.message !== "string" || outstanding.size >= 64) {
          socket.end("closed\n");
          return;
        }
        const uuid = randomUUID();
        pending.push({ message: value.message, uuid });
        outstanding.set(uuid, value.message);
        wake?.();
        socket.end("accepted\n");
      } catch {
        socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  async function* prompts(): AsyncGenerator<SDKUserMessage> {
    await ready;
    if (!authorized) return;
    const initialId = randomUUID();
    delivered.set(initialId, input.prompt);
    yield {
      type: "user",
      uuid: initialId,
      session_id: input.sessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: input.prompt },
    };
    while (!closing) {
      if (!pending.length)
        await Promise.race([
          new Promise<void>((resolve) => {
            wake = resolve;
          }),
          finished,
        ]);
      wake = undefined;
      const next = pending.shift();
      if (next) {
        delivered.set(next.uuid, next.message);
        yield {
          type: "user",
          uuid: next.uuid,
          session_id: input.sessionId ?? "",
          parent_tool_use_id: null,
          message: { role: "user", content: next.message },
        };
      }
    }
  }
  function consumedInputs(message: SDKMessage): string[] {
    if (
      (message.type === "stream_event" ||
        message.type === "assistant" ||
        message.type === "result") &&
      (message.type === "result" || message.parent_tool_use_id === null)
    )
      return (
        message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : [])
      );
    return [];
  }
  function recordConsumedInput(uuid: string): void {
    const input = delivered.get(uuid);
    if (input === undefined) return;
    delivered.delete(uuid);
    emit({
      type: "history",
      event: {
        type: "message",
        entry: {
          id: uuid,
          sourceIds: [uuid],
          type: "user",
          content: input,
        },
      },
    });
  }
  let observedResponse = false;
  let conversation: ReturnType<typeof query> | undefined;
  const calls = new Map<string, { name: string; subject: string }>();
  let streamedMessage: Pick<SDKAssistantMessage["message"], "id" | "usage"> | undefined;
  const emitUsage = (message: Pick<SDKAssistantMessage["message"], "id" | "usage">) => {
    emit({
      type: "usage",
      messageId: message.id,
      usage: {
        input: message.usage.input_tokens,
        output: message.usage.output_tokens,
        cacheRead: message.usage.cache_read_input_tokens ?? 0,
        cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
      },
    });
  };
  try {
    conversation = query({
      prompt: prompts(),
      options: claudeCodeOptions(input, findClaudeExecutable()),
    });
    const initialization = await conversation.initializationResult();
    const account = initialization.account;
    if (!account.subscriptionType || (account.apiKeySource && account.apiKeySource !== "none")) {
      throw new Error(
        "Claude Code requires a subscription login on the execution environment; API-key billing is not used by this launch model.",
      );
    }
    emit({ type: "control", path: socketPath });
    authorized = true;
    allowPrompt();
    for await (const message of conversation) {
      for (const uuid of consumedInputs(message)) recordConsumedInput(uuid);
      if (message.type === "system" && message.subtype === "init") {
        emit({ type: "session", id: message.session_id });
      } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
        observedResponse = true;
        const event = message.event;
        if (event.type === "message_start") {
          streamedMessage = { id: event.message.id, usage: event.message.usage };
        } else if (event.type === "message_delta" && streamedMessage) {
          const usage = streamedMessage.usage;
          streamedMessage.usage = {
            ...usage,
            input_tokens: event.usage.input_tokens ?? usage.input_tokens,
            output_tokens: event.usage.output_tokens ?? usage.output_tokens,
            cache_read_input_tokens:
              event.usage.cache_read_input_tokens ?? usage.cache_read_input_tokens,
            cache_creation_input_tokens:
              event.usage.cache_creation_input_tokens ?? usage.cache_creation_input_tokens,
          };
          emitUsage(streamedMessage);
        } else if (event.type === "message_stop") {
          streamedMessage = undefined;
        }
      } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
        observedResponse = true;
        emitUsage(message.message);
        const sourceId = message.uuid;
        for (const [index, block] of message.message.content.entries()) {
          if (block.type === "text" && block.text) {
            emit({
              type: "history",
              event: {
                type: "message",
                entry: {
                  id: `${sourceId}:text:${index}`,
                  sourceIds: [sourceId],
                  type: "assistant",
                  content: boundedHistoryText(block.text),
                },
              },
            });
            emit({ type: "assistant", text: block.text.slice(0, 8192) });
          } else if (block.type === "tool_use") {
            const args =
              block.input !== null && typeof block.input === "object" && !Array.isArray(block.input)
                ? (block.input as Record<string, unknown>)
                : {};
            const subject =
              [args.file_path, args.command, args.pattern, args.url].find(
                (value): value is string => typeof value === "string",
              ) ?? block.name;
            const argumentsValue = JSON.parse(JSON.stringify(block.input));
            emit({
              type: "history",
              event: {
                type: "toolCall",
                callId: block.id,
                sourceId,
                name: block.name,
                arguments: boundedHistoryValue(argumentsValue),
              },
            });
            calls.set(block.id, {
              name: block.name.slice(0, 256),
              subject: subject.slice(0, 1024),
            });
          }
        }
      } else if (
        message.type === "user" &&
        !("isReplay" in message && message.isReplay) &&
        message.parent_tool_use_id === null &&
        Array.isArray(message.message.content)
      ) {
        for (const block of message.message.content) {
          if (block.type !== "tool_result") continue;
          const call = calls.get(block.tool_use_id);
          if (!call) continue;
          calls.delete(block.tool_use_id);
          emit({
            type: "history",
            event: {
              type: "toolResult",
              callId: block.tool_use_id,
              sourceId: message.uuid ?? `${block.tool_use_id}:result`,
              result: boundedExternalContent(claudeContent(block.content)),
              outcome: block.is_error ? "failed" : "succeeded",
            },
          });
          emit({ type: "tool", ...call, failed: block.is_error === true });
        }
      } else if (message.type === "result") {
        for (const uuid of consumedInputs(message)) outstanding.delete(uuid);
        if (outstanding.size && !message.user_message_uuid && !message.user_message_uuids)
          throw new Error(
            "Claude Code did not report streamed input consumption; update the Claude CLI before steering workers.",
          );
        const failed = message.is_error || message.subtype !== "success";
        if (
          (observedResponse || !failed) &&
          [...delivered.keys()].some((uuid) => !outstanding.has(uuid))
        )
          emit({
            type: "history",
            event: {
              type: "diagnostic",
              message:
                "Claude Code produced output without confirming initial input consumption; history is incomplete.",
            },
          });
        closing = failed || outstanding.size === 0;
        const totals = Object.values(message.modelUsage);
        const context = failed
          ? undefined
          : await conversation.getContextUsage({ detail: "summary" });
        const usage = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          contextWindowUsageTokens: context?.totalTokens ?? 0,
          contextWindow: context?.maxTokens ?? 0,
        };
        for (const model of totals) {
          usage.input += model.inputTokens;
          usage.output += model.outputTokens;
          usage.cacheRead += model.cacheReadInputTokens;
          usage.cacheWrite += model.cacheCreationInputTokens;
        }
        emit({
          type: "result",
          response:
            message.subtype === "success"
              ? message.result
              : [message.subtype, ...message.errors].join("\n"),
          failed,
          cost: message.total_cost_usd,
          usage,
        });
        if (closing) {
          for (const message of outstanding.values()) emit({ type: "unconsumed_input", message });
          return;
        }
      }
    }
  } finally {
    closing = true;
    finishPrompt();
    server.close();
    conversation?.close();
    allowPrompt();
  }
}

export async function readClaudeCodeConversation(
  raw: unknown,
  emit: (event: ClaudeCodeEvent) => void,
): Promise<void> {
  const input = claudeCodeReadInputSchema.parse(raw);
  const messages = await getSessionMessages(input.sessionId, {
    dir: input.cwd,
    includeSystemMessages: true,
  });
  if (!messages.length) throw new Error(`Claude Code session ${input.sessionId} was not found`);
  emit(externalTranscriptAnswer(claudeTranscript(messages), input.request));
}

function claudeStopReason(reason: string): string {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "toolUse";
    default:
      return reason;
  }
}

function claudeTranscript(messages: SessionMessage[]): TranscriptEntry[] {
  const toolNames = new Map<string, string>();
  const entries: TranscriptEntry[] = [];
  let responseId: string | undefined;
  for (const entry of messages) {
    if (entry.parent_tool_use_id !== null) continue;
    const timestamp =
      "timestamp" in entry && typeof entry.timestamp === "string"
        ? Date.parse(entry.timestamp)
        : NaN;
    const time = Number.isFinite(timestamp) ? { timestamp } : {};
    if (entry.type === "assistant") {
      // The SDK can save one record per block. Keep one ordered response, using
      // its first record's UUID even as the SDK appends more blocks.
      const message = entry.message as SDKAssistantMessage["message"];
      const last = entries.at(-1);
      let assistant: Extract<TranscriptEntry, { role: "assistant" }>;
      if (message.id && responseId === message.id && last?.role === "assistant") {
        assistant = last;
      } else {
        assistant = { id: entry.uuid, ...time, role: "assistant", content: [] };
        entries.push(assistant);
      }
      responseId = message.id;
      if (message.stop_reason) assistant.stopReason = claudeStopReason(message.stop_reason);
      for (const block of message.content) {
        if (block.type === "text") {
          assistant.content.push({ type: "text", text: block.text });
        } else if (
          block.type === "tool_use" ||
          block.type === "server_tool_use" ||
          block.type === "mcp_tool_use"
        ) {
          toolNames.set(block.id, block.name);
          assistant.content.push({
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: (block.input ?? null) as JsonValue,
          });
        }
      }
      continue;
    }
    if (entry.type === "system") {
      // Informational SDK records such as compact boundaries have no message.
      const message = entry.message as
        | { role?: string; content?: ClaudeMessageContent }
        | undefined;
      if (message?.role === "system" && message.content !== undefined)
        entries.push({
          id: entry.uuid,
          ...time,
          role: "system",
          content: claudeContent(message.content),
        });
      continue;
    }
    responseId = undefined;
    const content = (entry.message as SDKUserMessage["message"]).content;
    const blocks =
      typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    let input: TranscriptBlock[] | undefined;
    for (const [index, block] of blocks.entries()) {
      if (block.type === "tool_result") {
        input = undefined;
        const name = toolNames.get(block.tool_use_id);
        entries.push({
          id: `${entry.uuid}/${block.tool_use_id}`,
          ...time,
          role: "toolResult",
          toolCallId: block.tool_use_id,
          ...(name ? { toolName: name } : {}),
          outcome: block.is_error ? "failed" : "succeeded",
          content: claudeContent(block.content),
        });
      } else {
        if (!input) {
          input = [];
          entries.push({
            id: index ? `${entry.uuid}#${index}` : entry.uuid,
            ...time,
            role: "user",
            content: input,
          });
        }
        input.push(...claudeContent([block]));
      }
    }
  }
  return entries;
}
