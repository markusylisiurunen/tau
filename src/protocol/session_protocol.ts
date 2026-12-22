import type {
  Api,
  AssistantMessage,
  ImageContent,
  Message,
  Model,
  SystemMessage,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { type ZodError, z } from "zod";
import { MODEL_IMAGE_MAX_BYTES, SUPPORTED_IMAGE_TYPES } from "../core/utils/model_image.js";
import {
  SPEECH_TO_TEXT_MAX_KEYWORDS,
  SPEECH_TO_TEXT_MAX_VOCABULARY_CHARACTERS,
  speechToTextKeywordSchema,
} from "../core/utils/speech_to_text_keywords.js";
import {
  type AutomationCommand,
  type AutomationInstance,
  type AutomationRun,
  type AutomationRunSummary,
  type AutomationStatus,
  automationCommand,
  automationId,
  automationInstance,
  automationRun,
  automationRunSummary,
  automationStatus,
} from "./automations.js";
import { environmentVariablesSchema } from "./environment_variables.js";
import {
  type InboxEntry,
  inboxChange,
  inboxEntry,
  MAX_INBOX_ENTRIES,
  type NotificationBatch,
  notificationBatch,
} from "./notifications.js";

export const SESSION_PROTOCOL_VERSION = 23 as const;
export const MIN_AUTO_COMPACT_THRESHOLD_TOKENS = 50_000;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES = 16;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_CONTENT_BLOCKS = 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGE_BYTES = MODEL_IMAGE_MAX_BYTES;
export const SESSION_PROTOCOL_MAX_EXEC_CAPTURE_BYTES = 24 * 1024 * 1024;
export const SESSION_PROTOCOL_MAX_EXEC_STDIN_BYTES = 16 * 1024 * 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES = 1024 * 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_LABEL_BYTES = 16 * 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_SUBJECT_BYTES = 256 * 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAILS = 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAIL_BYTES = 256 * 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_METADATA = 1024;
export const SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_METADATA_VALUE_BYTES = 16 * 1024;
export const SESSION_PROTOCOL_MAX_ATTRIBUTE_VALUE_CHARS = 1_024;
export const SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES = 64;
export const SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES = 512;
export const SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES = 4 * 1024;
export const SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES = 32 * 1024;
export const SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES = 32 * 1024;
export const SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES = 8 * 1024;
export const SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES = 32 * 1024;

const SESSION_PROTOCOL_NOTICE_TITLE_MAX_CHARS = 512;
export const SESSION_PROTOCOL_NOTICE_CONTENT_MAX_ENTRIES = 16;
const SESSION_PROTOCOL_NOTICE_CONTENT_ENTRY_MAX_CHARS = 4_096;
const UTF8_ENCODER = new TextEncoder();

export const SESSION_PROTOCOL_MAX_RETENTION_MS = 2_147_483_647;

export const SESSION_PROTOCOL_METHODS = [
  "initialize",
  "session.create",
  "session.list",
  "session.setRetention",
  "session.loadStatus",
  "session.collect",
  "session.observe",
  "session.unobserve",
  "session.send",
  "session.cancelPendingMessages",
  "session.retry",
  "session.exec",
  "session.cancelExec",
  "session.sample",
  "session.interrupt",
  "session.snapshot",
  "session.setReasoning",
  "session.setAutoCompactThreshold",
  "session.setPersona",
  "session.resolvePrompt",
  "session.autocompletePaths",
  "session.reload",
  "session.notify",
  "session.cancelNotification",
  "session.processPendingNotifications",
  "session.automations",
  "session.listAutomationRuns",
  "session.readAutomationRun",
  "session.compact",
  "session.interruptSubagent",
  "session.ephemeral.create",
  "session.ephemeral.submit",
  "session.ephemeral.close",
  "session.clientTool.ack",
  "session.clientTool.result",
] as const;

const SESSION_PROTOCOL_METHOD_SET: ReadonlySet<string> = new Set(SESSION_PROTOCOL_METHODS);

function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : undefined;
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export type SessionProtocolMethod = (typeof SESSION_PROTOCOL_METHODS)[number];

export const SESSION_PROTOCOL_ERROR_CODES = {
  parseError: "parse_error",
  invalidRequest: "invalid_request",
  methodNotFound: "method_not_found",
  invalidParams: "invalid_params",
  notFound: "not_found",
  busy: "busy",
  cancelled: "cancelled",
  internalError: "internal_error",
} as const;

export type SessionProtocolErrorCode =
  (typeof SESSION_PROTOCOL_ERROR_CODES)[keyof typeof SESSION_PROTOCOL_ERROR_CODES];

const SESSION_PROTOCOL_ERROR_CODE_VALUES = [
  SESSION_PROTOCOL_ERROR_CODES.parseError,
  SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
  SESSION_PROTOCOL_ERROR_CODES.methodNotFound,
  SESSION_PROTOCOL_ERROR_CODES.invalidParams,
  SESSION_PROTOCOL_ERROR_CODES.notFound,
  SESSION_PROTOCOL_ERROR_CODES.busy,
  SESSION_PROTOCOL_ERROR_CODES.cancelled,
  SESSION_PROTOCOL_ERROR_CODES.internalError,
] as const;

export type SessionProtocolRequestId = string;

export type SessionProtocolClientToolDefinition = {
  name: string;
  description: string;
  parameters: unknown;
  executionTimeoutMs?: number | null;
};

export type SessionProtocolInitializeParams = {
  client: {
    name: string;
    version: string;
    tools?: SessionProtocolClientToolDefinition[];
  };
};

export type SessionProtocolLocalExecutionEnvironmentInput = {
  kind: "local";
  cwd: string;
  env?: Record<string, string>;
};

export type SessionProtocolFlySpriteExecutionEnvironmentInput = {
  kind: "fly-sprite";
  spriteName: string;
  cwd: string;
};

export type SessionProtocolExecutionEnvironmentInput =
  SessionProtocolLocalExecutionEnvironmentInput | SessionProtocolFlySpriteExecutionEnvironmentInput;

export type SessionProtocolCreateParams = {
  executionEnvironment: SessionProtocolExecutionEnvironmentInput;
  attributes: Record<string, string>;
  personaId?: string;
  autoCompactThresholdTokens?: number | null;
  reasoning?: SessionProtocolReasoningEffort;
  /**
   * Whether the main agent gets notifications, such as finished subagents, and starts a turn on
   * its own for them. Defaults to true.
   */
  notifications?: boolean;
  /** Whether agents and clients can run session automations. Defaults to true. */
  automations?: boolean;
};
export type SessionProtocolSetRetentionParams = {
  sessionId: string;
  durationMs: number | null;
};

export type SessionProtocolListParams = Record<string, never>;
export type SessionProtocolSessionIdParams = {
  sessionId: string;
};
export type SessionProtocolUnobserveParams = SessionProtocolSessionIdParams;
export type SessionProtocolSendParams = SessionProtocolSessionIdParams & {
  text: string;
  mode: "steer" | "queue" | "record";
  clientKey?: string;
};
export type SessionProtocolCancelPendingMessagesParams = SessionProtocolSessionIdParams;
export type SessionProtocolRetryParams = SessionProtocolSessionIdParams;
export type SessionProtocolExecParams = SessionProtocolSessionIdParams & {
  execId: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  stdinBase64?: string;
  cwd?: string;
  timeoutMs?: number;
  maxCaptureBytes?: number;
};
export type SessionProtocolCancelExecParams = SessionProtocolSessionIdParams & {
  execId: string;
};
export type SessionProtocolSampleContext = {
  systemPrompt: string;
  messages: Message[];
  tools?: Tool[];
};
export type SessionProtocolSampleOptions = {
  reasoning?: SessionProtocolReasoningEffort;
  maxTokens?: number;
};
export type SessionProtocolSampleParams = SessionProtocolSessionIdParams & {
  context: SessionProtocolSampleContext;
  options: SessionProtocolSampleOptions;
};

export type SessionProtocolSetAutoCompactThresholdParams = SessionProtocolSessionIdParams & {
  thresholdTokens: number | null;
};

export type SessionProtocolSetReasoningParams = SessionProtocolSessionIdParams & {
  reasoning: SessionProtocolReasoningEffort;
};
export type SessionProtocolPersonaOverrides = {
  reasoning?: SessionProtocolReasoningEffort;
  autoCompactThresholdTokens?: number;
};
export type SessionProtocolSetPersonaParams = SessionProtocolSessionIdParams &
  SessionProtocolPersonaOverrides & {
    personaId: string | null;
  };
export type SessionProtocolSettingsUpdateResult = {
  revision: number;
  settings: SessionProtocolSettingsSnapshot;
};
export type SessionProtocolResolvePromptParams = SessionProtocolSessionIdParams & {
  promptId: string;
};
export type SessionProtocolAutocompletePathsParams = SessionProtocolSessionIdParams & {
  query: string;
  limit: number;
};
export type SessionProtocolReloadParams = SessionProtocolSessionIdParams;
export type SessionProtocolCompactParams = SessionProtocolSessionIdParams;
export type SessionProtocolInterruptSubagentParams = SessionProtocolSessionIdParams & {
  subagentId: string;
};
export type SessionProtocolEphemeralCreateParams = SessionProtocolSessionIdParams & {
  workingDirectory?: string;
  instructions: string;
  reasoning?: SessionProtocolReasoningEffort;
};
export type SessionProtocolEphemeralSubmitParams = SessionProtocolSessionIdParams & {
  contextId: string;
  threadId: string;
  forkFromThreadId?: string;
  message: string;
  reasoning?: SessionProtocolReasoningEffort;
};
export type SessionProtocolEphemeralCloseParams = SessionProtocolSessionIdParams & {
  contextId: string;
};
export type SessionProtocolClientToolPresentation = {
  subject?: string;
  subjectWrap?: "word" | "character";
  details?: Array<{
    text: string;
    tone?: "added" | "removed";
    wrap?: "word" | "character";
  }>;
  metadata?: string[];
};
export type SessionProtocolClientToolAckParams = SessionProtocolSessionIdParams & {
  callId: string;
  presentation?: SessionProtocolClientToolPresentation;
};
export type SessionProtocolClientToolResult =
  | {
      ok: true;
      content: Array<TextContent | ImageContent>;
      presentation?: SessionProtocolClientToolPresentation;
    }
  | {
      ok: false;
      error: string;
      presentation?: SessionProtocolClientToolPresentation;
    };
export type SessionProtocolClientToolResultParams = SessionProtocolSessionIdParams & {
  callId: string;
} & SessionProtocolClientToolResult;

export type SessionProtocolParamsByMethod = {
  initialize: SessionProtocolInitializeParams;
  "session.create": SessionProtocolCreateParams;
  "session.list": SessionProtocolListParams;
  "session.setRetention": SessionProtocolSetRetentionParams;
  "session.loadStatus": SessionProtocolSessionIdParams;
  "session.collect": SessionProtocolSessionIdParams;
  "session.observe": SessionProtocolSessionIdParams;
  "session.unobserve": SessionProtocolUnobserveParams;
  "session.send": SessionProtocolSendParams;
  "session.cancelPendingMessages": SessionProtocolCancelPendingMessagesParams;
  "session.retry": SessionProtocolRetryParams;
  "session.exec": SessionProtocolExecParams;
  "session.cancelExec": SessionProtocolCancelExecParams;
  "session.sample": SessionProtocolSampleParams;
  "session.interrupt": SessionProtocolSessionIdParams;
  "session.snapshot": SessionProtocolSessionIdParams;
  "session.setReasoning": SessionProtocolSetReasoningParams;
  "session.setAutoCompactThreshold": SessionProtocolSetAutoCompactThresholdParams;
  "session.setPersona": SessionProtocolSetPersonaParams;
  "session.resolvePrompt": SessionProtocolResolvePromptParams;
  "session.autocompletePaths": SessionProtocolAutocompletePathsParams;
  "session.reload": SessionProtocolReloadParams;
  "session.notify": SessionProtocolSessionIdParams & { messages: NotificationBatch };
  "session.cancelNotification": SessionProtocolSessionIdParams & { notificationId: string };
  "session.processPendingNotifications": SessionProtocolSessionIdParams;
  "session.automations": SessionProtocolSessionIdParams & { command: AutomationCommand };
  "session.listAutomationRuns": SessionProtocolSessionIdParams & { instanceId?: string };
  "session.readAutomationRun": SessionProtocolSessionIdParams & { runId: string };
  "session.compact": SessionProtocolCompactParams;
  "session.interruptSubagent": SessionProtocolInterruptSubagentParams;
  "session.ephemeral.create": SessionProtocolEphemeralCreateParams;
  "session.ephemeral.submit": SessionProtocolEphemeralSubmitParams;
  "session.ephemeral.close": SessionProtocolEphemeralCloseParams;
  "session.clientTool.ack": SessionProtocolClientToolAckParams;
  "session.clientTool.result": SessionProtocolClientToolResultParams;
};

export type SessionProtocolInitializeResult = {
  protocolVersion: typeof SESSION_PROTOCOL_VERSION;
  methods: SessionProtocolMethod[];
  alreadyInitialized: boolean;
};

export type SessionProtocolIdleReason = z.infer<typeof sessionProtocolIdleReasonSchema>;

export type SessionProtocolSendResult = { messageId: string };

export type SessionProtocolPendingUserMessage = {
  id: string;
  mode: SessionProtocolSendParams["mode"];
  content: TextContent[];
};

export type SessionProtocolPendingUserMessagesState = {
  revision: number;
  messages: SessionProtocolPendingUserMessage[];
};

export type SessionProtocolSubagentActivity =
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
        subjectWrap: "word" | "character";
        details: Array<{
          text: string;
          tone?: "added" | "removed";
          wrap: "word" | "character";
        }>;
        metadata: string[];
      };
    }
  | {
      type: "notice";
      severity: "info" | "warn" | "error";
      title: string;
      content?: string[];
    };

export type SessionProtocolSubagentActivitiesAgentState = {
  runRevision: number;
  activities: SessionProtocolSubagentActivity[];
};

export type SessionProtocolSubagentActivitiesState = {
  revision: number;
  agents: Record<string, SessionProtocolSubagentActivitiesAgentState>;
};

export type SessionProtocolSubagentActivitiesEvent =
  | {
      type: "agent.set";
      agentId: string;
      state: SessionProtocolSubagentActivitiesAgentState;
    }
  | { type: "agent.remove"; agentId: string };

export type SessionProtocolCreateResult = {
  sessionId: string;
};

export type SessionProtocolObserveResult = {
  snapshot: SessionProtocolSnapshot;
  subagentActivities: SessionProtocolSubagentActivitiesState;
};

export type SessionProtocolCancelPendingMessagesResult = {
  cancelled: SessionProtocolPendingUserMessage[];
};

export type SessionProtocolRetryResult = Record<string, never>;

export type SessionProtocolExecResult = {
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  closeSignal: string | null;
};

export type SessionProtocolCancelExecResult = {
  cancelled: boolean;
};

export type SessionProtocolSampleResult = {
  message: AssistantMessage;
};

export type SessionProtocolSessionLifecycle = "idle" | "running";

export type SessionProtocolSessionSummary = {
  sessionId: string;
  lifecycle: SessionProtocolSessionLifecycle;
};

export type SessionProtocolListResult = {
  sessions: SessionProtocolSessionSummary[];
};

export type SessionProtocolMessage = {
  id: string;
  message: Message;
  /** Results behind a recovery instruction. They are not separate model messages. */
  recoveredResults?: ToolResultMessage[];
};
export type SessionProtocolWindow = { entries: SessionProtocolMessage[] };

export type SessionProtocolDraft = {
  id: string;
  message: Pick<AssistantMessage, "role" | "content" | "timestamp">;
  modelContextKey: string;
  completedBlocks: Record<string, TextContent | ToolCall>;
};

export type SessionProtocolSubject =
  | { type: "session" }
  | { type: "message"; id: string }
  | { type: "tool"; id: string }
  | { type: "agent"; id: string }
  | { type: "operation"; id: string };

export type SessionProtocolTimelineNotice = z.infer<typeof sessionProtocolNoticeSchema>;

export function projectSessionProtocolNoticePresentation(
  title: string,
  content?: readonly string[],
): Pick<SessionProtocolTimelineNotice, "title" | "content"> {
  const projectedContent = content
    ? content
        .slice(0, SESSION_PROTOCOL_NOTICE_CONTENT_MAX_ENTRIES)
        .map((entry) => truncateNoticeText(entry, SESSION_PROTOCOL_NOTICE_CONTENT_ENTRY_MAX_CHARS))
    : [];
  return {
    title: truncateNoticeText(title, SESSION_PROTOCOL_NOTICE_TITLE_MAX_CHARS),
    ...(projectedContent.length > 0 ? { content: projectedContent } : {}),
  };
}

export function projectSessionProtocolSubagentActivity(
  activity: SessionProtocolSubagentActivity,
): SessionProtocolSubagentActivity {
  if (activity.type === "assistant") {
    return {
      type: "assistant",
      text: truncateUtf8Middle(activity.text, SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES),
    };
  }
  if (activity.type === "notice") {
    const content = activity.content
      ? truncateSubagentTextValues(
          activity.content,
          SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES,
        )
      : [];
    return {
      type: "notice",
      severity: activity.severity,
      title: truncateUtf8Middle(activity.title, SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES),
      ...(content.length > 0 ? { content } : {}),
    };
  }

  const toolName = activity.toolName.replace(/\s+/g, " ").trim() || "(invalid tool name)";
  return {
    type: "tool",
    toolName: truncateUtf8Middle(toolName, SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES),
    outcome: activity.outcome,
    presentation: {
      action: truncateUtf8Middle(
        activity.presentation.action,
        SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
      ),
      ...(activity.presentation.operation
        ? {
            operation: truncateUtf8Middle(
              activity.presentation.operation,
              SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
            ),
          }
        : {}),
      subject: truncateUtf8Middle(
        activity.presentation.subject,
        SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES,
      ),
      subjectWrap: activity.presentation.subjectWrap,
      details: truncateSubagentActivityDetails(activity.presentation.details),
      metadata: truncateSubagentTextValues(
        activity.presentation.metadata,
        SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES,
      ),
    },
  };
}

type SessionProtocolSubagentToolDetails = Extract<
  SessionProtocolSubagentActivity,
  { type: "tool" }
>["presentation"]["details"];

function truncateSubagentActivityDetails(
  details: SessionProtocolSubagentToolDetails,
): SessionProtocolSubagentToolDetails {
  return truncateSubagentTextEntries(
    details,
    SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES,
    (omitted) => ({
      text: `…${omitted} more ${omitted === 1 ? "line" : "lines"}…`,
      wrap: "word",
    }),
  );
}

function truncateSubagentTextValues(values: readonly string[], maxBytes: number): string[] {
  return truncateSubagentTextEntries(
    values.map((text) => ({ text })),
    maxBytes,
    (omitted) => ({
      text: `…${omitted} more ${omitted === 1 ? "entry" : "entries"}…`,
    }),
  ).map((entry) => entry.text);
}

function truncateSubagentTextEntries<T extends { text: string }>(
  entries: readonly T[],
  maxBytes: number,
  omission: (omitted: number) => T,
): T[] {
  const cloned = structuredClone(entries) as T[];
  if (subagentTextEntriesBytes(cloned) <= maxBytes) {
    return cloned;
  }

  const perEntryBytes =
    cloned.length === 1
      ? maxBytes
      : cloned.length === 2
        ? Math.floor((maxBytes - 1) / 2)
        : Math.floor((maxBytes - utf8ByteLength(omission(cloned.length - 2).text) - 2) / 2);
  const bounded = cloned.map((entry) => ({
    ...entry,
    text: truncateUtf8Middle(entry.text, perEntryBytes),
  }));
  if (subagentTextEntriesBytes(bounded) <= maxBytes) {
    return bounded;
  }

  const itemBytes = bounded.map((entry) => utf8ByteLength(entry.text));
  let headCount = 0;
  let tailCount = 0;
  let headBytes = 0;
  let tailBytes = 0;

  while (headCount + tailCount < bounded.length) {
    const nextKeptCount = headCount + tailCount + 1;
    const omitted = bounded.length - nextKeptCount;
    if (omitted === 0) break;

    const headItemBytes = itemBytes[headCount]!;
    const tailItemBytes = itemBytes[bounded.length - tailCount - 1]!;
    const headFits =
      subagentTextEntriesProjectionBytes(
        nextKeptCount,
        headBytes + headItemBytes + tailBytes,
        omission(omitted).text,
      ) <= maxBytes;
    const tailFits =
      subagentTextEntriesProjectionBytes(
        nextKeptCount,
        headBytes + tailBytes + tailItemBytes,
        omission(omitted).text,
      ) <= maxBytes;
    if (!headFits && !tailFits) break;

    const takeHead =
      headFits &&
      (!tailFits ||
        Math.abs(headBytes + headItemBytes - tailBytes) <=
          Math.abs(headBytes - tailBytes - tailItemBytes));
    if (takeHead) {
      headCount += 1;
      headBytes += headItemBytes;
    } else {
      tailCount += 1;
      tailBytes += tailItemBytes;
    }
  }

  const omitted = bounded.length - headCount - tailCount;
  return [
    ...bounded.slice(0, headCount),
    omission(omitted),
    ...bounded.slice(bounded.length - tailCount),
  ];
}

function subagentTextEntriesProjectionBytes(
  keptCount: number,
  keptBytes: number,
  omissionText: string,
): number {
  return keptBytes + utf8ByteLength(omissionText) + keptCount;
}

function subagentTextEntriesBytes(entries: readonly { text: string }[]): number {
  if (entries.length === 0) return 0;
  return (
    entries.reduce((total, entry) => total + utf8ByteLength(entry.text), 0) + entries.length - 1
  );
}

function truncateUtf8Middle(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) return value;

  const marker = "…";
  const markerBytes = utf8ByteLength(marker);
  const contentBytes = maxBytes - markerBytes;
  const headBudget = Math.ceil(contentBytes / 2);
  const tailBudget = contentBytes - headBudget;
  const characters = Array.from(value);
  let headCount = 0;
  let headBytes = 0;
  while (headCount < characters.length) {
    const nextBytes = utf8ByteLength(characters[headCount]!);
    if (headBytes + nextBytes > headBudget) break;
    headBytes += nextBytes;
    headCount += 1;
  }

  let tailCount = 0;
  let tailBytes = 0;
  while (tailCount < characters.length - headCount) {
    const nextBytes = utf8ByteLength(characters[characters.length - tailCount - 1]!);
    if (tailBytes + nextBytes > tailBudget) break;
    tailBytes += nextBytes;
    tailCount += 1;
  }

  return `${characters.slice(0, headCount).join("")}${marker}${characters
    .slice(characters.length - tailCount)
    .join("")}`;
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function truncateNoticeText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1)}…`;
}

export type SessionProtocolTimelineItem =
  | {
      type: "message";
      id: string;
      sequence: number;
      createdAt: number;
      messageId: string;
    }
  | {
      type: "tool";
      id: string;
      sequence: number;
      createdAt: number;
      toolId: string;
    }
  | {
      type: "notice";
      id: string;
      sequence: number;
      createdAt: number;
      notice: SessionProtocolTimelineNotice;
    }
  | {
      type: "operation";
      id: string;
      sequence: number;
      createdAt: number;
      operationId: string;
    };

export type SessionProtocolTimeline = {
  sequence: number;
  items: SessionProtocolTimelineItem[];
};

export type SessionProtocolOperationOutcome = z.infer<typeof operationOutcomeSchema>;
export type SessionProtocolOperation = {
  id: string;
  kind: z.infer<typeof operationKindSchema>;
  startedAt: number;
} & ({ status: "running" } | ({ finishedAt: number } & SessionProtocolOperationOutcome));

export type SessionProtocolReasoningEffort =
  "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type SessionProtocolThinkingLevel =
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type SessionProtocolServiceTier = "priority" | "flex";

export type SessionProtocolModelSnapshot = Omit<Model<Api>, "headers">;

export function modelSnapshot(model: Model<Api>): SessionProtocolModelSnapshot {
  const { headers: _, ...snapshot } = model;
  return snapshot;
}

export type SessionProtocolPersonaSettingsSnapshot = {
  reasoning?: SessionProtocolReasoningEffort;
  interleavedThinking?: boolean;
  serviceTier?: SessionProtocolServiceTier;
};

export type SessionProtocolPersonaSnapshot = {
  id: string;
  label: string;
  description?: string;
  allowedReasoningLevels?: SessionProtocolReasoningEffort[];
  subagentLaunchModels: string[];
  source: "builtin" | "user" | "project";
};

export type SessionProtocolPromptTemplateSnapshot = {
  id: string;
  label: string;
};

export type SessionProtocolSkillSnapshot = {
  name: string;
  description: string;
  path: string;
};

export type SessionProtocolContentCatalogSnapshot = {
  personas: SessionProtocolPersonaSnapshot[];
  prompts: SessionProtocolPromptTemplateSnapshot[];
  skills: SessionProtocolSkillSnapshot[];
  mcp:
    | { status: "available"; servers: string[] }
    | { status: "unavailable"; reason: "remoteExecution" };
  speechVocabulary: string[];
};

export type SessionProtocolSettingsSnapshot = SessionProtocolPersonaSettingsSnapshot & {
  autoCompactThresholdTokens: number | null;
  effectiveAutoCompactThresholdTokens: number;
  personaId: string;
  notifications: boolean;
};

export type SessionProtocolLocalExecutionEnvironmentSnapshot = {
  kind: "local";
  cwd: string;
  home: string;
  env?: Record<string, string>;
};

export type SessionProtocolFlySpriteExecutionEnvironmentSnapshot = {
  kind: "fly-sprite";
  spriteName: string;
  cwd: string;
  home: string;
};

export type SessionProtocolExecutionEnvironmentSnapshot =
  | SessionProtocolLocalExecutionEnvironmentSnapshot
  | SessionProtocolFlySpriteExecutionEnvironmentSnapshot;

export type SessionProtocolPrompt = z.infer<typeof promptSchema>;
export type SessionProtocolPolicy = z.infer<typeof policySchema>;
export type SessionProtocolNativeAgentConfig = z.infer<typeof nativeAgentConfigSchema>;
export type SessionProtocolExternalAgentConfig = z.infer<typeof externalAgentConfigSchema>;
export type SessionProtocolAgentConfig =
  SessionProtocolNativeAgentConfig | SessionProtocolExternalAgentConfig;
export type SessionProtocolUsage = z.infer<typeof sessionProtocolAgentUsageSchema>;
export type SessionProtocolUsageCheckpoint = z.infer<typeof usageCheckpointSchema>;
export type SessionProtocolPendingCall = z.infer<typeof pendingCallSchema>;

type AgentBase = {
  id: string;
  parentId: string | null;
  title?: string;
  depth: number;
  createdAt: number;
  lifecycle: SessionProtocolSessionLifecycle;
  idleReason: SessionProtocolIdleReason | null;
  execution?: {
    revision: number;
    startedAt: number;
    interruptRequested: boolean;
    finishedAt?: number;
  };
  pendingUserMessages: SessionProtocolPendingUserMessagesState;
  usage: SessionProtocolUsage;
  costTotal: number;
};
export type SessionProtocolNativeAgent = AgentBase &
  SessionProtocolNativeAgentConfig & {
    windows: SessionProtocolWindow[];
    usageCheckpoint?: SessionProtocolUsageCheckpoint;
    draft?: SessionProtocolDraft;
    pendingCalls: SessionProtocolPendingCall[];
    timeline: SessionProtocolTimeline;
    tools: Record<string, SessionProtocolToolRun>;
    operations: Record<string, SessionProtocolOperation>;
    facets: Record<string, SessionProtocolFacet>;
  };
export type SessionProtocolExternalAgent = AgentBase &
  SessionProtocolExternalAgentConfig & {
    externalSessionId?: string;
  };
export type SessionProtocolAgent = SessionProtocolNativeAgent | SessionProtocolExternalAgent;

export type SessionProtocolHeader = {
  sessionId: string;
  executionEnvironment: SessionProtocolExecutionEnvironmentSnapshot;
};
export type SessionProtocolSnapshot = SessionProtocolHeader & {
  attributes: Record<string, string>;
  createdAt: number;
  revision: number;
  costTotal: number;
  catalog: SessionProtocolContentCatalogSnapshot;
  unavailable: Record<string, string>;
  inbox: InboxEntry[];
  automationsEnabled: boolean;
  automations: AutomationInstance[];
  clientKeys: Record<string, string>;
  agents: Record<string, SessionProtocolAgent>;
};

export function nativeAgent(
  snapshot: SessionProtocolSnapshot,
  id: string,
): SessionProtocolNativeAgent {
  const agent = snapshot.agents[id];
  if (agent?.runtime !== "native") throw new Error(`expected native agent '${id}'`);
  return agent;
}

export function mainAgent(snapshot: SessionProtocolSnapshot): SessionProtocolNativeAgent {
  return nativeAgent(snapshot, snapshot.sessionId);
}

export function currentEntries(agent: SessionProtocolNativeAgent): SessionProtocolMessage[] {
  return agent.windows.at(-1)!.entries;
}

export function allEntries(agent: SessionProtocolNativeAgent): SessionProtocolMessage[] {
  return agent.windows.flatMap((window) => window.entries);
}

export function pendingUserText(input: SessionProtocolPendingUserMessage): string {
  return input.content.map((block) => block.text).join("");
}

export function agentSystemPrompt(prompt: SessionProtocolPrompt): string {
  return [prompt.identity, prompt.shared, prompt.environment, prompt.agent]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function workerRun(agent: SessionProtocolAgent): SessionProtocolAgentRun {
  const { id, parentId, title, execution, idleReason, model, pendingUserMessages } = agent;
  if (!parentId || !title || !execution) throw new Error(`agent '${id}' is not a started worker`);
  const { finishedAt, ...base } = execution;
  let run: SessionProtocolAgentRunState;
  if (agent.lifecycle === "running") run = { ...base, status: "running" };
  else if (!idleReason || finishedAt === undefined) throw new Error(`agent '${id}' has no outcome`);
  else if (idleReason.status === "completed") run = { ...base, status: "succeeded", finishedAt };
  else if (idleReason.status === "interrupted")
    run = {
      ...base,
      status: "interrupted",
      finishedAt,
      failure: {
        kind: "interrupted",
        message: idleReason.message ?? "Subagent run was interrupted.",
      },
    };
  else
    run = {
      ...base,
      status: "failed",
      finishedAt,
      failure: {
        ...(idleReason.details ?? { kind: "runtimeError" as const }),
        message: idleReason.message,
      },
    };
  return {
    id,
    parentId,
    title,
    depth: agent.depth,
    createdAt: agent.createdAt,
    workingDirectory: agent.workingDirectory,
    availability: agent.lifecycle,
    model: {
      provider: model.provider,
      id: model.id,
      reasoning: agent.settings.reasoning ?? "none",
    },
    ...(agent.runtime !== "native" && agent.externalSessionId
      ? { externalSessionId: agent.externalSessionId }
      : {}),
    ...(pendingUserMessages.messages.length ? { pendingInput: pendingUserMessages.messages } : {}),
    run,
    costTotal: agent.costTotal,
    usage: agent.usage,
  };
}

export function workerRuns(snapshot: SessionProtocolSnapshot) {
  return Object.values(snapshot.agents)
    .filter((agent) => agent.parentId !== null && agent.execution)
    .map(workerRun);
}

type SessionProtocolToolRunBase = {
  id: string;
  toolCallId: string;
  toolName: string;
  facetIds: string[];
};

type SessionProtocolToolPosition = {
  messageId: string;
  contentIndex: number;
};

export type SessionProtocolToolRun =
  | (SessionProtocolToolRunBase & {
      status: "streaming";
      origin: SessionProtocolToolPosition;
    })
  | (SessionProtocolToolRunBase & {
      status: "queued" | "running" | "succeeded" | "failed" | "blocked" | "cancelled";
      call: SessionProtocolToolPosition;
      startedAt?: number;
      finishedAt?: number;
      resultMessageId?: string;
      cancellation?: "notStarted" | "mayHaveRun";
      error?: string;
    });

type SessionProtocolAgentFailedRunFailure = z.infer<typeof failureDetailsSchema> & {
  message: string;
};
type SessionProtocolAgentInterruptedRunFailure = { kind: "interrupted"; message: string };
export type SessionProtocolAgentRunFailure =
  SessionProtocolAgentFailedRunFailure | SessionProtocolAgentInterruptedRunFailure;

type SessionProtocolAgentRunStateBase = Omit<NonNullable<AgentBase["execution"]>, "finishedAt">;

export type SessionProtocolAgentRunState =
  | (SessionProtocolAgentRunStateBase & { status: "running" })
  | (SessionProtocolAgentRunStateBase & {
      status: "succeeded";
      finishedAt: number;
    })
  | (SessionProtocolAgentRunStateBase & {
      status: "failed";
      finishedAt: number;
      failure: SessionProtocolAgentFailedRunFailure;
    })
  | (SessionProtocolAgentRunStateBase & {
      status: "interrupted";
      finishedAt: number;
      failure: SessionProtocolAgentInterruptedRunFailure;
    });

export type SessionProtocolAgentRun = {
  id: string;
  parentId: string;
  depth: number;
  title: string;
  availability: "running" | "idle";
  model: {
    provider: string;
    id: string;
    reasoning: SessionProtocolReasoningEffort;
  };
  workingDirectory: string;
  createdAt: number;
  /** The external CLI session an external subagent resumes, once reported. */
  externalSessionId?: string;
  pendingInput?: SessionProtocolPendingUserMessage[];
  run: SessionProtocolAgentRunState;
  costTotal: number;
  usage: SessionProtocolUsage;
};

export type SessionProtocolFacetSubject = SessionProtocolSubject;

export type SessionProtocolFacet = {
  id: string;
  subject: SessionProtocolFacetSubject;
  kind: string;
  version: number;
  data: Record<string, unknown>;
};

export type SessionProtocolInterruptResult = {
  interrupted: boolean;
  cancelled: SessionProtocolPendingUserMessage[];
};

export type SessionProtocolCompactResult = { revision: number };
export type SessionProtocolReloadResult = {
  revision: number;
  warnings: string[];
  counts: {
    personas: number;
    prompts: number;
    skills: number;
  };
};

export type SessionProtocolResolvePromptResult = {
  promptId: string;
  text: string;
};
export type SessionProtocolAutocompletePathsResult = {
  paths: string[];
};

export type SessionProtocolUnobserveResult = {
  unobserved: true;
};

export type SessionProtocolInterruptSubagentResult = {
  found: boolean;
};

export type SessionProtocolEphemeralCreateResult = {
  contextId: string;
};

export type SessionProtocolEphemeralSubmitResult = {
  threadId: string;
  response: string;
};

export type SessionProtocolEphemeralCloseResult = {
  closed: boolean;
};

export type SessionProtocolClientToolAckResult = {
  accepted: boolean;
};

export type SessionProtocolClientToolResultResult = {
  accepted: boolean;
};

export type SessionProtocolResultByMethod = {
  initialize: SessionProtocolInitializeResult;
  "session.create": SessionProtocolCreateResult;
  "session.list": SessionProtocolListResult;
  "session.setRetention": { retainedUntil: number | null };
  "session.loadStatus": SessionProtocolLoadStatus;
  "session.collect": z.infer<typeof sessionProtocolCollectResultSchema>;
  "session.observe": SessionProtocolObserveResult;
  "session.unobserve": SessionProtocolUnobserveResult;
  "session.send": SessionProtocolSendResult;
  "session.cancelPendingMessages": SessionProtocolCancelPendingMessagesResult;
  "session.retry": SessionProtocolRetryResult;
  "session.exec": SessionProtocolExecResult;
  "session.cancelExec": SessionProtocolCancelExecResult;
  "session.sample": SessionProtocolSampleResult;
  "session.interrupt": SessionProtocolInterruptResult;
  "session.snapshot": SessionProtocolSnapshot;
  "session.setReasoning": SessionProtocolSettingsUpdateResult;
  "session.setAutoCompactThreshold": SessionProtocolSettingsUpdateResult;
  "session.setPersona": { revision: number };
  "session.resolvePrompt": SessionProtocolResolvePromptResult;
  "session.autocompletePaths": SessionProtocolAutocompletePathsResult;
  "session.reload": SessionProtocolReloadResult;
  "session.notify": null;
  "session.cancelNotification": boolean;
  "session.processPendingNotifications": boolean;
  "session.automations": AutomationStatus[];
  "session.listAutomationRuns": AutomationRunSummary[];
  "session.readAutomationRun": AutomationRun;
  "session.compact": SessionProtocolCompactResult;
  "session.interruptSubagent": SessionProtocolInterruptSubagentResult;
  "session.ephemeral.create": SessionProtocolEphemeralCreateResult;
  "session.ephemeral.submit": SessionProtocolEphemeralSubmitResult;
  "session.ephemeral.close": SessionProtocolEphemeralCloseResult;
  "session.clientTool.ack": SessionProtocolClientToolAckResult;
  "session.clientTool.result": SessionProtocolClientToolResultResult;
};

export type SessionProtocolRequestMessage = {
  [M in SessionProtocolMethod]: {
    version: typeof SESSION_PROTOCOL_VERSION;
    type: "request";
    id: SessionProtocolRequestId;
    method: M;
    params: SessionProtocolParamsByMethod[M];
  };
}[SessionProtocolMethod];

export type SessionProtocolSuccessResponseMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "response";
  id: SessionProtocolRequestId;
  ok: true;
  result: SessionProtocolResultByMethod[SessionProtocolMethod];
};

export type SessionProtocolError = {
  code: SessionProtocolErrorCode;
  message: string;
  data?: unknown;
};

export type SessionProtocolErrorResponseMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "response";
  id: SessionProtocolRequestId | null;
  ok: false;
  error: SessionProtocolError;
};

export type SessionProtocolResponseMessage =
  SessionProtocolSuccessResponseMessage | SessionProtocolErrorResponseMessage;

export type SessionProtocolParsedSuccessResponseMessage = Omit<
  SessionProtocolSuccessResponseMessage,
  "result"
> & {
  result: unknown;
};

export type SessionProtocolParsedResponseMessage =
  SessionProtocolParsedSuccessResponseMessage | SessionProtocolErrorResponseMessage;

export type SessionProtocolEvent = z.infer<typeof sessionProtocolEventSchema>;
export type SessionProtocolBatch = {
  fromRevision: number;
  toRevision: number;
  events: SessionProtocolEvent[];
};
export type SessionProtocolDeltaMessage = SessionProtocolBatch & {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "session.delta";
  sessionId: string;
};

export type SessionProtocolReadyMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "ready";
  methods: SessionProtocolMethod[];
};

export type SessionProtocolClientToolCallMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "session.clientTool.call";
  sessionId: string;
  agentId: string;
  callId: string;
  toolName: string;
  arguments: unknown;
  ackDeadlineMs: number;
  executionDeadlineMs: number | null;
};

export type SessionProtocolClientToolCancelMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "session.clientTool.cancel";
  sessionId: string;
  callId: string;
  reason: "aborted" | "timeout" | "client-detached" | "host-failed";
};

export type SessionProtocolClientToolMessage =
  SessionProtocolClientToolCallMessage | SessionProtocolClientToolCancelMessage;

export type SessionProtocolEphemeralAgentThreadUpdateEvent = {
  type: "ephemeral-agent.thread-update";
  contextId: string;
  threadId: string;
  update: {
    costTotal: number;
    usage: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      contextWindowUsageTokens: number;
      contextWindow: number;
    };
    lastActivityText?: string;
  };
};

export type SessionProtocolFeedbackTone = "default" | "error";

export type SessionProtocolFeedbackEvent = {
  type: "feedback.notice";
  title: string;
  tone: SessionProtocolFeedbackTone;
  presentation: "footer";
  durationMs: number;
};

export type SessionProtocolEphemeralEvent =
  SessionProtocolEphemeralAgentThreadUpdateEvent | SessionProtocolFeedbackEvent;

export type SessionProtocolEphemeralMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "session.ephemeral";
  sessionId: string;
  event: SessionProtocolEphemeralEvent;
};

export type SessionProtocolSubagentActivitiesMessage = {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "session.subagentActivities";
  sessionId: string;
  revision: number;
  events: SessionProtocolSubagentActivitiesEvent[];
};

export type SessionProtocolOutgoingMessage =
  | SessionProtocolResponseMessage
  | SessionProtocolDeltaMessage
  | SessionProtocolEphemeralMessage
  | SessionProtocolSubagentActivitiesMessage
  | SessionProtocolClientToolMessage
  | SessionProtocolReadyMessage;

export type SessionProtocolParsedOutgoingMessage =
  | SessionProtocolParsedResponseMessage
  | SessionProtocolDeltaMessage
  | SessionProtocolEphemeralMessage
  | SessionProtocolSubagentActivitiesMessage
  | SessionProtocolClientToolMessage
  | SessionProtocolReadyMessage;

export type SessionProtocolOutgoingParseFailureReason =
  | "invalid_payload"
  | "empty_line"
  | "parse_error"
  | "unsupported_version"
  | "unsupported_message_type"
  | "response_invalid_id";

export type SessionProtocolOutgoingParseFailure = {
  ok: false;
  reason: SessionProtocolOutgoingParseFailureReason;
  messageType: SessionProtocolOutgoingMessage["type"] | null;
  id: SessionProtocolRequestId | null;
  error: SessionProtocolError;
};

export type SessionProtocolOutgoingParseSuccess = {
  ok: true;
  message: SessionProtocolParsedOutgoingMessage;
};

export type SessionProtocolOutgoingParseResult =
  SessionProtocolOutgoingParseFailure | SessionProtocolOutgoingParseSuccess;

export type SessionProtocolParseFailure = {
  ok: false;
  id: SessionProtocolRequestId | null;
  error: SessionProtocolError;
};

export type SessionProtocolParseSuccess = {
  ok: true;
  request: SessionProtocolRequestMessage;
};

export type SessionProtocolParseResult = SessionProtocolParseFailure | SessionProtocolParseSuccess;

export type SessionProtocolParamsValidationResult<T> =
  { ok: true; value: T } | { ok: false; error: SessionProtocolError };

export type SessionProtocolResultValidationResult<T> =
  { ok: true; value: T } | { ok: false; error: SessionProtocolError };

const sessionProtocolMethodSchema = z.enum(SESSION_PROTOCOL_METHODS);
const sessionProtocolMethodListSchema = z
  .array(sessionProtocolMethodSchema)
  .superRefine((methods, ctx) => {
    const seen = new Set<SessionProtocolMethod>();
    for (const method of methods) {
      if (seen.has(method)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate session protocol method '${method}'`,
        });
      }
      seen.add(method);
    }
  });
const sessionProtocolSessionLifecycleSchema = z.enum(["idle", "running"]);
const sessionProtocolErrorCodeSchema = z.enum(SESSION_PROTOCOL_ERROR_CODE_VALUES);
const nonEmptyStringSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);
const noticeTitleSchema = nonEmptyStringSchema
  .max(SESSION_PROTOCOL_NOTICE_TITLE_MAX_CHARS)
  .refine(
    (value) => !value.includes("\n") && !value.includes("\r"),
    "notice title must be one line",
  );
const sessionProtocolRequestIdSchema = nonEmptyStringSchema;
const nullableSessionProtocolRequestIdSchema = sessionProtocolRequestIdSchema.nullable();
const absolutePathSchema = nonEmptyStringSchema.refine((value) => value.startsWith("/"));
const sessionAttributesSchema = z
  .record(z.string().min(1).max(64), z.string().max(SESSION_PROTOCOL_MAX_ATTRIBUTE_VALUE_CHARS))
  .refine(
    (attributes) => Object.keys(attributes).length <= 32,
    "at most 32 attributes are allowed",
  );
const processArgumentsSchema = z
  .array(z.string())
  .refine((values) => values.every((value) => !value.includes("\0")));
const nonEmptyProcessStringSchema = nonEmptyStringSchema.refine((value) => !value.includes("\0"));
const base64Schema = z.string().refine(isValidBase64, "must be valid base64");
const boundedExecStdinBase64Schema = base64Schema
  .max(4 * Math.ceil(SESSION_PROTOCOL_MAX_EXEC_STDIN_BYTES / 3))
  .refine(
    (value) => decodedBase64ByteLength(value) <= SESSION_PROTOCOL_MAX_EXEC_STDIN_BYTES,
    "decoded content exceeds maximum size",
  );

function isValidBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const contentLength = value.length - padding;
  for (let index = 0; index < contentLength; index += 1) {
    const code = value.charCodeAt(index);
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!valid) return false;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return false;
  }
  return true;
}

function decodedBase64ByteLength(value: string): number {
  if (!value) return 0;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length * 3) / 4 - padding;
}

const modelTextContentSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
    textSignature: z.string().optional(),
  })
  .loose();
const modelImageContentSchema = z
  .object({
    type: z.literal("image"),
    data: z.string(),
    mimeType: nonEmptyStringSchema,
  })
  .loose();
const modelThinkingContentSchema: z.ZodType<ThinkingContent> = z
  .object({
    type: z.literal("thinking"),
    thinking: z.string(),
    thinkingSignature: z.string().optional(),
    redacted: z.boolean().optional(),
  })
  .loose();
export const modelToolCallSchema: z.ZodType<ToolCall> = z
  .object({
    type: z.literal("toolCall"),
    id: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    arguments: z.record(z.string(), z.json()),
    namespace: z.string().optional(),
    argumentsError: z.string().optional(),
    thoughtSignature: z.string().optional(),
  })
  .loose();
const modelUsageSchema = z
  .object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    cacheWrite1h: z.number().int().nonnegative().optional(),
    reasoning: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative(),
    cost: z
      .object({
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        cacheRead: z.number().nonnegative(),
        cacheWrite: z.number().nonnegative(),
        total: z.number().nonnegative(),
      })
      .loose(),
  })
  .loose();
const modelUserMessageSchema = z
  .object({
    role: z.literal("user"),
    content: z.union([
      z.string(),
      z.array(z.union([modelTextContentSchema, modelImageContentSchema])),
    ]),
    timestamp: z.number().finite(),
  })
  .loose();
const modelDiagnosticErrorSchema = z
  .object({
    name: z.string().optional(),
    message: z.string(),
    stack: z.string().optional(),
    code: z.union([z.string(), z.number()]).optional(),
  })
  .loose();
const modelDiagnosticSchema = z
  .object({
    type: z.string(),
    timestamp: z.number().finite(),
    error: modelDiagnosticErrorSchema.optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();
const assistantSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.array(
      z.union([modelTextContentSchema, modelThinkingContentSchema, modelToolCallSchema]),
    ),
    api: nonEmptyStringSchema,
    provider: nonEmptyStringSchema,
    model: nonEmptyStringSchema,
    responseModel: nonEmptyStringSchema.optional(),
    responseId: z.string().optional(),
    thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    providerThinkingLevel: z.string().optional(),
    diagnostics: z.array(modelDiagnosticSchema).optional(),
    usage: modelUsageSchema,
    stopReason: z.enum(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]),
    errorMessage: z.string().optional(),
    timestamp: z.number().finite(),
  })
  .loose();
const modelAssistantMessageSchema = assistantSchema as z.ZodType<AssistantMessage>;
export const modelToolResultMessageSchema: z.ZodType<ToolResultMessage> = z
  .object({
    role: z.literal("toolResult"),
    toolCallId: nonEmptyStringSchema,
    toolName: nonEmptyStringSchema,
    content: z.array(z.union([modelTextContentSchema, modelImageContentSchema])),
    details: z.json().optional(),
    usage: modelUsageSchema.optional(),
    isError: z.boolean(),
    timestamp: z.number().finite(),
  })
  .loose();
const modelToolSchema = z.looseObject({
  name: nonEmptyStringSchema,
  description: z.string(),
  parameters: z.record(z.string(), z.unknown()),
});
const modelSystemMessageSchema: z.ZodType<SystemMessage> = z.looseObject({
  role: z.literal("system"),
  timestamp: z.number().finite(),
  content: z.union([z.string(), z.array(modelTextContentSchema)]),
  sections: z.record(z.string(), z.string().nullable()).optional(),
  toolsAdded: z.array(modelToolSchema).optional(),
  toolsRemoved: z.array(z.looseObject({ name: nonEmptyStringSchema })).optional(),
});
export const modelMessageSchema = z.union([
  modelSystemMessageSchema,
  modelUserMessageSchema,
  modelAssistantMessageSchema,
  modelToolResultMessageSchema,
]) as z.ZodType<SessionProtocolSampleContext["messages"][number]>;

const sessionProtocolReadyMessageSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("ready"),
    methods: sessionProtocolMethodListSchema,
  })
  .strip();

const sessionProtocolClientToolCallMessageSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("session.clientTool.call"),
    sessionId: nonEmptyStringSchema,
    agentId: nonEmptyStringSchema,
    callId: nonEmptyStringSchema,
    toolName: nonEmptyStringSchema,
    arguments: z.unknown(),
    ackDeadlineMs: z.number().int().positive(),
    executionDeadlineMs: z.number().int().positive().nullable(),
  })
  .strip();

const sessionProtocolClientToolCancelMessageSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("session.clientTool.cancel"),
    sessionId: nonEmptyStringSchema,
    callId: nonEmptyStringSchema,
    reason: z.enum(["aborted", "timeout", "client-detached", "host-failed"]),
  })
  .strip();

const sessionProtocolClientToolMessageSchema = z.discriminatedUnion("type", [
  sessionProtocolClientToolCallMessageSchema,
  sessionProtocolClientToolCancelMessageSchema,
]);

const sessionProtocolRequestEnvelopeSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("request"),
    id: sessionProtocolRequestIdSchema,
    method: z.string(),
    params: z.unknown(),
  })
  .strip();

const sessionProtocolOutgoingRoutingSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.enum([
      "ready",
      "session.delta",
      "session.ephemeral",
      "session.subagentActivities",
      "session.clientTool.call",
      "session.clientTool.cancel",
      "response",
    ]),
  })
  .strip();

const sessionProtocolIdFieldSchema = z.object({ id: z.unknown() }).strip();
const sessionProtocolOkFieldSchema = z.object({ ok: z.unknown() }).strip();
const sessionProtocolVersionFieldSchema = z.object({ version: z.unknown() }).strip();
const sessionProtocolTypeFieldSchema = z.object({ type: z.unknown() }).strip();

const sessionProtocolResponseSuccessSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("response"),
    id: sessionProtocolRequestIdSchema,
    ok: z.literal(true),
    result: z.unknown(),
  })
  .strip();

const sessionProtocolResponseErrorSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("response"),
    id: nullableSessionProtocolRequestIdSchema,
    ok: z.literal(false),
    error: z
      .object({
        code: sessionProtocolErrorCodeSchema,
        message: z.string(),
        data: z.unknown().optional(),
      })
      .strip(),
  })
  .strip();

const sessionProtocolClientToolDefinitionSchema = z
  .object({
    name: nonEmptyStringSchema,
    description: z.string(),
    parameters: z.unknown(),
    executionTimeoutMs: z.number().int().positive().nullable().optional(),
  })
  .strip();

const sessionProtocolInitializeParamsSchema = z
  .object({
    client: z
      .object({
        name: nonEmptyStringSchema,
        version: nonEmptyStringSchema,
        tools: z.array(sessionProtocolClientToolDefinitionSchema).optional(),
      })
      .strip(),
  })
  .strip();

const sessionProtocolSendParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    text: nonEmptyStringSchema,
    mode: z.enum(["steer", "queue", "record"]),
    clientKey: nonEmptyStringSchema.optional(),
  })
  .strip();

const sessionProtocolExecParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    execId: nonEmptyStringSchema,
    command: nonEmptyProcessStringSchema,
    args: processArgumentsSchema.optional(),
    env: environmentVariablesSchema.optional(),
    stdinBase64: boundedExecStdinBase64Schema.optional(),
    cwd: nonEmptyProcessStringSchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
    maxCaptureBytes: z
      .number()
      .int()
      .positive()
      .max(SESSION_PROTOCOL_MAX_EXEC_CAPTURE_BYTES)
      .optional(),
  })
  .strip();

const sessionProtocolCancelExecParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    execId: nonEmptyStringSchema,
  })
  .strip();

const sessionProtocolReasoningEffortSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const sessionProtocolSampleParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    context: z
      .object({
        systemPrompt: z.string(),
        messages: z.array(modelMessageSchema),
        tools: z.array(modelToolSchema).optional(),
      })
      .strip(),
    options: z
      .object({
        reasoning: sessionProtocolReasoningEffortSchema.optional(),
        maxTokens: z.number().int().positive().optional(),
      })
      .strip(),
  })
  .strip();

const sessionProtocolSessionIdParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
  })
  .strip();

const autoCompactThresholdTokensSchema = z
  .number()
  .int()
  .min(MIN_AUTO_COMPACT_THRESHOLD_TOKENS)
  .nullable();

const sessionProtocolSetAutoCompactThresholdParamsSchema = z
  .object({ sessionId: nonEmptyStringSchema, thresholdTokens: autoCompactThresholdTokensSchema })
  .strict();

const sessionProtocolSetReasoningParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    reasoning: sessionProtocolReasoningEffortSchema,
  })
  .strip();

const sessionProtocolSetPersonaParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    personaId: nonEmptyStringSchema.nullable(),
    reasoning: sessionProtocolReasoningEffortSchema.optional(),
    autoCompactThresholdTokens: z.number().int().min(MIN_AUTO_COMPACT_THRESHOLD_TOKENS).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.personaId !== null ||
      (value.reasoning === undefined && value.autoCompactThresholdTokens === undefined),
    {
      message: "workspace selection does not accept overrides",
    },
  );

const sessionProtocolResolvePromptParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    promptId: nonEmptyStringSchema,
  })
  .strip();

const sessionProtocolAutocompletePathsParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    query: z.string(),
    limit: z.number().int().positive().max(100),
  })
  .strip();

const sessionProtocolInterruptSubagentParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    subagentId: nonEmptyStringSchema,
  })
  .strip();

const sessionProtocolEphemeralCreateParamsSchema = z
  .object({
    workingDirectory: nonEmptyStringSchema.optional(),
    sessionId: nonEmptyStringSchema,
    instructions: nonEmptyStringSchema,
    reasoning: sessionProtocolReasoningEffortSchema.optional(),
  })
  .strip();

const sessionProtocolEphemeralSubmitParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    contextId: nonEmptyStringSchema,
    threadId: nonEmptyStringSchema,
    forkFromThreadId: nonEmptyStringSchema.optional(),
    message: nonEmptyStringSchema,
    reasoning: sessionProtocolReasoningEffortSchema.optional(),
  })
  .strip();

const sessionProtocolEphemeralCloseParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    contextId: nonEmptyStringSchema,
  })
  .strip();

const clientToolPresentationSingleLineSchema = z
  .string()
  .refine((value) => !value.includes("\n") && !value.includes("\r"), "must be one line");
const clientToolPresentationDetailSchema = clientToolPresentationSingleLineSchema.refine(
  (value) => utf8ByteLength(value) <= SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAIL_BYTES,
  `must not exceed ${SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAIL_BYTES} UTF-8 bytes`,
);
const clientToolPresentationMetadataSchema = clientToolPresentationSingleLineSchema.refine(
  (value) =>
    utf8ByteLength(value) <= SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_METADATA_VALUE_BYTES,
  `must not exceed ${SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_METADATA_VALUE_BYTES} UTF-8 bytes`,
);
const sessionProtocolClientToolPresentationSchema: z.ZodType<SessionProtocolClientToolPresentation> =
  z
    .object({
      subject: z
        .string()
        .min(1)
        .refine((value) => !value.includes("\r"), "must not contain carriage returns")
        .refine(
          (value) =>
            utf8ByteLength(value) <= SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_SUBJECT_BYTES,
          `must not exceed ${SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_SUBJECT_BYTES} UTF-8 bytes`,
        )
        .optional(),
      subjectWrap: z.enum(["word", "character"]).optional(),
      details: z
        .array(
          z
            .object({
              text: clientToolPresentationDetailSchema,
              tone: z.enum(["added", "removed"]).optional(),
              wrap: z.enum(["word", "character"]).optional(),
            })
            .strict(),
        )
        .max(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAILS)
        .optional(),
      metadata: z
        .array(clientToolPresentationMetadataSchema)
        .max(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_METADATA)
        .optional(),
    })
    .strict()
    .refine(
      (value) =>
        utf8ByteLength(JSON.stringify(value)) <=
        SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES,
      `must not exceed ${SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES} UTF-8 bytes`,
    );

const sessionProtocolClientToolAckParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    callId: nonEmptyStringSchema,
    presentation: sessionProtocolClientToolPresentationSchema.optional(),
  })
  .strip();

const sessionProtocolClientToolContentSchema = z
  .array(
    z.union([
      modelTextContentSchema.strict(),
      z
        .object({
          type: z.literal("image"),
          data: z
            .string()
            .min(1)
            .max(4 * Math.ceil(SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGE_BYTES / 3))
            .refine(isValidBase64, "must be valid base64")
            .refine(
              (value) =>
                decodedBase64ByteLength(value) <= SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGE_BYTES,
            ),
          mimeType: z.enum(SUPPORTED_IMAGE_TYPES),
        })
        .strict(),
    ]),
  )
  .max(SESSION_PROTOCOL_MAX_CLIENT_TOOL_CONTENT_BLOCKS)
  .refine(
    (content) =>
      content.filter((part) => part.type === "image").length <=
      SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES,
  );

export function isSessionProtocolClientToolContent(
  value: unknown,
): value is Array<TextContent | ImageContent> {
  return sessionProtocolClientToolContentSchema.safeParse(value).success;
}

const sessionProtocolClientToolResultParamsSchema = z.discriminatedUnion("ok", [
  z
    .object({
      sessionId: nonEmptyStringSchema,
      callId: nonEmptyStringSchema,
      ok: z.literal(true),
      content: sessionProtocolClientToolContentSchema,
      presentation: sessionProtocolClientToolPresentationSchema.optional(),
    })
    .strip(),
  z
    .object({
      sessionId: nonEmptyStringSchema,
      callId: nonEmptyStringSchema,
      ok: z.literal(false),
      error: z.string(),
      presentation: sessionProtocolClientToolPresentationSchema.optional(),
    })
    .strip(),
]);

const sessionProtocolLocalExecutionEnvironmentInputSchema = z
  .object({
    kind: z.literal("local"),
    cwd: absolutePathSchema.max(SESSION_PROTOCOL_MAX_ATTRIBUTE_VALUE_CHARS),
    env: environmentVariablesSchema.optional(),
  })
  .strip();

const sessionProtocolFlySpriteExecutionEnvironmentInputSchema = z
  .object({
    kind: z.literal("fly-sprite"),
    spriteName: nonEmptyStringSchema,
    cwd: absolutePathSchema.max(SESSION_PROTOCOL_MAX_ATTRIBUTE_VALUE_CHARS),
  })
  .strip();

const sessionProtocolExecutionEnvironmentInputSchema = z.discriminatedUnion("kind", [
  sessionProtocolLocalExecutionEnvironmentInputSchema,
  sessionProtocolFlySpriteExecutionEnvironmentInputSchema,
]);

const sessionProtocolCreateParamsSchema = z
  .object({
    executionEnvironment: sessionProtocolExecutionEnvironmentInputSchema,
    attributes: sessionAttributesSchema.refine(
      (attributes) =>
        sessionAttributesSchema.safeParse({ ...attributes, machine: "", cwd: "" }).success,
      "attributes must leave room for machine and cwd",
    ),
    personaId: nonEmptyStringSchema.optional(),
    autoCompactThresholdTokens: autoCompactThresholdTokensSchema.optional(),
    reasoning: sessionProtocolReasoningEffortSchema.optional(),
    notifications: z.boolean().optional(),
    automations: z.boolean().optional(),
  })
  .strip();

const sessionProtocolEmptyParamsSchema = z.object({}).strip();

const sessionProtocolSessionSummarySchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    lifecycle: sessionProtocolSessionLifecycleSchema,
  })
  .strip();

const sessionProtocolServiceTierSchema = z.enum(["priority", "flex"]);

const sessionProtocolModelSnapshotSchema = z
  .object({
    id: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    api: nonEmptyStringSchema,
    provider: nonEmptyStringSchema,
    baseUrl: z.string(),
    reasoning: z.boolean(),
    thinkingLevelMap: z
      .partialRecord(
        z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
        z.string().nullable(),
      )
      .optional(),
    input: z.array(z.enum(["text", "image"])),
    cost: z
      .object({
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        cacheRead: z.number().nonnegative(),
        cacheWrite: z.number().nonnegative(),
        tiers: z
          .array(
            z
              .object({
                inputTokensAbove: z.number().int().nonnegative(),
                input: z.number().nonnegative(),
                output: z.number().nonnegative(),
                cacheRead: z.number().nonnegative(),
                cacheWrite: z.number().nonnegative(),
              })
              .loose(),
          )
          .optional(),
      })
      .loose(),
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    headers: z.unknown().optional(),
  })
  .loose()
  .transform(({ headers: _, ...model }) => model) as z.ZodType<SessionProtocolModelSnapshot>;

const sessionProtocolPersonaSettingsSnapshotSchema = z
  .object({
    reasoning: sessionProtocolReasoningEffortSchema.optional(),
    interleavedThinking: z.boolean().optional(),
    serviceTier: sessionProtocolServiceTierSchema.optional(),
  })
  .strict();

const sessionProtocolPersonaSnapshotSchema = z
  .object({
    id: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
    description: z.string().optional(),
    allowedReasoningLevels: z.array(sessionProtocolReasoningEffortSchema).optional(),
    subagentLaunchModels: z.array(nonEmptyStringSchema),
    source: z.enum(["builtin", "user", "project"]),
  })
  .strict();

const sessionProtocolPromptTemplateSnapshotSchema = z
  .object({
    id: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
  })
  .strict();

const sessionProtocolSkillSnapshotSchema = z
  .object({
    name: nonEmptyStringSchema,
    description: nonEmptyStringSchema,
    path: nonEmptyStringSchema,
  })
  .strict();

const sessionProtocolContentCatalogSnapshotSchema = z
  .object({
    personas: z.array(sessionProtocolPersonaSnapshotSchema),
    prompts: z.array(sessionProtocolPromptTemplateSnapshotSchema),
    skills: z.array(sessionProtocolSkillSnapshotSchema),
    mcp: z.discriminatedUnion("status", [
      z.object({ status: z.literal("available"), servers: z.array(nonEmptyStringSchema) }).strict(),
      z.object({ status: z.literal("unavailable"), reason: z.literal("remoteExecution") }).strict(),
    ]),
    speechVocabulary: z
      .array(speechToTextKeywordSchema)
      .max(SPEECH_TO_TEXT_MAX_KEYWORDS)
      .refine(
        (terms) =>
          terms.reduce((total, term) => total + [...term].length, 0) <=
          SPEECH_TO_TEXT_MAX_VOCABULARY_CHARACTERS,
      ),
  })
  .strict();

const sessionProtocolSettingsSnapshotSchema = z
  .object({
    autoCompactThresholdTokens: autoCompactThresholdTokensSchema,
    effectiveAutoCompactThresholdTokens: z.number().int(),
    personaId: nonEmptyStringSchema,
    ...sessionProtocolPersonaSettingsSnapshotSchema.shape,
    notifications: z.boolean(),
  })
  .strict();

const promptSchema = z.strictObject({
  identity: z.string(),
  shared: z.string(),
  environment: z.string(),
  agent: z.string(),
  modelNotice: nonEmptyStringSchema.optional(),
});
const policySchema = z.strictObject({
  personaSource: sessionProtocolPersonaSnapshotSchema.shape.source,
  personaLabel: nonEmptyStringSchema,
  allowedReasoningLevels: sessionProtocolPersonaSnapshotSchema.shape.allowedReasoningLevels,
  subagentLaunchModels: sessionProtocolPersonaSnapshotSchema.shape.subagentLaunchModels,
  subagentAutoCompactThresholdTokens: z
    .record(nonEmptyStringSchema, z.number().int().positive())
    .optional(),
  defaultAutoCompactThresholdTokens: z.number().int().nullable(),
  includeAgentContext: z.boolean(),
});
const nativeAgentConfigSchema = z.strictObject({
  runtime: z.literal("native"),
  workingDirectory: absolutePathSchema,
  model: sessionProtocolModelSnapshotSchema,
  modelContextKey: nonEmptyStringSchema,
  settings: sessionProtocolSettingsSnapshotSchema,
  prompt: promptSchema,
  policy: policySchema,
});
const externalAgentConfigSchema = z.strictObject({
  runtime: z.enum(["claudeCode", "antigravity"]),
  workingDirectory: absolutePathSchema,
  model: z.strictObject({
    provider: nonEmptyStringSchema,
    id: nonEmptyStringSchema,
    contextWindow: z.number().int().nonnegative(),
  }),
  settings: z.strictObject({
    personaId: nonEmptyStringSchema,
    reasoning: sessionProtocolReasoningEffortSchema,
    relay: z.boolean(),
  }),
});
export const sessionProtocolAgentConfigSchema = z.discriminatedUnion("runtime", [
  nativeAgentConfigSchema,
  externalAgentConfigSchema,
]);

const sessionProtocolLocalExecutionEnvironmentSnapshotSchema = z
  .object({
    kind: z.literal("local"),
    cwd: nonEmptyStringSchema,
    home: nonEmptyStringSchema,
    env: environmentVariablesSchema.optional(),
  })
  .strict();

const sessionProtocolFlySpriteExecutionEnvironmentSnapshotSchema = z
  .object({
    kind: z.literal("fly-sprite"),
    spriteName: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema,
    home: nonEmptyStringSchema,
  })
  .strict();

export const sessionProtocolExecutionEnvironmentSnapshotSchema = z.discriminatedUnion("kind", [
  sessionProtocolLocalExecutionEnvironmentSnapshotSchema,
  sessionProtocolFlySpriteExecutionEnvironmentSnapshotSchema,
]);

const agentId = nonEmptyStringSchema;
const messageId = nonEmptyStringSchema;
const toolCallId = nonEmptyStringSchema;
const timestamp = z.number().finite().nonnegative();
const contentIndex = z.number().int().nonnegative();
const textBlock: z.ZodType<TextContent> = modelTextContentSchema;
const inputContentSchema = z.array(textBlock).min(1);
const failureDetailsSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["runtimeError", "autoCompactionFailed", "modelSubturnLimit"]) }),
  z.strictObject({ kind: z.literal("providerError"), stopReason: nonEmptyStringSchema }),
]);
const sessionProtocolIdleReasonSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed") }),
  z.strictObject({ status: z.literal("interrupted"), message: z.string().optional() }),
  z.strictObject({
    status: z.enum(["failed", "blocked"]),
    message: z.string(),
    details: failureDetailsSchema.optional(),
  }),
]);
const sessionProtocolMessageSchema = z.strictObject({
  id: messageId,
  message: modelMessageSchema,
  recoveredResults: z.array(modelToolResultMessageSchema).min(1).optional(),
});
const draftSchema = z.strictObject({
  id: messageId,
  modelContextKey: nonEmptyStringSchema,
  message: z.strictObject({
    role: z.literal("assistant"),
    content: z.array(z.union([textBlock, modelThinkingContentSchema, modelToolCallSchema])),
    timestamp,
  }),
  completedBlocks: z.record(
    z.string().regex(/^(0|[1-9]\d*)$/),
    z.union([textBlock, modelToolCallSchema]),
  ),
});

const sessionProtocolSubjectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session") }).strict(),
  z.object({ type: z.literal("message"), id: nonEmptyStringSchema }).strict(),
  z.object({ type: z.literal("tool"), id: nonEmptyStringSchema }).strict(),
  z.object({ type: z.literal("agent"), id: nonEmptyStringSchema }).strict(),
  z.object({ type: z.literal("operation"), id: nonEmptyStringSchema }).strict(),
]);

const noticeFields = {
  severity: z.enum(["info", "warn", "error"]),
  title: noticeTitleSchema,
  content: z
    .array(z.string().max(SESSION_PROTOCOL_NOTICE_CONTENT_ENTRY_MAX_CHARS))
    .min(1)
    .max(SESSION_PROTOCOL_NOTICE_CONTENT_MAX_ENTRIES)
    .optional(),
};
const historyNotice = z.strictObject({ kind: z.literal("historyUnavailable"), ...noticeFields });
const automationFailureNotice = z.strictObject({
  ...noticeFields,
  kind: z.literal("automationFailed"),
  severity: z.literal("error"),
  instanceId: automationId,
  runId: nonEmptyStringSchema,
});
const notificationTitles = z
  .array(z.string().max(SESSION_PROTOCOL_NOTICE_CONTENT_ENTRY_MAX_CHARS))
  .max(MAX_INBOX_ENTRIES);
const sessionProtocolNoticeSchema = z.discriminatedUnion("kind", [
  historyNotice,
  automationFailureNotice,
  z.strictObject({
    kind: z.literal("notifications"),
    severity: z.literal("info"),
    title: noticeTitleSchema,
    content: notificationTitles,
  }),
]);
const operationKindSchema = z.enum(["autoCompaction", "manualCompaction", "reload"]);
const operationOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("succeeded") }),
  z.strictObject({ status: z.literal("failed"), error: nonEmptyStringSchema }),
  z.strictObject({ status: z.literal("skipped"), reason: z.literal("noEligibleHistory") }),
  z.strictObject({
    status: z.literal("cancelled"),
    reason: z.enum(["interrupted", "sessionRecovered"]),
  }),
]);
const operationBase = { id: nonEmptyStringSchema, kind: operationKindSchema, startedAt: timestamp };
const sessionProtocolOperationSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...operationBase, status: z.literal("running") }),
  ...operationOutcomeSchema.options.map((schema) =>
    schema.extend({ ...operationBase, finishedAt: timestamp }),
  ),
]) as z.ZodType<SessionProtocolOperation>;

const sessionProtocolTimelineItemBaseSchema = {
  id: nonEmptyStringSchema,
  sequence: z.number().int().positive(),
  createdAt: z.number().finite().nonnegative(),
};

const sessionProtocolTimelineItemSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...sessionProtocolTimelineItemBaseSchema,
      type: z.literal("message"),
      messageId: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      ...sessionProtocolTimelineItemBaseSchema,
      type: z.literal("tool"),
      toolId: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      ...sessionProtocolTimelineItemBaseSchema,
      type: z.literal("notice"),
      notice: sessionProtocolNoticeSchema,
    })
    .strict(),
  z
    .object({
      ...sessionProtocolTimelineItemBaseSchema,
      type: z.literal("operation"),
      operationId: nonEmptyStringSchema,
    })
    .strict(),
]);

const sessionProtocolTimelineSchema = z
  .object({
    sequence: z.number().int().nonnegative(),
    items: z.array(sessionProtocolTimelineItemSchema),
  })
  .strict();

const sessionProtocolToolRunBaseSchema = z.object({
  id: nonEmptyStringSchema,
  toolCallId: nonEmptyStringSchema,
  toolName: nonEmptyStringSchema,
  facetIds: z.array(nonEmptyStringSchema),
});

const sessionProtocolToolPositionSchema = z
  .object({
    messageId: nonEmptyStringSchema,
    contentIndex: z.number().int().nonnegative(),
  })
  .strict();

const sessionProtocolToolRunSchema = z.discriminatedUnion("status", [
  sessionProtocolToolRunBaseSchema
    .extend({
      status: z.literal("streaming"),
      origin: sessionProtocolToolPositionSchema,
    })
    .strict(),
  sessionProtocolToolRunBaseSchema
    .extend({
      status: z.enum(["queued", "running", "succeeded", "failed", "blocked", "cancelled"]),
      call: sessionProtocolToolPositionSchema,
      startedAt: z.number().finite().optional(),
      finishedAt: z.number().finite().optional(),
      resultMessageId: nonEmptyStringSchema.optional(),
      cancellation: z.enum(["notStarted", "mayHaveRun"]).optional(),
      error: z.string().optional(),
    })
    .strict(),
]);

const sessionProtocolAgentUsageSchema = z
  .object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    contextWindowUsageTokens: z.number().int().nonnegative(),
    contextWindow: z.number().int().nonnegative(),
  })
  .strict();

const sessionProtocolFacetSchema = z
  .object({
    id: nonEmptyStringSchema,
    subject: sessionProtocolSubjectSchema,
    kind: nonEmptyStringSchema,
    version: z.number().int().positive(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

const usageCheckpointSchema = z.strictObject({
  historyEntryId: messageId,
  modelContextKey: nonEmptyStringSchema,
  tokens: z.number().int().nonnegative(),
});

const sessionProtocolPendingUserMessageSchema = z
  .object({
    id: nonEmptyStringSchema,
    mode: z.enum(["queue", "steer", "record"]),
    content: inputContentSchema,
  })
  .strict();

const sessionProtocolPendingUserMessagesStateSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    messages: z.array(sessionProtocolPendingUserMessageSchema),
  })
  .strict()
  .superRefine((state, ctx) => {
    const ids = new Set<string>();
    for (const message of state.messages) {
      if (ids.has(message.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["messages"],
          message: `duplicate pending user message id '${message.id}'`,
        });
      }
      ids.add(message.id);
    }
  }) as z.ZodType<SessionProtocolPendingUserMessagesState>;

// z.record drops the own key "__proto__", which is a valid client key.
const clientKeysSchema = z.custom<Record<string, string>>(
  (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(([key, id]) => key.trim() && typeof id === "string" && id.trim()),
);

const pendingCallSchema = z.strictObject({
  started: z.boolean(),
  messageId,
  call: modelToolCallSchema,
  result: modelToolResultMessageSchema.optional(),
});
const agentBase = {
  id: agentId,
  parentId: agentId.nullable(),
  title: nonEmptyStringSchema.optional(),
  depth: z.number().int().nonnegative(),
  createdAt: timestamp,
  lifecycle: sessionProtocolSessionLifecycleSchema,
  idleReason: sessionProtocolIdleReasonSchema.nullable(),
  execution: z
    .strictObject({
      revision: z.number().int().positive(),
      startedAt: timestamp,
      interruptRequested: z.boolean(),
      finishedAt: timestamp.optional(),
    })
    .optional(),
  pendingUserMessages: sessionProtocolPendingUserMessagesStateSchema,
  usage: sessionProtocolAgentUsageSchema,
  costTotal: z.number().nonnegative(),
};
const agentSchema: z.ZodType<SessionProtocolAgent> = z.discriminatedUnion("runtime", [
  nativeAgentConfigSchema.extend({
    ...agentBase,
    windows: z.array(z.strictObject({ entries: z.array(sessionProtocolMessageSchema) })).min(1),
    usageCheckpoint: usageCheckpointSchema.optional(),
    draft: draftSchema.optional(),
    pendingCalls: z.array(pendingCallSchema),
    timeline: sessionProtocolTimelineSchema,
    tools: z.record(nonEmptyStringSchema, sessionProtocolToolRunSchema),
    operations: z.record(nonEmptyStringSchema, sessionProtocolOperationSchema),
    facets: z.record(nonEmptyStringSchema, sessionProtocolFacetSchema),
  }),
  externalAgentConfigSchema.extend({
    ...agentBase,
    externalSessionId: nonEmptyStringSchema.optional(),
  }),
]);
const sessionSnapshotFields = {
  agents: z.record(nonEmptyStringSchema, agentSchema),
  unavailable: z.record(nonEmptyStringSchema, nonEmptyStringSchema),
  sessionId: nonEmptyStringSchema,
  attributes: sessionAttributesSchema,
  createdAt: timestamp,
  revision: z.number().int().positive(),
  costTotal: z.number().nonnegative(),
  catalog: sessionProtocolContentCatalogSnapshotSchema,
  executionEnvironment: sessionProtocolExecutionEnvironmentSnapshotSchema,
  inbox: z.array(inboxEntry),
  automationsEnabled: z.boolean(),
  automations: z.array(automationInstance),
  clientKeys: clientKeysSchema,
};

export const sessionProtocolSnapshotSchema: z.ZodType<SessionProtocolSnapshot> = z
  .strictObject(sessionSnapshotFields)
  .superRefine((session, ctx) => {
    if (!Object.hasOwn(session.agents, session.sessionId))
      ctx.addIssue({ code: "custom", message: "missing main agent" });
    for (const id of Object.keys(session.unavailable)) {
      if (!Object.hasOwn(session.agents, id))
        ctx.addIssue({ code: "custom", path: ["unavailable", id], message: "unknown agent" });
    }
    for (const [id, agent] of Object.entries(session.agents)) {
      const issue = (field: string, message: string) =>
        ctx.addIssue({ code: "custom", path: ["agents", id, field], message });
      const parent = agent.parentId === null ? undefined : session.agents[agent.parentId];
      const validIdentity =
        id === session.sessionId
          ? agent.parentId === null &&
            agent.depth === 0 &&
            agent.title === undefined &&
            agent.runtime === "native"
          : agent.title && parent?.runtime === "native" && agent.depth === parent.depth + 1;
      if (id !== agent.id || !validIdentity) issue("parentId", "invalid agent identity or parent");
      if (agent.lifecycle === "idle") {
        if (
          agent.pendingUserMessages.messages.length ||
          (agent.runtime === "native" && (agent.draft || agent.pendingCalls.length))
        )
          issue("lifecycle", "idle agent has unfinished work");
        if (
          agent.execution
            ? agent.execution.finishedAt === undefined || !agent.idleReason
            : agent.idleReason !== null
        )
          issue("execution", "inconsistent idle outcome");
      } else if (
        !agent.execution ||
        agent.execution.finishedAt !== undefined ||
        agent.idleReason !== null
      ) {
        issue("execution", "inconsistent running agent");
      }
      if (agent.runtime !== "native") continue;
      const messages = new Map<string, SessionProtocolMessage | SessionProtocolDraft>();
      const entries = allEntries(agent);
      const recovered = new Set<string>();
      for (const [index, entry] of entries.entries()) {
        if (messages.has(entry.id)) issue("windows", `duplicate message id '${entry.id}'`);
        messages.set(entry.id, entry);
        if (!entry.recoveredResults) continue;
        const previous = entries[index - 1];
        if (
          entry.message.role !== "user" ||
          previous?.message.role !== "assistant" ||
          (previous.message.stopReason !== "aborted" && previous.message.stopReason !== "error")
        )
          issue("windows", `invalid recovery message '${entry.id}'`);
        for (const { toolCallId, toolName } of entry.recoveredResults) {
          const tool = agent.tools[toolCallId];
          if (
            recovered.has(toolCallId) ||
            !Object.hasOwn(agent.tools, toolCallId) ||
            !tool ||
            tool.status === "streaming" ||
            tool.call.messageId !== previous?.id ||
            tool.toolName !== toolName ||
            tool.resultMessageId !== undefined
          )
            issue("windows", `invalid recovery result for '${toolCallId}'`);
          recovered.add(toolCallId);
        }
      }
      if (agent.draft) {
        if (messages.has(agent.draft.id))
          issue("draft", `duplicate message id '${agent.draft.id}'`);
        messages.set(agent.draft.id, agent.draft);
      }
      for (const input of agent.pendingUserMessages.messages) {
        if (messages.has(input.id))
          issue("pendingUserMessages", `pending input '${input.id}' is already in history`);
      }
      const checkpoint = agent.usageCheckpoint;
      if (checkpoint) {
        const source = agent.windows
          .at(-1)
          ?.entries.find((entry) => entry.id === checkpoint.historyEntryId)?.message;
        if (
          checkpoint.modelContextKey !== agent.modelContextKey ||
          source?.role !== "assistant" ||
          source.stopReason === "aborted" ||
          source.stopReason === "error" ||
          source.provider !== agent.model.provider ||
          source.model !== agent.model.id ||
          checkpoint.tokens !==
            source.usage.input +
              source.usage.cacheRead +
              source.usage.cacheWrite +
              source.usage.output
        )
          issue(
            "usageCheckpoint",
            "checkpoint does not match the current context and completed assistant usage",
          );
      }
      const calls = new Set<string>();
      for (const { messageId, call, result, started } of agent.pendingCalls) {
        const tool = agent.tools[call.id];
        if (
          calls.has(call.id) ||
          !Object.hasOwn(agent.tools, call.id) ||
          !tool ||
          tool.status === "streaming" ||
          tool.call.messageId !== messageId ||
          tool.toolName !== call.name ||
          tool.resultMessageId !== undefined ||
          (tool.startedAt !== undefined) !== started ||
          (tool.finishedAt !== undefined) !== Boolean(result) ||
          (result && (result.toolCallId !== call.id || result.toolName !== call.name))
        )
          issue("pendingCalls", `invalid pending tool call '${call.id}'`);
        calls.add(call.id);
      }
      const timelineIds = new Set<string>();
      const timelineTools = new Set<string>();
      const timelineOperations = new Set<string>();
      if (agent.timeline.sequence !== agent.timeline.items.length)
        issue("timeline", "invalid timeline length");
      for (const [index, item] of agent.timeline.items.entries()) {
        if (timelineIds.has(item.id) || item.sequence !== index + 1)
          issue("timeline", `invalid timeline identity or position '${item.id}'`);
        timelineIds.add(item.id);
        if (item.type === "message" && !messages.has(item.messageId))
          issue("timeline", `unknown message '${item.messageId}'`);
        if (item.type === "tool") {
          if (timelineTools.has(item.toolId) || !Object.hasOwn(agent.tools, item.toolId))
            issue("timeline", `invalid tool reference '${item.toolId}'`);
          timelineTools.add(item.toolId);
        }
        if (item.type === "operation") {
          if (
            timelineOperations.has(item.operationId) ||
            !Object.hasOwn(agent.operations, item.operationId)
          )
            issue("timeline", `invalid operation reference '${item.operationId}'`);
          timelineOperations.add(item.operationId);
        }
      }
      for (const [key, operation] of Object.entries(agent.operations)) {
        if (!timelineOperations.has(key) || key !== operation.id)
          issue("operations", `invalid operation identity '${key}'`);
      }
      for (const [key, tool] of Object.entries(agent.tools)) {
        if (!timelineTools.has(key) || key !== tool.id || key !== tool.toolCallId)
          issue("tools", `invalid tool identity '${key}'`);
        for (const facetId of tool.facetIds) {
          const facet = agent.facets[facetId];
          if (
            !Object.hasOwn(agent.facets, facetId) ||
            facet?.subject.type !== "tool" ||
            facet.subject.id !== key
          )
            issue("tools", `tool '${key}' references invalid facet '${facetId}'`);
        }
        if (tool.status === "streaming") {
          if (tool.origin.messageId !== agent.draft?.id)
            issue("tools", `streaming tool '${key}' has no matching draft`);
          continue;
        }
        const { messageId, contentIndex } = tool.call;
        const source = messages.get(messageId);
        // Draft text/thinking previews combine blocks, so their indices aren't Pi's indices.
        const block =
          source && source === agent.draft
            ? source.completedBlocks[contentIndex]
            : source?.message.role === "assistant"
              ? source.message.content[contentIndex]
              : undefined;
        if (block?.type !== "toolCall" || block.id !== key || block.name !== tool.toolName)
          issue("tools", `tool '${key}' does not match its assistant block`);
        if ((tool.status === "queued" || tool.status === "running") && !calls.has(key))
          issue("tools", `tool '${key}' has no pending call`);
        if ((tool.resultMessageId === undefined && !calls.has(key)) !== recovered.has(key))
          issue("tools", `inconsistent recovery result for '${key}'`);
        if ((tool.status === "cancelled") !== (tool.cancellation !== undefined))
          issue("tools", `invalid cancellation for '${key}'`);
        if (tool.resultMessageId !== undefined) {
          const result = messages.get(tool.resultMessageId)?.message;
          if (
            result?.role !== "toolResult" ||
            result.toolCallId !== key ||
            result.toolName !== tool.toolName
          )
            issue("tools", `tool '${key}' has no matching result message`);
        }
      }
      for (const [key, facet] of Object.entries(agent.facets)) {
        const { subject } = facet;
        if (
          key !== facet.id ||
          (subject.type === "message" && !messages.has(subject.id)) ||
          (subject.type === "tool" && !Object.hasOwn(agent.tools, subject.id)) ||
          (subject.type === "agent" && !Object.hasOwn(session.agents, subject.id)) ||
          (subject.type === "operation" && !Object.hasOwn(agent.operations, subject.id))
        )
          issue("facets", `invalid facet identity or subject '${key}'`);
      }
    }
  });

const completedContentSchema = z.union([
  z.strictObject({ type: z.literal("reference"), contentIndex }),
  textBlock,
  modelThinkingContentSchema,
  modelToolCallSchema,
]);
const toolActivitySchema = z.strictObject({
  toolCallId,
  type: nonEmptyStringSchema,
  toolName: z.string().optional(),
  command: z.string().optional(),
  path: z.string().optional(),
  status: z.enum(["success", "error"]).optional(),
  reason: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  presentation: z
    .strictObject({
      actionByStatus: z.strictObject({
        preparing: nonEmptyStringSchema,
        queued: nonEmptyStringSchema,
        running: nonEmptyStringSchema,
        succeeded: nonEmptyStringSchema,
        failed: nonEmptyStringSchema,
        blocked: nonEmptyStringSchema,
        cancelled: nonEmptyStringSchema,
      }),
      operation: nonEmptyStringSchema.optional(),
      subject: nonEmptyStringSchema,
      subjectWrap: z.enum(["word", "character"]),
      details: z
        .array(
          z.strictObject({
            text: clientToolPresentationDetailSchema,
            tone: z.enum(["added", "removed"]).optional(),
            wrap: z.enum(["word", "character"]),
          }),
        )
        .max(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAILS)
        .optional(),
      metadata: z
        .array(clientToolPresentationMetadataSchema)
        .max(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_METADATA),
    })
    .refine(
      (value) =>
        utf8ByteLength(JSON.stringify(value)) <=
        2 * SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES,
    ),
});
const previewUpdateSchema = z.union([
  z.strictObject({ append: z.string() }),
  z.strictObject({ replace: z.string() }),
]);
const agentEvent = { agentId, timestamp };
const noticeEvent = {
  type: z.literal("notice.recorded"),
  ...agentEvent,
  noticeId: nonEmptyStringSchema,
};
const messageEvent = { ...agentEvent, messageId };
const sessionProtocolEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("session.initialized"),
    automationsEnabled: z.boolean(),
    timestamp,
    attributes: sessionAttributesSchema,
    catalog: sessionProtocolContentCatalogSnapshotSchema,
  }),
  z.strictObject({
    type: z.literal("catalog.changed"),
    timestamp,
    catalog: sessionProtocolContentCatalogSnapshotSchema,
  }),
  z.strictObject({
    type: z.literal("agent.created"),
    ...agentEvent,
    parentId: agentId.nullable(),
    title: nonEmptyStringSchema.optional(),
    config: sessionProtocolAgentConfigSchema,
  }),
  z.strictObject({
    type: z.literal("agent.availabilityChanged"),
    ...agentEvent,
    reason: nonEmptyStringSchema.nullable(),
  }),
  z.strictObject({ type: z.literal("agent.started"), ...agentEvent }),
  z.strictObject({ type: z.literal("agent.interruptRequested"), ...agentEvent }),
  z.strictObject({
    type: z.literal("agent.idle"),
    ...agentEvent,
    reason: sessionProtocolIdleReasonSchema,
  }),
  z.strictObject({
    type: z.literal("externalAgent.usageReported"),
    ...agentEvent,
    usage: sessionProtocolAgentUsageSchema,
    costTotal: z.number().nonnegative(),
  }),
  z.strictObject({
    type: z.literal("externalAgent.sessionBound"),
    ...agentEvent,
    externalSessionId: nonEmptyStringSchema,
  }),
  z.strictObject({
    type: z.literal("settings.changed"),
    ...agentEvent,
    settings: sessionProtocolSettingsSnapshotSchema,
  }),
  z.strictObject({
    type: z.literal("model.changed"),
    ...agentEvent,
    model: sessionProtocolModelSnapshotSchema,
  }),
  z.strictObject({
    type: z.literal("instructions.changed"),
    ...agentEvent,
    prompt: promptSchema,
    policy: policySchema,
  }),
  z.strictObject({
    type: z.literal("context.keyChanged"),
    ...agentEvent,
    modelContextKey: nonEmptyStringSchema,
  }),
  z.strictObject({
    type: z.literal("input.accepted"),
    ...messageEvent,
    mode: sessionProtocolPendingUserMessageSchema.shape.mode,
    content: inputContentSchema,
    clientKey: nonEmptyStringSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("input.recorded"),
    ...messageEvent,
    content: inputContentSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("input.cancelled"),
    ...agentEvent,
    messageIds: z.array(messageId).min(1),
  }),
  z.strictObject({
    type: z.literal("inbox.changed"),
    ...agentEvent,
    change: inboxChange,
  }),
  z.strictObject({
    type: z.literal("automations.changed"),
    ...agentEvent,
    instances: z.array(automationInstance),
  }),
  z.strictObject({
    type: z.literal("notification.recorded"),
    ...messageEvent,
    content: inputContentSchema,
    titles: notificationTitles,
  }),
  z.strictObject({
    type: z.literal("system.recorded"),
    ...messageEvent,
    message: modelSystemMessageSchema,
  }),
  z.strictObject({ type: z.literal("assistant.started"), ...messageEvent }),
  z
    .strictObject({
      type: z.literal("assistant.preview"),
      ...messageEvent,
      text: previewUpdateSchema.optional(),
      thinking: previewUpdateSchema.optional(),
    })
    .refine((event) => event.text || event.thinking),
  z.strictObject({
    type: z.literal("assistant.textCompleted"),
    ...messageEvent,
    contentIndex,
    block: textBlock,
  }),
  z.strictObject({ type: z.literal("assistant.retried"), ...messageEvent }),
  z.strictObject({
    type: z.literal("assistant.completed"),
    ...messageEvent,
    metadata: assistantSchema.extend({ content: z.never().optional() }) as z.ZodType<
      Omit<AssistantMessage, "content">
    >,
    content: z.array(completedContentSchema),
  }),
  z.strictObject({
    type: z.literal("tool.previewed"),
    ...messageEvent,
    contentIndex,
    toolName: nonEmptyStringSchema,
    activity: toolActivitySchema,
  }),
  z.strictObject({ type: z.literal("tool.discarded"), ...agentEvent, toolCallId }),
  z.strictObject({
    type: z.literal("tool.called"),
    ...messageEvent,
    contentIndex,
    call: modelToolCallSchema,
  }),
  z.strictObject({ type: z.literal("tool.activity"), ...agentEvent, activity: toolActivitySchema }),
  z.strictObject({ type: z.literal("tool.started"), ...agentEvent, toolCallId }),
  z
    .strictObject({
      type: z.literal("tool.completed"),
      ...agentEvent,
      result: modelToolResultMessageSchema,
      outcome: z.enum(["succeeded", "failed", "blocked", "cancelled"]),
      cancellation: z.enum(["notStarted", "mayHaveRun"]).optional(),
      activity: toolActivitySchema.optional(),
      resultDetails: z.enum(["word", "character"]).optional(),
    })
    .refine((event) => (event.outcome === "cancelled") === (event.cancellation !== undefined)),
  z.strictObject({ type: z.literal("tool.recorded"), ...messageEvent, toolCallId }),
  z.strictObject({
    type: z.literal("toolRecovery.recorded"),
    ...messageEvent,
    toolCallIds: z.array(toolCallId).min(1),
    errorMessage: z.string().optional(),
    continueOriginalRequest: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("context.compacted"),
    ...messageEvent,
    throughMessageId: messageId,
    content: inputContentSchema,
  }),
  z.strictObject({
    type: z.literal("operation.started"),
    ...agentEvent,
    operationId: nonEmptyStringSchema,
    kind: operationKindSchema,
  }),
  z.strictObject({
    type: z.literal("operation.finished"),
    ...agentEvent,
    operationId: nonEmptyStringSchema,
    outcome: operationOutcomeSchema,
  }),
  z.discriminatedUnion("kind", [
    historyNotice.extend(noticeEvent),
    automationFailureNotice.extend(noticeEvent),
  ]),
]);

const batchFields = {
  fromRevision: z.number().int().nonnegative(),
  toRevision: z.number().int().positive(),
  events: z.array(sessionProtocolEventSchema).min(1),
};
function revisionAdvances(batch: SessionProtocolBatch) {
  return batch.toRevision > batch.fromRevision;
}
const revisionError = {
  path: ["toRevision"],
  message: "toRevision must be greater than fromRevision",
};
export const sessionProtocolBatchSchema: z.ZodType<SessionProtocolBatch> = z
  .strictObject(batchFields)
  .refine(revisionAdvances, revisionError);
const sessionProtocolDeltaMessageSchema: z.ZodType<SessionProtocolDeltaMessage> = z
  .strictObject({
    ...batchFields,
    fromRevision: z.number().int().positive(),
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("session.delta"),
    sessionId: nonEmptyStringSchema,
  })
  .refine(revisionAdvances, revisionError);

export function createInitialSessionBatch(options: {
  sessionId: string;
  timestamp: number;
  attributes: Record<string, string>;
  catalog: SessionProtocolContentCatalogSnapshot;
  config: SessionProtocolNativeAgentConfig;
  automationsEnabled: boolean;
}): SessionProtocolBatch {
  const { sessionId, timestamp, attributes, catalog, config, automationsEnabled } = options;
  return sessionProtocolBatchSchema.parse({
    fromRevision: 0,
    toRevision: 1,
    events: [
      { type: "session.initialized", timestamp, attributes, catalog, automationsEnabled },
      { type: "agent.created", timestamp, agentId: sessionId, parentId: null, config },
    ],
  });
}

export function isDurableSessionEvent(event: SessionProtocolEvent): boolean {
  switch (event.type) {
    case "automations.changed":
    case "agent.availabilityChanged":
    case "assistant.preview":
    case "tool.previewed":
    case "tool.discarded":
    case "tool.activity":
      return false;
    default:
      return true;
  }
}
export const storedSessionBatchSchema = sessionProtocolBatchSchema.refine(
  (batch) => batch.events.every(isDurableSessionEvent),
  "stored batch contains live events",
);

export function durableSessionBatch(
  batch: SessionProtocolBatch,
  fromRevision: number,
): SessionProtocolBatch | undefined {
  const events = batch.events.filter(isDurableSessionEvent);
  return events.length ? { fromRevision, toRevision: batch.toRevision, events } : undefined;
}

const sessionProtocolEphemeralAgentThreadUpdateEventSchema = z
  .object({
    type: z.literal("ephemeral-agent.thread-update"),
    contextId: nonEmptyStringSchema,
    threadId: nonEmptyStringSchema,
    update: z
      .object({
        costTotal: z.number().finite(),
        usage: sessionProtocolAgentUsageSchema,
        lastActivityText: z.string().optional(),
      })
      .strip(),
  })
  .strip();

const sessionProtocolFeedbackEventSchema = z
  .object({
    type: z.literal("feedback.notice"),
    title: noticeTitleSchema,
    tone: z.enum(["default", "error"]),
    presentation: z.literal("footer"),
    durationMs: z.number().int().positive().max(60_000),
  })
  .strip();

const sessionProtocolEphemeralEventSchema = z.union([
  sessionProtocolEphemeralAgentThreadUpdateEventSchema,
  sessionProtocolFeedbackEventSchema,
]);

const sessionProtocolEphemeralMessageSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("session.ephemeral"),
    sessionId: nonEmptyStringSchema,
    event: sessionProtocolEphemeralEventSchema,
  })
  .strip();

const subagentActivityLineSchema = z
  .string()
  .refine((text) => !text.includes("\n") && !text.includes("\r"), "must be one line");
const subagentActivityShortTextSchema = subagentActivityLineSchema
  .min(1)
  .refine((text) => text.trim().length > 0)
  .refine(
    (text) => utf8ByteLength(text) <= SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
    `must not exceed ${SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES} UTF-8 bytes`,
  );

const subagentToolPresentationSchema = z
  .object({
    action: subagentActivityShortTextSchema,
    operation: subagentActivityShortTextSchema.optional(),
    subject: nonEmptyStringSchema.refine(
      (subject) => utf8ByteLength(subject) <= SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES,
      `must not exceed ${SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES} UTF-8 bytes`,
    ),
    subjectWrap: z.enum(["word", "character"]),
    details: z
      .array(
        z
          .object({
            text: subagentActivityLineSchema,
            tone: z.enum(["added", "removed"]).optional(),
            wrap: z.enum(["word", "character"]),
          })
          .strip(),
      )
      .refine(
        (details) =>
          subagentTextEntriesBytes(details) <= SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES,
        `text must not exceed ${SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES} UTF-8 bytes`,
      ),
    metadata: z
      .array(subagentActivityLineSchema)
      .refine(
        (metadata) =>
          subagentTextEntriesBytes(metadata.map((text) => ({ text }))) <=
          SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES,
        `text must not exceed ${SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES} UTF-8 bytes`,
      ),
  })
  .strip();

const sessionProtocolSubagentActivitySchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("assistant"),
      text: nonEmptyStringSchema.refine(
        (text) => utf8ByteLength(text) <= SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES,
        `must not exceed ${SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES} UTF-8 bytes`,
      ),
    })
    .strip(),
  z
    .object({
      type: z.literal("tool"),
      toolName: subagentActivityShortTextSchema,
      outcome: z.enum(["succeeded", "failed", "blocked", "cancelled"]),
      presentation: subagentToolPresentationSchema,
    })
    .strip(),
  z
    .object({
      type: z.literal("notice"),
      severity: z.enum(["info", "warn", "error"]),
      title: subagentActivityShortTextSchema,
      content: z
        .array(z.string())
        .refine(
          (content) =>
            subagentTextEntriesBytes(content.map((text) => ({ text }))) <=
            SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES,
          `text must not exceed ${SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES} UTF-8 bytes`,
        )
        .optional(),
    })
    .strip(),
]);

const sessionProtocolSubagentActivitiesAgentStateSchema = z
  .object({
    runRevision: z.number().int().positive(),
    activities: z
      .array(sessionProtocolSubagentActivitySchema)
      .max(SESSION_PROTOCOL_MAX_SUBAGENT_ACTIVITIES),
  })
  .strip();

const sessionProtocolSubagentActivitiesStateSchema = z
  .object({
    revision: z.number().int().positive(),
    agents: z.record(nonEmptyStringSchema, sessionProtocolSubagentActivitiesAgentStateSchema),
  })
  .strip() as z.ZodType<SessionProtocolSubagentActivitiesState>;

const sessionProtocolSubagentActivitiesEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("agent.set"),
      agentId: nonEmptyStringSchema,
      state: sessionProtocolSubagentActivitiesAgentStateSchema,
    })
    .strict(),
  z.object({ type: z.literal("agent.remove"), agentId: nonEmptyStringSchema }).strict(),
]);

const sessionProtocolSubagentActivitiesMessageSchema = z
  .object({
    version: z.literal(SESSION_PROTOCOL_VERSION),
    type: z.literal("session.subagentActivities"),
    sessionId: nonEmptyStringSchema,
    revision: z.number().int().positive(),
    events: z
      .array(sessionProtocolSubagentActivitiesEventSchema)
      .refine(
        (events) => new Set(events.map((event) => event.agentId)).size === events.length,
        "must not contain duplicate agent ids",
      ),
  })
  .strict();

const sessionProtocolInitializeResultSchema = z
  .object({
    protocolVersion: z.literal(SESSION_PROTOCOL_VERSION),
    methods: sessionProtocolMethodListSchema,
    alreadyInitialized: z.boolean(),
  })
  .strip();

const sessionProtocolCreateResultSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
  })
  .strip();

const sessionProtocolObserveResultSchema = z
  .object({
    snapshot: sessionProtocolSnapshotSchema,
    subagentActivities: sessionProtocolSubagentActivitiesStateSchema,
  })
  .strip();

const sessionProtocolSetRetentionResultSchema = z
  .object({ retainedUntil: z.number().int().nonnegative().nullable() })
  .strip();

const count = z.number().int().nonnegative();
const openingSession = z.object({ state: z.literal("opening") });
const loadedSession = z.object({
  state: z.literal("loaded"),
  holds: z.object({
    clients: count,
    retainedUntil: count.nullable(),
    automations: count,
    scheduledReminders: count,
  }),
  work: z.object({
    mainAgent: z.boolean(),
    subagents: count,
    backgroundJobs: count,
    pendingJobOutput: z.boolean(),
    operations: count,
  }),
});
const sessionProtocolLoadStatusSchema = z.discriminatedUnion("state", [
  openingSession,
  loadedSession,
  z.object({ state: z.literal("disposing") }),
  z.object({ state: z.literal("disposalFailed") }),
  z.object({ state: z.literal("unloaded") }),
]);
export type SessionProtocolLoadStatus = z.infer<typeof sessionProtocolLoadStatusSchema>;

const sessionProtocolCollectResultSchema = z.discriminatedUnion("disposed", [
  z.object({ disposed: z.literal(true) }),
  z.object({ disposed: z.literal(false), status: z.union([openingSession, loadedSession]) }),
]);

const sessionProtocolSetRetentionParamsSchema = z
  .object({
    sessionId: nonEmptyStringSchema,
    durationMs: z.number().int().min(1).max(SESSION_PROTOCOL_MAX_RETENTION_MS).nullable(),
  })
  .strip();

const sessionProtocolListResultSchema = z
  .object({
    sessions: z.array(sessionProtocolSessionSummarySchema),
  })
  .strip();

const sessionProtocolSendResultSchema = z.object({ messageId: nonEmptyStringSchema });
const sessionProtocolRetryResultSchema = z.object({});

const sessionProtocolCancelPendingMessagesResultSchema = z
  .object({
    cancelled: z.array(sessionProtocolPendingUserMessageSchema),
  })
  .strip();

const sessionProtocolExecResultSchema = z
  .object({
    output: z.string(),
    stdout: z.string(),
    stderr: z.string(),
    exitCode: z.number().int().nullable(),
    truncated: z.boolean(),
    timedOut: z.boolean(),
    aborted: z.boolean(),
    closeSignal: z.string().nullable(),
  })
  .strip();

const sessionProtocolCancelExecResultSchema = z
  .object({
    cancelled: z.boolean(),
  })
  .strip();

const sessionProtocolSampleResultSchema = z
  .object({
    message: modelAssistantMessageSchema,
  })
  .strip();

const sessionProtocolInterruptResultSchema = z
  .object({
    interrupted: z.boolean(),
    cancelled: z.array(sessionProtocolPendingUserMessageSchema),
  })
  .strip();

const sessionProtocolSettingsUpdateResultSchema = z
  .object({
    revision: z.number().int().positive(),
    settings: sessionProtocolSettingsSnapshotSchema,
  })
  .strip();

const sessionProtocolRevisionResultSchema = z.object({ revision: z.number().int().positive() });

const sessionProtocolReloadResultSchema = z
  .object({
    revision: z.number().int().positive(),
    warnings: z.array(z.string()),
    counts: z
      .object({
        personas: z.number().int().nonnegative(),
        prompts: z.number().int().nonnegative(),
        skills: z.number().int().nonnegative(),
      })
      .strip(),
  })
  .strip();

const sessionProtocolResolvePromptResultSchema = z
  .object({
    promptId: nonEmptyStringSchema,
    text: z.string(),
  })
  .strip();

const sessionProtocolAutocompletePathsResultSchema = z
  .object({
    paths: z.array(z.string()),
  })
  .strip();

const sessionProtocolUnobserveResultSchema = z
  .object({
    unobserved: z.literal(true),
  })
  .strip();

const sessionProtocolInterruptSubagentResultSchema = z
  .object({
    found: z.boolean(),
  })
  .strip();

const sessionProtocolEphemeralCreateResultSchema = z
  .object({
    contextId: nonEmptyStringSchema,
  })
  .strip();

const sessionProtocolEphemeralSubmitResultSchema = z
  .object({
    threadId: nonEmptyStringSchema,
    response: z.string(),
  })
  .strip();

const sessionProtocolEphemeralCloseResultSchema = z
  .object({
    closed: z.boolean(),
  })
  .strip();

const sessionProtocolClientToolAckResultSchema = z
  .object({
    accepted: z.boolean(),
  })
  .strip();

const sessionProtocolClientToolResultResultSchema = z
  .object({
    accepted: z.boolean(),
  })
  .strip();

export function isSessionProtocolMethod(value: unknown): value is SessionProtocolMethod {
  return typeof value === "string" && SESSION_PROTOCOL_METHOD_SET.has(value);
}

export function createSessionProtocolError(
  code: SessionProtocolErrorCode,
  message: string,
  data?: unknown,
): SessionProtocolError {
  return data === undefined ? { code, message } : { code, message, data };
}

export function createSessionProtocolSuccessResponse<M extends SessionProtocolMethod>(
  id: SessionProtocolRequestId,
  method: M,
  result: SessionProtocolResultByMethod[M],
): SessionProtocolSuccessResponseMessage {
  const parsed = validateSessionProtocolResult(method, result);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }

  const response = {
    version: SESSION_PROTOCOL_VERSION,
    type: "response",
    id,
    ok: true,
    result: parsed.value,
  };
  const parsedResponse = sessionProtocolResponseSuccessSchema.safeParse(response);
  if (!parsedResponse.success) {
    throw new Error(
      `session protocol success response is invalid: ${formatZodError(parsedResponse.error)}`,
    );
  }

  return parsedResponse.data as SessionProtocolSuccessResponseMessage;
}

export function createSessionProtocolErrorResponse(
  id: SessionProtocolRequestId | null,
  code: SessionProtocolErrorCode,
  message: string,
  data?: unknown,
): SessionProtocolErrorResponseMessage {
  const response = {
    version: SESSION_PROTOCOL_VERSION,
    type: "response",
    id,
    ok: false,
    error: createSessionProtocolError(code, message, data),
  };
  const parsed = sessionProtocolResponseErrorSchema.safeParse(response);
  if (!parsed.success) {
    throw new Error(`session protocol error response is invalid: ${formatZodError(parsed.error)}`);
  }

  return parsed.data as SessionProtocolErrorResponseMessage;
}

export function createSessionProtocolDeltaMessage(
  options: SessionProtocolBatch & { sessionId: string },
): SessionProtocolDeltaMessage {
  const message = { version: SESSION_PROTOCOL_VERSION, type: "session.delta", ...options };
  const parsedMessage = sessionProtocolDeltaMessageSchema.safeParse(message);
  if (!parsedMessage.success) {
    throw new Error(
      `session protocol delta message is invalid: ${formatZodError(parsedMessage.error)}`,
    );
  }

  return parsedMessage.data as SessionProtocolDeltaMessage;
}

export function createSessionProtocolEphemeralMessage(options: {
  sessionId: string;
  event: SessionProtocolEphemeralEvent;
}): SessionProtocolEphemeralMessage {
  const message = {
    version: SESSION_PROTOCOL_VERSION,
    type: "session.ephemeral",
    sessionId: options.sessionId,
    event: options.event,
  };
  const parsedMessage = sessionProtocolEphemeralMessageSchema.safeParse(message);
  if (!parsedMessage.success) {
    throw new Error(
      `session protocol ephemeral message is invalid: ${formatZodError(parsedMessage.error)}`,
    );
  }

  return parsedMessage.data as SessionProtocolEphemeralMessage;
}

export function applySessionProtocolSubagentActivitiesMessage(
  state: SessionProtocolSubagentActivitiesState,
  message: SessionProtocolSubagentActivitiesMessage,
): SessionProtocolSubagentActivitiesState {
  if (message.revision <= state.revision) {
    return structuredClone(state);
  }

  const agents = { ...state.agents };
  for (const event of message.events) {
    if (event.type === "agent.set") {
      agents[event.agentId] = structuredClone(event.state);
    } else {
      delete agents[event.agentId];
    }
  }
  return { revision: message.revision, agents };
}

export function createSessionProtocolSubagentActivitiesMessage(options: {
  sessionId: string;
  revision: number;
  events: SessionProtocolSubagentActivitiesEvent[];
}): SessionProtocolSubagentActivitiesMessage {
  const message = {
    version: SESSION_PROTOCOL_VERSION,
    type: "session.subagentActivities",
    sessionId: options.sessionId,
    revision: options.revision,
    events: options.events,
  };
  const parsedMessage = sessionProtocolSubagentActivitiesMessageSchema.safeParse(message);
  if (!parsedMessage.success) {
    throw new Error(
      `session protocol subagent activities message is invalid: ${formatZodError(parsedMessage.error)}`,
    );
  }

  return parsedMessage.data as SessionProtocolSubagentActivitiesMessage;
}

export { applySessionBatch, applySessionProtocolDelta } from "./session_reducer.js";

export function createSessionProtocolReadyMessage(): SessionProtocolReadyMessage {
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "ready",
    methods: [...SESSION_PROTOCOL_METHODS],
  };
}

export function serializeSessionProtocolMessage(message: SessionProtocolOutgoingMessage): string {
  return JSON.stringify(message);
}

export function parseSessionProtocolRequestLine(line: string): SessionProtocolParseResult {
  if (isBlankProtocolLine(line)) {
    return {
      ok: false,
      id: null,
      error: createSessionProtocolError(
        SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        "request line cannot be empty",
      ),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return {
      ok: false,
      id: null,
      error: createSessionProtocolError(
        SESSION_PROTOCOL_ERROR_CODES.parseError,
        "failed to parse JSON request line",
        {
          cause: error instanceof Error ? error.message : String(error),
        },
      ),
    };
  }

  const parsedIdField = sessionProtocolIdFieldSchema.safeParse(parsed);
  const requestIdCandidate = parsedIdField.success
    ? parseNullableRequestId(parsedIdField.data.id)
    : null;
  const requestId = requestIdCandidate?.ok ? requestIdCandidate.id : null;

  const requestEnvelope = sessionProtocolRequestEnvelopeSchema.safeParse(parsed);
  if (!requestEnvelope.success) {
    if (hasIssue(requestEnvelope.error, [], "invalid_type")) {
      return {
        ok: false,
        id: null,
        error: createSessionProtocolError(
          SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
          "request must be a JSON object",
        ),
      };
    }

    if (hasIssue(requestEnvelope.error, ["id"])) {
      return {
        ok: false,
        id: null,
        error: createSessionProtocolError(
          SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
          "request id must be a non-empty string",
        ),
      };
    }

    if (hasIssue(requestEnvelope.error, ["version"])) {
      const parsedVersionField = sessionProtocolVersionFieldSchema.safeParse(parsed);
      const version = parsedVersionField.success ? parsedVersionField.data.version : undefined;
      return {
        ok: false,
        id: requestId,
        error: createSessionProtocolError(
          SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
          `unsupported session protocol version: ${String(version)}`,
        ),
      };
    }

    if (hasIssue(requestEnvelope.error, ["type"])) {
      return {
        ok: false,
        id: requestId,
        error: createSessionProtocolError(
          SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
          'request.type must be "request"',
        ),
      };
    }

    if (hasIssue(requestEnvelope.error, ["method"])) {
      return {
        ok: false,
        id: requestId,
        error: createSessionProtocolError(
          SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
          "request.method must be a string",
        ),
      };
    }

    if (hasIssue(requestEnvelope.error, ["params"])) {
      return {
        ok: false,
        id: requestId,
        error: createSessionProtocolError(
          SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
          "request.params is required",
        ),
      };
    }

    return {
      ok: false,
      id: requestId,
      error: createSessionProtocolError(
        SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        `request is invalid: ${formatZodError(requestEnvelope.error)}`,
      ),
    };
  }

  const method = requestEnvelope.data.method;
  if (!isSessionProtocolMethod(method)) {
    return {
      ok: false,
      id: requestEnvelope.data.id,
      error: createSessionProtocolError(
        SESSION_PROTOCOL_ERROR_CODES.methodNotFound,
        `unsupported method: ${method}`,
      ),
    };
  }

  const request = createSessionProtocolRequest(
    requestEnvelope.data.id,
    method,
    requestEnvelope.data.params,
  );
  if (!request.ok) {
    return {
      ok: false,
      id: requestEnvelope.data.id,
      error: request.error,
    };
  }

  return {
    ok: true,
    request: request.value,
  };
}

export function createSessionProtocolRequest(
  id: SessionProtocolRequestId,
  method: SessionProtocolMethod,
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolRequestMessage> {
  const parsedId = sessionProtocolRequestIdSchema.safeParse(id);
  if (!parsedId.success) {
    return {
      ok: false,
      error: createSessionProtocolError(
        SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        "request id must be a non-empty string",
      ),
    };
  }

  const parsed = validateSessionProtocolParams(method, params);
  if (!parsed.ok) {
    return parsed;
  }

  return {
    ok: true,
    value: {
      ...requestEnvelope(parsedId.data),
      method,
      params: parsed.value,
    } as SessionProtocolRequestMessage,
  };
}

function requestEnvelope(id: SessionProtocolRequestId): {
  version: typeof SESSION_PROTOCOL_VERSION;
  type: "request";
  id: SessionProtocolRequestId;
} {
  return {
    version: SESSION_PROTOCOL_VERSION,
    type: "request",
    id,
  };
}

function isBlankProtocolLine(line: string): boolean {
  for (let index = 0; index < line.length; index++) {
    const code = line.charCodeAt(index);
    if (code !== 9 && code !== 10 && code !== 13 && code !== 32) {
      return false;
    }
  }
  return true;
}

export function parseSessionProtocolOutgoingLine(line: string): SessionProtocolOutgoingParseResult {
  if (isBlankProtocolLine(line)) {
    return outgoingParseFailure(
      null,
      null,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      "session protocol line cannot be empty",
      undefined,
      "empty_line",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return outgoingParseFailure(
      null,
      null,
      SESSION_PROTOCOL_ERROR_CODES.parseError,
      "failed to parse JSON session protocol line",
      {
        cause: error instanceof Error ? error.message : String(error),
      },
      "parse_error",
    );
  }

  const routing = sessionProtocolOutgoingRoutingSchema.safeParse(parsed);
  if (!routing.success) {
    if (hasIssue(routing.error, [], "invalid_type")) {
      return outgoingParseFailure(
        null,
        null,
        SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        "session protocol payload must be a JSON object",
      );
    }

    if (hasIssue(routing.error, ["version"])) {
      const parsedVersionField = sessionProtocolVersionFieldSchema.safeParse(parsed);
      const version = parsedVersionField.success ? parsedVersionField.data.version : undefined;
      return outgoingParseFailure(
        null,
        null,
        SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        `unsupported session protocol version: ${String(version)}`,
        undefined,
        "unsupported_version",
      );
    }

    const parsedTypeField = sessionProtocolTypeFieldSchema.safeParse(parsed);
    const messageType = parsedTypeField.success ? parsedTypeField.data.type : undefined;
    return outgoingParseFailure(
      null,
      null,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      `unsupported session protocol message type: ${String(messageType)}`,
      undefined,
      "unsupported_message_type",
    );
  }

  if (routing.data.type === "ready") {
    return parseSessionProtocolReadyMessage(parsed);
  }

  if (routing.data.type === "session.delta") {
    return parseSessionProtocolDeltaMessage(parsed);
  }

  if (routing.data.type === "session.ephemeral") {
    return parseSessionProtocolEphemeralMessage(parsed);
  }

  if (routing.data.type === "session.subagentActivities") {
    return parseSessionProtocolSubagentActivitiesMessage(parsed);
  }

  if (
    routing.data.type === "session.clientTool.call" ||
    routing.data.type === "session.clientTool.cancel"
  ) {
    return parseSessionProtocolClientToolMessage(parsed);
  }

  return parseSessionProtocolResponseMessage(parsed);
}

export function validateSessionProtocolParams(
  method: "initialize",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolInitializeParams>;
export function validateSessionProtocolParams(
  method: "session.create",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolCreateParams>;
export function validateSessionProtocolParams(
  method: "session.setRetention",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetRetentionParams>;
export function validateSessionProtocolParams(
  method: "session.loadStatus" | "session.collect",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSessionIdParams>;
export function validateSessionProtocolParams(
  method: "session.list",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolListParams>;
export function validateSessionProtocolParams(
  method: "session.observe",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSessionIdParams>;
export function validateSessionProtocolParams(
  method: "session.unobserve",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolUnobserveParams>;
export function validateSessionProtocolParams(
  method: "session.send",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSendParams>;
export function validateSessionProtocolParams(
  method: "session.cancelPendingMessages",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolCancelPendingMessagesParams>;
export function validateSessionProtocolParams(
  method: "session.retry",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolRetryParams>;
export function validateSessionProtocolParams(
  method: "session.exec",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolExecParams>;
export function validateSessionProtocolParams(
  method: "session.cancelExec",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolCancelExecParams>;
export function validateSessionProtocolParams(
  method: "session.sample",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSampleParams>;
export function validateSessionProtocolParams(
  method: "session.interrupt",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSessionIdParams>;
export function validateSessionProtocolParams(
  method: "session.snapshot",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSessionIdParams>;
export function validateSessionProtocolParams(
  method: "session.reload",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolReloadParams>;
export function validateSessionProtocolParams(
  method: "session.setAutoCompactThreshold",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetAutoCompactThresholdParams>;
export function validateSessionProtocolParams(
  method: "session.setReasoning",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetReasoningParams>;
export function validateSessionProtocolParams(
  method: "session.setPersona",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetPersonaParams>;
export function validateSessionProtocolParams(
  method: "session.resolvePrompt",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolResolvePromptParams>;
export function validateSessionProtocolParams(
  method: "session.autocompletePaths",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolAutocompletePathsParams>;
export function validateSessionProtocolParams(
  method: "session.notify",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolParamsByMethod["session.notify"]>;
export function validateSessionProtocolParams(
  method: "session.cancelNotification",
  params: unknown,
): SessionProtocolParamsValidationResult<
  SessionProtocolParamsByMethod["session.cancelNotification"]
>;
export function validateSessionProtocolParams(
  method: "session.processPendingNotifications",
  params: unknown,
): SessionProtocolParamsValidationResult<
  SessionProtocolParamsByMethod["session.processPendingNotifications"]
>;
export function validateSessionProtocolParams(
  method: "session.automations",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolParamsByMethod["session.automations"]>;
export function validateSessionProtocolParams(
  method: "session.listAutomationRuns",
  params: unknown,
): SessionProtocolParamsValidationResult<
  SessionProtocolParamsByMethod["session.listAutomationRuns"]
>;
export function validateSessionProtocolParams(
  method: "session.readAutomationRun",
  params: unknown,
): SessionProtocolParamsValidationResult<
  SessionProtocolParamsByMethod["session.readAutomationRun"]
>;
export function validateSessionProtocolParams(
  method: "session.compact",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolCompactParams>;
export function validateSessionProtocolParams(
  method: "session.interruptSubagent",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolInterruptSubagentParams>;
export function validateSessionProtocolParams(
  method: "session.ephemeral.create",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolEphemeralCreateParams>;
export function validateSessionProtocolParams(
  method: "session.ephemeral.submit",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolEphemeralSubmitParams>;
export function validateSessionProtocolParams(
  method: "session.ephemeral.close",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolEphemeralCloseParams>;
export function validateSessionProtocolParams(
  method: "session.clientTool.ack",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolClientToolAckParams>;
export function validateSessionProtocolParams(
  method: "session.clientTool.result",
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolClientToolResultParams>;
export function validateSessionProtocolParams(
  method: SessionProtocolMethod,
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolParamsByMethod[SessionProtocolMethod]>;
export function validateSessionProtocolParams(
  method: SessionProtocolMethod,
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolParamsByMethod[SessionProtocolMethod]> {
  switch (method) {
    case "initialize":
      return validateInitializeParams(params);
    case "session.create":
      return validateCreateParams(params);
    case "session.loadStatus":
    case "session.collect":
      return validateSessionIdParams(method, params);
    case "session.setRetention": {
      const parsed = sessionProtocolSetRetentionParamsSchema.safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.observe":
      return validateSessionIdParams("session.observe", params);
    case "session.unobserve":
      return validateSessionIdParams("session.unobserve", params);
    case "session.send": {
      const parsed = sessionProtocolSendParamsSchema.safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.exec":
      return validateExecParams(params);
    case "session.cancelExec":
      return validateCancelExecParams(params);
    case "session.sample":
      return validateSampleParams(params);
    case "session.list":
      return validateNoParams(method, params);
    case "session.cancelPendingMessages":
    case "session.retry":
    case "session.interrupt":
    case "session.snapshot":
    case "session.reload":
      return validateSessionIdParams(method, params);
    case "session.setAutoCompactThreshold":
      return validateSetAutoCompactThresholdParams(params);
    case "session.setReasoning":
      return validateSetReasoningParams(params);
    case "session.setPersona":
      return validateSetPersonaParams(params);
    case "session.resolvePrompt":
      return validateResolvePromptParams(params);
    case "session.autocompletePaths":
      return validateAutocompletePathsParams(params);
    case "session.notify": {
      const parsed = sessionProtocolSessionIdParamsSchema
        .extend({ messages: notificationBatch })
        .safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.cancelNotification": {
      const parsed = sessionProtocolSessionIdParamsSchema
        .extend({ notificationId: nonEmptyStringSchema })
        .safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.processPendingNotifications": {
      const parsed = sessionProtocolSessionIdParamsSchema.extend({}).safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.automations": {
      const parsed = sessionProtocolSessionIdParamsSchema
        .extend({ command: automationCommand })
        .safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.listAutomationRuns": {
      const parsed = sessionProtocolSessionIdParamsSchema
        .extend({ instanceId: automationId.optional() })
        .safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.readAutomationRun": {
      const parsed = sessionProtocolSessionIdParamsSchema
        .extend({ runId: nonEmptyStringSchema })
        .safeParse(params);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidParams(formatZodError(parsed.error));
    }
    case "session.compact":
      return validateSessionIdParams("session.compact", params);
    case "session.interruptSubagent":
      return validateInterruptSubagentParams(params);
    case "session.ephemeral.create":
      return validateEphemeralCreateParams(params);
    case "session.ephemeral.submit":
      return validateEphemeralSubmitParams(params);
    case "session.ephemeral.close":
      return validateEphemeralCloseParams(params);
    case "session.clientTool.ack":
      return validateClientToolAckParams(params);
    case "session.clientTool.result":
      return validateClientToolResultParams(params);
  }
}

export function validateSessionProtocolResult<M extends SessionProtocolMethod>(
  method: M,
  result: unknown,
): SessionProtocolResultValidationResult<SessionProtocolResultByMethod[M]>;
export function validateSessionProtocolResult(
  method: SessionProtocolMethod,
  result: unknown,
): SessionProtocolResultValidationResult<SessionProtocolResultByMethod[SessionProtocolMethod]> {
  switch (method) {
    case "initialize":
      return validateResult(method, result, sessionProtocolInitializeResultSchema);
    case "session.create":
      return validateResult(method, result, sessionProtocolCreateResultSchema);
    case "session.setRetention":
      return validateResult(method, result, sessionProtocolSetRetentionResultSchema);
    case "session.loadStatus":
      return validateResult(method, result, sessionProtocolLoadStatusSchema);
    case "session.collect":
      return validateResult(method, result, sessionProtocolCollectResultSchema);
    case "session.observe":
      return validateResult(method, result, sessionProtocolObserveResultSchema);
    case "session.snapshot":
      return validateResult(method, result, sessionProtocolSnapshotSchema);
    case "session.setAutoCompactThreshold":
    case "session.setReasoning":
      return validateResult(method, result, sessionProtocolSettingsUpdateResultSchema);
    case "session.resolvePrompt":
      return validateResult(method, result, sessionProtocolResolvePromptResultSchema);
    case "session.autocompletePaths":
      return validateResult(method, result, sessionProtocolAutocompletePathsResultSchema);
    case "session.unobserve":
      return validateResult(method, result, sessionProtocolUnobserveResultSchema);
    case "session.reload":
      return validateResult(method, result, sessionProtocolReloadResultSchema);
    case "session.notify":
      return validateResult(method, result, z.null());
    case "session.cancelNotification":
    case "session.processPendingNotifications":
      return validateResult(method, result, z.boolean());
    case "session.automations":
      return validateResult(method, result, z.array(automationStatus));
    case "session.listAutomationRuns":
      return validateResult(method, result, z.array(automationRunSummary));
    case "session.readAutomationRun":
      return validateResult(method, result, automationRun);
    case "session.setPersona":
    case "session.compact":
      return validateResult(method, result, sessionProtocolRevisionResultSchema);
    case "session.interruptSubagent":
      return validateResult(method, result, sessionProtocolInterruptSubagentResultSchema);
    case "session.ephemeral.create":
      return validateResult(method, result, sessionProtocolEphemeralCreateResultSchema);
    case "session.ephemeral.submit":
      return validateResult(method, result, sessionProtocolEphemeralSubmitResultSchema);
    case "session.ephemeral.close":
      return validateResult(method, result, sessionProtocolEphemeralCloseResultSchema);
    case "session.clientTool.ack":
      return validateResult(method, result, sessionProtocolClientToolAckResultSchema);
    case "session.clientTool.result":
      return validateResult(method, result, sessionProtocolClientToolResultResultSchema);
    case "session.list":
      return validateResult(method, result, sessionProtocolListResultSchema);
    case "session.send":
      return validateResult(method, result, sessionProtocolSendResultSchema);
    case "session.cancelPendingMessages":
      return validateResult(method, result, sessionProtocolCancelPendingMessagesResultSchema);
    case "session.retry":
      return validateResult(method, result, sessionProtocolRetryResultSchema);
    case "session.exec":
      return validateResult(method, result, sessionProtocolExecResultSchema);
    case "session.cancelExec":
      return validateResult(method, result, sessionProtocolCancelExecResultSchema);
    case "session.sample":
      return validateResult(method, result, sessionProtocolSampleResultSchema);
    case "session.interrupt":
      return validateResult(method, result, sessionProtocolInterruptResultSchema);
  }
}

function validateSessionIdParams<
  T extends
    | "session.loadStatus"
    | "session.collect"
    | "session.observe"
    | "session.unobserve"
    | "session.cancelPendingMessages"
    | "session.retry"
    | "session.interrupt"
    | "session.snapshot"
    | "session.reload"
    | "session.compact",
>(
  method: T,
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSessionIdParams> {
  const parsed = sessionProtocolSessionIdParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? `${method} params must be an object`
      : hasIssue(parsed.error, ["sessionId"])
        ? `${method} params.sessionId must be a non-empty string`
        : `${method} params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
    },
  };
}

function validateInitializeParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolInitializeParams> {
  const parsed = sessionProtocolInitializeParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "initialize params must be an object with client metadata"
      : hasIssue(parsed.error, ["client"])
        ? "initialize.client must be an object with name/version strings and optional tools"
        : hasIssue(parsed.error, ["client", "name"])
          ? "initialize.client.name must be a non-empty string"
          : hasIssue(parsed.error, ["client", "version"])
            ? "initialize.client.version must be a non-empty string"
            : `initialize params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      client: {
        name: parsed.data.client.name,
        version: parsed.data.client.version,
        ...(parsed.data.client.tools !== undefined ? { tools: parsed.data.client.tools } : {}),
      },
    },
  };
}

function validateExecParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolExecParams> {
  const parsed = sessionProtocolExecParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.exec params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.exec params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["execId"])
          ? "session.exec params.execId must be a non-empty string"
          : hasIssue(parsed.error, ["command"])
            ? "session.exec params.command must be a non-empty string without null bytes"
            : hasIssue(parsed.error, ["args"])
              ? "session.exec params.args must be an array of strings without null bytes when provided"
              : hasIssue(parsed.error, ["env"])
                ? "session.exec params.env must use valid environment variable names and string values without null bytes and cannot override HOME"
                : hasIssue(parsed.error, ["stdinBase64"])
                  ? `session.exec params.stdinBase64 must be valid base64 encoding at most ${SESSION_PROTOCOL_MAX_EXEC_STDIN_BYTES} bytes`
                  : hasIssue(parsed.error, ["cwd"])
                    ? "session.exec params.cwd must be a non-empty string without null bytes when provided"
                    : hasIssue(parsed.error, ["timeoutMs"])
                      ? "session.exec params.timeoutMs must be a positive integer when provided"
                      : hasIssue(parsed.error, ["maxCaptureBytes"])
                        ? `session.exec params.maxCaptureBytes must be a positive integer no greater than ${SESSION_PROTOCOL_MAX_EXEC_CAPTURE_BYTES} when provided`
                        : `session.exec params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return { ok: true, value: parsed.data };
}

function validateCancelExecParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolCancelExecParams> {
  const parsed = sessionProtocolCancelExecParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.cancelExec params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.cancelExec params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["execId"])
          ? "session.cancelExec params.execId must be a non-empty string"
          : `session.cancelExec params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }
  return { ok: true, value: parsed.data };
}

function validateSampleParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSampleParams> {
  const parsed = sessionProtocolSampleParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.sample params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.sample params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["context"])
          ? "session.sample params.context must include a system prompt and messages"
          : hasIssue(parsed.error, ["options"])
            ? "session.sample params.options must be an object"
            : `session.sample params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return { ok: true, value: parsed.data };
}

export function parseSessionAttributes(value: unknown): Record<string, string> {
  return sessionAttributesSchema.parse(value);
}

export function parseAutoCompactThresholdTokens(value: unknown): number | null {
  const parsed = autoCompactThresholdTokensSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("auto-compact threshold must be a safe integer of at least 50000 tokens");
  }
  return parsed.data;
}

function validateSetAutoCompactThresholdParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetAutoCompactThresholdParams> {
  const parsed = sessionProtocolSetAutoCompactThresholdParamsSchema.safeParse(params);
  if (!parsed.success) {
    return invalidParams(
      `session.setAutoCompactThreshold params are invalid: ${formatZodError(parsed.error)}`,
    );
  }
  return { ok: true, value: parsed.data };
}

function validateSetReasoningParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetReasoningParams> {
  const parsed = sessionProtocolSetReasoningParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.setReasoning params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.setReasoning params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["reasoning"])
          ? "session.setReasoning params.reasoning must be one of none, minimal, low, medium, high, xhigh, or max"
          : `session.setReasoning params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      reasoning: parsed.data.reasoning,
    },
  };
}

function validateSetPersonaParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolSetPersonaParams> {
  const parsed = sessionProtocolSetPersonaParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.setPersona params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.setPersona params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["personaId"])
          ? "session.setPersona params.personaId must be a non-empty string or null"
          : `session.setPersona params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      personaId: parsed.data.personaId,
      ...(parsed.data.reasoning !== undefined ? { reasoning: parsed.data.reasoning } : {}),
      ...(parsed.data.autoCompactThresholdTokens !== undefined
        ? { autoCompactThresholdTokens: parsed.data.autoCompactThresholdTokens }
        : {}),
    },
  };
}

function validateResolvePromptParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolResolvePromptParams> {
  const parsed = sessionProtocolResolvePromptParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.resolvePrompt params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.resolvePrompt params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["promptId"])
          ? "session.resolvePrompt params.promptId must be a non-empty string"
          : `session.resolvePrompt params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      promptId: parsed.data.promptId,
    },
  };
}

function validateAutocompletePathsParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolAutocompletePathsParams> {
  const parsed = sessionProtocolAutocompletePathsParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.autocompletePaths params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.autocompletePaths params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["query"])
          ? "session.autocompletePaths params.query must be a string"
          : hasIssue(parsed.error, ["limit"])
            ? "session.autocompletePaths params.limit must be a positive integer up to 100"
            : `session.autocompletePaths params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      query: parsed.data.query,
      limit: parsed.data.limit,
    },
  };
}

function validateInterruptSubagentParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolInterruptSubagentParams> {
  const parsed = sessionProtocolInterruptSubagentParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.interruptSubagent params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.interruptSubagent params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["subagentId"])
          ? "session.interruptSubagent params.subagentId must be a non-empty string"
          : `session.interruptSubagent params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      subagentId: parsed.data.subagentId,
    },
  };
}

function validateEphemeralCreateParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolEphemeralCreateParams> {
  const parsed = sessionProtocolEphemeralCreateParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.ephemeral.create params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.ephemeral.create params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["instructions"])
          ? "session.ephemeral.create params.instructions must be a non-empty string"
          : hasIssue(parsed.error, ["reasoning"])
            ? "session.ephemeral.create params.reasoning must be one of none, minimal, low, medium, high, xhigh, or max when provided"
            : `session.ephemeral.create params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return { ok: true, value: parsed.data };
}

function validateEphemeralSubmitParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolEphemeralSubmitParams> {
  const parsed = sessionProtocolEphemeralSubmitParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.ephemeral.submit params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.ephemeral.submit params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["contextId"])
          ? "session.ephemeral.submit params.contextId must be a non-empty string"
          : hasIssue(parsed.error, ["threadId"])
            ? "session.ephemeral.submit params.threadId must be a non-empty string"
            : hasIssue(parsed.error, ["forkFromThreadId"])
              ? "session.ephemeral.submit params.forkFromThreadId must be a non-empty string when provided"
              : hasIssue(parsed.error, ["message"])
                ? "session.ephemeral.submit params.message must be a non-empty string"
                : hasIssue(parsed.error, ["reasoning"])
                  ? "session.ephemeral.submit params.reasoning must be one of none, minimal, low, medium, high, xhigh, or max when provided"
                  : `session.ephemeral.submit params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      contextId: parsed.data.contextId,
      threadId: parsed.data.threadId,
      ...(parsed.data.forkFromThreadId !== undefined
        ? { forkFromThreadId: parsed.data.forkFromThreadId }
        : {}),
      message: parsed.data.message,
      ...(parsed.data.reasoning !== undefined ? { reasoning: parsed.data.reasoning } : {}),
    },
  };
}

function validateEphemeralCloseParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolEphemeralCloseParams> {
  const parsed = sessionProtocolEphemeralCloseParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.ephemeral.close params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.ephemeral.close params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["contextId"])
          ? "session.ephemeral.close params.contextId must be a non-empty string"
          : `session.ephemeral.close params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return { ok: true, value: parsed.data };
}

function validateClientToolAckParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolClientToolAckParams> {
  const parsed = sessionProtocolClientToolAckParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.clientTool.ack params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.clientTool.ack params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["callId"])
          ? "session.clientTool.ack params.callId must be a non-empty string"
          : hasIssue(parsed.error, ["presentation"])
            ? `session.clientTool.ack params.presentation is invalid: ${formatZodError(parsed.error)}`
            : `session.clientTool.ack params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return { ok: true, value: parsed.data };
}

function validateClientToolResultParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolClientToolResultParams> {
  const parsed = sessionProtocolClientToolResultParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.clientTool.result params must be an object"
      : hasIssue(parsed.error, ["sessionId"])
        ? "session.clientTool.result params.sessionId must be a non-empty string"
        : hasIssue(parsed.error, ["callId"])
          ? "session.clientTool.result params.callId must be a non-empty string"
          : `session.clientTool.result params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return { ok: true, value: parsed.data };
}

function validateCreateParams(
  params: unknown,
): SessionProtocolParamsValidationResult<SessionProtocolCreateParams> {
  const parsed = sessionProtocolCreateParamsSchema.safeParse(params);
  if (!parsed.success) {
    const message = hasIssue(parsed.error, [], "invalid_type")
      ? "session.create params must be an object"
      : hasIssue(parsed.error, ["executionEnvironment"])
        ? "session.create params.executionEnvironment must be an object"
        : hasIssue(parsed.error, ["executionEnvironment", "kind"])
          ? "session.create params.executionEnvironment.kind must be 'local' or 'fly-sprite'"
          : hasIssue(parsed.error, ["executionEnvironment", "cwd"])
            ? `session.create params.executionEnvironment.cwd must be an absolute path of at most ${SESSION_PROTOCOL_MAX_ATTRIBUTE_VALUE_CHARS} characters`
            : hasIssue(parsed.error, ["executionEnvironment", "env"])
              ? "session.create params.executionEnvironment.env must use valid environment variable names and string values without null bytes and cannot override HOME"
              : hasIssue(parsed.error, ["attributes"])
                ? "session.create params.attributes must contain bounded string pairs with room for machine and cwd"
                : hasIssue(parsed.error, ["personaId"])
                  ? "session.create params.personaId must be a non-empty string"
                  : hasIssue(parsed.error, ["reasoning"])
                    ? "session.create params.reasoning must be one of none, minimal, low, medium, high, xhigh, or max"
                    : `session.create params are invalid: ${formatZodError(parsed.error)}`;
    return invalidParams(message);
  }

  return {
    ok: true,
    value: parsed.data,
  };
}

function validateNoParams(
  method: "session.list",
  params: unknown,
): SessionProtocolParamsValidationResult<Record<string, never>> {
  const parsed = sessionProtocolEmptyParamsSchema.safeParse(params);
  if (!parsed.success) {
    return invalidParams(`${method} params must be an empty object`);
  }

  return { ok: true, value: {} };
}

function validateResult<T extends SessionProtocolResultByMethod[SessionProtocolMethod]>(
  method: SessionProtocolMethod,
  result: unknown,
  schema: z.ZodType<T>,
): SessionProtocolResultValidationResult<T> {
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    return {
      ok: false,
      error: createSessionProtocolError(
        SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        `${method} result is invalid: ${formatZodError(parsed.error)}`,
      ),
    };
  }

  return {
    ok: true,
    value: parsed.data,
  };
}

function parseSessionProtocolReadyMessage(payload: unknown): SessionProtocolOutgoingParseResult {
  const ready = sessionProtocolReadyMessageSchema.safeParse(payload);
  if (!ready.success) {
    return outgoingParseFailure(
      "ready",
      null,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      `invalid ready message: ${formatZodError(ready.error)}`,
    );
  }

  return {
    ok: true,
    message: {
      version: SESSION_PROTOCOL_VERSION,
      type: "ready",
      methods: [...ready.data.methods],
    },
  };
}

function parseSessionProtocolDeltaMessage(payload: unknown): SessionProtocolOutgoingParseResult {
  const fail = (message: string) =>
    outgoingParseFailure(
      "session.delta",
      null,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      message,
    );

  const deltaMessage = sessionProtocolDeltaMessageSchema.safeParse(payload);
  if (!deltaMessage.success) {
    if (hasIssue(deltaMessage.error, ["sessionId"])) {
      return fail("session.delta.sessionId must be a non-empty string");
    }

    if (hasIssue(deltaMessage.error, ["fromRevision"])) {
      return fail("session.delta.fromRevision must be a positive integer");
    }

    if (hasIssue(deltaMessage.error, ["toRevision"])) {
      return fail("session.delta.toRevision must be a positive integer");
    }

    if (hasIssue(deltaMessage.error, ["events"])) return fail("session.delta.events is invalid");
    return fail(`invalid session.delta message: ${formatZodError(deltaMessage.error)}`);
  }
  return { ok: true, message: deltaMessage.data };
}

function parseSessionProtocolClientToolMessage(
  payload: unknown,
): SessionProtocolOutgoingParseResult {
  const parsedTypeField = sessionProtocolTypeFieldSchema.safeParse(payload);
  const messageType = parsedTypeField.success
    ? (parsedTypeField.data.type as SessionProtocolOutgoingMessage["type"])
    : null;
  const fail = (message: string) =>
    outgoingParseFailure(messageType, null, SESSION_PROTOCOL_ERROR_CODES.invalidRequest, message);

  const message = sessionProtocolClientToolMessageSchema.safeParse(payload);
  if (!message.success) {
    return fail(`invalid ${String(messageType)} message: ${formatZodError(message.error)}`);
  }

  return {
    ok: true,
    message: message.data as SessionProtocolClientToolMessage,
  };
}

function parseSessionProtocolEphemeralMessage(
  payload: unknown,
): SessionProtocolOutgoingParseResult {
  const fail = (message: string) =>
    outgoingParseFailure(
      "session.ephemeral",
      null,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      message,
    );

  const ephemeralMessage = sessionProtocolEphemeralMessageSchema.safeParse(payload);
  if (!ephemeralMessage.success) {
    if (hasIssue(ephemeralMessage.error, ["sessionId"])) {
      return fail("session.ephemeral.sessionId must be a non-empty string");
    }
    if (hasIssue(ephemeralMessage.error, ["event"])) {
      return fail("session.ephemeral.event is invalid");
    }
    return fail(`invalid session.ephemeral message: ${formatZodError(ephemeralMessage.error)}`);
  }

  return {
    ok: true,
    message: ephemeralMessage.data as SessionProtocolEphemeralMessage,
  };
}

function parseSessionProtocolSubagentActivitiesMessage(
  payload: unknown,
): SessionProtocolOutgoingParseResult {
  const fail = (message: string) =>
    outgoingParseFailure(
      "session.subagentActivities",
      null,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      message,
    );

  const message = sessionProtocolSubagentActivitiesMessageSchema.safeParse(payload);
  if (!message.success) {
    if (hasIssue(message.error, ["sessionId"])) {
      return fail("session.subagentActivities.sessionId must be a non-empty string");
    }
    if (hasIssue(message.error, ["revision"])) {
      return fail("session.subagentActivities.revision is invalid");
    }
    if (hasIssue(message.error, ["events"])) {
      return fail("session.subagentActivities.events are invalid");
    }
    return fail(`invalid session.subagentActivities message: ${formatZodError(message.error)}`);
  }

  return {
    ok: true,
    message: message.data as SessionProtocolSubagentActivitiesMessage,
  };
}

function parseSessionProtocolResponseMessage(payload: unknown): SessionProtocolOutgoingParseResult {
  const parsedIdField = sessionProtocolIdFieldSchema.safeParse(payload);
  const responseId = parseNullableRequestId(
    parsedIdField.success ? parsedIdField.data.id : undefined,
  );
  const requestId = responseId.ok ? responseId.id : null;
  const fail = (
    message: string,
    reason: SessionProtocolOutgoingParseFailureReason = "invalid_payload",
    id: SessionProtocolRequestId | null = requestId,
  ) =>
    outgoingParseFailure(
      "response",
      id,
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      message,
      undefined,
      reason,
    );

  if (!responseId.ok) {
    return fail("response.id must be a non-empty string or null", "response_invalid_id", null);
  }

  const parsedOkField = sessionProtocolOkFieldSchema.safeParse(payload);
  const ok = parsedOkField.success ? parsedOkField.data.ok : undefined;

  if (ok === true) {
    const successResponse = sessionProtocolResponseSuccessSchema.safeParse(payload);
    if (!successResponse.success) {
      if (hasIssue(successResponse.error, ["result"], "invalid_type")) {
        return fail("successful response must include result");
      }

      if (hasIssue(successResponse.error, ["id"])) {
        return fail("successful response.id must be a non-empty string", "response_invalid_id");
      }

      return fail(`invalid successful response: ${formatZodError(successResponse.error)}`);
    }

    return {
      ok: true,
      message: {
        version: SESSION_PROTOCOL_VERSION,
        type: "response",
        id: successResponse.data.id,
        ok: true,
        result: successResponse.data.result,
      },
    };
  }

  if (ok !== false) {
    return fail("response.ok must be true or false");
  }

  const errorResponse = sessionProtocolResponseErrorSchema.safeParse(payload);
  if (!errorResponse.success) {
    if (hasIssue(errorResponse.error, ["error"])) {
      return fail("error response.error must be an object");
    }

    if (
      hasIssue(errorResponse.error, ["error", "code"]) ||
      hasIssue(errorResponse.error, ["error", "message"])
    ) {
      return fail("error response.error must include a valid code and string message");
    }

    return fail(`invalid error response: ${formatZodError(errorResponse.error)}`);
  }

  return {
    ok: true,
    message: {
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: errorResponse.data.id,
      ok: false,
      error: errorResponse.data.error,
    },
  };
}

function parseNullableRequestId(
  value: unknown,
): { ok: true; id: SessionProtocolRequestId | null } | { ok: false } {
  if (value === null) {
    return { ok: true, id: null };
  }

  const parsed = sessionProtocolRequestIdSchema.safeParse(value);
  return parsed.success ? { ok: true, id: parsed.data } : { ok: false };
}

function outgoingParseFailure(
  messageType: SessionProtocolOutgoingMessage["type"] | null,
  id: SessionProtocolRequestId | null,
  code: SessionProtocolErrorCode,
  message: string,
  data?: unknown,
  reason: SessionProtocolOutgoingParseFailureReason = "invalid_payload",
): SessionProtocolOutgoingParseFailure {
  return {
    ok: false,
    reason,
    messageType,
    id,
    error: createSessionProtocolError(code, message, data),
  };
}

function hasIssue(
  error: z.ZodError,
  path: readonly string[] = [],
  code?: z.ZodIssue["code"],
): boolean {
  return error.issues.some(
    (issue) =>
      (code === undefined || issue.code === code) &&
      issue.path.length === path.length &&
      issue.path.every((segment, i) => segment === path[i]),
  );
}

function invalidParams(message: string): SessionProtocolParamsValidationResult<never> {
  return {
    ok: false,
    error: createSessionProtocolError(SESSION_PROTOCOL_ERROR_CODES.invalidParams, message),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
