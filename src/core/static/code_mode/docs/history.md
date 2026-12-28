# @tau/history

Use history only when the user or your instructions ask about past conversations. For this session and its agents, use `@tau/transcript`.

## Choosing an approach

- **Which conversations cover this?** Use `list` to select sessions and `find` to rank them by meaning. If you know the session ID, go straight to that conversation.
- **What led up to this?** Read user and assistant messages in order with `read`. For long conversations, use `chapters` to locate whole exchanges.
- **Where did we discuss a specific point?** Use `search` to locate the exchange, then read the proposal, replies and later revisions in context.
- **What did a worker do?** Find its session with `tree` and inspect the tool calls and results with `read`.
- **How did a decision evolve?** Trace a topic across the discussion with `chunk` and `@tau/models` (see `docs("examples")`).

## API

### Finding conversations

```ts
function list(options?: {
  attributes?: Record<string, string | { contains: string }>;
  parent?: "none" | "any" | { sessionId: string }; // default "none"
  since?: number; until?: number; // Unix ms
  limit?: number; // 1–256, default 50
  cursor?: string;
}): Promise<{ sessions: Session[]; nextCursor?: string }>;
function tree(sessionId: string): Promise<Node>;
type Node = { sessionId: string; title?: string; isTarget: boolean; children: Node[] };
type Session = {
  sessionId: string; parentSessionId?: string; childCount: number;
  attributes: Record<string, string>; webUrl?: string;
  createdAt: number; updatedAt: number; lastEntryId: string | null;
  summary?: { title: string; text: string; complete: boolean; throughEntryId: string };
};
```

`list` returns main sessions by default, most recently updated first. Use `parent: "any"` to include workers or `parent: { sessionId }` for direct children. A worker's `sessionId` is its agent ID. It inherits the main session's attributes except for `cwd`.

`tree` starts at the highest recorded ancestor. `isTarget` marks the requested session. Use `webUrl` for links when available.

`list` filters without a model, for example by repository or date.

- **Attributes:** All filters must match (up to 32). Strings match exactly. `contains` matches a case-sensitive substring. Keys such as `repository`, `cwd` and `source` vary by session. You can inspect `session.attributes` across `list` pages for actual keys and values.
- **Time:** Each bound is optional: `updatedAt >= since`, `createdAt < until`. A session can span the interval without activity in it. Use entry timestamps to check when something happened.

```ts
function find(query: string, options: {
  sessionIds: string[]; mode: "summary" | "transcript";
}): Promise<{
  matches: { sessionId: string; relevance: number }[];
  unevaluated: { sessionId: string; reason: "missing_summary" | "tail_too_large" }[];
  failed: { sessionId: string; code: string; message: string }[];
  usage?: Usage;
}>;
```

`find` uses a model to rank sessions by relevance, highest first. Time filters on `list` select sessions, not passages within them.

- `transcript` evaluates the conversation in chunks and takes the strongest score per session. Use it when details matter, such as a rejected alternative or an exception.
- `summary` screens for broad topics using summaries plus later entries. Use `transcript` for `unevaluated` sessions. A second pass over a shortlist can miss sessions rejected on the summary alone.

Use summaries for discovery. `complete` means the summary reached the last entry, not that it captured every detail.

On `model_access`, `find` throws without returning matches. It reports `moderation` in `failed` for the affected batch. Check `failed` and `unevaluated` for gaps. An ID absent from all three lists was evaluated and rejected.

### Reading entries

```ts
type Target = { sessionId: string };
function read(sessionId: string, options?: {
  limit?: number; // 1–512, default 128
  cursor?: string; afterEntryId?: string; // mutually exclusive
}): Promise<{ session: Session; entries: Entry[]; nextCursor?: string }>;
function get(entryId: string, target: Target): Promise<Entry>;

type Entry = { id: string; sourceIds: string[]; timestamp: number } & (
  | { type: "user"; content: string | UserBlock[] }
  | { type: "assistant" | "system"; content: string }
  | {
      type: "tool"; name: string; arguments: JsonValue; result: JsonValue;
      outcome: "succeeded" | "failed" | "blocked" | "cancelled";
    }
);
type UserBlock =
  | { type: "text"; text: string; textSignature?: string }
  | { type: "image"; data: string; mimeType: string };
```

`read` returns entries in order from the beginning or just after `afterEntryId`. For both `list` and `read`, follow `nextCursor` until absent, even on short pages. Replace the starting anchor with `cursor` on subsequent reads.

Timestamps are Unix milliseconds. `get` returns the full stored entry. History may have shortened the original.

### Searching and mapping

```ts
function search(query: string, target: Target): Promise<{
  matches: { entry: Entry | Preview; relevance: number }[]; usage?: Usage;
}>;
function chapters(target: Target): Promise<{ chapters: Chapter[]; usage?: Usage }>;
type Preview = Pick<Entry, "id" | "type" | "timestamp"> & { truncated: true; preview: string };
type Chapter = {
  title: string; points: string[];
  firstIndex: number; lastIndex: number; total: number;
  firstId: string; lastId: string;
};
type Usage = { inputTokens: number; outputTokens: number; cost?: number };
```

`search` and `chapters` cover one session. As with `find`, models can miss details because they see shortened text and image placeholders.

`search` ranks entries by relevance, highest first. For example, a refusal can rank highly for “Did we agree to ship?” Entries over 16 KiB of JSON appear as previews. Open a match with `get(entry.id, { sessionId })`.

`chapters` maps the session into consecutive ranges starting at 1. To read one, start after the previous chapter's `lastId` (or at the beginning) and stop at this chapter's `lastId`.

`search` and `chapters` throw `model_access` for invalid credentials, insufficient credits or denied access, and `moderation` for blocked input.

### Formatting and chunking

```ts
type IndexedEntry = Entry & { index?: number };
function format(entries: IndexedEntry[], options?: FormatOptions): Promise<Array<References & Formatted>>;
function chunk(entries: IndexedEntry[], options?: ChunkOptions): Promise<Array<References & { chunks: Chunk[] }>>;
function prepare(entries: IndexedEntry[], options?: ChunkOptions): Promise<Array<References & {
  records: Array<{ index: number; text: string }>;
  chunks: Bounds[];
}>>;
type ChunkOptions = FormatOptions & {
  maxTokens?: number; // 65,536
  overlap?: number; // 0
  maxEntries?: number; // maximum primary entries per chunk
};
type FormatOptions = {
  timestamps?: boolean; // false
  maxMessageTokens?: number; // 16,384
  maxToolArgumentsTokens?: number; // 128
  maxToolResultTokens?: number; // 256
};
type References = { entryIds: Record<number, string>; callIds: Record<string, string> };
type Formatted = { text: string; estimatedTokens: number };
type Chunk = Formatted & Bounds;
type Bounds = {
  firstIndex: number; lastIndex: number;
  contextFirstIndex: number; contextLastIndex: number;
};
```

Pass entries from one conversation in chronological order. `format` prepares compact text for a model. `chunk` splits it at entry boundaries. `prepare` returns the same chunk boundaries plus one record per entry, without repeating overlapping text. Use it to address individual entries or separate context from primary records without parsing rows. None calls a model.

All three return a single result in an array, or `[]` for empty input. Indices count from 1 in the supplied entries. To preserve original positions in a selection, pass entries with a positive `index` in increasing order. Each tool entry produces two tab-separated rows. Here `entryIds[3]` and `callIds.c1` both give the stored entry ID:

```text
3	tool_call	c1	bash	{"command":"npm test"}
3	tool_result	c1	succeeded	"All tests passed."
```

`timestamps` adds Unix milliseconds after the index. Images become placeholders. `… (truncated) …` marks a cut inside tool arguments or results. Messages and very small tool budgets use `…`. Shortened arguments may be invalid JSON.

Process `firstIndex` through `lastIndex` once. `maxTokens` covers those entries only. Each side can add up to `overlap` whole entries and at most 8,192 estimated tokens. `estimatedTokens` includes this context (six UTF-8 bytes per token). If one entry exceeds `maxTokens`, `chunk` and `prepare` fail with `invalid_arguments`. On `output_limit`, reduce overlap or pass fewer entries.

## Examples

### Find earlier investigations of a symptom

Pass `repository` as `host/owner/repo`. Composite workspaces list several repositories separated by commas. Use `contains` to include them, then check the full name so `app` doesn't also match `app-cli`.

```js
import { input, printText } from "@tau/core";
import { list, find } from "@tau/history";

const { repository } = input;
const sessionIds = [];
let cursor;
do {
  const page = await list({ attributes: { repository: { contains: repository } }, parent: "any", cursor });
  for (const { sessionId, attributes } of page.sessions) {
    if (attributes.repository.split(",").includes(repository)) sessionIds.push(sessionId);
  }
  cursor = page.nextCursor;
} while (cursor);

const { matches, failed } = await find("WebSocket clients disconnected after a period of inactivity", {
  sessionIds, mode: "transcript",
});
for (const { sessionId, relevance } of matches) printText(`${relevance.toFixed(2)} ${sessionId}`);
for (const { sessionId, message } of failed) printText(`${sessionId} failed: ${message}`);
```

Within a match, try `search("Which fixes did we consider for idle connections and why?", { sessionId })`.

### Catch up on a discussion

Read the original messages in order when wording and context matter. If the discussion is too long to print in one call, use `chapters` to read it in sections. To follow one topic throughout, use `chunk` with `@tau/models` to extract the relevant points and their entry IDs (see `docs("examples")`).

```js
import { input, printText } from "@tau/core";
import { read } from "@tau/history";

let cursor;
do {
  const page = await read(input.sessionId, { cursor });
  for (const { id, type, content } of page.entries) {
    if (type !== "user" && type !== "assistant") continue;
    const text = typeof content === "string" ? content
      : content.filter(b => b.type === "text").map(b => b.text).join("");
    if (text) printText(`${type} ${id}: ${text}`);
  }
  cursor = page.nextCursor;
} while (cursor);
```
