# Sessions

A session is one conversation and the execution environment it works in. The host saves it as it goes, so it can continue after you detach or the host restarts.

## Turns

A submitted message is saved before model work starts. Only one turn runs at a time. Further input is either queued as a new turn or steers the running one at its next safe point. A turn keeps its model, tools, and settings until it ends, so reasoning changes and reloads apply from the next turn. Pending input is shared by attached clients and is lost if the host restarts.

Interrupting stops the running turn, but subagents keep running. Retry continues from the current history without repeating the last message, so completed tools do not run again.

Exiting a local TUI shuts down its host and interrupts running work. Detaching from `tau serve` leaves work running.

## Compaction

Compaction clears the model’s context window. The model writes a short handoff for itself through the last complete exchange. Its next call gets the same instructions and tools, the handoff, and any input it has yet to answer, including attachments. If the handoff fails, the current window stays intact.

Use `/compact` to request this at the next safe point. A running turn continues, steering keeps its usual timing, and queued messages wait for the next turn. Compacting while idle leaves the session idle.

Tau also checks the context size between model calls. The automatic threshold is the first of these that is set:

1. the session override, set with `/auto-compact 50k`
2. a Telegram bot's `autoCompactThresholdTokens`
3. the persona's `autoCompactThresholdTokens`
4. the model's context window minus 16,384 tokens

The minimum is 50,000 tokens, and the last value is also the maximum. Applying a persona clears the session override. A lower threshold can reduce the cost of later requests, but each summary also costs tokens.

Each native agent can read its own earlier messages with `@tau/transcript` in [code mode](code-mode.md), even after a restart or when searchable [history](history.md) is offline. Tau keeps the main conversation and native workers in one private JSONL file per session. Older sessions convert on first open. Earlier windows that the old format discarded remain unavailable.

## Rewind

`/rewind` removes a user message from the current window and all later main messages, then puts the text back in the editor. Workers launched from removed messages disappear with their descendants. Earlier workers keep their conversations, even if they finished later. Settings, spend and turn receipts survive. It also removes those entries from history and cannot be undone. It needs an idle session with no pending messages and no running subagents.

## Reload

`/reload` reads configuration, personas, prompts, skills, and `AGENTS.md` again from the working directory, reports warnings, and applies them to later turns. It keeps the current persona if it still exists. It does not change MCP servers, the execution environment, running subagents, or anything owned by the client. See [how Tau works](how-tau-works.md) for what needs a restart.

## Background jobs

Background [Bash and code jobs](tools.md) belong to the agent that started them and survive turns, interruption, and detaching. A running job keeps the session loaded. Jobs stop when the session closes or the host shuts down.

## What survives

| Event | Saved session | Pending messages | Running work |
| --- | --- | --- | --- |
| Client detaches from `tau serve` | Kept | Kept | Continue |
| TUI restarts, host keeps running | Kept | Kept | Continue |
| Local TUI exits | Saved | Lost | Interrupted |
| Host restarts | Recovered | Lost | Stopped, session returns idle |

After a restart, unfinished turns are marked as aborted. Conversation, persona, reasoning, cost, [subagents](subagents.md#lifetime), and the execution environment are restored. The host can list and recover a session only if it can reconnect its environment. A missing directory or Sprite connection makes recovery fail, so restore it and try again.

Once the last client detaches and work has finished, the host unloads the session from memory. The session stays saved. Newer Tau versions open sessions saved by older ones, but older versions cannot read newer sessions, so do not downgrade a host.

## Reopen a saved session

Reattach through a running host. To reopen a local session, start one as the same user:

```sh
tau serve
tau attach --session 0195d6e4-4cf9-7f44-a2d8-f8f7f49ee9d3 ws://127.0.0.1:8787
```

Without `--session`, `tau attach` opens a selector.

## Run one task from a script

`tau run` runs one turn without the TUI, so a script or another agent, such as Claude Code, can hand a task to Tau. It reads the task from stdin, starts a session in the current directory, and prints the final assistant response. The session ID goes to stderr, and `--json` prints the ID, turn outcome, and response together:

```sh
tau run --persona gpt-6.1-terra-chatgpt:medium --json <<'TASK'
Find why the retry test is flaky and fix it. Summarize what you changed.
TASK
```

To continue, pass the ID with `--session`. Each call is one turn, and background jobs stop when the command exits. A session open in another Tau process, such as a TUI, cannot be continued until that process closes it. Read the full transcript with [`tau history read`](history.md#export-a-transcript).

## Session attributes

Each session has creation attributes that never change and are used to filter [history](history.md). Tau sets `machine` and `cwd`. Clients set the others, such as `source` and `repository`.

## Usage and cost

`tau usage` summarizes token use and estimated cost from the logs in the host user's `~/.config/tau/logs`, so run it on the host:

```sh
tau usage --since 2026-08-01 --provider openai-codex --group-by model
```

Other filters are `--persona` and `--model`. Costs are estimates, and they do not include calls made through `@tau/models` or command-line tools.
