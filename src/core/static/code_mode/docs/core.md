# Code programs and @tau/core

A program is JavaScript that imports the packages listed in the tool description. Use one to chain dependent calls, run independent calls in parallel with `Promise.all`, and print only what your answer needs.

```js
import { printText } from "@tau/core";
import * as bash from "@tau/bash";

const [branch, status] = await Promise.all([
  bash.text("git branch --show-current", { timeout: 5000 }),
  bash.text("git status --short", { timeout: 5000 }),
]);
printText(`${branch.trim()}\n${status || "clean"}`);
```

## How programs run

- Programs are ES modules with static imports and top-level `await`. Import named functions, or a namespace such as `import * as bash from "@tau/bash"` when names are generic. Programs can also import `.js` files, as described under saved programs. Node built-ins, npm packages, dynamic `import()`, `require`, `fetch`, timers, and `console` are unavailable.
- Each call starts a fresh program, so nothing carries over between calls. The return value is ignored, and only printed output comes back, with the middle omitted if the text exceeds the selected `outputSize`.
- Package functions return promises unless their signature shows otherwise. Arguments and results are JSON values, except for `Uint8Array` bytes, which pass through unchanged, and the iterables of text chunks in `@tau/files`. Object properties set to `undefined` are dropped from arguments.
- A failed call rejects with an `Error`. Arguments that do not match the reference fail with `code: "invalid_arguments"` before anything happens, and each reference lists the other codes its package uses. An uncaught error ends the program, and what it printed so far still comes back.
- Some capabilities can be unavailable to you, such as starting subagents or web search. Your instructions list any that are. A call that needs one fails with `code: "unavailable"`, and an option that depends on one defaults to what you actually get.
- When a program times out or is cancelled, its pending calls are cancelled too. Completed side effects stay, so check what a mutation did before you repeat it.

| Limit | Value |
| --- | --- |
| Source files | 64 per program, 1 MiB each, 8 MiB in total |
| Package calls | 32 at a time |
| Arguments or result of one call | 64 MiB |
| Printed images | 16 per program |

A result over the size limit fails instead of being truncated, so request less with filters, pagination, or file paths when a result could be large.

## Saved programs

A saved program runs with `file` in place of `code` and takes its arguments from `input`. Programs share code through absolute or relative `.js` imports. Relative paths resolve from the importing file, or from the working directory for inline code.

```js
// .agents/skills/audit/audit.js
import * as bash from "@tau/bash";
import { input, printText } from "@tau/core";
import { formatFindings } from "./lib/format.js";

const output = await bash.text("npm audit --json || true", { workingDirectory: input.project, timeout: 60_000 });
printText(formatFindings(JSON.parse(output), input.limit));
```

In a saved program or imported file, `import.meta.filename` is the file's absolute path and `import.meta.dirname` is its directory. For example, pass `` file: `${import.meta.dirname}/watch.js` `` to `@tau/automations` to run a sibling script. Inline code has neither property.

## @tau/core

```ts
const input: JsonValue; // the tool call's input, or null
function sleep(milliseconds: number): Promise<null>; // cancelled when the program stops
function printText(text: string): void;
function printImage(image: Uint8Array | { data: string; mimeType: string }): Promise<void>;
function truncate(text: string, limit: TruncateLimit): string;
function docs(page?: string): Promise<string>;

type TruncateLimit = ({ maxChars: number } | { maxLines: number }) & {
  keep?: "head" | "tail" | "both"; // default "both"
};
```

- `printText` accepts only strings. Any other value, such as an object, array, or number, throws a `TypeError`. Select the fields you need and format them as short lines, including the IDs you will use in later calls. Use `JSON.stringify` on selected values only when their structure matters.

  ```js
  printText(issues.map((issue) => `${issue.number} ${issue.title}`).join("\n")); // works
  printText(issues); // throws
  ```
- `printImage` forwards JPEG, PNG, or WebP bytes, or a block with base64 `data` such as MCP tools return. Await it. Text and images come back in the order you print them. Never print base64 data as text.
- `truncate` shortens text to a positive number of characters or lines. The `…` marker does not count toward the limit, and in line mode it takes its own line. Text that fits comes back unchanged.
- `docs()` returns this page. `docs(name)` returns the reference of an available package, or another page the tool description names.

`docs` fails with `unknown_page` for any other name.
