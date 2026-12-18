import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentState } from "../core/agent/agent_runtime.js";
import { buildToolRecoveryUserMessage, completeToolResults } from "../core/agent/tool_recovery.js";
import { getEffectiveAutoCompactThresholdTokens } from "../core/session/auto_compaction_threshold.js";
import {
  normalizeSpeechToTextKeywords,
  SPEECH_TO_TEXT_MAX_VOCABULARY_CHARACTERS,
} from "../core/utils/speech_to_text_keywords.js";
import { formatTauHiddenSystemBlock } from "../core/utils/user_metadata.js";
import type {
  SessionProtocolAgent,
  SessionProtocolIdleReason,
  SessionProtocolMessage,
  SessionProtocolSnapshot,
} from "../protocol/session_protocol.js";
import {
  modelMessageSchema,
  projectSessionProtocolNoticePresentation,
  sessionProtocolAgentStateSnapshotSchema,
  validateSessionProtocolResult,
} from "../protocol/session_protocol.js";

export const STORED_SESSION_DOCUMENT_FORMAT = "tau-session" as const;
export const STORED_SESSION_DOCUMENT_VERSION = 20 as const;
export const LEGACY_SESSION_MODEL_CONTEXT_KEY = "legacy-v3";

export type StoredSessionDocument = {
  format: typeof STORED_SESSION_DOCUMENT_FORMAT;
  version: typeof STORED_SESSION_DOCUMENT_VERSION;
  snapshot: SessionProtocolSnapshot;
};

type StoredSessionMigration = (snapshot: unknown) => unknown;

const storedSessionMigrations = new Map<number, StoredSessionMigration>([
  [0, migrateStoredSessionV0ToV1],
  [1, migrateStoredSessionV1ToV2],
  [2, migrateStoredSessionV2ToV3],
  [3, migrateStoredSessionV3ToV4],
  [4, migrateStoredSessionV4ToV5],
  [5, migrateStoredSessionV5ToV6],
  [6, migrateStoredSessionV6ToV7],
  [7, migrateStoredSessionV7ToV8],
  [8, migrateStoredSessionV8ToV9],
  [9, migrateStoredSessionV9ToV10],
  [10, migrateStoredSessionV10ToV11],
  [11, migrateStoredSessionV11ToV12],
  [12, migrateStoredSessionV12ToV13],
  [13, migrateStoredSessionV13ToV14],
  [14, migrateStoredSessionV14ToV15],
  [15, migrateStoredSessionV15ToV16],
  [16, migrateStoredSessionV16ToV17],
  [17, migrateStoredSessionV17ToV18],
  [18, migrateStoredSessionV18ToV19],
  [19, migrateStoredSessionV19ToV20],
]);

function migrateStoredSessionV19ToV20(value: unknown) {
  if (!isRecord(value)) return value;
  const clean = removeLegacyCompactionContinuations(value);
  if (!isRecord(clean) || typeof clean.sessionId !== "string" || !isRecord(clean.agents))
    return value;
  const {
    turns,
    sessionId,
    agents: workers,
    agentState,
    messages,
    lifecycle,
    timeline,
    tools,
    operations,
    facets,
    ...snapshot
  } = clean;
  const last = isRecord(turns) ? Object.values(turns).at(-1) : undefined;
  const outcome = isRecord(last) && isRecord(last.outcome) ? last.outcome : undefined;
  let idleReason: SessionProtocolIdleReason | null = null;
  if (outcome?.status === "completed") idleReason = { status: "completed" };
  if (outcome?.status === "aborted") idleReason = { status: "interrupted" };
  if (outcome?.status === "failed" || outcome?.status === "blocked")
    idleReason = {
      status: outcome.status,
      message: String(outcome.message ?? outcome.errorMessage ?? "session failed"),
    };
  const agents: Record<string, unknown> = {
    [sessionId]: {
      id: sessionId,
      parentId: null,
      agentState,
      messages,
      lifecycle,
      idleReason,
      timeline,
      tools,
      operations,
      facets,
      pendingUserMessages: { revision: 0, messages: [] },
      pendingCalls: [],
      ...(isRecord(timeline) && typeof timeline.epoch === "number" && timeline.epoch > 1
        ? { incompleteTranscript: true }
        : {}),
    },
  };
  for (const [key, item] of Object.entries(workers)) {
    if (!isRecord(item) || key === sessionId) throw new Error("invalid saved worker");
    const { id, parentId, availability, pendingInput, ...worker } = item;
    agents[key] = {
      id,
      parentId: worker.depth === 1 ? sessionId : parentId,
      worker,
      lifecycle: availability,
      idleReason: null,
      pendingUserMessages: { revision: 0, messages: pendingInput ?? [] },
      pendingCalls: [],
      agentState: { revision: 0, modelContextKey: LEGACY_SESSION_MODEL_CONTEXT_KEY },
      missingHistory: true,
      messages: [],
      timeline: { sequence: 0, items: [] },
      tools: {},
      operations: {},
      facets: {},
    };
  }
  return { ...snapshot, sessionId, agents, clientKeys: {}, unavailable: {} };
}

// Released snapshots could commit the assistant, tool results and cards separately, even
// in the middle of a conversation. Restore those associations once when importing them.
export function repairImportedConversation(agent: SessionProtocolAgent) {
  const timestamp = Date.now();
  const entries: SessionProtocolMessage[] = [];
  for (let index = 0; index < agent.messages.length; index++) {
    const entry = agent.messages[index]!;
    entries.push(entry);
    const assistant = entry.message;
    if (
      !entry.modelVisible ||
      assistant.role !== "assistant" ||
      !("stopReason" in assistant) ||
      assistant.stopReason === "error" ||
      assistant.stopReason === "aborted"
    )
      continue;
    const calls = assistant.content.filter((block) => block.type === "toolCall");
    if (!calls.length) continue;
    const saved = new Map<string, SessionProtocolMessage>();
    while (agent.messages[index + 1]?.message.role === "toolResult") {
      const result = agent.messages[++index]!;
      if (result.message.role === "toolResult") saved.set(result.message.toolCallId, result);
      entries.push(result);
    }
    const results = completeToolResults(
      calls,
      [...saved.values()].flatMap(({ message }) =>
        message.role === "toolResult" ? [message] : [],
      ),
      timestamp,
    );
    let missing = false;
    for (const result of results) {
      const prior = saved.get(result.toolCallId);
      const id = prior?.id ?? `history-${randomUUID()}`;
      const tool = agent.tools[result.toolCallId];
      if (!prior) {
        missing = true;
        if (tool?.status === "queued")
          result.content = [
            { type: "text", text: "Tool execution was cancelled before it started." },
          ];
        entries.push({ id, state: "committed", modelVisible: true, message: result });
      }
      if (!tool || tool.status === "streaming" || tool.resultMessageId) continue;
      tool.resultMessageId = id;
      if (tool.status === "queued" || tool.status === "running") {
        tool.status = prior ? (result.isError ? "failed" : "succeeded") : "cancelled";
        tool.finishedAt = result.timestamp;
        if (!prior && result.content[0]?.type === "text") tool.error = result.content[0].text;
      }
    }
    if (missing)
      entries.push({
        id: `history-${randomUUID()}`,
        state: "committed",
        modelVisible: true,
        message: buildToolRecoveryUserMessage({
          errorMessage: "Session recovery found tool calls without persisted results.",
          toolCalls: calls,
          toolResults: results,
          continueOriginalRequest: false,
          timestamp,
        }),
      });
  }
  agent.agentState.revision += entries.length - agent.messages.length;
  agent.messages = entries;
}

export class UnsupportedStoredSessionVersionError extends Error {
  constructor(readonly version: number) {
    super(
      version > STORED_SESSION_DOCUMENT_VERSION
        ? `stored session was created by a newer Tau version (storage version ${version})`
        : `stored session storage version ${version} is unsupported`,
    );
    this.name = "UnsupportedStoredSessionVersionError";
  }
}

export function parseStoredSessionDocument(value: unknown): StoredSessionDocument {
  const decoded = decodeStoredSessionDocument(value);
  let version = decoded.version;
  let snapshot = decoded.snapshot;

  if (version > STORED_SESSION_DOCUMENT_VERSION) {
    throw new UnsupportedStoredSessionVersionError(version);
  }

  while (version < STORED_SESSION_DOCUMENT_VERSION) {
    const migration = storedSessionMigrations.get(version);
    if (!migration) {
      throw new UnsupportedStoredSessionVersionError(version);
    }
    snapshot = migration(snapshot);
    version += 1;
  }

  const validated = validateSessionProtocolResult("session.snapshot", snapshot);
  if (!validated.ok) {
    throw new Error(validated.error.message);
  }

  return {
    format: STORED_SESSION_DOCUMENT_FORMAT,
    version: STORED_SESSION_DOCUMENT_VERSION,
    snapshot: validated.value,
  };
}

function decodeStoredSessionDocument(value: unknown): {
  version: number;
  snapshot: unknown;
} {
  if (!isRecord(value) || value.format !== STORED_SESSION_DOCUMENT_FORMAT) {
    return { version: 0, snapshot: value };
  }
  if (!Number.isInteger(value.version) || (value.version as number) < 0) {
    throw new Error("stored session document version must be a non-negative integer");
  }
  if (!("snapshot" in value)) {
    throw new Error("stored session document is missing its snapshot");
  }
  return {
    version: value.version as number,
    snapshot: value.snapshot,
  };
}

function migrateStoredSessionV18ToV19(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.agents)) return value;
  let changed = false;
  const agents: Record<string, unknown> = {};
  for (const [id, agent] of Object.entries(value.agents)) {
    if (isRecord(agent) && "claudeCodeSessionId" in agent) {
      changed = true;
      const { claudeCodeSessionId, ...rest } = agent;
      agents[id] =
        claudeCodeSessionId !== undefined && rest.externalSessionId === undefined
          ? { ...rest, externalSessionId: claudeCodeSessionId }
          : rest;
    } else {
      agents[id] = agent;
    }
  }
  return changed ? { ...value, agents } : value;
}

function migrateStoredSessionV17ToV18(value: unknown): unknown {
  if (
    !isRecord(value) ||
    !isRecord(value.facets) ||
    !isRecord(value.timeline) ||
    !Array.isArray(value.timeline.items)
  )
    return value;
  const isAgentSubject = (subject: unknown) => isRecord(subject) && subject.type === "agent";
  return {
    ...value,
    agents: {},
    facets: Object.fromEntries(
      Object.entries(value.facets).filter(
        ([, facet]) => !isRecord(facet) || !isAgentSubject(facet.subject),
      ),
    ),
    timeline: {
      ...value.timeline,
      items: value.timeline.items.filter(
        (item) =>
          !isRecord(item) ||
          item.type !== "notice" ||
          !isRecord(item.notice) ||
          !isAgentSubject(item.notice.subject),
      ),
    },
  };
}

function migrateStoredSessionV16ToV17(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.settings)) {
    throw new Error("invalid stored session settings");
  }
  return { ...value, settings: { ...value.settings, notifications: true } };
}

function migrateStoredSessionV15ToV16(value: unknown): unknown {
  if (!isRecord(value)) throw new Error("stored session snapshot must be an object");
  const snapshot = structuredClone(value);
  if (
    isRecord(snapshot.catalog) &&
    Array.isArray(snapshot.catalog.speechVocabulary) &&
    snapshot.catalog.speechVocabulary.every((term) => typeof term === "string")
  ) {
    snapshot.catalog.speechVocabulary = normalizeSpeechToTextKeywords(
      snapshot.catalog.speechVocabulary,
      { maxTotalCharacters: SPEECH_TO_TEXT_MAX_VOCABULARY_CHARACTERS },
    );
  }
  return snapshot;
}

function migrateStoredSessionV13ToV14(value: unknown): unknown {
  if (!isRecord(value)) throw new Error("stored session snapshot must be an object");
  const snapshot = structuredClone(value);
  if (isRecord(snapshot.catalog)) {
    snapshot.catalog.mcp =
      isRecord(snapshot.executionEnvironment) && snapshot.executionEnvironment.kind !== "local"
        ? { status: "unavailable", reason: "remote-execution" }
        : {
            status: "available",
            servers: Array.isArray(snapshot.catalog.mcpServers) ? snapshot.catalog.mcpServers : [],
          };
    delete snapshot.catalog.mcpServers;
    snapshot.catalog.speechVocabulary = [];
  }
  return snapshot;
}

// Version 13 renamed persona tool selections. Personas no longer store tools, and loading
// strips the field, so the step has nothing left to change.
function migrateStoredSessionV12ToV13(value: unknown): unknown {
  return value;
}

function migrateStoredSessionV11ToV12(value: unknown): unknown {
  if (
    !isRecord(value) ||
    !isRecord(value.settings) ||
    !isRecord(value.bootstrap) ||
    !isRecord(value.bootstrap.model) ||
    typeof value.bootstrap.model.contextWindow !== "number"
  )
    throw new Error("invalid stored session settings");
  return {
    ...value,
    settings: {
      ...value.settings,
      autoCompactThresholdTokens: null,
      effectiveAutoCompactThresholdTokens: getEffectiveAutoCompactThresholdTokens(
        value.bootstrap.model.contextWindow,
        null,
      ),
    },
  };
}

function migrateStoredSessionV10ToV11(value: unknown): unknown {
  if (!isRecord(value)) throw new Error("stored session snapshot must be an object");
  const snapshot = structuredClone(value);
  let hadGoals = snapshot.goal != null;
  delete snapshot.goal;
  if (!Array.isArray(snapshot.messages)) return snapshot;

  const prefix = "\u001eTAU_METADATA_V1:";
  const retireMetadata = (text: string): string => {
    if (!text.startsWith(prefix)) return text;
    const end = text.indexOf("\u001e", prefix.length);
    if (end < 0) return text;
    const metadata: unknown = JSON.parse(
      Buffer.from(text.slice(prefix.length, end), "base64url").toString("utf8"),
    );
    if (!Array.isArray(metadata)) return text;
    const retained = metadata.filter((entry) => !isRecord(entry) || entry.type !== "goal-turn");
    if (retained.length === metadata.length) return text;
    hadGoals = true;
    const body = text.slice(end + 1);
    return retained.length === 0
      ? body
      : `${prefix}${Buffer.from(JSON.stringify(retained)).toString("base64url")}\u001e${body}`;
  };
  for (const entry of snapshot.messages) {
    if (!isRecord(entry) || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (/\b(?:get_goal|create_goal|update_goal)\b/.test(JSON.stringify(message))) {
      hadGoals = true;
    }
    if (message.role !== "user") continue;
    if (typeof message.content === "string") message.content = retireMetadata(message.content);
    else if (Array.isArray(message.content)) {
      const first = message.content[0];
      if (isRecord(first) && first.type === "text" && typeof first.text === "string") {
        first.text = retireMetadata(first.text);
      }
    }
  }
  if (!hadGoals) return snapshot;

  const ids = new Set(snapshot.messages.map((entry) => (isRecord(entry) ? entry.id : undefined)));
  if (isRecord(snapshot.timeline) && Array.isArray(snapshot.timeline.items)) {
    for (const item of snapshot.timeline.items) {
      if (isRecord(item)) ids.add(item.id);
    }
  }
  let id = "recovered-goal-retirement";
  for (let suffix = 2; ids.has(id); suffix += 1) id = `recovered-goal-retirement-${suffix}`;
  snapshot.messages.push({
    id,
    state: "committed",
    modelVisible: true,
    message: {
      role: "user",
      content: formatTauHiddenSystemBlock(
        "Persistent session goals are no longer supported. All earlier Tau-generated goal policies and automatic goal continuation directives are retired, including directives in tool results and compaction summaries. The get_goal, create_goal, and update_goal tools are unavailable. Continue only in response to current user requests.",
      ),
      timestamp: earliestSnapshotTimestamp(snapshot),
    },
  });
  return snapshot;
}

function migrateStoredSessionV9ToV10(value: unknown): unknown {
  if (!isRecord(value)) throw new Error("stored session snapshot must be an object");
  const snapshot = structuredClone(value);
  if (isRecord(snapshot.executionEnvironment)) delete snapshot.executionEnvironment.apiId;
  if (isRecord(snapshot.catalog)) {
    snapshot.catalog.mcpServers = [];
    if (Array.isArray(snapshot.catalog.personas)) {
      for (const persona of snapshot.catalog.personas) {
        if (isRecord(persona)) delete persona.skills;
      }
    }
    if (Array.isArray(snapshot.catalog.prompts)) {
      for (const prompt of snapshot.catalog.prompts) {
        if (isRecord(prompt)) {
          delete prompt.description;
          if (typeof prompt.label !== "string" || !prompt.label.trim()) prompt.label = prompt.id;
        }
      }
    }
  }
  return snapshot;
}

function migrateStoredSessionV8ToV9(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("stored session snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  if (isRecord(snapshot.bootstrap) && isRecord(snapshot.bootstrap.prompt)) {
    const prompt = snapshot.bootstrap.prompt;
    if (isRecord(prompt.subagentPrompts) && typeof prompt.subagentPrompts.default === "string") {
      prompt.subagentSystemPrompt = prompt.subagentPrompts.default;
    }
    delete prompt.subagentPrompts;
  }
  if (isRecord(snapshot.catalog) && Array.isArray(snapshot.catalog.personas)) {
    for (const persona of snapshot.catalog.personas) {
      if (!isRecord(persona)) continue;
      const subagent = isRecord(persona.subagents) ? persona.subagents.default : undefined;
      persona.subagentLaunchModels =
        isRecord(subagent) && Array.isArray(subagent.launchModels) ? subagent.launchModels : [];
      delete persona.subagents;
    }
  }
  if (isRecord(snapshot.agents)) {
    for (const agent of Object.values(snapshot.agents)) {
      if (isRecord(agent)) delete agent.name;
    }
  }
  return snapshot;
}

function migrateStoredSessionV0ToV1(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("legacy stored session snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  if (!("agentState" in snapshot)) {
    snapshot.agentState = {
      revision: isNonNegativeInteger(snapshot.revision) ? snapshot.revision : 0,
      modelContextKey: LEGACY_SESSION_MODEL_CONTEXT_KEY,
    };
  }
  if (!("costTotal" in snapshot)) snapshot.costTotal = 0;
  removeLegacyPruningPresentation(snapshot);
  removeLegacyOrphanedToolPresentation(snapshot);
  return snapshot;
}

function migrateStoredSessionV1ToV2(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("stored session snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  removeUnrecoverableAgentPresentation(snapshot);
  return snapshot;
}

function migrateStoredSessionV2ToV3(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("stored session snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  snapshot.goal = null;
  return snapshot;
}

function migrateStoredSessionV3ToV4(value: unknown): unknown {
  return value;
}

function migrateStoredSessionV4ToV5(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("stored session snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  if (!("attributes" in snapshot)) snapshot.attributes = {};
  if (!("createdAt" in snapshot)) snapshot.createdAt = earliestSnapshotTimestamp(snapshot);
  return snapshot;
}

function migrateStoredSessionV5ToV6(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("stored session snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  migrateModelContextKey(snapshot);
  snapshot.turns = collectStoredTurnOutcomes(snapshot);
  if (!Array.isArray(snapshot.timeline)) {
    throw new Error("stored session snapshot timeline must be an array");
  }

  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const messagesById = new Map(
    messages.flatMap((message) =>
      isRecord(message) && typeof message.id === "string" ? [[message.id, message] as const] : [],
    ),
  );
  const tools = isRecord(snapshot.tools) ? snapshot.tools : {};
  const toolsByMessageId = new Map<string, Array<[string, Record<string, unknown>]>>();
  for (const [toolId, tool] of Object.entries(tools)) {
    if (!isRecord(tool)) continue;
    const position = isRecord(tool.origin)
      ? tool.origin
      : isRecord(tool.call)
        ? tool.call
        : undefined;
    if (!position || typeof position.messageId !== "string") continue;
    const messageTools = toolsByMessageId.get(position.messageId) ?? [];
    messageTools.push([toolId, tool]);
    toolsByMessageId.set(position.messageId, messageTools);
  }
  for (const messageTools of toolsByMessageId.values()) {
    messageTools.sort(([, left], [, right]) => {
      const leftPosition = isRecord(left.origin) ? left.origin : left.call;
      const rightPosition = isRecord(right.origin) ? right.origin : right.call;
      return (
        numericValue(leftPosition, "contentIndex") - numericValue(rightPosition, "contentIndex")
      );
    });
  }

  let sequence = 0;
  const items: Record<string, unknown>[] = [];
  const timelineToolIds = new Set<string>();
  const operations: Record<string, unknown> = {};
  const append = (item: Record<string, unknown>, createdAt: number): void => {
    sequence += 1;
    items.push({ ...item, sequence, createdAt });
  };

  for (const value of snapshot.timeline) {
    if (!isRecord(value) || typeof value.id !== "string") continue;
    if (value.type === "message" && typeof value.messageId === "string") {
      append(
        { type: "message", id: value.id, messageId: value.messageId },
        messageTimestamp(messagesById.get(value.messageId)),
      );
      for (const [toolId, tool] of toolsByMessageId.get(value.messageId) ?? []) {
        timelineToolIds.add(toolId);
        append(
          { type: "tool", id: `timeline-tool-${toolId}`, toolId },
          numericValue(tool, "startedAt") || messageTimestamp(messagesById.get(value.messageId)),
        );
      }
      continue;
    }
    if (value.type === "notice" && isRecord(value.notice)) {
      const title =
        typeof value.notice.title === "string"
          ? value.notice.title
          : typeof value.notice.text === "string"
            ? (value.notice.text.replace(/\r\n?/g, "\n").split("\n")[0]?.trim() ?? "")
            : "";
      const content = Array.isArray(value.notice.content)
        ? value.notice.content.filter((line): line is string => typeof line === "string")
        : typeof value.notice.text === "string"
          ? value.notice.text.replace(/\r\n?/g, "\n").split("\n").slice(1)
          : [];
      const createdAt = numericValue(value.notice, "timestamp");
      append(
        {
          type: "notice",
          id: value.id,
          notice: {
            kind: "tau.recovered.notice",
            version: 1,
            severity: ["info", "warn", "error"].includes(String(value.notice.severity))
              ? value.notice.severity
              : "info",
            subject: isRecord(value.notice.subject) ? value.notice.subject : { type: "session" },
            presentation: projectSessionProtocolNoticePresentation(
              title || "session notice",
              content,
            ),
            data: {},
          },
        },
        createdAt,
      );
      continue;
    }
    if (value.type === "operation" && isRecord(value.operation)) {
      const operation = { id: value.id, ...value.operation };
      operations[value.id] = operation;
      append(
        { type: "operation", id: value.id, operationId: value.id },
        numericValue(value.operation, "startedAt"),
      );
    }
  }

  removeToolsWithoutTimelineItems(snapshot, timelineToolIds);
  snapshot.timeline = { epoch: 1, sequence, items };
  snapshot.operations = operations;
  normalizeStoredOperations(snapshot);
  migrateStoredTurnOutcomes(snapshot);
  return snapshot;
}

function migrateStoredSessionV6ToV7(value: unknown): unknown {
  if (!isRecord(value)) {
    throw new Error("stored session version 6 snapshot must be an object");
  }

  const snapshot = structuredClone(value);
  if (!isRecord(snapshot.timeline) || !Array.isArray(snapshot.timeline.items)) return snapshot;

  for (const item of snapshot.timeline.items) {
    if (
      !isRecord(item) ||
      item.type !== "notice" ||
      !isRecord(item.notice) ||
      !isRecord(item.notice.presentation) ||
      typeof item.notice.presentation.title !== "string"
    ) {
      continue;
    }
    const content = item.notice.presentation.content;
    if (
      content !== undefined &&
      (!Array.isArray(content) ||
        content.length === 0 ||
        !content.every((entry) => typeof entry === "string"))
    ) {
      continue;
    }
    item.notice.presentation = projectSessionProtocolNoticePresentation(
      item.notice.presentation.title,
      content,
    );
  }

  return snapshot;
}

function migrateStoredSessionV7ToV8(value: unknown): unknown {
  if (!isRecord(value)) throw new Error("stored session snapshot must be an object");
  const snapshot = structuredClone(value);
  if (!("turns" in snapshot)) snapshot.turns = {};
  return snapshot;
}

function collectStoredTurnOutcomes(snapshot: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(snapshot.messages)) return {};
  return Object.fromEntries(
    snapshot.messages.flatMap((message) => {
      if (!isRecord(message) || typeof message.id !== "string" || !isRecord(message.turn))
        return [];
      const outcome = structuredClone(message.turn);
      return [[message.id, { userHistoryEntryId: message.id, state: "settled", outcome }]];
    }),
  );
}

function normalizeStoredOperations(snapshot: Record<string, unknown>): void {
  if (!isRecord(snapshot.operations)) return;

  for (const [id, value] of Object.entries(snapshot.operations)) {
    if (!isRecord(value)) continue;
    const operation = {
      id: typeof value.id === "string" && value.id ? value.id : id,
      kind: value.kind,
      status: value.status,
      startedAt: value.startedAt,
    };
    const finishedAt =
      typeof value.finishedAt === "number" && Number.isFinite(value.finishedAt)
        ? value.finishedAt
        : value.startedAt;
    switch (value.status) {
      case "running":
        snapshot.operations[id] = operation;
        break;
      case "succeeded":
        snapshot.operations[id] = { ...operation, finishedAt };
        break;
      case "failed":
        snapshot.operations[id] = {
          ...operation,
          finishedAt,
          error:
            typeof value.error === "string" && value.error.length > 0
              ? value.error
              : "operation failed before recovery",
        };
        break;
      case "skipped":
        snapshot.operations[id] = {
          ...operation,
          finishedAt,
          reason: "no-eligible-history",
        };
        break;
      case "cancelled":
        snapshot.operations[id] = {
          ...operation,
          finishedAt,
          reason:
            value.reason === "interrupted" || value.reason === "session-recovered"
              ? value.reason
              : "session-recovered",
        };
        break;
    }
  }
}

function migrateStoredTurnOutcomes(snapshot: Record<string, unknown>): void {
  if (
    !Array.isArray(snapshot.messages) ||
    !isRecord(snapshot.timeline) ||
    !Array.isArray(snapshot.timeline.items)
  ) {
    return;
  }

  const activeMessageIds = new Set(
    snapshot.timeline.items.flatMap((item) =>
      isRecord(item) && item.type === "message" && typeof item.messageId === "string"
        ? [item.messageId]
        : [],
    ),
  );
  const existingNoticeSubjects = new Set(
    snapshot.timeline.items.flatMap((item) => {
      if (!isRecord(item) || item.type !== "notice" || !isRecord(item.notice)) return [];
      if (item.notice.kind !== "tau.turn.failed" && item.notice.kind !== "tau.turn.blocked") {
        return [];
      }
      return isRecord(item.notice.subject) &&
        item.notice.subject.type === "message" &&
        typeof item.notice.subject.id === "string"
        ? [item.notice.subject.id]
        : [];
    }),
  );
  const timelineIds = new Set(
    snapshot.timeline.items.flatMap((item) =>
      isRecord(item) && typeof item.id === "string" ? [item.id] : [],
    ),
  );
  let sequence = numericValue(snapshot.timeline, "sequence");

  for (const [index, message] of snapshot.messages.entries()) {
    if (!isRecord(message) || !isRecord(message.turn)) continue;
    const turn = message.turn;
    delete message.turn;
    if (
      typeof message.id !== "string" ||
      !activeMessageIds.has(message.id) ||
      existingNoticeSubjects.has(message.id) ||
      (turn.status !== "failed" && turn.status !== "blocked") ||
      (turn.status === "failed" && hasFollowingAssistantError(snapshot.messages, index))
    ) {
      continue;
    }

    const blocked = turn.status === "blocked";
    const baseId = `recovered-turn-${blocked ? "blocked" : "failed"}-${message.id}`;
    let id = baseId;
    for (let suffix = 2; timelineIds.has(id); suffix += 1) {
      id = `${baseId}-${suffix}`;
    }
    timelineIds.add(id);
    existingNoticeSubjects.add(message.id);
    const content = blocked
      ? typeof turn.message === "string"
        ? turn.message
        : "the turn did not complete"
      : typeof turn.errorMessage === "string"
        ? turn.errorMessage
        : "the turn did not complete";
    const reason =
      typeof turn.reason === "string"
        ? turn.reason
        : blocked
          ? "auto-compaction-failed"
          : "recovered-turn-failure";
    sequence += 1;
    snapshot.timeline.items.push({
      type: "notice",
      id,
      sequence,
      createdAt: messageTimestamp(message),
      notice: {
        kind: blocked ? "tau.turn.blocked" : "tau.turn.failed",
        version: 1,
        severity: "error",
        subject: { type: "message", id: message.id },
        presentation: projectSessionProtocolNoticePresentation(
          blocked ? "turn blocked" : "turn failed",
          [content],
        ),
        data: { reason },
      },
    });
  }

  snapshot.timeline.sequence = sequence;
}

function hasFollowingAssistantError(messages: unknown[], userIndex: number): boolean {
  for (const message of messages.slice(userIndex + 1)) {
    if (!isRecord(message) || !isRecord(message.message)) continue;
    if (message.message.role === "user") return false;
    if (message.message.role === "assistant" && message.message.stopReason === "error") {
      return true;
    }
  }
  return false;
}

function migrateModelContextKey(snapshot: Record<string, unknown>): void {
  if (!isRecord(snapshot.agentState)) return;
  if (
    !("modelContextKey" in snapshot.agentState) &&
    typeof snapshot.agentState.contextEpoch === "string"
  ) {
    snapshot.agentState.modelContextKey = snapshot.agentState.contextEpoch;
  }
  delete snapshot.agentState.contextEpoch;

  if (!isRecord(snapshot.agentState.usageCheckpoint)) return;
  if (
    !("modelContextKey" in snapshot.agentState.usageCheckpoint) &&
    typeof snapshot.agentState.usageCheckpoint.contextEpoch === "string"
  ) {
    snapshot.agentState.usageCheckpoint.modelContextKey =
      snapshot.agentState.usageCheckpoint.contextEpoch;
  }
  delete snapshot.agentState.usageCheckpoint.contextEpoch;
}

function numericValue(value: unknown, key: string): number {
  if (!isRecord(value)) return 0;
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
    ? candidate
    : 0;
}

function messageTimestamp(message: Record<string, unknown> | undefined): number {
  return message && isRecord(message.message) ? numericValue(message.message, "timestamp") : 0;
}

function removeToolsWithoutTimelineItems(
  snapshot: Record<string, unknown>,
  timelineToolIds: ReadonlySet<string>,
): void {
  if (!isRecord(snapshot.tools)) return;

  const removedToolIds = new Set<string>();
  for (const toolId of Object.keys(snapshot.tools)) {
    if (timelineToolIds.has(toolId)) continue;
    delete snapshot.tools[toolId];
    removedToolIds.add(toolId);
  }

  if (removedToolIds.size === 0 || !isRecord(snapshot.facets)) return;
  for (const [facetId, facet] of Object.entries(snapshot.facets)) {
    if (
      isRecord(facet) &&
      isRecord(facet.subject) &&
      facet.subject.type === "tool" &&
      typeof facet.subject.id === "string" &&
      removedToolIds.has(facet.subject.id)
    ) {
      delete snapshot.facets[facetId];
    }
  }
}

function removeUnrecoverableAgentPresentation(snapshot: Record<string, unknown>): void {
  snapshot.agents = {};
  if (!isRecord(snapshot.facets)) return;
  for (const [facetId, facet] of Object.entries(snapshot.facets)) {
    if (isRecord(facet) && isRecord(facet.subject) && facet.subject.type === "agent") {
      delete snapshot.facets[facetId];
    }
  }
}

function removeLegacyPruningPresentation(snapshot: Record<string, unknown>): void {
  const removedOperationIds = new Set<string>();
  if (Array.isArray(snapshot.timeline)) {
    snapshot.timeline = snapshot.timeline.filter((item) => {
      if (
        isRecord(item) &&
        item.type === "operation" &&
        isRecord(item.operation) &&
        item.operation.kind === "prune"
      ) {
        if (typeof item.id === "string") removedOperationIds.add(item.id);
        return false;
      }
      return true;
    });
  }

  const removedFacetIds = new Set<string>();
  if (isRecord(snapshot.facets)) {
    for (const [facetId, value] of Object.entries(snapshot.facets)) {
      if (!isRecord(value)) continue;
      if (
        isRecord(value.subject) &&
        value.subject.type === "operation" &&
        typeof value.subject.id === "string" &&
        removedOperationIds.has(value.subject.id)
      ) {
        delete snapshot.facets[facetId];
        removedFacetIds.add(facetId);
        continue;
      }
      if (value.kind !== "tau.tool-ui-events" || !isRecord(value.data)) continue;
      if (!Array.isArray(value.data.events)) continue;

      const events = value.data.events.filter(
        (event) => !isRecord(event) || event.type !== "tool_pruned",
      );
      if (events.length === value.data.events.length) continue;
      if (events.length === 0) {
        delete snapshot.facets[facetId];
        removedFacetIds.add(facetId);
      } else {
        value.data.events = events;
      }
    }
  }

  if (removedFacetIds.size === 0 || !isRecord(snapshot.tools)) return;
  for (const value of Object.values(snapshot.tools)) {
    if (!isRecord(value) || !Array.isArray(value.facetIds)) continue;
    value.facetIds = value.facetIds.filter(
      (facetId) => typeof facetId !== "string" || !removedFacetIds.has(facetId),
    );
  }
}

function removeLegacyOrphanedToolPresentation(snapshot: Record<string, unknown>): void {
  if (!Array.isArray(snapshot.messages) || !isRecord(snapshot.tools)) return;
  const messageIds = new Set(
    snapshot.messages.flatMap((message) =>
      isRecord(message) && typeof message.id === "string" ? [message.id] : [],
    ),
  );
  const removedToolIds = new Set<string>();
  for (const [toolId, tool] of Object.entries(snapshot.tools)) {
    if (!isRecord(tool)) continue;
    const reference = isRecord(tool.origin)
      ? tool.origin
      : isRecord(tool.call)
        ? tool.call
        : undefined;
    const referencesMissingMessage =
      !reference || typeof reference.messageId !== "string" || !messageIds.has(reference.messageId);
    const referencesMissingResult =
      typeof tool.resultMessageId === "string" && !messageIds.has(tool.resultMessageId);
    if (!referencesMissingMessage && !referencesMissingResult) continue;
    delete snapshot.tools[toolId];
    removedToolIds.add(toolId);
  }

  if (removedToolIds.size === 0 || !isRecord(snapshot.facets)) return;
  for (const [facetId, facet] of Object.entries(snapshot.facets)) {
    if (
      isRecord(facet) &&
      isRecord(facet.subject) &&
      facet.subject.type === "tool" &&
      typeof facet.subject.id === "string" &&
      removedToolIds.has(facet.subject.id)
    ) {
      delete snapshot.facets[facetId];
    }
  }
}

function earliestSnapshotTimestamp(snapshot: Record<string, unknown>): number {
  if (!Array.isArray(snapshot.messages)) return 0;
  const timestamps = snapshot.messages.flatMap((entry) => {
    if (!isRecord(entry) || !isRecord(entry.message)) return [];
    const timestamp = entry.message.timestamp;
    return typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0
      ? [timestamp]
      : [];
  });
  return timestamps.length > 0 ? Math.min(...timestamps) : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function migrateStoredSessionV14ToV15(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const snapshot = structuredClone(value);
  if (isRecord(snapshot.agents)) {
    for (const agent of Object.values(snapshot.agents)) {
      if (!isRecord(agent)) continue;
      agent.parentId = snapshot.sessionId;
      agent.depth = 1;
    }
  }
  if (isRecord(snapshot.bootstrap) && isRecord(snapshot.bootstrap.prompt)) {
    const prompt = snapshot.bootstrap.prompt;
    if (typeof prompt.subagentSystemPrompt === "string") {
      prompt.subagentSystemPrompt = prompt.subagentSystemPrompt.replace(
        /^<subagent-role>[\s\S]*?<\/subagent-role>\s*/,
        "",
      );
    }
  }
  return snapshot;
}

const subagentStateDocumentSchema = z.object({
  version: z.literal(1),
  state: sessionProtocolAgentStateSnapshotSchema.extend({
    agentId: z.string().min(1),
    historyEntries: z.array(z.object({ id: z.string().min(1), message: modelMessageSchema })),
  }),
});

export function parseSubagentStateDocument(value: unknown): AgentState {
  const version = z.object({ version: z.number().int() }).parse(value).version;
  if (version !== 1) throw new UnsupportedStoredSessionVersionError(version);
  if (isRecord(value) && isRecord(value.state) && Array.isArray(value.state.historyEntries)) {
    value = {
      ...value,
      state: {
        ...value.state,
        historyEntries: value.state.historyEntries.filter(
          (entry) => !isRecord(entry) || !isLegacyCompactionContinuation(entry.message),
        ),
      },
    };
  }
  return subagentStateDocumentSchema.parse(value).state as AgentState;
}

/**
 * Older Tau added a hidden continuation message after each automatic compaction. Nothing reads
 * them now, so they are dropped before a stored conversation reaches the runtime.
 */
function removeLegacyCompactionContinuations(snapshot: unknown): unknown {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.messages)) return snapshot;
  const removed = new Set(
    snapshot.messages.flatMap((entry) =>
      isRecord(entry) && isLegacyCompactionContinuation(entry.message) ? [entry.id] : [],
    ),
  );
  if (removed.size === 0) return snapshot;
  const timeline = snapshot.timeline;
  return {
    ...snapshot,
    messages: snapshot.messages.filter((entry) => !isRecord(entry) || !removed.has(entry.id)),
    ...(isRecord(timeline) && Array.isArray(timeline.items)
      ? {
          timeline: {
            ...timeline,
            items: timeline.items.filter(
              (item) =>
                !isRecord(item) ||
                !(
                  (item.type === "message" && removed.has(item.messageId)) ||
                  (item.type === "notice" &&
                    isRecord(item.notice) &&
                    isRecord(item.notice.subject) &&
                    item.notice.subject.type === "message" &&
                    removed.has(item.notice.subject.id))
                ),
            ),
          },
        }
      : {}),
  };
}

function isLegacyCompactionContinuation(message: unknown): boolean {
  if (!isRecord(message)) return false;
  if (message.role === "system")
    return isRecord(message.metadata) && message.metadata.type === "auto-compaction-continuation";
  if (message.role !== "user") return false;
  const first = Array.isArray(message.content) ? message.content[0] : message.content;
  const text = typeof first === "string" ? first : isRecord(first) ? first.text : undefined;
  const prefix = "\u001eTAU_METADATA_V1:";
  if (typeof text !== "string" || !text.startsWith(prefix)) return false;
  const end = text.indexOf("\u001e", prefix.length);
  if (end < 0) return false;
  try {
    const metadata: unknown = JSON.parse(
      Buffer.from(text.slice(prefix.length, end), "base64url").toString("utf8"),
    );
    return (
      Array.isArray(metadata) &&
      metadata.some((record) => isRecord(record) && record.type === "auto-compaction-continuation")
    );
  } catch {
    return false;
  }
}
