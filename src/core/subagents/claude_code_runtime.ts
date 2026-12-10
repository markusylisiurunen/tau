import { readFileSync } from "node:fs";
import type { HistoryRecordSink } from "../history/recorder.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { getUsageTotals } from "../usage/logs.js";
import {
  type ClaudeCodeEvent,
  type ClaudeCodeResult,
  type ClaudeCodeTokenUsage,
  claudeCodeEventSchema,
  claudeCodeInputSchema,
  claudeCodeReadInputSchema,
} from "./claude_code_protocol.js";
import type { SubagentRuntimeEvent } from "./events.js";
import { ExternalSubagentRuntime, forwardExternalHistory } from "./external_subagent_runtime.js";
import type { SubagentRuntime, SubagentRuntimeSettlement } from "./runtime.js";
import type { TraceAnswers, TraceRequest } from "./trace.js";
import type { ClaudeCodeSubagentConfig } from "./types.js";

/** What a reopened worker needs to resume its Claude Code session and keep counting usage. */
export type ClaudeCodeRestore = {
  sessionId: string;
  usage: ClaudeCodeTokenUsage;
  cost: number;
  contextTokens: number;
  contextSize: number;
};

function runnerSource(): string {
  return readFileSync(new URL("./claude_code_runner.mjs", import.meta.url), "utf8");
}

export class ClaudeCodeRuntime implements SubagentRuntime {
  private readonly runner: ExternalSubagentRuntime<ClaudeCodeEvent, ClaudeCodeResult>;
  private readonly messageUsage = new Map<string, ClaudeCodeTokenUsage | null>();
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private cost = 0;
  private contextTokens = 0;
  private contextSize = 0;
  private sessionId?: string;

  constructor(
    private readonly options: {
      config: ClaudeCodeSubagentConfig;
      restored?: ClaudeCodeRestore;
      backend: ToolExecutionBackend;
      onEvent: (event: SubagentRuntimeEvent) => Promise<void>;
      now: () => number;
      history?: HistoryRecordSink;
    },
  ) {
    if (options.restored) {
      const { sessionId, usage, cost, contextTokens, contextSize } = options.restored;
      this.sessionId = sessionId;
      this.usage = { ...usage };
      this.cost = cost;
      this.contextTokens = contextTokens;
      this.contextSize = contextSize;
    }
    const { model, effort, workingDirectory, relay } = options.config;
    this.runner = new ExternalSubagentRuntime({
      label: "Claude Code",
      eventPrefix: "tau-claude-code:",
      tmpPrefix: "tau-claude-",
      runEntry: "runClaudeCode",
      readEntry: "readClaudeCodeConversation",
      cwd: workingDirectory,
      model: { provider: model.provider, id: model.id, reasoning: effort },
      backend: options.backend,
      history: options.history,
      runnerSource,
      parseEvent: (raw) => claudeCodeEventSchema.parse(raw),
      buildRunInput: (prompt) =>
        claudeCodeInputSchema.parse({
          prompt,
          cwd: workingDirectory,
          model: model.id,
          effort,
          relay,
          sessionId: this.sessionId,
        }),
      buildReadInput: (request) =>
        this.sessionId
          ? claudeCodeReadInputSchema.parse({
              cwd: workingDirectory,
              sessionId: this.sessionId,
              request,
            })
          : undefined,
      isResult: (event): event is ClaudeCodeResult => event.type === "result",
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

  private async recordEvent(event: ClaudeCodeEvent): Promise<void> {
    if (event.type === "session" && this.sessionId !== event.id) {
      this.sessionId = event.id;
      await this.options.onEvent({ type: "claude_code_session", id: event.id });
    }
    if (event.type === "history") {
      await forwardExternalHistory(this.options.history, event.event, this.options.now);
    }
    if (event.type === "usage" || event.type === "result") {
      let reported = event.usage;
      if (event.type === "usage") {
        const previous = this.messageUsage.get(event.messageId);
        // Final result totals already cover these messages, including resumed replays.
        if (previous === null) return;
        const current = {
          input: Math.max(previous?.input ?? 0, event.usage.input),
          output: Math.max(previous?.output ?? 0, event.usage.output),
          cacheRead: Math.max(previous?.cacheRead ?? 0, event.usage.cacheRead),
          cacheWrite: Math.max(previous?.cacheWrite ?? 0, event.usage.cacheWrite),
        };
        this.messageUsage.set(event.messageId, current);
        reported = {
          input: this.usage.input + current.input - (previous?.input ?? 0),
          output: this.usage.output + current.output - (previous?.output ?? 0),
          cacheRead: this.usage.cacheRead + current.cacheRead - (previous?.cacheRead ?? 0),
          cacheWrite: this.usage.cacheWrite + current.cacheWrite - (previous?.cacheWrite ?? 0),
        };
        if (getUsageTotals(current).total === getUsageTotals(previous).total) return;
        this.contextTokens = getUsageTotals(current).total;
      } else {
        for (const messageId of this.messageUsage.keys()) {
          this.messageUsage.set(messageId, null);
        }
        this.contextTokens = event.usage.contextWindowUsageTokens;
        this.contextSize = event.usage.contextWindow;
      }
      // SDK totals include the history restored on resume. Record only the delta,
      // and replace (rather than sum) the current context-window measurement.
      const usage = getUsageTotals({
        input: Math.max(0, reported.input - this.usage.input),
        output: Math.max(0, reported.output - this.usage.output),
        cacheRead: Math.max(0, reported.cacheRead - this.usage.cacheRead),
        cacheWrite: Math.max(0, reported.cacheWrite - this.usage.cacheWrite),
      });
      const cost = event.type === "result" ? Math.max(0, event.cost - this.cost) : 0;
      // Startup failures can report zero totals even for a resumed session.
      this.cost += cost;
      this.usage = {
        ...this.usage,
        input: this.usage.input + usage.input,
        output: this.usage.output + usage.output,
        cacheRead: this.usage.cacheRead + usage.cacheRead,
        cacheWrite: this.usage.cacheWrite + usage.cacheWrite,
      };
      await this.options.onEvent({
        type: "usage",
        entry: {
          timestamp: this.options.now(),
          provider: this.model.provider,
          model: this.model.id,
          api: "claude-agent-sdk",
          reasoningEffort: this.model.reasoning,
          usage,
          cost: { total: cost },
        },
        contextTokens: this.contextTokens,
        contextWindow: this.contextSize,
      });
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
