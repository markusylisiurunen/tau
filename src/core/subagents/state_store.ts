import type { AgentState } from "../agent/agent_runtime.js";

/** Saved conversations of a session's native subagents, scoped to the leased parent session. */
export interface SubagentStateStore {
  read(id: string): Promise<AgentState | undefined>;
  save(id: string, state: AgentState): Promise<void>;
  remove(id: string): Promise<void>;
}

export function createMemorySubagentStateStore(): SubagentStateStore {
  const states = new Map<string, AgentState>();
  return {
    read: async (id) => structuredClone(states.get(id)),
    save: async (id, state) => {
      states.set(id, structuredClone(state));
    },
    remove: async (id) => {
      states.delete(id);
    },
  };
}

export class InvalidSubagentStateError extends Error {}
