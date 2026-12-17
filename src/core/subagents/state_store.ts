import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentState } from "../agent/agent_runtime.js";
import { Transcript } from "../session/transcript.js";

/** Native conversations scoped to one leased session. */
export interface SubagentStateStore {
  transcript(id: string): Transcript;
  admit(agentId: string, messageId: string, call: ToolCall): Promise<void>;
  bufferResult(agentId: string, messageId: string, message: ToolResultMessage): Promise<void>;
  read(id: string): Promise<AgentState | undefined>;
  save(id: string, state: AgentState, through?: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export function createMemorySubagentStateStore(): SubagentStateStore {
  const states = new Map<string, AgentState>();
  const transcripts = new Map<string, Transcript>();
  function transcript(id: string) {
    let log = transcripts.get(id);
    if (!log) {
      log = new Transcript();
      transcripts.set(id, log);
    }
    return log;
  }
  return {
    transcript,
    async admit() {},
    async bufferResult() {},
    read: async (id) => structuredClone(states.get(id)),
    save: async (id, state, through) => {
      states.set(id, structuredClone(state));
      transcript(id).update(state.historyEntries, through);
    },
    remove: async (id) => {
      states.delete(id);
      transcripts.delete(id);
    },
  };
}

export class InvalidSubagentStateError extends Error {}
