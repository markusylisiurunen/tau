# Session protocol

Clients use this WebSocket protocol to control sessions on `tau serve`. Node applications can use the [SDK](sdk.md) instead. For exact field types, see `src/protocol/session_protocol.ts` in the [source](https://github.com/markusylisiurunen/tau).

## Messages

Each WebSocket text message is one JSON object. Authentication and deployment are in [remote sessions](remote-sessions.md). The server speaks first, and the versions must match exactly:

```json
{ "version": 23, "type": "ready", "methods": ["initialize", "session.create"] }
```

Check `version` before sending `initialize`, optionally advertising client tools:

```json
{
  "version": 23,
  "type": "request",
  "id": "init-1",
  "method": "initialize",
  "params": { "client": { "name": "acme-editor", "version": "1.4.0" } }
}
```

Route responses by request `id` and updates by `sessionId`. Updates can arrive before a request returns. A response carries either `ok: true` and a `result`, or `ok: false` and an `error`:

```json
{
  "version": 23,
  "type": "response",
  "id": "req-42",
  "ok": false,
  "error": { "code": "busy", "message": "..." }
}
```

Error codes are `parse_error`, `invalid_request`, `method_not_found`, `invalid_params`, `not_found`, `busy`, `cancelled`, and `internal_error`. Branch on the code, never on the message.

## Session state

```ts
// session.create
type CreateParams = {
  executionEnvironment:
    | { kind: "local"; cwd: string; env?: Record<string, string> }
    | { kind: "fly-sprite"; spriteName: string; cwd: string };
  attributes: Record<string, string>; // required, can be empty
  personaId?: string;
  reasoning?: Reasoning;
  autoCompactThresholdTokens?: number | null;
  notifications?: boolean; // default true
  automations?: boolean; // default true
};
type CreateResult = { sessionId: string };
```

By default, workers, [code programs](code-mode.md#background-programs) and session clients can wake the main agent. Set `notifications: false` to prevent automatic turns. Set `automations: false` separately to prevent agents and clients from starting session automations.

After `session.create`, call `session.observe` to start updates. Install the returned `snapshot` and `subagentActivities` before processing later messages. Several clients can change the same session, so render observed state instead of predicting the effect of commands.

The main agent is `snapshot.agents[snapshot.sessionId]`. Its `parentId` is `null`. Each worker's `parentId` identifies the agent that started it. Each agent has its own `model`, `settings`, `lifecycle`, `idleReason`, and `pendingUserMessages`.

`snapshot.unavailable[agentId]` explains why an agent cannot run. If the host cannot save the final state, the agent can be unavailable while still marked `"running"`. Stop waiting for `agent.idle` and [reopen the session](sessions.md#what-survives).

For `runtime: "native"`, the last window is current. Render `timeline.items` in order, looking up messages in `windows[].entries` and the streaming `draft`. Look up tools and operations in `tools` and `operations`. Hide [leading system blocks](instructions-and-skills.md#hidden-system-blocks) in user text. External workers keep their conversations outside Tau.

## Applying updates

Ignore a `session.delta` if `toRevision` is at or below your snapshot's `revision`. When `fromRevision` matches, apply `events` in order as one batch and advance to `toRevision`. Timestamps are Unix milliseconds, not a sort key.

```json
{
  "version": 23,
  "type": "session.delta",
  "sessionId": "...",
  "fromRevision": 8,
  "toRevision": 9,
  "events": [
    {
      "type": "assistant.textCompleted",
      "timestamp": 1797500000000,
      "agentId": "...",
      "messageId": "...",
      "contentIndex": 0,
      "block": { "type": "text", "text": "Done." }
    }
  ]
}
```

If `fromRevision` differs from your revision or a batch fails to apply, buffer incoming deltas while you request `session.snapshot`. Reject a snapshot older than the triggering `toRevision`. Skip deltas it already covers and apply the rest in order. Fetch again on another gap. Show the replacement only when caught up.

`assistant.preview` can append to or replace draft text and thinking independently. `assistant.completed` gives the final block order and can reference earlier `assistant.textCompleted` and `tool.called` blocks by index.

A `tool.completed` result can arrive before the assistant finishes. Use `tools[toolCallId].status` for the outcome. Normally `tool.recorded` adds the result after the assistant message. If the assistant response failed or was interrupted, `toolRecovery.recorded` instead groups the results in `recoveredResults` on a recovery entry. For a cancelled call, `cancellation` distinguishes `notStarted` from `mayHaveRun`.

`context.compacted` closes the current window at `throughMessageId`. The new window starts with the handoff, followed by any entries after that boundary.

Two channels carry live updates outside the snapshot:

- `session.subagentActivities` carries `events` (`agent.set`, `agent.remove`) with its own revision.
- `session.ephemeral` carries temporary footer feedback and ephemeral thread updates. These can be missed.

## Sending input

```json
{
  "version": 23,
  "type": "request",
  "id": "req-43",
  "method": "session.send",
  "params": {
    "sessionId": "...",
    "text": "Fix the tests",
    "mode": "steer",
    "clientKey": "task-17"
  }
}
```

The host saves new input and publishes it before returning `{ messageId }`. A `clientKey` is optional. If you lose the response, resend with the same key in the same session. `snapshot.clientKeys` maps each accepted key to its original ID, even after cancellation, compaction, or restart. Use a new key for new input.

- `steer` adds all waiting instructions to the next model call.
- `queue` takes one message when the agent would otherwise stop.
- `record` adds text without starting work. During a run, the agent records it before the next model call or when the run ends.

Both `steer` and `queue` start an idle agent. `input.accepted` adds `{ id, mode, content }` to `pendingUserMessages.messages`, with `content` as text blocks. `input.recorded` moves the message into the native conversation by ID and supplies `content` only if it changed.

`input.cancelled` removes messages by ID. Interrupt and cancellation return only the steering and queued messages they removed. Notes sent with `record` stay in the conversation.

`idleReason.status` reports why the agent stopped: `completed`, `interrupted`, `failed`, or `blocked`. The reason applies to the agent, not an individual message. `idleReason` is `null` before the first run and while running. An idle main agent can have running workers or a `manualCompaction` in `operations`.

## Client tools

A client that advertised a tool receives `session.clientTool.call`. Answer with `session.clientTool.ack` before `ackDeadlineMs`, and start work only after it returns `{ accepted: true }`. Then send one `session.clientTool.result`. If `session.clientTool.cancel` arrives, stop and send no result.

## Keeping a session loaded

A client observing a session, active retention, running work, enabled automations and future reminders each keep a session loaded. `session.setRetention` keeps an unattached session and its idle subagents available for a period. Retention exists only in memory and ends when the host shuts down.

`session.loadStatus` checks the host without opening or observing the session. For `state: "loaded"`, `holds` reports client count, retention deadline, active automations and future reminders. `work` reports the main agent, subagents, background jobs, pending job output and other operations.

Before deleting files that a session uses:

1. Clear retention with `durationMs: null`, and unobserve.
2. Call `session.collect`.
3. Delete the files only if it returns `disposed: true`. Otherwise keep them and retry later.

## Methods

Every request has `params`, even if empty. All `session.*` methods take `sessionId`, except `session.create` and `session.list`.

| Method | Purpose |
| --- | --- |
| `initialize` | Identify the client and advertise client tools. |
| `session.create` | Create a session in an execution environment. |
| `session.list` | List sessions on this host. |
| `session.observe` | Start updates and return starting states. |
| `session.unobserve` | Stop updates without touching the session. |
| `session.setRetention` | Set or clear the retention period. |
| `session.loadStatus` | Check why the session is loaded. |
| `session.collect` | Return `{ disposed: true }` once unloaded, or `{ disposed: false, status }` with the current load status. |
| `session.send` | Save `text` with a `mode` and optional `clientKey`. |
| `session.cancelPendingMessages` | Cancel and return pending steering and queued messages. |
| `session.retry` | Continue from the current conversation while idle. |
| `session.interrupt` | Interrupt the main agent or compaction and return cancelled input. |
| `session.exec` | Run a command in the execution environment, outside the conversation. |
| `session.cancelExec` | Cancel one running command. |
| `session.sample` | Run a standalone model call with supplied context. |
| `session.snapshot` | Return the current snapshot. |
| `session.setAutoCompactThreshold` | Set the compaction threshold for the next model call. |
| `session.setReasoning` | Set reasoning for the next model call. |
| `session.setPersona` | Apply a persona and optional settings while idle. Return `{ revision }`. |
| `session.resolvePrompt` | Load a prompt body. |
| `session.autocompletePaths` | Suggest paths from the execution environment. |
| `session.reload` | Refresh the main agent and shared resources while all agents are idle. Return `{ revision, counts, warnings }`. |
| `session.notify` | Enqueue `messages` (one notification or an array) and return `null` after saving. Each body can use 192 KiB. The inbox holds 256 entries or 8 MiB. If evicting old delivered entries cannot make room, the whole request fails. |
| `session.cancelNotification` | Remove a future reminder by `notificationId`. Returns `true` if cancelled, `false` if missing or already due. |
| `session.processPendingNotifications` | Resume automatic wake-ups and return whether this call started a turn. |
| `session.automations` | Pass a `command` with action `list`, `inspect`, `enable`, `disable` or `run`. Returns an array of statuses. Invalid definitions have a `diagnostic` instead of an execution mode. |
| `session.listAutomationRuns` | List live and recent run summaries, optionally filtered by `instanceId`. |
| `session.readAutomationRun` | Read a `runId` with captured output. Returns `not_found` if the run is no longer available or unknown. |
| `session.compact` | Compact while idle and return `{ revision }`. |
| `session.interruptSubagent` | Interrupt one subagent's run. |
| `session.ephemeral.create` | Create an unsaved agent context. |
| `session.ephemeral.submit` | Run or continue an ephemeral thread. |
| `session.ephemeral.close` | Close a context and its threads. |
| `session.clientTool.ack` | Acknowledge a client tool call. |
| `session.clientTool.result` | Complete a client tool call. |
