import type { AgentEvent } from "../agent/events.js";
import type { UsageLogEntry } from "../usage/logs.js";
import type { SubagentActivity } from "./types.js";

export type SubagentRuntimeEvent =
  | { type: "native_event"; event: AgentEvent }
  | { type: "activity"; activity: SubagentActivity }
  | { type: "external_session"; id: string }
  | {
      type: "usage";
      entry: Omit<UsageLogEntry, "sessionId" | "agent">;
      contextTokens: number;
      contextWindow: number;
    };
