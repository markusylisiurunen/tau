import { randomUUID } from "node:crypto";
import type { AutomationCommand } from "../protocol/automations.js";
import type { NotificationBatch } from "../protocol/notifications.js";
import type {
  SessionProtocolClientToolCallMessage,
  SessionProtocolClientToolCancelMessage,
  SessionProtocolCreateParams,
  SessionProtocolDeltaMessage,
  SessionProtocolInitializeParams,
  SessionProtocolPersonaOverrides,
  SessionProtocolReasoningEffort,
  SessionProtocolResultByMethod,
  SessionProtocolSampleParams,
  SessionProtocolSnapshot,
  SessionProtocolSubagentActivitiesMessage,
} from "../protocol/session_protocol.js";
import {
  applySessionProtocolDelta,
  applySessionProtocolSubagentActivitiesMessage,
  mainAgent,
  validateSessionProtocolParams,
} from "../protocol/session_protocol.js";
import {
  type SessionProtocolTransport,
  TauSessionClientError,
  TauTransportError,
} from "../transport/index.js";
import { notifyListeners } from "../transport/session_protocol_transport_helpers.js";
import type {
  TauSdkClient,
  TauSdkClientTool,
  TauSdkClientToolContext,
  TauSdkClientToolDescribeContext,
  TauSdkClientToolExecutionEnvironment,
  TauSdkEphemeralListener,
  TauSdkInitializeParams,
  TauSdkSession,
  TauSdkSessionChange,
  TauSdkSessionClient,
  TauSdkSessionExecOptions,
  TauSdkSessionIdleReason,
  TauSdkSessionListener,
  TauSdkSessionSendOptions,
  TauSdkSubagentActivitiesListener,
  TauSdkSubagentActivitiesState,
  TauSdkTransportClientOptions,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_INITIALIZE_PARAMS: SessionProtocolInitializeParams = {
  client: {
    name: "tau-sdk",
    version: "1",
  },
};

export async function createTauSdkClientFromTransport(
  transport: SessionProtocolTransport,
  options: TauSdkTransportClientOptions = {},
): Promise<TauSdkClient> {
  const initializeParams = resolveTauSdkInitializeParams(options.initialize, options.clientTools);
  const client = new TauSdkClientImpl(transport, options.clientTools ?? []);

  try {
    await transport.connect(
      initializeParams,
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    );
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

class TauSdkClientImpl implements TauSdkClient {
  readonly sessions: TauSdkSessionClient;

  private readonly clientToolAbortControllers = new Map<string, AbortController>();
  private readonly clientToolExecutions = new Map<string, Promise<void>>();
  private readonly unsubscribeClientTool: () => void;
  private readonly unsubscribeTransportFailure: () => void;
  private closePromise?: Promise<void>;
  readonly closed = new AbortController();
  readonly closeError = new TauTransportError("tau sdk client was closed");

  constructor(
    readonly transport: SessionProtocolTransport,
    private readonly clientTools: TauSdkClientTool[],
  ) {
    this.sessions = new TauSdkSessionClientImpl(this);
    this.unsubscribeClientTool = this.transport.onClientTool((message) =>
      this.handleClientTool(message),
    );
    this.unsubscribeTransportFailure = this.transport.onFailure((error) => {
      this.closed.abort(error);
      this.abortClientTools();
    });
  }

  get ready() {
    return this.transport.ready;
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeClient();
    return this.closePromise;
  }

  private async closeClient(): Promise<void> {
    this.closed.abort(this.closeError);
    this.unsubscribeClientTool();
    this.unsubscribeTransportFailure();
    const executions = [...this.clientToolExecutions.values()];
    this.abortClientTools();
    const transportClose = Promise.resolve().then(() => this.transport.close());
    const [transportResult] = await Promise.allSettled([transportClose, ...executions]);
    if (transportResult.status === "rejected") {
      throw transportResult.reason;
    }
  }

  private abortClientTools(): void {
    for (const controller of this.clientToolAbortControllers.values()) {
      controller.abort();
    }
    this.clientToolAbortControllers.clear();
  }

  private handleClientTool(
    message: SessionProtocolClientToolCallMessage | SessionProtocolClientToolCancelMessage,
  ): void {
    if (message.type === "session.clientTool.cancel") {
      this.clientToolAbortControllers.get(message.callId)?.abort();
      this.clientToolAbortControllers.delete(message.callId);
      return;
    }

    const tool = this.clientTools.find((candidate) => candidate.schema.name === message.toolName);
    if (!tool) {
      return;
    }

    const abortController = new AbortController();
    this.clientToolAbortControllers.set(message.callId, abortController);
    const execution = this.runClientTool(tool, message, abortController)
      .catch(() => undefined)
      .finally(() => {
        this.clientToolAbortControllers.delete(message.callId);
        this.clientToolExecutions.delete(message.callId);
      });
    this.clientToolExecutions.set(message.callId, execution);
  }

  private async runClientTool(
    tool: TauSdkClientTool,
    message: SessionProtocolClientToolCallMessage,
    abortController: AbortController,
  ): Promise<void> {
    const describeContext: TauSdkClientToolDescribeContext = {
      sessionId: message.sessionId,
      agentId: message.agentId,
      callId: message.callId,
      signal: abortController.signal,
    };

    try {
      const presentation = await tool.describe?.(message.arguments, describeContext);
      const ack = await this.transport.request("session.clientTool.ack", {
        sessionId: message.sessionId,
        callId: message.callId,
        ...(presentation === undefined ? {} : { presentation }),
      });
      if (!ack.accepted || abortController.signal.aborted) {
        abortController.abort();
        return;
      }

      const context: TauSdkClientToolContext = {
        ...describeContext,
        executionEnvironment: this.createClientToolExecutionEnvironment(
          message.sessionId,
          abortController.signal,
        ),
      };
      const result = await tool.execute(message.arguments, context);
      if (abortController.signal.aborted) {
        return;
      }
      if (typeof result !== "string" && result.ok === false) {
        await this.transport.request("session.clientTool.result", {
          sessionId: message.sessionId,
          callId: message.callId,
          ok: false,
          error: result.error,
          ...(result.presentation === undefined ? {} : { presentation: result.presentation }),
        });
        return;
      }
      const content = typeof result === "string" ? result : result.content;
      const terminalPresentation = typeof result === "string" ? undefined : result.presentation;
      await this.transport.request("session.clientTool.result", {
        sessionId: message.sessionId,
        callId: message.callId,
        ok: true,
        content: typeof content === "string" ? [{ type: "text", text: content }] : content,
        ...(terminalPresentation === undefined ? {} : { presentation: terminalPresentation }),
      });
    } catch (error) {
      if (abortController.signal.aborted) {
        return;
      }
      await this.transport.request("session.clientTool.result", {
        sessionId: message.sessionId,
        callId: message.callId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  createClientToolExecutionEnvironment(
    sessionId: string,
    toolSignal: AbortSignal,
  ): TauSdkClientToolExecutionEnvironment {
    return {
      exec: (command, options = {}) =>
        this.executeInSession(sessionId, command, {
          ...options,
          signal: options.signal ? AbortSignal.any([toolSignal, options.signal]) : toolSignal,
        }),
    };
  }

  async executeInSession(
    sessionId: string,
    command: string,
    options: TauSdkSessionExecOptions = {},
  ): Promise<SessionProtocolResultByMethod["session.exec"]> {
    const { signal, stdin, ...execOptions } = options;
    const execId = randomUUID();
    return await this.runExecRequest(sessionId, execId, signal, () =>
      this.sendExec(sessionId, execId, command, {
        ...execOptions,
        ...(stdin !== undefined ? { stdinBase64: stdin.toString("base64") } : {}),
      }),
    );
  }

  sendExec(
    sessionId: string,
    execId: string,
    command: string,
    options: {
      args?: string[];
      env?: Record<string, string>;
      stdinBase64?: string;
      cwd?: string;
      timeoutMs?: number;
      maxCaptureBytes?: number;
    } = {},
  ): Promise<SessionProtocolResultByMethod["session.exec"]> {
    return this.transport.request("session.exec", {
      sessionId,
      execId,
      command,
      ...(options.args !== undefined ? { args: options.args } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.stdinBase64 !== undefined ? { stdinBase64: options.stdinBase64 } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxCaptureBytes !== undefined
        ? { maxCaptureBytes: options.maxCaptureBytes }
        : {}),
    });
  }

  sendCancelExec(
    sessionId: string,
    execId: string,
  ): Promise<SessionProtocolResultByMethod["session.cancelExec"]> {
    return this.transport.request("session.cancelExec", { sessionId, execId });
  }

  private async runExecRequest<T>(
    sessionId: string,
    execId: string,
    signal: AbortSignal | undefined,
    request: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!signal) {
      return await request();
    }

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        callback();
      };
      const onAbort = () => {
        void this.sendCancelExec(sessionId, execId).catch(() => {});
        finish(() => reject(signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      let pending: Promise<T>;
      try {
        pending = request();
      } catch (error) {
        finish(() => reject(error));
        return;
      }
      void pending.then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error)),
      );
      if (signal.aborted) {
        onAbort();
      }
    });
  }
}

export function resolveTauSdkInitializeParams(
  params: TauSdkInitializeParams | undefined,
  clientTools: TauSdkClientTool[] = [],
): SessionProtocolInitializeParams {
  const base = params ?? DEFAULT_INITIALIZE_PARAMS;
  const candidate: SessionProtocolInitializeParams = {
    client: {
      name: base.client.name,
      version: base.client.version,
      ...(clientTools.length > 0 ? { tools: clientTools.map((tool) => tool.schema) } : {}),
    },
  };
  const validated = validateSessionProtocolParams("initialize", candidate);
  if (!validated.ok) {
    throw new TauTransportError(validated.error.message);
  }

  return validated.value;
}

class TauSdkSessionClientImpl implements TauSdkSessionClient {
  // The host has one observation per connection and session, even for concurrent callers.
  private readonly observations = new Map<string, Promise<TauSdkSession>>();

  constructor(private readonly client: TauSdkClientImpl) {}

  async create(input: SessionProtocolCreateParams): Promise<TauSdkSession> {
    const { sessionId } = await this.client.transport.request("session.create", input);
    return this.observe(sessionId);
  }

  setRetention(sessionId: string, durationMs: number | null) {
    return this.client.transport.request("session.setRetention", { sessionId, durationMs });
  }

  loadStatus(sessionId: string) {
    return this.client.transport.request("session.loadStatus", { sessionId });
  }

  collect(sessionId: string) {
    return this.client.transport.request("session.collect", { sessionId });
  }

  async list() {
    const result = await this.client.transport.request("session.list", {});
    return result.sessions;
  }

  observe(sessionId: string): Promise<TauSdkSession> {
    if (this.client.closed.signal.aborted) return Promise.reject(this.client.closed.signal.reason);
    const existing = this.observations.get(sessionId);
    if (existing) return existing;
    const session = new TauSdkSessionImpl(this.client, sessionId, () =>
      this.observations.delete(sessionId),
    );
    const observation = session.observe();
    this.observations.set(sessionId, observation);
    return observation;
  }
}

class TauSdkSessionImpl implements TauSdkSession {
  private readonly listeners = new Set<TauSdkSessionListener>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly ephemeralListeners = new Set<TauSdkEphemeralListener>();
  private readonly activityListeners = new Set<TauSdkSubagentActivitiesListener>();
  private readonly stopped = new AbortController();
  private current!: SessionProtocolSnapshot;
  private activities!: TauSdkSubagentActivitiesState;
  private pending?: SessionProtocolDeltaMessage[];
  private synchronizing?: Promise<void>;

  constructor(
    private readonly client: TauSdkClientImpl,
    readonly id: string,
    private readonly forget: () => void,
  ) {}

  async observe(): Promise<TauSdkSession> {
    const { transport, closed } = this.client;
    const initialActivities: SessionProtocolSubagentActivitiesMessage[] = [];
    // The host may flush updates before the observe promise resumes.
    this.pending = [];
    const stopDeltas = transport.onDelta((delta) => {
      if (delta.sessionId === this.id) this.handleDelta(delta);
    });
    const stopActivities = transport.onSubagentActivities((message) => {
      if (message.sessionId !== this.id) return;
      if (!this.activities) initialActivities.push(message);
      else this.updateActivities(message);
    });
    const stopEphemeral = transport.onEphemeral((message) => {
      if (message.sessionId === this.id) notifyListeners(this.ephemeralListeners, message);
    });
    const onClose = () =>
      this.dispose(closed.signal.reason, closed.signal.reason !== this.client.closeError);
    closed.signal.addEventListener("abort", onClose, { once: true });
    this.stopped.signal.addEventListener(
      "abort",
      () => {
        stopDeltas();
        stopActivities();
        stopEphemeral();
        closed.signal.removeEventListener("abort", onClose);
        this.forget();
      },
      { once: true },
    );
    try {
      const { snapshot, subagentActivities } = await transport.request("session.observe", {
        sessionId: this.id,
      });
      this.assertSnapshot(snapshot);
      this.stopped.signal.throwIfAborted();
      this.current = snapshot;
      this.activities = subagentActivities;
      for (const message of initialActivities.splice(0)) this.updateActivities(message);
      const pending = this.pending;
      this.pending = undefined;
      for (const delta of pending) this.handleDelta(delta);
      if (this.synchronizing) await this.synchronizing;
      this.stopped.signal.throwIfAborted();
      return this;
    } catch (error) {
      this.dispose(error);
      throw error;
    }
  }

  get state(): SessionProtocolSnapshot {
    this.stopped.signal.throwIfAborted();
    return this.current;
  }

  get subagentActivities(): TauSdkSubagentActivitiesState {
    this.stopped.signal.throwIfAborted();
    return this.activities;
  }

  subscribe(listener: TauSdkSessionListener, onError?: (error: Error) => void): () => void {
    this.stopped.signal.throwIfAborted();
    this.listeners.add(listener);
    if (onError) this.errorListeners.add(onError);
    notifyListeners([listener], this.current, null);
    return () => {
      this.listeners.delete(listener);
      if (onError) this.errorListeners.delete(onError);
    };
  }

  onEphemeral(listener: TauSdkEphemeralListener): () => void {
    this.stopped.signal.throwIfAborted();
    this.ephemeralListeners.add(listener);
    return () => this.ephemeralListeners.delete(listener);
  }

  onSubagentActivities(listener: TauSdkSubagentActivitiesListener): () => void {
    this.stopped.signal.throwIfAborted();
    this.activityListeners.add(listener);
    notifyListeners([listener], this.activities);
    return () => this.activityListeners.delete(listener);
  }

  private updateActivities(message: SessionProtocolSubagentActivitiesMessage): void {
    if (message.revision <= this.activities.revision) return;
    this.activities = applySessionProtocolSubagentActivitiesMessage(this.activities, message);
    notifyListeners(this.activityListeners, this.activities);
  }

  private assertSnapshot(snapshot: SessionProtocolSnapshot): void {
    if (snapshot.sessionId !== this.id) {
      throw new TauSessionClientError(
        `observed session id '${snapshot.sessionId}' did not match requested session id '${this.id}'`,
      );
    }
  }

  private publish(state: SessionProtocolSnapshot, change: TauSdkSessionChange): void {
    this.current = state;
    notifyListeners(this.listeners, state, change);
  }

  private handleDelta(delta: SessionProtocolDeltaMessage): void {
    if (this.pending) {
      this.pending.push(delta);
      return;
    }
    if (delta.toRevision <= this.current.revision) return;
    try {
      this.publish(applySessionProtocolDelta(this.current, delta), {
        type: "events",
        previous: this.current,
        events: delta.events,
      });
    } catch {
      this.pending = [];
      this.synchronizing = this.resynchronize(delta.toRevision).catch((error) =>
        this.dispose(error, true),
      );
    }
  }

  private async resynchronize(minimumRevision: number): Promise<void> {
    // Only keep events racing the snapshot request. Listeners see one consistent replacement.
    while (true) {
      let state = await this.client.transport.request("session.snapshot", { sessionId: this.id });
      this.stopped.signal.throwIfAborted();
      this.assertSnapshot(state);
      if (state.revision < minimumRevision)
        throw new TauSessionClientError("session snapshot is behind the observed revision");
      const pending = this.pending!.splice(0);
      for (const delta of pending) {
        if (delta.toRevision <= state.revision) continue;
        try {
          state = applySessionProtocolDelta(state, delta);
        } catch {
          minimumRevision = pending.reduce(
            (latest, event) => Math.max(latest, event.toRevision),
            delta.toRevision,
          );
          break;
        }
      }
      if (state.revision < minimumRevision) continue;
      this.pending = undefined;
      this.synchronizing = undefined;
      this.publish(state, { type: "resync", previous: this.current });
      return;
    }
  }

  async waitForIdle(): Promise<TauSdkSessionIdleReason | null> {
    const { signal } = this.stopped;
    signal.throwIfAborted();
    const idle = Promise.withResolvers<TauSdkSessionIdleReason | null>();
    const onAbort = () => idle.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const unsubscribe = this.subscribe((state) => {
      if (this.pending) return;
      const agent = mainAgent(state);
      const unavailable = state.unavailable[agent.id];
      if (agent.lifecycle === "idle") idle.resolve(agent.idleReason);
      else if (unavailable) idle.reject(new TauSessionClientError(unavailable));
    });
    try {
      return await idle.promise;
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async command<T>(result: Promise<T>): Promise<T> {
    const response = await result;
    if (this.synchronizing) await this.synchronizing;
    this.stopped.signal.throwIfAborted();
    return response;
  }

  private get sessionId(): string {
    this.stopped.signal.throwIfAborted();
    return this.id;
  }

  async send(text: string, { mode = "steer", clientKey }: TauSdkSessionSendOptions = {}) {
    return this.command(
      this.client.transport.request("session.send", {
        sessionId: this.sessionId,
        text,
        mode,
        ...(clientKey === undefined ? {} : { clientKey }),
      }),
    );
  }

  async cancelPendingMessages() {
    return this.command(
      this.client.transport.request("session.cancelPendingMessages", { sessionId: this.sessionId }),
    );
  }

  async retry() {
    return this.command(
      this.client.transport.request("session.retry", { sessionId: this.sessionId }),
    );
  }

  async exec(command: string, options: TauSdkSessionExecOptions = {}) {
    return this.client.executeInSession(this.sessionId, command, options);
  }

  async sample(input: Omit<SessionProtocolSampleParams, "sessionId">) {
    return this.client.transport.request("session.sample", { ...input, sessionId: this.sessionId });
  }

  async interrupt() {
    return this.command(
      this.client.transport.request("session.interrupt", { sessionId: this.sessionId }),
    );
  }

  async setAutoCompactThreshold(thresholdTokens: number | null) {
    return this.command(
      this.client.transport.request("session.setAutoCompactThreshold", {
        sessionId: this.sessionId,
        thresholdTokens,
      }),
    );
  }

  async setReasoning(reasoning: SessionProtocolReasoningEffort) {
    return this.command(
      this.client.transport.request("session.setReasoning", {
        sessionId: this.sessionId,
        reasoning,
      }),
    );
  }

  async setPersona(personaId: string | null, overrides?: SessionProtocolPersonaOverrides) {
    return this.command(
      this.client.transport.request("session.setPersona", {
        ...overrides,
        sessionId: this.sessionId,
        personaId,
      }),
    );
  }

  async resolvePrompt(promptId: string) {
    return this.client.transport.request("session.resolvePrompt", {
      sessionId: this.sessionId,
      promptId,
    });
  }

  async autocompletePaths(options: { query: string; limit: number }) {
    return this.client.transport.request("session.autocompletePaths", {
      ...options,
      sessionId: this.sessionId,
    });
  }

  async reload() {
    return this.command(
      this.client.transport.request("session.reload", { sessionId: this.sessionId }),
    );
  }

  async notify(messages: NotificationBatch) {
    return this.command(
      this.client.transport.request("session.notify", { sessionId: this.sessionId, messages }),
    );
  }

  async cancelNotification(notificationId: string) {
    return this.command(
      this.client.transport.request("session.cancelNotification", {
        sessionId: this.sessionId,
        notificationId,
      }),
    );
  }

  async processPendingNotifications() {
    return this.command(
      this.client.transport.request("session.processPendingNotifications", {
        sessionId: this.sessionId,
      }),
    );
  }

  async automations(command: AutomationCommand) {
    return this.command(
      this.client.transport.request("session.automations", { sessionId: this.sessionId, command }),
    );
  }

  async listAutomationRuns(instanceId?: string) {
    return this.command(
      this.client.transport.request("session.listAutomationRuns", {
        sessionId: this.sessionId,
        instanceId,
      }),
    );
  }

  async readAutomationRun(runId: string) {
    return this.command(
      this.client.transport.request("session.readAutomationRun", {
        sessionId: this.sessionId,
        runId,
      }),
    );
  }

  async compact() {
    return this.command(
      this.client.transport.request("session.compact", { sessionId: this.sessionId }),
    );
  }

  async interruptSubagent(subagentId: string) {
    return this.command(
      this.client.transport.request("session.interruptSubagent", {
        sessionId: this.sessionId,
        subagentId,
      }),
    );
  }

  async createEphemeralContext(options: Parameters<TauSdkSession["createEphemeralContext"]>[0]) {
    return this.client.transport.request("session.ephemeral.create", {
      ...options,
      sessionId: this.sessionId,
    });
  }

  async submitEphemeralThread(options: Parameters<TauSdkSession["submitEphemeralThread"]>[0]) {
    return this.client.transport.request("session.ephemeral.submit", {
      ...options,
      sessionId: this.sessionId,
    });
  }

  async closeEphemeralContext(contextId: string) {
    return this.client.transport.request("session.ephemeral.close", {
      sessionId: this.sessionId,
      contextId,
    });
  }

  async unobserve() {
    const result = await this.client.transport.request("session.unobserve", {
      sessionId: this.sessionId,
    });
    this.dispose(new TauSessionClientError("tau sdk session is unobserved"));
    return result;
  }

  private dispose(reason: unknown, failed = false): void {
    if (this.stopped.signal.aborted) return;
    this.stopped.abort(reason);
    if (failed)
      notifyListeners(
        this.errorListeners,
        reason instanceof Error ? reason : new TauSessionClientError(String(reason)),
      );
    this.listeners.clear();
    this.errorListeners.clear();
    this.ephemeralListeners.clear();
    this.activityListeners.clear();
    this.pending = undefined;
  }
}
