# Code program examples

Each recipe combines several packages for a realistic task. Single-package examples are in each package's reference. Adapt names, paths, and limits to the task.

## Summarize several pages in parallel

`@tau/web` and `@tau/models`. Fetch the pages in one call, then summarize each one concurrently and report pages that failed.

```js
import { input, printText } from "@tau/core";
import { chat } from "@tau/models";
import { fetch } from "@tau/web";

const { results, statuses } = await fetch(input.urls, { text: { maxCharacters: 8_000 } });
const summaries = await Promise.all(results.map(async (page) => {
  const { answer, status } = await chat(`Summarize in three bullets:\n\n${page.text}`, {
    model: "MODEL_ID", // from list().chat
  });
  return `${page.title} (${page.url})\n${answer ?? `no summary: ${status}`}`;
}));
printText(summaries.join("\n\n"));
for (const { id, status } of statuses) if (status === "error") printText(`failed: ${id}`);
```

## Fix a failing test and show the diff

`@tau/files` and `@tau/bash`. A failed `run` is data, so the program decides what to print.

```js
import * as bash from "@tau/bash";
import { printText, truncate } from "@tau/core";
import * as files from "@tau/files";

await files.edit("src/date.js", [{ oldText: "getYear()", newText: "getFullYear()" }]);
const result = await bash.run("npm test -- date 2>&1", { timeout: 300_000 });
printText(await bash.text("git diff -- src/date.js", { timeout: 5000 }));
printText(result.exitCode === 0 ? "tests pass" : truncate(result.stdout, { maxLines: 60, keep: "tail" }));
```

## Classify a CI failure

`@tau/bash` and `@tau/models`. A schema turns the model's answer into fields the program can format.

```js
import * as bash from "@tau/bash";
import { input, printText, truncate } from "@tau/core";
import { chat } from "@tau/models";

const log = await bash.text(`gh run view ${Number(input.runId)} --log-failed`, { timeout: 30_000 });
const { status, answer } = await chat(
  `Why did this CI run fail?\n\n${truncate(log, { maxLines: 400, keep: "tail" })}`,
  {
    model: "MODEL_ID", // from list().chat
    schema: {
      type: "object",
      properties: {
        cause: { type: "string", enum: ["test", "build", "lint", "infrastructure", "flaky"] },
        summary: { type: "string" },
        files: { type: "array", items: { type: "string" } },
      },
      required: ["cause", "summary", "files"],
      additionalProperties: false,
    },
  },
);
if (status !== "complete") throw new Error(`no classification: ${status}`);
printText(`${answer.cause}: ${answer.summary}\n${answer.files.join("\n")}`);
```

## Trace a decision through a long discussion

`@tau/history` and `@tau/models`. Given a past `sessionId`, a `topic` such as “offline sync” and a chat `model` from `list().chat`, build a timeline with citations. Overlap helps interpret replies that refer to the previous chunk. Only rows in the current range get citation IDs.

```js
import { input, printText } from "@tau/core";
import { read, chunk } from "@tau/history";
import { chat } from "@tau/models";

const messages = [];
let cursor;
do {
  const page = await read(input.sessionId, { cursor });
  messages.push(...page.entries.filter(e => e.type === "user" || e.type === "assistant"));
  cursor = page.nextCursor;
} while (cursor);

for (const { chunks, entryIds } of await chunk(messages, { overlap: 4 })) {
  for (const { text, firstIndex, lastIndex } of chunks) {
    const excerpt = text.replace(/^\d+(?=\t)/gm, i =>
      i >= firstIndex && i <= lastIndex ? entryIds[i] : "context");
    const { answer, status } = await chat(`Topic: ${input.topic}\n\nConversation:\n${excerpt}`, {
      model: input.model,
      system: `Trace how the discussion of the topic evolved in this excerpt.
Distinguish proposals from decisions. Include reasons, objections and later revisions.
Cite the entry ID at the start of each row. Use context rows only to interpret other rows.
If the topic doesn't come up, say so.`,
    });
    if (status !== "complete") throw new Error(`${firstIndex}–${lastIndex}: ${status}`);
    printText(answer);
  }
}
```

Read the results in order and check the original wording of key passages with `get(id, { sessionId })`.

## Compare two agents' reviews

`@tau/transcript` and `@tau/models`. Two reviewers reached different conclusions. Compare their assignments and reasoning to see whether they made different assumptions. Pass their `agentIds` and a chat `model` from `list().chat`.

```js
import { input, printText } from "@tau/core";
import { read, get, format } from "@tau/transcript";
import { chat } from "@tau/models";

async function review(agentId) {
  const pages = [];
  let before;
  do {
    const page = await read({ agentId, roles: ["user", "assistant"], before });
    pages.unshift(page.entries);
    before = page.hasEarlier ? page.entries[0].id : undefined;
  } while (before);

  const messages = [];
  for (const entry of pages.flat()) {
    messages.push(entry.truncated ? await get(entry.id, { agentId }) : entry);
  }
  const windows = await format(messages);
  return windows.map(({ epoch, text }) => `Agent ${agentId}, window ${epoch}:\n${text}`).join("\n\n");
}

const reviews = await Promise.all(input.agentIds.map(review));
const { answer, status } = await chat(reviews.join("\n\n"), {
  model: input.model,
  system: `Compare the two reviews. Separate differences in scope from conflicting claims.
For each disagreement, cite both sides by agent ID, window and entry index.
Suggest a check that would settle it.`,
});
if (status !== "complete") throw new Error(`comparison: ${status}`);
printText(answer);
```

Open a cited entry with `read({ agentId, epoch, from: index, to: index })`. Expand the range to see surrounding messages and tool results.

If the reviews are too long for one call, use `chunk` as in the decision timeline above. Extract each reviewer's claims and citations across all windows, then compare those accounts.

## Write an MCP query to a report

`@tau/mcp` and `@tau/files`. The tool's schema was read with `describeTool` in an earlier program. The report goes to a file, and only a summary is printed.

```js
import { printText } from "@tau/core";
import * as files from "@tau/files";
import { callTool } from "@tau/mcp";

const result = await callTool("tracker", "search_issues", { query: "label:bug state:open", limit: 50 });
if (result.isError) {
  throw new Error(result.content.find((block) => block.type === "text")?.text ?? "search failed");
}
const issues = result.structuredContent?.issues ?? [];
const lines = issues.map((issue) => `- ${issue.id} ${issue.title} (${issue.assignee ?? "unassigned"})`);
const { path } = await files.writeText("reports/open-bugs.md", `# Open bugs\n\n${lines.join("\n")}\n`);
printText(`${issues.length} issues written to ${path}`);
```

## Read a documentation page as Markdown

`@tau/web` and `@tau/bash`. Prefer a Markdown version when the site offers one, and fall back to extracted text. The URL reaches `curl` through `stdin`, not through the command line.

```js
import * as bash from "@tau/bash";
import { input, printText, truncate } from "@tau/core";
import { discover, fetch } from "@tau/web";

const { markdown } = await discover(input.url);
const text = markdown.length
  ? await bash.text('curl -fsSL -H "Accept: text/markdown" "$(cat)"', { stdin: markdown[0].url, timeout: 30_000 })
  : (await fetch(input.url, { text: true })).results[0]?.text ?? "";
printText(truncate(text, { maxChars: 6_000 }));
```
