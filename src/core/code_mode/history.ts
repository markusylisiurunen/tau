import { z } from "zod";
import { requireCapability } from "../agent/capabilities.js";
import { DEFAULT_READ_LIMIT, MAX_READ_LIMIT, MAX_SESSION_PAGE } from "../history/retrieval.js";
import { historyEntrySchema } from "../history/schema.js";
import type { HistoryQuery, HistorySessionDescriptor } from "../history/types.js";
import { find, readRows } from "./history_analysis.js";
import type { ModelInference } from "./models.js";
import { type CodeModePackage, definePackage, method } from "./package.js";
import { chapters, search } from "./transcript_analysis.js";
import { formattingMethods } from "./transcript_format.js";

// Position belongs to a formatted selection, not the stored history record.
const [first, ...rest] = historyEntrySchema.options;
const position = { index: z.int().positive().optional() };
const indexedEntry = z.discriminatedUnion("type", [
  first.extend(position),
  ...rest.map((entry) => entry.extend(position)),
]);

const description =
  "List past sessions, find relevant conversations, and search or read one transcript at a time.";
const sessionId = z.string().trim().min(1).max(256);
const entryId = z.string().min(1).max(512);
const cursor = z.string().min(1).max(2048).optional();
const target = z.strictObject({ sessionId });
const question = z.string().trim().min(1);
const selection = z.strictObject({
  sessionIds: z.array(sessionId),
  mode: z.enum(["summary", "transcript"]),
});
const attributeFilter = z.union([
  z.string().max(1024),
  z.strictObject({ contains: z.string().min(1).max(1024) }),
]);
const listOptions = z
  .strictObject({
    attributes: z
      .record(z.string().min(1).max(64), attributeFilter)
      .refine((attributes) => Object.keys(attributes).length <= 32)
      .optional(),
    parent: z.union([z.literal("none"), z.literal("any"), target]).optional(),
    since: z.number().optional(),
    until: z.number().optional(),
    limit: z.int().min(1).max(MAX_SESSION_PAGE).default(50),
    cursor,
  })
  .refine(
    ({ since, until }) => since === undefined || until === undefined || since < until,
    "since must be before until",
  );
const readOptions = z
  .strictObject({
    afterEntryId: entryId.optional(),
    limit: z.int().min(1).max(MAX_READ_LIMIT).default(DEFAULT_READ_LIMIT),
    cursor,
  })
  .refine(
    (input): input is typeof input & ({ afterEntryId?: never } | { cursor?: never }) =>
      input.afterEntryId === undefined || input.cursor === undefined,
    "pass afterEntryId or cursor, not both",
  );

function describe({ digest, snippets: _, ...session }: HistorySessionDescriptor) {
  if (!digest) return session;
  return {
    ...session,
    summary: {
      title: digest.title,
      text: digest.summary,
      throughEntryId: digest.updatedThroughEntryId,
      complete: digest.updatedThroughEntryId === session.lastEntryId,
    },
  };
}

export function createHistoryPackage(
  history: HistoryQuery,
  models: ModelInference,
): CodeModePackage {
  return definePackage("history", description, {
    ...formattingMethods(indexedEntry),
    list: method(z.tuple([listOptions.optional()]), async ([options], { signal }) => {
      const page = await history.list(options ?? listOptions.parse({}), signal);
      return { ...page, sessions: page.sessions.map(describe) };
    }),
    tree: method(z.tuple([sessionId]), ([id], { signal }) => history.tree(id, signal)),
    read: method(
      z.tuple([sessionId, readOptions.optional()]),
      async ([id, options], { signal }) => {
        const page = await history.read(
          { ...(options ?? readOptions.parse({})), sessionId: id },
          signal,
        );
        return { ...page, session: describe(page.session) };
      },
    ),
    get: method(z.tuple([entryId, target]), ([id, { sessionId }], { signal }) =>
      history.get(sessionId, id, signal),
    ),
    find: method(z.tuple([question, selection]), ([query, options], { signal }) => {
      requireCapability(models.availability, "Model inference");
      return find(history, models, query, options, signal);
    }),
    search: method(z.tuple([question, target]), async ([query, { sessionId }], { signal }) => {
      requireCapability(models.availability, "Model inference");
      const { rows } = await readRows(history, sessionId, signal);
      return search([{ rows }], query, models, signal);
    }),
    chapters: method(z.tuple([target]), async ([{ sessionId }], { signal }) => {
      requireCapability(models.availability, "Model inference");
      const { rows } = await readRows(history, sessionId, signal);
      return chapters([{ rows }], models, signal);
    }),
  });
}
