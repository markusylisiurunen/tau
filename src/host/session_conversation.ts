import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentState } from "../core/agent/agent_runtime.js";
import type { CompletedToolRun } from "../core/agent/events.js";
import { cancelledToolRun } from "../core/agent/tool_recovery.js";
import { isModelMessage, Transcript } from "../core/session/transcript.js";
import { prependModelNotice } from "../core/utils/model_notices.js";
import {
  applySessionProtocolDelta,
  createSessionProtocolDeltaMessage,
  currentEntries,
  durableSessionBatch,
  nativeAgent,
  type SessionProtocolAgent,
  type SessionProtocolEvent,
  type SessionProtocolNativeAgent,
  type SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import type { SessionStore } from "../store/session_store.js";

export function sessionTranscript(snapshot: SessionProtocolSnapshot, agentId: string) {
  const agent = nativeAgent(snapshot, agentId);
  return Transcript.fromWindows(
    agent.windows.map((window) => window.entries),
    agent.tools,
  );
}

export function readAgent(
  snapshot: SessionProtocolSnapshot,
  agentId: string,
): AgentState | undefined {
  const agent = snapshot.agents[agentId];
  if (agent?.runtime !== "native") return undefined;
  return {
    agentId,
    revision: snapshot.revision,
    modelContextKey: agent.modelContextKey,
    ...(agent.usageCheckpoint ? { usageCheckpoint: agent.usageCheckpoint } : {}),
    historyEntries: currentEntries(agent),
  };
}

// A provider can revise a completed block, add signatures, or reorder content at finish.
export function assistantCompleted(
  agent: SessionProtocolNativeAgent,
  messageId: string,
  message: AssistantMessage,
  timestamp: number,
): SessionProtocolEvent {
  const { content, ...metadata } = message;
  const blocks = agent.draft?.completedBlocks ?? {};
  return {
    type: "assistant.completed",
    agentId: agent.id,
    messageId,
    timestamp,
    metadata,
    content: content.map((block, position) => {
      if (block.type === "thinking") return block;
      const contentIndex = isDeepStrictEqual(blocks[position], block)
        ? position
        : Object.keys(blocks)
            .map(Number)
            .find((i) => isDeepStrictEqual(blocks[i], block));
      return contentIndex === undefined ? block : { type: "reference", contentIndex };
    }),
  };
}

// Short results often double as the entire tool card. Reference the result in that case.
export function toolCompleted(agentId: string, run: CompletedToolRun): SessionProtocolEvent {
  const { message: result, outcome, activity } = run;
  const event = {
    type: "tool.completed" as const,
    agentId,
    timestamp: result.timestamp,
    result,
    outcome,
    ...(outcome === "cancelled" ? { cancellation: run.cancellation } : {}),
    ...(activity ? { activity } : {}),
  };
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

export function recoveryEvents(
  agent: SessionProtocolAgent,
  restart: boolean,
): SessionProtocolEvent[] {
  const agentId = agent.id;
  const timestamp = Date.now();
  const events: SessionProtocolEvent[] = [];
  if (agent.runtime === "native") {
    const { draft, pendingCalls, model } = agent;
    if (draft) {
      events.push(
        assistantCompleted(
          agent,
          draft.id,
          {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: draft.message.timestamp,
            stopReason: "aborted",
            content: Object.values(draft.completedBlocks),
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
          timestamp,
        ),
      );
    }
    if (pendingCalls.length) {
      const assistant = currentEntries(agent).find(
        (entry) => entry.id === pendingCalls[0]!.messageId,
      )?.message;
      for (const { call, result, started } of pendingCalls) {
        if (!result)
          events.push(
            toolCompleted(
              agentId,
              cancelledToolRun(call, started ? "mayHaveRun" : "notStarted", timestamp),
            ),
          );
      }
      if (assistant?.role === "assistant" && isModelMessage(assistant)) {
        for (const { call } of pendingCalls)
          events.push({
            type: "tool.recorded",
            agentId,
            timestamp,
            toolCallId: call.id,
            messageId: randomUUID(),
          });
      } else {
        events.push({
          type: "toolRecovery.recorded",
          agentId,
          messageId: randomUUID(),
          timestamp,
          toolCallIds: pendingCalls.map(({ call }) => call.id),
          errorMessage:
            assistant?.role === "assistant"
              ? assistant.errorMessage
              : "Session interrupted before the response was saved.",
          continueOriginalRequest: false,
        });
      }
    }
    for (const operation of Object.values(agent.operations))
      if (operation.status === "running" && (restart || operation.kind !== "reload"))
        events.push({
          type: "operation.finished",
          agentId,
          timestamp,
          operationId: operation.id,
          outcome: { status: "cancelled", reason: "sessionRecovered" },
        });
  }
  if (restart && agent.lifecycle === "running") {
    const notice = agent.runtime === "native" ? agent.prompt.modelNotice : undefined;
    for (const { id, content } of agent.pendingUserMessages.messages) {
      events.push({
        type: "input.recorded",
        agentId,
        messageId: id,
        timestamp,
        ...(notice
          ? {
              content: content.map((block, index) =>
                index === 0 ? { ...block, text: prependModelNotice(block.text, notice) } : block,
              ),
            }
          : {}),
      });
    }
    events.push({ type: "agent.idle", agentId, timestamp, reason: { status: "interrupted" } });
  }
  return events;
}

export async function recoverSession(store: SessionStore, snapshot: SessionProtocolSnapshot) {
  const events = Object.values(snapshot.agents).flatMap((agent) => recoveryEvents(agent, true));
  if (!events.length) return snapshot;
  const delta = createSessionProtocolDeltaMessage({
    sessionId: snapshot.sessionId,
    fromRevision: snapshot.revision,
    toRevision: snapshot.revision + 1,
    events,
  });
  const next = applySessionProtocolDelta(snapshot, delta);
  const batch = durableSessionBatch(delta, snapshot.revision);
  if (batch) await store.commitSessionBatch(snapshot, batch);
  return next;
}
