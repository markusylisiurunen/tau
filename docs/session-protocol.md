# Session protocol

This is the protocol that clients use to control sessions hosted by `tau serve`. Node applications can use the [SDK](sdk.md) instead. This page explains the model and lists the methods. For exact field types, read `@markusylisiurunen/tau/sdk` or `src/protocol/session_protocol.ts` in the [source](https://github.com/markusylisiurunen/tau).

## Messages

Each WebSocket text message is one JSON object. Authentication and deployment are in [remote sessions](remote-sessions.md). The server speaks first, and the versions must match exactly:

```json
{ "version": 24, "type": "ready", "methods": ["initialize", "session.create"] }
```

Use the `version` the server sends. Then send `initialize`, optionally advertising client tools:

```json
{
  "version": 24,
  "type": "request",
  "id": "init-1",
  "method": "initialize",
  "params": { "client": { "name": "acme-editor", "version": "1.4.0" } }
}
```

Responses echo the request ID. A request can stay open while other messages arrive, so route responses by `id` and streamed messages by `sessionId`.

```json
{ "version": 24, "type": "response", "id": "req-42", "ok": true, "result": {} }
{ "version": 24, "type": "response", "id": "req-42", "ok": false, "error": { "code": "busy", "message": "..." } }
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

A session has one `revision`, one set of `settings` and one `agents` map. The main agent is `snapshot.agents[snapshot.sessionId]`. Its `parentId` is `null`. A worker’s `parentId` identifies the agent that started it.

Each agent has:

- `lifecycle`: `idle` or `running`. An idle main agent can have running workers.
- `idleReason`: `null` before the first run or while running. Otherwise it reports `completed`, `interrupted`, `failed` or `blocked`, with a `message` for failures and blocks.
- `pendingUserMessages`: accepted input waiting to enter the conversation.
- `messages`: the conversation, including drafts and earlier context windows. External CLI workers keep their conversations outside Tau.
- `timeline`: the order in which to show messages, tools, operations and notices.

The session tracks `costTotal` and the message ID for each `clientKey`. It remembers the selected model and the identity of its execution environment. Opening the session or reloading it supplies the current prompt and `catalog` of personas, prompts, skills and MCP servers. If an agent cannot run, `unavailable[agentId]` explains why. Its saved messages are still readable.

Render from `timeline.items`. A message can belong to the model’s context (`modelVisible`) without appearing on the timeline, and earlier messages stay on the timeline after compaction. Remove Tau metadata and leading `<system>...</system>` blocks from user text before showing it.

**Deltas** update the snapshot:

```json
{
  "version": 24,
  "type": "session.delta",
  "sessionId": "...",
  "fromRevision": 8,
  "toRevision": 9,
  "cause": { "type": "assistant-stream" },
  "changes": [
    {
      "type": "text.completed",
      "agentId": "...",
      "messageId": "assistant-1",
      "contentIndex": 0,
      "text": "Done."
    }
  ]
}
```

Each change describes an event. `input.accepted` puts a message in the queue. `input.consumed` moves it into the conversation. `text.delta` previews streaming text. `text.completed` and `tool.called` save completed blocks, which `assistant.completed` can reference by index. A `tool.completed` result can arrive while the assistant is still streaming. `tool.recorded` places that result in the conversation after the assistant message.

Apply each delta as one unit. If `fromRevision` differs from your revision, stop applying deltas and fetch `session.snapshot`. Compaction sends a `context.compacted` change with the last covered message ID and the handoff.

Two channels carry live updates outside the snapshot:

- `session.subagentActivities` carries per-agent changes (`agent.set`, `agent.remove`) with its own revision.
- `session.ephemeral` carries live notices that may be missed. Place a `timeline.item` by its sequence number.

## Sending input

```json
{
  "version": 24,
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

Both `steer` and `queue` start an idle agent. Accepted messages survive disconnection. To find out why the main agent stopped, read `idleReason` once `lifecycle` is `idle`. The reason applies to the agent, not to an individual message. Subagents can still be running.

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
| `session.reload` | Reload configuration and content while idle. Return `{ revision, counts, warnings }`. |
| `session.compact` | Compact while idle and return `{ revision }`. |
| `session.interruptSubagent` | Interrupt one subagent's run. |
| `session.ephemeral.create` | Create an unsaved agent context. |
| `session.ephemeral.submit` | Run or continue an ephemeral thread. |
| `session.ephemeral.close` | Close a context and its threads. |
| `session.clientTool.ack` | Acknowledge a client tool call. |
| `session.clientTool.result` | Complete a client tool call. |
