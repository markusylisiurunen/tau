import { loadRuntimeConfig, toSessionRuntimeConfig } from "../core/config/runtime.js";
import type { LoadedModelResolver } from "../core/models/catalog.js";
import {
  inspectSessionFiles,
  type RuntimePromptBootstrap,
  resolveRuntimePromptBootstrap,
} from "../core/runtime/runtime_bootstrap.js";
import {
  type EnvironmentBackend,
  scopeToolExecutionBackend,
  type ToolExecutionBackend,
} from "../core/tools/execution_backend.js";
import type { SessionProtocolExecutionEnvironmentSnapshot } from "../protocol/session_protocol.js";
import type {
  ExecutionEnvironment,
  ExecutionRuntimeContext,
  ResolveExecutionRuntimeContextOptions,
} from "./execution_environment.js";

type BackendExecutionSnapshot = SessionProtocolExecutionEnvironmentSnapshot & {
  cwd: string;
  home: string;
};

export class ToolBackendExecutionEnvironment<TSnapshot extends BackendExecutionSnapshot>
  implements ExecutionEnvironment
{
  readonly cwd: string;
  readonly home: string;
  private readonly environmentSnapshot: TSnapshot;
  private readonly backend: EnvironmentBackend;
  private readonly scopedBackend: ToolExecutionBackend;

  constructor(options: {
    snapshot: TSnapshot;
    backend: EnvironmentBackend;
    env?: Record<string, string>;
  }) {
    this.environmentSnapshot = options.snapshot;
    this.cwd = options.snapshot.cwd;
    this.home = options.snapshot.home;
    this.backend = options.backend;
    this.scopedBackend = scopeToolExecutionBackend(options.backend, this.cwd, {
      ...options.env,
      HOME: this.home,
    });
  }

  protected inspectFiles(includeAgentContext: boolean) {
    return inspectSessionFiles({
      backend: this.backend,
      cwd: this.cwd,
      home: this.home,
      includeAgentContext,
    });
  }

  async inspectSession(options: {
    includeAgentContext: boolean;
    modelResolver: LoadedModelResolver;
  }) {
    const { machine, promptBootstrap, configDeps } = await this.inspectFiles(
      options.includeAgentContext,
    );
    const runtime = await loadRuntimeConfig(this.cwd, configDeps, options.modelResolver);
    return { machine, promptBootstrap, runtime: toSessionRuntimeConfig(runtime) };
  }

  async resolveRuntimeContext(
    options: ResolveExecutionRuntimeContextOptions,
  ): Promise<ExecutionRuntimeContext> {
    const promptBootstrap: RuntimePromptBootstrap = await resolveRuntimePromptBootstrap({
      cwd: options.cwd,
      home: this.home,
      includeAgentContext: options.includeAgentContext,
      backend: this.backend,
    });

    return { promptBootstrap };
  }

  snapshot(): TSnapshot {
    return structuredClone(this.environmentSnapshot);
  }

  getToolExecutionBackend(): ToolExecutionBackend {
    return this.scopedBackend;
  }

  async dispose(): Promise<void> {
    await this.backend.dispose();
  }
}
