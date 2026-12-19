import type { AssistantMessageEvent, ToolCall } from "@earendil-works/pi-ai";

export type AssistantPartialSnapshot = {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  hasTextStarted: boolean;
  hasAnyThinking: boolean;
};

export class MessageAccumulator {
  private readonly textBlocks = new Map<number, string>();
  private thinkingBlocks: string[] = [];
  private thinkingCurrent = "";
  private toolCalls: ToolCall[] = [];

  processEvent(event: AssistantMessageEvent): void {
    switch (event.type) {
      case "text_delta": {
        const previous = this.textBlocks.get(event.contentIndex) ?? "";
        this.textBlocks.set(event.contentIndex, previous + event.delta);
        return;
      }
      case "text_end": {
        this.textBlocks.set(event.contentIndex, event.content);
        return;
      }

      case "thinking_start": {
        this.thinkingCurrent = "";
        return;
      }

      case "thinking_delta": {
        this.thinkingCurrent += event.delta;
        return;
      }

      case "thinking_end": {
        const full = event.content?.trim() ? event.content : this.thinkingCurrent;
        if (full.trim()) {
          this.thinkingBlocks.push(full);
        }
        this.thinkingCurrent = "";
        return;
      }

      case "toolcall_end": {
        this.toolCalls.push(event.toolCall);
        return;
      }

      default:
        return;
    }
  }

  get snapshot(): AssistantPartialSnapshot {
    const text = [...this.textBlocks.values()].join("");
    const thinking = [...this.thinkingBlocks, this.thinkingCurrent]
      .filter((s) => s.trim())
      .join("\n\n");

    return {
      text,
      thinking,
      toolCalls: [...this.toolCalls],
      hasTextStarted: Boolean(text.trim()),
      hasAnyThinking: Boolean(thinking.trim()),
    };
  }
}
