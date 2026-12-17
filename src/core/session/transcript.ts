import type { Message } from "@earendil-works/pi-ai";
import type { HistoryEntry } from "../agent/agent_runtime.js";
import { stripTauUserMetadataFromMessage } from "../utils/user_metadata.js";

export type TranscriptItem = {
  id: string;
  epoch: number;
  role: Message["role"];
  load: () => Promise<Message>;
};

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

/** Logical order, independent of append order. The first call of an epoch may already
 * have its input committed when the handoff is appended. */
export class Transcript {
  readonly items: TranscriptItem[] = [];
  readonly positions = new Map<string, number>();
  epoch = 1;
  incomplete = false;
  private start = 0;

  add(item: TranscriptItem): void {
    if (this.positions.has(item.id)) throw new Error(`duplicate transcript entry: ${item.id}`);
    this.positions.set(item.id, this.items.length);
    this.items.push(item);
  }

  update(entries: readonly HistoryEntry[], through?: string): void {
    this.prepare(entries, through)();
  }

  /** Validate the transition now, publish its offsets only once the write is synced. */
  prepare(
    entries: readonly HistoryEntry[],
    through?: string,
    source?: { ids: ReadonlySet<string>; load: (id: string) => Promise<Message> },
  ): () => void {
    const visible = entries.filter(
      ({ message }) =>
        message.role !== "assistant" ||
        (message.stopReason !== "error" && message.stopReason !== "aborted"),
    );
    const boundary = through === undefined ? undefined : this.positions.get(through);
    if (through !== undefined && (boundary === undefined || boundary < this.start))
      throw new Error("unknown handoff boundary");
    const start = boundary === undefined ? this.start : boundary + 1;
    const epoch = this.epoch + (through === undefined ? 0 : 1);
    let common = 0;
    if (through === undefined && source) {
      while (
        common < visible.length &&
        this.items[start + common]?.id === visible[common]!.id &&
        !source?.ids.has(visible[common]!.id)
      )
        common++;
    }
    const ids = new Set<string>();
    const additions = visible.slice(common).map(({ id, message }) => {
      const at = this.positions.get(id);
      if ((at !== undefined && at < start + common) || ids.has(id))
        throw new Error(`duplicate transcript entry: ${id}`);
      ids.add(id);
      const old = at === undefined ? undefined : this.items[at];
      const load = !source
        ? async () => message
        : source.ids.has(id)
          ? bindLoad(source.load, id)
          : old?.load;
      if (!load) throw new Error(`missing transcript record: ${id}`);
      return { id, epoch, role: message.role, load };
    });
    return () => {
      this.epoch = epoch;
      this.start = start;
      while (this.items.length > start + common) this.positions.delete(this.items.pop()!.id);
      for (const item of additions) this.add(item);
    };
  }

  restorePast(item: TranscriptItem): void {
    this.add(item);
    this.start = this.items.length;
    this.epoch = item.epoch + 1;
  }
}

function bindLoad(load: (id: string) => Promise<Message>, id: string) {
  return () => load(id);
}
