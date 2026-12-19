import { readFileSync } from "node:fs";
import type { HistoryRecordSink } from "../history/recorder.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import { getUsageTotals } from "../usage/logs.js";
import {
  type AntigravityEvent,
  type AntigravityResult,
  antigravityEventSchema,
  antigravityInputSchema,
  antigravityReadInputSchema,
} from "./antigravity_protocol.js";
import type { SubagentRuntimeEvent } from "./events.js";
import {
  type ExternalProviderEvent,
  ExternalSubagentRuntime,
} from "./external_subagent_runtime.js";
import type { AntigravitySubagentConfig } from "./types.js";

/** What a reopened worker needs to resume its Antigravity session and keep counting usage. */
export type AntigravityRestore = {
  sessionId: string;
  contextTokens: number;
  contextSize: number;
};

function runnerSource(): string {
  return readFileSync(new URL("./antigravity_runner.mjs", import.meta.url), "utf8");
}

export class AntigravityRuntime extends ExternalSubagentRuntime<
  ExternalProviderEvent<AntigravityEvent>,
  AntigravityResult
> {
  private contextTokens = 0;
  private contextSize = 0;

  constructor(options: {
    config: AntigravitySubagentConfig;
    restored?: AntigravityRestore;
    backend: ToolExecutionBackend;
    onEvent: (event: SubagentRuntimeEvent) => Promise<void>;
    now: () => number;
    history?: HistoryRecordSink;
  }) {
    const { model, effort, workingDirectory, relay } = options.config;
    super({
      label: "Antigravity",
      eventPrefix: "tau-antigravity:",
      tmpPrefix: "tau-agy-",
      runEntry: "runAntigravity",
      readEntry: "readAntigravityConversation",
      cwd: workingDirectory,
      model: { provider: model.provider, id: model.id, reasoning: effort },
      initialSessionId: options.restored?.sessionId,
      backend: options.backend,
      onRuntimeEvent: options.onEvent,
      now: options.now,
      history: options.history,
      runnerSource,
      parseEvent: (raw) => antigravityEventSchema.parse(raw),
      buildRunInput: (prompt, sessionId) =>
        antigravityInputSchema.parse({
          prompt,
          cwd: workingDirectory,
          model: model.id,
          effort,
          relay,
          sessionId,
        }),
      buildReadInput: (request, sessionId) =>
        antigravityReadInputSchema.parse({
          cwd: workingDirectory,
          sessionId,
          request,
        }),
      isResult: (event): event is AntigravityResult => event.type === "result",
    });
    if (options.restored) {
      this.contextTokens = options.restored.contextTokens;
      this.contextSize = options.restored.contextSize;
    }
  }

  protected async onProviderEvent(event: ExternalProviderEvent<AntigravityEvent>): Promise<void> {
    if (event.type !== "usage" && event.type !== "result") return;
    const contextTokens = event.contextWindowUsageTokens ?? this.contextTokens;
    const contextWindow = event.contextWindow || this.contextSize;
    if (
      event.type === "result" &&
      contextTokens === this.contextTokens &&
      contextWindow === this.contextSize
    )
      return;
    await this.emitRuntimeEvent({
      type: "usage",
      entry: {
        timestamp: this.now(),
        provider: this.model.provider,
        model: this.model.id,
        api: "antigravity-acp",
        reasoningEffort: this.model.reasoning,
        usage: getUsageTotals(event.type === "usage" ? event.usage : undefined),
        cost: { total: 0 },
      },
      contextTokens,
      contextWindow,
    });
    this.contextTokens = contextTokens;
    this.contextSize = contextWindow;
  }
}
