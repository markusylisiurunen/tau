import type { EnvironmentBackend } from "../core/tools/execution_backend.js";
import type {
  SessionProtocolExecutionEnvironmentInput,
  SessionProtocolExecutionEnvironmentSnapshot,
  SessionProtocolLocalExecutionEnvironmentSnapshot,
} from "../protocol/session_protocol.js";
import type { ExecutionEnvironmentResolver } from "./execution_environment.js";
import type { PreparedLocalSession } from "./prepare_local_session.js";
import { ToolBackendExecutionEnvironment } from "./tool_backend_execution_environment.js";

export class LocalExecutionEnvironment extends ToolBackendExecutionEnvironment<SessionProtocolLocalExecutionEnvironmentSnapshot> {
  readonly kind = "local" as const;

  private initial?: PreparedLocalSession;

  constructor(options: {
    initial?: PreparedLocalSession;
    cwd: string;
    home: string;
    env?: Record<string, string>;
    backend: EnvironmentBackend;
  }) {
    super({
      snapshot: {
        kind: "local",
        cwd: options.cwd,
        home: options.home,
        ...(options.env && Object.keys(options.env).length > 0 ? { env: options.env } : {}),
      },
      backend: options.backend,
      env: options.env,
    });
    const { initial } = options;
    if (initial && initial.cwd === this.cwd && initial.home === this.home && !options.env) {
      this.initial = initial;
    }
  }

  protected override async inspectFiles(includeAgentContext: boolean) {
    const initial = this.initial;
    this.initial = undefined;
    return initial?.includeAgentContext === includeAgentContext
      ? initial.files
      : super.inspectFiles(includeAgentContext);
  }
}

export type LocalExecutionEnvironmentResolverOptions = {
  home: string;
  toolBackend: EnvironmentBackend;
  initial?: PreparedLocalSession;
};

export class LocalExecutionEnvironmentResolver implements ExecutionEnvironmentResolver {
  private initial?: PreparedLocalSession;
  private readonly home: string;
  private readonly toolBackend: EnvironmentBackend;

  constructor(options: LocalExecutionEnvironmentResolverOptions) {
    this.initial = options.initial;
    this.home = options.home;
    this.toolBackend = options.toolBackend;
  }

  async resolve(input: SessionProtocolExecutionEnvironmentInput) {
    if (input.kind !== "local") {
      throw new Error(`unsupported execution environment kind '${input.kind}'`);
    }
    const initial = this.initial;
    this.initial = undefined;
    return new LocalExecutionEnvironment({
      cwd: input.cwd,
      home: this.home,
      env: input.env,
      backend: this.toolBackend,
      initial,
    });
  }

  canRestore(snapshot: SessionProtocolExecutionEnvironmentSnapshot): boolean {
    return snapshot.kind === "local";
  }

  async restore(snapshot: SessionProtocolExecutionEnvironmentSnapshot) {
    if (snapshot.kind !== "local") {
      throw new Error(`unsupported execution environment kind '${snapshot.kind}'`);
    }
    return new LocalExecutionEnvironment({ ...snapshot, backend: this.toolBackend });
  }
}
