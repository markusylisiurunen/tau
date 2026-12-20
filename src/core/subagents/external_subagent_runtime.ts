import { StringDecoder } from "node:string_decoder";
import type { HistoryRecordSink } from "../history/recorder.js";
import type {
  LocatedEntry,
  TranscriptAnswers,
  TranscriptRequest,
} from "../session/transcript_query.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { AgentRequestError, runtimeFailure } from "./errors.js";
import type { SubagentRuntimeEvent } from "./events.js";
import type {
  ExternalBaseEvent,
  ExternalHistoryEvent,
  ExternalResultEvent,
  ExternalSessionEvent,
} from "./external_subagent_protocol.js";
import type {
  SubagentRuntime,
  SubagentRuntimeOutcome,
  SubagentRuntimeSettlement,
} from "./runtime.js";
import type { SubagentStateSnapshot } from "./types.js";

const MAX_EVENT_BYTES = 8 * 1024 * 1024;
const MAX_BACKLOG_BYTES = 32 * 1024 * 1024;

// The bundle is shipped with Tau, not read from the agent's workspace. Sending it
// over stdin keeps the runner available on remote environments without installing it
// there or putting a large script in the process argument list.
function buildRunnerBootstrap(label: string, eventPrefix: string, tmpPrefix: string): string {
  return `
(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { source, entry, input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const fs = require("node:fs");
  const directory = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), ${JSON.stringify(tmpPrefix)}));
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  process.once("exit", cleanup);
  process.once("SIGTERM", () => process.exit(143));
  const emit = (event) => process.stdout.write(${JSON.stringify(eventPrefix)} + JSON.stringify(event) + "\\n");
  try {
    const path = require("node:path").join(directory, "runner.mjs");
    fs.writeFileSync(path, source, { mode: 0o600 });
    const runner = await import(require("node:url").pathToFileURL(path).href);
    await runner[entry](input, emit, directory);
  } catch (error) {
    emit({ type: "error", message: String(error.message ?? error).slice(0, 8192) });
    process.exitCode = 1;
  } finally {
    cleanup();
    process.removeListener("exit", cleanup);
  }
})().catch(() => { process.stderr.write(${JSON.stringify(`failed to start ${label} runner\n`)}); process.exitCode = 1; });
`;
}

async function forwardExternalHistory(
  history: HistoryRecordSink | undefined,
  event: ExternalHistoryEvent,
  now: () => number,
): Promise<void> {
  if (!history) return;
  if (event.type === "message") {
    await history({ ...event, entry: { ...event.entry, timestamp: now() } });
  } else if (event.type === "toolResult") {
    await history({ ...event, timestamp: now() });
  } else {
    await history(event);
  }
}

export type ExternalSharedEvent = ExternalBaseEvent | ExternalSessionEvent;

export type ExternalProviderEvent<TEvent> = Exclude<TEvent, ExternalSharedEvent>;

type ExternalProviderEventConstraint = { type: "usage" } | ExternalResultEvent;

export type ExternalSubagentRuntimeOptions<
  TProviderEvent extends ExternalProviderEventConstraint,
  TResult extends ExternalResultEvent & TProviderEvent,
> = {
  label: string;
  eventPrefix: string;
  tmpPrefix: string;
  runEntry: string;
  readEntry: string;
  cwd: string;
  model: SubagentStateSnapshot["model"];
  initialSessionId?: string;
  backend: ToolExecutionBackend;
  onRuntimeEvent: (event: SubagentRuntimeEvent) => Promise<void>;
  now: () => number;
  history?: HistoryRecordSink;
  runnerSource: () => string;
  parseEvent: (raw: unknown) => ExternalSharedEvent | TProviderEvent;
  buildRunInput: (prompt: string, sessionId: string | undefined) => unknown;
  buildReadInput: (request: TranscriptRequest, sessionId: string) => unknown;
  isResult: (event: ExternalSharedEvent | TProviderEvent) => event is TResult;
};

export abstract class ExternalSubagentRuntime<
  TProviderEvent extends ExternalProviderEventConstraint,
  TResult extends ExternalResultEvent & TProviderEvent,
> implements SubagentRuntime
{
  private readonly bootstrap: string;
  private pending: { prompt: string }[] = [];
  private steeringDelivery = Promise.resolve();
  private deliveryFailure?: Error;
  private interrupted = false;
  private controller?: AbortController;
  private disposed = false;
  private controlPath?: string;
  private sessionId?: string;

  constructor(
    private readonly runtimeOptions: ExternalSubagentRuntimeOptions<TProviderEvent, TResult>,
  ) {
    this.sessionId = runtimeOptions.initialSessionId;
    this.bootstrap = buildRunnerBootstrap(
      runtimeOptions.label,
      runtimeOptions.eventPrefix,
      runtimeOptions.tmpPrefix,
    );
  }

  protected abstract onProviderEvent(event: TProviderEvent): Promise<void>;

  protected emitRuntimeEvent(event: SubagentRuntimeEvent): Promise<void> {
    return this.runtimeOptions.onRuntimeEvent(event);
  }

  protected now(): number {
    return this.runtimeOptions.now();
  }

  get model(): SubagentStateSnapshot["model"] {
    return this.runtimeOptions.model;
  }

  get contextWindow(): number {
    return 0;
  }

  get pendingSteering(): number {
    return this.pending.length;
  }

  // Only bounded pages and individual entries cross the runner boundary. Fix the end
  // at the first page so an active worker can't keep extending the scan.
  private async scanTranscript(epoch = 1, signal?: AbortSignal) {
    const entries: LocatedEntry[] = [];
    let total: number | undefined;
    while (true) {
      signal?.throwIfAborted();
      const page = await this.readTranscript(
        { type: "read", options: { epoch, from: entries.length + 1, to: total, limit: 50 } },
        signal,
      );
      total ??= page.entries[0]?.total ?? 0;
      for (const item of page.entries) {
        const entry =
          "truncated" in item
            ? await this.readTranscript({ type: "get", id: item.id }, signal)
            : item;
        if (entry.id !== item.id || entry.index !== entries.length + 1 || entry.epoch !== epoch)
          throw new AgentRequestError("unavailable", "Worker transcript changed during the scan.");
        entries.push({ ...entry, total });
      }
      if (!page.hasLater || !page.entries.length) break;
    }
    if (entries.length !== total)
      throw new AgentRequestError("unavailable", "Incomplete worker transcript.");
    return entries;
  }

  async readTranscript<R extends TranscriptRequest>(
    request: R,
    signal?: AbortSignal,
  ): Promise<TranscriptAnswers[R["type"]]>;
  async readTranscript(
    request: TranscriptRequest,
    signal?: AbortSignal,
  ): Promise<TranscriptAnswers[TranscriptRequest["type"]]> {
    if (request.type === "scan") return this.scanTranscript(request.epoch, signal);
    if (!this.sessionId)
      throw new AgentRequestError(
        "unavailable",
        `${this.runtimeOptions.label} has not reported its session ID.`,
      );
    const input = this.runtimeOptions.buildReadInput(request, this.sessionId);
    let reply:
      | Extract<ExternalBaseEvent, { type: "transcriptAnswer" | "transcriptError" }>
      | undefined;
    let error: string | undefined;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    const accept = (line: string) => {
      if (!line.startsWith(this.runtimeOptions.eventPrefix)) return;
      const event = this.runtimeOptions.parseEvent(
        JSON.parse(line.slice(this.runtimeOptions.eventPrefix.length)),
      );
      if (event.type === "transcriptAnswer" || event.type === "transcriptError") reply = event;
      else if (event.type === "error") error = event.message;
    };
    const result = await this.runtimeOptions.backend.runNodeScript(this.bootstrap, [], {
      cwd: this.runtimeOptions.cwd,
      stdin: Buffer.from(
        JSON.stringify({
          source: this.runtimeOptions.runnerSource(),
          entry: this.runtimeOptions.readEntry,
          input,
        }),
      ),
      timeoutMs: 60_000,
      maxCaptureBytes: 8192,
      ...(signal ? { signal } : {}),
      onOutput: (chunk) => {
        if (error) return;
        try {
          buffer += decoder.write(chunk);
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            if (Buffer.byteLength(buffer.slice(0, newline)) > MAX_EVENT_BYTES)
              throw new Error(`${this.runtimeOptions.label} event exceeds the output limit`);
            accept(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
          if (Buffer.byteLength(buffer) > MAX_EVENT_BYTES)
            throw new Error(`${this.runtimeOptions.label} event exceeds the output limit`);
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
      },
    });
    signal?.throwIfAborted();
    if (error) throw new AgentRequestError("unavailable", error);
    if (result.exitCode !== 0 || result.timedOut || result.aborted || !reply)
      throw new AgentRequestError(
        "unavailable",
        `${this.runtimeOptions.label} conversation could not be read. ${result.stderr.slice(-2048)}`,
      );
    if (reply.type === "transcriptError") throw new AgentRequestError(reply.code, reply.message);
    return reply.answer as TranscriptAnswers[TranscriptRequest["type"]];
  }

  private async deliverInput(message: string): Promise<boolean> {
    if (!this.controlPath || !this.controller || this.controller.signal.aborted) return false;
    const result = await this.runtimeOptions.backend.runNodeScript(
      `
      (async () => {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        const payload = Buffer.concat(chunks);
        const socket = require("node:net").connect(process.argv[1]);
        let output = "";
        socket.setEncoding("utf8");
        socket.on("connect", () => socket.write(payload));
        socket.on("data", chunk => output += chunk);
        socket.on("end", () => process.stdout.write(output));
        socket.on("error", error => { if (error.code === "ENOENT" || error.code === "ECONNREFUSED") process.stdout.write("closed"); else process.exitCode = 1; });
      })().catch(() => { process.exitCode = 1; });
    `,
      [this.controlPath],
      {
        timeoutMs: 10000,
        maxCaptureBytes: 1024,
        signal: this.controller.signal,
        stdin: Buffer.from(`${JSON.stringify({ message })}\n`),
      },
    );
    if (
      result.aborted ||
      result.exitCode !== 0 ||
      result.timedOut ||
      !["accepted", "closed"].includes(result.stdout.trim())
    )
      throw new Error(
        `${this.runtimeOptions.label} steering delivery could not be confirmed; the message was not retried.`,
      );
    return result.stdout.trim() === "accepted";
  }

  steer(prompt: string): void {
    this.pending.push({ prompt });
    this.deliverSteering();
  }

  private deliverSteering(): void {
    this.steeringDelivery = this.steeringDelivery.then(async () => {
      for (const input of [...this.pending]) {
        if (this.interrupted || this.deliveryFailure) return;
        try {
          if (!(await this.deliverInput(input.prompt))) return;
        } catch (error) {
          if (this.interrupted) return;
          this.deliveryFailure = error instanceof Error ? error : new Error(String(error));
          const index = this.pending.indexOf(input);
          if (index >= 0) this.pending.splice(index, 1);
          this.controller?.abort();
          return;
        }
        const index = this.pending.indexOf(input);
        if (index >= 0) this.pending.splice(index, 1);
      }
    });
  }

  interrupt(): void {
    this.interrupted = true;
    this.pending = [];
    this.controller?.abort();
  }

  dispose(): void {
    this.disposed = true;
    this.interrupt();
  }

  async submit(prompt: string): Promise<SubagentRuntimeSettlement> {
    this.interrupted = false;
    this.deliveryFailure = undefined;
    let outcome: SubagentRuntimeOutcome;
    try {
      const completion = await this.run(prompt);
      outcome =
        completion.status === "interrupted" || completion.result.interrupted
          ? { status: "interrupted" }
          : completion.result.failed
            ? {
                status: "failed",
                failure: {
                  kind: "providerError",
                  message: completion.result.response,
                  stopReason: "error",
                },
              }
            : { status: "succeeded" };
    } catch (error) {
      outcome = runtimeFailure(error);
    } finally {
      try {
        await this.steeringDelivery;
      } catch (error) {
        this.deliveryFailure = error instanceof Error ? error : new Error(String(error));
      }
      this.steeringDelivery = Promise.resolve();
      await this.runtimeOptions.history?.({ type: "endTurn" });
    }
    if (this.deliveryFailure) outcome = runtimeFailure(this.deliveryFailure);
    const unconsumed = this.interrupted ? [] : this.pending.map((input) => input.prompt);
    this.pending = [];
    return { outcome: this.interrupted ? { status: "interrupted" } : outcome, unconsumed };
  }

  private async run(
    prompt: string,
  ): Promise<{ status: "interrupted" } | { status: "completed"; result: TResult }> {
    if (this.disposed) throw new Error(`${this.runtimeOptions.label} subagent is disposed`);
    if (this.controller)
      throw new Error(`${this.runtimeOptions.label} subagent is already running`);
    const input = this.runtimeOptions.buildRunInput(prompt, this.sessionId);
    const controller = new AbortController();
    this.controller = controller;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    let events = Promise.resolve();
    let queuedEventBytes = 0;
    let failure: Error | undefined;
    let recordingFailed = false;
    let finalResult: TResult | undefined;
    const accept = (line: string) => {
      if (!line.startsWith(this.runtimeOptions.eventPrefix)) return;
      const bytes = Buffer.byteLength(line);
      if (bytes + queuedEventBytes > MAX_BACKLOG_BYTES)
        throw new Error(`${this.runtimeOptions.label} event backlog exceeds the limit`);
      const event = this.runtimeOptions.parseEvent(
        JSON.parse(line.slice(this.runtimeOptions.eventPrefix.length)),
      );
      if (event.type === "control") this.controlPath = event.path;
      if (this.runtimeOptions.isResult(event)) finalResult = event;
      queuedEventBytes += bytes;
      events = events
        .then(async () => {
          try {
            if (!recordingFailed) await this.handleEvent(event);
          } finally {
            queuedEventBytes -= bytes;
          }
        })
        .catch((error: unknown) => {
          recordingFailed = true;
          failure = error instanceof Error ? error : new Error(String(error));
          controller.abort();
        });
    };
    const onOutput = (chunk: Buffer) => {
      if (failure) return;
      try {
        buffer += decoder.write(chunk);
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          if (Buffer.byteLength(buffer.slice(0, newline)) > MAX_EVENT_BYTES)
            throw new Error(`${this.runtimeOptions.label} event exceeds the output limit`);
          accept(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
        if (Buffer.byteLength(buffer) > MAX_EVENT_BYTES)
          throw new Error(`${this.runtimeOptions.label} event exceeds the output limit`);
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        controller.abort();
      }
    };
    let completed = false;
    try {
      const result = await this.runtimeOptions.backend.runNodeScript(this.bootstrap, [], {
        cwd: this.runtimeOptions.cwd,
        stdin: Buffer.from(
          JSON.stringify({
            source: this.runtimeOptions.runnerSource(),
            entry: this.runtimeOptions.runEntry,
            input,
          }),
        ),
        signal: controller.signal,
        maxCaptureBytes: 8192,
        onOutput,
      });
      await events;
      if (failure) throw failure;
      if (result.aborted || controller.signal.aborted) {
        return { status: "interrupted" };
      }
      if (result.exitCode !== 0 || result.timedOut) {
        throw new Error(
          `${this.runtimeOptions.label} process failed (exit ${result.exitCode ?? result.closeSignal ?? "unknown"}). ${result.stderr.slice(-2048)}`,
        );
      }
      if (buffer.trim() || decoder.end())
        throw new Error(`${this.runtimeOptions.label} stream ended with an incomplete event`);
      if (!finalResult) throw new Error(`${this.runtimeOptions.label} completed without a result`);
      completed = true;
      return { status: "completed", result: finalResult };
    } finally {
      if (!completed) controller.abort();
      await events;
      this.controller = undefined;
      this.controlPath = undefined;
    }
  }

  private async handleEvent(event: ExternalSharedEvent | TProviderEvent): Promise<void> {
    switch (event.type) {
      case "error":
        throw new Error(event.message);
      case "control":
        this.deliverSteering();
        return;
      case "unconsumed_input":
        if (!this.interrupted) this.pending.push({ prompt: event.message });
        return;
      case "transcriptAnswer":
      case "transcriptError":
        return;
      case "session":
        if (this.sessionId !== event.id) {
          await this.emitRuntimeEvent({ type: "external_session", id: event.id });
          this.sessionId = event.id;
        }
        return;
      case "history":
        await forwardExternalHistory(this.runtimeOptions.history, event.event, () => this.now());
        return;
      case "assistant":
        await this.emitRuntimeEvent({
          type: "activity",
          activity: { type: "assistant", text: event.text },
        });
        return;
      case "tool":
        await this.emitRuntimeEvent({
          type: "activity",
          activity: {
            type: "tool",
            toolName: event.name,
            outcome: event.failed ? "failed" : "succeeded",
            presentation: {
              action: event.failed ? "failed" : "completed",
              subject: event.subject,
              subjectWrap: "word",
              details: [],
              metadata: [],
            },
          },
        });
        return;
      default:
        await this.onProviderEvent(event);
    }
  }
}
