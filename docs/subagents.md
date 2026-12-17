# Subagents

Subagents are background workers that the host supervises. Each has its own task and conversation, and several can run at once. There are no named worker types.

An agent starts subagents only when you or active instructions ask for delegation, in ordinary language. Tau checks that a launch is valid, but the agent itself decides whether delegation was requested.

## What a subagent gets

A native subagent works like a main agent of the same persona in its working directory, with the same prompt, skills, and project instructions. It sees none of the parent's conversation, so the launch prompt must contain what it needs.

It inherits its parent's model and settings, has the same tools as every agent, and never gets client tools. With another `workingDirectory`, it uses the `AGENTS.md` files and skills of that directory.

## Levels and limits

```text
main
├── A (depth 1)
│   ├── B (depth 2)
│   └── C (depth 2)
└── D (depth 1)
```

The main agent and depth 1 native subagents can start subagents. An agent can manage only its own descendants, so here A manages B and C, and D manages none.

At most 16 subagents can work at once in a session. A launch beyond that fails right away. A parent waiting for its children counts as working.

## Choosing a model

By default, a subagent uses its parent's model and reasoning. An agent can choose another model only from an allowlist, which you set in `config.json`:

```json
{
  "subagents": {
    "launchModels": [
      "openai/gpt-6-luna:medium",
      "anthropic/claude-haiku-4-5:low"
    ]
  }
}
```

The nearest list replaces broader ones. Each entry is an exact `<provider>/<model>:<effort>` combination. Agents omit the model unless you or active instructions ask for one.

Each native worker compacts independently and can read its own earlier windows with `@tau/transcript`. A subagent without an override uses its parent's compaction threshold. With an override, it uses the persona's `subagentAutoCompactThresholdTokens` entry for that model, or the model's default.

## Managing subagents

Agents use `@tau/agents` inside [`code`](code-mode.md), and the `wait_for_agents` tool. With the package they start, steer, interrupt, and wait for subagents and read what they said and did. They read the reference with `docs("@tau/agents")` from `@tau/core`.

```js
import { spawn } from "@tau/agents";

const { id } = await spawn("Review the session expiry checks in src/auth.", {
  title: "Review authentication",
});
```

`wait_for_agents` returns as soon as one requested subagent is idle, with its last response. A `completed` status means the turn ended normally, so the parent still has to read the answer to know whether the task succeeded.

When a subagent that the main agent started becomes idle, Tau notifies the main agent, unless the main agent turned this off because it waits for that result itself or the session was created with `notifications: false`. If the main agent is idle, it then starts a turn on its own, even with no client attached. A subagent you interrupt notifies the main agent the same way. After you interrupt the main agent, or after a main-agent turn fails, it does not start turns on its own until your next message.

In the TUI, Alt+Down selects a running subagent and Ctrl+G interrupts it. Interrupting the main session does not interrupt subagents.

## Lifetime

Subagents are saved with their session. They keep running when clients detach, and after the host unloads the session or restarts they come back idle with their conversation, so the main agent can send a follow-up to the same ID. A restart interrupts a running subagent turn and drops its pending messages. If a subagent's model or project instructions cannot be loaded, the session does not open until that is fixed. Rewind removes subagents started by the removed messages, and it is refused while a subagent is running.

Running subagents keep their setup after `/reload`. Subagents are recorded in [history](history.md) as child sessions.

## Claude Code subagents

The `claude-code` provider runs a Claude Code worker on your Claude subscription. Agents manage these workers with the same methods.

1. Install Claude Code on the execution environment, with `claude` on its login-shell `PATH`.
2. Sign in there with a Claude subscription. A login on another machine does not reach it.
3. Add the combinations to allow:

```json
{
  "subagents": {
    "launchModels": [
      "claude-code/claude-opus-5-5:medium",
      "claude-code/claude-sonnet-5-5:medium",
      "claude-code/claude-haiku-5-5:low"
    ]
  }
}
```

Tau checks for a subscription login before sending a task and has no API fallback. Extra usage on your Claude account can still incur charges, so disable it there if you want to stay within the included allowance.

These workers differ from native subagents:

- They use Claude Code's own prompt, instructions, skills, compaction, and MCP configuration from the execution environment.
- They get Claude Code's Bash, Read, Glob, Grep, Write, Edit, WebSearch, WebFetch, and Skill tools.
- They run with permission checks bypassed and the Claude Code sandbox disabled, so review the local Claude settings first.
- They cannot start subagents or use Tau's `code` capabilities, `tau_docs`, or MCP connections. Hooks and automatic memory are off.
- A follow-up resumes the same Claude session, also after a host restart, as long as Claude Code's saved session is still on the execution environment.

## Antigravity subagents

The `antigravity` provider runs an Antigravity CLI (`agy`) worker on your Antigravity account via `agy acp`. Agents manage these workers with the same methods.

1. Install Antigravity CLI on the execution environment, with `agy` on its login-shell `PATH`.
2. Sign in there with `agy login`. A login on another machine does not reach it.
3. Add the combinations to allow (`gemini-4-hydrogen` and `gemini-4-neon` allow `low`, `medium`, `high`, or `xhigh`; `gemini-4-carbon` allows `low`, `medium`, or `high`):

```json
{
  "subagents": {
    "launchModels": [
      "antigravity/gemini-4-neon:medium",
      "antigravity/gemini-4-hydrogen:low",
      "antigravity/gemini-4-carbon:high"
    ]
  }
}
```

These workers differ from native subagents:

- They use Antigravity's own prompt, tools, instructions, skills, hooks, and MCP configuration from the execution environment. Tau sets `TAU_SUBAGENT=1` in the worker environment so local hooks can distinguish these workers from interactive `agy` sessions.
- They run with `--dangerously-skip-permissions` and without `--sandbox`, so review local Antigravity settings and hooks first.
- They cannot use Tau's `code` capabilities, `tau_docs`, or MCP connections.
- A follow-up resumes the same Antigravity session, also after a host restart, as long as Antigravity's saved session is still on the execution environment.
