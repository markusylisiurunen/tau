# @tau/transcript

Read your own conversation or another agent's in this session, including earlier context windows. For past sessions, use `@tau/history`.

## Choosing an approach

- **What led up to this?** Read user and assistant messages in order with `read`. For long conversations, use `chapters` to locate whole exchanges.
- **Where did the user say that?** Use `search` to locate the exchange by meaning. If you have an entry ID, go straight to `get`.
- **What did another agent do?** Find it with `tree` and inspect its calls and results with `read`. For status and replies from your descendants, use `@tau/agents`.
- **How do two reviews differ?** Compare the conversations with `format` and `@tau/models` (see `docs("examples")`).

## API

### Finding conversations

```ts
function tree(): Promise<AgentNode>;
type AgentNode = {
  agentId: string; title: string; isSelf: boolean; children: AgentNode[];
};
type Target = { agentId?: string };
type Selection = Target & { epoch?: number };
```

`tree()` starts at the main agent. `isSelf` marks you. Omit `agentId` for your conversation or pass the same `agentId` on every lookup in another conversation.

In a worker's conversation, `user` messages come from other agents. Check the main conversation for the user's own words. Messages can include leading `<system>` notes.

### Reading entries

```ts
function read(options?: Selection & {
  from?: number; to?: number; // inclusive, require epoch
  before?: string; after?: string; // exclusive entry IDs, mutually exclusive
  roles?: Array<"user" | "system" | "assistant" | "toolResult">;
  toolName?: string;
  limit?: number; // 1–512, default 128
}): Promise<{ entries: Array<Entry | Preview>; hasEarlier: boolean; hasLater: boolean }>;
function get(id: string, target?: Target): Promise<Entry>;
function readContent(id: string, target?: Target): Promise<Block[]>;
function readText(id: string, target?: Target): Promise<string>;

type Metadata = { id: string; timestamp?: number; epoch: number; index: number; total: number } & (
  | { role: "user" | "system" }
  | { role: "assistant"; stopReason?: string }
  | {
      role: "toolResult"; toolCallId: string; toolName?: string;
      outcome: "succeeded" | "failed" | "blocked" | "cancelled";
      cancellation?: "notStarted" | "mayHaveRun";
    }
);
type Preview = Metadata & { truncated: true; preview: string };
type Entry = Metadata & { content: Block[] };
type Block =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name?: string; arguments: JsonValue }
  | { type: "image"; mimeType: string; data: string }
  | { type: "json"; value: JsonValue }
  | { type: "unavailable"; reason: string };
```

- **Positions:** `epoch` counts context windows and `index` counts entries within a window, both from 1. `total` counts all entries in that window before filtering. Use entry IDs for lasting references. Timestamps are Unix milliseconds.
- **Paging:** `read` returns the latest matches in chronological order. With `from`, it starts at the lower bound. Page back with `before` and the first ID or forward with `after` and the last ID. The anchor need not match your filters. `hasEarlier` and `hasLater` refer to matching entries.
- **Previews:** `read` and `search` return previews for entries over 16 KiB of JSON. `get` returns the full entry and `readContent` just its blocks. `readText` joins only text blocks without separators, returning `""` if none.
- **Tools:** `toolName` matches assistant messages that call the tool and the corresponding results. Pair `toolCall.id` with `toolCallId`. If cancellation is `mayHaveRun`, check for side effects before retrying.

Native transcripts include saved messages from failed and interrupted turns but omit drafts and private reasoning. Check `stopReason` and `outcome`.

Unknown entry IDs and anchors fail with `unknown_entry`. An unknown agent gives `unknown_agent`. In a standalone conversation, `tree()` fails with `unavailable`.

### Searching and mapping

```ts
function search(query: string, options?: Selection): Promise<{
  matches: { entry: Entry | Preview; relevance: number }[]; usage?: Usage;
}>;
function chapters(options?: Selection): Promise<{ chapters: Chapter[]; usage?: Usage }>;
type Chapter = {
  title: string; points: string[]; epoch: number;
  firstIndex: number; lastIndex: number; total: number;
  firstId: string; lastId: string;
};
type Usage = { inputTokens: number; outputTokens: number; cost?: number };
```

`search` and `chapters` cover all windows unless you select one `epoch`. Models can miss details because they see shortened text and image placeholders. A match can fall outside the preview.

`search` ranks entries by relevance, highest first. For example, a refusal can rank highly for “Did we agree to ship?” For a short reply like “yes”, find the proposal with `read({ before: entry.id, roles: ["user", "assistant"] })`.

`chapters` maps each window into consecutive ranges. To read a chapter, pass `read({ epoch, from: firstIndex, to: lastIndex })`.

`search` and `chapters` throw `model_access` for invalid credentials, insufficient credits or denied access, and `moderation` for blocked input.

### Formatting and chunking

```ts
function format(entries: Entry[], options?: FormatOptions): Promise<Array<References & Formatted>>;
function chunk(entries: Entry[], options?: ChunkOptions): Promise<Array<References & { chunks: Chunk[] }>>;
function prepare(entries: Entry[], options?: ChunkOptions): Promise<Array<References & {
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
type References = { epoch: number; entryIds: Record<number, string>; callIds: Record<string, string> };
type Formatted = { text: string; estimatedTokens: number };
type Chunk = Formatted & Bounds;
type Bounds = {
  firstIndex: number; lastIndex: number;
  contextFirstIndex: number; contextLastIndex: number;
};
```

Pass entries from one conversation in chronological order. `format` prepares compact text for a model. `chunk` splits it at entry boundaries. `prepare` returns the same chunk boundaries plus one record per entry, without repeating overlapping text. Use it to address individual entries or separate context from primary records without parsing rows. None calls a model.

Replace previews with `get` first. All three return one result per nonempty window, preserving original indices. Each tab-separated row represents a block. Here `entryIds[2]` gives the assistant entry ID and `callIds.c1` the original tool call ID:

```text
1	user	"Run the tests."
2	assistant	"Checking now."
2	tool_call	c1	bash	{"command":"npm test"}
3	tool_result	c1	succeeded	"All tests passed."
```

`timestamps` adds Unix milliseconds or `-` after the index. Images become placeholders. `… (truncated) …` marks a cut inside tool arguments or results. Messages and very small tool budgets use `…`. Shortened arguments may be invalid JSON.

Process `firstIndex` through `lastIndex` once. `maxTokens` covers those entries only. Each side can add up to `overlap` whole entries and at most 8,192 estimated tokens. `estimatedTokens` includes this context (six UTF-8 bytes per token). If one entry exceeds `maxTokens`, `chunk` and `prepare` fail with `invalid_arguments`. On `output_limit`, reduce overlap or pass fewer entries.

## Examples

### Revisit a discussion from before compaction

Map the conversation, then use the ranges to read the passages you need.

```js
import { printText } from "@tau/core";
import { chapters } from "@tau/transcript";

const { chapters: index } = await chapters();
for (const { epoch, firstIndex, lastIndex, title, points } of index) {
  printText(`${epoch}:${firstIndex}–${lastIndex} ${title}\n${points.join("\n")}`);
}
```

For example, `2:39–96` gives `read({ epoch: 2, from: 39, to: 96, roles: ["user", "assistant"] })` for the discussion. Omit `roles` to include tool results.

### Investigate a worker's Bash failures

Find the worker's `agentId` with `tree()`. Match results by call ID because one message can issue several commands, and a call and its result can fall on different pages.

```js
import { input, printText } from "@tau/core";
import { read, readContent } from "@tau/transcript";

const { agentId } = input;
const pages = [];
let before;
do {
  const page = await read({ agentId, toolName: "bash", before });
  pages.unshift(page.entries);
  before = page.hasEarlier ? page.entries[0].id : undefined;
} while (before);

const commands = new Map();
for (const entry of pages.flat()) {
  if (entry.role === "assistant") {
    const blocks = entry.content ?? await readContent(entry.id, { agentId });
    for (const b of blocks) {
      if (b.type === "toolCall" && b.name === "bash") commands.set(b.id, b.arguments?.command);
    }
  } else if (entry.role === "toolResult" && entry.outcome !== "succeeded") {
    const command = commands.get(entry.toolCallId);
    printText(`${entry.id} ${entry.outcome}: ${command ?? entry.toolCallId}`);
  }
}
```

Open the output of a failed command with `get(id, { agentId })`.

### Recover a screenshot from an earlier message

Given the message ID, display its images even if `read` returned only a preview.

```js
import { input, printImage } from "@tau/core";
import { readContent } from "@tau/transcript";

for (const block of await readContent(input.id)) {
  if (block.type === "image") await printImage(block);
}
```
