# TUI

`tau` starts the terminal interface in the current directory, and `tau attach` starts the same interface against a [remote host](remote-sessions.md). `/help` lists commands, keyboard shortcuts, loaded skills, and context files. This page covers what is hard to discover on your own.

## Sending input

Enter submits, and Shift+Enter or Ctrl+J inserts a newline. While the agent is working:

- **Enter steers:** the agent reads all steering messages before its next model call.
- **Ctrl+Enter queues:** the agent takes one queued message each time it would otherwise stop.
- **Alt+Up** brings back pending messages without interrupting the agent.

**Escape** interrupts the main agent or a manual compaction. Both Escape and Alt+Up cancel pending messages across clients and restore them only in your editor: steering messages first, then queued messages, then your draft.

Pressing Enter twice on an empty editor retries from the current history. Pressing Escape twice clears the editor.

`@src/main.ts` mentions a file and `@@skill:code-review` activates a skill. Tab completes both. Piped input becomes the first message: `printf 'summarize the changes' | tau`.

## Running commands yourself

```text
!git status --short
!!git diff --stat
```

`!` runs a command in the execution environment and adds the output to the model's context without starting a turn. During a turn, the output joins it at the agent's next step. `!!` runs a command without adding anything to the context.

## Commands

| Command | Behavior |
| --- | --- |
| `/new` | Start another session in the same environment. |
| `/diff [git diff args]` | Review changes in the browser. |
| `/compact` | [Compact the conversation](sessions.md#compaction) while the main agent is idle. |
| `/auto-compact [tokens\|default]` | Show or set the automatic-compaction threshold. |
| `/reload` | [Refresh instructions and shared resources](sessions.md#reload) with all agents idle. |
| `/persona:<id>`, `/prompt:<id>`, `/theme:<id>` | Switch persona, fill the editor from a prompt, or switch theme for this run. |
| `/copy-text`, `/copy-code` | Copy from the last response. |
| `/export-response` | Send the last response to your Markdown service. |
| `/listen`, `/speak`, `/auto-speak` | Speech (macOS). |

Shift+Tab cycles reasoning levels. In `medium → high`, `medium` is current and `high` is your pending choice. Tau applies the last choice when you pause, or before it sends your next message or retry.

Ctrl+P cycles personas, Ctrl+T shows thinking, and Ctrl+S copies the draft and clears the editor. Alt+Down selects a running subagent and Ctrl+G interrupts it. Escape leaves subagents running.

## Diff review

`/diff` takes a Git snapshot from the execution environment and opens a browser tool on the client machine. It prepares a guide to the changes and supports comments on files and lines. Submitting adds the review to the session as a user message without starting a turn, so send a follow-up when you want the agent to act on it. The agent can open the same tool itself through `diff_review`.

## Speech

Speech works on macOS and needs `ffmpeg` (`brew install ffmpeg`). The TUI process reads the credentials, including when attached to a remote host.

- `/listen` or Ctrl+Y dictates into the editor with live transcription. Enter submits while recording, and Ctrl+Y stops without submitting. It needs `ELEVENLABS_API_KEY`. If transcription fails, the recording stays on disk, and `/listen retry` or `/listen discard` handles it.
- Tab while recording switches cleanup on or off for that recording, starting from `speech.cleanupStyle`. Cleanup needs `OPENAI_API_KEY`. It removes fillers and false starts and fixes punctuation, keeping your wording, and it sees your vocabulary and the recent conversation to fix misheard words. If cleanup fails, the raw transcript stays in the editor without being submitted.
- `/speak` reads the last response aloud, and `/auto-speak` reads each final answer. Both need `OPENAI_API_KEY` for rewriting and `ELEVENLABS_API_KEY` for audio.

Configure the voice, shortcut, cleanup style, and vocabulary in `speech`. A configured voice has no fallback, and without one Tau uses its default voices. See [configuration](configuration.md).

## Exporting a response

`/export-response` sends the last completed response to the service set in `markdownExport`:

```http
POST <url>
Authorization: Bearer <token, if configured>

{"version":1,"markdown":"# Proposal\n..."}
```

The service must answer `201` with `{"version":1,"url":"https://example.com/document/123"}`. Tau shows the URL and never retries.

## Terminal status

The TUI reports `working`, `done`, `error`, or `idle` through the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status), so a supporting terminal can show which sessions need attention. Set `PI_PROGRAM_STATUS=0` to turn this off.

## Startup flags

`--no-client-tools` stops the TUI from offering client tools, which you need when a second client attaches to the same session. `--no-agent-context-files` turns off `AGENTS.md` loading.
