# Sessions

A session includes the main agent and its [workers](subagents.md). The host saves all native agents' conversations in one private JSONL file per session under `~/.config/tau/sessions`.

## Sending messages

Tau saves each message before the agent acts on it. Sending starts an idle agent. While it works, you can steer it or queue a separate request. The agent reads all waiting steering messages before its next model call and takes one queued request each time it would otherwise stop. Clients can also record a note without starting work.

Pending messages are shared across clients. [Interrupting in the TUI](tui.md#sending-input) returns cancelled messages to your editor and leaves workers running. Retry continues from the conversation without resending your last message.

## Compaction

Compaction makes room in the model's context without shortening the timeline. The model summarizes the conversation through its last successful reply or tool result. The next window starts with this handoff, followed by any later messages verbatim. If the handoff fails, the current window stays intact.

Use `/compact` while the main agent is idle. Tau also checks the context size before each model call, counting incoming messages but adding them only after any compaction. The automatic threshold is the first of these that is set:

1. the session override, set with `/auto-compact 50k`
2. a Telegram bot's `autoCompactThresholdTokens`
3. the persona's `autoCompactThresholdTokens`
4. the model's context window minus 16,384 tokens

The minimum is 50,000 tokens, and the last value is also the maximum. A threshold change applies to the next model call. Applying a persona clears the session override. A lower threshold can reduce the cost of later requests, but each summary also costs tokens.

Each native agent can read earlier messages from any agent in the same session with `@tau/transcript` in [code mode](code-mode.md), even after a restart or when searchable [history](history.md) is offline. When an agent calls `search` or `chapters`, Tau sends the selected conversation text, including tool arguments and results, to a model through OpenRouter.

## Reload

Reopening restores each native agent's saved instructions, model, and settings, even if you edited `AGENTS.md` or removed the persona file. Built-in tools come from the installed Tau.

To apply edits, run `/reload` with **all agents idle**. Tau refreshes the main agent's instructions, persona and model definitions, project configuration, skill and prompt lists, and shared [MCP servers](mcp.md). It keeps the selected model, reasoning, service tier, and explicit compaction threshold. Existing workers keep their instructions and settings.

If reload fails, for example because the selected persona or model is missing, the previous configuration stays in place.

## What survives

Detaching from `tau serve` leaves work and pending messages in place. Running [background jobs](tools.md#background-jobs) keep the session loaded. Exiting a local TUI shuts down its host, which stops those jobs.

After a restart, agents reopen idle and unfinished runs count as interrupted. Tau keeps completed tool results and never repeats calls automatically. Check for side effects before repeating a call whose outcome is unknown.

After a restart, failure, or block, each native agent keeps pending messages in its conversation without acting on them.

If Tau cannot reach the working directory or Sprite, the session opens read-only. A save failure can also leave an agent unavailable even though its last saved state says it was running. Fix the cause, disconnect all clients from the session, then reopen it. If only a [worker](subagents.md#lifetime) is unavailable, the other agents can continue.

Tau opens only version 1 of `tau-session-log`. It leaves older snapshot files untouched and excludes them from session lists. [History](history.md) can help you find past work but cannot restore a session.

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
tau run --persona gpt-6.1-terra-chatgpt-coder:medium --json <<'TASK'
Find why the retry test is flaky and fix it. Summarize what you changed.
TASK
```

To continue, pass the ID with `--session`. Background jobs stop when the command exits. A session open in another Tau process, such as a TUI, cannot be continued until that process closes it. Read the recorded transcript with [`tau history read`](history.md#export-a-transcript).

## Session attributes

Each session has creation attributes that never change and are used to filter [history](history.md). Tau sets `machine` and `cwd`. Clients set the others, such as `source` and `repository`.

## Usage and cost

`tau usage` summarizes token use and estimated cost from the logs in the host user's `~/.config/tau/logs`, so run it on the host:

```sh
tau usage --since 2026-08-01 --provider openai-codex --group-by model
```

Other filters are `--persona` and `--model`. Costs are estimates, and they do not include calls made through `@tau/models`, `@tau/transcript`, `@tau/history` or command-line tools.
