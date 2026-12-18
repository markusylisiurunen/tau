# @tau/agents

Start and steer workers and read what they did. You can manage the workers you started and the workers they started. Follow the delegation policy in your instructions. Workers keep running when a program ends or is cancelled.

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
function trace(id: string, options?: TraceOptions): Promise<TracePage>;
function readText(id: string, ref: string): Promise<string>;
function readContent(
  id: string,
  ref: string,
  options?: { cursor?: string },
): Promise<ContentPage>;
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

type TraceOptions = {
  kinds?: Array<"input" | "assistant" | "tool_call" | "tool_result">;
  toolName?: string;
  limit?: number; // 1–50, default 20
  cursor?: string;
};
type TracePage = { entries: TraceEntry[]; nextCursor?: string };
type TraceEntry =
  | { kind: "input"; content: TraceContent }
  | { kind: "assistant"; content: TraceContent }
  | {
      kind: "tool_call";
      callId: string;
      toolName: string;
      arguments: TraceContent;
    }
  | {
      kind: "tool_result";
      callId: string;
      toolName: string;
      outcome: "succeeded" | "failed";
      content: TraceContent;
    };
type TraceContent =
  | { kind: "inline"; blocks: ContentBlock[] }
  | { kind: "reference"; ref: string; bytes: number };
type ContentBlock =
  | { type: "text"; text: string }
  | { type: "json"; value: JsonValue }
  | { type: "image"; mimeType: string; data: string }
  | { type: "unavailable"; reason: string };
type ContentPage = { blocks: ContentBlock[]; nextCursor?: string };
```

## Workers

The prompt must carry all the context a worker needs. A worker inherits your model and working directory. Pass a `model` only when your instructions call for one of the allowed overrides.

`sendInput` with `"queue"` starts a separate turn after current work, and `"steer"` delivers the message during the current turn as soon as possible. Either starts a turn when the worker is idle. `interrupt` stops the turn and drops pending input, and by default waits until the worker has stopped. `scope: "subtree"` includes the worker's descendants. Background jobs that workers started keep running.

When your instructions list completion notifications as unavailable, `notifyOnCompletion: true` and `setCompletionNotification` fail with `unavailable`.

`waitUntilIdle` returns once the worker has no active turn or pending input, also after a failed or interrupted turn. It does not wait for the worker's descendants or jobs, and cancelling the wait leaves the worker running.

Workers keep their conversation when Tau restarts and come back idle. A run cut off by the restart ends as interrupted. Native workers keep pending input as conversation history without acting on it. If a native worker cannot run, you can still read its saved conversation with `trace`.

## Responses and traces

`readResponse` returns the full text of the latest turn and fails unless that turn completed normally. A completed turn can still report that the worker did not accomplish its task.

`trace` reads the worker's conversation: the messages it received, its replies, and its tool calls and results. It returns the newest matching entries, and `nextCursor` pages back through older ones. Small content is inline. Larger content has a `ref`: read its text with `readText`, or page through it with `readContent`, joining text blocks in order. A native worker’s trace includes earlier messages even after it compacts its context. Pending input and status are in `read`, not in the trace.

## Errors

| `code` | Meaning |
| --- | --- |
| `unknown_agent` | The ID is not a worker you can manage. |
| `operation_failed` | The request cannot be done now, such as a full capacity, a stopping worker, a model you may not use, or a turn that did not complete. |
| `expired_content` | The content is no longer available or not complete. |
| `invalid_cursor` | The cursor does not belong to this query. |
| `unavailable` | The worker cannot run, or you lack the capability to manage workers or request completion notifications. |
