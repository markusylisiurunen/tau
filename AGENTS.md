# Contributing to Tau as an agent

Tau is a terminal AI client whose local and remote sessions share one host and runtime.

This file covers where Tau wants something other than an agent's usual approach: design decisions and their reasons, invariants that span owners, easy-to-miss conventions, workflow, and a map of where things live. Source and tests are the authority on current behavior.

Most guidance explains how Tau is built and why, so apply it to cases the file does not list. When a task seems to need something different, raise it with the user instead of quietly working around it. The few firm rules, marked "never" or "do not", guard against costly or irreversible mistakes.

Tau loads this file into every session in the repository, so each line costs context. When editing it:

- Add a line only if agents would otherwise get something wrong that code, types, or tests would not catch, and give the reason.
- Match the wording's strength to how firmly the rule must hold. Recurring agent mistakes earn more space and firmer wording.
- Leave out what capable agents do by default and how to use general-purpose tools.
- Keep the map at directory level. A line that needs editing whenever the code changes belongs in the code.

## Design choices

- Use the same names, defaults and rules for the same behavior across callers, including foreground and background programs. Restrict a capability only when permissions or lifecycle require it.
- Prefer generous, explicit limits to special cases for rare workloads. Check what each limit means in practice: how many hours of history survive at the expected run rate? Bound bytes separately so small records can stay useful longer. Reject excess work before accepting it.
- Keep active work separate from its history. Finishing a task should release its resources without erasing the evidence needed to diagnose it.

## Breaking changes are expected

Tau has not reached v1, so it changes contracts freely to keep them clean. Breaking callers is the normal way to make a change here: change the contract where it is owned and update every caller in the same change, instead of keeping the old shape alive beside the new one. Agents preserve compatibility by instinct, and here that instinct leaves behind code nobody needs.

- Do not add fallback branches, aliases, dual readers, legacy unions, migrations, or shims unless the user asks.
- Local development and test state is disposable. When it becomes incompatible, developers reset it from the current schema and fixtures. Do not add migrations or upgrade steps solely to preserve old local state. Shared migrations can still initialize a fresh database, as they do for `history:dev`.
- Make a field required when every caller can provide it. Use optional fields only when absence is a real domain state, and test how consumers handle it. Keep types narrow so invalid states cannot be represented.
- When required data cannot be produced, fail at the owning boundary instead of silently leaving it out.
- Increment each protocol or file format version at most once per PR, relative to the base branch. Start new formats at version 1.

**Saved sessions are user data.** Leave unsupported files, including old session snapshots, untouched and out of session listings. Handle future log format changes at load time so the reducer sees only current events.

## Working in the repository

- **Shared worktree.** Several agents and people often work here at once. Uncommitted changes you did not make are someone's work in progress, even when they look wrong or break the build. Leave them, and mention them if they get in your way.
- **Git follows the request.** Commit, push, or release only when asked. Commands that discard uncommitted work, such as `git reset --hard`, `git checkout -- <file>`, `git restore`, and `git stash`, need an explicit request. A request can imply a history rewrite: "rebase onto main" includes the force-push. Deletion works the same way: go ahead when the request clearly covers it, and ask otherwise or when something nobody mentioned would be lost. Use skill `github-workflow`.
- **Do not run `npm start` or `node dist/main.js`.** They open the interactive TUI, which needs a real terminal. Ask the user to start long-running processes such as `npm run history:dev`.
- **Do not edit durable state by hand:** auth storage, session documents, history databases and outboxes, Telegram runner state, or managed workspaces. A hand edit can leave state that recovery cannot open, so use the supported command, protocol, or recovery path.
- **macOS and Linux only.** Do not add Windows support or fallbacks.
- **Scratch files** come from `mktemp` or `mktemp -d`, which respect the configured temporary directory and keep the worktree clean.
- **`pi-ai` and `pi-tui` internals:** read the source in `references/repos/pi/packages/`, which Git ignores. Clone `https://github.com/earendil-works/pi` there if missing, fast-forward it first, treat it as read-only, and ignore its instruction files.

## Map

Tests live flat in `test/`, mostly named after the module they cover.

| Path | Holds |
| --- | --- |
| `src/main.ts`, `src/core/cli.ts`, `src/core/modes/` | CLI entry, `tau serve`, and other modes |
| `src/tui/` | Terminal client; `session_chat_controller.ts` handles input and slash commands |
| `src/sdk/`, `src/transport/` | Node SDK, in-process and WebSocket transports |
| `src/protocol/` | Wire types, events, snapshot schema, shared reducer, limits |
| `src/host/` | Session host, bootstrap, recovery, client-tool broker |
| `src/core/runtime/`, `src/core/agent/`, `src/core/session/` | `ChatRuntime`, `AgentRuntime`, compaction |
| `src/core/subagents/` | Supervisor and worker runtimes |
| `src/core/tools/` | Agent tools, Bash and code jobs, tool presentation |
| `src/code_mode/`, `src/core/code_mode/` | Code-mode sandbox and its `@tau/*` APIs |
| `src/execution/` | Local and Fly Sprite execution environments |
| `src/store/` | Session logs, locking and replay |
| `src/core/config/`, `src/core/personas.ts`, `src/core/models/`, `src/core/auth/` | Config layers, personas and base prompts, model catalogs, credentials |
| `src/core/mcp/`, `src/core/telegram/`, `src/core/tool/` | MCP, the Telegram runner, `tau tool` commands |
| `src/core/history/`, `src/history/worker/` | Local history, and the Cloudflare history service |
| `src/diff_tool/` | Browser diff review, an isolated subtree with its own `AGENTS.md` to read first |
| `docs/` | The manual, also served to agents through `tau_docs` |

## Verification

Use Node.js 26+ and npm 12+. Run `npm run setup` from the root on a fresh checkout, after pulling or switching branches, and when a build or test fails for no apparent reason. It refreshes both package roots from their lockfiles.

For a localized change, run `npm run check` and then only the tests that cover the changed behavior and its important consumers. Tests import `dist`, so rebuild after changing source or bundled assets. For the same reason, Vitest's `--changed` cannot map source edits to the tests they affect.

```sh
npm run test:list -- session_protocol  # list matching test files without running them
npm test -- session_protocol           # build, then run matching files
npm run test:only -- session_protocol  # reuse an up-to-date build
```

The full suite, which CI and releases also run:

```sh
npm run check      # checks formatting, lint, generated themes and types
npm run build
npm run test:only  # all tests against the existing build
```

`check` and `build` leave tracked files alone. To fix only your files, use `npx biome check --write <files>` for code or `npx prettier --write <files>` for Markdown and the diff app. `npm run fix` applies fixes across the checkout. Avoid it when others have edits in progress.

Edit `scripts/generate-themes.js` for palette changes and run `node scripts/generate-themes.js` to update the committed themes.

**Tests have a high bar**, for the same reason as the docs.

- Before adding a test, ask what regression it would catch that existing tests and types would not. If unclear, extend an existing test or add none.
- Tests belong where breakage is costly: critical paths, contracts between owners, recovery, and concurrency. A contract change tests its owner and at least one important consumer. A protocol change also tests delta application and what observers see.
- Assert behavior, such as rejection before side effects, cleanup, and retries. Do not assert human-facing text, because its wording is meant to change freely. Exact text is fine for contracts that programs read.

**Dependency upgrades.** Update both `package.json` files and both lockfiles, and review `npm audit`. Accept compatible transitive updates, but leave upstream-owned versions alone. Keep `@types/node` on Tau's supported Node LTS major. For `pi-ai` and `pi-tui`, read the changelog and API changes in the refreshed reference checkout, then check Tau's imports and behavior. For `ses`, check code mode and update version-coupled config such as the Biome schema and `allowScripts` keys.

**Releases** happen only when the user asks. They need `main`, a clean worktree, and the full verification suite above to pass. Otherwise stop and ask instead of cleaning up or switching branches yourself. A published GitHub Release publishes to npm's `latest` tag and deploys the shared history service if enabled.

Use `YYYY.M.N`: take the year and month in UTC without a leading zero on the month. Start at `N = 0` each month and increment it for each subsequent release that month. For example:

```sh
npm version 2026.12.0 && git push --follow-tags && gh release create v2026.12.0 --generate-notes
```

<!-- agents:testing:start -->

## Testing

Tests are a trade-off. A test is worth keeping when what it protects outweighs what it costs to maintain. The factors below help weigh that, and each has exceptions, so use judgment where a case doesn't fit.

- **It protects more** when a break would go unnoticed, such as wrong output for some inputs or quietly lost data, when the consequence is serious, and when reading the code doesn't settle the behavior, because many rules interact or a past bug was subtle. A mistake that fails loudly and at once, such as an app that won't start or a type error, needs no test.
- **It costs more** when it needs mocks or elaborate setup, depends on wording, call order, or internal structure, or is slow or flaky. A table of inputs and expected outputs against a stable interface is cheap, so code with many interacting cases, such as a parser, can have many of them. Several cases that check the same behavior add cost and nothing else.

Treat the tests as one suite that describes the code as it is now. When a change alters behavior, update, replace, or remove the tests that covered the old behavior, so the suite reads as if it had been written for the new code. A test about the change itself, such as one asserting that something no longer happens, usually describes history, which the commit message already records. Some changes do work of their own that is worth checking, though, such as a migration that moves existing data to a new shape.

Agents tend to add tests by default, so the suite grows even when a change replaces behavior instead of adding it. Start from no new test, and add one only when you can say what it protects that the suite doesn't already. Checking a change while you make it is part of the work and does not need to leave a test behind.

This repository's own guidance may set a different bar for some areas. Follow it where it does.

<!-- agents:testing:end -->

## Ownership

Remote sessions shape the architecture: client, host, and execution environment are separate machines, even in one process. A local session is the same arrangement on one machine, so a local-only shortcut breaks remote sessions.

| Owner | Owns |
| --- | --- |
| Client | TUI, drafts, theme, local speech, diff tool process, command client tools |
| Host | Orchestration, persistence, recovery, model calls, credentials, model catalogs, history, tool binding, execution-environment lifecycle |
| Execution environment | Everything the agent can see: paths, `cwd`, home, repository, project config, `AGENTS.md`, skills, `PATH`, files, commands |
| Telegram runner | Polling, routing, attachments, prepared workspaces, and runner state, as a client of in-process sessions |

- Clients render only the host state they observe through the protocol: a snapshot, then incremental events. Fetch a fresh snapshot on a revision gap. Keep drafts and in-flight requests local. Never predict a command's effect, because the host can reject it or another client can act first.
- Everything the agent can see goes through `ExecutionEnvironment` and `ToolExecutionBackend`, also locally. Client and host code do not inspect execution-environment paths, except for narrow pre-creation metadata from an environment the client manages itself.
- The host sets the `machine` and `cwd` creation attributes. Clients own the others, and nothing infers, normalizes, or changes them, including recovery.
- Tau's own temporary paths come from `tmpdir()` locally and from target capabilities on an execution environment, never from a hard-coded `/tmp`.
- Each config field has one owner, in `src/core/config/ownership.ts`. A setting that depends on the session's project comes from `src/host/session_bootstrap.ts` or the session's runtime config, and clients learn it through the snapshot catalog. Reading it from a startup directory gives a remote session the wrong value.
- The host binds credentials and tool implementations privately. Keep credentials, model headers and executable MCP definitions out of agent configuration and snapshots.
- The host owns model catalogs, the only source of model metadata. A live session keeps one catalog until an explicit reload, and the startup refresh runs once in the background.
- API keys are global-only, and Codex OAuth has exactly one active account. Choosing an account is the user's decision, so Tau does not pin accounts to sessions, select them by quota, or fail over.
- Execution environments and tool backends stay generic: they run commands and read and write files. Tau logic, such as prompts, personas, and config precedence, belongs in `src/core/config/`, `src/core/runtime/`, or `src/host/`.

## Agent runtime

`AgentRuntime` runs turns for the main agent, native workers, and ephemeral threads. Reuse its model loop, tool execution, retries, and compaction in every mode.

The main agent and each native worker have an `AgentScheduler`. It serializes input decisions, selects messages for the next model call, and decides when the agent goes idle. Read pending input from session state, because a second queue can diverge on cancellation or a failed write.

- Reopen native agents with their saved instructions, model and settings, even if the persona template is gone. Check current resource access separately. Built-in tools follow the installed Tau. Bind tools per model call and keep those bindings until its tools finish.
- Read reasoning and the compaction threshold before each model call. Persona and model changes require idle. `/reload` requires **all** agents idle at admission and commit. Refresh the main agent and shared resources, including MCP, together. Preserve user overrides and existing workers' configurations. On failure keep the old bindings and configuration.
- Each `AgentRuntime` has one required `AgentEventSink`. Await acknowledgement of every semantic event before proceeding. A sink failure aborts execution because recovery and observers rely on this order.

**Subagents.** `AgentSupervisor` holds one flat pool of agents per session. Parent IDs and depth decide policy, such as who may manage whom, and never select a different execution path.

- Workers are general-purpose, without named types or definitions. Only the launch-model allowlist is configurable.
- Bind the caller's identity in Tau. Restrict management through `@tau/agents` and `wait_for_agents` to the caller's descendants. `@tau/transcript` can read any agent in the same session, even without delegation. Omitting `agentId` reads the caller's own conversation.
- Native children inherit their immediate parent's saved instructions, policy, model and settings. Resolve directory-dependent context afresh only for a different directory. Each child gets its own identity and capabilities.
- For external workers, the supervisor delivers queued input and the runtime handles steering during a turn. Runtime adapters implement `src/core/subagents/runtime.ts` and answer transcript requests from their own conversation. Record only input the worker consumed and results it produced, because history must show only what the worker did.
- Only input from an ancestor wakes an idle worker. Its jobs, notifications, and finishing children do not.
- Read replies from the worker's conversation. Never duplicate them in run state or substitute a previous reply for a missing one.
- External workers own their conversations, instructions, credentials and tools on the execution environment. Never copy their credentials to the host or forward Tau's MCP connections to them.

## Sessions and protocol

`src/protocol/session_protocol.ts` owns wire types, parsers, the snapshot schema, and limits. Import limits and field lists from there so copies cannot drift. Test payload bounds, including UTF-8 projection, at the protocol and host boundaries.

- **Events.** The host, clients and JSONL replay apply ordered event batches with one deterministic reducer. Record facts, never snapshot diffs. The main agent and native workers share one state shape and log.
- **Display.** Render from `timeline.items` and read tool outcomes from snapshot status. React to events such as `context.compacted` for the relevant agent, explicit SDK resyncs and notice kinds. Never infer transitions from text, IDs, counts or timing.
- **Input.** Persist accepted input before starting work. A client key identifies one message for the life of the session, even after cancellation. Idle requires empty queues, and the idle reason describes the agent, not an individual request. If the idle write fails, the agent can be unavailable while still marked running. Stop waiting without inventing an idle event.
- **Durable writes.** Read durable state from the committed session snapshot. A second mutable copy in the runtime can diverge on a concurrent update or failed write. Serialize mutations per session. Commit related facts in one batch before publishing or acknowledging. Chain stored batches from the last durable revision, even across live updates. Roll back failed writes.
- **Recovery.** Reopen idle and move pending input into the conversation. Never repeat an admitted tool call: it may already have acted. Keep saved results and distinguish unknown outcomes from calls that never started.
- **Streaming.** Publish previews through deltas only. Persist completed blocks, calls and starts before execution, never partial arguments. Live activity stays out of the log. Searchable history cannot recover a session.
- **Retention.** Attached clients, a retention hold, and running work are independent reasons to stay loaded, and operations that use the execution environment count as running work. Retention duration is client policy, so the host has no default.
- **Conversation.** Only the last window is current. Compaction keeps earlier windows and moves any entries after the summary boundary into the new window verbatim. Intermediate system messages compact like other entries. The base prompt belongs to agent configuration.
- **User text.** Send it to the model as stored. Hide leading `<system>...</system>\n` blocks only when displaying user messages. Put structured facts in events, never in encoded text.

## Tools

- **MCP.** Stdio servers run on the host with host authority, so remote execution environments bind no servers, and remote config must never become host commands. Share one manager across the session. Keep calls bounded and cancellable, await cleanup on replacement and disposal, and never retry a mutation.
- **Client tools** belong to attached clients and run on the client machine, so they are not host registry entries. Validate arguments against the schema, honor cancellation, and kill active process groups on detach or transport failure.
- **Code mode.** Generated code receives only the declared API. Credentials stay in the trusted parent, and target access goes through the execution backend. Model usage is an awaited `tool_usage` event, persisted even if the program fails.
- **Bash.** Capture, timeouts, environment sanitization, and termination stay in `src/core/tools/execution_backend.ts`. Each agent owns its Bash and code job registries and shares them with no other agent. Jobs are never recovered.
- **Process safety.** Keep process-group termination with `SIGKILL` escalation, so aborted commands leave no orphans. Do not weaken the sanitization of secret-like variable names.

## Presentation

Tau writes the text it shows people in lowercase, including TUI feedback, Telegram replies and buttons, and CLI help and errors. Proper nouns and identifiers keep their case:

```text
this prompt picker has expired. use /prompt to open a new one.
MCP OAuth authorization failed (access_denied)
```

The convention is unusual, so keep to it in new text. User content, saved prompts, and model output keep their casing, and text for models and the docs use ordinary sentence case.

- When a command takes a known ID, let people pick it without memorizing it. Use searchable slash submenus in the terminal and inline buttons in Telegram.
- Feedback titles are short fragments without trailing punctuation, and failures read `failed to ...`. Diagnostics and IDs go in the content. Only failures use the error tone, not expected cancellation or nonfatal degradation.
- Telegram messages are natural sentences that weave in identifiers and translate internal states, instead of metadata-style labels.
- XML-like prompt tags use dash-case, as in `<available-skills>`.
- Tool cards use one generic renderer and a bounded `ToolRunPresentation`, without tool-specific renderers or an expanded mode. When a tool reports no activity of its own, the tool runner shows the shared middle-truncated preview of the text returned to the model, under the subject from `describe`. So a new tool usually needs only a `describe` subject that tells its calls apart, such as the path or ID it acts on. A tool that reports any activity owns its card completely, as Bash and Edit do.
- TUI colors use semantic palette tokens, and a new state gets its own token.

<!-- agents:writing:start -->

## Writing

Use skill `clear-writing` for all text, including its part on writing for AI models when the reader is a model. Write for the person or model who reads the text, in the concepts that reader has.

- Say each thing once, where its reader needs it. Keep inventories of implementation details in their authoritative sources.
- This repository's own guidance may name its writing surfaces and their readers, such as user-facing documentation or product copy. Follow it where it applies.

<!-- agents:writing:end -->

## Writing in this repository

Each surface has its own reader, and a true implementation detail is not automatically relevant to it.

- **Agent prompts, tool descriptions, and Code Mode references.** The agent sees Tau from the inside and knows only its prompt and tools. To it, Bash is a tool that runs commands, and hosts, clients, or execution environments mean nothing. It needs none of them while instructions and behavior agree. Write "send a local file to the current Telegram chat", and not "send a file from the execution environment".
  - Give the agent what it needs to use a capability well: the API, choices that change the result, limits that change its approach, and errors it can handle. Leave out how Tau provides the capability, such as the provider or model behind it, credentials, uploads, and helper binaries, because the agent cannot act on them and they change with the implementation.
  - Agents copy examples literally. Use the API defaults unless the task calls for an override. If only the output needs to be brief, filter what the program prints, not what it processes.
  - When something the agent cannot provide is missing, such as a key or a dependency, the call fails with `unavailable` and a message naming what is missing. The error tells the agent at the moment it matters, so the reference does not explain prerequisites.
- **The manual in `docs/`** is for operating and configuring Tau, so it names the providers, keys, and dependencies each feature needs.
- **CLI help and diagnostics.** Usage, prerequisites, actionable errors, and public doc links. The person running a command may not be inside Tau, so do not depend on `tau_docs`.
- **`README.md`** is the landing page for someone who has just opened the repository. Read alone, it gives a coherent picture of what Tau is and can do, links to the docs instead of repeating them, and reads in about a minute.
- **Code comments.** Constraints and reasons the code cannot show, without narration.

## Documentation

`docs/` is the version-matched manual for people and agents who use, operate, configure, or integrate Tau. It is short on purpose, because agents load a whole page with each read. Agents tend to add a paragraph for every change and call it thoroughness, which once grew the docs past 70,000 tokens. Hold every change and review to these rules.

**The default is no docs change.** Most bug fixes and internal changes need none, and a new slash command rarely does, because `/help` lists it. When behavior changes:

1. Correct anything in the docs that has become wrong. Wrong docs are never acceptable.
2. Add text only if a reader would otherwise fail a task, choose wrongly, or make a consequential mistake. If it is unclear what the reader would do differently without the passage, leave it out.
3. Describe a new feature briefly: what it is for, how to use it, and limits that could change the reader's approach.
4. Give each rule one home, and link to it from other pages.
5. Prefer replacing text over adding it. When a page grows, cut something.

An unanswered question is not by itself a reason to add text. Check the report against the source, then apply the same test.

These do not belong in the docs:

- Internals: class names, call chains, state transitions, and how components coordinate.
- Rare failures, validation details, and limits or deadlines that do not change what the reader does.
- Anything readers get from `--help`, `/help`, tool descriptions, the Code Mode reference, or exported types.
- General developer knowledge, and setup steps owned by other products.
- Instructions for the agent, feature history, change narratives ("added", "no longer"), and security advice beyond `docs/security.md`.
- Rollout steps for one change, such as when to run its migration. They belong in the pull request or release. A procedure readers repeat across releases, such as upgrading the history service, belongs in the manual.
- Unrelated undocumented behavior, unless someone asks.

Form:

- Lead with the normal path, and show configuration and contracts as handwritten types and small examples. Integrators get an overview and can read the source.
- Describe agent behavior in the third person. Give direct instructions only for the reader's own actions.
- Check every example and type against the source, because readers copy examples.
- Add a page only for a separate reader task, never just to fit a size limit. The corpus is flat, and each page appears once in `docs/manifest.json`.
- The size limits in `test/tau_docs_corpus.test.js` and `scripts/copy-tau-docs.js` are a last resort, and staying under them does not make an addition acceptable. Do not raise them unless the user asks.

<!-- agents:subagents:start -->

## Subagent model selection

When neither the user nor active instructions request a subagent model or reasoning effort, omit the model override so the subagent uses the same model and settings as you. A model allowlist alone is not a request to select a model.

When a model is requested without an effort, use its default below. When an effort is explicitly requested, preserve it. If the environment cannot select the requested combination, explain the limitation rather than silently substituting another model.

For Claude subagents, prefer the Claude Code models, which use subscription limits instead of paid API usage. Use the direct Anthropic API only when the user or active instructions ask for it, so a plain request for Sonnet, Opus, or Haiku means the Claude Code model. If Claude Code is unavailable or out of limits, say so instead of switching to the API.

- Luna: `openai-codex/gpt-6-luna`; allowed efforts: low, medium, high, xhigh; default: `medium`.
- Terra: `openai-codex/gpt-6.1-terra`; allowed efforts: low, medium, high; default: `medium`.
- Sol: `openai-codex/gpt-6.2-sol`; allowed efforts: low, medium, high; default: `medium`.
- Astra: `openai-codex/gpt-6.3-astra`; allowed efforts: low, medium, high; default: `medium`.
- Helium: `google/gemini-helium`; allowed efforts: low, medium, high; default: `medium`.
- Neon: `google/gemini-4-neon`; allowed efforts: low, medium, high; default: `medium`.
- Antigravity Neon: `antigravity/gemini-4-neon`; allowed efforts: low, medium, high; default: `medium`.
- Carbon: `google/gemini-4-carbon`; allowed efforts: low, medium, high; default: `medium`.
- Sonnet: `anthropic/claude-sonnet-5-6`; allowed efforts: low, medium, high; default: `medium`.
- Claude Code Sonnet: `claude-code/claude-sonnet-5-6`; allowed efforts: low, medium, high; default: `medium`.
- Claude Code Opus: `claude-code/claude-opus-5-6`; allowed efforts: low, medium, high; default: `medium`.
- Claude Code Haiku: `claude-code/claude-haiku-5-5`; allowed efforts: low, medium, high; default: `medium`.
- Opus: `anthropic/claude-opus-5-6`; allowed efforts: low, medium, high; default: `medium`.

Helium, Neon, Antigravity Neon, Carbon, Sonnet, Claude Code Sonnet, Claude Code Opus, Claude Code Haiku, and Opus may be selected as model overrides only when explicitly requested by the user or active instructions. Do not select them on your own. This does not prevent inheriting the parent model when no override is requested.
<!-- agents:subagents:end -->
