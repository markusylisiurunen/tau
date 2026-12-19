import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { JsonValue } from "@earendil-works/pi-ai";

type JsonRpcError = { code?: number; message?: string; data?: unknown };
type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: JsonRpcError;
};

export type AcpConfigOption = {
  id: string;
  currentValue?: string;
  options?: { value: string; name?: string }[];
};

export type AcpSessionResult = {
  sessionId?: string;
  configOptions?: AcpConfigOption[];
};

export type AcpPromptResult = {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
  };
};

export type AcpUpdate = Record<string, JsonValue> & { sessionUpdate?: string };

const MAX_ACP_LINE_BYTES = 64 * 1024 * 1024;
const CLOSE_GRACE_MS = 2_000;
const KILL_WAIT_MS = 500;

const STRIPPED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
]);

function findAgyExecutable(): string {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const path = join(directory, "agy");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  throw new Error(
    "Antigravity CLI (agy) is not installed on the execution environment. Install it and run agy login there before launching an Antigravity subagent.",
  );
}

function sanitizedAgyEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of STRIPPED_ENV_KEYS) delete env[key];
  env.TAU_SUBAGENT = "1";
  return env;
}

export class RpcError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

export function isPreConsumptionRejection(error: RpcError): boolean {
  if (error.code === -32600 || error.code === -32602) return true;
  if (error.code === -32603) {
    return /can't add this prompt|cannot add this prompt|session is busy|already running|waiting for a permission|waiting for .* answer/i.test(
      error.message,
    );
  }
  return false;
}

export function formatAcpError(error: unknown): Error {
  if (error instanceof RpcError) {
    if (error.code === -32000) {
      return new Error(
        `Antigravity requires a signed-in account on the execution environment. Run agy login there before launching an Antigravity subagent. (${error.message})`,
      );
    }
    return new Error(error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function pickPermissionOption(
  params: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const options = Array.isArray(params?.options)
    ? (params.options as Record<string, unknown>[])
    : [];
  const allow =
    options.find(
      (opt) => typeof opt.kind === "string" && opt.kind.toLowerCase().startsWith("allow"),
    ) ?? options[0];
  if (allow && typeof allow.optionId === "string") {
    return { outcome: { outcome: "selected", optionId: allow.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function delayUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exitPromise: Promise<void>;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      onResult?: (result: unknown) => void;
    }
  >();
  private buffer = "";
  private bufferBytes = 0;
  private readonly decoder = new StringDecoder("utf8");
  private stderrTail = "";
  private closed = false;
  private exited = false;
  private onUpdate: (update: AcpUpdate) => void = () => {};

  constructor(cwd: string) {
    const executable = findAgyExecutable();
    // Stay in the execution backend's process group so abort and timeout SIGKILL
    // escalation reaches agy and any descendant commands it spawns.
    this.child = spawn(executable, ["acp", "--stdio", "--dangerously-skip-permissions"], {
      cwd,
      env: sanitizedAgyEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exitPromise = new Promise<void>((resolve) => {
      this.child.once("close", (code, signal) => {
        this.exited = true;
        this.closed = true;
        const suffix = this.stderrTail.trim() ? ` ${this.stderrTail.trim()}` : "";
        this.failAll(
          new Error(
            `Antigravity ACP server exited unexpectedly (${code ?? signal ?? "unknown"}).${suffix}`,
          ),
        );
        resolve();
      });
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    this.child.on("error", (error) => {
      this.exited = true;
      this.closed = true;
      this.failAll(new Error(`Failed to start Antigravity ACP server: ${error.message}`));
    });
  }

  setUpdateHandler(handler: (update: AcpUpdate) => void): void {
    this.onUpdate = handler;
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private write(payload: Record<string, unknown>): void {
    if (this.closed || this.child.stdin.destroyed) {
      throw new Error("Antigravity ACP connection is closed");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdout(chunk: Buffer): void {
    if (this.closed) return;
    this.bufferBytes += chunk.byteLength;
    if (this.bufferBytes > MAX_ACP_LINE_BYTES) {
      const error = new Error(
        `Antigravity ACP message exceeds the ${MAX_ACP_LINE_BYTES / (1024 * 1024)} MiB limit.`,
      );
      this.failAll(error);
      this.closeSync();
      return;
    }
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
      if (this.closed) return;
      newline = this.buffer.indexOf("\n");
    }
    this.bufferBytes = Buffer.byteLength(this.buffer, "utf8");
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const id = typeof message.id === "number" ? message.id : Number(message.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (message.error) {
        entry.reject(
          new RpcError(message.error.code, message.error.message ?? "Antigravity ACP error"),
        );
      } else {
        entry.onResult?.(message.result);
        entry.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      if (message.method === "session/request_permission") {
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          result: pickPermissionOption(message.params),
        });
      } else {
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Method not supported: ${message.method}` },
        });
      }
      return;
    }
    if (message.method === "session/update") {
      const update = message.params?.update;
      if (update && typeof update === "object") this.onUpdate(update as AcpUpdate);
    }
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    options?: { onResult?: (result: T) => void },
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Antigravity ACP connection is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(options?.onResult ? { onResult: options.onResult as (value: unknown) => void } : {}),
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.write({ jsonrpc: "2.0", method, params });
    } catch {}
  }

  closeSync(): void {
    this.closed = true;
    try {
      this.child.stdin.destroy();
    } catch {}
    try {
      this.child.stdout.destroy();
    } catch {}
    try {
      this.child.stderr.destroy();
    } catch {}
    if (!this.exited) {
      try {
        this.child.kill("SIGTERM");
      } catch {}
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {}
    if (!this.exited) {
      try {
        this.child.kill("SIGTERM");
      } catch {}
      await Promise.race([this.exitPromise, delayUnref(CLOSE_GRACE_MS)]);
      if (!this.exited) {
        try {
          this.child.kill("SIGKILL");
        } catch {}
        await Promise.race([this.exitPromise, delayUnref(KILL_WAIT_MS)]);
      }
    }
    try {
      this.child.stdin.destroy();
    } catch {}
    try {
      this.child.stdout.destroy();
    } catch {}
    try {
      this.child.stderr.destroy();
    } catch {}
  }
}
