import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionProtocolPendingUserMessage } from "../../protocol/session_protocol.js";
import type { ToolCardLine, ToolCardWrap } from "../tools/presentation.js";
import type { Persona, PersonaSettings, ReasoningEffort } from "../types.js";
import type { AntigravityEffort, AntigravityModel } from "./antigravity_models.js";
import type { ClaudeCodeEffort, ClaudeCodeModel } from "./claude_code_models.js";
import type { NativeStreamEvent } from "./events.js";

export type SubagentLaunchModel = (
  | { kind: "native"; model: Model<Api>; reasoning: ReasoningEffort }
  | { kind: "claude-code"; model: ClaudeCodeModel; reasoning: ClaudeCodeEffort }
  | { kind: "antigravity"; model: AntigravityModel; reasoning: AntigravityEffort }
) & { normalized: string };

export type SubagentUsageSnapshot = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  contextWindowUsageTokens: number;
  contextWindow: number;
};

export type SubagentRunFailure =
  | { kind: "interrupted"; message: string }
  | {
      kind: "auto-compaction-failed" | "model-subturn-limit" | "runtime-error";
      message: string;
    }
  | {
      kind: "provider-error";
      message: string;
      stopReason: string;
    };

type SubagentFailedRunFailure = Exclude<SubagentRunFailure, { kind: "interrupted" }>;
type SubagentInterruptedRunFailure = Extract<SubagentRunFailure, { kind: "interrupted" }>;

type SubagentRunSnapshotBase = {
  revision: number;
  startedAt: number;
  interruptRequested: boolean;
};

export type SubagentRunSnapshot =
  | (SubagentRunSnapshotBase & { status: "running" })
  | (SubagentRunSnapshotBase & {
      status: "succeeded";
      finishedAt: number;
      response: string;
    })
  | (SubagentRunSnapshotBase & {
      status: "failed";
      finishedAt: number;
      failure: SubagentFailedRunFailure;
    })
  | (SubagentRunSnapshotBase & {
      status: "interrupted";
      finishedAt: number;
      failure: SubagentInterruptedRunFailure;
    });

export type SubagentStateSnapshot = {
  id: string;
  parentId: string;
  depth: number;
  title: string;
  availability: "running" | "idle";
  model: {
    provider: string;
    id: string;
    reasoning: ReasoningEffort;
  };
  workingDirectory: string;
  createdAt: number;
  externalSessionId?: string;
  pendingInput?: SessionProtocolPendingUserMessage[];
  run: SubagentRunSnapshot;
  costTotal: number;
  usage: SubagentUsageSnapshot;
};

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
  | { type: "subagent_event"; state: SubagentStateSnapshot; event: NativeStreamEvent }
  | { type: "subagent_spawned"; state: SubagentStateSnapshot }
  | { type: "subagent_run_started"; state: SubagentStateSnapshot }
  | { type: "subagent_updated"; state: SubagentStateSnapshot }
  | {
      type: "subagent_activity";
      state: SubagentStateSnapshot;
      activity: SubagentActivity;
    }
  | { type: "subagent_interrupt_requested"; state: SubagentStateSnapshot }
  | { type: "subagent_finished"; state: SubagentStateSnapshot };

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
