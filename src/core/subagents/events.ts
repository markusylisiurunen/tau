import { z } from "zod";
import type { AgentState } from "../agent/agent_runtime.js";
import type { UsageLogEntry } from "../usage/logs.js";
import type { SubagentActivity } from "./types.js";

export const contentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("json"), value: z.json() }),
  z.object({ type: z.literal("image"), mimeType: z.string(), data: z.string() }),
  z.object({ type: z.literal("unavailable"), reason: z.string() }),
]);
export type ContentBlock = z.infer<typeof contentBlockSchema>;

/** One item of a worker's conversation, keyed by its message and, for tools, its call. */
export const traceItemSchema = z.discriminatedUnion("kind", [
  z.object({ key: z.string(), kind: z.literal("input"), content: z.array(contentBlockSchema) }),
  z.object({ key: z.string(), kind: z.literal("assistant"), content: z.array(contentBlockSchema) }),
  z.object({
    key: z.string(),
    kind: z.literal("tool_call"),
    callId: z.string(),
    toolName: z.string(),
    arguments: z.array(contentBlockSchema),
  }),
  z.object({
    key: z.string(),
    kind: z.literal("tool_result"),
    callId: z.string(),
    toolName: z.string(),
    outcome: z.enum(["succeeded", "failed"]),
    content: z.array(contentBlockSchema),
  }),
]);
export type TraceItem = z.infer<typeof traceItemSchema>;

export type SubagentRuntimeEvent =
  | { type: "activity"; activity: SubagentActivity }
  | { type: "claude_code_session"; id: string }
  | { type: "antigravity_session"; id: string }
  | { type: "native_state"; state: AgentState }
  | {
      type: "usage";
      entry: Omit<UsageLogEntry, "sessionId" | "agent">;
      contextTokens: number;
      contextWindow: number;
    };
