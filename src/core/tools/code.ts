import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { z } from "zod";
import { describeTauCodeModePackages, type TauCodeModeJsonValue } from "../../code_mode/runtime.js";
import type { AgentCapabilities } from "../agent/capabilities.js";
import type { NotificationInbox } from "../agent/notification_inbox.js";
import type { Automations } from "../automations.js";
import {
  type AgentsPackageOptions,
  agentsPackageDescription,
  createAgentsPackage,
  createUnavailableAgentsPackage,
} from "../code_mode/agents.js";
import { createAutomationsPackage } from "../code_mode/automations.js";
import { createBashPackage } from "../code_mode/bash.js";
import { createFilesPackage } from "../code_mode/files.js";
import { createHistoryPackage } from "../code_mode/history.js";
import { createMcpPackage } from "../code_mode/mcp.js";
import { createModelsPackage } from "../code_mode/models.js";
import { createNotificationsPackage, type ProgramSource } from "../code_mode/notifications.js";
import type { CodeModePackage } from "../code_mode/package.js";
import { createPdfPackage } from "../code_mode/pdf.js";
import { createTranscriptPackage, type TranscriptSource } from "../code_mode/transcript.js";
import { createWebPackage } from "../code_mode/web.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import { formatPathForDisplay } from "../utils/format.js";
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
import { buildToolRunPresentation, resultMetadata } from "./presentation.js";
import { type AgentTool, createTextToolOutcome, executeTool } from "./registry.js";
import { TOOL_NAME_CODE } from "./tool_names.js";
import { outputSizeParameter, outputSizeSchema } from "./tool_output.js";

const CODE_MAX_TIMEOUT_MS = 60 * 60 * 1000;
const CODE_MAX_INPUT_BYTES = 16 * 1024;
const commonArgs = {
  input: z.json().optional(),
  background: z.boolean().optional(),
  notifyOnCompletion: z.boolean().optional(),
  timeout: z.number().int().positive().max(CODE_MAX_TIMEOUT_MS).optional(),
  outputSize: outputSizeSchema,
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
    if (args.background && ("timeout" in args || "outputSize" in args))
      context.addIssue({
        code: "custom",
        message:
          "Background programs do not accept timeout or outputSize. Set output budgets when inspecting jobs.",
      });
    if (
      args.input !== undefined &&
      Buffer.byteLength(JSON.stringify(args.input)) > CODE_MAX_INPUT_BYTES
    )
      context.addIssue({ code: "custom", message: "input exceeds the 16 KiB limit." });
  });

function formatJobInput(value: TauCodeModeJsonValue, path = "input"): string[] {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length) {
      return entries.flatMap(([key, child]) => {
        const field = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)
          ? `.${key}`
          : `[${JSON.stringify(key)}]`;
        return formatJobInput(child, path + field);
      });
    }
  }
  return [`${path}: ${JSON.stringify(value)}`];
}

function getCodeSubject(raw: unknown): string {
  if (typeof raw === "object" && raw !== null) {
    if ("file" in raw && typeof raw.file === "string") return raw.file;
    if ("code" in raw && typeof raw.code === "string" && raw.code) return raw.code;
  }
  return "(invalid code)";
}

type CodeOptions = {
  automations?: Automations;
  backend: ToolExecutionBackend;
  cwd: string;
  home: string;
  config: SessionRuntimeSettings;
  bashJobs: BashJobRegistry;
  codeJobs: CodeJobRegistry;
  history: HistoryQuery;
  transcript: TranscriptSource;
  mcp: () => McpManager;
  notifications: NotificationInbox;
  capabilities: AgentCapabilities;
  agents?: AgentsPackageOptions;
};

/** The `code` tool with every Tau package. Capabilities decide which calls succeed. */
export function createCodeToolDefinition(options: CodeOptions) {
  return createCodeTool(codeEnvironment(options));
}

export function codeEnvironment(options: CodeOptions) {
  const { agents, capabilities } = options;
  const models = createModelsPackage(options.backend, options.config, capabilities.models);
  const packages: CodeModePackage[] = [
    createBashPackage(options.backend, options.cwd, options.bashJobs),
    createPdfPackage(options.backend, options.config),
    createWebPackage(options.backend, options.config, capabilities.web),
    models,
    createHistoryPackage(options.history, models.inference),
    createTranscriptPackage(options.transcript, models.inference),
    createMcpPackage(options.mcp, models.inference),
  ];
  const inbox = capabilities.completionNotifications.available ? options.notifications : undefined;
  return {
    backend: options.backend,
    cwd: options.cwd,
    home: options.home,
    codeJobs: options.codeJobs,
    inbox,
    summaries: [
      ...packages,
      createFilesPackage(options.backend),
      ...(options.automations ? [createAutomationsPackage(options.automations)] : []),
      createNotificationsPackage(options.notifications),
      { name: "@tau/agents", description: agentsPackageDescription },
    ],
    packagesFor: (source: ProgramSource) => [
      ...packages,
      createFilesPackage(options.backend),
      ...(options.automations
        ? [
            createAutomationsPackage(
              options.automations,
              source.type === "automation" ? source.run : undefined,
            ),
          ]
        : []),
      createNotificationsPackage(options.notifications, inbox ? source : undefined),
      agents
        ? createAgentsPackage(agents, capabilities)
        : createUnavailableAgentsPackage(capabilities.delegation),
    ],
  };
}

export function createCodeTool(options: {
  backend: ToolExecutionBackend;
  cwd: string;
  home: string;
  codeJobs: CodeJobRegistry;
  summaries: ReadonlyArray<{ name: string; description: string }>;
  inbox?: NotificationInbox;
  packagesFor(source: ProgramSource): CodeModePackage[];
}): AgentTool {
  const schema: Tool = {
    name: TOOL_NAME_CODE,
    description: [
      "Run a JavaScript program that imports the packages listed below, either inline or from a saved .js file. Use it to pass results between dependent calls, run independent work in parallel, or reduce large results before printing a short answer. A direct tool call is simpler when a program adds nothing.",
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
        outputSize: outputSizeParameter("Foreground programs only."),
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
              "Run as a background job and return its ID immediately. Use it when you can make progress while it runs, to keep a service running, or to resume on a notification. The job has no overall deadline and keeps running across turns and interruptions, but is lost when the session restarts. Read, wait for, or stop it with the code job tools, and set the output budget there. Cannot be combined with timeout or outputSize.",
          }),
        ),
        notifyOnCompletion: Type.Optional(
          Type.Boolean({
            description:
              "With background: true, notify you when the job succeeds or fails. Off by default. When enabled, finish independent work and end your turn. The notification wakes you if you are idle. Use read_code_job for the result. Stopping a job does not notify.",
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
        const createRun = (source: ProgramSource): CodeProgramRun => ({
          program,
          packages: options.packagesFor(source),
          input: args.input,
        });
        if (timeoutMs === undefined) {
          const jobId = options.codeJobs.start({
            source,
            backend: options.backend,
            createRun: (id) => createRun({ type: "job", id }),
            onCompletion:
              args.notifyOnCompletion && inbox
                ? (id, status) => inbox.add(`code job ${id} ${status}`)
                : undefined,
          });
          const next = args.notifyOnCompletion ? " You will be notified when it finishes." : "";
          const text = `Started code job ${jobId} from ${JSON.stringify(source)} in ${JSON.stringify(options.cwd)}.${next}`;
          const details = [`${"file" in args ? "file" : "code"}: ${JSON.stringify(subject)}`];
          if (args.input !== undefined) details.push(...formatJobInput(args.input));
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
                subject: `code job ${jobId}`,
                details: details.map((text) => ({ text, wrap: "character" })),
                metadata: [
                  formatPathForDisplay(options.cwd, options.home),
                  ...resultMetadata(text),
                  ...(args.notifyOnCompletion ? ["notify"] : []),
                ],
                actionOverrides: { succeeded: "started" },
              }),
            },
          }));
        }
        run = createRun({ type: "foreground" });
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
              outputSize: args.outputSize,
            });
            return presentCodeProgramResult(call, subject, runtime);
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
