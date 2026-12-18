import type { Readable } from "node:stream";
import { ReadStream } from "node:tty";
import { inspect, parseArgs } from "node:util";
import { mainAgent } from "../../protocol/session_protocol.js";
import { createTauSdkClient } from "../../sdk/client.js";
import type { TauSdkClient, TauSdkSession, TauSdkSessionIdleReason } from "../../sdk/types.js";
import { parsePersonaOption } from "../cli.js";

export const runHelp = `usage:
  tau run [--persona <id>[:<level>]] [--no-agent-context-files] [--json] < task.txt
  tau run --session <id> [--json] < task.txt

read the task from stdin and run until the main agent stops. without --session, this
starts a new session in the current directory. --session continues a saved session
in its own working directory, with its persona and settings. the session must not
be open in another Tau process, such as a TUI.

stdout gets the final assistant response. with --json, it gets one JSON object:
  {"sessionId":"...","idleReason":{"status":"completed"},"response":"..."}
stderr gets the session ID as soon as it is known, then progress and diagnostics.
the exit code is nonzero if the task fails, is blocked, or is interrupted, or if
Tau does not shut down cleanly, for example because history is incomplete.

the agent uses Tau's own tools and permissions, and the caller's permission
settings do not apply. background jobs stop when the command exits. use
tau history read <id> to see the transcript.

options:
  --persona, -p <id>[:<level>]  persona and reasoning level for a new session.
  --session <id>                continue a saved session.
  --json                        print the result as JSON.
  --no-agent-context-files      do not load AGENTS.md into a new session.
  --help, -h                    show this help without reading stdin.`;

export async function runHeadlessCommand(
  argv: string[],
  options: {
    cwd?: string;
    stdin?: Readable;
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    signal?: AbortSignal;
    createClient?: typeof createTauSdkClient;
  } = {},
): Promise<number> {
  const stdout = options.stdout ?? ((text) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text) => process.stderr.write(text));
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: "boolean", short: "h" },
      persona: { type: "string", short: "p" },
      session: { type: "string" },
      json: { type: "boolean" },
      "no-agent-context-files": { type: "boolean" },
    },
  });
  if (values.help) {
    stdout(`${runHelp}\n`);
    return 0;
  }
  if (
    values.session !== undefined &&
    (!values.session || values.persona !== undefined || values["no-agent-context-files"])
  ) {
    throw new Error("--session requires an ID and cannot be combined with new-session options");
  }
  const persona = values.persona === undefined ? undefined : parsePersonaOption(values.persona);
  const stdin = options.stdin ?? process.stdin;
  if (stdin instanceof ReadStream && stdin.isTTY)
    throw new Error("tau run requires a task on stdin");
  options.signal?.throwIfAborted();
  let client: TauSdkClient | undefined;
  let session: TauSdkSession | undefined;
  let interrupt: Promise<unknown> | undefined;
  let readingInput = true;
  const onAbort = () => {
    if (readingInput) stdin.destroy(new Error("run interrupted"));
    if (session)
      interrupt ??= session
        .interrupt()
        .catch((error: unknown) => stderr(`failed to interrupt: ${String(error)}\n`));
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let shutdownFailed = false;
  let result: { sessionId: string; idleReason: TauSdkSessionIdleReason; response: string };
  try {
    let input = "";
    stdin.setEncoding("utf8");
    for await (const chunk of stdin) input += chunk;
    readingInput = false;
    if (!input.trim()) throw new Error("tau run requires a nonempty task on stdin");
    client = await (options.createClient ?? createTauSdkClient)({
      cwd: options.cwd ?? process.cwd(),
      noAgentContextFiles: values["no-agent-context-files"],
      requireCompleteHistory: true,
      initialize: { client: { name: "tau-run", version: "1" } },
      onDiagnostic: (diagnostic) => stderr(`${JSON.stringify(diagnostic)}\n`),
    });
    options.signal?.throwIfAborted();
    session = values.session
      ? await client.sessions.observe(values.session)
      : await client.sessions.create({
          executionEnvironment: { kind: "local", cwd: options.cwd ?? process.cwd() },
          attributes: { source: "cli" },
          notifications: false,
          ...(persona
            ? { personaId: persona.personaId, reasoning: persona.reasoningOverride }
            : {}),
        });
    stderr(`session: ${session.id}\n`);
    options.signal?.throwIfAborted();
    stderr("running task\n");
    const { messageId } = await session.send(input);
    const idleReason = await session.waitForIdle();
    if (!idleReason) throw new Error("the main agent stopped without an idle reason");
    await interrupt;
    const { messages } = mainAgent(session.state);
    const inputIndex = messages.findIndex((entry) => entry.id === messageId);
    const last = messages.findLast(
      (entry, index) =>
        inputIndex >= 0 &&
        index > inputIndex &&
        entry.message.role === "assistant" &&
        "stopReason" in entry.message,
    )?.message;
    const response =
      last?.role === "assistant"
        ? last.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("")
        : "";
    result = { sessionId: session.id, idleReason, response };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    try {
      await client?.close();
    } catch (error) {
      shutdownFailed = true;
      stderr(`failed to shut down: ${inspect(error, { depth: null, colors: false })}\n`);
    }
  }
  const { idleReason, response } = result;
  stderr(`agent stopped: ${idleReason.status}\n`);
  if (idleReason.status === "failed" || idleReason.status === "blocked")
    stderr(`${idleReason.message}\n`);
  if (values.json) stdout(`${JSON.stringify(result)}\n`);
  else stdout(response);
  return idleReason.status === "completed" && !options.signal?.aborted && !shutdownFailed ? 0 : 1;
}
