import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SESSION_PROTOCOL_MAX_EXEC_CAPTURE_BYTES } from "../../protocol/session_protocol.js";
import type { CoreDeps } from "../runtime/deps.js";
import { sanitizeEnvironment } from "../utils/sanitize_env.js";
import { spawnWithCapture } from "../utils/spawn_capture.js";
import { formatBytes } from "../utils/truncate.js";
import { readFileChunk, stageFile } from "./file_chunks.js";

export const DEFAULT_COMMAND_CAPTURE_BYTES = 1024 * 1024;
export const MAX_COMMAND_CAPTURE_BYTES = SESSION_PROTOCOL_MAX_EXEC_CAPTURE_BYTES;

const COMMAND_KILL_GRACE_MS = 2_000;

export type BashExecutionResult = {
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  closeSignal: string | null;
};

export type BashExecutionOptions = {
  onStarted?: () => void;
  onOutput?: (chunk: Buffer) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd?: string;
  env?: Record<string, string>;
  maxCaptureBytes?: number;
  terminateOnCaptureLimit?: boolean;
  args?: string[];
  stdin?: Buffer;
};

export type ReadFileResult = {
  path: string;
  content: string;
};

export type ReadFileBinaryResult = {
  path: string;
  content: Buffer;
  bytes: number;
};

export type WriteFileResult = {
  path: string;
  bytes: number;
  lines: number;
};

export type WriteFileBinaryResult = {
  path: string;
  bytes: number;
};

export type ListDirEntry = {
  name: string;
  isDirectory: boolean;
  isSymlink: boolean;
};

export type ListDirResult = {
  path: string;
  entries: ListDirEntry[];
};

export class ToolExecutionBackendError extends Error {
  constructor(
    readonly code: "not-found" | "too-large" | "no-response",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ToolExecutionBackendError";
  }
}

/** The error every backend throws when a read exceeds its `maxBytes`. */
export function fileTooLargeError(maxBytes: number, bytes: number): ToolExecutionBackendError {
  return new ToolExecutionBackendError(
    "too-large",
    `file exceeds maximum size of ${formatBytes(maxBytes)} (got ${formatBytes(bytes)}).`,
  );
}

export function isToolExecutionBackendError(
  error: unknown,
  code: ToolExecutionBackendError["code"],
): error is ToolExecutionBackendError {
  return error instanceof ToolExecutionBackendError && error.code === code;
}

export function normalizeToolExecutionBackendError(error: unknown): unknown {
  if (error instanceof ToolExecutionBackendError) {
    return error;
  }
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
    const message = error instanceof Error ? error.message : String(error);
    return new ToolExecutionBackendError("not-found", message, { cause: error });
  }
  return error;
}

export const BASH_ENVIRONMENT_OVERRIDES = {
  NO_COLOR: "1",
  FORCE_COLOR: "0",
  TERM: "dumb",
  PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  GIT_PAGER: "cat",
  GIT_ASKPASS: "true",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
} as const;

const BASH_ENVIRONMENT_EXPORTS = Object.entries(BASH_ENVIRONMENT_OVERRIDES)
  .map(([key, value]) => `export ${key}='${value.replaceAll("'", "'\\''")}'`)
  .join("\n");

export function applyBashCommand(command: string): string {
  return `${BASH_ENVIRONMENT_EXPORTS}\n${command}`;
}

export function applyCommandEnvironment(
  argv: string[],
  env: Record<string, string | undefined> | undefined,
): string[] {
  const assignments = Object.entries(env ?? {}).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}=${value}`],
  );
  return assignments.length > 0 ? ["env", ...assignments, ...argv] : argv;
}

export function applyBashEnvironment(
  env: Record<string, string> | undefined,
): Record<string, string> {
  return { ...env, ...BASH_ENVIRONMENT_OVERRIDES };
}

export interface ToolExecutionBackend {
  dispose(): Promise<void>;
  runBash(command: string, options?: BashExecutionOptions): Promise<BashExecutionResult>;
  runNodeScript(
    script: string,
    args?: string[],
    options?: BashExecutionOptions,
  ): Promise<BashExecutionResult>;
  readFileChunk: typeof readFileChunk;
  stageFile: typeof stageFile;
  readFile(path: string): Promise<ReadFileResult>;
  readFileBinary(path: string, options?: { maxBytes?: number }): Promise<ReadFileBinaryResult>;
  writeFile(path: string, content: string): Promise<WriteFileResult>;
  writeFileBinary(path: string, content: Buffer): Promise<WriteFileBinaryResult>;
  listDir(path: string): Promise<ListDirResult>;
}

// Only target backends can run trusted helpers with their own Node runtime, without a login shell.
export interface EnvironmentBackend extends ToolExecutionBackend {
  runNodeHelper: ToolExecutionBackend["runNodeScript"];
}

type LocalBackendDeps = Pick<CoreDeps, "spawn" | "env">;

export function createLocalToolExecutionBackend(
  deps?: Partial<LocalBackendDeps>,
): EnvironmentBackend {
  const envProvider = deps?.env?.env ?? (() => process.env);
  const cwdProvider = deps?.env?.cwd ?? (() => process.cwd());
  const spawnCapture = deps?.spawn ?? spawnWithCapture;
  const resolvePath = (path: string): string => resolve(cwdProvider(), path);
  const resolveCwd = (cwd?: string): string => (cwd ? resolve(cwdProvider(), cwd) : cwdProvider());
  const resolveEnvironment = (env?: Record<string, string>): NodeJS.ProcessEnv => ({
    ...sanitizeEnvironment(envProvider()),
    ...env,
  });

  const run = async (command: string, args: string[], options: BashExecutionOptions) => {
    const effectiveTimeoutMs =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : undefined;
    const result = await spawnCapture(command, args, {
      stdio: options.stdin === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      env: resolveEnvironment(applyBashEnvironment(options.env)),
      detached: true,
      killProcessGroup: true,
      cwd: resolveCwd(options.cwd),
      onStarted: options.onStarted,
      onOutput: options.onOutput,
      signal: options.signal,
      timeoutMs: effectiveTimeoutMs,
      maxCaptureBytes: options.maxCaptureBytes ?? DEFAULT_COMMAND_CAPTURE_BYTES,
      maxCaptureMode: options.terminateOnCaptureLimit ? "terminate" : "ignore",
      maxCaptureStrategy: options.terminateOnCaptureLimit ? "head" : "tail",
      captureOutput: "combined-and-split",
      killGraceMs: COMMAND_KILL_GRACE_MS,
      ...(options.stdin !== undefined ? { input: options.stdin } : {}),
    });

    return {
      output: result.output ?? "",
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      truncated: result.captureLimitExceeded,
      timedOut: result.timedOut,
      aborted: result.aborted,
      closeSignal: result.closeSignal,
    };
  };

  const runBash: ToolExecutionBackend["runBash"] = (command, options = {}) =>
    run("bash", ["-lc", applyBashCommand(command), ...(options.args ?? [])], options);
  const runNodeScript: ToolExecutionBackend["runNodeScript"] = (script, args = [], options = {}) =>
    runBash('exec "$0" "$@"', {
      ...options,
      args: ["node", "-e", script, ...args],
    });

  return {
    async dispose() {},

    runBash,
    runNodeScript,
    runNodeHelper: (script, args = [], options = {}) =>
      run(process.execPath, ["-e", script, ...args], options),

    readFileChunk: (path, options) => readFileChunk(resolvePath(path), options),
    stageFile: (path, operation) => stageFile(resolvePath(path), operation),
    async readFile(path) {
      const resolvedPath = resolvePath(path);
      const content = readFileSync(resolvedPath, "utf-8");
      return { path: resolvedPath, content };
    },

    async readFileBinary(path, options = {}) {
      const resolvedPath = resolvePath(path);
      try {
        const stats = statSync(resolvedPath);
        if (!stats.isFile()) {
          throw new Error("path is not a file.");
        }
        const maxBytes = options.maxBytes;
        if (maxBytes !== undefined && stats.size > maxBytes) {
          throw fileTooLargeError(maxBytes, stats.size);
        }
        const content = readFileSync(resolvedPath);
        // The file can grow between stat and read.
        if (maxBytes !== undefined && content.byteLength > maxBytes) {
          throw fileTooLargeError(maxBytes, content.byteLength);
        }
        return { path: resolvedPath, content, bytes: content.byteLength };
      } catch (error) {
        throw normalizeToolExecutionBackendError(error);
      }
    },

    async writeFile(path, content) {
      const resolvedPath = resolvePath(path);
      const dir = dirname(resolvedPath);
      if (dir && dir !== ".") {
        mkdirSync(dir, { recursive: true });
      }

      writeFileSync(resolvedPath, content, "utf-8");

      const bytes = Buffer.byteLength(content, "utf-8");
      const lines = content.split("\n").length;
      return { path: resolvedPath, bytes, lines };
    },

    async writeFileBinary(path, content) {
      const resolvedPath = resolvePath(path);
      const dir = dirname(resolvedPath);
      if (dir && dir !== ".") {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(resolvedPath, content);
      return { path: resolvedPath, bytes: content.byteLength };
    },

    async listDir(path) {
      const resolvedPath = resolvePath(path);
      const dirents = readdirSync(resolvedPath, { withFileTypes: true });
      const entries = dirents.map((d) => ({
        name: d.name,
        isDirectory: d.isDirectory(),
        isSymlink: d.isSymbolicLink(),
      }));
      return { path: resolvedPath, entries };
    },
  };
}

export function scopeToolExecutionBackend(
  backend: ToolExecutionBackend,
  workingDirectory: string,
  env?: Record<string, string>,
): ToolExecutionBackend {
  const resolvePath = (path: string): string => resolve(workingDirectory, path);
  const resolveCwd = (cwd?: string): string =>
    cwd ? resolve(workingDirectory, cwd) : workingDirectory;
  const mergeEnvironment = (
    overrides?: Record<string, string>,
  ): { env?: Record<string, string> } => {
    const merged = {
      ...env,
      ...overrides,
      ...(env?.HOME !== undefined ? { HOME: env.HOME } : {}),
    };
    return Object.keys(merged).length > 0 ? { env: merged } : {};
  };

  return {
    dispose() {
      return backend.dispose();
    },
    runBash(command, options = {}) {
      return backend.runBash(command, {
        ...options,
        cwd: resolveCwd(options.cwd),
        ...mergeEnvironment(options.env),
      });
    },
    runNodeScript(script, args = [], options = {}) {
      return backend.runNodeScript(script, args, {
        ...options,
        cwd: resolveCwd(options.cwd),
        ...mergeEnvironment(options.env),
      });
    },
    readFileChunk: (path, options) => backend.readFileChunk(resolvePath(path), options),
    stageFile: (path, operation) => backend.stageFile(resolvePath(path), operation),
    readFile(path) {
      return backend.readFile(resolvePath(path));
    },
    readFileBinary(path, options) {
      return backend.readFileBinary(resolvePath(path), options);
    },
    writeFile(path, content) {
      return backend.writeFile(resolvePath(path), content);
    },
    writeFileBinary(path, content) {
      return backend.writeFileBinary(resolvePath(path), content);
    },
    listDir(path) {
      return backend.listDir(resolvePath(path));
    },
  };
}
