import type { Message } from "@earendil-works/pi-ai";

const TAU_HIDDEN_SYSTEM_OPEN = "<system>";
const TAU_HIDDEN_SYSTEM_CLOSE = "</system>";

export function getTauUserDisplayText(text: string): string {
  return splitTauUserText(text).displayText;
}

export function isTauUserMessageHidden(message: Message): boolean {
  if (message.role !== "user") return false;
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((content) => content.type === "text")
          .map((content) => content.text)
          .join("\n\n");
  const split = splitTauUserText(text);
  return split.hiddenSystemMessages.length > 0 && !split.displayText.trim();
}

export function splitTauUserText(text: string) {
  const hiddenSystemMessages: string[] = [];
  let displayText = text;
  while (displayText.startsWith(TAU_HIDDEN_SYSTEM_OPEN)) {
    const end = displayText.indexOf(TAU_HIDDEN_SYSTEM_CLOSE, TAU_HIDDEN_SYSTEM_OPEN.length);
    if (end < 0) break;
    const blockEnd = end + TAU_HIDDEN_SYSTEM_CLOSE.length;
    if (displayText[blockEnd] !== "\n") break;
    hiddenSystemMessages.push(displayText.slice(TAU_HIDDEN_SYSTEM_OPEN.length, end));
    displayText = displayText.slice(blockEnd + 1);
  }
  return { hiddenSystemMessages, displayText };
}

export function formatTauHiddenSystemBlock(text: string): string {
  return `${TAU_HIDDEN_SYSTEM_OPEN}${text.replaceAll(TAU_HIDDEN_SYSTEM_CLOSE, "<\\/system>")}${TAU_HIDDEN_SYSTEM_CLOSE}\n`;
}

export function formatTauUserText(args: {
  text: string;
  hiddenSystemMessages: readonly string[];
}): string {
  const hidden = args.hiddenSystemMessages
    .filter((message) => message.length > 0)
    .map(formatTauHiddenSystemBlock)
    .join("");
  return hidden + args.text;
}
