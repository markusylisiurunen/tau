import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { formatZodError } from "../utils/zod.js";
import { historyEntrySchema, historySessionDescriptorSchema } from "./schema.js";
import type {
  HistoryEntry,
  HistoryListInput,
  HistoryListResult,
  HistoryQuery,
  HistoryReadInput,
  HistoryReadResult,
  HistoryRemoteTarget,
  HistoryReplicationOperation,
  HistorySessionDescriptor,
  HistoryTree,
} from "./types.js";

const OVERLOAD_RETRY_DELAYS_MS = [10_000, 20_000];
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_CODE_BYTES = 128;
const MAX_ERROR_MESSAGE_BYTES = 4096;

const QUERY_INTERVAL_MS = 150;
const MAX_ACTIVE_QUERIES = 4;

// Sessions and workers may use separate clients for the same D1 database.
const queryQueues = new Map<string, QueryQueue>();

class QueryQueue {
  private readonly waiting = new Set<() => void>();
  private active = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly endpoint: string) {}

  async run(request: () => Promise<unknown>, signal?: AbortSignal): Promise<unknown> {
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(start);
        reject(signal?.reason);
        this.pump();
      };
      const start = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.add(start);
      this.pump();
    });
    try {
      signal?.throwIfAborted();
      return await request();
    } finally {
      this.active--;
      this.pump();
    }
  }

  private pump(): void {
    const next = this.waiting.values().next().value;
    if (!next) {
      this.timer?.unref();
      if (!this.timer && !this.active) queryQueues.delete(this.endpoint);
      return;
    }
    if (this.timer) {
      this.timer.ref();
      return;
    }
    if (this.active >= MAX_ACTIVE_QUERIES) return;
    this.waiting.delete(next);
    this.active++;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, QUERY_INTERVAL_MS);
    next();
  }
}

export class RemoteHistoryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly operationId?: string,
  ) {
    super(message);
    this.name = "RemoteHistoryError";
  }
}

export function isOverloaded(error: unknown): boolean {
  return error instanceof RemoteHistoryError && error.status === 503 && error.code === "overloaded";
}

const remoteDescriptorSchema = historySessionDescriptorSchema.extend({ webUrl: z.url() });
const treeSchema: z.ZodType<HistoryTree> = z.strictObject({
  sessionId: z.string(),
  title: z.string().optional(),
  isTarget: z.boolean(),
  children: z.array(z.lazy(() => treeSchema)),
});
const sessionsSchema = z.array(remoteDescriptorSchema);
const listResultSchema = z
  .object({
    sessions: sessionsSchema,
    nextCursor: z.string().optional(),
  })
  .strict();
const readResultSchema = z
  .object({
    session: remoteDescriptorSchema,
    afterEntryId: z.string().optional(),
    entries: z.array(historyEntrySchema),
    nextCursor: z.string().optional(),
  })
  .strict();

function parseResult<T>(schema: z.ZodType<T>, value: unknown, description: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `History service returned invalid ${description}: ${formatZodError(parsed.error)}`,
    );
  }
  return parsed.data;
}

export class RemoteHistoryClient implements HistoryQuery {
  constructor(
    private readonly target: HistoryRemoteTarget,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async applyOperations(
    operations: HistoryReplicationOperation[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (operations.length === 0) return;
    try {
      await this.request("/v1/operations", { operations }, signal);
    } catch (error) {
      if (
        error instanceof RemoteHistoryError &&
        error.operationId &&
        !operations.some((operation) => operation.id === error.operationId)
      ) {
        throw new Error("History service returned an unknown failing operation ID");
      }
      throw error;
    }
  }

  async list(input: HistoryListInput, signal?: AbortSignal): Promise<HistoryListResult> {
    const value = await this.query("/v1/list", input, signal);
    return parseResult(listResultSchema, value, "session list");
  }

  async sessions(sessionIds: string[], signal?: AbortSignal): Promise<HistorySessionDescriptor[]> {
    const value = await this.query("/v1/sessions", { sessionIds }, signal);
    return parseResult(sessionsSchema, value, "sessions");
  }

  async get(sessionId: string, entryId: string, signal?: AbortSignal): Promise<HistoryEntry> {
    const value = await this.query("/v1/get", { sessionId, entryId }, signal);
    const entry = parseResult(historyEntrySchema, value, "entry");
    if (entry.id !== entryId) throw new Error("history service returned a different entry");
    return entry;
  }

  async tree(sessionId: string, signal?: AbortSignal): Promise<HistoryTree> {
    const value = await this.query("/v1/tree", { sessionId }, signal);
    return parseResult(treeSchema, value, "session tree");
  }

  async read(input: HistoryReadInput, signal?: AbortSignal): Promise<HistoryReadResult> {
    const value = await this.query("/v1/read", input, signal);
    const { afterEntryId, ...page } = parseResult(readResultSchema, value, "transcript data");
    if (afterEntryId !== input.afterEntryId)
      throw new Error("history service did not honor the read anchor");
    return page;
  }

  private async query(path: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const { endpoint } = this.target;
      let queue = queryQueues.get(endpoint);
      if (!queue) {
        queue = new QueryQueue(endpoint);
        queryQueues.set(endpoint, queue);
      }
      try {
        return await queue.run(() => this.request(path, input, signal), signal);
      } catch (error) {
        const wait = OVERLOAD_RETRY_DELAYS_MS[attempt];
        if (wait === undefined || !isOverloaded(error)) throw error;
        await delay(wait * (1 + Math.random() / 2), undefined, { signal });
      }
    }
  }

  private async request(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.fetchImpl(`${this.target.endpoint}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.target.apiKey}`,
        "content-type": "application/json",
        "user-agent": "tau-history",
      },
      body: JSON.stringify(body),
      signal,
    });
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new Error("History service response exceeded the 16 MiB limit");
    }
    const text = await readBoundedResponse(response);
    let value: unknown;
    try {
      value = text ? JSON.parse(text) : undefined;
    } catch {
      throw new Error("History service returned a non-JSON response");
    }
    if (!response.ok) {
      const remoteError =
        typeof value === "object" &&
        value !== null &&
        "error" in value &&
        typeof value.error === "object" &&
        value.error !== null
          ? value.error
          : undefined;
      const code =
        remoteError && "code" in remoteError && typeof remoteError.code === "string"
          ? boundUtf8(remoteError.code, MAX_ERROR_CODE_BYTES)
          : undefined;
      const message =
        remoteError && "message" in remoteError && typeof remoteError.message === "string"
          ? boundUtf8(remoteError.message, MAX_ERROR_MESSAGE_BYTES)
          : `History service request failed with HTTP ${response.status}`;
      const operationId =
        remoteError && "operationId" in remoteError && typeof remoteError.operationId === "string"
          ? boundUtf8(remoteError.operationId, 1024)
          : undefined;
      throw new RemoteHistoryError(response.status, code, message, operationId);
    }
    return value;
  }
}

function boundUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

async function readBoundedResponse(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteCount = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteCount += value.byteLength;
    if (byteCount > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("History service response exceeded the 16 MiB limit");
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(byteCount);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}
