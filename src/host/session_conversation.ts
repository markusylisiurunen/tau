import { randomUUID } from "node:crypto";
import type { AgentState } from "../core/agent/agent_runtime.js";
import { buildToolRecoveryUserMessage, completeToolResults } from "../core/agent/tool_recovery.js";
import { Transcript } from "../core/session/transcript.js";
import {
  getSummaryCompactionMetadataFromMessage,
  hasToolRecoveryMetadata,
} from "../core/utils/user_metadata.js";
import type {
  SessionProtocolChange,
  SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import { conversationEntries, storedMessage } from "../store/session_store.js";

export function sessionTranscript(snapshot: SessionProtocolSnapshot, agentId: string) {
  const transcript = new Transcript();
  const conversation = agentId === snapshot.sessionId ? snapshot : snapshot.conversations[agentId];
  if (!conversation) return transcript;
  transcript.incomplete = snapshot.incompleteTranscripts?.includes(agentId) ?? false;
  for (const { id, message } of conversationEntries(conversation, true)) {
    if (
      message.role === "assistant" &&
      (message.stopReason === "error" || message.stopReason === "aborted")
    )
      continue;
    if (transcript.items.length && getSummaryCompactionMetadataFromMessage(message))
      transcript.epoch++;
    transcript.add({ id, message, epoch: transcript.epoch });
  }
  return transcript;
}

export function readAgent(
  snapshot: SessionProtocolSnapshot,
  agentId: string,
): AgentState | undefined {
  const conversation = agentId === snapshot.sessionId ? snapshot : snapshot.conversations[agentId];
  if (!conversation) return undefined;
  return structuredClone({
    agentId,
    ...conversation.agentState,
    historyEntries: conversationEntries(conversation),
  });
}

export function workerChanges(
  snapshot: SessionProtocolSnapshot,
  state: AgentState,
  through?: string,
): SessionProtocolChange[] {
  const { agentId, historyEntries, ...agentState } = state;
  const prior = snapshot.conversations[agentId];
  const from = prior ? conversationEntries(prior).length : 0;
  const messages = (through ? historyEntries.slice(0, 1) : historyEntries.slice(from)).map(
    storedMessage,
  );
  const changes: SessionProtocolChange[] = [
    { type: "agent.messages", agentId, agentState, messages, ...(through ? { through } : {}) },
  ];
  const settled = messages.flatMap(({ message }) =>
    message.role === "toolResult"
      ? [message.toolCallId]
      : message.role === "user" && hasToolRecoveryMetadata(message)
        ? (snapshot.pendingCalls[agentId]?.map((item) => item.call.id) ?? [])
        : [],
  );
  if (settled.length) changes.push({ type: "tool.settled", agentId, ids: settled });
  return changes;
}

export function recoverToolCalls(
  prev: SessionProtocolSnapshot,
  agentId: string,
): SessionProtocolChange[] {
  const calls = prev.pendingCalls[agentId];
  if (!calls?.length) return [];
  const changes: SessionProtocolChange[] = [];
  const conversation = agentId === prev.sessionId ? prev : prev.conversations[agentId];
  if (!conversation) throw new Error("tool call has no conversation");
  const committed = conversationEntries(conversation).some(
    ({ id, message }) =>
      id === calls[0]!.messageId &&
      message.role === "assistant" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted",
  );
  const toolCalls = calls.map((c) => c.call);
  const results = calls.flatMap((c) => (c.result ? [c.result] : []));
  const timestamp = Date.now();
  const complete = completeToolResults(toolCalls, results, timestamp);
  for (const [index, call] of calls.entries()) {
    if (!call.started && !call.result)
      complete[index]!.content = [
        { type: "text", text: "Tool execution was cancelled before it started." },
      ];
  }
  if (agentId === prev.sessionId) {
    for (const { call, started, result } of calls) {
      const tool = prev.tools[call.id];
      if (!tool || (tool.status !== "queued" && tool.status !== "running")) continue;
      changes.push({
        type: "tool.set",
        tool: {
          ...tool,
          status: result ? (result.isError ? "failed" : "succeeded") : "cancelled",
          finishedAt: result?.timestamp ?? timestamp,
          ...(!result
            ? {
                error: started
                  ? "Tool completion status is unknown."
                  : "Tool execution was cancelled before it started.",
              }
            : {}),
        },
      });
    }
  }
  const additions = committed
    ? complete
    : [
        buildToolRecoveryUserMessage({
          errorMessage: "Session interrupted before the response was saved.",
          toolCalls,
          toolResults: complete,
          continueOriginalRequest: false,
          timestamp,
        }),
      ];
  const messages = additions.map((message) =>
    storedMessage({ id: `history-${randomUUID()}`, message }),
  );
  const agentState = {
    ...conversation.agentState,
    revision: conversation.agentState.revision + messages.length,
  };
  if (agentId === prev.sessionId) {
    changes.push({ type: "agent-state.set", agentState });
    for (const message of messages) changes.push({ type: "message.append", message });
  } else changes.push({ type: "agent.messages", agentId, agentState, messages });
  changes.push({ type: "tool.settled", agentId, ids: toolCalls.map((c) => c.id) });
  return changes;
}
