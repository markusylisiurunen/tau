import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { extractUserText } from "../../core/utils/messages.js";
import type { ChatMessageModel } from "../ui/chat_message_model.js";

export function buildHistoryMessageModel(message: Message): ChatMessageModel | undefined {
  if (message.role === "user") {
    const text = extractUserText(message);
    return text.trim() ? { type: "user", text } : undefined;
  }

  if (message.role === "assistant") {
    return { type: "assistant", message };
  }

  if (message.role !== "toolResult") {
    return undefined;
  }

  return {
    type: "transcript_notice",
    title: formatToolResultNotice(message),
    tone: "default",
  };
}

function formatToolResultNotice(toolResult: ToolResultMessage): string {
  const status = toolResult.isError ? "error" : "ok";
  const icon = toolResult.isError ? "✗" : "✓";
  return `${icon} ${toolResult.toolName} (${status})`;
}
