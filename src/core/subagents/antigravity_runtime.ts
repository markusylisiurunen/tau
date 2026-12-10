import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { HistoryRecordSink } from "../history/recorder.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { getUsageTotals } from "../usage/logs.js";
import {
  type AntigravityEvent,
  type AntigravityResult,
  type AntigravityTokenUsage,
  antigravityEventSchema,
  antigravityInputSchema,
  antigravityReadInputSchema,
} from "./antigravity_protocol.js";
import { AgentRequestError, runtimeFailure } from "./errors.js";
import type { SubagentRuntimeEvent } from "./events.js";
import type {
  SubagentRuntime,
  SubagentRuntimeOutcome,
  SubagentRuntimeSettlement,
} from "./runtime.js";
import { answerTraceRequest, type TraceAnswers, type TraceRequest } from "./trace.js";
import type { AntigravitySubagentConfig } from "./types.js";

const MAX_EVENT_BYTES = 8 * 1024 * 1024;
const EVENT_PREFIX = "tau-antigravity:";

// The bundle is shipped with Tau, not read from the agent's workspace. Sending it
// over stdin keeps the runner available on remote environments without installing it
// there or putting a large script in the process argument list.
const RUNNER_BOOTSTRAP = `
(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { source, entry, input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const fs = require("node:fs");
  const directory = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "tau-agy-"));
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  process.once("exit", cleanup);
  process.once("SIGTERM", () => process.exit(143));
  const emit = (event) => process.stdout.write(${JSON.stringify(EVENT_PREFIX)} + JSON.stringify(event) + "\\n");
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
})().catch(() => { process.stderr.write("failed to start Antigravity runner\\n"); process.exitCode = 1; });
`;

/** What a reopened worker needs to resume its Antigravity session and keep counting usage. */
export type AntigravityRestore = {
  sessionId: string;
  usage: AntigravityTokenUsage;
  contextTokens: number;
  contextSize: number;
};

function runnerSource(): string {
  return readFileSync(new URL("./antigravity_runner.mjs", import.meta.url), "utf8");
}

export class AntigravityRuntime implements SubagentRuntime {
  private pending: { prompt: string }[] = [];
  private steeringDelivery = Promise.resolve();
  private deliveryFailure?: Error;
  private interrupted = false;
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private contextTokens = 0;
  private contextSize = 0;
  private controller?: AbortController;
  private sessionId?: string;
  private disposed = false;
  private controlPath?: string;

  constructor(
    private readonly options: {
      config: AntigravitySubagentConfig;
      restored?: AntigravityRestore;
      backend: ToolExecutionBackend;
      onEvent: (event: SubagentRuntimeEvent) => Promise<void>;
      now: () => number;
      history?: HistoryRecordSink;
    },
  ) {
    if (options.restored) {
      const { sessionId, usage, contextTokens, contextSize } = options.restored;
      this.sessionId = sessionId;
      this.usage = { ...usage };
      this.contextTokens = contextTokens;
      this.contextSize = contextSize;
    }
  }

  async readTrace<R extends TraceRequest>(
    request: R,
    signal?: AbortSignal,
  ): Promise<TraceAnswers[R["type"]]> {
    if (!this.sessionId) return answerTraceRequest([], request);
    const input = antigravityReadInputSchema.parse({
      cwd: this.options.config.workingDirectory,
      sessionId: this.sessionId,
      request,
    });
    let reply: Extract<AntigravityEvent, { type: "trace_answer" | "trace_error" }> | undefined;
    let error: string | undefined;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    const accept = (line: string) => {
      if (!line.startsWith(EVENT_PREFIX)) return;
      const event = antigravityEventSchema.parse(JSON.parse(line.slice(EVENT_PREFIX.length)));
      if (event.type === "trace_answer" || event.type === "trace_error") reply = event;
      else if (event.type === "error") error = event.message;
    };
    const result = await this.options.backend.runNodeScript(RUNNER_BOOTSTRAP, [], {
      cwd: this.options.config.workingDirectory,
      stdin: Buffer.from(
        JSON.stringify({ source: runnerSource(), entry: "readAntigravityConversation", input }),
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
              throw new Error("Antigravity event exceeds the output limit");
            accept(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
      },
    });
    signal?.throwIfAborted();
    if (error) throw new Error(error);
    if (result.exitCode !== 0 || result.timedOut || result.aborted || !reply)
      throw new Error(`Antigravity conversation could not be read. ${result.stderr.slice(-2048)}`);
    if (reply.type === "trace_error") throw new AgentRequestError(reply.code, reply.message);
    return reply.answer as TraceAnswers[R["type"]];
  }

  private async deliverInput(message: string): Promise<boolean> {
    if (!this.controlPath || !this.controller || this.controller.signal.aborted) return false;
    const result = await this.options.backend.runNodeScript(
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
        "Antigravity steering delivery could not be confirmed; the message was not retried.",
      );
    return result.stdout.trim() === "accepted";
  }

  get model() {
    const { model, effort } = this.options.config;
    return { provider: model.provider, id: model.id, reasoning: effort };
  }

  get contextWindow(): number {
    return 0;
  }

  get pendingSteering(): number {
    return this.pending.length;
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
        completion.status === "interrupted"
          ? { status: "interrupted" }
          : completion.result.failed
            ? {
                status: "failed",
                failure: {
                  kind: "provider-error",
                  message: completion.result.response,
                  stopReason: "error",
                },
              }
            : { status: "succeeded", response: completion.result.response };
    } catch (error) {
      outcome = runtimeFailure(error);
    } finally {
      try {
        await this.steeringDelivery;
      } catch (error) {
        this.deliveryFailure = error instanceof Error ? error : new Error(String(error));
      }
      this.steeringDelivery = Promise.resolve();
      await this.options.history?.({ type: "endTurn" });
    }
    if (this.deliveryFailure) outcome = runtimeFailure(this.deliveryFailure);
    const unconsumed = this.interrupted ? [] : this.pending.map((input) => input.prompt);
    this.pending = [];
    return { outcome: this.interrupted ? { status: "interrupted" } : outcome, unconsumed };
  }

  private async run(
    prompt: string,
  ): Promise<{ status: "interrupted" } | { status: "completed"; result: AntigravityResult }> {
    if (this.disposed) throw new Error("Antigravity subagent is disposed");
    if (this.controller) throw new Error("Antigravity subagent is already running");
    const config = this.options.config;
    const input = antigravityInputSchema.parse({
      prompt,
      cwd: config.workingDirectory,
      model: config.model.id,
      effort: config.effort,
      relay: config.relay,
      sessionId: this.sessionId,
    });
    const controller = new AbortController();
    this.controller = controller;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    let events = Promise.resolve();
    let queuedEventBytes = 0;
    let failure: Error | undefined;
    let recordingFailed = false;
    let finalResult: AntigravityResult | undefined;
    const accept = (line: string) => {
      if (!line.startsWith(EVENT_PREFIX)) return;
      const bytes = Buffer.byteLength(line);
      if (bytes + queuedEventBytes > 32 * 1024 * 1024)
        throw new Error("Antigravity event backlog exceeds the limit");
      const event = antigravityEventSchema.parse(JSON.parse(line.slice(EVENT_PREFIX.length)));
      if (event.type === "control") this.controlPath = event.path;
      if (event.type === "result") finalResult = event;
      queuedEventBytes += bytes;
      events = events
        .then(async () => {
          try {
            if (!recordingFailed) await this.recordEvent(event);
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
            throw new Error("Antigravity event exceeds the output limit");
          accept(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
        if (Buffer.byteLength(buffer) > MAX_EVENT_BYTES)
          throw new Error("Antigravity event exceeds the output limit");
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        controller.abort();
      }
    };
    let completed = false;
    try {
      const result = await this.options.backend.runNodeScript(RUNNER_BOOTSTRAP, [], {
        cwd: config.workingDirectory,
        stdin: Buffer.from(
          JSON.stringify({ source: runnerSource(), entry: "runAntigravity", input }),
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
          `Antigravity process failed (exit ${result.exitCode ?? result.closeSignal ?? "unknown"}). ${result.stderr.slice(-2048)}`,
        );
      }
      if (buffer.trim() || decoder.end())
        throw new Error("Antigravity stream ended with an incomplete event");
      if (!finalResult) throw new Error("Antigravity completed without a result");
      completed = true;
      return { status: "completed", result: finalResult };
    } finally {
      if (!completed) controller.abort();
      await events;
      this.controller = undefined;
      this.controlPath = undefined;
    }
  }

  private async recordEvent(event: AntigravityEvent): Promise<void> {
    if (event.type === "session" && this.sessionId !== event.id) {
      this.sessionId = event.id;
      await this.options.onEvent({ type: "antigravity_session", id: event.id });
    }
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "history") {
      const history = event.event;
      if (history.type === "message")
        await this.options.history?.({
          ...history,
          entry: { ...history.entry, timestamp: this.options.now() },
        });
      else if (history.type === "toolResult")
        await this.options.history?.({ ...history, timestamp: this.options.now() });
      else await this.options.history?.(history);
    }
    if (event.type === "control") this.deliverSteering();
    if (event.type === "unconsumed_input" && !this.interrupted)
      this.pending.push({ prompt: event.message });
    if (event.type === "usage") {
      const usage = getUsageTotals(event.usage);
      this.usage = {
        input: this.usage.input + usage.input,
        output: this.usage.output + usage.output,
        cacheRead: this.usage.cacheRead + usage.cacheRead,
        cacheWrite: this.usage.cacheWrite + usage.cacheWrite,
      };
      this.contextTokens = event.contextWindowUsageTokens;
      if (event.contextWindow > 0) this.contextSize = event.contextWindow;
      await this.options.onEvent({
        type: "usage",
        entry: {
          timestamp: this.options.now(),
          provider: this.model.provider,
          model: this.model.id,
          api: "antigravity-acp",
          reasoningEffort: this.model.reasoning,
          usage,
          cost: { total: 0 },
        },
        contextTokens: this.contextTokens,
        contextWindow: this.contextSize,
      });
    } else if (event.type === "result") {
      if (
        event.contextWindowUsageTokens !== this.contextTokens ||
        (event.contextWindow > 0 && event.contextWindow !== this.contextSize)
      ) {
        this.contextTokens = event.contextWindowUsageTokens;
        if (event.contextWindow > 0) this.contextSize = event.contextWindow;
        await this.options.onEvent({
          type: "usage",
          entry: {
            timestamp: this.options.now(),
            provider: this.model.provider,
            model: this.model.id,
            api: "antigravity-acp",
            reasoningEffort: this.model.reasoning,
            usage: getUsageTotals({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
            cost: { total: 0 },
          },
          contextTokens: this.contextTokens,
          contextWindow: this.contextSize,
        });
      }
    } else if (event.type === "assistant") {
      await this.options.onEvent({
        type: "activity",
        activity: { type: "assistant", text: event.text },
      });
    } else if (event.type === "tool") {
      await this.options.onEvent({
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
    }
  }
}
