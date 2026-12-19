import type { AssistantMessage, SystemMessage, UserMessage } from "@earendil-works/pi-ai";
import type { HistoryTextEntry } from "./types.js";

export function systemHistoryEntry(
  historyEntryId: string,
  message: SystemMessage,
): HistoryTextEntry {
  return {
    id: historyEntryId,
    sourceIds: [historyEntryId],
    type: "system",
    timestamp: message.timestamp,
    content:
      typeof message.content === "string"
        ? message.content
        : message.content.map((block) => block.text).join("\n"),
  };
}

export function userHistoryEntry(historyEntryId: string, message: UserMessage): HistoryTextEntry {
  return {
    id: historyEntryId,
    sourceIds: [historyEntryId],
    type: "user",
    timestamp: message.timestamp,
    content: structuredClone(message.content),
  };
}

export function assistantHistoryEntries(
  historyEntryId: string,
  message: AssistantMessage,
): HistoryTextEntry[] {
  return message.content.flatMap((content, contentIndex): HistoryTextEntry[] => {
    if (content.type !== "text" || content.text.length === 0) return [];
    return [
      {
        id: `${historyEntryId}:text:${contentIndex}`,
        sourceIds: [historyEntryId],
        type: "assistant",
        timestamp: message.timestamp,
        content: content.text,
      },
    ];
  });
}
