# Personas

A persona defines how the agent works: model, base system prompt, and default reasoning. Every persona has the same [tools](tools.md). Tau ships chat and coder personas for its supported models: chat personas are general assistants for any kind of task, and coder personas are for software development. `tau --help` lists what is available. GPT models have variants for the API and for a ChatGPT subscription. A built-in persona appears only when its model is in the catalog. The default is `sonnet-5.5-coder`.

The `claude-code-opus-5.5-{low,medium,high}` and `antigravity-gemini-4-neon-{low,medium,high}` personas let you talk with Claude Code Opus 5.5 or Antigravity Gemini 4 Neon at that reasoning effort. GPT-6.1 Terra, at medium effort, relays your messages to one conversation and shows you only the worker’s final reply to each turn. To use one, set up [Claude Code](subagents.md#claude-code-subagents) or [Antigravity](subagents.md#antigravity-subagents) and allow the matching launch model (`claude-code/claude-opus-5-5:<effort>` or `antigravity/gemini-4-neon:<effort>`). You can send more messages while the worker runs, except in sessions without completion notifications, such as `tau run`, where the relay waits for each reply.

## Writing a persona

A persona is a Markdown file whose body starts the system prompt. Tau follows it with its own instructions, which every persona gets: how hidden `<system>` blocks work, the boundaries on irreversible actions, how updates and the final reply reach the user, and the terminal reply format. Skills, the environment, `AGENTS.md` files, and subagent settings come after that. For example, `.tau/personas/release-coder.md`:

```markdown
---
id: release-coder
label: release coder
description: Prepares and verifies repository releases.
provider: anthropic
model: claude-opus-5-5
reasoning: high
---

Work as a release engineer. Check the repository's release policy before changing anything.
```

Each persona stands alone and inherits nothing from another persona.

```ts
type Frontmatter = {
  id: string; // must match the filename without .md
  provider: string;
  model: string;
  label?: string;
  description?: string;
  reasoning?: Reasoning; // default effort
  allowedReasoningLevels?: Reasoning[]; // what Shift+Tab cycles through
  serviceTier?: "priority" | "flex"; // openai and openai-codex only
  autoCompactThresholdTokens?: number; // at least 50000
  subagentAutoCompactThresholdTokens?: Record<string, number>; // keyed by "<provider>/<model>"
};

type Reasoning =
  "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
```

An invalid persona is skipped with a warning.

## Where personas load from

Tau looks in these locations on the execution environment, and later ones win. A persona with a built-in's ID replaces it.

```text
built-in personas
~/.config/tau/personas/<id>.md
<dir>/.tau/personas/<id>.md          each directory from the filesystem root to cwd
```

## Selecting a persona

```sh
tau --persona release-coder:xhigh
```

```json
{ "defaultPersona": "release-coder:high" }
```

Inside the TUI, use `/persona:release-coder` or Ctrl+P while idle. A switch applies to later turns and keeps the conversation. Shift+Tab changes reasoning, which applies to the next model call.

## Changing a persona file

Run `/reload` while idle. If the current ID still exists, Tau applies its new definition and keeps the session's reasoning and service tier. Otherwise Tau selects the first available persona. Running subagents keep the setup they started with.
