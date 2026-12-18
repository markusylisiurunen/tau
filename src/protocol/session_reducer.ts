import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { buildToolRecoveryUserMessage } from "../core/agent/tool_recovery.js";
import {
  type SessionProtocolAgent as Agent,
  type SessionProtocolChange as Change,
  createSessionAgent,
  type SessionProtocolMessage as Entry,
  type SessionProtocolTimelineItem as Item,
  type SessionProtocolSnapshot as Session,
  type SessionProtocolDeltaMessage,
} from "./session_protocol.js";

export const TOOL_UI_FACET_VERSION = 3;

export function applySessionProtocolDelta(
  previous: Session,
  message: SessionProtocolDeltaMessage,
): Session {
  if (message.sessionId !== previous.sessionId)
    throw new Error("session delta targets a different session");
  if (message.fromRevision !== previous.revision)
    throw new Error(
      `session delta revision mismatch: expected ${previous.revision}, got ${message.fromRevision}`,
    );
  return applySessionChanges({ ...previous, revision: message.toRevision }, message.changes);
}

export function applySessionChanges(previous: Session, changes: readonly Change[]): Session {
  const session = { ...previous, agents: { ...previous.agents } };
  for (const change of changes) {
    if (change.type === "settings.changed") {
      session.settings = change.settings;
      continue;
    }
    if (change.type === "agent.spawned") {
      const { agentId, parentId, modelContextKey, worker } = change;
      if (
        Object.hasOwn(session.agents, agentId) ||
        !Object.hasOwn(session.agents, parentId) ||
        worker.depth !== (session.agents[parentId]!.worker?.depth ?? 0) + 1 ||
        worker.run.status !== "running"
      )
        throw new Error("invalid worker identity");
      session.agents[agentId] = {
        ...createSessionAgent(agentId, { revision: 0, modelContextKey }, parentId),
        worker,
        lifecycle: "running",
      };
      continue;
    }
    const id = "agentId" in change ? change.agentId : session.sessionId;
    if (!Object.hasOwn(session.agents, id)) throw new Error(`unknown agent '${id}'`);
    const agent = { ...session.agents[id]! };
    session.agents[id] = agent;
    if (change.type === "model.selected") {
      session.bootstrap = { ...session.bootstrap, model: change.model };
      if (agent.agentState.modelContextKey !== change.modelContextKey)
        agent.agentState = {
          revision: agent.agentState.revision,
          modelContextKey: change.modelContextKey,
        };
    } else if (change.type === "agent.usage") {
      if (!agent.worker) throw new Error("usage update requires a worker");
      session.costTotal += Math.max(0, change.costTotal - agent.worker.costTotal);
      agent.worker = {
        ...agent.worker,
        costTotal: change.costTotal,
        usage: change.usage,
        ...(change.externalSessionId ? { externalSessionId: change.externalSessionId } : {}),
      };
    } else if (change.type === "environment.resolved") {
      session.bootstrap = { ...session.bootstrap, prompt: change.prompt };
      session.unavailable = change.unavailable;
      session.catalog = change.catalog;
      const system: Entry = {
        id: "system",
        state: "committed",
        modelVisible: true,
        message: { role: "system", content: change.systemPrompt, timestamp: 0 },
      };
      agent.messages = [system, ...agent.messages.filter((entry) => entry.id !== "system")];
    } else {
      if ("clientKey" in change && change.clientKey) {
        const key = change.clientKey;
        const messageId = change.type === "input.accepted" ? change.input.id : change.messageId;
        if (Object.hasOwn(session.clientKeys, key) && session.clientKeys[key] !== messageId)
          throw new Error("client key already bound");
        session.clientKeys = { ...session.clientKeys, [key]: messageId };
      }
      if (change.type === "assistant.completed")
        session.costTotal += change.metadata.usage.cost.total;
      applyAgentEvent(agent, change);
    }
  }
  return session;
}

type AgentEvent = Exclude<
  Extract<Change, { agentId: string }>,
  { type: "agent.spawned" | "agent.usage" }
>;

function applyAgentEvent(agent: Agent, event: AgentEvent) {
  const pending = agent.pendingUserMessages.messages;
  switch (event.type) {
    case "context.changed":
      agent.agentState = {
        revision: agent.agentState.revision,
        modelContextKey: event.modelContextKey,
      };
      return;
    case "agent.started":
      if (
        Boolean(agent.worker) !== Boolean(event.run) ||
        (event.run && event.run.status !== "running")
      )
        throw new Error("invalid worker start");
      if (agent.worker && event.run) agent.worker = { ...agent.worker, run: event.run };
      agent.lifecycle = "running";
      agent.idleReason = null;
      return;
    case "agent.idle":
      if (pending.length) throw new Error("idle agent has pending input");
      if (Boolean(agent.worker) !== Boolean(event.run) || event.run?.status === "running")
        throw new Error("invalid worker completion");
      if (agent.worker && event.run) agent.worker = { ...agent.worker, run: event.run };
      agent.lifecycle = "idle";
      agent.idleReason = event.reason;
      return;
    case "agent.interruptRequested":
      if (!agent.worker) throw new Error("interrupt request requires a worker");
      agent.worker = { ...agent.worker, run: { ...agent.worker.run, interruptRequested: true } };
      return;
    case "input.accepted": {
      if (
        pending.some((input) => input.id === event.input.id) ||
        agent.messages.some((entry) => entry.id === event.input.id)
      )
        throw new Error("duplicate input id");
      const inputs = [...pending];
      const queue = event.input.mode === "steer" ? inputs.findIndex((m) => m.mode === "queue") : -1;
      inputs.splice(queue < 0 ? inputs.length : queue, 0, event.input);
      updatePending(agent, inputs);
      agent.lifecycle = "running";
      agent.idleReason = null;
      return;
    }
    case "input.cancelled":
      updatePending(
        agent,
        pending.filter((input) => !event.ids.includes(input.id)),
      );
      return;
    case "input.consumed": {
      const { messageId, timestamp, notification } = event;
      const input = pending.find((input) => input.id === messageId);
      if (input)
        updatePending(
          agent,
          pending.filter((item) => item !== input),
        );
      if (!input && event.content === undefined) throw new Error("unknown accepted input");
      appendMessage(agent, messageId, {
        role: "user",
        timestamp,
        content: event.content ?? [{ type: "text", text: input!.text }],
      });
      if (notification)
        appendItem(agent, {
          type: "notice",
          createdAt: timestamp,
          id: `notification-${messageId}`,
          notice: notification,
        });
      else showMessage(agent, messageId, timestamp);
      return;
    }
    case "system.received":
      appendMessage(agent, event.messageId, event.message);
      return;
    case "assistant.started": {
      const { messageId, timestamp } = event;
      if (agent.completedBlocks) throw new Error("assistant already streaming");
      agent.completedBlocks = {};
      agent.messages = [
        ...agent.messages,
        {
          id: messageId,
          state: "draft",
          modelVisible: false,
          message: { role: "assistant", content: [], timestamp },
        },
      ];
      showMessage(agent, messageId, timestamp);
      return;
    }
    case "assistant.retried":
      if (agent.pendingCalls.length) throw new Error("cannot retry after tool admission");
      discardStreamingTools(agent, event.messageId);
      agent.completedBlocks = {};
      updateDraft(agent, event.messageId, []);
      return;
    case "text.delta": {
      const { content } = draft(agent, event.messageId);
      const thinking =
        (event.replace ? "" : (content.find((b) => b.type === "thinking")?.thinking ?? "")) +
        event.thinking;
      const text =
        (event.replace ? "" : (content.find((b) => b.type === "text")?.text ?? "")) + event.text;
      updateDraft(agent, event.messageId, preview(agent, text, thinking));
      return;
    }
    case "text.completed": {
      const { content } = draft(agent, event.messageId);
      agent.completedBlocks = {
        ...agent.completedBlocks,
        [event.contentIndex]: { type: "text", text: event.text },
      };
      const text = Object.values(agent.completedBlocks)
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      updateDraft(
        agent,
        event.messageId,
        preview(agent, text, content.find((b) => b.type === "thinking")?.thinking),
      );
      return;
    }
    case "assistant.completed": {
      const { messageId, metadata, usageCheckpoint } = event;
      const content = event.content.map((block) => {
        if (block.type !== "reference") return block;
        const source = agent.completedBlocks?.[block.index];
        if (!source) throw new Error(`unknown completed block ${block.index}`);
        return source.type === "text" && block.textSignature !== undefined
          ? { ...source, textSignature: block.textSignature }
          : source;
      });
      const message: AssistantMessage = { ...metadata, content };
      if (agent.worker) {
        const { input, output, cacheRead, cacheWrite, cost } = metadata.usage;
        const { usage } = agent.worker;
        agent.worker = {
          ...agent.worker,
          costTotal: agent.worker.costTotal + cost.total,
          usage: {
            input: usage.input + input,
            output: usage.output + output,
            cacheRead: usage.cacheRead + cacheRead,
            cacheWrite: usage.cacheWrite + cacheWrite,
            contextWindow: usage.contextWindow,
            contextWindowUsageTokens: input + output + cacheRead + cacheWrite,
          },
        };
      }
      replaceDraft(agent, messageId, {
        id: messageId,
        message,
        state: message.stopReason === "aborted" ? "interrupted" : "committed",
        modelVisible: true,
      });
      delete agent.completedBlocks;
      agent.agentState = {
        revision: agent.agentState.revision + 1,
        modelContextKey: agent.agentState.modelContextKey,
        ...(usageCheckpoint ? { usageCheckpoint } : {}),
      };
      for (const [index, block] of content.entries())
        if (block.type === "toolCall")
          locateTool(agent, block, messageId, index, metadata.timestamp);
      discardStreamingTools(agent, messageId);
      return;
    }
    case "tool.streaming": {
      const { messageId, contentIndex, activity, toolName, timestamp } = event;
      const id = activity.toolCallId;
      if (Object.hasOwn(agent.tools, id)) throw new Error(`duplicate tool '${id}'`);
      agent.tools = {
        ...agent.tools,
        [id]: {
          id,
          toolName,
          toolCallId: id,
          status: "streaming",
          origin: { messageId, contentIndex },
          facetIds: [],
        },
      };
      showTool(agent, id, timestamp);
      activityFacet(agent, activity);
      return;
    }
    case "tool.discarded":
      discardTool(agent, event.toolCallId);
      return;
    case "tool.called": {
      const { messageId, call, contentIndex } = event;
      const { content } = draft(agent, messageId);
      if (agent.pendingCalls.some((p) => p.call.id === call.id))
        throw new Error("duplicate tool call");
      agent.completedBlocks = { ...agent.completedBlocks, [contentIndex]: call };
      agent.pendingCalls = [...agent.pendingCalls, { messageId, call, started: false }];
      const blocks = [...content, call];
      locateTool(agent, call, messageId, blocks.length - 1, event.timestamp);
      updateDraft(agent, messageId, blocks);
      return;
    }
    case "tool.activity":
      activityFacet(agent, event.activity);
      return;
    case "tool.started":
    case "tool.blocked": {
      const id = event.toolCallId;
      const tool = calledTool(agent, id);
      if (event.type === "tool.started") {
        const pending = pendingCall(agent, id);
        if (pending.started || pending.result) throw new Error("tool already started");
        updateCall(agent, { ...pending, started: true });
        agent.tools = {
          ...agent.tools,
          [id]: { ...tool, status: "running", startedAt: event.timestamp },
        };
      } else
        agent.tools = {
          ...agent.tools,
          [id]: { ...tool, status: "blocked", finishedAt: event.timestamp },
        };
      return;
    }
    case "tool.completed": {
      const { result, outcome } = event;
      const id = result.toolCallId;
      const tool = calledTool(agent, id);
      const pending = pendingCall(agent, id);
      if (pending.result || result.toolName !== pending.call.name)
        throw new Error("invalid tool result");
      updateCall(agent, { ...pending, result });
      agent.tools = {
        ...agent.tools,
        [id]: {
          ...tool,
          status: outcome,
          finishedAt: result.timestamp,
          ...(outcome === "cancelled" && result.content[0]?.type === "text"
            ? { error: result.content[0].text }
            : {}),
        },
      };
      const { activity, resultDetails } = event;
      if (activity && activity.toolCallId !== id) throw new Error("mismatched tool activity");
      if (resultDetails) {
        const block = result.content[0];
        if (!activity || block?.type !== "text") throw new Error("missing tool preview source");
        const details = block.text
          .replace(/\r\n?/g, "\n")
          .trimEnd()
          .split("\n")
          .map((text) => ({ text, wrap: resultDetails }));
        activityFacet(agent, { ...activity, presentation: { ...activity.presentation, details } });
      } else if (activity) activityFacet(agent, activity);
      else if (tool.facetIds.length) {
        // Recovery can close a call before its final presentation was received. Drop any live progress.
        agent.facets = { ...agent.facets };
        for (const key of tool.facetIds) delete agent.facets[key];
        agent.tools[id] = { ...agent.tools[id]!, facetIds: [] };
      }
      return;
    }
    case "tool.recorded": {
      const { toolCallId: id, messageId } = event;
      const { result } = pendingCall(agent, id);
      if (!result) throw new Error("missing tool result");
      appendMessage(agent, messageId, result);
      agent.tools = {
        ...agent.tools,
        [id]: { ...calledTool(agent, id), resultMessageId: messageId },
      };
      agent.pendingCalls = agent.pendingCalls.filter((p) => p.call.id !== id);
      return;
    }
    case "tools.recovered": {
      const { messageId, timestamp, continueOriginalRequest, errorMessage } = event;
      appendMessage(
        agent,
        messageId,
        buildToolRecoveryUserMessage({
          timestamp,
          continueOriginalRequest,
          errorMessage,
          toolCalls: agent.pendingCalls.map((p) => p.call),
          toolResults: agent.pendingCalls.map((p) => {
            if (!p.result) throw new Error("missing recovery result");
            return p.result;
          }),
        }),
      );
      agent.pendingCalls = [];
      return;
    }
    case "context.compacted": {
      const { through, summary, messageId } = event;
      const end = agent.messages.findIndex((entry) => entry.id === through && entry.modelVisible);
      if (end < 0) throw new Error("unknown handoff boundary");
      agent.messages = agent.messages.map((entry, index) =>
        index <= end && entry.id !== "system" && entry.modelVisible
          ? { ...entry, modelVisible: false }
          : entry,
      );
      agent.messages.splice(end + 1, 0, {
        id: messageId,
        state: "committed",
        modelVisible: true,
        message: summary,
      });
      agent.agentState = {
        revision: agent.agentState.revision + 1,
        modelContextKey: agent.agentState.modelContextKey,
      };
      showMessage(agent, messageId, summary.timestamp);
      return;
    }
    case "operation.started":
    case "operation.finished": {
      const { operation } = event;
      if (event.type === "operation.started")
        appendItem(agent, {
          type: "operation",
          id: `timeline-operation-${operation.id}`,
          operationId: operation.id,
          createdAt: operation.startedAt,
        });
      else if (agent.operations[operation.id]?.status !== "running")
        throw new Error("unknown active operation");
      agent.operations = { ...agent.operations, [operation.id]: operation };
      return;
    }
    case "notice":
      if (event.item.type !== "notice") throw new Error("expected a notice");
      appendItem(agent, event.item);
      return;
    case "feedback.shown":
      agent.timeline = { ...agent.timeline, sequence: agent.timeline.sequence + 1 };
      return;
  }
}

function updatePending(agent: Agent, messages: Agent["pendingUserMessages"]["messages"]) {
  agent.pendingUserMessages = { revision: agent.pendingUserMessages.revision + 1, messages };
}

function appendMessage(agent: Agent, id: string, message: Entry["message"]) {
  if (agent.messages.some((m) => m.id === id)) throw new Error(`duplicate message '${id}'`);
  agent.messages = [...agent.messages, { id, message, modelVisible: true, state: "committed" }];
  agent.agentState = { ...agent.agentState, revision: agent.agentState.revision + 1 };
}

function draft(agent: Agent, id: string) {
  const entry = agent.messages.findLast((m) => m.id === id);
  if (entry?.state !== "draft" || entry.message.role !== "assistant")
    throw new Error(`no draft for '${id}'`);
  return entry.message;
}

function replaceDraft(agent: Agent, id: string, entry: Entry) {
  const index = agent.messages.findLastIndex((m) => m.id === id && m.state === "draft");
  if (index < 0) throw new Error(`no draft for '${id}'`);
  agent.messages = agent.messages.with(index, entry);
}

function preview(agent: Agent, text: string, thinking?: string) {
  const blocks: AssistantMessage["content"] = [];
  if (thinking) blocks.push({ type: "thinking", thinking });
  if (text) blocks.push({ type: "text", text });
  for (const p of agent.pendingCalls) blocks.push(p.call);
  return blocks;
}

function updateDraft(agent: Agent, id: string, content: AssistantMessage["content"]) {
  const message = draft(agent, id);
  replaceDraft(agent, id, {
    id,
    message: { ...message, content },
    modelVisible: false,
    state: "draft",
  });
  for (const [index, block] of content.entries())
    if (block.type === "toolCall") locateTool(agent, block, id, index, message.timestamp);
}

function locateTool(
  agent: Agent,
  block: ToolCall,
  messageId: string,
  contentIndex: number,
  timestamp: number,
) {
  const { id, name: toolName } = block;
  const existing = Object.hasOwn(agent.tools, id) ? agent.tools[id] : undefined;
  const call = { messageId, contentIndex };
  if (existing && existing.status !== "streaming") {
    if (existing.call.messageId !== messageId || existing.toolName !== toolName)
      throw new Error("conflicting tool call");
    if (existing.call.contentIndex !== contentIndex)
      agent.tools = { ...agent.tools, [id]: { ...existing, call } };
    return;
  }
  agent.tools = {
    ...agent.tools,
    [id]: {
      id,
      toolCallId: id,
      toolName,
      call,
      status: "queued",
      facetIds: existing?.facetIds ?? [],
    },
  };
  if (!existing) showTool(agent, id, timestamp);
}

function calledTool(agent: Agent, id: string) {
  const tool = agent.tools[id];
  if (!tool || tool.status === "streaming") throw new Error(`unknown tool '${id}'`);
  return tool;
}

function pendingCall(agent: Agent, id: string) {
  const pending = agent.pendingCalls.find((p) => p.call.id === id);
  if (!pending) throw new Error(`unknown pending call '${id}'`);
  return pending;
}

function updateCall(agent: Agent, call: Agent["pendingCalls"][number]) {
  agent.pendingCalls = agent.pendingCalls.map((p) => (p.call.id === call.call.id ? call : p));
}

function activityFacet(
  agent: Agent,
  activity: Extract<Change, { type: "tool.activity" }>["activity"],
) {
  const id = activity.toolCallId;
  const tool = agent.tools[id];
  if (!tool) throw new Error(`unknown tool '${id}'`);
  const facetId = `tool-ui-${id}`;
  if (!tool.facetIds.includes(facetId))
    agent.tools = { ...agent.tools, [id]: { ...tool, facetIds: [...tool.facetIds, facetId] } };
  agent.facets = {
    ...agent.facets,
    [facetId]: {
      id: facetId,
      subject: { type: "tool", id },
      kind: "tau.tool-ui-events",
      version: TOOL_UI_FACET_VERSION,
      data: { events: [activity] },
    },
  };
}

function discardStreamingTools(agent: Agent, messageId: string) {
  for (const tool of Object.values(agent.tools))
    if (tool.status === "streaming" && tool.origin.messageId === messageId)
      discardTool(agent, tool.id);
}

function discardTool(agent: Agent, id: string) {
  const tool = agent.tools[id];
  if (tool?.status !== "streaming") return;
  agent.tools = { ...agent.tools };
  delete agent.tools[id];
  agent.facets = { ...agent.facets };
  for (const key of tool.facetIds) delete agent.facets[key];
  agent.timeline = {
    ...agent.timeline,
    items: agent.timeline.items.filter(
      (item) =>
        !(item.type === "tool" && item.toolId === id) &&
        !(
          item.type === "notice" &&
          item.notice.subject.type === "tool" &&
          item.notice.subject.id === id
        ),
    ),
  };
}

type Unsequenced<T> = T extends Item ? Omit<T, "sequence"> : never;
function appendItem(agent: Agent, item: Unsequenced<Item>) {
  const sequence = agent.timeline.sequence + 1;
  agent.timeline = { sequence, items: [...agent.timeline.items, { ...item, sequence }] };
}
function showMessage(agent: Agent, messageId: string, createdAt: number) {
  appendItem(agent, { type: "message", id: `timeline-message-${messageId}`, createdAt, messageId });
}
function showTool(agent: Agent, toolId: string, createdAt: number) {
  appendItem(agent, { type: "tool", id: `timeline-tool-${toolId}`, createdAt, toolId });
}
