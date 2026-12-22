# Code mode

The `code` tool runs a JavaScript program that combines Tau capabilities in one call. The agent uses it to pass results between calls, run independent work in parallel, and print only what its answer needs.

Every program can import `@tau/core`, which holds the program's input, output, and docs. Every agent can also import the other packages, such as `@tau/bash`, `@tau/web`, or `@tau/models`, though some calls fail when a capability is [unavailable](tools.md). Programs have no file, network, credential, or process access of their own, only what those packages provide.

```js
import * as bash from "@tau/bash";
import { printText } from "@tau/core";

const status = await bash.text("git status --short", { timeout: 5000 });
printText(status || "Working tree is clean.");
```

The agent loads the reference for each package when it needs it, so you do not need to learn the APIs to use Tau. To read them yourself, for example when writing or reviewing a saved program, ask the agent to print `docs()` from `@tau/core`, a package reference such as `docs("@tau/web")`, or `docs("examples")`.

## Saved programs

A skill can ship a reviewed program, which the agent runs with `file` in place of inline code and a JSON `input` of up to 16 KiB. Programs share code through absolute or relative `.js` imports:

```js
// .agents/skills/audit/audit.js
import { input, printText } from "@tau/core";
import { report } from "./lib/report.js";

printText(report(input.project, input.limit));
```

```js
code({
  file: ".agents/skills/audit/audit.js",
  timeout: 60_000,
  input: { project: "checkout", limit: 100 },
});
```

## Background programs

With `background: true`, `code` returns a job ID right away and the program has no overall deadline. The code job tools work like the [Bash job tools](tools.md#background-jobs). Stopping a program does not stop the Bash jobs or subagents it started.

Foreground programs, background jobs and automations can send notifications through `@tau/notifications`. For automatic notification when a background job succeeds or fails, set `notifyOnCompletion: true`. A notification can start a model turn even after you disconnect. [Session notifications](session-protocol.md) must be enabled. The inbox survives a host restart, but jobs stop. After recovery or interruption, pending notifications wait for the next user turn or an explicit [SDK](sdk.md) wake-up.

## Automations

The terminal shows active automations above the editor: ○ waiting, ● running, ⊗ last run failed. Next runs use your local time. Choose `/enable-automation`, `/disable-automation` or `/run-automation`, then scroll or type part of a name and press Enter. In Telegram, send `/automations`, tap an action and pick a program.

Put `automation.json` and `index.js` in an `automations/<name>/` directory under any [configuration directory](configuration.md), for example `.tau/automations/summary/`. The nearest definition wins. For example, to review commits on weekdays, create `summary` with this definition:

```json
{
  "execution": {
    "type": "cron",
    "expression": "0 9 * * 1-5",
    "timezone": "Europe/Helsinki"
  }
}
```

```js
import { notify } from "@tau/notifications";
await notify({
  title: "Daily summary",
  body: "Summarize commits from the last 24 hours.",
});
```

Run `summary` once to try it, or enable it to follow the schedule. Each run reads the current file. Disabling an automation cancels the current run and its schedule. Interrupting the agent leaves automations running.

Cron schedules use the Tau host’s time zone unless you specify `timezone`. `continuous` starts immediately and stops when the program exits. For `once`, set `at` to a future ISO timestamp with an offset. An interval such as `{ "type": "interval", "every": "5m" }` runs immediately and then every five minutes. Tau skips any scheduled run, including a one-off, if the same automation is still running. Recurring schedules continue after failures. Each failure notifies the main agent when notifications are enabled.

Up to 64 active automations keep a session open on a running host. Their inline code and JSON inputs share a 64 MiB limit. Finished and disabled instances leave the active list. The agent can inspect captured logs through `listRuns()` and `readRun(id)` in `@tau/automations`. The session keeps up to 8,192 completed runs or 64 MiB, whichever fills first. Recovery clears run history and leaves automations off.

## Your own APIs

An SDK program or client tool command can give the model its own API in the same sandbox. See [client tools](client-tools.md#code-mode-tools).
