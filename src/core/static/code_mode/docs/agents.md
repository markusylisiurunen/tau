# @tau/agents

Start and steer workers, check their status, and read their replies. You can manage the workers you started and the workers they started. Follow the delegation policy in your instructions. Workers keep running when a program ends or is cancelled.

```js
import { spawn } from "@tau/agents";
import { printText } from "@tau/core";

const worker = await spawn(
  "Review src/auth for unchecked errors. Report file, line, and problem.",
  {
    title: "Review src/auth",
  },
);
printText(`${worker.id}: notifyOnCompletion=${worker.notifyOnCompletion}`);
```

Leave `notifyOnCompletion` at its default. When `spawn` returns `true` for that field, do independent work, then end your turn if the worker is still running. Its notification starts a new turn if you are idle. For a completed turn, use `readResponse(id)` to get the reply.

When the field is `false`, wait for any result you need before ending your turn. If the user explicitly requests a same-turn wait or a program consumes the result directly, set `notifyOnCompletion: false` at launch to avoid a second delivery. Use `wait_for_agents` in the conversation or `waitUntilIdle(id)` in a program.

## API

```ts
function launchOptions(): Promise<{
  inherited: { model: string };
  overrides: Array<{ model: string }>; // models you may pass to spawn
  capacity: Capacity;
}>;
function spawn(prompt: string, options: SpawnOptions): Promise<Worker>;
function fork(
  id: string,
  options: { title: string; notifyOnCompletion?: boolean },
): Promise<Worker>;
function list(): Promise<{ agents: Worker[]; capacity: Capacity }>;
function read(id: string): Promise<Worker>;
function sendInput(
  id: string,
  message: string,
  options: { mode: "queue" | "steer" },
): Promise<Worker>;
function interrupt(
  id: string,
  options?: { wait?: boolean; scope?: "agent" | "subtree" },
): Promise<Worker>;
function waitUntilIdle(id: string): Promise<Worker>;
function readResponse(id: string): Promise<string>;
function setCompletionNotification(
  id: string,
  enabled: boolean,
): Promise<Worker>;

type SpawnOptions = {
  title: string; // one line
  model?: string; // an allowed override from launchOptions()
  workingDirectory?: string; // defaults to yours
  notifyOnCompletion?: boolean; // default: true when completion notifications are available to you, otherwise false
};

type Capacity = { running: number; limit: number }; // shared across the session, not reserved

type Worker = {
  id: string;
  parentId: string;
  depth: number;
  title: string;
  model: string;
  workingDirectory: string;
  notifyOnCompletion: boolean; // whether you are notified when it finishes
  pending: { queue: number; steer: number };
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    contextTokens: number;
    contextWindow: number;
    cost: number;
  };
} & (
  | { status: "working" | "stopping" }
  | { status: "idle"; reason: "completed" | "interrupted" }
  | {
      status: "idle";
      reason: "failed";
      error: { code: string; message: string };
    }
);
```

## Workers

`spawn` starts a fresh conversation. The prompt must carry all the context a worker needs. A worker inherits your model and working directory. Pass a `model` only when your instructions call for one of the allowed overrides.

Use `fork` to explore different follow-ups to the same investigation. It copies an idle native worker you started, including its conversation, last outcome, model and working directory. The copy has a new ID and stays idle until you call `sendInput`. Its conversation is independent, but files are shared. Jobs and child workers stay with the original. Notification defaults match `spawn` and apply to future turns.

`sendInput` with `"queue"` starts a separate turn after current work, and `"steer"` delivers the message during the current turn as soon as possible. Either starts a turn when the worker is idle. `interrupt` stops the turn and drops pending input, and by default waits until the worker has stopped. `scope: "subtree"` includes the worker's descendants. Background jobs that workers started keep running.

When your instructions list completion notifications as unavailable, `notifyOnCompletion: true` and `setCompletionNotification` fail with `unavailable`.

`waitUntilIdle` returns once the worker has no active turn or pending input, also after a failed or interrupted turn. It does not wait for the worker's descendants or jobs, and cancelling the wait leaves the worker running.

Workers come back idle after a restart. A turn cut short ends as interrupted. Native workers keep pending input as conversation history without acting on it.

## Replies and transcripts

`read(id)` gives you status and pending input counts. `readResponse(id)` returns the full reply only if the latest turn completed normally and has a reply. A completed turn can still report that the task failed.

To inspect messages and tool results, even after a failed or interrupted turn, use `read({ agentId: id })` from `@tau/transcript`. Native workers' saved conversations stay readable even if they can no longer run.

## Errors

| `code` | Meaning |
| --- | --- |
| `unknown_agent` | The ID is not a worker you can manage. |
| `operation_failed` | The request cannot be done now, such as a full capacity, a stopping worker, a model you may not use, or a turn that did not complete. |
| `expired_content` | No reply is available for the latest turn. |
| `unavailable` | The worker cannot run, or you lack the capability to manage workers or request completion notifications. |
