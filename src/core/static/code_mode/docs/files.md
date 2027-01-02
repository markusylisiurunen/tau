# @tau/files

Read, write, and edit files. Paths resolve like the file tools, from the working directory or as absolute paths.

Use `readText` and `writeText` by default:

```js
import { printText } from "@tau/core";
import * as files from "@tau/files";

const issues = JSON.parse(await files.readText("data/issues.json"));
const open = issues.filter((issue) => issue.state === "open");
const report = open.map((issue) => `- ${issue.id} ${issue.title}\n`).join("");
const { path } = await files.writeText("reports/open-issues.md", report);
printText(`${open.length} open issues written to ${path}`);
```

To change specific passages, use `edit`:

```js
import * as files from "@tau/files";

await files.edit("docs/quickstart.md", [
  { oldText: "npm run dev", newText: "npm start" },
  { oldText: "port 3000", newText: "port 4000" },
]);
```

## API

```ts
function readText(path: string): Promise<string>;
function readBytes(path: string): Promise<Uint8Array>;
function writeText(path: string, text: string): Promise<Written>;
function writeBytes(path: string, bytes: Uint8Array): Promise<Written>;
function edit(path: string, edits: Edit[]): Promise<{ path: string; edits: number }>;
function readTextChunks(path: string): AsyncIterable<string>; // not a promise
function writeTextChunks(path: string, chunks: AsyncIterable<string> | Iterable<string>): Promise<Written>;

type Written = { path: string; bytes: number }; // the resolved path
type Edit = { oldText: string; newText: string };
```

Writes create missing parent directories and replace existing files. `edit` applies up to 128 edits in order: each `oldText` must match exactly once, including whitespace, in the text left by the edits before it. The file is written only if every edit applies, and separate calls commit independently.

The chunk functions are for text files over 16 MiB, the limit for every other function here. Process larger binary files with Bash.

## Text files over 16 MiB

`readTextChunks` and `writeTextChunks` stream UTF-8 text of any size. This copies the error lines of a large log:

```js
import * as files from "@tau/files";

async function* errorLines() {
  let rest = "";
  for await (const chunk of files.readTextChunks("logs/server.log")) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop(); // may continue in the next chunk
    for (const line of lines) if (line.includes("ERROR")) yield `${line}\n`;
  }
  if (rest.includes("ERROR")) yield rest;
}
await files.writeTextChunks("logs/errors.log", errorLines());
```

Chunks can end anywhere, even mid-line, and the ones you yield can be any length. Joined, they match the file exactly, including any BOM and the original newlines. Process them as they arrive, because collecting them all can run the program out of memory.

Reads are not snapshots: they include text appended between chunks, and in-place edits can mix old and new text.

`writeTextChunks` checks the destination before consuming your iterable and replaces the file atomically once every chunk is written. It fails if it detects that the destination changed in the meantime.

If the write fails or is cancelled before the replacement, the destination stays as it was. If interrupted during replacement, the new file may already be in place. If Tau warns that the write may still complete, checking the file once is not enough to know whether it is safe to retry.

## Errors

| `code` | Meaning |
| --- | --- |
| `invalid_utf8` | `readText`, `readTextChunks`, or `edit` found bytes that are not UTF-8. `readTextChunks` can yield valid chunks first. |
| `file_too_large` | The file, or the content to write, exceeds 16 MiB. Does not apply to the chunk functions. |
| `edit_no_match` | An `oldText` does not occur in the file. |
| `edit_ambiguous` | An `oldText` occurs more than once. |

Other failures, such as a missing file, throw with the system's message.
