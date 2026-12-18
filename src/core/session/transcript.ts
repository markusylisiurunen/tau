import type { Message } from "@earendil-works/pi-ai";
import type { HistoryEntry } from "../agent/agent_runtime.js";
import { stripTauUserMetadataFromMessage } from "../utils/user_metadata.js";

export type TranscriptItem = HistoryEntry & { epoch: number };

export function transcriptMessage(message: Message) {
  const projected = stripTauUserMetadataFromMessage(message);
  const { role, timestamp } = projected;
  if (projected.role === "assistant") {
    const blocks = [];
    for (const block of projected.content) {
      if (block.type === "text") blocks.push({ type: block.type, text: block.text });
      if (block.type === "toolCall")
        blocks.push({
          type: block.type,
          id: block.id,
          name: block.name,
          arguments: block.arguments,
        });
    }
    return { role, timestamp, content: blocks };
  }
  const content =
    typeof projected.content === "string"
      ? projected.content
      : projected.content.map((block) =>
          block.type === "text"
            ? { type: block.type, text: block.text }
            : { type: block.type, mimeType: block.mimeType, data: block.data },
        );
  if (projected.role === "toolResult") {
    const { toolCallId, toolName, isError } = projected;
    return { role, timestamp, content, toolCallId, toolName, isError };
  }
  return { role, timestamp, content };
}

/** Compaction replaces the active window but keeps the covered prefix addressable by ID. */
export class Transcript {
  readonly items: TranscriptItem[] = [];
  readonly positions = new Map<string, number>();
  epoch = 1;
  incomplete = false;
  private start = 0;

  fork(): Transcript {
    const copy = new Transcript();
    copy.epoch = this.epoch;
    copy.incomplete = this.incomplete;
    copy.start = this.start;
    for (const item of this.items) copy.add(item);
    return copy;
  }

  add(item: TranscriptItem): void {
    if (this.positions.has(item.id)) throw new Error(`duplicate transcript entry: ${item.id}`);
    this.positions.set(item.id, this.items.length);
    this.items.push(item);
  }

  update(entries: readonly HistoryEntry[], through?: string): void {
    if (through !== undefined) {
      const boundary = this.positions.get(through);
      if (boundary === undefined || boundary < this.start)
        throw new Error("unknown handoff boundary");
      this.start = boundary + 1;
      this.epoch++;
    }
    while (this.items.length > this.start) this.positions.delete(this.items.pop()!.id);
    for (const { id, message } of entries) {
      if (
        message.role === "assistant" &&
        (message.stopReason === "error" || message.stopReason === "aborted")
      )
        continue;
      this.add({ id, message, epoch: this.epoch });
    }
  }
}
