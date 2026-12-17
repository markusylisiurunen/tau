import type { AgentState } from "../agent/agent_runtime.js";
import type { Availability } from "../agent/capabilities.js";
import type { AgentsPackageOptions } from "../code_mode/agents.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { HistoryRecordSink } from "../history/recorder.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { CoreDeps } from "../runtime/deps.js";
import type { AgentJobRegistry } from "../tools/agent_jobs.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import type { AgentSupervisor } from "./agent_supervisor.js";
import { type AntigravityRestore, AntigravityRuntime } from "./antigravity_runtime.js";
import { type ClaudeCodeRestore, ClaudeCodeRuntime } from "./claude_code_runtime.js";
import type { SubagentRuntimeEvent } from "./events.js";
import { NativeSubagentRuntime } from "./native_subagent_runtime.js";
import type { TraceAnswers, TraceRequest } from "./trace.js";
import type {
  AntigravitySubagentConfig,
  ClaudeCodeSubagentConfig,
  NativeSubagentConfig,
  SubagentRunFailure,
  SubagentStateSnapshot,
} from "./types.js";

export type SubagentRuntimeOutcome =
  | { status: "succeeded"; response: string }
  | { status: "failed"; failure: Exclude<SubagentRunFailure, { kind: "interrupted" }> }
  | { status: "interrupted" };

export type SubagentRuntimeSettlement = {
  outcome: SubagentRuntimeOutcome;
  unconsumed: string[];
};

export interface SubagentRuntime {
  /** Answers from the worker's conversation, which is the only record of what it did. */
  readTrace<R extends TraceRequest>(
    request: R,
    signal?: AbortSignal,
  ): Promise<TraceAnswers[R["type"]]>;
  readonly model: SubagentStateSnapshot["model"];
  readonly contextWindow: number;
  readonly pendingSteering: number;
  // Settlement includes event delivery and all steering deliveries, even after failure.
  submit(prompt: string): Promise<SubagentRuntimeSettlement>;
  steer(prompt: string): void;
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
  openHistory?: () => HistoryRecordSink;
  mcp: McpManager;
  personaId?: string;
  deps: CoreDeps;
  onEvent: (event: SubagentRuntimeEvent) => Promise<void>;
};

/** A reopened worker continues from its saved conversation. */
export type SubagentLaunch =
  | { kind: "native"; config: NativeSubagentConfig; restored?: AgentState }
  | { kind: "claude-code"; config: ClaudeCodeSubagentConfig; restored?: ClaudeCodeRestore }
  | { kind: "antigravity"; config: AntigravitySubagentConfig; restored?: AntigravityRestore };

export function createSubagentRuntime(
  launch: SubagentLaunch,
  options: SubagentRuntimeOptions,
): SubagentRuntime {
  if (launch.kind === "native") {
    return new NativeSubagentRuntime(launch.config, options, launch.restored);
  }
  if (launch.kind === "antigravity") {
    return new AntigravityRuntime({
      config: launch.config,
      restored: launch.restored,
      history: options.openHistory?.(),
      backend: options.backend,
      onEvent: options.onEvent,
      now: () => options.deps.clock.now(),
    });
  }
  return new ClaudeCodeRuntime({
    config: launch.config,
    restored: launch.restored,
    history: options.openHistory?.(),
    backend: options.backend,
    onEvent: options.onEvent,
    now: () => options.deps.clock.now(),
  });
}
