import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import { type Transcript, type TranscriptItem, transcriptMessage } from "../session/transcript.js";
import { definePackage, method } from "./package.js";

const idSchema = z.string().min(1);
const pageSchema = z
  .strictObject({
    before: idSchema.optional(),
    after: idSchema.optional(),
    limit: z.int().min(1).max(50).optional(),
  })
  .refine((value) => !value.before || !value.after, "pass before or after, not both");
const chunkSize = 64 * 1024;

function position(transcript: Transcript, id: string) {
  const index = transcript.positions.get(id);
  if (index === undefined)
    throw codeModeError("unknown_entry", "No such entry in this conversation.");
  return index;
}

async function entry(item: TranscriptItem) {
  return { id: item.id, epoch: item.epoch, ...transcriptMessage(await item.load()) };
}

function preview(content: ReturnType<typeof transcriptMessage>["content"]) {
  const text =
    typeof content === "string"
      ? content
      : content
          .map((block) => {
            if (block.type === "text") return block.text;
            if (block.type === "image") return `[${block.mimeType}]`;
            return `${block.name}(${JSON.stringify(block.arguments)})`;
          })
          .join("\n");
  return text.slice(0, 1024).toWellFormed();
}

export function createTranscriptPackage(transcript: () => Transcript) {
  return definePackage(
    "transcript",
    "Read your own model-visible conversation by ID or page across context windows, including earlier handoffs.",
    {
      read: method(z.tuple([pageSchema.optional()]), async ([options], { signal }) => {
        const { before, after, limit = 20 } = options ?? {};
        const log = transcript();
        const end = before ? position(log, before) : log.items.length;
        const start = after ? position(log, after) + 1 : Math.max(0, end - limit);
        const items = log.items.slice(start, Math.min(end, start + limit));
        const entries = [];
        for (const item of items) {
          signal.throwIfAborted();
          const value = await entry(item);
          const text = JSON.stringify(value);
          entries.push(
            Buffer.byteLength(text) <= 4096
              ? value
              : {
                  id: item.id,
                  epoch: item.epoch,
                  role: item.role,
                  preview: preview(value.content),
                  truncated: true,
                },
          );
        }
        return {
          entries,
          hasEarlier: start > 0,
          hasLater: start + items.length < log.items.length,
          incomplete: log.incomplete,
        };
      }),
      get: method(
        z.tuple([
          idSchema,
          z.strictObject({ cursor: z.string().min(1).max(4096).optional() }).optional(),
        ]),
        async ([id, options]) => {
          const log = transcript();
          const value = await entry(log.items[position(log, id)]!);
          const json = JSON.stringify(value);
          const cursor = options?.cursor;
          if (!cursor && json.length <= chunkSize) return value;
          const offset = cursor ? Number(cursor.slice(cursor.lastIndexOf(":") + 1)) : 0;
          if (
            cursor &&
            (cursor !== `${id}:${offset}` ||
              !Number.isSafeInteger(offset) ||
              offset <= 0 ||
              offset >= json.length)
          )
            throw codeModeError("invalid_cursor", "Invalid entry cursor.");
          let end = Math.min(json.length, offset + chunkSize);
          if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1]!)) end--;
          return {
            json: json.slice(offset, end),
            ...(end < json.length ? { nextCursor: `${id}:${end}` } : {}),
          };
        },
      ),
    },
  );
}
