import type { AcpUpdate } from "./antigravity_acp_client.js";
import type { ContentBlock, TraceItem } from "./events.js";
import { boundedHistoryValue, boundedTraceBlocks } from "./trace.js";

function acpContentBlock(raw: unknown): ContentBlock {
  if (typeof raw === "string") return { type: "text", text: raw };
  if (!raw || typeof raw !== "object")
    return { type: "unavailable", reason: "Unsupported content" };
  const record = raw as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string")
    return { type: "text", text: record.text };
  if (
    record.type === "image" &&
    typeof record.data === "string" &&
    typeof record.mimeType === "string"
  )
    return { type: "image", data: record.data, mimeType: record.mimeType };
  return {
    type: "unavailable",
    reason: `Unsupported content block: ${String(record.type ?? "unknown")}`,
  };
}

export function acpContentBlocks(raw: unknown): ContentBlock[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.map(acpContentBlock);
  return [acpContentBlock(raw)];
}

export function acpTextFromContent(raw: unknown): string {
  return acpContentBlocks(raw)
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
}

function extractExplicitContentBlocks(update: AcpUpdate): ContentBlock[] | undefined {
  if (!Array.isArray(update.content)) return undefined;
  const blocks: ContentBlock[] = [];
  for (const item of update.content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "content" && entry.content !== undefined) {
      blocks.push(acpContentBlock(entry.content));
    } else if (entry.type === "diff") {
      blocks.push({
        type: "json",
        value: JSON.parse(
          JSON.stringify({
            path: entry.path ?? null,
            oldText: entry.oldText ?? null,
            newText: entry.newText ?? null,
          }),
        ),
      });
    } else if (entry.type === "text" && typeof entry.text === "string") {
      blocks.push({ type: "text", text: entry.text });
    }
  }
  return blocks;
}

type JsonValue = Extract<ContentBlock, { type: "json" }>["value"];

export type AccumulatedToolCall = {
  callId: string;
  name: string;
  subject: string;
  argumentsValue: JsonValue;
  contentBlocks?: ContentBlock[];
  rawOutputBlocks?: ContentBlock[];
  status?: string;
};

export class ToolCallAccumulator {
  private readonly calls = new Map<string, AccumulatedToolCall>();

  apply(update: AcpUpdate): AccumulatedToolCall | undefined {
    const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!callId) return undefined;
    const existing = this.calls.get(callId);
    const name =
      typeof update.name === "string" && update.name ? update.name : (existing?.name ?? "tool");
    const subject =
      typeof update.title === "string" && update.title ? update.title : (existing?.subject ?? name);
    const call: AccumulatedToolCall = existing ?? {
      callId,
      name: name.slice(0, 256),
      subject: subject.slice(0, 1024),
      argumentsValue: null,
    };
    call.name = name.slice(0, 256);
    call.subject = subject.slice(0, 1024);
    if (update.rawInput !== undefined) {
      call.argumentsValue = boundedHistoryValue(
        JSON.parse(JSON.stringify(update.rawInput)) as JsonValue,
      ) as JsonValue;
    } else if (update.args !== undefined) {
      call.argumentsValue = boundedHistoryValue(
        JSON.parse(JSON.stringify(update.args)) as JsonValue,
      ) as JsonValue;
    }
    const contentBlocks = extractExplicitContentBlocks(update);
    if (contentBlocks !== undefined) {
      call.contentBlocks = contentBlocks.length > 0 ? boundedTraceBlocks(contentBlocks) : [];
    }
    if (update.rawOutput !== undefined && update.rawOutput !== null) {
      call.rawOutputBlocks =
        typeof update.rawOutput === "string"
          ? boundedTraceBlocks([{ type: "text", text: update.rawOutput }])
          : boundedTraceBlocks([
              { type: "json", value: JSON.parse(JSON.stringify(update.rawOutput)) },
            ]);
    }
    if (typeof update.status === "string") {
      call.status = update.status;
    }
    this.calls.set(callId, call);
    return call;
  }

  resolveOutput(call: AccumulatedToolCall): ContentBlock[] {
    if (call.contentBlocks && call.contentBlocks.length > 0) return call.contentBlocks;
    if (call.rawOutputBlocks && call.rawOutputBlocks.length > 0) return call.rawOutputBlocks;
    return [];
  }

  releasePayload(callId: string): void {
    const call = this.calls.get(callId);
    if (!call) return;
    call.argumentsValue = null;
    call.contentBlocks = undefined;
    call.rawOutputBlocks = undefined;
  }

  values(): IterableIterator<AccumulatedToolCall> {
    return this.calls.values();
  }
}

export function antigravityTraceItems(
  updates: readonly AcpUpdate[],
  options?: { replyOnly?: boolean },
): TraceItem[] {
  const builder = createReplayTraceBuilder(options);
  for (const update of updates) builder.push(update);
  return builder.finish();
}

export function createReplayTraceBuilder(options?: { replyOnly?: boolean }) {
  const replyOnly = options?.replyOnly === true;
  const items: TraceItem[] = [];
  const toolCalls = new ToolCallAccumulator();
  const toolCallItems = new Map<string, Extract<TraceItem, { kind: "tool_call" }>>();
  const toolResultKeys = new Set<string>();
  let userMessageId: string | undefined;
  let assistantMessageId: string | undefined;
  let seq = 0;

  const boundTail = () => {
    const last = items.at(-1);
    if (!last) return;
    if ("content" in last) last.content = boundedTraceBlocks(last.content);
    else last.arguments = boundedTraceBlocks(last.arguments);
  };

  const replaceWithSingle = (item: TraceItem) => {
    items.length = 0;
    items.push(item);
  };

  return {
    push(update: AcpUpdate): void {
      const kind = update.sessionUpdate;
      if (kind === "user_message_chunk") {
        assistantMessageId = undefined;
        const blocks = acpContentBlocks(update.content);
        if (!blocks.length) return;
        const messageId =
          typeof update.messageId === "string" && update.messageId ? update.messageId : undefined;
        if (replyOnly) {
          userMessageId = messageId;
          replaceWithSingle({ key: `input:${++seq}`, kind: "input", content: [] });
          return;
        }
        const last = items.at(-1);
        if (
          last?.kind === "input" &&
          ((messageId && userMessageId === messageId) || (!messageId && !userMessageId))
        ) {
          last.content = boundedTraceBlocks([...last.content, ...blocks]);
        } else {
          boundTail();
          items.push({
            key: messageId ? `input:${messageId}` : `input:${++seq}`,
            kind: "input",
            content: boundedTraceBlocks(blocks),
          });
        }
        userMessageId = messageId;
        return;
      }
      if (kind === "agent_message_chunk") {
        userMessageId = undefined;
        const blocks = acpContentBlocks(update.content);
        if (!blocks.length) return;
        const messageId =
          typeof update.messageId === "string" && update.messageId ? update.messageId : undefined;
        const last = items.at(-1);
        if (
          last?.kind === "assistant" &&
          ((messageId && assistantMessageId === messageId) || (!messageId && !assistantMessageId))
        ) {
          mergeContentBlocks(last.content, blocks);
          last.content = boundedTraceBlocks(last.content);
        } else {
          boundTail();
          const item: TraceItem = {
            key: messageId ? `assistant:${messageId}` : `assistant:${++seq}`,
            kind: "assistant",
            content: boundedTraceBlocks(blocks),
          };
          if (replyOnly) replaceWithSingle(item);
          else items.push(item);
        }
        assistantMessageId = messageId;
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        userMessageId = undefined;
        assistantMessageId = undefined;
        const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
        if (!callId) return;
        if (replyOnly) {
          replaceWithSingle({
            key: `call:${callId}`,
            kind: "tool_call",
            callId,
            toolName: typeof update.name === "string" && update.name ? update.name : "tool",
            arguments: [],
          });
          return;
        }
        const call = toolCalls.apply(update);
        if (!call) return;
        let callItem = toolCallItems.get(call.callId);
        const argsBlock = boundedTraceBlocks([{ type: "json", value: call.argumentsValue }]);
        if (!callItem) {
          boundTail();
          callItem = {
            key: `call:${call.callId}`,
            kind: "tool_call",
            callId: call.callId,
            toolName: call.name,
            arguments: argsBlock,
          };
          toolCallItems.set(call.callId, callItem);
          items.push(callItem);
        } else {
          callItem.toolName = call.name;
          callItem.arguments = argsBlock;
        }
        if (
          (call.status === "completed" || call.status === "failed") &&
          !toolResultKeys.has(call.callId)
        ) {
          toolResultKeys.add(call.callId);
          boundTail();
          items.push({
            key: `result:${call.callId}`,
            kind: "tool_result",
            callId: call.callId,
            toolName: call.name,
            outcome: call.status === "failed" ? "failed" : "succeeded",
            content: toolCalls.resolveOutput(call),
          });
          toolCalls.releasePayload(call.callId);
        }
      }
    },
    finish(): TraceItem[] {
      boundTail();
      return items;
    },
  };
}

function mergeContentBlocks(target: ContentBlock[], incoming: ContentBlock[]): void {
  for (const block of incoming) {
    const last = target.at(-1);
    if (block.type === "text" && last?.type === "text") {
      last.text += block.text;
    } else {
      target.push(block);
    }
  }
}
