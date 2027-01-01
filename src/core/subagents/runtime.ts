import type { Availability } from "../agent/capabilities.js";
import type { AgentsPackageOptions } from "../code_mode/agents.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { HistoryRecordSink } from "../history/recorder.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { CoreDeps } from "../runtime/deps.js";
import type { TranscriptAnswers, TranscriptRequest } from "../session/transcript_query.js";
import type { AgentJobRegistry } from "../tools/agent_jobs.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import type { AgentSupervisor } from "./agent_supervisor.js";
import { AntigravityRuntime } from "./antigravity_runtime.js";
import { ClaudeCodeRuntime } from "./claude_code_runtime.js";
import type { SubagentRuntimeEvent } from "./events.js";
import { NativeSubagentRuntime } from "./native_subagent_runtime.js";
import type { SubagentRunFailure, SubagentRuntimeConfig, SubagentStateSnapshot } from "./types.js";

export type SubagentRuntimeOutcome =
  | { status: "succeeded" }
  | { status: "failed"; failure: Exclude<SubagentRunFailure, { kind: "interrupted" }> }
  | { status: "interrupted" };

export type SubagentRuntimeSettlement = {
  outcome: SubagentRuntimeOutcome;
  unconsumed: string[];
};

export interface SubagentRuntime {
  /** Answers from the worker's conversation, which is the only record of what it did. */
  readTranscript<R extends TranscriptRequest>(
    request: R,
    signal?: AbortSignal,
  ): Promise<TranscriptAnswers[R["type"]]>;
  readonly model: SubagentStateSnapshot["model"];
  readonly contextWindow: number;
  interrupt(): void;
  dispose(): void;
}

export type SubagentRuntimeOptions = {
  store: import("./state_store.js").SubagentStateStore;
  id: string;
  sessionIds: string[];
  supervisor: AgentSupervisor;
  /** Whether this worker may start workers of its own. */
  delegation: Availability;
  agents: AgentsPackageOptions;
  config: SessionRuntimeSettings;
  backend: ToolExecutionBackend;
  jobs: AgentJobRegistry;
  history: HistoryQuery;
  openHistory?: (sourceId?: string) => HistoryRecordSink;
  mcp: () => McpManager;
  deps: CoreDeps;
  onEvent: (event: SubagentRuntimeEvent) => Promise<void>;
};

export function createSubagentRuntime(
  config: SubagentRuntimeConfig,
  options: SubagentRuntimeOptions,
  saved?: SubagentStateSnapshot,
): NativeSubagentRuntime | ClaudeCodeRuntime | AntigravityRuntime {
  if (config.kind === "native") {
    if (saved && !options.store.read(saved.id))
      throw new Error("native conversation is unavailable");
    return new NativeSubagentRuntime(config, options);
  }
  const restored = saved ? externalConversation(saved) : undefined;
  const external = {
    restored,
    history: options.openHistory?.(),
    backend: options.backend,
    onEvent: options.onEvent,
    now: () => options.deps.clock.now(),
  };
  return config.kind === "claude-code"
    ? new ClaudeCodeRuntime({ config, ...external })
    : new AntigravityRuntime({ config, ...external });
}

function externalConversation(saved: SubagentStateSnapshot) {
  if (!saved.externalSessionId) throw new Error("external conversation is unavailable");
  const { input, output, cacheRead, cacheWrite, contextWindowUsageTokens, contextWindow } =
    saved.usage;
  return {
    sessionId: saved.externalSessionId,
    usage: { input, output, cacheRead, cacheWrite },
    cost: saved.costTotal,
    contextTokens: contextWindowUsageTokens,
    contextSize: contextWindow,
  };
}
