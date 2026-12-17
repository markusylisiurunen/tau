import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { z } from "zod";
import {
  CODE_MODE_MAX_OUTPUT_TOKENS_DESCRIPTION,
  describeTauCodeModePackages,
  TAU_CODE_MODE_DEFAULT_MAX_OUTPUT_TOKENS,
  TAU_CODE_MODE_MAX_OUTPUT_TOKENS,
} from "../../code_mode/runtime.js";
import type { AgentCapabilities } from "../agent/capabilities.js";
import type { NotificationInbox } from "../agent/notification_inbox.js";
import {
  type AgentsPackageOptions,
  agentsPackageDescription,
  createAgentsPackage,
  createUnavailableAgentsPackage,
} from "../code_mode/agents.js";
import { createBashPackage } from "../code_mode/bash.js";
import { createFilesPackage } from "../code_mode/files.js";
import { createHistoryPackage } from "../code_mode/history.js";
import { createMcpPackage } from "../code_mode/mcp.js";
import { createModelsPackage } from "../code_mode/models.js";
import { createNotificationsPackage } from "../code_mode/notifications.js";
import type { CodeModePackage } from "../code_mode/package.js";
import { createPdfPackage } from "../code_mode/pdf.js";
import { createTranscriptPackage } from "../code_mode/transcript.js";
import { createWebPackage } from "../code_mode/web.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { Transcript } from "../session/transcript.js";
import { formatZodError } from "../utils/zod.js";
import type { BashJobRegistry } from "./bash_jobs.js";
import type { CodeJobRegistry } from "./code_jobs.js";
import {
  type CodeProgramRun,
  presentCodeProgramBlocked,
  presentCodeProgramResult,
  runCodeProgram,
} from "./code_mode.js";
import { loadCodeProgram } from "./code_modules.js";
import type { ToolExecutionBackend } from "./execution_backend.js";
import { buildToolRunPresentation } from "./presentation.js";
import { type AgentTool, createTextToolOutcome, executeTool } from "./registry.js";
import { TOOL_NAME_CODE } from "./tool_names.js";

const CODE_MAX_TIMEOUT_MS = 60 * 60 * 1000;
const CODE_MAX_INPUT_BYTES = 16 * 1024;
const commonArgs = {
  input: z.json().optional(),
  background: z.boolean().optional(),
  notifyOnCompletion: z.boolean().optional(),
  timeout: z.number().int().positive().max(CODE_MAX_TIMEOUT_MS).optional(),
  maxOutputTokens: z.number().int().min(1).max(TAU_CODE_MODE_MAX_OUTPUT_TOKENS).optional(),
};
const argsSchema = z
  .union([
    z.strictObject({ ...commonArgs, code: z.string().trim().min(1) }),
    z.strictObject({
      ...commonArgs,
      file: z
        .string()
        .min(1)
        .regex(/^[^\r\n]+\.js$/),
    }),
  ])
  .superRefine((args, context) => {
    if (!args.background && args.notifyOnCompletion !== undefined)
      context.addIssue({
        code: "custom",
        message: "notifyOnCompletion requires background: true.",
      });
    if (args.background && ("timeout" in args || "maxOutputTokens" in args))
      context.addIssue({
        code: "custom",
        message:
          "Background programs do not accept timeout or maxOutputTokens. Set output budgets when inspecting jobs.",
      });
    if (
      args.input !== undefined &&
      Buffer.byteLength(JSON.stringify(args.input)) > CODE_MAX_INPUT_BYTES
    )
      context.addIssue({ code: "custom", message: "input exceeds the 16 KiB limit." });
  });

function getCodeSubject(raw: unknown): string {
  if (typeof raw === "object" && raw !== null) {
    if ("file" in raw && typeof raw.file === "string") return raw.file;
    if ("code" in raw && typeof raw.code === "string" && raw.code) return raw.code;
  }
  return "(invalid code)";
}

/** The `code` tool with every Tau package. Capabilities decide which calls succeed. */
export function createCodeToolDefinition(options: {
  backend: ToolExecutionBackend;
  cwd: string;
  config: SessionRuntimeSettings;
  bashJobs: BashJobRegistry;
  codeJobs: CodeJobRegistry;
  history: HistoryQuery;
  transcript: () => Transcript;
  mcp: McpManager;
  notifications: NotificationInbox;
  capabilities: AgentCapabilities;
  agents?: AgentsPackageOptions;
}): AgentTool {
  const { capabilities } = options;
  const packages: CodeModePackage[] = [
    createBashPackage(options.backend, options.cwd, options.bashJobs),
    createFilesPackage(options.backend),
    createPdfPackage(options.backend, options.config),
    createWebPackage(options.backend, options.config, capabilities.web),
    createModelsPackage(options.backend, options.config, capabilities.models),
    createHistoryPackage(options.history),
    createTranscriptPackage(options.transcript),
    createMcpPackage(options.mcp),
  ];
  const inbox = capabilities.completionNotifications.available ? options.notifications : undefined;
  const notifications = createNotificationsPackage(options.notifications);
  const agents = options.agents;
  return createCodeTool({
    backend: options.backend,
    cwd: options.cwd,
    codeJobs: options.codeJobs,
    inbox,
    summaries: [
      ...packages,
      notifications,
      { name: "@tau/agents", description: agentsPackageDescription },
    ],
    packagesFor: (origin, jobId) => [
      ...packages,
      jobId && inbox ? createNotificationsPackage(inbox, jobId) : notifications,
      agents
        ? createAgentsPackage(agents, capabilities, origin)
        : createUnavailableAgentsPackage(capabilities.delegation),
    ],
  });
}

/**
 * The `code` tool over a fixed set of packages. `packagesFor` receives the assistant message
 * that launches a program, because `@tau/agents` records it as the origin of new workers.
 */
export function createCodeTool(options: {
  backend: ToolExecutionBackend;
  cwd: string;
  codeJobs: CodeJobRegistry;
  summaries: ReadonlyArray<{ name: string; description: string }>;
  inbox?: NotificationInbox;
  packagesFor(origin: string, jobId?: string): CodeModePackage[];
}): AgentTool {
  const schema: Tool = {
    name: TOOL_NAME_CODE,
    description: [
      "Run a JavaScript program that imports Tau packages, either inline or from a saved .js file. Use it to pass results between dependent calls, run independent work in parallel, or reduce large results before printing a short answer. A direct tool call is simpler when a program adds nothing.",
      describeTauCodeModePackages(options.summaries),
      '`docs("examples")` returns recipes that combine packages.',
      "Only printed output comes back. Side effects are not rolled back, and programs are not retried automatically.",
    ].join("\n\n"),
    parameters: Type.Object(
      {
        timeout: Type.Optional(
          Type.Integer({
            description:
              "Required for foreground programs. Set a timeout in milliseconds, up to 60 minutes. The deadline covers the whole program, including API calls. Omit for background jobs.",
            minimum: 1,
            maximum: CODE_MAX_TIMEOUT_MS,
          }),
        ),
        maxOutputTokens: Type.Optional(
          Type.Integer({
            description: `${CODE_MODE_MAX_OUTPUT_TOKENS_DESCRIPTION} Cannot be combined with background: true.`,
            minimum: 1,
            maximum: TAU_CODE_MODE_MAX_OUTPUT_TOKENS,
          }),
        ),
        file: Type.Optional(
          Type.String({
            description:
              "Path to a saved .js program, absolute or relative to the current working directory. It runs like inline code, and each source file can be at most 1 MiB. Supply exactly one of code or file.",
          }),
        ),
        input: Type.Optional(
          Type.Unknown({
            description:
              "JSON value available as the input export of @tau/core. Defaults to null. At most 16 KiB when serialized as JSON.",
          }),
        ),
        background: Type.Optional(
          Type.Boolean({
            description:
              "Run as a background job and return its ID immediately. Use it when you can make progress while it runs, to keep a service running, or to resume on a notification. The job has no overall deadline and keeps running across turns and interruptions, but is lost when the session restarts. Read, wait for, or stop it with the code job tools, and set the output budget there. Cannot be combined with timeout or maxOutputTokens.",
          }),
        ),
        notifyOnCompletion: Type.Optional(
          Type.Boolean({
            description:
              "With background: true, notify you when the job succeeds or fails. Off by default. When enabled, finish independent work and end your turn. Tau wakes you if idle. Use read_code_job for the result. Stopping a job does not notify.",
          }),
        ),
        code: Type.Optional(
          Type.String({
            description:
              "JavaScript source. Supply exactly one of code or file. Print relevant text with printText and forward images with awaited printImage, both from @tau/core.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
  };
  return {
    schema,
    describe: (call) => ({
      presentation: buildToolRunPresentation({
        toolName: TOOL_NAME_CODE,
        operation: "code",
        subject: getCodeSubject(call.arguments),
      }),
    }),
    execute: async (call, context) => {
      const parsed = argsSchema.safeParse(call.arguments);
      if (!parsed.success) {
        const reason = `Invalid arguments: ${formatZodError(parsed.error)}`;
        return executeTool(
          context,
          presentCodeProgramBlocked(call, getCodeSubject(call.arguments), reason, "blocked"),
        );
      }
      const args = parsed.data;
      const subject = "file" in args ? args.file : args.code;
      const source = "file" in args ? args.file : "inline code";
      const timeoutMs = args.timeout;
      if (timeoutMs === undefined && !args.background) {
        return executeTool(
          context,
          presentCodeProgramBlocked(
            call,
            subject,
            "Invalid arguments: timeout is required for foreground programs.",
            "blocked",
          ),
        );
      }
      const inbox = options.inbox;
      if (args.notifyOnCompletion && !inbox) {
        return executeTool(
          context,
          presentCodeProgramBlocked(
            call,
            subject,
            "Code job notifications are unavailable. Omit notifyOnCompletion and wait for the job within this turn.",
            "blocked",
          ),
        );
      }
      let run: CodeProgramRun;
      try {
        context.signal.throwIfAborted();
        const program = await loadCodeProgram({
          backend: options.backend,
          cwd: options.cwd,
          source: args,
          signal: context.signal,
        });
        context.signal.throwIfAborted();
        const createRun = (jobId?: string): CodeProgramRun => ({
          program,
          packages: options.packagesFor(context.assistantMessageId, jobId),
          input: args.input,
        });
        if (timeoutMs === undefined) {
          const jobId = options.codeJobs.start({
            source,
            backend: options.backend,
            createRun,
            onCompletion:
              args.notifyOnCompletion && inbox
                ? (id, status) => inbox.add(`code job ${id} ${status}`)
                : undefined,
          });
          const next = args.notifyOnCompletion
            ? "Tau will notify you on success or failure. End your turn when only dependent work remains."
            : "Use read_code_job to check progress or wait_for_code_jobs to wait for completion.";
          const text = `Started background code job ${jobId} from ${JSON.stringify(source)} in ${JSON.stringify(options.cwd)}. ${next}`;
          return executeTool(context, () => ({
            ...createTextToolOutcome(text, "succeeded"),
            uiEvent: {
              type: "code_mode_finished",
              toolCallId: call.id,
              toolName: TOOL_NAME_CODE,
              status: "success",
              presentation: buildToolRunPresentation({
                toolName: TOOL_NAME_CODE,
                operation: "background",
                subject,
                details: [{ text }],
                actionOverrides: { succeeded: "started" },
              }),
            },
          }));
        }
        run = createRun();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const outcome = context.signal.aborted ? "cancelled" : "failed";
        return executeTool(context, presentCodeProgramBlocked(call, subject, reason, outcome));
      }
      return executeTool(
        context,
        async () => {
          try {
            const runtime = await runCodeProgram(options.backend, run, {
              signal: context.signal,
              timeoutMs,
              maxOutputTokens: args.maxOutputTokens ?? TAU_CODE_MODE_DEFAULT_MAX_OUTPUT_TOKENS,
              persistTruncatedOutput: true,
            });
            return presentCodeProgramResult(call, subject, timeoutMs, runtime);
          } catch (error) {
            const reason = `Could not execute program: ${error instanceof Error ? error.message : String(error)}`;
            return presentCodeProgramBlocked(call, subject, reason, "failed");
          }
        },
        {
          type: "code_mode_started",
          toolCallId: call.id,
          toolName: TOOL_NAME_CODE,
          presentation: buildToolRunPresentation({
            toolName: TOOL_NAME_CODE,
            operation: TOOL_NAME_CODE,
            subject,
          }),
        },
      );
    },
  };
}
