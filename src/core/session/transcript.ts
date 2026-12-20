import type { Message } from "@earendil-works/pi-ai";
import type { SessionProtocolToolRun } from "../../protocol/session_protocol.js";
import type { HistoryEntry } from "../agent/agent_runtime.js";
import type { AgentEvent } from "../agent/events.js";
import type { LocatedEntry, TranscriptBlock } from "./transcript_query.js";

export type TranscriptItem = HistoryEntry & { epoch: number };

type ToolStatus = {
  status: SessionProtocolToolRun["status"];
  cancellation?: "notStarted" | "mayHaveRun";
};

export function isModelMessage(message: Message): boolean {
  return (
    message.role !== "assistant" ||
    (message.stopReason !== "error" && message.stopReason !== "aborted")
  );
}

/** Compaction replaces the active window but keeps the covered prefix addressable by ID. */
export class Transcript {
  readonly items: TranscriptItem[] = [];
  readonly positions = new Map<string, number>();
  private readonly tools = new Map<string, ToolStatus>();
  private epoch = 1;
  private start = 0;

  static fromWindows(
    windows: Iterable<readonly HistoryEntry[]>,
    tools: Record<string, ToolStatus>,
  ): Transcript {
    const transcript = new Transcript();
    for (const [id, tool] of Object.entries(tools)) transcript.tools.set(id, tool);
    let epoch = 0;
    for (const entries of windows) {
      transcript.epoch = ++epoch;
      transcript.start = transcript.items.length;
      transcript.update(entries);
    }
    return transcript;
  }

  fork(): Transcript {
    const copy = new Transcript();
    copy.epoch = this.epoch;
    copy.start = this.start;
    for (const [id, tool] of this.tools) copy.tools.set(id, tool);
    for (const item of this.items) copy.add(item);
    return copy;
  }

  /** Memory-only agents have no session snapshot to supply tool outcomes. */
  observeTool(event: AgentEvent): void {
    const run =
      event.type === "tool_call_admitted"
        ? event.blocked
        : event.type === "tool_result_buffered" || event.type === "tool_result"
          ? event
          : undefined;
    if (run)
      this.tools.set(run.message.toolCallId, {
        status: run.outcome,
        ...(run.outcome === "cancelled" ? { cancellation: run.cancellation } : {}),
      });
  }

  entries(): LocatedEntry[] {
    const totals = new Map<number, number>();
    for (const { epoch } of this.items) totals.set(epoch, (totals.get(epoch) ?? 0) + 1);
    let index = 0;
    return this.items.map(({ id, epoch, message }, i): LocatedEntry => {
      if (this.items[i - 1]?.epoch !== epoch) index = 0;
      index++;
      const { role, timestamp } = message;
      const content: TranscriptBlock[] = [];
      const base = { id, epoch, index, total: totals.get(epoch)!, timestamp, content };
      if (typeof message.content === "string")
        content.push({ type: "text", text: message.content });
      else {
        for (const block of message.content) {
          switch (block.type) {
            case "text":
              content.push({ type: block.type, text: block.text });
              break;
            case "image":
              content.push({ type: block.type, mimeType: block.mimeType, data: block.data });
              break;
            case "toolCall":
              content.push({
                type: block.type,
                id: block.id,
                name: block.name,
                arguments: block.arguments,
              });
              break;
          }
        }
      }
      if (role === "assistant") return { ...base, role, stopReason: message.stopReason };
      if (role !== "toolResult") return { ...base, role };
      const { toolCallId, toolName } = message;
      const tool = this.tools.get(toolCallId);
      if (
        !tool ||
        tool.status === "streaming" ||
        tool.status === "queued" ||
        tool.status === "running"
      )
        throw new Error(`missing tool outcome for '${toolCallId}'`);
      return {
        ...base,
        role,
        toolCallId,
        toolName,
        outcome: tool.status,
        ...(tool.cancellation ? { cancellation: tool.cancellation } : {}),
      };
    });
  }

  private add(item: TranscriptItem): void {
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
    for (const { id, message, recoveredResults } of entries) {
      if (recoveredResults) {
        for (const result of recoveredResults)
          this.add({ id: `${id}/${result.toolCallId}`, message: result, epoch: this.epoch });
      }
      this.add({ id, message, epoch: this.epoch });
    }
  }
}
