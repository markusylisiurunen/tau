import { resolve } from "node:path";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import stripAnsi from "strip-ansi";
import { Type } from "typebox";
import { z } from "zod";
import { formatPathForDisplay } from "../utils/format.js";
import { bytesToTokens } from "../utils/token.js";
import { formatBytes, type TruncationResult, truncateForTokens } from "../utils/truncate.js";
import { formatZodError } from "../utils/zod.js";
import type { ToolActivity } from "./activity.js";
import type { BashJobRegistry } from "./bash_jobs.js";
import { MAX_COMMAND_CAPTURE_BYTES, type ToolExecutionBackend } from "./execution_backend.js";
import { writeOutputFile } from "./output_file.js";
import {
  buildToolRunPresentation,
  executionMetadata,
  type ModelContent,
  resultMetadata,
  type ToolCardDetailTruncation,
  type ToolCardLine,
  type ToolRunPresentation,
} from "./presentation.js";
import {
  type AgentTool,
  createTextToolOutcome,
  executeTool,
  type ToolExecutionContext,
  type ToolExecutionOutcome,
  type ToolImplementationOutcome,
} from "./registry.js";
import { TOOL_NAME_BASH } from "./tool_names.js";
import {
  describeLog,
  executionInfo,
  type OutputSize,
  outputSizeParameter,
  outputSizeSchema,
  outputTokens,
} from "./tool_output.js";

const BASH_DESCRIPTION = [
  "Run a command in a fresh non-interactive login Bash shell in the current working directory and return its output. There is no terminal or stdin, so commands that prompt for input or open an editor hang or fail.",
  "Run a command in the foreground, with a timeout that fits it, when you would only wait for it to finish. Use background: true when you can make useful progress while it runs, for example reading code while a test suite runs, and to keep a service running or let work continue across turns and interruptions. Starting several independent background jobs and then waiting for them runs them in parallel. Use background mode instead of tmux or shell &. A background run returns a job ID right away, and the Bash job tools read, wait for, or stop the job. Jobs survive turns and interruptions, but their IDs and logs are lost when the session restarts. If a job ID you were given is unknown, the command may still have run or still be running, so check the process and output state before you start it again.",
  "Search file contents with `rg` and find files with `fd` when they are installed, because they are fast and skip ignored files. Otherwise use `grep` and `find`.",
  "For scratch files, use `mktemp` or `mktemp -d`. Other agents may run at the same time, so fixed names such as `/tmp/out.txt` can collide.",
  "The worktree may hold other people's uncommitted work. Run `git reset --hard`, `git checkout -- <path>`, `git restore`, `git clean`, `git stash`, force pushes, rebases of shared branches, and commands with `--no-verify` only when the user asked for that operation or a step their request clearly implies. Use non-interactive Git commands.",
].join("\n\n");

const BASH_COMMAND_DESCRIPTION = "The Bash command to run.";

const BASH_WORKING_DIRECTORY_DESCRIPTION =
  "Single-line working directory for the command. Defaults to the current working directory. Use this instead of `cd` in the command.";

const BASH_TIMEOUT_DESCRIPTION =
  "Required for foreground commands. Set a positive timeout in milliseconds that fits the command. Omit for background jobs.";

export const BASH_TOOL: Tool = {
  name: TOOL_NAME_BASH,
  description: BASH_DESCRIPTION,
  parameters: Type.Object(
    {
      background: Type.Optional(
        Type.Boolean({
          description:
            "Run as a background job and return its ID right away. Use it when you can make progress while the command runs, for a service that keeps running, or for work that continues across turns. Cannot be combined with timeout or outputSize.",
        }),
      ),
      command: Type.String({
        description: BASH_COMMAND_DESCRIPTION,
      }),
      workingDirectory: Type.Optional(
        Type.String({
          description: BASH_WORKING_DIRECTORY_DESCRIPTION,
          pattern: "^[^\\r\\n]+$",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description: BASH_TIMEOUT_DESCRIPTION,
          exclusiveMinimum: 0,
        }),
      ),
      outputSize: outputSizeParameter("Foreground commands only."),
    },
    { additionalProperties: false },
  ),
};

export interface BashTruncationInfo {
  projection: TruncationResult;
  captureTruncated: boolean;
  log?: string;
}

export async function prepareBashOutput(
  output: string,
  captureTruncated: boolean,
  maxTokens: number,
  backend: ToolExecutionBackend,
): Promise<BashTruncationInfo> {
  const cleanOutput = stripAnsi(output);
  const projection = truncateForTokens(cleanOutput, {
    maxTokens,
    strategy: "middle",
  });
  const path = projection.truncated ? await writeOutputFile(backend, cleanOutput) : undefined;

  return {
    projection,
    captureTruncated,
    log: path ? describeLog(path, cleanOutput, projection) : undefined,
  };
}

export function getBashStatus(args: {
  exitCode: number | null;
  aborted: boolean;
  timedOut: boolean;
  closeSignal: string | null;
  timeoutMs: number;
}): { notice?: string; label: string } {
  if (args.timedOut) {
    return { notice: `Command timed out after ${args.timeoutMs}ms.`, label: "timed out" };
  }
  if (args.aborted) {
    return { notice: "Command was cancelled.", label: "cancelled" };
  }
  if (args.closeSignal) {
    return {
      notice: `Command was terminated by signal ${args.closeSignal}.`,
      label: args.closeSignal,
    };
  }
  return { label: `exit ${args.exitCode ?? "?"}` };
}

function appendBashNotice(output: string, notice: string): string {
  const trimmedOutput = output.trimEnd();
  return trimmedOutput ? `${trimmedOutput}\n\n[${notice}]` : notice;
}

export function formatBashUserMessageText(args: {
  command: string;
  truncationInfo: BashTruncationInfo;
  exitCode: number | null;
  terminationNotice?: string;
}): string {
  const { command, truncationInfo, exitCode, terminationNotice } = args;
  const { projection, captureTruncated, log } = truncationInfo;

  const outputForContext = projection.content.trimEnd() || (terminationNotice ? "" : "(no output)");
  const truncNote =
    projection.truncated || captureTruncated
      ? `\n\n[Output truncated for context: ${projection.outputLines} lines / ${formatBytes(projection.outputBytes)} shown of ${projection.totalLines} lines / ${formatBytes(projection.totalBytes)} (full output estimate: ~${bytesToTokens(projection.totalBytes)} tokens).${log ? ` Retained text saved to ${log}.` : ""}]`
      : "";
  const resultText = `${outputForContext}${truncNote}`;
  const resultWithStatus = terminationNotice
    ? appendBashNotice(resultText, terminationNotice)
    : `${resultText}${exitCode !== null && exitCode !== 0 ? `\n(exit ${exitCode})` : ""}`;
  const bashContextText = `$ ${command}\n${resultWithStatus}`;
  return `Bash command output:\n${bashContextText}`;
}

export function buildBashPresentation(args: {
  toolName: string;
  operation?: string;
  subject: string;
  truncationInfo: BashTruncationInfo;
  content: ModelContent;
  status: string | undefined;
  durationMs: number;
  workingDirectoryLabel?: string;
  actionLabel?: string;
  detailTruncation?: Exclude<ToolCardDetailTruncation, false>;
}): ToolRunPresentation {
  const { truncationInfo, durationMs } = args;
  const { projection, captureTruncated } = truncationInfo;

  const detailText = projection.content.replace(/\r\n?/g, "\n").trimEnd();
  const details: ToolCardLine[] = detailText
    ? detailText.split("\n").map((text) => ({ text, wrap: "character" }))
    : [];
  return buildToolRunPresentation({
    toolName: args.toolName,
    operation: args.operation,
    subject: args.subject,
    details,
    metadata: executionMetadata({
      content: args.content,
      truncated: projection.truncated || captureTruncated,
      durationMs,
      status: args.status,
      workingDirectoryLabel: args.workingDirectoryLabel,
    }),
    ...(args.detailTruncation ? { detailTruncation: args.detailTruncation } : {}),
    actionOverrides: args.actionLabel
      ? { succeeded: args.actionLabel, failed: args.actionLabel }
      : undefined,
  });
}

function resolveBashWorkingDirectory(args: {
  contextCwd?: string;
  workingDirectory?: string;
}): string {
  const baseCwd = args.contextCwd ?? process.cwd();
  return args.workingDirectory ? resolve(baseCwd, args.workingDirectory) : baseCwd;
}

const bashArgsSchema = z
  .object({
    background: z.boolean().optional(),
    command: z.string(),
    workingDirectory: z.string().optional(),
    timeout: z.number().optional(),
    outputSize: outputSizeSchema,
  })
  .strict();

function parseBashArgs(raw: unknown):
  | {
      ok: true;
      data: {
        command: string;
        workingDirectory?: string;
        outputSize?: OutputSize;
        commandForDisplay: string;
      } & ({ background: true } | { background: false; timeout: number });
    }
  | { ok: false; error: string; commandForDisplay: string } {
  const rawRecord =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  const commandForDisplay =
    rawRecord && typeof rawRecord.command === "string"
      ? rawRecord.command.trim() || "(invalid command)"
      : "(invalid command)";

  const parsed = bashArgsSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: formatZodError(parsed.error),
      commandForDisplay,
    };
  }

  const command = parsed.data.command.trim();
  if (!command) {
    return { ok: false, error: "command must not be empty.", commandForDisplay };
  }

  const workingDirectory = parsed.data.workingDirectory?.trim();
  if (parsed.data.workingDirectory !== undefined && !workingDirectory) {
    return { ok: false, error: "workingDirectory must not be empty.", commandForDisplay };
  }
  if (workingDirectory && /[\r\n]/.test(workingDirectory)) {
    return {
      ok: false,
      error: "workingDirectory must be a single line.",
      commandForDisplay,
    };
  }
  if (parsed.data.timeout !== undefined && parsed.data.timeout <= 0) {
    return { ok: false, error: "timeout must be greater than 0.", commandForDisplay };
  }
  if (parsed.data.background && rawRecord && "timeout" in rawRecord) {
    return {
      ok: false,
      error:
        "timeout is only available for foreground commands; background jobs have no execution deadline.",
      commandForDisplay,
    };
  }
  if (parsed.data.background && "outputSize" in parsed.data) {
    return {
      ok: false,
      error:
        "outputSize is only available for foreground commands; set it on a job read, wait, or stop instead.",
      commandForDisplay,
    };
  }
  const data = {
    command,
    workingDirectory,
    outputSize: parsed.data.outputSize,
    commandForDisplay: command,
  };
  if (parsed.data.background) return { ok: true, data: { ...data, background: true } };
  if (parsed.data.timeout === undefined) {
    return { ok: false, error: "timeout is required for foreground commands.", commandForDisplay };
  }
  return { ok: true, data: { ...data, background: false, timeout: parsed.data.timeout } };
}

function getBashSubject(raw: unknown): string {
  const parsed = parseBashArgs(raw);
  return parsed.ok ? parsed.data.commandForDisplay : parsed.commandForDisplay;
}

export function createBashToolDefinition(
  backend: ToolExecutionBackend,
  { cwd, home, bashJobs }: { cwd: string; home: string; bashJobs: BashJobRegistry },
): AgentTool {
  return {
    schema: BASH_TOOL,
    describe: (toolCall) => {
      const parsedArgs = parseBashArgs(toolCall.arguments);
      const workingDirectory = resolveBashWorkingDirectory({
        contextCwd: cwd,
        workingDirectory: parsedArgs.ok ? parsedArgs.data.workingDirectory : undefined,
      });
      return {
        presentation: buildToolRunPresentation({
          toolName: TOOL_NAME_BASH,
          subject: getBashSubject(toolCall.arguments),
          metadata: [formatPathForDisplay(workingDirectory, home)],
        }),
      };
    },
    async execute(
      toolCall: ToolCall,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionOutcome> {
      const { signal } = context;
      const parsedArgs = parseBashArgs(toolCall.arguments);
      const commandForDisplay = parsedArgs.ok
        ? parsedArgs.data.commandForDisplay
        : parsedArgs.commandForDisplay;
      const subject = commandForDisplay;
      const effectiveWorkingDirectory = resolveBashWorkingDirectory({
        contextCwd: cwd,
        workingDirectory: parsedArgs.ok ? parsedArgs.data.workingDirectory : undefined,
      });

      const workingDirectoryLabel = formatPathForDisplay(effectiveWorkingDirectory, home);
      const blocked = (
        reason: string,
        semanticOutcome: ToolExecutionOutcome["outcome"] = "blocked",
      ): ToolImplementationOutcome => {
        const outcome = createTextToolOutcome(reason, semanticOutcome);
        const uiEvent: ToolActivity = {
          type: "bash_blocked",
          toolCallId: toolCall.id,
          command: commandForDisplay,
          presentation: buildToolRunPresentation({
            toolName: TOOL_NAME_BASH,
            subject: commandForDisplay,
            details: [{ text: reason }],
            metadata: [workingDirectoryLabel],
          }),
          reason,
        };
        return { content: outcome.content, outcome: outcome.outcome, uiEvent };
      };

      if (!parsedArgs.ok) {
        return executeTool(context, () => blocked(`Invalid arguments: ${parsedArgs.error}`));
      }

      const { command, outputSize } = parsedArgs.data;

      return executeTool(
        context,
        async () => {
          try {
            if (parsedArgs.data.background) {
              const id = await bashJobs.start(backend, command, effectiveWorkingDirectory, signal);
              const text = `Started Bash job ${id} in ${JSON.stringify(effectiveWorkingDirectory)}.`;
              const outcome = createTextToolOutcome(text, "succeeded");
              const uiEvent: ToolActivity = {
                type: "bash_execution",
                toolCallId: toolCall.id,
                command,
                exitCode: null,
                presentation: buildToolRunPresentation({
                  toolName: TOOL_NAME_BASH,
                  subject: `bash job ${id}`,
                  operation: "background",
                  details: [{ text: `command: ${JSON.stringify(command)}`, wrap: "character" }],
                  metadata: [workingDirectoryLabel, ...resultMetadata(text)],
                  actionOverrides: { succeeded: "started" },
                }),
              };
              return { ...outcome, uiEvent };
            }
            const startedAt = Date.now();
            const { timeout } = parsedArgs.data;
            const {
              output,
              exitCode,
              truncated: captureTruncated,
              aborted,
              timedOut,
              closeSignal,
            } = await backend.runBash(command, {
              signal,
              timeoutMs: timeout,
              maxCaptureBytes: MAX_COMMAND_CAPTURE_BYTES,
              cwd: effectiveWorkingDirectory,
            });
            const durationMs = Math.max(0, Date.now() - startedAt);
            const { notice, label } = getBashStatus({
              exitCode,
              aborted,
              timedOut,
              closeSignal,
              timeoutMs: timeout,
            });

            const truncationInfo = await prepareBashOutput(
              output,
              captureTruncated,
              outputTokens(outputSize),
              backend,
            );
            const info = executionInfo({
              exitCode,
              durationMs,
              terminationNotice: notice,
              projection: truncationInfo.projection,
              captureTruncated,
              log: truncationInfo.log,
            });
            const toolText = truncationInfo.projection.content
              ? `${info}\n${truncationInfo.projection.content}`
              : info;
            const isError = notice !== undefined || exitCode !== 0;
            const presentation = buildBashPresentation({
              toolName: TOOL_NAME_BASH,
              subject: command,
              truncationInfo,
              content: toolText,
              status: label,
              durationMs,
              workingDirectoryLabel,
            });

            const outcome = createTextToolOutcome(
              toolText,
              aborted || timedOut ? "cancelled" : isError ? "failed" : "succeeded",
            );
            const uiEvent: ToolActivity = {
              type: "bash_execution",
              toolCallId: toolCall.id,
              command,
              presentation,
              exitCode,
            };
            return { content: outcome.content, outcome: outcome.outcome, uiEvent };
          } catch (error) {
            if (
              (signal.aborted && error === signal.reason) ||
              (error instanceof Error && error.name === "AbortError")
            ) {
              throw error;
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            return blocked(`Could not execute command: ${errorMessage}`, "failed");
          }
        },
        {
          type: "bash_started",
          toolCallId: toolCall.id,
          command,
          presentation: buildToolRunPresentation({
            toolName: TOOL_NAME_BASH,
            subject: command,
            metadata: [workingDirectoryLabel],
          }),
        },
      );
    },
  };
}
