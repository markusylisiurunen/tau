import type {
  AutomationCommand,
  AutomationRun,
  AutomationRunSummary,
  AutomationStatus,
} from "../protocol/automations.js";
import type { NotificationBatch } from "../protocol/notifications.js";
import type {
  SessionProtocolAutocompletePathsParams,
  SessionProtocolAutocompletePathsResult,
  SessionProtocolCancelPendingMessagesResult,
  SessionProtocolClientToolCallMessage,
  SessionProtocolClientToolCancelMessage,
  SessionProtocolClientToolDefinition,
  SessionProtocolClientToolPresentation,
  SessionProtocolClientToolResult,
  SessionProtocolCompactResult,
  SessionProtocolCreateParams,
  SessionProtocolDeltaMessage,
  SessionProtocolEphemeralCloseParams,
  SessionProtocolEphemeralCloseResult,
  SessionProtocolEphemeralCreateParams,
  SessionProtocolEphemeralCreateResult,
  SessionProtocolEphemeralMessage,
  SessionProtocolEphemeralSubmitParams,
  SessionProtocolEphemeralSubmitResult,
  SessionProtocolExecParams,
  SessionProtocolExecResult,
  SessionProtocolInterruptResult,
  SessionProtocolInterruptSubagentResult,
  SessionProtocolPersonaOverrides,
  SessionProtocolReloadResult,
  SessionProtocolResolvePromptParams,
  SessionProtocolResolvePromptResult,
  SessionProtocolResultByMethod,
  SessionProtocolSampleParams,
  SessionProtocolSampleResult,
  SessionProtocolSendParams,
  SessionProtocolSendResult,
  SessionProtocolSessionSummary,
  SessionProtocolSetPersonaParams,
  SessionProtocolSetReasoningParams,
  SessionProtocolSettingsUpdateResult,
  SessionProtocolSnapshot,
  SessionProtocolSubagentActivitiesMessage,
  SessionProtocolSubagentActivitiesState,
} from "../protocol/session_protocol.js";

export class EphemeralThreadBusyError extends Error {}

export class SessionExecBusyError extends Error {
  constructor(execId: string) {
    super(`execution '${execId}' is already active`);
  }
}

export class SessionBusyError extends Error {}

export class SessionRetryUnavailableError extends Error {}

export class SessionRuntimeNotLoadedError extends Error {}

export type TauHostedSession = {
  readonly sessionId: string;
  readonly isDisposed?: boolean;
  onDelta(handler: (delta: SessionProtocolDeltaMessage) => void): () => void;
  onEphemeral(handler: (message: SessionProtocolEphemeralMessage) => void): () => void;
  subagentActivities(): SessionProtocolSubagentActivitiesState;
  onSubagentActivities(
    handler: (message: SessionProtocolSubagentActivitiesMessage) => void,
  ): () => void;
  send(options: Omit<SessionProtocolSendParams, "sessionId">): Promise<SessionProtocolSendResult>;
  retry(): Promise<void>;
  cancelPendingMessages(): Promise<SessionProtocolCancelPendingMessagesResult>;
  interrupt(): Promise<SessionProtocolInterruptResult>;
  interruptActiveWork(): boolean;
  waitForActiveWork(): Promise<void>;
  exec(
    options: Omit<SessionProtocolExecParams, "sessionId"> & {
      signal?: AbortSignal;
    },
  ): Promise<SessionProtocolExecResult>;
  cancelExec(execId: string): boolean;
  sample(
    options: Omit<SessionProtocolSampleParams, "sessionId"> & {
      signal?: AbortSignal;
    },
  ): Promise<SessionProtocolSampleResult>;
  setAutoCompactThreshold(
    thresholdTokens: number | null,
  ): Promise<SessionProtocolSettingsUpdateResult>;
  setReasoning(
    reasoning: SessionProtocolSetReasoningParams["reasoning"],
  ): Promise<SessionProtocolSettingsUpdateResult>;
  setPersona(
    personaId: SessionProtocolSetPersonaParams["personaId"],
    overrides?: SessionProtocolPersonaOverrides,
  ): Promise<SessionProtocolResultByMethod["session.setPersona"]>;
  resolvePrompt(
    promptId: SessionProtocolResolvePromptParams["promptId"],
  ): Promise<SessionProtocolResolvePromptResult>;
  autocompletePaths(
    options: Omit<SessionProtocolAutocompletePathsParams, "sessionId">,
  ): Promise<SessionProtocolAutocompletePathsResult>;
  reload(): Promise<SessionProtocolReloadResult>;
  notify(messages: NotificationBatch): Promise<null>;
  cancelNotification(notificationId: string): Promise<boolean>;
  processPendingNotifications(): Promise<boolean>;
  automations(command: AutomationCommand): Promise<AutomationStatus[]>;
  listAutomationRuns(instanceId?: string): Promise<AutomationRunSummary[]>;
  readAutomationRun(runId: string): Promise<AutomationRun>;
  compact(): Promise<SessionProtocolCompactResult>;
  interruptSubagent(subagentId: string): Promise<SessionProtocolInterruptSubagentResult>;
  createEphemeralContext(
    options: Omit<SessionProtocolEphemeralCreateParams, "sessionId">,
  ): Promise<SessionProtocolEphemeralCreateResult>;
  submitEphemeralThread(
    options: Omit<SessionProtocolEphemeralSubmitParams, "sessionId">,
  ): Promise<SessionProtocolEphemeralSubmitResult>;
  closeEphemeralContext(
    contextId: SessionProtocolEphemeralCloseParams["contextId"],
  ): Promise<SessionProtocolEphemeralCloseResult>;
  snapshot(): Promise<SessionProtocolSnapshot>;
  dispose(): Promise<void>;
};

export type TauSessionHost = {
  createSession(input: SessionProtocolCreateParams): Promise<TauHostedSession>;
  observeSession(sessionId: string): Promise<TauHostedSession | undefined>;
  releaseSession(session: TauHostedSession): void;
  listSessions(): Promise<SessionProtocolSessionSummary[]>;
  setRetention(sessionId: string, durationMs: number | null): { retainedUntil: number | null };
  loadStatus(sessionId: string): SessionProtocolResultByMethod["session.loadStatus"];
  collectSession(sessionId: string): Promise<SessionProtocolResultByMethod["session.collect"]>;
  registerClientTools?(options: {
    tools: SessionProtocolClientToolDefinition[];
    sendCall: (message: SessionProtocolClientToolCallMessage) => void;
    sendCancel: (message: SessionProtocolClientToolCancelMessage) => void;
  }): {
    clientId: string;
    attachSession: (sessionId: string) => void;
    detachSession: (sessionId: string) => void;
    unregister: () => void;
  };
  acknowledgeClientToolCall?(
    sessionId: string,
    callId: string,
    presentation?: SessionProtocolClientToolPresentation,
  ): Promise<boolean>;
  completeClientToolCall?(
    sessionId: string,
    callId: string,
    result: SessionProtocolClientToolResult,
  ): boolean;
  shutdown(): Promise<void>;
};
