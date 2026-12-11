import { readFileSync } from "node:fs";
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
import type { SubagentRuntimeEvent } from "./events.js";
import { ExternalSubagentRuntime, forwardExternalHistory } from "./external_subagent_runtime.js";
import type { SubagentRuntime, SubagentRuntimeSettlement } from "./runtime.js";
import type { TraceAnswers, TraceRequest } from "./trace.js";
import type { AntigravitySubagentConfig } from "./types.js";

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
  private readonly runner: ExternalSubagentRuntime<AntigravityEvent, AntigravityResult>;
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private contextTokens = 0;
  private contextSize = 0;
  private sessionId?: string;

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
    const { model, effort, workingDirectory, relay } = options.config;
    this.runner = new ExternalSubagentRuntime({
      label: "Antigravity",
      eventPrefix: "tau-antigravity:",
      tmpPrefix: "tau-agy-",
      runEntry: "runAntigravity",
      readEntry: "readAntigravityConversation",
      cwd: workingDirectory,
      model: { provider: model.provider, id: model.id, reasoning: effort },
      backend: options.backend,
      history: options.history,
      runnerSource,
      parseEvent: (raw) => antigravityEventSchema.parse(raw),
      buildRunInput: (prompt) =>
        antigravityInputSchema.parse({
          prompt,
          cwd: workingDirectory,
          model: model.id,
          effort,
          relay,
          sessionId: this.sessionId,
        }),
      buildReadInput: (request) =>
        this.sessionId
          ? antigravityReadInputSchema.parse({
              cwd: workingDirectory,
              sessionId: this.sessionId,
              request,
            })
          : undefined,
      isResult: (event): event is AntigravityResult => event.type === "result",
      onEvent: (event) => this.recordEvent(event),
    });
  }

  get model() {
    return this.runner.model;
  }

  get contextWindow(): number {
    return this.runner.contextWindow;
  }

  get pendingSteering(): number {
    return this.runner.pendingSteering;
  }

  readTrace<R extends TraceRequest>(
    request: R,
    signal?: AbortSignal,
  ): Promise<TraceAnswers[R["type"]]> {
    return this.runner.readTrace(request, signal);
  }

  submit(prompt: string): Promise<SubagentRuntimeSettlement> {
    return this.runner.submit(prompt);
  }

  steer(prompt: string): void {
    this.runner.steer(prompt);
  }

  interrupt(): void {
    this.runner.interrupt();
  }

  dispose(): void {
    this.runner.dispose();
  }

  private async recordEvent(event: AntigravityEvent): Promise<void> {
    if (event.type === "session" && this.sessionId !== event.id) {
      this.sessionId = event.id;
      await this.options.onEvent({ type: "antigravity_session", id: event.id });
    }
    if (event.type === "history") {
      await forwardExternalHistory(this.options.history, event.event, this.options.now);
    }
    if (event.type === "usage") {
      const usage = getUsageTotals(event.usage);
      this.usage = {
        input: this.usage.input + usage.input,
        output: this.usage.output + usage.output,
        cacheRead: this.usage.cacheRead + usage.cacheRead,
        cacheWrite: this.usage.cacheWrite + usage.cacheWrite,
      };
      if (event.contextWindowUsageTokens !== undefined) {
        this.contextTokens = event.contextWindowUsageTokens;
      }
      if (event.contextWindow !== undefined && event.contextWindow > 0) {
        this.contextSize = event.contextWindow;
      }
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
      const nextContextTokens =
        event.contextWindowUsageTokens !== undefined
          ? event.contextWindowUsageTokens
          : this.contextTokens;
      const nextContextSize =
        event.contextWindow !== undefined && event.contextWindow > 0
          ? event.contextWindow
          : this.contextSize;
      if (nextContextTokens !== this.contextTokens || nextContextSize !== this.contextSize) {
        this.contextTokens = nextContextTokens;
        this.contextSize = nextContextSize;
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
