# Sessions

A session includes the main agent and its workers. The host saves all native agents’ conversations in one private JSONL file per session.

## Sending messages

Tau saves each message before the agent acts on it. If the main agent is idle, sending a message starts it. While it works, you can steer it with instructions for the next model call or queue a separate request. Tau takes all waiting instructions together, then one queued request at a time as the agent finishes. Clients can also record a message without starting work.

Esc interrupts the main agent and returns pending messages to your editor. Alt+↑ returns them without interrupting. Subagents keep running. Retry continues from the current history without repeating your last message.

## Compaction

The model writes a handoff through its last successful reply or tool result. Tau starts a new context window with the handoff and keeps later messages verbatim, including notes the model has yet to see. If the handoff fails, the current window stays intact.

Use `/compact` while idle. The full conversation stays on the timeline.

Before each model call, Tau checks the context size including incoming messages. It compacts earlier exchanges before adding that input. The automatic threshold is the first of these that is set:

1. the session override, set with `/auto-compact 50k`
2. a Telegram bot's `autoCompactThresholdTokens`
3. the persona's `autoCompactThresholdTokens`
4. the model's context window minus 16,384 tokens

The minimum is 50,000 tokens, and the last value is also the maximum. Applying a persona clears the session override. A lower threshold can reduce the cost of later requests, but each summary also costs tokens.

Each native agent can read its own earlier messages with `@tau/transcript` in [code mode](code-mode.md), even after a restart or when searchable [history](history.md) is offline.

## Reload

Reopening restores each native agent’s saved instructions, model and settings. Editing `AGENTS.md` or removing a persona file does not change them. Built-in tools come from the installed Tau.

Wait for **all agents** to be idle before running `/reload`. Tau refreshes the main agent’s instructions, persona and model definitions, project configuration, skill and prompt lists, and [MCP servers](mcp.md). It keeps the selected model, reasoning, explicit compaction threshold and conversations. Existing workers keep their instructions and settings.

Reload fails if the selected persona or model is unavailable. Any failure leaves the previous configuration in place. Reasoning and threshold changes apply to the next model call.

## Background jobs

Background [Bash and code jobs](tools.md) belong to the agent that started them and survive turns, interruption, and detaching. A running job keeps the session loaded. Jobs stop when the session closes or the host shuts down.

## What survives

Detaching from `tau serve` leaves work and pending messages in place. Exiting a local TUI shuts down its host. After a restart, the session opens idle and unfinished work is marked interrupted. Tau keeps completed tool results. It distinguishes calls that never started from calls that may have had effects and never reruns either automatically.

After a restart, failure, or block, pending messages move into the conversation without starting work. This applies to every native agent.

You can list and read saved sessions even if the working directory is gone or a Sprite is offline. Restore the environment, disconnect all readers and reopen the session to resume work. If only a worker’s directory or model is missing, the other agents can still run.

Once clients detach and work finishes, the host can unload the session without deleting its file. Tau opens only version 4 session logs. It leaves unsupported files untouched and out of the session list. [History](history.md) can help you find past work but cannot restore a session.

## Reopen a saved session

Reattach through a running host. To reopen a local session, start one as the same user:

```sh
tau serve
tau attach --session 0195d6e4-4cf9-7f44-a2d8-f8f7f49ee9d3 ws://127.0.0.1:8787
```

Without `--session`, `tau attach` opens a selector.

## Run one task from a script

`tau run` runs a task without the TUI, so a script or another agent, such as Claude Code, can hand a task to Tau. It reads the task from stdin, starts a session in the current directory, and prints the final assistant response. The session ID goes to stderr, and `--json` prints `sessionId`, `idleReason`, and `response` together:

```sh
tau run --persona gpt-6.1-terra-chatgpt:medium --json <<'TASK'
Find why the retry test is flaky and fix it. Summarize what you changed.
TASK
```

To continue, pass the ID with `--session`. Background jobs stop when the command exits. A session open in another Tau process, such as a TUI, cannot be continued until that process closes it. Read the full transcript with [`tau history read`](history.md#export-a-transcript).

## Session attributes

Each session has creation attributes that never change and are used to filter [history](history.md). Tau sets `machine` and `cwd`. Clients set the others, such as `source` and `repository`.

## Usage and cost

`tau usage` summarizes token use and estimated cost from the logs in the host user's `~/.config/tau/logs`, so run it on the host:

```sh
tau usage --since 2026-08-01 --provider openai-codex --group-by model
```

Other filters are `--persona` and `--model`. Costs are estimates, and they do not include calls made through `@tau/models` or command-line tools.
