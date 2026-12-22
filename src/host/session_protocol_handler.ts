import { AutomationRunNotFoundError } from "../core/automation_runs.js";
import { AutomationError } from "../core/automations.js";
import { PersonaSelectionError } from "../core/persona_selection.js";
import { InboxFullError, NotificationsDisabledError } from "../protocol/notifications.js";
import {
  createSessionProtocolErrorResponse,
  createSessionProtocolReadyMessage,
  createSessionProtocolSuccessResponse,
  SESSION_PROTOCOL_ERROR_CODES,
  SESSION_PROTOCOL_METHODS,
  SESSION_PROTOCOL_VERSION,
  type SessionProtocolClientToolDefinition,
  type SessionProtocolDeltaMessage,
  type SessionProtocolOutgoingMessage,
  type SessionProtocolRequestId,
  type SessionProtocolRequestMessage,
  type SessionProtocolResultByMethod,
  type SessionProtocolSubagentActivitiesMessage,
} from "../protocol/session_protocol.js";
import {
  EphemeralThreadBusyError,
  SessionBusyError,
  SessionExecBusyError,
  SessionRetryUnavailableError,
  SessionRuntimeNotLoadedError,
  type TauHostedSession,
  type TauSessionHost,
} from "./session_host.js";

export type SessionProtocolHandlerOptions = {
  host: TauSessionHost;
  send: (message: SessionProtocolOutgoingMessage) => void;
};

type SessionProtocolHandlerCloseMode = "detach" | "interrupt" | "shutdown-host";

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

type SessionProtocolHandlerSessionState = {
  session: TauHostedSession;
  unsubscribeDelta?: () => void;
  unsubscribeEphemeral?: () => void;
  unsubscribeSubagentActivities?: () => void;
  bufferedDeltas?: SessionProtocolDeltaMessage[];
  bufferedSubagentActivities?: SessionProtocolSubagentActivitiesMessage[];
  observed: boolean;
  released: boolean;
};

export class SessionProtocolHandler {
  private readonly host: TauSessionHost;
  private readonly send: (message: SessionProtocolOutgoingMessage) => void;
  private readonly sessionStates = new Map<string, SessionProtocolHandlerSessionState>();
  private readonly sessionObservationQueues = new Map<string, Promise<void>>();
  private readonly connectionAbortController = new AbortController();
  private readonly activeSideChannels = new Set<Promise<void>>();
  private readonly activeExecAbortControllers = new Map<string, AbortController>();
  private initialized = false;
  private clientToolRegistration?: {
    attachSession: (sessionId: string) => void;
    detachSession: (sessionId: string) => void;
    unregister: () => void;
  };
  private closed = false;

  constructor(options: SessionProtocolHandlerOptions) {
    this.host = options.host;
    this.send = options.send;
    this.emitReady();
  }

  async handleRequest(request: SessionProtocolRequestMessage): Promise<void> {
    if (this.closed) {
      return;
    }

    try {
      switch (request.method) {
        case "initialize":
          this.handleInitialize(request);
          return;
        case "session.create":
          await this.handleCreate(request);
          return;
        case "session.setRetention":
          this.sendMessage(
            createSessionProtocolSuccessResponse(
              request.id,
              request.method,
              this.host.setRetention(request.params.sessionId, request.params.durationMs),
            ),
          );
          return;
        case "session.loadStatus":
          this.sendMessage(
            createSessionProtocolSuccessResponse(
              request.id,
              request.method,
              this.host.loadStatus(request.params.sessionId),
            ),
          );
          return;
        case "session.collect":
          this.sendMessage(
            createSessionProtocolSuccessResponse(
              request.id,
              request.method,
              await this.host.collectSession(request.params.sessionId),
            ),
          );
          return;
        case "session.list":
          await this.handleList(request);
          return;
        case "session.observe":
          await this.handleAttach(request);
          return;
        case "session.unobserve":
          await this.handleUnobserve(request);
          return;
        case "session.send":
          await this.withSession(request, async ({ session }) => {
            const { text, mode, clientKey } = request.params;
            const result = await session.send({ text, mode, clientKey });
            this.sendMessage(
              createSessionProtocolSuccessResponse(request.id, request.method, result),
            );
          });
          return;
        case "session.cancelPendingMessages":
          await this.withSession(request, async ({ session }) => {
            const result = await session.cancelPendingMessages();
            this.sendMessage(
              createSessionProtocolSuccessResponse(request.id, request.method, result),
            );
          });
          return;
        case "session.retry":
          await this.withSession(request, async ({ session }) => {
            await session.retry();
            this.sendMessage(createSessionProtocolSuccessResponse(request.id, request.method, {}));
          });
          return;
        case "session.exec":
          await this.handleExec(request);
          return;
        case "session.cancelExec":
          await this.handleCancelExec(request);
          return;
        case "session.sample":
          await this.handleSample(request);
          return;
        case "session.interrupt":
          await this.handleInterrupt(request);
          return;
        case "session.snapshot":
          await this.handleSnapshot(request);
          return;
        case "session.setAutoCompactThreshold":
          await this.handleSetAutoCompactThreshold(request);
          return;
        case "session.setReasoning":
          await this.handleSetReasoning(request);
          return;
        case "session.setPersona":
          await this.handleSetPersona(request);
          return;
        case "session.resolvePrompt":
          await this.handleResolvePrompt(request);
          return;
        case "session.autocompletePaths":
          await this.handleAutocompletePaths(request);
          return;
        case "session.reload":
          await this.handleReload(request);
          return;
        case "session.notify":
          await this.withSession(request, async ({ session }) => {
            this.sendMessage(
              createSessionProtocolSuccessResponse(
                request.id,
                "session.notify",
                await session.notify(request.params.messages),
              ),
            );
          });
          return;
        case "session.cancelNotification":
          await this.withSession(request, async ({ session }) => {
            this.sendMessage(
              createSessionProtocolSuccessResponse(
                request.id,
                "session.cancelNotification",
                await session.cancelNotification(request.params.notificationId),
              ),
            );
          });
          return;
        case "session.processPendingNotifications":
          await this.withSession(request, async ({ session }) => {
            this.sendMessage(
              createSessionProtocolSuccessResponse(
                request.id,
                "session.processPendingNotifications",
                await session.processPendingNotifications(),
              ),
            );
          });
          return;
        case "session.automations":
          await this.withSession(request, async ({ session }) => {
            this.sendMessage(
              createSessionProtocolSuccessResponse(
                request.id,
                "session.automations",
                await session.automations(request.params.command),
              ),
            );
          });
          return;
        case "session.listAutomationRuns":
          await this.withSession(request, async ({ session }) => {
            this.sendMessage(
              createSessionProtocolSuccessResponse(
                request.id,
                "session.listAutomationRuns",
                await session.listAutomationRuns(request.params.instanceId),
              ),
            );
          });
          return;
        case "session.readAutomationRun":
          await this.withSession(request, async ({ session }) => {
            this.sendMessage(
              createSessionProtocolSuccessResponse(
                request.id,
                "session.readAutomationRun",
                await session.readAutomationRun(request.params.runId),
              ),
            );
          });
          return;
        case "session.compact":
          await this.handleCompact(request);
          return;
        case "session.interruptSubagent":
          await this.handleInterruptSubagent(request);
          return;
        case "session.ephemeral.create":
          await this.handleEphemeralCreate(request);
          return;
        case "session.ephemeral.submit":
          await this.handleEphemeralSubmit(request);
          return;
        case "session.ephemeral.close":
          await this.handleEphemeralClose(request);
          return;
        case "session.clientTool.ack":
          await this.handleClientToolAck(request);
          return;
        case "session.clientTool.result":
          this.handleClientToolResult(request);
          return;
      }
    } catch (error) {
      if (
        error instanceof AutomationRunNotFoundError ||
        (error instanceof SessionRuntimeNotLoadedError && request.method === "session.setRetention")
      ) {
        this.sendMessage(
          createSessionProtocolErrorResponse(
            request.id,
            SESSION_PROTOCOL_ERROR_CODES.notFound,
            error.message,
          ),
        );
        return;
      }
      if (error instanceof SessionBusyError) {
        this.sendMessage(
          createSessionProtocolErrorResponse(
            request.id,
            SESSION_PROTOCOL_ERROR_CODES.busy,
            error.message,
          ),
        );
        return;
      }
      if (
        error instanceof AutomationError ||
        error instanceof InboxFullError ||
        error instanceof NotificationsDisabledError ||
        error instanceof PersonaSelectionError ||
        error instanceof SessionRetryUnavailableError ||
        error instanceof SessionRuntimeNotLoadedError
      ) {
        this.sendMessage(
          createSessionProtocolErrorResponse(
            request.id,
            SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
            error.message,
          ),
        );
        return;
      }
      this.sendMessage(
        createSessionProtocolErrorResponse(
          request.id,
          SESSION_PROTOCOL_ERROR_CODES.internalError,
          "session protocol request failed",
          {
            cause: error instanceof Error ? error.message : String(error),
          },
        ),
      );
    }
  }

  async close(mode: SessionProtocolHandlerCloseMode): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closed = true;
    const shutdownHost = mode === "shutdown-host";
    const interruptActiveWork = mode === "interrupt" || shutdownHost;

    const states = [...this.sessionStates.values()];
    const activeSideChannels = [...this.activeSideChannels];
    this.connectionAbortController.abort();

    for (const state of states) {
      this.unsubscribeSessionListeners(state);
      if (interruptActiveWork) {
        state.session.interruptActiveWork();
      }
    }

    if (interruptActiveWork) {
      await Promise.allSettled(states.map((state) => state.session.waitForActiveWork()));
    }
    await Promise.allSettled(activeSideChannels);

    this.sessionStates.clear();
    this.clientToolRegistration?.unregister();
    this.clientToolRegistration = undefined;

    if (shutdownHost) {
      await this.host.shutdown();
    }
  }

  private emitReady(): void {
    this.sendMessage(createSessionProtocolReadyMessage());
  }

  private handleInitialize(
    request: Extract<SessionProtocolRequestMessage, { method: "initialize" }>,
  ): void {
    const result: SessionProtocolResultByMethod["initialize"] = {
      protocolVersion: SESSION_PROTOCOL_VERSION,
      methods: [...SESSION_PROTOCOL_METHODS],
      alreadyInitialized: this.initialized,
    };

    if (!this.initialized && request.params.client.tools?.length) {
      this.registerClientTools(request.params.client.tools);
    }

    this.initialized = true;
    this.sendMessage(createSessionProtocolSuccessResponse(request.id, "initialize", result));
  }

  private registerClientTools(tools: SessionProtocolClientToolDefinition[]): void {
    if (!this.host.registerClientTools) {
      throw new Error("session host does not support client tools");
    }

    this.clientToolRegistration = this.host.registerClientTools({
      tools,
      sendCall: (message) => this.sendMessage(message),
      sendCancel: (message) => this.sendMessage(message),
    });
  }

  private async handleClientToolAck(
    request: Extract<SessionProtocolRequestMessage, { method: "session.clientTool.ack" }>,
  ): Promise<void> {
    const accepted =
      (await this.host.acknowledgeClientToolCall?.(
        request.params.sessionId,
        request.params.callId,
        request.params.presentation,
      )) ?? false;
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.clientTool.ack", { accepted }),
    );
  }

  private handleClientToolResult(
    request: Extract<SessionProtocolRequestMessage, { method: "session.clientTool.result" }>,
  ): void {
    const result = request.params.ok
      ? {
          ok: true as const,
          content: request.params.content,
          ...(request.params.presentation === undefined
            ? {}
            : { presentation: request.params.presentation }),
        }
      : {
          ok: false as const,
          error: request.params.error,
          ...(request.params.presentation === undefined
            ? {}
            : { presentation: request.params.presentation }),
        };
    const accepted =
      this.host.completeClientToolCall?.(request.params.sessionId, request.params.callId, result) ??
      false;
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.clientTool.result", { accepted }),
    );
  }

  private async handleExec(
    request: Extract<SessionProtocolRequestMessage, { method: "session.exec" }>,
  ): Promise<void> {
    const key = this.execKey(request.params.sessionId, request.params.execId);
    if (this.activeExecAbortControllers.has(key)) {
      this.sendMessage(
        createSessionProtocolErrorResponse(
          request.id,
          SESSION_PROTOCOL_ERROR_CODES.busy,
          `execution '${request.params.execId}' is already active`,
        ),
      );
      return;
    }

    const abortController = new AbortController();
    this.activeExecAbortControllers.set(key, abortController);
    try {
      const state = await this.getSessionState(request.params.sessionId);
      if (!state) {
        this.sendSessionNotFound(request.id, request.params.sessionId);
        return;
      }
      if (this.closed) {
        return;
      }

      await this.runSideChannel((signal) =>
        this.executeExec(state, request, AbortSignal.any([signal, abortController.signal])),
      );
    } finally {
      if (this.activeExecAbortControllers.get(key) === abortController) {
        this.activeExecAbortControllers.delete(key);
      }
    }
  }

  private async handleCancelExec(
    request: Extract<SessionProtocolRequestMessage, { method: "session.cancelExec" }>,
  ): Promise<void> {
    const key = this.execKey(request.params.sessionId, request.params.execId);
    const localController = this.activeExecAbortControllers.get(key);
    let cancelled = false;
    if (localController && !localController.signal.aborted) {
      localController.abort();
      cancelled = true;
    }

    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }
    cancelled = state.session.cancelExec(request.params.execId) || cancelled;
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.cancelExec", { cancelled }),
    );
  }

  private async handleSample(
    request: Extract<SessionProtocolRequestMessage, { method: "session.sample" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }
    if (this.closed) {
      return;
    }

    await this.runSideChannel((signal) => this.executeSample(state, request, signal));
  }

  private async handleCreate(
    request: Extract<SessionProtocolRequestMessage, { method: "session.create" }>,
  ): Promise<void> {
    const session = await this.host.createSession(request.params);
    if (this.closed) {
      await session.dispose();
      return;
    }
    this.registerSession(session);
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.create", {
        sessionId: session.sessionId,
      }),
    );
  }

  private async handleList(
    request: Extract<SessionProtocolRequestMessage, { method: "session.list" }>,
  ): Promise<void> {
    const result: SessionProtocolResultByMethod["session.list"] = {
      sessions: await this.host.listSessions(),
    };

    this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.list", result));
  }

  private async handleAttach(
    request: Extract<SessionProtocolRequestMessage, { method: "session.observe" }>,
  ): Promise<void> {
    const sessionId = request.params.sessionId;
    const previous = this.sessionObservationQueues.get(sessionId) ?? Promise.resolve();
    const observation = previous.catch(() => undefined).then(() => this.handleAttachNow(request));
    this.sessionObservationQueues.set(sessionId, observation);
    try {
      await observation;
    } finally {
      if (this.sessionObservationQueues.get(sessionId) === observation) {
        this.sessionObservationQueues.delete(sessionId);
      }
    }
  }

  private async handleAttachNow(
    request: Extract<SessionProtocolRequestMessage, { method: "session.observe" }>,
  ): Promise<void> {
    const wasObserved = this.sessionStates.get(request.params.sessionId)?.observed ?? false;
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendMessage(
        createSessionProtocolErrorResponse(
          request.id,
          SESSION_PROTOCOL_ERROR_CODES.notFound,
          "session not found",
          { sessionId: request.params.sessionId },
        ),
      );
      return;
    }
    state.bufferedDeltas ??= [];
    state.bufferedSubagentActivities ??= [];

    let observed = false;
    try {
      const snapshot = await state.session.snapshot();
      const subagentActivities = state.session.subagentActivities();
      this.sendMessage(
        createSessionProtocolSuccessResponse(request.id, "session.observe", {
          snapshot,
          subagentActivities,
        }),
      );
      observed = true;
      state.observed = true;
      this.flushBufferedDeltasAfterSnapshot(state, snapshot.revision);
      this.flushBufferedSubagentActivitiesAfter(state, subagentActivities.revision);
    } finally {
      if (!observed && !wasObserved) {
        this.unsubscribeSessionListeners(state);
        this.sessionStates.delete(request.params.sessionId);
      } else if (!observed) {
        this.flushBufferedDeltasAfterSnapshot(state, 0);
        this.flushBufferedSubagentActivitiesAfter(state, 0);
      }
    }
  }

  private async handleUnobserve(
    request: Extract<SessionProtocolRequestMessage, { method: "session.unobserve" }>,
  ): Promise<void> {
    const state = this.sessionStates.get(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }

    this.unsubscribeSessionListeners(state);
    this.sessionStates.delete(request.params.sessionId);

    const result: SessionProtocolResultByMethod["session.unobserve"] = {
      unobserved: true,
    };
    this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.unobserve", result));
  }

  private execKey(sessionId: string, execId: string): string {
    return `${sessionId}\0${execId}`;
  }

  private async runSideChannel(operation: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const promise = operation(this.connectionAbortController.signal);
    this.activeSideChannels.add(promise);
    try {
      await promise;
    } finally {
      this.activeSideChannels.delete(promise);
    }
  }

  private async executeExec(
    state: SessionProtocolHandlerSessionState,
    request: Extract<SessionProtocolRequestMessage, { method: "session.exec" }>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const result = await state.session.exec({ ...request.params, signal });
      this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.exec", result));
    } catch (error) {
      const cancelled = signal.aborted || isAbortError(error);
      const busy = error instanceof SessionExecBusyError;
      this.sendMessage(
        createSessionProtocolErrorResponse(
          request.id,
          cancelled
            ? SESSION_PROTOCOL_ERROR_CODES.cancelled
            : busy
              ? SESSION_PROTOCOL_ERROR_CODES.busy
              : SESSION_PROTOCOL_ERROR_CODES.internalError,
          cancelled ? "execution was cancelled" : busy ? error.message : "failed to run execution",
          { cause: error instanceof Error ? error.message : String(error) },
        ),
      );
    }
  }

  private async executeSample(
    state: SessionProtocolHandlerSessionState,
    request: Extract<SessionProtocolRequestMessage, { method: "session.sample" }>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const result = await state.session.sample({
        context: request.params.context,
        options: request.params.options,
        signal,
      });
      this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.sample", result));
    } catch (error) {
      const cancelled = signal.aborted || isAbortError(error);
      this.sendMessage(
        createSessionProtocolErrorResponse(
          request.id,
          cancelled
            ? SESSION_PROTOCOL_ERROR_CODES.cancelled
            : SESSION_PROTOCOL_ERROR_CODES.internalError,
          cancelled ? "model sample was cancelled" : "failed to sample model",
          { cause: error instanceof Error ? error.message : String(error) },
        ),
      );
    }
  }

  private async handleInterrupt(
    request: Extract<SessionProtocolRequestMessage, { method: "session.interrupt" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }

    const result = await state.session.interrupt();
    this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.interrupt", result));
  }

  private async handleSnapshot(
    request: Extract<SessionProtocolRequestMessage, { method: "session.snapshot" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }

    this.sendMessage(
      createSessionProtocolSuccessResponse(
        request.id,
        "session.snapshot",
        await state.session.snapshot(),
      ),
    );
  }

  private async handleSetAutoCompactThreshold(
    request: Extract<SessionProtocolRequestMessage, { method: "session.setAutoCompactThreshold" }>,
  ): Promise<void> {
    await this.withSession(request, async ({ session }) => {
      const result = await session.setAutoCompactThreshold(request.params.thresholdTokens);
      this.sendMessage(createSessionProtocolSuccessResponse(request.id, request.method, result));
    });
  }

  private async handleSetReasoning(
    request: Extract<SessionProtocolRequestMessage, { method: "session.setReasoning" }>,
  ): Promise<void> {
    await this.withSession(request, async ({ session }) => {
      const result = await session.setReasoning(request.params.reasoning);
      this.sendMessage(createSessionProtocolSuccessResponse(request.id, request.method, result));
    });
  }

  private async handleSetPersona(
    request: Extract<SessionProtocolRequestMessage, { method: "session.setPersona" }>,
  ): Promise<void> {
    await this.withSession(request, async (state) => {
      const result = await state.session.setPersona(request.params.personaId, {
        reasoning: request.params.reasoning,
        autoCompactThresholdTokens: request.params.autoCompactThresholdTokens,
      });
      this.sendMessage(
        createSessionProtocolSuccessResponse(request.id, "session.setPersona", result),
      );
    });
  }

  private async handleResolvePrompt(
    request: Extract<SessionProtocolRequestMessage, { method: "session.resolvePrompt" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }
    const result = await state.session.resolvePrompt(request.params.promptId);
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.resolvePrompt", result),
    );
  }

  private async handleAutocompletePaths(
    request: Extract<SessionProtocolRequestMessage, { method: "session.autocompletePaths" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }
    const result = await state.session.autocompletePaths({
      query: request.params.query,
      limit: request.params.limit,
    });
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.autocompletePaths", result),
    );
  }

  private async handleReload(
    request: Extract<SessionProtocolRequestMessage, { method: "session.reload" }>,
  ): Promise<void> {
    await this.withSession(request, async (state) => {
      const result = await state.session.reload();
      this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.reload", result));
    });
  }

  private async handleCompact(
    request: Extract<SessionProtocolRequestMessage, { method: "session.compact" }>,
  ): Promise<void> {
    await this.withSession(request, async (state) => {
      const result = await state.session.compact();
      this.sendMessage(createSessionProtocolSuccessResponse(request.id, "session.compact", result));
    });
  }

  private async handleInterruptSubagent(
    request: Extract<SessionProtocolRequestMessage, { method: "session.interruptSubagent" }>,
  ): Promise<void> {
    await this.withSession(request, async (state) => {
      this.sendMessage(
        createSessionProtocolSuccessResponse(
          request.id,
          "session.interruptSubagent",
          await state.session.interruptSubagent(request.params.subagentId),
        ),
      );
    });
  }

  private async handleEphemeralCreate(
    request: Extract<SessionProtocolRequestMessage, { method: "session.ephemeral.create" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }
    if (this.closed) {
      return;
    }

    const result = await state.session.createEphemeralContext({
      ...(request.params.workingDirectory !== undefined
        ? { workingDirectory: request.params.workingDirectory }
        : {}),
      instructions: request.params.instructions,
      ...(request.params.reasoning !== undefined ? { reasoning: request.params.reasoning } : {}),
    });
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.ephemeral.create", result),
    );
  }

  private async handleEphemeralSubmit(
    request: Extract<SessionProtocolRequestMessage, { method: "session.ephemeral.submit" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }

    try {
      const result = await state.session.submitEphemeralThread({
        contextId: request.params.contextId,
        threadId: request.params.threadId,
        ...(request.params.forkFromThreadId !== undefined
          ? { forkFromThreadId: request.params.forkFromThreadId }
          : {}),
        message: request.params.message,
        ...(request.params.reasoning !== undefined ? { reasoning: request.params.reasoning } : {}),
      });
      this.sendMessage(
        createSessionProtocolSuccessResponse(request.id, "session.ephemeral.submit", result),
      );
    } catch (error) {
      this.sendMessage(
        createSessionProtocolErrorResponse(
          request.id,
          error instanceof EphemeralThreadBusyError
            ? SESSION_PROTOCOL_ERROR_CODES.busy
            : SESSION_PROTOCOL_ERROR_CODES.internalError,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  private async handleEphemeralClose(
    request: Extract<SessionProtocolRequestMessage, { method: "session.ephemeral.close" }>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }

    const result = await state.session.closeEphemeralContext(request.params.contextId);
    this.sendMessage(
      createSessionProtocolSuccessResponse(request.id, "session.ephemeral.close", result),
    );
  }

  private async withSession(
    request: { id: SessionProtocolRequestId; params: { sessionId: string } },
    handler: (state: SessionProtocolHandlerSessionState) => Promise<void>,
  ): Promise<void> {
    const state = await this.getSessionState(request.params.sessionId);
    if (!state) {
      this.sendSessionNotFound(request.id, request.params.sessionId);
      return;
    }
    if (!this.closed) await handler(state);
  }

  private registerSession(session: TauHostedSession): SessionProtocolHandlerSessionState {
    const existing = this.sessionStates.get(session.sessionId);
    if (existing) {
      this.host.releaseSession(session);
      return existing;
    }

    const state: SessionProtocolHandlerSessionState = {
      session,
      observed: false,
      released: false,
    };

    state.unsubscribeDelta = session.onDelta((delta) => {
      if (this.closed || !this.sessionStates.has(session.sessionId)) {
        return;
      }
      if (state.bufferedDeltas) {
        state.bufferedDeltas.push(delta);
        return;
      }
      this.sendMessage(delta);
    });

    state.unsubscribeEphemeral = session.onEphemeral((message) => {
      if (this.closed || !this.sessionStates.has(session.sessionId)) {
        return;
      }
      this.sendMessage(message);
    });

    state.unsubscribeSubagentActivities = session.onSubagentActivities((message) => {
      if (this.closed || !this.sessionStates.has(session.sessionId)) {
        return;
      }
      if (state.bufferedSubagentActivities) {
        state.bufferedSubagentActivities.push(message);
        return;
      }
      this.sendMessage(message);
    });

    this.sessionStates.set(session.sessionId, state);
    try {
      this.clientToolRegistration?.attachSession(session.sessionId);
    } catch (error) {
      this.unsubscribeSessionListeners(state);
      this.sessionStates.delete(session.sessionId);
      throw error;
    }
    return state;
  }

  private async getSessionState(
    sessionId: string,
  ): Promise<SessionProtocolHandlerSessionState | undefined> {
    const existing = this.sessionStates.get(sessionId);
    if (existing) {
      if (existing.session.isDisposed || existing.session.sessionId !== sessionId) {
        this.unsubscribeSessionListeners(existing);
        this.sessionStates.delete(sessionId);
        return undefined;
      }
      return existing;
    }

    const session = await this.host.observeSession(sessionId);
    if (!session) return undefined;
    if (this.closed) {
      this.host.releaseSession(session);
      return undefined;
    }
    return this.registerSession(session);
  }

  private flushBufferedDeltasAfterSnapshot(
    state: SessionProtocolHandlerSessionState,
    snapshotRevision: number,
  ): void {
    const bufferedDeltas = state.bufferedDeltas;
    if (!bufferedDeltas) {
      return;
    }

    state.bufferedDeltas = undefined;
    for (const delta of bufferedDeltas) {
      if (delta.toRevision > snapshotRevision) {
        this.sendMessage(delta);
      }
    }
  }

  private flushBufferedSubagentActivitiesAfter(
    state: SessionProtocolHandlerSessionState,
    activitiesRevision: number,
  ): void {
    const bufferedSubagentActivities = state.bufferedSubagentActivities;
    if (!bufferedSubagentActivities) {
      return;
    }

    state.bufferedSubagentActivities = undefined;
    for (const message of bufferedSubagentActivities) {
      if (message.revision > activitiesRevision) {
        this.sendMessage(message);
      }
    }
  }

  private sendSessionNotFound(id: SessionProtocolRequestId, sessionId: string): void {
    this.sendMessage(
      createSessionProtocolErrorResponse(
        id,
        SESSION_PROTOCOL_ERROR_CODES.notFound,
        "session not found",
        { sessionId },
      ),
    );
  }

  private unsubscribeSessionListeners(state: SessionProtocolHandlerSessionState): void {
    this.clientToolRegistration?.detachSession(state.session.sessionId);
    if (!state.released) {
      state.released = true;
      this.host.releaseSession(state.session);
    }

    state.unsubscribeDelta?.();
    state.unsubscribeDelta = undefined;
    state.unsubscribeEphemeral?.();
    state.unsubscribeEphemeral = undefined;
    state.unsubscribeSubagentActivities?.();
    state.unsubscribeSubagentActivities = undefined;
  }

  private sendMessage(message: SessionProtocolOutgoingMessage): void {
    if (this.closed) {
      return;
    }

    this.send(message);
  }
}
