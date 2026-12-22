# @tau/automations

Manage the live session's automations. They keep the session open after disconnect but start disabled after a host restart. Use `await list()` to see available definitions, any `diagnostic` for invalid ones and up to 64 active instances. `inspect(id)`, `disable(id)` and `run(id)` return one status. `run` starts a single execution immediately. `disable` cancels a running program. Stopped instances disappear. To restart one, supply its definition and options again.

```js
import { enable } from "@tau/automations";
await enable({ name: "watch", id: "tau-ci", input: { repo: "tau" } });
await enable({
  file: "./check.js",
  id: "check",
  execution: { type: "interval", every: "5m" },
});
```

Pass the `name` of a discovered definition, with an optional `id`, or pass `id` and exactly one of `path` (definition directory), `file` (saved .js program), `code` (inline JavaScript). `input` is JSON for `@tau/core`. Supply `execution` for code or file, or to override a definition:

```ts
type Execution =
  | { type: "continuous" }
  | { type: "interval"; every: string } // positive integer plus s, m, h or d; first run immediately
  | { type: "cron"; expression: string; timezone?: string }
  | { type: "once"; at: string }; // future ISO timestamp with offset
```

For a local time such as 09:00 in Helsinki, set `timezone` to an IANA name like `Europe/Helsinki`. The default may differ from the user’s time zone.

Inside an automation, `await context()` returns `name`, `instanceId`, `runId`, `stateDir` (persists per session and instance), `tempDir` (removed after this run), and optional `scheduledAt`. Use `@tau/files` for state and `@tau/notifications` to request work. A failure is not a request to restart a user-enabled program.

## Run history

`await listRuns()` lists running and recently finished runs. Filter by instance with `await listRuns({ automation: "tau-ci" })`. Each summary has `id`, `instanceId`, `status`, `startedAt` and, on completion, `finishedAt` (Unix milliseconds). `await readRun(id)` also returns captured text as `output` and a `truncated` flag. Use the run ID in a failure notification to investigate that execution even after a later success. The live session retains up to 8,192 completed runs or 64 MiB, oldest evicted first.
