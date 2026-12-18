import type {
  AssistantMessage,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { IntermediateSystemMessage } from "../../protocol/system_message.js";
import type { AssistantPartialSnapshot } from "../session/message_accumulator.js";
import type { ToolActivity } from "../tools/activity.js";
import type { ToolExecutionOutcome } from "../tools/registry.js";
import type { ReasoningEffort } from "../types.js";

export type AgentRunOutcome = "completed" | "interrupted" | "blocked" | "failed";

export type AgentRunFailure =
  | { reason: "model-subturn-limit"; message: string }
  | { reason: "auto-compaction-failed"; message: string };

export type AgentCompactionResult = {
  summaryHistoryEntryId: string;
  through: string;
};

export type AgentFeedback =
  | {
      tone: "default" | "error";
      title: string;
      presentation: "footer";
      durationMs: number;
    }
  | {
      tone: "default" | "error";
      title: string;
      content?: string[];
      presentation: "transcript";
    };

export type CompletedToolRun = {
  message: ToolResultMessage;
  outcome: ToolExecutionOutcome["outcome"];
};

export type AgentEvent =
  | { type: "run_finished"; outcome: AgentRunOutcome; failure?: AgentRunFailure }
  | ({
      type: "user_message";
      historyEntryId: string;
      message: UserMessage;
      revision: number;
    } & (
      | { origin: "input" | "steering" }
      | { origin: "notification"; notificationTitles: string[]; omittedNotifications: number }
    ))
  | {
      type: "system_message";
      historyEntryId: string;
      message: IntermediateSystemMessage;
      revision: number;
    }
  | { type: "assistant_start"; historyEntryId: string }
  | { type: "assistant_text_completed"; historyEntryId: string; contentIndex: number; text: string }
  | {
      type: "assistant_partial";
      historyEntryId: string;
      snapshot: AssistantPartialSnapshot;
    }
  | {
      type: "tool_call_streaming";
      historyEntryId: string;
      toolCallId: string;
      toolName: string;
      contentIndex: number;
      replacesToolCallId?: string;
    }
  | {
      type: "tool_call_discarded";
      historyEntryId: string;
      toolCallId: string;
      contentIndex: number;
    }
  | {
      type: "tool_call_admitted";
      historyEntryId: string;
      toolCall: ToolCall;
    }
  | ({ type: "tool_result_buffered"; historyEntryId: string } & CompletedToolRun)
  | { type: "tool_activity"; activity: ToolActivity }
  | {
      type: "tool_run_queued";
      toolCallId: string;
      toolName: string;
      timestamp: number;
    }
  | {
      type: "tool_run_blocked";
      toolCallId: string;
      toolName: string;
      reason: string;
      timestamp: number;
    }
  | {
      type: "tool_run_started";
      toolCallId: string;
      toolName: string;
      timestamp: number;
    }
  | {
      type: "tool_run_finished";
      toolCallId: string;
      toolName: string;
      outcome: "succeeded" | "failed" | "blocked" | "cancelled";
      timestamp: number;
    }
  | {
      type: "assistant_final";
      historyEntryId: string;
      message: AssistantMessage;
      personaId: string;
      reasoningEffort: ReasoningEffort | "none";
      revision: number;
    }
  | ({ type: "tool_result"; historyEntryId: string; revision: number } & CompletedToolRun)
  | {
      type: "tool_recovery";
      historyEntryId: string;
      message: UserMessage;
      toolResults: ToolResultMessage[];
      revision: number;
    }
  | { type: "model_retry_scheduled"; attempt: number; delayMs: number }
  | { type: "model_retry_started"; attempt: number }
  | { type: "compaction_start"; reason: "threshold" | "manual" }
  | {
      type: "compaction_end";
      reason: "threshold" | "manual";
      outcome: "compacted";
      result: AgentCompactionResult;
      revision: number;
    }
  | {
      type: "compaction_end";
      reason: "threshold" | "manual";
      outcome: "aborted";
    }
  | {
      type: "compaction_end";
      reason: "threshold" | "manual";
      outcome: "failed";
      errorMessage: string;
    }
  | {
      type: "usage_checkpoint";
      historyEntryId: string;
      modelContextKey: string;
      tokens: number;
      revision: number;
    }
  | ({ type: "feedback" } & AgentFeedback);

export type AgentEventSink = (event: AgentEvent) => Promise<void>;
