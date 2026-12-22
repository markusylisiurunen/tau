import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type {
  AutomationCommand,
  AutomationRun,
  AutomationRunSummary,
  AutomationStatus,
} from "../protocol/automations.js";
import type { NotificationBatch } from "../protocol/notifications.js";
import type {
  SessionProtocolAutocompletePathsResult,
  SessionProtocolCancelPendingMessagesResult,
  SessionProtocolClientToolDefinition,
  SessionProtocolCompactResult,
  SessionProtocolCreateParams,
  SessionProtocolEphemeralCloseResult,
  SessionProtocolEphemeralCreateResult,
  SessionProtocolEphemeralMessage,
  SessionProtocolEphemeralSubmitResult,
  SessionProtocolEvent,
  SessionProtocolExecResult,
  SessionProtocolIdleReason,
  SessionProtocolInitializeParams,
  SessionProtocolInterruptResult,
  SessionProtocolInterruptSubagentResult,
  SessionProtocolLoadStatus,
  SessionProtocolMethod,
  SessionProtocolPendingUserMessagesState,
  SessionProtocolPersonaOverrides,
  SessionProtocolReadyMessage,
  SessionProtocolReasoningEffort,
  SessionProtocolReloadResult,
  SessionProtocolRequestId,
  SessionProtocolResolvePromptResult,
  SessionProtocolResultByMethod,
  SessionProtocolRetryResult,
  SessionProtocolSampleParams,
  SessionProtocolSampleResult,
  SessionProtocolSendParams,
  SessionProtocolSendResult,
  SessionProtocolSessionSummary,
  SessionProtocolSettingsUpdateResult,
  SessionProtocolSnapshot,
  SessionProtocolSubagentActivitiesState,
  SessionProtocolUnobserveResult,
} from "../protocol/session_protocol.js";
import type { WebSocketSessionProtocolTransportOptions } from "../transport/index.js";
import type { TauClientToolPresentation } from "./client_tool_presentation.js";

export type TauSdkRequestId = SessionProtocolRequestId;
export type TauSdkSessionProtocolMethod = SessionProtocolMethod;
export type TauSdkInitializeParams = SessionProtocolInitializeParams;
export type TauSdkEphemeral = SessionProtocolEphemeralMessage;
export type TauSdkPendingUserMessagesState = SessionProtocolPendingUserMessagesState;
export type TauSdkSubagentActivitiesState = SessionProtocolSubagentActivitiesState;
export type TauSdkReadyMessage = SessionProtocolReadyMessage;
export type TauSdkCreateSessionInput = SessionProtocolCreateParams;
export type TauSdkSessionSummary = SessionProtocolSessionSummary;
export type TauSdkSessionLoadStatus = SessionProtocolLoadStatus;
export type TauSdkSessionCollectResult = SessionProtocolResultByMethod["session.collect"];
export type TauSdkSessionCancelPendingMessagesResult = SessionProtocolCancelPendingMessagesResult;
export type TauSdkSessionIdleReason = SessionProtocolIdleReason;
export type TauSdkSessionSendResult = SessionProtocolSendResult;
export type TauSdkSessionInterruptResult = SessionProtocolInterruptResult;
export type TauSdkSessionExecResult = SessionProtocolExecResult;
export type TauSdkSessionSetAutoCompactThresholdResult = SessionProtocolSettingsUpdateResult;
export type TauSdkSessionSetReasoningResult = SessionProtocolSettingsUpdateResult;
export type TauSdkSessionSetPersonaResult = SessionProtocolResultByMethod["session.setPersona"];
export type TauSdkSessionCompactResult = SessionProtocolCompactResult;
export type TauSdkSessionReloadResult = SessionProtocolReloadResult;
export type TauSdkResolvePromptResult = SessionProtocolResolvePromptResult;
export type TauSdkAutocompletePathsResult = SessionProtocolAutocompletePathsResult;
export type TauSdkSessionRetryResult = SessionProtocolRetryResult;
export type TauSdkSessionSampleInput = Omit<SessionProtocolSampleParams, "sessionId">;
export type TauSdkSessionSampleResult = SessionProtocolSampleResult;
export type TauSdkSessionInterruptSubagentResult = SessionProtocolInterruptSubagentResult;
export type TauSdkSessionUnobserveResult = SessionProtocolUnobserveResult;
export type TauSdkReasoningEffort = SessionProtocolReasoningEffort;
export type TauSdkEphemeralCreateResult = SessionProtocolEphemeralCreateResult;
export type TauSdkEphemeralSubmitResult = SessionProtocolEphemeralSubmitResult;
export type TauSdkEphemeralCloseResult = SessionProtocolEphemeralCloseResult;

export type TauSdkSessionExecOptions = {
  args?: string[];
  env?: Record<string, string>;
  stdin?: Buffer;
  cwd?: string;
  timeoutMs?: number;
  maxCaptureBytes?: number;
  signal?: AbortSignal;
};

export type TauSdkClientToolExecutionEnvironment = {
  exec(command: string, options?: TauSdkSessionExecOptions): Promise<TauSdkSessionExecResult>;
};

export type TauSdkClientToolDescribeContext = {
  sessionId: string;
  agentId: string;
  callId: string;
  signal: AbortSignal;
};

export type TauSdkClientToolContext = TauSdkClientToolDescribeContext & {
  executionEnvironment: TauSdkClientToolExecutionEnvironment;
};

export type TauSdkClientToolResult =
  | string
  | {
      ok?: true;
      content: string | Array<TextContent | ImageContent>;
      presentation?: TauClientToolPresentation;
    }
  | {
      ok: false;
      error: string;
      presentation?: TauClientToolPresentation;
    };

export type TauSdkClientTool = {
  schema: SessionProtocolClientToolDefinition;
  describe?: (
    args: unknown,
    context: TauSdkClientToolDescribeContext,
  ) => Promise<TauClientToolPresentation | undefined> | TauClientToolPresentation | undefined;
  execute: (
    args: unknown,
    context: TauSdkClientToolContext,
  ) => Promise<TauSdkClientToolResult> | TauSdkClientToolResult;
};

export type TauSdkTransportClientOptions = {
  connectTimeoutMs?: number;
  initialize?: TauSdkInitializeParams;
  clientTools?: TauSdkClientTool[];
};

export type TauSdkHostDiagnostic =
  | {
      event: "history_replication_failed";
      endpoint: string;
      sessionId?: string;
      operationId?: string;
      quarantined?: true;
      error: {
        status?: number;
        code?: string;
        message: string;
      };
    }
  | {
      event: "history_recording";
      status: "delayed" | "dropped" | "recovered";
      sessionId: string;
      pendingOperations: number;
      pendingBytes: number;
      message: string;
    }
  | {
      event: "session_config_warnings";
      cwd: string;
      warnings: string[];
    };

export type TauSdkClientOptions = TauSdkTransportClientOptions & {
  cwd?: string;
  persona?: string;
  reasoning?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  noAgentContextFiles?: boolean;
  refreshModelCatalog?: boolean;
  requireCompleteHistory?: boolean;
  onDiagnostic?: (diagnostic: TauSdkHostDiagnostic) => void;
};

export type TauSdkWebSocketClientOptions = TauSdkTransportClientOptions &
  WebSocketSessionProtocolTransportOptions;

export type TauSdkSessionSendOptions = Partial<
  Pick<SessionProtocolSendParams, "mode" | "clientKey">
>;

export type TauSdkSessionChange =
  | { type: "events"; previous: SessionProtocolSnapshot; events: SessionProtocolEvent[] }
  | { type: "resync"; previous: SessionProtocolSnapshot };
export type TauSdkSessionListener = (
  state: SessionProtocolSnapshot,
  change: TauSdkSessionChange | null,
) => void;
export type TauSdkEphemeralListener = (message: TauSdkEphemeral) => void;
export type TauSdkSubagentActivitiesListener = (state: TauSdkSubagentActivitiesState) => void;

export type TauSdkSession = {
  readonly id: string;
  readonly state: SessionProtocolSnapshot;
  readonly subagentActivities: TauSdkSubagentActivitiesState;
  subscribe(listener: TauSdkSessionListener, onError?: (error: Error) => void): () => void;
  onEphemeral(listener: TauSdkEphemeralListener): () => void;
  onSubagentActivities(listener: TauSdkSubagentActivitiesListener): () => void;
  send(text: string, options?: TauSdkSessionSendOptions): Promise<TauSdkSessionSendResult>;
  waitForIdle(): Promise<TauSdkSessionIdleReason | null>;
  cancelPendingMessages(): Promise<TauSdkSessionCancelPendingMessagesResult>;
  retry(): Promise<TauSdkSessionRetryResult>;
  exec(command: string, options?: TauSdkSessionExecOptions): Promise<TauSdkSessionExecResult>;
  sample(input: TauSdkSessionSampleInput): Promise<TauSdkSessionSampleResult>;
  interrupt(): Promise<TauSdkSessionInterruptResult>;
  setAutoCompactThreshold(
    thresholdTokens: number | null,
  ): Promise<TauSdkSessionSetAutoCompactThresholdResult>;
  setReasoning(reasoning: TauSdkReasoningEffort): Promise<TauSdkSessionSetReasoningResult>;
  setPersona(
    personaId: string | null,
    overrides?: SessionProtocolPersonaOverrides,
  ): Promise<TauSdkSessionSetPersonaResult>;
  resolvePrompt(promptId: string): Promise<TauSdkResolvePromptResult>;
  autocompletePaths(options: {
    query: string;
    limit: number;
  }): Promise<TauSdkAutocompletePathsResult>;
  reload(): Promise<TauSdkSessionReloadResult>;
  notify(messages: NotificationBatch): Promise<null>;
  cancelNotification(notificationId: string): Promise<boolean>;
  processPendingNotifications(): Promise<boolean>;
  automations(command: AutomationCommand): Promise<AutomationStatus[]>;
  listAutomationRuns(instanceId?: string): Promise<AutomationRunSummary[]>;
  readAutomationRun(runId: string): Promise<AutomationRun>;
  compact(): Promise<TauSdkSessionCompactResult>;
  interruptSubagent(subagentId: string): Promise<TauSdkSessionInterruptSubagentResult>;
  createEphemeralContext(options: {
    workingDirectory?: string;
    instructions: string;
    reasoning?: TauSdkReasoningEffort;
  }): Promise<TauSdkEphemeralCreateResult>;
  submitEphemeralThread(options: {
    contextId: string;
    threadId: string;
    forkFromThreadId?: string;
    message: string;
    reasoning?: TauSdkReasoningEffort;
  }): Promise<TauSdkEphemeralSubmitResult>;
  closeEphemeralContext(contextId: string): Promise<TauSdkEphemeralCloseResult>;
  unobserve(): Promise<TauSdkSessionUnobserveResult>;
};

export type TauSdkSessionClient = {
  create(input: TauSdkCreateSessionInput): Promise<TauSdkSession>;
  list(): Promise<TauSdkSessionSummary[]>;
  setRetention(
    sessionId: string,
    durationMs: number | null,
  ): Promise<{ retainedUntil: number | null }>;
  loadStatus(sessionId: string): Promise<TauSdkSessionLoadStatus>;
  collect(sessionId: string): Promise<TauSdkSessionCollectResult>;
  observe(sessionId: string): Promise<TauSdkSession>;
};

export type TauSdkClient = {
  readonly ready: TauSdkReadyMessage;
  readonly sessions: TauSdkSessionClient;
  close(): Promise<void>;
};
