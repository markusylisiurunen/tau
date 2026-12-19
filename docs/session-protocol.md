# Session protocol

This is the protocol that clients use to control sessions hosted by `tau serve`. Node applications can use the [SDK](sdk.md) instead. This page explains the model and lists the methods. For exact field types, read `@markusylisiurunen/tau/sdk` or `src/protocol/session_protocol.ts` in the [source](https://github.com/markusylisiurunen/tau).

## Messages

Each WebSocket text message is one JSON object. Authentication and deployment are in [remote sessions](remote-sessions.md). The server speaks first, and the versions must match exactly:

```json
{ "version": 25, "type": "ready", "methods": ["initialize", "session.create"] }
```

Check `version` before sending `initialize`, optionally advertising client tools:

```json
{
  "version": 25,
  "type": "request",
  "id": "init-1",
  "method": "initialize",
  "params": { "client": { "name": "acme-editor", "version": "1.4.0" } }
}
```

Responses echo the request ID. A request can stay open while other messages arrive, so route responses by `id` and streamed messages by `sessionId`.

```json
{ "version": 25, "type": "response", "id": "req-42", "ok": true, "result": {} }
{ "version": 25, "type": "response", "id": "req-42", "ok": false, "error": { "code": "busy", "message": "..." } }
```

Error codes are `parse_error`, `invalid_request`, `method_not_found`, `invalid_params`, `not_found`, `busy`, `cancelled`, and `internal_error`. Branch on the code, never on the message.

## Session state

```ts
// session.create
params: {
  executionEnvironment:
    | { kind: "local"; cwd: string; env?: Record<string, string> }
    | { kind: "fly-sprite"; spriteName: string; cwd: string };
  attributes: Record<string, string>; // required, can be empty
  personaId?: string;
  reasoning?: Reasoning;
  autoCompactThresholdTokens?: number | null;
  notifications?: boolean; // default true
}
result: { sessionId: string }
```

With `notifications`, subagents and [background code jobs](code-mode.md#background-programs) can wake the main agent while it is idle. Set it to `false` for automations that need the agent to wait for results before it stops.

`session.create` does not observe a session. `session.observe` starts updates on this connection. Install the returned `snapshot` and `subagentActivities` before processing later messages. Several connections can observe and change one session.

The snapshot holds one `revision`, the shared `catalog`, `costTotal`, `clientKeys` and an `agents` map. The main agent is `snapshot.agents[snapshot.sessionId]`. Its `parentId` is `null`. A worker’s `parentId` identifies the agent that started it.

Each agent has its own `model`, `settings`, `lifecycle`, `idleReason` and `pendingUserMessages`. An idle main agent can have running workers. `unavailable[agentId]` explains why an agent cannot run.

For `runtime: "native"`, the last of the agent's `windows` is current. Each window holds `entries` of the form `{ id, message }`. The `prompt` and streaming `draft` are separate. External workers keep their conversations outside Tau.

Render native conversations in `timeline.items` order, including earlier windows. Resolve message IDs against the entries and draft. Hide [leading system blocks](instructions-and-skills.md#hidden-system-blocks) in user text.

## Applying updates

Ignore deltas already covered by your revision. If `fromRevision` differs from your revision, fetch `session.snapshot` to replace your state. Otherwise apply `events` in order as one batch, then advance to `toRevision`. Timestamps are Unix milliseconds, not a sort key.

```json
{
  "version": 25,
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

`assistant.preview` can append to or replace draft text and thinking independently. `assistant.completed` gives the final block order and can reference earlier `assistant.textCompleted` and `tool.called` blocks by index. A `tool.completed` result can arrive during streaming. `tool.recorded` places it after the assistant message.

`context.compacted` closes the current window at `throughMessageId`. The new window starts with the handoff, followed by any entries after that boundary.

Two channels carry live updates outside the snapshot:

- `session.subagentActivities` carries `events` (`agent.set`, `agent.remove`) with its own revision.
- `session.ephemeral` carries temporary footer feedback and ephemeral thread updates. These can be missed.

## Sending input

```json
{
  "version": 25,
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

The host saves the input and sends the update to observers before it returns `{ messageId }`. If you lose the response, resend with the same optional `clientKey` in the same session. You get the original ID, even after cancellation, compaction, or restart. Use a new key for new input.

- `steer` adds all waiting instructions to the next model call.
- `queue` takes one message when the agent would otherwise stop.
- `record` adds text to the conversation without starting work. During a run it waits for the next boundary and stays in the conversation even if you cancel pending input.

Both `steer` and `queue` start an idle agent. `input.accepted` saves input as text blocks. `input.recorded` refers to it by ID and supplies `content` only if the model receives different text. Pending and cancelled messages have `{ id, mode, content }`.

When `lifecycle` is `idle`, `idleReason` reports why the agent stopped: `completed`, `interrupted`, `failed` or `blocked`. It is `null` before the first run and while running. The reason applies to the agent, not to an individual message.

## Client tools

A client that advertised a tool receives `session.clientTool.call`. Answer with `session.clientTool.ack` before `ackDeadlineMs`, and start work only after it returns `{ accepted: true }`. Then send one `session.clientTool.result`. If `session.clientTool.cancel` arrives, stop and send no result.

## Keeping a session loaded

A host keeps a session loaded while a client observes it, retention is active, or work is running. `session.setRetention` keeps an unattached session and its idle subagents available for a period. Retention exists only in memory and ends when the host shuts down.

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
| `session.collect` | Unload the session if nothing holds it, and report `disposed`. |
| `session.send` | Save `text` with a `mode` and optional `clientKey`. |
| `session.cancelPendingMessages` | Remove and return pending input without interrupting work. |
| `session.retry` | Resume from current history while idle. |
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
| `session.compact` | Compact while idle and return `{ revision }`. |
| `session.interruptSubagent` | Interrupt one subagent's run. |
| `session.ephemeral.create` | Create an unsaved agent context. |
| `session.ephemeral.submit` | Run or continue an ephemeral thread. |
| `session.ephemeral.close` | Close a context and its threads. |
| `session.clientTool.ack` | Acknowledge a client tool call. |
| `session.clientTool.result` | Complete a client tool call. |
