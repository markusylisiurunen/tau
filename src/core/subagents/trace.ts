import { AgentRequestError } from "./errors.js";
import type { ContentBlock, TraceItem } from "./events.js";

export type TraceContent =
  | { kind: "inline"; blocks: ContentBlock[] }
  | { kind: "reference"; ref: string; bytes: number };
export type TraceKind = TraceItem["kind"];
type Entry<T> = T extends { content: ContentBlock[] }
  ? Omit<T, "key" | "content"> & { content: TraceContent }
  : T extends { arguments: ContentBlock[] }
    ? Omit<T, "key" | "arguments"> & { arguments: TraceContent }
    : never;
export type TraceEntry = Entry<TraceItem>;

const INLINE_BYTES = 4096;
const PAGE_CHARS = 16384;

function present(item: TraceItem): TraceEntry {
  const content = (blocks: ContentBlock[]): TraceContent => {
    const bytes = Buffer.byteLength(JSON.stringify(blocks));
    return bytes <= INLINE_BYTES && !blocks.some((block) => block.type === "image")
      ? { kind: "inline", blocks }
      : { kind: "reference", ref: item.key, bytes };
  };
  const { key: _key, ...entry } = item;
  return "arguments" in entry
    ? { ...entry, arguments: content(entry.arguments) }
    : ({ ...entry, content: content(entry.content) } as TraceEntry);
}

/** Pages back from the newest matching item of the worker's conversation. */
export function queryTrace(
  items: readonly TraceItem[],
  options: { kinds?: TraceKind[]; toolName?: string; limit?: number; cursor?: string },
) {
  const query = JSON.stringify([options.kinds ?? null, options.toolName ?? null]);
  let end = items.length;
  if (options.cursor) {
    const cursor = decode(options.cursor);
    end = items.findIndex((item) => item.key === cursor.before);
    if (cursor.query !== query || end < 0)
      throw new AgentRequestError("invalid_cursor", "Invalid trace cursor");
  }
  const matching = items
    .slice(0, end)
    .filter(
      (item) =>
        (!options.kinds || options.kinds.includes(item.kind)) &&
        (!options.toolName || ("toolName" in item && item.toolName === options.toolName)),
    );
  const selected = matching.slice(-(options.limit ?? 20));
  return {
    entries: selected.map(present),
    ...(matching.length > selected.length
      ? { nextCursor: encode({ query, before: selected[0]!.key }) }
      : {}),
  };
}

function findContent(items: readonly TraceItem[], ref: string): ContentBlock[] {
  const item = items.find((candidate) => candidate.key === ref);
  if (!item) throw new AgentRequestError("expired_content", "Unknown or expired content reference");
  return "arguments" in item ? item.arguments : item.content;
}

export function readTraceContent(items: readonly TraceItem[], ref: string, cursorValue?: string) {
  const blocks = findContent(items, ref);
  let index = 0;
  let offset = 0;
  if (cursorValue) {
    const cursor = decode(cursorValue);
    if (cursor.ref !== ref || !Number.isInteger(cursor.index) || !Number.isInteger(cursor.offset))
      throw new AgentRequestError("invalid_cursor", "Invalid content cursor");
    index = cursor.index as number;
    offset = cursor.offset as number;
  }
  const block = blocks[index];
  if (!block || offset < 0 || (block.type === "text" ? offset > block.text.length : offset !== 0))
    throw new AgentRequestError("invalid_cursor", "Invalid content cursor");
  let result: ContentBlock;
  if (block.type === "text") {
    let end = Math.min(offset + PAGE_CHARS, block.text.length);
    if (end < block.text.length && /[\uD800-\uDBFF]/.test(block.text[end - 1]!)) end--;
    result = { type: "text", text: block.text.slice(offset, end) };
    offset = end;
    if (end === block.text.length) {
      index++;
      offset = 0;
    }
  } else {
    result = block;
    index++;
    offset = 0;
  }
  return {
    blocks: [result],
    ...(index < blocks.length ? { nextCursor: encode({ ref, index, offset }) } : {}),
  };
}

export function readTraceText(items: readonly TraceItem[], ref: string): string {
  const blocks = findContent(items, ref);
  if (blocks.some((block) => block.type === "unavailable"))
    throw new AgentRequestError("expired_content", "The full text is unavailable");
  if (blocks.some((block) => block.type !== "text"))
    throw new AgentRequestError("content_type", "Mixed content requires readContent");
  return textOf(blocks);
}

/** The last assistant text after the newest input, which is the latest turn's reply. */
export function latestReply(items: readonly TraceItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind === "input") return undefined;
    if (item.kind === "assistant") return textOf(item.content);
  }
  return undefined;
}

function textOf(blocks: ContentBlock[]): string {
  return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function encode(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decode(value: string): Record<string, unknown> {
  let cursor: unknown;
  try {
    cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new AgentRequestError("invalid_cursor", "Invalid cursor");
  }
  if (!cursor || typeof cursor !== "object")
    throw new AgentRequestError("invalid_cursor", "Invalid cursor");
  return cursor as Record<string, unknown>;
}

export function boundedTraceBlocks(blocks: ContentBlock[]): ContentBlock[] {
  return Buffer.byteLength(JSON.stringify(blocks)) <= 6 * 1024 * 1024
    ? blocks
    : [{ type: "unavailable", reason: "Content exceeds the 6 MiB retention limit." }];
}

export function boundedHistoryText(text: string): string {
  return Buffer.byteLength(JSON.stringify(text)) <= 6 * 1024 * 1024
    ? text
    : "[Content exceeds the 6 MiB retention limit.]";
}

export function boundedHistoryValue<T>(value: T): T | { unavailable: string } {
  return Buffer.byteLength(JSON.stringify(value)) <= 6 * 1024 * 1024
    ? value
    : { unavailable: "Content exceeds the 6 MiB retention limit." };
}
