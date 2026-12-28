import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import { userContentSchema } from "../history/schema.js";
import type { HistoryEntry } from "../history/types.js";
import { blockText, type LocatedEntry, type TranscriptBlock } from "../session/transcript_query.js";
import { CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES } from "../tools/code_mode_worker.js";
import { BYTES_PER_TOKEN, tokensToBytes } from "../utils/token.js";
import {
  DEFAULT_MIDDLE_MARKER,
  truncateMiddle,
  truncateToBytesFromEnd,
  truncateToBytesFromStart,
} from "../utils/truncate.js";
import { method } from "./package.js";

const positive = z.int().positive();
const formatOptions = z.strictObject({
  timestamps: z.boolean().optional(),
  maxMessageTokens: positive.optional(),
  maxToolArgumentsTokens: positive.optional(),
  maxToolResultTokens: positive.optional(),
});
const chunkOptions = formatOptions.extend({
  maxTokens: positive.optional(),
  maxEntries: positive.optional(),
  overlap: z.int().nonnegative().optional(),
});
type Options = z.infer<typeof chunkOptions>;
type Entry = LocatedEntry | HistoryEntry;

function cut(text: string, maxBytes: number) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  // The head and tail of structured output can belong to different items.
  const marker = maxBytes > Buffer.byteLength(DEFAULT_MIDDLE_MARKER) ? DEFAULT_MIDDLE_MARKER : "…";
  return truncateMiddle(text, { maxBytes, maxLines: Infinity, marker }).content;
}

function historyResult(result: unknown) {
  const parsed = userContentSchema.safeParse(result);
  if (!parsed.success) return JSON.stringify(result);
  return typeof parsed.data === "string" ? parsed.data : parsed.data.map(blockText).join("\n");
}

type MessageBlock = string | Extract<TranscriptBlock, { type: "toolCall" }>;

function* messageBlocks(blocks: MessageBlock[], limit: number) {
  // Cut once across the message, keeping calls in place even inside the omitted span.
  const size = blocks.reduce(
    (sum, block) => sum + (typeof block === "string" ? Buffer.byteLength(block) : 0),
    0,
  );
  const kept = limit - Buffer.byteLength("…");
  const head = Math.floor(kept / 2);
  const tail = size - (kept - head);
  let offset = 0;
  for (const block of blocks) {
    if (typeof block !== "string") {
      yield block;
      continue;
    }
    const end = offset + Buffer.byteLength(block);
    let text = block;
    if (size > limit && end > head && offset < tail) {
      text = offset <= head ? `${truncateToBytesFromStart(block, head - offset)}…` : "";
      if (end > tail) text += truncateToBytesFromEnd(block, end - tail);
    }
    offset = end;
    if (text) yield text;
  }
}

export function formatWindow(entries: readonly Entry[], options: Options, offset = 0) {
  const entryIds: Record<number, string> = {};
  const calls = new Map<string, string>();
  function callId(id: string) {
    if (!calls.has(id)) calls.set(id, `c${offset + calls.size + 1}`);
    return calls.get(id)!;
  }
  let previous = 0;
  const items = entries.map((entry, i) => {
    const index = "index" in entry ? entry.index : offset + i + 1;
    if (index <= previous)
      throw codeModeError(
        "invalid_arguments",
        "Pass entries in increasing index order within each epoch.",
      );
    previous = index;
    entryIds[index] = entry.id;
    const prefix = options.timestamps ? `${index}\t${entry.timestamp ?? "-"}` : String(index);
    const rows: string[] = [];
    function message(role: string, blocks: MessageBlock[]) {
      for (const block of messageBlocks(
        blocks,
        tokensToBytes(options.maxMessageTokens ?? 16_384),
      )) {
        if (typeof block === "string") rows.push(`${prefix}\t${role}\t${JSON.stringify(block)}`);
        else call(block.id, block.name, block.arguments);
      }
      if (!rows.length) rows.push(`${prefix}\t${role}\t""`);
    }
    function call(id: string, name: string | undefined, args: unknown) {
      const value = cut(JSON.stringify(args), tokensToBytes(options.maxToolArgumentsTokens ?? 128));
      const tool = name?.replace(/[\t\r\n]/g, " ") ?? "tool";
      rows.push(`${prefix}\ttool_call\t${callId(id)}\t${tool}\t${value}`);
    }
    function result(id: string, outcome: string, text: string, cancellation?: string) {
      const value = cut(text, tokensToBytes(options.maxToolResultTokens ?? 256));
      rows.push(
        `${prefix}\ttool_result\t${callId(id)}\t${cancellation ? `${outcome}:${cancellation}` : outcome}\t${JSON.stringify(value)}`,
      );
    }
    if ("type" in entry) {
      if (entry.type === "tool") {
        call(entry.id, entry.name, entry.arguments);
        result(entry.id, entry.outcome, historyResult(entry.result));
      } else
        message(
          entry.type,
          typeof entry.content === "string" ? [entry.content] : entry.content.map(blockText),
        );
    } else if (entry.role === "toolResult") {
      result(
        entry.toolCallId,
        entry.outcome,
        entry.content.map(blockText).join("\n"),
        entry.cancellation,
      );
    } else {
      message(
        entry.role,
        entry.content.map((block) => (block.type === "toolCall" ? block : blockText(block))),
      );
    }
    return { index, timestamp: entry.timestamp, text: rows.join("\n") };
  });
  const callIds = Object.fromEntries(Array.from(calls, ([id, ref]) => [ref, id]));
  return { items, entryIds, callIds };
}

function join(items: { text: string }[]) {
  const text = items.map((item) => item.text).join("\n");
  return { text, estimatedTokens: Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN) };
}

type Row = ReturnType<typeof formatWindow>["items"][number];

// Model input needs a new time anchor even when a chunk starts mid-conversation.
export function datedText(rows: readonly Row[]) {
  const lines: string[] = [];
  let last: number | undefined;
  for (const { timestamp, text } of rows) {
    if (timestamp !== undefined) {
      if (
        last === undefined ||
        Math.floor(timestamp / 86_400_000) !== Math.floor(last / 86_400_000) ||
        timestamp - last >= 30 * 60_000
      ) {
        lines.push(new Date(timestamp).toISOString());
      }
      last = timestamp;
    }
    lines.push(text);
  }
  return lines.join("\n");
}

export const searchChunks = { overlap: 10 };
const contextBytes = tokensToBytes(8192);

function* ranges(
  items: readonly Row[],
  { maxTokens = 65_536, overlap = 0, maxEntries = Infinity }: Options,
) {
  // Count a newline per row. The primary range has one fewer, but each neighbor adds one.
  const budget = tokensToBytes(maxTokens) + 1;
  const offsets = [0];
  for (const item of items) offsets.push(offsets.at(-1)! + Buffer.byteLength(item.text) + 1);
  const bytes = (from: number, to: number) => offsets[to]! - offsets[from]!;

  let start = 0;
  let left = 0;
  let right = 0;
  while (start < items.length) {
    let end = start;
    while (end < items.length && end - start < maxEntries && bytes(start, end + 1) <= budget) end++;
    if (end === start) {
      const tokens = Math.ceil((bytes(start, start + 1) - 1) / BYTES_PER_TOKEN);
      throw codeModeError(
        "invalid_arguments",
        `entry ${items[start]!.index} needs ${tokens} estimated tokens, exceeding the chunk budget of ${maxTokens}`,
      );
    }

    // Both context boundaries only move forward, even when adjacent chunks share most rows.
    left = Math.max(left, start - overlap);
    while (bytes(left, start) > contextBytes) left++;
    right = Math.max(right, end);
    while (right < items.length && right - end < overlap && bytes(end, right + 1) <= contextBytes)
      right++;
    yield {
      left,
      right,
      bounds: {
        firstIndex: items[start]!.index,
        lastIndex: items[end - 1]!.index,
        contextFirstIndex: items[left]!.index,
        contextLastIndex: items[right - 1]!.index,
      },
    };
    start = end;
  }
}

export function* split(items: readonly Row[], options: Options) {
  for (const { left, right, bounds } of ranges(items, options)) {
    yield { rows: items.slice(left, right), ...bounds };
  }
}

function* formattedGroups(input: Entry[], options: Options = {}) {
  const groups = Map.groupBy(input, (entry) => ("epoch" in entry ? entry.epoch : undefined));
  for (const [epoch, entries] of groups) {
    const formatted = formatWindow(entries, options);
    yield epoch === undefined ? formatted : { epoch, ...formatted };
  }
}

export function formattingMethods(schema: z.ZodType<Entry>) {
  const entries = z.array(schema);
  return {
    format: method(z.tuple([entries, formatOptions.optional()]), ([input, options]) =>
      Array.from(formattedGroups(input, options), ({ items, ...refs }) => ({
        ...refs,
        ...join(items),
      })),
    ),
    prepare: method(z.tuple([entries, chunkOptions.optional()]), ([input, options]) =>
      Array.from(formattedGroups(input, options), ({ items, ...refs }) => ({
        ...refs,
        records: items.map(({ index, text }) => ({ index, text })),
        chunks: Array.from(ranges(items, options ?? {}), ({ bounds }) => bounds),
      })),
    ),
    chunk: method(z.tuple([entries, chunkOptions.optional()]), ([input, options]) => {
      // Overlap can multiply a small input far beyond what the bridge can return.
      let remaining = CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES;
      return Array.from(formattedGroups(input, options), ({ items, ...refs }) => {
        const parts = Array.from(split(items, options ?? {}), ({ rows, ...bounds }) => {
          const part = { ...join(rows), ...bounds };
          remaining -= Buffer.byteLength(part.text);
          if (remaining < 0)
            throw codeModeError(
              "output_limit",
              "Formatted transcript exceeds the output limit. Reduce overlap or pass fewer entries.",
            );
          return part;
        });
        return { ...refs, chunks: parts };
      });
    }),
  };
}
