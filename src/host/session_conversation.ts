import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentState } from "../core/agent/agent_runtime.js";
import type { CompletedToolRun } from "../core/agent/events.js";
import { completeToolResults } from "../core/agent/tool_recovery.js";
import { Transcript } from "../core/session/transcript.js";
import { getSummaryCompactionMetadataFromMessage } from "../core/utils/user_metadata.js";
import type {
  SessionProtocolAgent,
  SessionProtocolChange,
  SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import {
  applySessionProtocolDelta,
  createSessionProtocolDeltaMessage,
} from "../protocol/session_protocol.js";
import { conversationEntries, type SessionStore } from "../store/session_store.js";

export function sessionTranscript(snapshot: SessionProtocolSnapshot, agentId: string) {
  const transcript = new Transcript();
  const conversation = snapshot.agents[agentId];
  if (!conversation) return transcript;
  transcript.incomplete = conversation.incompleteTranscript ?? false;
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
  const conversation = snapshot.agents[agentId];
  if (!conversation || conversation.missingHistory) return undefined;
  return {
    agentId,
    ...conversation.agentState,
    historyEntries: conversationEntries(conversation),
  };
}

// A provider can revise a completed block, add signatures, or reorder content at finish.
export function assistantCompleted(
  agent: SessionProtocolAgent,
  messageId: string,
  message: AssistantMessage,
  usageCheckpoint?: AgentState["usageCheckpoint"],
): SessionProtocolChange {
  const { content, ...metadata } = message;
  const blocks = agent.completedBlocks ?? {};
  return {
    type: "assistant.completed",
    agentId: agent.id,
    messageId,
    metadata,
    ...(usageCheckpoint ? { usageCheckpoint } : {}),
    content: content.map((block, position) => {
      const matches = (source: (typeof blocks)[string]) =>
        block.type === "text"
          ? source.type === "text" && source.text === block.text
          : isDeepStrictEqual(block, source);
      if (block.type === "thinking") return block;
      const index =
        blocks[position] && matches(blocks[position])
          ? position
          : Object.keys(blocks)
              .map(Number)
              .find((i) => matches(blocks[i]!));
      if (index === undefined) return block;
      return {
        type: "reference",
        index,
        ...(block.type === "text" && block.textSignature !== undefined
          ? { textSignature: block.textSignature }
          : {}),
      };
    }),
  };
}

// Short results often double as the entire tool card. Reference the result in that case.
export function toolCompleted(
  agentId: string,
  { message: result, outcome, activity }: CompletedToolRun,
): SessionProtocolChange {
  const event = { type: "tool.completed" as const, agentId, result, outcome, activity };
  if (!activity || result.content.length !== 1 || result.content[0]?.type !== "text") return event;
  const { details, ...presentation } = activity.presentation;
  const wrap = details[0]?.wrap;
  const text = result.content[0].text.replace(/\r\n?/g, "\n").trimEnd();
  if (
    !wrap ||
    !text ||
    details.some((line) => line.tone || line.wrap !== wrap) ||
    details.map((line) => line.text).join("\n") !== text
  )
    return event;
  return { ...event, resultDetails: wrap, activity: { ...activity, presentation } };
}

export function recoveryChanges(
  snapshot: SessionProtocolSnapshot,
  agent: SessionProtocolAgent,
  restart: boolean,
): SessionProtocolChange[] {
  const { id: agentId, pendingCalls, worker } = agent;
  const changes: SessionProtocolChange[] = [];
  const timestamp = Date.now();
  for (const entry of agent.messages) {
    if (entry.state !== "draft" || entry.message.role !== "assistant") continue;
    const model = worker?.model ?? snapshot.bootstrap.model;
    changes.push(
      assistantCompleted(
        agent,
        entry.id,
        {
          role: "assistant",
          api: snapshot.bootstrap.model.api,
          provider: model.provider,
          model: model.id,
          timestamp: entry.message.timestamp,
          stopReason: "aborted",
          content: agent.completedBlocks
            ? Object.values(agent.completedBlocks)
            : entry.message.content,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        agent.agentState.usageCheckpoint,
      ),
    );
  }
  if (pendingCalls.length) {
    const assistant = agent.messages.find(
      (entry) => entry.id === pendingCalls[0]!.messageId,
    )?.message;
    const committed =
      assistant?.role === "assistant" &&
      "stopReason" in assistant &&
      assistant.stopReason !== "error" &&
      assistant.stopReason !== "aborted";
    const missing = pendingCalls.filter((p) => !p.result);
    const results = completeToolResults(
      missing.map((p) => p.call),
      [],
      timestamp,
    );
    for (const [index, result] of results.entries()) {
      if (!missing[index]!.started)
        result.content = [
          { type: "text", text: "Tool execution was cancelled before it started." },
        ];
      changes.push({ type: "tool.completed", agentId, result, outcome: "cancelled" });
    }
    if (committed) {
      for (const { call } of pendingCalls)
        changes.push({
          type: "tool.recorded",
          agentId,
          toolCallId: call.id,
          messageId: `history-${randomUUID()}`,
        });
    } else
      changes.push({
        type: "tools.recovered",
        agentId,
        messageId: `history-${randomUUID()}`,
        timestamp,
        errorMessage: "Session interrupted before the response was saved.",
        continueOriginalRequest: false,
      });
  }
  for (const tool of Object.values(agent.tools))
    if (tool.status === "streaming")
      changes.push({ type: "tool.discarded", agentId, toolCallId: tool.id });
  for (const operation of Object.values(agent.operations))
    if (operation.status === "running")
      changes.push({
        type: "operation.finished",
        agentId,
        operation: {
          ...operation,
          status: "cancelled",
          finishedAt: timestamp,
          reason: "session-recovered",
        },
      });
  if (restart && agent.lifecycle === "running") {
    for (const { id } of agent.pendingUserMessages.messages)
      changes.push({ type: "input.consumed", agentId, messageId: id, timestamp });
    changes.push({
      type: "agent.idle",
      agentId,
      reason: { status: "interrupted" },
      ...(worker
        ? {
            run: {
              ...worker.run,
              status: "interrupted",
              finishedAt: timestamp,
              failure: { kind: "interrupted", message: "Session was interrupted." },
            },
          }
        : {}),
    });
  }
  return changes;
}

export async function recoverSession(store: SessionStore, snapshot: SessionProtocolSnapshot) {
  const changes = Object.values(snapshot.agents).flatMap((agent) =>
    recoveryChanges(snapshot, agent, true),
  );
  if (!changes.length) return snapshot;
  const event = createSessionProtocolDeltaMessage({
    sessionId: snapshot.sessionId,
    fromRevision: snapshot.revision,
    toRevision: snapshot.revision + 1,
    cause: { type: "resync" },
    changes,
  });
  const next = applySessionProtocolDelta(snapshot, event);
  await store.commitSessionSnapshot(next, { expectedRevision: snapshot.revision, event });
  return next;
}
