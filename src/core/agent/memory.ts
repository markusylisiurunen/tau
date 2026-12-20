import type { AgentState } from "./agent_runtime.js";
import type { AgentEvent, AgentEventSink } from "./events.js";

/** Ephemeral threads and standalone runtimes have no session log. */
export function applyMemoryEvent(
  agentId: string,
  previous: AgentState | undefined,
  event: Extract<AgentEvent, { revision: number }>,
): AgentState {
  const entries = previous?.historyEntries ?? [];
  let historyEntries: AgentState["historyEntries"];
  if (event.type === "compaction_end") {
    const boundary = entries.findIndex(({ id }) => id === event.result.through);
    if (boundary < 0) throw new Error("unknown compaction boundary");
    historyEntries = [structuredClone(event.result.summary), ...entries.slice(boundary + 1)];
  } else {
    historyEntries = [
      ...entries,
      {
        id: event.historyEntryId,
        message: structuredClone(event.message),
        ...(event.type === "tool_recovery"
          ? { recoveredResults: structuredClone(event.toolResults) }
          : {}),
      },
    ];
  }
  return {
    agentId,
    historyEntries,
    revision: event.revision,
    modelContextKey: event.modelContextKey,
    ...(event.usageCheckpoint ? { usageCheckpoint: { ...event.usageCheckpoint } } : {}),
  };
}

export function memoryConversation(agentId: string, sink: AgentEventSink, initial?: AgentState) {
  let state = structuredClone(initial);
  return {
    read: () => state,
    async emit(event: AgentEvent) {
      const previous = state;
      if ("revision" in event) state = applyMemoryEvent(agentId, previous, event);
      try {
        await sink(event);
      } catch (error) {
        state = previous;
        throw error;
      }
    },
  };
}
