import type { JsonValue } from "@earendil-works/pi-ai";
import type { TranscriptBlock, TranscriptEntry } from "../session/transcript_query.js";
import type { AcpUpdate } from "./antigravity_acp_client.js";
import {
  boundedExternalContent,
  EXTERNAL_CONTENT_TOO_LARGE,
  fitsExternalContent,
} from "./external_transcript.js";

function acpContentBlock(raw: unknown): TranscriptBlock {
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

export function acpContentBlocks(raw: unknown): TranscriptBlock[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.map(acpContentBlock);
  return [acpContentBlock(raw)];
}

export function acpTextFromContent(raw: unknown): string {
  return acpContentBlocks(raw)
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
}

function extractExplicitContentBlocks(update: AcpUpdate): TranscriptBlock[] | undefined {
  if (!Array.isArray(update.content)) return undefined;
  const blocks: TranscriptBlock[] = [];
  for (const item of update.content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, JsonValue>;
    if (entry.type === "content" && entry.content !== undefined) {
      blocks.push(acpContentBlock(entry.content));
    } else if (entry.type === "diff") {
      blocks.push({
        type: "json",
        value: {
          path: entry.path ?? null,
          oldText: entry.oldText ?? null,
          newText: entry.newText ?? null,
        },
      });
    } else {
      blocks.push(acpContentBlock(entry));
    }
  }
  return blocks;
}

export type AccumulatedToolCall = {
  callId: string;
  name?: string;
  subject: string;
  argumentsValue: JsonValue | undefined;
  contentBlocks?: TranscriptBlock[];
  rawOutputBlocks?: TranscriptBlock[];
  status?: string;
};

export class ToolCallAccumulator {
  private readonly calls = new Map<string, AccumulatedToolCall>();

  apply(update: AcpUpdate): AccumulatedToolCall | undefined {
    const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!callId) return undefined;
    const existing = this.calls.get(callId);
    const name = typeof update.name === "string" && update.name ? update.name : existing?.name;
    const subject =
      typeof update.title === "string" && update.title
        ? update.title
        : (existing?.subject ?? name ?? "tool");
    const call: AccumulatedToolCall = existing ?? { callId, subject, argumentsValue: null };
    call.name = name;
    call.subject = subject.slice(0, 1024);
    const input = update.rawInput !== undefined ? update.rawInput : update.args;
    if (input !== undefined) call.argumentsValue = fitsExternalContent(input) ? input : undefined;
    const contentBlocks = extractExplicitContentBlocks(update);
    if (contentBlocks !== undefined) {
      call.contentBlocks = boundedExternalContent(contentBlocks);
    }
    if (update.rawOutput !== undefined && update.rawOutput !== null) {
      call.rawOutputBlocks =
        typeof update.rawOutput === "string"
          ? boundedExternalContent([{ type: "text", text: update.rawOutput }])
          : boundedExternalContent([{ type: "json", value: update.rawOutput }]);
    }
    if (typeof update.status === "string") {
      call.status = update.status;
    }
    this.calls.set(callId, call);
    return call;
  }

  resolveOutput(call: AccumulatedToolCall): TranscriptBlock[] {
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

export function createAcpTranscript(replyOnly: boolean) {
  const entries: TranscriptEntry[] = [];
  const calls = new ToolCallAccumulator();
  const callEntries = new Map<string, TranscriptEntry>();
  const results = new Map<string, Extract<TranscriptEntry, { role: "toolResult" }>>();
  let message: { id?: string; entry: TranscriptEntry; oversized: boolean } | undefined;
  let sequence = 0;

  function push(update: AcpUpdate): void {
    const kind = update.sessionUpdate;
    if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
      const role = kind === "user_message_chunk" ? "user" : "assistant";
      const id = typeof update.messageId === "string" ? update.messageId : undefined;
      if (!message || message.entry.role !== role || message.id !== id) {
        if (replyOnly) entries.length = 0;
        // ACP IDs can be missing or resume after an intervening tool call.
        const entry: TranscriptEntry = {
          id: `${role}:${++sequence}${id ? `:${id}` : ""}`,
          role,
          content: [],
        };
        message = { id, entry, oversized: false };
        entries.push(entry);
      }
      if (message.oversized) return;
      const content = message.entry.content;
      mergeContentBlocks(content, acpContentBlocks(update.content));
      if (!fitsExternalContent(content)) {
        message.oversized = true;
        message.entry.content = [{ type: "unavailable", reason: EXTERNAL_CONTENT_TOO_LARGE }];
      }
      return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    message = undefined;
    if (replyOnly) {
      entries.length = 0;
      return;
    }
    const call = calls.apply(update);
    if (!call) return;
    const { callId, name, argumentsValue, status } = call;
    let assistant = callEntries.get(callId);
    if (!assistant) {
      assistant = { id: `call:${callId}`, role: "assistant", content: [] };
      callEntries.set(callId, assistant);
      entries.push(assistant);
    }
    assistant.content = [
      {
        type: "toolCall",
        id: callId,
        ...(name ? { name } : {}),
        arguments: argumentsValue ?? null,
      },
    ];
    if (argumentsValue === undefined)
      assistant.content.push({ type: "unavailable", reason: EXTERNAL_CONTENT_TOO_LARGE });
    if (status !== "completed" && status !== "failed") return;
    const result = results.get(callId);
    const content = calls.resolveOutput(call);
    const outcome = status === "failed" ? "failed" : "succeeded";
    if (result) {
      if (name) result.toolName = name;
      result.outcome = outcome;
      result.content = content;
    } else {
      const entry: TranscriptEntry = {
        id: `result:${callId}`,
        role: "toolResult",
        toolCallId: callId,
        ...(name ? { toolName: name } : {}),
        outcome,
        content,
      };
      results.set(callId, entry);
      entries.push(entry);
    }
  }
  return { entries, push };
}

function mergeContentBlocks(target: TranscriptBlock[], incoming: TranscriptBlock[]): void {
  for (const block of incoming) {
    const last = target.at(-1);
    if (block.type === "text" && last?.type === "text") {
      last.text += block.text;
    } else {
      target.push(block);
    }
  }
}
