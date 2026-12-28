# Node SDK

The Node SDK creates and controls Tau sessions over the [session protocol](session-protocol.md). See the exported types for all options and results.

```sh
npm install @markusylisiurunen/tau
```

Tau is an ES module package and requires Node.js 26 or newer. Everything you need is exported from `@markusylisiurunen/tau/sdk`.

## Run a session

```ts
import { createTauSdkClient } from "@markusylisiurunen/tau/sdk";

const client = await createTauSdkClient();
try {
  const session = await client.sessions.create({
    executionEnvironment: { kind: "local", cwd: process.cwd() },
    attributes: { source: "my-app" },
  });
  const { messageId } = await session.send("Summarize the current changes.");
  const reason = await session.waitForIdle();
  console.log(messageId, reason?.status);
} finally {
  await client.close();
}
```

`cwd` must be an absolute path in the execution environment, which can also be `{ kind: "fly-sprite", spriteName, cwd }`.

Await `send()` before `waitForIdle()`. A send resolves once Tau saves the input. Until then, the main agent may still be idle, so the wait can return immediately with the previous idle reason.

`waitForIdle()` reports why the main agent stopped, not the outcome of one message. It returns `null` before the first run. Otherwise `reason.status` is `completed`, `interrupted`, `failed`, or `blocked`. Failures and blocks include a `message`.

Workers can still be running when the wait ends. [`reload()`](sessions.md#reload) requires all agents to be idle.

## Notify an agent and enable automations

```ts
await session.notify({ title: "CI failed", body: "Investigate run 123." });
await session.automations({
  action: "enable",
  options: { name: "watch", id: "tau-ci", input: { repo: "tau" } },
});
```

Send an array to notify once about several events. For a reminder, add `at` with a time zone offset. To cancel it before it’s due, pass its ID from `session.state.inbox` to `await session.cancelNotification(id)`. After reopening a session, call `await session.processPendingNotifications()` to resume automatic delivery and start a turn if work is pending.

Set `automations: false` at session creation to disable [automations](code-mode.md#automations) for agents and clients, independently of `notifications`. This choice survives restarts. Check `session.state.automationsEnabled` for availability and `session.state.automations` for active instances. Use `{ action: "list" }` to include definitions on disk. After a host restart, re-enable instances with their original options. Repeating an identical enable request while active does nothing.

`await session.listAutomationRuns()` lists running and recently finished runs. Pass an instance ID to filter, for example `session.listAutomationRuns("tau-ci")`. `await session.readAutomationRun(runId)` includes captured `output` and a `truncated` flag. Run history lasts only while the session stays loaded.

## Choose a client

| Function | Host | When to use it |
| --- | --- | --- |
| `createTauSdkClient(options?)` | In your process | Your application runs Tau itself. Closing the client saves sessions and stops the host. |
| `createTauSdkWebSocketClient({ url, authToken?, ... })` | `tau serve` | You share a long-running host. Closing only ends the connection. |
| `createTauSdkClientFromTransport(transport)` | Your choice | You bring your own `SessionProtocolTransport`. |

Sessions read configuration from their execution environment. Pass `onDiagnostic` to the in-process client for configuration warnings and history failures. The host does not write them to stdout or stderr.

## Use a session

`client.sessions.create(input)` and `client.sessions.observe(id)` both return an observed session. Use `client.sessions.list()` to find IDs.

| Purpose | Members |
| --- | --- |
| Send input | `send`, `retry`, `cancelPendingMessages` |
| Stop work | `interrupt`, `interruptSubagent` |
| Read state | `state`, `subscribe`, `waitForIdle`, `subagentActivities` |
| Change settings | `setPersona`, `setReasoning`, `setAutoCompactThreshold`, `reload` |
| Manage notifications | `notify`, `cancelNotification`, `processPendingNotifications` |
| Manage automations | `automations`, `listAutomationRuns`, `readAutomationRun` |
| Manage context | `compact` |
| Use the environment | `exec`, `autocompletePaths`, `resolvePrompt` |
| Call a model | `sample`, `createEphemeralContext`, `submitEphemeralThread`, `closeEphemeralContext` |
| Finish | `unobserve` |

`exec` runs a command in the execution environment without adding it to the conversation:

```ts
const result = await session.exec("git status --short", { timeoutMs: 10_000 });
```

`sample` runs a standalone call with the main agent's model and only the context you pass, and it never changes the session. Ephemeral contexts run separate agent threads that are not saved, for side tasks such as answering a question about a diff.

`session.send(text)` steers the agent before its next model call. Use `{ mode: "queue" }` for a separate request. Both start work when idle. `{ mode: "record" }` adds text without starting work. See [sending input](session-protocol.md#sending-input) for cancellation and delivery rules.

If you might need to retry a send after a disconnect, pass a key on the first attempt: `session.send(text, { clientKey: "workflow-123" })`. Reuse it in the same session to get the original `messageId` if Tau accepted the input, even after cancellation or restart.

## Follow live state

Render from the read-only `session.state`. Keep sends in flight separate from input the host has accepted but not yet used, in `mainAgent(state).pendingUserMessages.messages`. `subscribe` calls you immediately and on each change:

```ts
import { mainAgent } from "@markusylisiurunen/tau/sdk";

const session = await client.sessions.observe(id);
const stop = session.subscribe((state, change) => {
  const main = mainAgent(state);
  console.log(main.lifecycle, main.settings, change?.type);
});
```

`change` is `null` at subscription. Later calls include `previous` and a `type`:

- `"events"`: `change.events` is the ordered batch that produced `state`.
- `"resync"`: the SDK replaced the snapshot after a gap. Rebuild your view from `state` because events may be missing.

`state.unavailable[agentId]` explains why an agent cannot run. If the main agent becomes unavailable while marked `"running"`, `waitForIdle()` rejects but you can still read `state`. [Reopen the session](sessions.md#what-survives) to recover.

A lost connection or failed resync ends the observation. Pass a second callback to `subscribe` to handle that error. `stop()` removes just that listener. Observing the same ID twice on one client returns the same session, so `unobserve()` ends both observations.

`onSubagentActivities` sends the current activity state and each update. `onEphemeral` carries temporary feedback and thread updates that can be missed.

For [display](session-protocol.md#session-state), use `getTauUserDisplayText` to hide leading `<system>` blocks in user text.

## Provide client tools

Pass `clientTools` to give the model tools that run in your process:

```ts
const client = await createTauSdkClient({
  clientTools: [
    {
      schema: {
        name: "workspace_status",
        description: "Report the Git status of the workspace.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        executionTimeoutMs: 60_000, // null for no deadline
      },
      execute: async (args, context) => {
        const status = await context.executionEnvironment.exec(
          "git status --short",
          {
            signal: context.signal,
          },
        );
        return { content: status.output || "Working tree is clean." };
      },
    },
  ],
});
```

The handler runs in your process, and `executionEnvironment.exec` runs on the session's machine. Return a string or `{ content, presentation? }`, or `{ ok: false, error }` for a handled failure. An optional `describe` function customizes the running tool card. See [client tools](client-tools.md).

`createTauCodeModeClientTool` gives the model a [code mode](code-mode.md) sandbox for an API you define. Programs import a module named after the tool and can read its `documentation` with `docs(name)`. They have 60 seconds to finish unless you set `timeoutMs`:

```ts
const tickets = createTauCodeModeClientTool({
  name: "tickets",
  description: "Read support tickets with JavaScript.",
  documentation:
    "# tickets\n\n`get(id: string): Promise<Ticket>` reads one ticket.",
  api: {
    get: async ([id], { signal }) => ticketClient.get(String(id), { signal }),
  },
});
// A program the model writes:
// import { get } from "tickets";
// import { printText } from "@tau/core";
// printText((await get("T-42")).title);
```

## Host a diff review

`startTauSdkDiffReview` serves the browser review interface for an observed session, without opening a browser:

```ts
const review = await startTauSdkDiffReview({
  session,
  source: { kind: "git_diff", diffArgs: ["main...HEAD"] },
});
console.log(review.url);
try {
  const result = await review.result;
  if (result.status === "returned") console.log(result.outcome, result.review);
} finally {
  await review.close();
}
```

The server listens on loopback and has no authentication, so put it behind a protected proxy to expose it. Pass `storage` to save review state and `onSubmit` to save a submission before the browser sees success.

## Errors and closing

Errors extend `TauSessionClientError`. `TauSessionProtocolResponseError` means the host returned an error, so branch on its `code`. `TauTransportError` means the connection failed.

Use `session.interrupt()` for the main agent or manual compaction, `interruptSubagent(id)` for a worker, and an `AbortSignal` for `session.exec`. Always call `client.close()` in `finally`. It rejects open requests and waits for running client tool handlers.

Use `await client.sessions.loadStatus(id)` to see what keeps a session loaded without attaching to it. When `collect(id)` returns `disposed: false`, its `status` gives the same breakdown.

Before deleting a session's workspace, use `client.sessions.setRetention` and `client.sessions.collect` to [confirm the session is unloaded](session-protocol.md#keeping-a-session-loaded).
