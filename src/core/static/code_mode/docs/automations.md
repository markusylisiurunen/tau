# @tau/automations

Manage the live session's automations. They keep the session open after disconnect but start disabled after a host restart. Use `await list()` to see available definitions and instances. `inspect(id)`, `disable(id)` and `run(id)` return one status. `run` starts a single execution immediately. `disable` also cancels a running program.

```js
import { enable } from "@tau/automations";
await enable("watch", { id: "tau-ci", input: { repo: "tau" } });
await enable({ file: "./check.js", id: "check", execution: { type: "interval", every: "5m" } });
```

Pass a discovered name and optional overrides, or an object with `id` and exactly one of `path` (definition directory), `file` (saved .js program), `code` (inline JavaScript). `input` is JSON for `@tau/core`. Supply `execution` for code or file, or to override a definition:

```ts
type Execution =
  | { type: "continuous" }
  | { type: "interval"; every: string } // positive integer plus s, m, h or d; first run immediately
  | { type: "cron"; expression: string; timezone?: string }
  | { type: "once"; at: string }; // ISO timestamp with offset
```

Inside an automation, `await context()` returns `name`, `instanceId`, `runId`, `stateDir` (persists per session and instance), `tempDir` (removed after this run), and optional `scheduledAt`. Use `@tau/files` for state and `@tau/notifications` to request work. Check `error` and `output` on the status for the last result. A failure is not a request to restart a user-enabled program.
