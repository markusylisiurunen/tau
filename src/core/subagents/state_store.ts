import type { SessionProtocolPendingUserMessage } from "../../protocol/session_protocol.js";
import type { AgentState } from "../agent/agent_runtime.js";
import type { AgentEvent } from "../agent/events.js";
import { applyMemoryEvent } from "../agent/memory.js";
import { Transcript } from "../session/transcript.js";
import type { SubagentEvent } from "./types.js";

/** A hosted session projects these reads from its committed event log. */
export interface SubagentStateStore {
  transcript(id: string): Transcript;
  read(id: string): AgentState | undefined;
  pending(id: string): readonly SessionProtocolPendingUserMessage[];
  admitFork<T>(operation: () => Promise<T>): Promise<T>;
  recover(id: string): Promise<void>;
  observe?(event: SubagentEvent): void;
  observeMain?(id: string, event: AgentEvent): void;
}

export function createMemorySubagentStateStore(): SubagentStateStore {
  const states = new Map<string, AgentState>();
  const transcripts = new Map<string, Transcript>();
  const inputs = new Map<string, SessionProtocolPendingUserMessage[]>();
  function transcript(id: string) {
    let log = transcripts.get(id);
    if (!log) {
      log = new Transcript();
      transcripts.set(id, log);
    }
    return log;
  }
  function record(id: string, event: AgentEvent) {
    transcript(id).observeTool(event);
    if (!("revision" in event)) return;
    const state = applyMemoryEvent(id, states.get(id), event);
    states.set(id, state);
    transcript(id).update(
      state.historyEntries,
      event.type === "compaction_end" ? event.result.through : undefined,
    );
    if (event.type === "user_message")
      inputs.set(
        id,
        (inputs.get(id) ?? []).filter((input) => input.id !== event.historyEntryId),
      );
  }
  return {
    transcript,
    read: (id) => states.get(id),
    pending: (id) => inputs.get(id) ?? [],
    admitFork: (operation) => operation(),
    recover: async () => {},
    observeMain: record,
    observe(event) {
      const { id } = event.state;
      if (event.type === "subagent_event") record(id, event.event);
      if (event.type === "subagent_forked") {
        const source = states.get(event.sourceId)!;
        const { modelContextKey } = event;
        states.set(id, {
          ...source,
          agentId: id,
          modelContextKey,
          ...(source.usageCheckpoint && {
            usageCheckpoint: { ...source.usageCheckpoint, modelContextKey },
          }),
        });
        transcripts.set(id, transcript(event.sourceId).fork());
      }
      if (event.type === "subagent_spawned" && event.config.runtime === "native") {
        states.set(id, {
          agentId: id,
          revision: 0,
          modelContextKey: event.config.modelContextKey,
          historyEntries: [],
        });
        inputs.set(id, event.state.pendingInput ?? []);
      }
      if (
        (event.type === "subagent_updated" || event.type === "subagent_run_started") &&
        event.input
      ) {
        const pending = inputs.get(id) ?? [];
        inputs.set(
          id,
          [...pending, event.input].sort(
            (a, b) => Number(a.mode === "queue") - Number(b.mode === "queue"),
          ),
        );
      }
      if ("recordedInput" in event && event.recordedInput)
        inputs.set(
          id,
          (inputs.get(id) ?? []).filter((input) => input.id !== event.recordedInput),
        );
      if (event.type === "subagent_interrupt_requested")
        inputs.set(
          id,
          (inputs.get(id) ?? []).filter((input) => !event.cancelled.includes(input.id)),
        );
    },
  };
}
