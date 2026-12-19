import type { JsonValue } from "@earendil-works/pi-ai";
import { AgentRequestError } from "../subagents/errors.js";

export type TranscriptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "json"; value: JsonValue }
  | { type: "unavailable"; reason: string }
  | { type: "toolCall"; id: string; name?: string; arguments: JsonValue };

type TranscriptMetadata = { id: string; timestamp?: number; epoch?: number } & (
  | { role: "user" }
  | { role: "system" }
  | { role: "assistant"; stopReason?: string }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName?: string;
      outcome: "succeeded" | "failed" | "blocked" | "cancelled";
      cancellation?: "notStarted" | "mayHaveRun";
    }
);

export type TranscriptEntry = TranscriptMetadata & { content: TranscriptBlock[] };
type PageEntry = TranscriptEntry | (TranscriptMetadata & { truncated: true; preview: string });

export type TranscriptOptions = {
  before?: string;
  after?: string;
  roles?: TranscriptEntry["role"][];
  toolName?: string;
  limit?: number;
};

export type TranscriptRequest =
  | { type: "read"; options: TranscriptOptions }
  | { type: "get"; id: string }
  | { type: "readContent"; id: string }
  | { type: "readText"; id: string }
  | { type: "reply" };

export type TranscriptAnswers = {
  read: { entries: PageEntry[]; hasEarlier: boolean; hasLater: boolean };
  get: TranscriptEntry;
  readContent: TranscriptBlock[];
  readText: string;
  reply: string | undefined;
};

function position(entries: readonly TranscriptEntry[], id: string): number {
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0)
    throw new AgentRequestError("unknown_entry", "No such entry in this conversation.");
  return index;
}

function preview(block: TranscriptBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "image":
      return `[${block.mimeType}]`;
    case "json":
      return JSON.stringify(block.value);
    case "unavailable":
      return `[${block.reason}]`;
    case "toolCall":
      return `${block.name ?? "tool"}(${JSON.stringify(block.arguments)})`;
  }
}

function pageEntry(entry: TranscriptEntry): PageEntry {
  if (Buffer.byteLength(JSON.stringify(entry)) <= 4096) return entry;
  const { content, ...metadata } = entry;
  return {
    ...metadata,
    truncated: true,
    preview: content.map(preview).join("\n").slice(0, 1024).toWellFormed(),
  };
}

function matchesTool(entry: TranscriptEntry, toolName: string): boolean {
  if (entry.role === "toolResult") return entry.toolName === toolName;
  return (
    entry.role === "assistant" &&
    entry.content.some((block) => block.type === "toolCall" && block.name === toolName)
  );
}

function readPage(
  entries: readonly TranscriptEntry[],
  options: TranscriptOptions,
): TranscriptAnswers["read"] {
  const { before, after, roles, toolName, limit = 20 } = options;
  const anchor = before ?? after;
  const boundary =
    anchor === undefined ? entries.length : position(entries, anchor) + (after ? 1 : 0);
  const matches: TranscriptEntry[] = [];
  let split = 0;
  for (const [index, entry] of entries.entries()) {
    if (roles && !roles.includes(entry.role)) continue;
    if (toolName && !matchesTool(entry, toolName)) continue;
    matches.push(entry);
    if (index < boundary) split++;
  }
  const start = after ? split : Math.max(0, split - limit);
  const end = after ? Math.min(matches.length, split + limit) : split;
  return {
    entries: matches.slice(start, end).map(pageEntry),
    hasEarlier: start > 0,
    hasLater: end < matches.length,
  };
}

function textOf(entry: TranscriptEntry): string {
  return entry.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function latestReply(entries: readonly TranscriptEntry[]): string | undefined {
  const last = entries.at(-1);
  if (
    last?.role !== "assistant" ||
    last.stopReason === "error" ||
    last.stopReason === "aborted" ||
    last.stopReason === "toolUse" ||
    last.content.at(-1)?.type === "toolCall"
  )
    return undefined;
  if (last.content.some((block) => block.type === "unavailable"))
    throw new AgentRequestError("expired_content", "The full reply is unavailable.");
  return textOf(last) || undefined;
}

export function answerTranscriptRequest<R extends TranscriptRequest>(
  entries: readonly TranscriptEntry[],
  request: R,
): TranscriptAnswers[R["type"]];
export function answerTranscriptRequest(
  entries: readonly TranscriptEntry[],
  request: TranscriptRequest,
): TranscriptAnswers[TranscriptRequest["type"]] {
  if (request.type === "read") return readPage(entries, request.options);
  if (request.type === "reply") return latestReply(entries);
  const entry = entries[position(entries, request.id)]!;
  if (request.type === "get") return entry;
  if (request.type === "readContent") return entry.content;
  return textOf(entry);
}
