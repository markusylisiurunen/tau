import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { buildToolRecoveryUserMessage } from "../core/agent/tool_recovery.js";
import { isModelMessage } from "../core/session/transcript.js";
import { updateInbox } from "./notifications.js";
import {
  type SessionProtocolAgent as Agent,
  type SessionProtocolBatch as Batch,
  currentEntries,
  type SessionProtocolEvent as Event,
  type SessionProtocolTimelineItem as Item,
  type SessionProtocolNativeAgent as NativeAgent,
  type SessionProtocolSnapshot as Session,
  type SessionProtocolDeltaMessage,
  type SessionProtocolHeader,
} from "./session_protocol.js";

export const TOOL_UI_FACET_VERSION = 3;

export function applySessionProtocolDelta(
  previous: Session,
  message: SessionProtocolDeltaMessage,
): Session {
  if (message.sessionId !== previous.sessionId)
    throw new Error("session delta targets a different session");
  return applySessionBatch(previous, message);
}

/** The first batch applies to the log header. Later batches apply to the last committed state. */
export function applySessionBatch(
  previous: SessionProtocolHeader | Session,
  batch: Batch,
): Session {
  const { fromRevision, toRevision, events } = batch;
  const expected = "revision" in previous ? previous.revision : 0;
  if (fromRevision !== expected || toRevision <= fromRevision || !events.length)
    throw new Error(
      `session batch revision mismatch: expected ${expected}, got ${fromRevision} to ${toRevision}`,
    );
  if (!("revision" in previous)) {
    const [initial, main] = events;
    if (
      toRevision !== 1 ||
      events.length !== 2 ||
      initial?.type !== "session.initialized" ||
      main?.type !== "agent.created" ||
      main.agentId !== previous.sessionId ||
      main.parentId !== null ||
      main.title !== undefined ||
      main.config.runtime !== "native"
    )
      throw new Error("the initial batch must initialize the session and create its main agent");
    return {
      sessionId: previous.sessionId,
      executionEnvironment: previous.executionEnvironment,
      attributes: initial.attributes,
      createdAt: initial.timestamp,
      catalog: initial.catalog,
      revision: toRevision,
      agents: { [main.agentId]: createAgent(main, 0) },
      clientKeys: {},
      inbox: [],
      automationsEnabled: initial.automationsEnabled,
      automations: [],
      unavailable: {},
      costTotal: 0,
    };
  }
  const session = { ...previous, agents: { ...previous.agents }, revision: toRevision };
  for (const event of events) {
    if (event.type === "session.initialized") throw new Error("session already initialized");
    if (event.type === "catalog.changed") {
      session.catalog = event.catalog;
      continue;
    }
    if (event.type === "inbox.changed") {
      session.inbox = updateInbox(session.inbox, event.change);
      continue;
    }
    if (event.type === "automations.changed") {
      session.automations = event.instances;
      continue;
    }
    const { agentId } = event;
    if (event.type === "agent.forked") {
      const source = session.agents[event.sourceId];
      if (
        Object.hasOwn(session.agents, agentId) ||
        source?.runtime !== "native" ||
        !source.parentId ||
        source.lifecycle !== "idle" ||
        !source.execution ||
        !source.idleReason ||
        source.pendingUserMessages.messages.length ||
        source.draft ||
        source.pendingCalls.length
      )
        throw new Error("invalid worker fork");
      // Like earlier revisions, the shared conversation prefix is immutable.
      const { modelContextKey } = event;
      session.agents[agentId] = {
        ...source,
        id: agentId,
        title: event.title,
        createdAt: event.timestamp,
        prompt: { ...source.prompt, identity: event.identity },
        modelContextKey,
        ...(source.usageCheckpoint && {
          usageCheckpoint: { ...source.usageCheckpoint, modelContextKey },
        }),
        usage: { ...source.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        costTotal: 0,
      };
      continue;
    }
    if (event.type === "agent.created") {
      const parent = event.parentId === null ? undefined : session.agents[event.parentId];
      if (!event.title || parent?.runtime !== "native" || Object.hasOwn(session.agents, agentId))
        throw new Error("invalid worker identity or parent");
      session.agents[agentId] = createAgent(event, parent.depth + 1);
      continue;
    }
    if (!Object.hasOwn(session.agents, agentId)) throw new Error(`unknown agent '${agentId}'`);
    if (event.type === "agent.availabilityChanged") {
      session.unavailable = { ...session.unavailable };
      if (event.reason === null) delete session.unavailable[agentId];
      else session.unavailable[agentId] = event.reason;
      continue;
    }
    const agent = { ...session.agents[agentId]! };
    session.agents[agentId] = agent;
    applyAgentEvent(session, agent, event);
  }
  for (const agent of Object.values(session.agents)) {
    if (agent.lifecycle === "idle" && agent.pendingUserMessages.messages.length)
      throw new Error("idle agent has pending input");
  }
  return session;
}

function createAgent(event: Extract<Event, { type: "agent.created" }>, depth: number): Agent {
  const { agentId: id, parentId, title, timestamp: createdAt, config } = event;
  const base = {
    id,
    parentId,
    ...(title ? { title } : {}),
    depth,
    createdAt,
    lifecycle: "idle" as const,
    idleReason: null,
    pendingUserMessages: { revision: 0, messages: [] },
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextWindowUsageTokens: 0,
      contextWindow: config.model.contextWindow,
    },
    costTotal: 0,
  };
  if (config.runtime !== "native") return { ...base, ...config };
  return {
    ...base,
    ...config,
    windows: [{ entries: [] }],
    pendingCalls: [],
    timeline: { sequence: 0, items: [] },
    tools: {},
    operations: {},
    facets: {},
  };
}

type AgentEvent = Exclude<
  Extract<Event, { agentId: string }>,
  { type: "agent.created" | "agent.forked" | "agent.availabilityChanged" }
>;

function applyAgentEvent(session: Session, agent: Agent, event: AgentEvent) {
  const { timestamp } = event;
  const pending = agent.pendingUserMessages.messages;
  switch (event.type) {
    case "agent.started":
      if (agent.lifecycle === "running") throw new Error("agent is already running");
      agent.execution = {
        revision: (agent.execution?.revision ?? 0) + 1,
        startedAt: timestamp,
        interruptRequested: false,
      };
      agent.lifecycle = "running";
      agent.idleReason = null;
      return;
    case "agent.interruptRequested":
      if (agent.lifecycle !== "running" || !agent.execution)
        throw new Error("agent is not running");
      agent.execution = { ...agent.execution, interruptRequested: true };
      return;
    case "agent.idle":
      if (agent.lifecycle !== "running" || !agent.execution)
        throw new Error("agent is not running");
      if (
        pending.length ||
        (agent.runtime === "native" && (agent.draft || agent.pendingCalls.length))
      )
        throw new Error("cannot settle an agent with unfinished work");
      agent.execution = { ...agent.execution, finishedAt: timestamp };
      agent.lifecycle = "idle";
      agent.idleReason = event.reason;
      return;
    case "externalAgent.usageReported":
      if (agent.runtime === "native")
        throw new Error("native usage requires an assistant completion");
      session.costTotal += event.costTotal - agent.costTotal;
      agent.costTotal = event.costTotal;
      agent.usage = event.usage;
      return;
    case "externalAgent.sessionBound":
      if (agent.runtime === "native") throw new Error("expected an external agent");
      agent.externalSessionId = event.externalSessionId;
      return;
    case "input.accepted": {
      const { clientKey, messageId: id, mode, content } = event;
      if (clientKey !== undefined) {
        if (Object.hasOwn(session.clientKeys, clientKey))
          throw new Error("client key already bound");
        session.clientKeys = { ...session.clientKeys, [clientKey]: id };
      }
      assertUnusedId(agent, id);
      const messages = [...pending];
      const queue = mode === "steer" ? messages.findIndex((input) => input.mode === "queue") : -1;
      messages.splice(queue < 0 ? messages.length : queue, 0, { id, mode, content });
      updatePending(agent, messages);
      return;
    }
    case "input.cancelled": {
      const ids = new Set(event.messageIds);
      const messages = pending.filter((input) => !ids.has(input.id));
      if (pending.length - messages.length !== event.messageIds.length)
        throw new Error("invalid cancelled input ids");
      updatePending(agent, messages);
      return;
    }
    case "input.recorded": {
      const input = pending.find((item) => item.id === event.messageId);
      if (!input) throw new Error("unknown accepted input");
      updatePending(
        agent,
        pending.filter((item) => item !== input),
      );
      if (agent.runtime === "native") {
        appendMessage(agent, input.id, {
          role: "user",
          timestamp,
          content: event.content ?? input.content,
        });
        showMessage(agent, input.id, timestamp);
      }
      return;
    }
  }
  if (agent.runtime !== "native") throw new Error(`expected a native agent for '${event.type}'`);
  switch (event.type) {
    case "settings.changed":
      if (agent.lifecycle !== "idle" && agent.settings.personaId !== event.settings.personaId)
        throw new Error("persona change requires an idle agent");
      agent.settings = event.settings;
      return;
    case "model.changed":
      if (agent.lifecycle !== "idle") throw new Error("model change requires an idle agent");
      if (agent.model.provider !== event.model.provider || agent.model.id !== event.model.id)
        resetCheckpoint(agent);
      agent.model = event.model;
      agent.usage = { ...agent.usage, contextWindow: event.model.contextWindow };
      return;
    case "instructions.changed":
      if (agent.lifecycle !== "idle") throw new Error("instruction change requires an idle agent");
      agent.prompt = event.prompt;
      agent.policy = event.policy;
      return;
    case "context.keyChanged":
      if (agent.modelContextKey !== event.modelContextKey) resetCheckpoint(agent);
      agent.modelContextKey = event.modelContextKey;
      return;
    case "system.recorded":
      appendMessage(agent, event.messageId, event.message);
      return;
    case "notification.recorded": {
      const { messageId, content, titles } = event;
      appendMessage(agent, messageId, { role: "user", timestamp, content });
      appendItem(agent, {
        type: "notice",
        createdAt: timestamp,
        id: `notification:${messageId}`,
        notice: {
          kind: "notifications",
          severity: "info",
          title: titles.length === 1 ? "notification" : "notifications",
          content: titles,
        },
      });
      return;
    }
    case "assistant.started": {
      const { messageId: id } = event;
      if (agent.lifecycle !== "running" || agent.draft || agent.pendingCalls.length)
        throw new Error("cannot begin a new assistant message");
      assertUnusedId(agent, id);
      agent.draft = {
        id,
        message: { role: "assistant", content: [], timestamp },
        modelContextKey: agent.modelContextKey,
        completedBlocks: {},
      };
      showMessage(agent, id, timestamp);
      return;
    }
    case "assistant.retried": {
      if (agent.pendingCalls.length) throw new Error("cannot retry after tool admission");
      const draft = requireDraft(agent, event.messageId);
      discardStreamingTools(agent);
      agent.draft = { ...draft, message: { ...draft.message, content: [] }, completedBlocks: {} };
      return;
    }
    case "assistant.preview": {
      const draft = requireDraft(agent, event.messageId);
      const { content } = draft.message;
      const text = updatePreview(content.find((block) => block.type === "text")?.text, event.text);
      const thinking = updatePreview(
        content.find((block) => block.type === "thinking")?.thinking,
        event.thinking,
      );
      const blocks: AssistantMessage["content"] = [];
      if (thinking) blocks.push({ type: "thinking", thinking });
      if (text) blocks.push({ type: "text", text });
      blocks.push(...agent.pendingCalls.map((pending) => pending.call));
      agent.draft = { ...draft, message: { ...draft.message, content: blocks } };
      return;
    }
    case "assistant.textCompleted": {
      const draft = requireDraft(agent, event.messageId);
      if (draft.completedBlocks[event.contentIndex]) throw new Error("duplicate completed block");
      const completedBlocks: typeof draft.completedBlocks = {
        ...draft.completedBlocks,
        [event.contentIndex]: event.block,
      };
      const text = Object.values(completedBlocks)
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      const thinking = draft.message.content.find((block) => block.type === "thinking");
      const content: AssistantMessage["content"] = thinking ? [thinking] : [];
      if (text) content.push({ type: "text", text });
      content.push(...agent.pendingCalls.map((pending) => pending.call));
      agent.draft = { ...draft, completedBlocks, message: { ...draft.message, content } };
      return;
    }
    case "assistant.completed": {
      const { messageId, metadata } = event;
      const draft = requireDraft(agent, messageId);
      const content = event.content.map((block) => {
        if (block.type !== "reference") return block;
        const source = draft.completedBlocks[block.contentIndex];
        if (!source) throw new Error(`unknown completed block ${block.contentIndex}`);
        return source;
      });
      const admitted = new Set(agent.pendingCalls.map((p) => p.call.id));
      for (const [contentIndex, block] of content.entries()) {
        if (block.type !== "toolCall") continue;
        const tool = calledTool(agent, block.id);
        if (!admitted.delete(block.id) || tool.toolName !== block.name)
          throw new Error("unadmitted final tool call");
        if (tool.call.contentIndex !== contentIndex)
          agent.tools = {
            ...agent.tools,
            [block.id]: { ...tool, call: { messageId, contentIndex } },
          };
      }
      if (admitted.size) throw new Error("assistant completion omitted admitted calls");
      discardStreamingTools(agent);
      delete agent.draft;
      const message: AssistantMessage = { ...metadata, content };
      appendMessage(agent, messageId, message);
      const { input, output, cacheRead, cacheWrite, cost } = message.usage;
      session.costTotal += cost.total;
      agent.costTotal += cost.total;
      const usage = agent.usage;
      agent.usage = {
        ...usage,
        input: usage.input + input,
        output: usage.output + output,
        cacheRead: usage.cacheRead + cacheRead,
        cacheWrite: usage.cacheWrite + cacheWrite,
      };
      if (
        isModelMessage(message) &&
        draft.modelContextKey === agent.modelContextKey &&
        message.provider === agent.model.provider &&
        message.model === agent.model.id
      ) {
        const tokens = input + output + cacheRead + cacheWrite;
        agent.usageCheckpoint = {
          historyEntryId: messageId,
          modelContextKey: draft.modelContextKey,
          tokens,
        };
        agent.usage.contextWindowUsageTokens = tokens;
      }
      return;
    }
    case "tool.previewed": {
      const { messageId, activity, contentIndex, toolName } = event;
      requireDraft(agent, messageId);
      const id = activity.toolCallId;
      if (Object.hasOwn(agent.tools, id)) throw new Error(`duplicate tool '${id}'`);
      agent.tools = {
        ...agent.tools,
        [id]: {
          id,
          toolCallId: id,
          toolName,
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
      discardPreview(agent, event.toolCallId);
      return;
    case "tool.called": {
      const { messageId, call, contentIndex } = event;
      const draft = requireDraft(agent, messageId);
      const { id } = call;
      discardPreview(agent, id);
      if (Object.hasOwn(agent.tools, id) || draft.completedBlocks[contentIndex])
        throw new Error("duplicate tool call or completed block");
      agent.pendingCalls = [...agent.pendingCalls, { messageId, call, started: false }];
      agent.draft = {
        ...draft,
        completedBlocks: { ...draft.completedBlocks, [contentIndex]: call },
        message: { ...draft.message, content: [...draft.message.content, call] },
      };
      agent.tools = {
        ...agent.tools,
        [id]: {
          id,
          toolCallId: id,
          toolName: call.name,
          call: { messageId, contentIndex },
          status: "queued",
          facetIds: [],
        },
      };
      showTool(agent, id, timestamp);
      return;
    }
    case "tool.activity":
      if (!pendingCall(agent, event.activity.toolCallId).result)
        activityFacet(agent, event.activity);
      return;
    case "tool.started": {
      const id = event.toolCallId;
      const tool = calledTool(agent, id);
      const pending = pendingCall(agent, id);
      if (pending.started || pending !== agent.pendingCalls.find((call) => !call.result))
        throw new Error("tool cannot start out of order");
      updateCall(agent, { ...pending, started: true });
      agent.tools = { ...agent.tools, [id]: { ...tool, status: "running", startedAt: timestamp } };
      return;
    }
    case "tool.completed": {
      const { result, outcome, activity, resultDetails, cancellation } = event;
      const id = result.toolCallId;
      const tool = calledTool(agent, id);
      const pending = pendingCall(agent, id);
      if (
        pending.result ||
        result.toolName !== pending.call.name ||
        (!pending.started && outcome !== "blocked" && cancellation !== "notStarted")
      )
        throw new Error("invalid tool result");
      updateCall(agent, { ...pending, result });
      agent.tools = {
        ...agent.tools,
        [id]: {
          ...tool,
          status: outcome,
          finishedAt: timestamp,
          ...(cancellation
            ? {
                cancellation,
                ...(result.content[0]?.type === "text" ? { error: result.content[0].text } : {}),
              }
            : {}),
        },
      };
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
        removeFacets(agent, tool.facetIds);
        agent.tools[id] = { ...agent.tools[id]!, facetIds: [] };
      }
      return;
    }
    case "tool.recorded": {
      const { toolCallId: id, messageId } = event;
      const pending = agent.pendingCalls[0];
      if (agent.draft || pending?.call.id !== id || !pending.result)
        throw new Error("tool result is missing or out of order");
      appendMessage(agent, messageId, pending.result);
      agent.tools = {
        ...agent.tools,
        [id]: { ...calledTool(agent, id), resultMessageId: messageId },
      };
      agent.pendingCalls = agent.pendingCalls.slice(1);
      return;
    }
    case "toolRecovery.recorded": {
      const { messageId, toolCallIds, errorMessage, continueOriginalRequest } = event;
      const previous = currentEntries(agent).at(-1);
      if (
        agent.draft ||
        toolCallIds.length !== agent.pendingCalls.length ||
        previous?.message.role !== "assistant" ||
        isModelMessage(previous.message) ||
        previous.id !== agent.pendingCalls[0]?.messageId
      )
        throw new Error("incomplete tool recovery");
      const toolResults = agent.pendingCalls.map((p, index) => {
        if (!p.result || p.call.id !== toolCallIds[index])
          throw new Error("missing or out-of-order recovery result");
        return p.result;
      });
      appendMessage(
        agent,
        messageId,
        buildToolRecoveryUserMessage({
          timestamp,
          errorMessage,
          continueOriginalRequest,
          toolCalls: agent.pendingCalls.map((p) => p.call),
          toolResults,
        }),
        toolResults,
      );
      agent.pendingCalls = [];
      return;
    }
    case "context.compacted": {
      const { messageId, content, throughMessageId } = event;
      const entries = currentEntries(agent);
      const end = entries.findIndex((entry) => entry.id === throughMessageId);
      const boundary = entries[end]?.message;
      if (
        agent.draft ||
        agent.pendingCalls.length ||
        !(
          boundary?.role === "toolResult" ||
          (boundary?.role === "assistant" && isModelMessage(boundary))
        )
      )
        throw new Error("invalid handoff boundary");
      assertUnusedId(agent, messageId);
      const handoff = { id: messageId, message: { role: "user" as const, content, timestamp } };
      agent.windows = [
        ...agent.windows.slice(0, -1),
        { entries: entries.slice(0, end + 1) },
        { entries: [handoff, ...entries.slice(end + 1)] },
      ];
      resetCheckpoint(agent);
      showMessage(agent, messageId, timestamp);
      return;
    }
    case "operation.started": {
      const { operationId: id, kind } = event;
      if (Object.hasOwn(agent.operations, id)) throw new Error("duplicate operation");
      agent.operations = {
        ...agent.operations,
        [id]: { id, kind, status: "running", startedAt: timestamp },
      };
      appendItem(agent, {
        type: "operation",
        id: `operation:${id}`,
        operationId: id,
        createdAt: timestamp,
      });
      return;
    }
    case "operation.finished": {
      const operation = agent.operations[event.operationId];
      if (operation?.status !== "running") throw new Error("unknown active operation");
      agent.operations = {
        ...agent.operations,
        [operation.id]: { ...operation, ...event.outcome, finishedAt: timestamp },
      };
      return;
    }
    case "notice.recorded": {
      const {
        type: _type,
        agentId: _agentId,
        timestamp: _timestamp,
        noticeId: id,
        ...notice
      } = event;
      appendItem(agent, {
        type: "notice",
        id,
        createdAt: timestamp,
        notice,
      });
      return;
    }
  }
}

function updatePending(agent: Agent, messages: Agent["pendingUserMessages"]["messages"]) {
  agent.pendingUserMessages = { revision: agent.pendingUserMessages.revision + 1, messages };
}

function resetCheckpoint(agent: NativeAgent) {
  delete agent.usageCheckpoint;
  agent.usage = { ...agent.usage, contextWindowUsageTokens: 0 };
}

function assertUnusedId(agent: Agent, id: string) {
  if (
    agent.pendingUserMessages.messages.some((input) => input.id === id) ||
    (agent.runtime === "native" &&
      (agent.draft?.id === id ||
        agent.windows.some((window) => window.entries.some((entry) => entry.id === id))))
  )
    throw new Error(`duplicate message '${id}'`);
}

function appendMessage(
  agent: NativeAgent,
  id: string,
  message: Message,
  recoveredResults?: ToolResultMessage[],
) {
  assertUnusedId(agent, id);
  const entry = { id, message, ...(recoveredResults ? { recoveredResults } : {}) };
  agent.windows = agent.windows.with(-1, { entries: [...currentEntries(agent), entry] });
}

function requireDraft(agent: NativeAgent, id: string) {
  if (agent.draft?.id !== id) throw new Error(`no draft for '${id}'`);
  return agent.draft;
}

function updatePreview(
  value: string | undefined,
  update: Extract<Event, { type: "assistant.preview" }>["text"],
) {
  if (!update) return value;
  return "append" in update ? (value ?? "") + update.append : update.replace;
}

function calledTool(agent: NativeAgent, id: string) {
  const tool = agent.tools[id];
  if (!Object.hasOwn(agent.tools, id) || !tool || tool.status === "streaming")
    throw new Error(`unknown tool '${id}'`);
  return tool;
}

function pendingCall(agent: NativeAgent, id: string) {
  const pending = agent.pendingCalls.find((p) => p.call.id === id);
  if (!pending) throw new Error(`unknown pending call '${id}'`);
  return pending;
}

function updateCall(agent: NativeAgent, call: NativeAgent["pendingCalls"][number]) {
  agent.pendingCalls = agent.pendingCalls.map((p) => (p.call.id === call.call.id ? call : p));
}

function activityFacet(
  agent: NativeAgent,
  activity: Extract<Event, { type: "tool.activity" }>["activity"],
) {
  const id = activity.toolCallId;
  const tool = agent.tools[id]!;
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

function removeFacets(agent: NativeAgent, ids: string[]) {
  agent.facets = { ...agent.facets };
  for (const id of ids) delete agent.facets[id];
}

function discardStreamingTools(agent: NativeAgent) {
  for (const tool of Object.values(agent.tools))
    if (tool.status === "streaming") discardPreview(agent, tool.id);
}

function discardPreview(agent: NativeAgent, id: string) {
  const tool = agent.tools[id];
  if (tool?.status !== "streaming") return;
  agent.tools = { ...agent.tools };
  delete agent.tools[id];
  removeFacets(agent, tool.facetIds);
  // Preview order is live only. Admission inserts the durable card at the call's own position.
  const items = agent.timeline.items
    .filter((item) => !(item.type === "tool" && item.toolId === id))
    .map((item, index) => (item.sequence === index + 1 ? item : { ...item, sequence: index + 1 }));
  agent.timeline = { sequence: items.length, items };
}

type Unsequenced<T> = T extends Item ? Omit<T, "sequence"> : never;
function appendItem(agent: NativeAgent, item: Unsequenced<Item>) {
  if (agent.timeline.items.some((entry) => entry.id === item.id))
    throw new Error(`duplicate timeline item '${item.id}'`);
  const sequence = agent.timeline.sequence + 1;
  agent.timeline = { sequence, items: [...agent.timeline.items, { ...item, sequence }] };
}
function showMessage(agent: NativeAgent, messageId: string, createdAt: number) {
  appendItem(agent, { type: "message", id: `message:${messageId}`, messageId, createdAt });
}
function showTool(agent: NativeAgent, toolId: string, createdAt: number) {
  appendItem(agent, { type: "tool", id: `tool:${toolId}`, toolId, createdAt });
}
