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
import {
  type ExternalProviderEvent,
  ExternalSubagentRuntime,
} from "./external_subagent_runtime.js";
import type { ClaudeCodeSubagentConfig } from "./types.js";

/** What a reopened worker needs to resume its Claude Code session and keep counting usage. */
export type ClaudeCodeRestore = {
  sessionId: string;
  usage: ClaudeCodeTokenUsage;
  cost: number;
  contextSize: number;
};

function runnerSource(): string {
  return readFileSync(new URL("./claude_code_runner.mjs", import.meta.url), "utf8");
}

export class ClaudeCodeRuntime extends ExternalSubagentRuntime<
  ExternalProviderEvent<ClaudeCodeEvent>,
  ClaudeCodeResult
> {
  private readonly messageUsage = new Map<string, ClaudeCodeTokenUsage | null>();
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private cost = 0;
  private contextSize = 0;

  constructor(options: {
    config: ClaudeCodeSubagentConfig;
    restored?: ClaudeCodeRestore;
    backend: ToolExecutionBackend;
    onEvent: (event: SubagentRuntimeEvent) => Promise<void>;
    now: () => number;
    history?: HistoryRecordSink;
  }) {
    const { model, effort, workingDirectory, relay } = options.config;
    super({
      label: "Claude Code",
      eventPrefix: "tau-claude-code:",
      tmpPrefix: "tau-claude-",
      runEntry: "runClaudeCode",
      readEntry: "readClaudeCodeConversation",
      cwd: workingDirectory,
      model: { provider: model.provider, id: model.id, reasoning: effort },
      initialSessionId: options.restored?.sessionId,
      backend: options.backend,
      onRuntimeEvent: options.onEvent,
      now: options.now,
      history: options.history,
      runnerSource,
      parseEvent: (raw) => claudeCodeEventSchema.parse(raw),
      buildRunInput: (prompt, sessionId) =>
        claudeCodeInputSchema.parse({
          prompt,
          cwd: workingDirectory,
          model: model.id,
          effort,
          relay,
          sessionId,
        }),
      buildReadInput: (request, sessionId) =>
        claudeCodeReadInputSchema.parse({
          cwd: workingDirectory,
          sessionId,
          request,
        }),
      isResult: (event): event is ClaudeCodeResult => event.type === "result",
    });
    if (options.restored) {
      this.usage = { ...options.restored.usage };
      this.cost = options.restored.cost;
      this.contextSize = options.restored.contextSize;
    }
  }

  protected async onProviderEvent(event: ExternalProviderEvent<ClaudeCodeEvent>): Promise<void> {
    if (event.type !== "usage" && event.type !== "result") return;
    let reported = event.usage;
    let contextTokens: number;
    let contextWindow = this.contextSize;
    let message: { id: string; usage: ClaudeCodeTokenUsage } | undefined;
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
      message = { id: event.messageId, usage: current };
      reported = {
        input: this.usage.input + current.input - (previous?.input ?? 0),
        output: this.usage.output + current.output - (previous?.output ?? 0),
        cacheRead: this.usage.cacheRead + current.cacheRead - (previous?.cacheRead ?? 0),
        cacheWrite: this.usage.cacheWrite + current.cacheWrite - (previous?.cacheWrite ?? 0),
      };
      contextTokens = getUsageTotals(current).total;
      if (contextTokens === getUsageTotals(previous).total) return;
    } else {
      contextTokens = event.usage.contextWindowUsageTokens;
      contextWindow = event.usage.contextWindow;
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
    await this.emitRuntimeEvent({
      type: "usage",
      entry: {
        timestamp: this.now(),
        provider: this.model.provider,
        model: this.model.id,
        api: "claude-agent-sdk",
        reasoningEffort: this.model.reasoning,
        usage,
        cost: { total: cost },
      },
      contextTokens,
      contextWindow,
    });
    if (message) {
      this.messageUsage.set(message.id, message.usage);
    } else {
      for (const messageId of this.messageUsage.keys()) this.messageUsage.set(messageId, null);
    }
    this.contextSize = contextWindow;
    // Startup failures can report zero totals even for a resumed session.
    this.cost += cost;
    this.usage = {
      ...this.usage,
      input: this.usage.input + usage.input,
      output: this.usage.output + usage.output,
      cacheRead: this.usage.cacheRead + usage.cacheRead,
      cacheWrite: this.usage.cacheWrite + usage.cacheWrite,
    };
  }
}
