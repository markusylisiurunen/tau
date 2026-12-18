import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  SessionProtocolAgentRun,
  SessionProtocolAgentRunFailure,
  SessionProtocolIdleReason,
  SessionProtocolPendingUserMessage,
} from "../../protocol/session_protocol.js";
import type { AgentEvent } from "../agent/events.js";
import type { ToolCardLine, ToolCardWrap } from "../tools/presentation.js";
import type { Persona, PersonaSettings, ReasoningEffort } from "../types.js";
import type { AntigravityEffort, AntigravityModel } from "./antigravity_models.js";
import type { ClaudeCodeEffort, ClaudeCodeModel } from "./claude_code_models.js";

export type SubagentLaunchModel = (
  | { kind: "native"; model: Model<Api>; reasoning: ReasoningEffort }
  | { kind: "claude-code"; model: ClaudeCodeModel; reasoning: ClaudeCodeEffort }
  | { kind: "antigravity"; model: AntigravityModel; reasoning: AntigravityEffort }
) & { normalized: string };

export type SubagentStateSnapshot = SessionProtocolAgentRun;
export type SubagentUsageSnapshot = SessionProtocolAgentRun["usage"];
export type SubagentRunFailure = SessionProtocolAgentRunFailure;

export type SubagentCapacitySnapshot = {
  running: number;
  limit: number;
};

export type SubagentActivity =
  | {
      type: "assistant";
      text: string;
    }
  | {
      type: "tool";
      toolName: string;
      outcome: "succeeded" | "failed" | "blocked" | "cancelled";
      presentation: {
        action: string;
        operation?: string;
        subject: string;
        subjectWrap: ToolCardWrap;
        details: ToolCardLine[];
        metadata: string[];
      };
    }
  | {
      type: "notice";
      severity: "info" | "warn" | "error";
      title: string;
      content?: string[];
    };

export type SubagentEvent =
  | { type: "subagent_event"; state: SubagentStateSnapshot; event: AgentEvent }
  | { type: "subagent_spawned"; state: SubagentStateSnapshot; modelContextKey?: string }
  | {
      type: "subagent_run_started";
      state: SubagentStateSnapshot;
      input?: SessionProtocolPendingUserMessage;
    }
  | {
      type: "subagent_updated";
      state: SubagentStateSnapshot;
      input?: SessionProtocolPendingUserMessage;
    }
  | {
      type: "subagent_activity";
      state: SubagentStateSnapshot;
      activity: SubagentActivity;
    }
  | { type: "subagent_interrupt_requested"; state: SubagentStateSnapshot; cancelled: string[] }
  | { type: "subagent_finished"; state: SubagentStateSnapshot; reason: SessionProtocolIdleReason };

export type NativeSubagentConfig = {
  kind: "native";
  autoCompactThresholdTokens: number;
  systemPrompt: string;
  model: Model<Api>;
  settings: PersonaSettings;
  workingDirectory: string;
};

export type ClaudeCodeSubagentConfig = {
  kind: "claude-code";
  model: ClaudeCodeModel;
  relay: boolean;
  effort: ClaudeCodeEffort;
  workingDirectory: string;
};

export type AntigravitySubagentConfig = {
  kind: "antigravity";
  model: AntigravityModel;
  relay: boolean;
  effort: AntigravityEffort;
  workingDirectory: string;
};

export type SubagentRuntimeConfig =
  NativeSubagentConfig | ClaudeCodeSubagentConfig | AntigravitySubagentConfig;

export type ResolveSubagentPrompt = (options: { cwd: string; persona: Persona }) => Promise<string>;

export type SubagentConversationState = {
  id: string;
  parentId: string;
  depth: number;
  title: string;
  model: string;
  workingDirectory: string;
  /** Whether the main agent is notified when this worker finishes. */
  notifyOnCompletion: boolean;
  pending: { queue: number; steer: number };
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    contextTokens: number;
    contextWindow: number;
    cost: number;
  };
} & (
  | { status: "working" | "stopping" }
  | { status: "idle"; reason: "completed" | "interrupted" }
  | { status: "idle"; reason: "failed"; error: { code: string; message: string } }
);
