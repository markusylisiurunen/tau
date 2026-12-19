import { allEntries, type SessionProtocolNativeAgent } from "../../protocol/session_protocol.js";
import { isModelMessage } from "../session/transcript.js";
import { extractAssistantText, extractUserText } from "./messages.js";
import { truncateForTokens } from "./truncate.js";

const MAX_SPEECH_TO_TEXT_CONTEXT_TURNS = 2;
const MAX_SPEECH_TO_TEXT_CONTEXT_MESSAGE_TOKENS = 4_096;

export type SpeechToTextContextMessage = {
  role: "user" | "assistant";
  text: string;
};

export type SpeechToTextContext = {
  messages: SpeechToTextContextMessage[];
};

export function collectSpeechToTextContext(agent: SessionProtocolNativeAgent): SpeechToTextContext {
  const entries = allEntries(agent);
  let turns = 0;
  let start = entries.length;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index]!.message.role !== "user") continue;
    start = index;
    if (++turns === MAX_SPEECH_TO_TEXT_CONTEXT_TURNS) break;
  }

  const messages: SpeechToTextContextMessage[] = [];
  for (const { message } of entries.slice(start)) {
    if (message.role === "user") {
      const text = truncateContextMessage(extractUserText(message));
      if (text) messages.push({ role: "user", text });
    } else if (
      message.role === "assistant" &&
      isModelMessage(message) &&
      !message.content.some((part) => part.type === "toolCall")
    ) {
      const text = truncateContextMessage(extractAssistantText(message));
      if (text) messages.push({ role: "assistant", text });
    }
  }
  return { messages };
}

export function formatSpeechToTextContext(context: SpeechToTextContext | undefined): string {
  const messages = context?.messages.filter((message) => message.text.trim()) ?? [];
  if (messages.length === 0) {
    return "";
  }

  return [
    "<speech-to-text-context>",
    ...messages.flatMap((message, index) => [
      `  <message index="${index + 1}" role="${message.role}">`,
      escapeXml(message.text.trim()),
      "  </message>",
    ]),
    "</speech-to-text-context>",
  ].join("\n");
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncateContextMessage(text: string): string {
  return truncateForTokens(text.trim(), {
    maxTokens: MAX_SPEECH_TO_TEXT_CONTEXT_MESSAGE_TOKENS,
    strategy: "middle",
  }).content.trim();
}
