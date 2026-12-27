import { Type } from "typebox";
import { z } from "zod";
import { formatTokenEstimate } from "../utils/token.js";
import { TRUNCATION_MARKER } from "../utils/truncate.js";
import { formatZodError } from "../utils/zod.js";
import type { inspectJobs } from "./job_output.js";
import { buildToolRunPresentation, formatToolDurationMs } from "./presentation.js";
import { type AgentTool, createTextToolOutcome, executeTool } from "./registry.js";
import {
  MAX_WAIT_IDS,
  type OutputSize,
  outputSizeParameter,
  outputSizeSchema,
  toolInfo,
} from "./tool_output.js";

export const MAX_JOBS = 64;
export const JOB_WAIT_MAX_MS = 300_000;

export async function waitForJobs(
  jobs: readonly { done: Promise<void> }[],
  timeout: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > JOB_WAIT_MAX_MS)
    throw new Error(`timeout must be a positive integer up to ${JOB_WAIT_MAX_MS}.`);
  if (!jobs.length) throw new Error("ids must not be empty.");
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  try {
    return await Promise.race([
      ...jobs.map((job) => job.done.then(() => false)),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeout);
      }),
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function buildJobMetadata(args: {
  text: string;
  durationMs: number;
  truncated?: boolean;
  timedOut?: boolean;
  omittedImages: number;
}): string[] {
  const lines = args.text.split("\n").length;
  return [
    ...(args.truncated ? [TRUNCATION_MARKER] : []),
    ...(args.omittedImages
      ? [`${args.omittedImages} image${args.omittedImages === 1 ? "" : "s"} omitted`]
      : []),
    formatToolDurationMs(args.durationMs),
    formatTokenEstimate(Buffer.byteLength(args.text, "utf8")),
    `${lines} line${lines === 1 ? "" : "s"}`,
    ...(args.timedOut ? ["timed out"] : []),
  ];
}

function buildJobPresentation(
  kind: "bash" | "code",
  toolName: string,
  args: { id?: string; ids?: string[] } | undefined,
  text?: string,
  metadata?: string[],
) {
  const detailText = text?.replace(/\r\n?/g, "\n").trimEnd();
  return buildToolRunPresentation({
    toolName,
    operation: kind,
    subject: args ? (args.ids?.join(", ") ?? args.id ?? "jobs") : "(invalid arguments)",
    details: detailText ? detailText.split("\n").map((text) => ({ text })) : [],
    metadata,
  });
}

export interface BackgroundJobTools {
  inspect(
    ids?: string[],
    includeOutput?: boolean,
    outputSize?: OutputSize,
    signal?: AbortSignal,
  ): ReturnType<typeof inspectJobs>;
  stopJob(id: string): Promise<void>;
  waitJobs(ids: string[], timeout: number, signal: AbortSignal): Promise<boolean>;
}

export function createJobToolDefinitions(
  jobs: BackgroundJobTools,
  kind: "bash" | "code",
): AgentTool[] {
  const label = kind === "bash" ? "Bash" : "code";
  const id = Type.String({ minLength: 1, pattern: "^[^\\r\\n]+$" });
  const idSchema = z
    .string()
    .min(1)
    .regex(/^[^\r\n]+$/);
  const includeOutput = Type.Optional(
    Type.Boolean({
      description:
        "Include captured output. Defaults to true. Set false to return only job metadata. Error details are part of the output, so they are omitted too.",
    }),
  );
  const outputSize = outputSizeParameter(
    "Applies separately to each job. Request extended output for small groups only.",
  );
  const definitions = [
    {
      name: `list_${kind}_jobs`,
      description: `List your ${label} jobs and their status, without output. At most 64 records are kept, and older completed jobs are dropped to make room for new ones.`,
      parameters: Type.Object({}, { additionalProperties: false }),
      parser: z.object({}).strict(),
    },
    {
      name: `read_${kind}_job`,
      description: `Read a ${label} job's current status and captured output without waiting. While the job runs, shortened output has no saved file. Read the job again after it finishes to get a text_log path, if one could be saved.`,
      parameters: Type.Object({ id, includeOutput, outputSize }, { additionalProperties: false }),
      parser: z
        .object({
          id: idSchema,
          includeOutput: z.boolean().optional(),
          outputSize: outputSizeSchema,
        })
        .strict(),
    },
    {
      name: `stop_${kind}_job`,
      description:
        kind === "bash"
          ? "Stop a Bash job and its process group, escalating to forced termination if needed. Waits until the job has stopped and returns its final record."
          : "Stop a code job and its in-flight package calls. Bash jobs the program started keep running. Waits until the code job has stopped and returns its final record.",
      parameters: Type.Object({ id, includeOutput, outputSize }, { additionalProperties: false }),
      parser: z
        .object({
          id: idSchema,
          includeOutput: z.boolean().optional(),
          outputSize: outputSizeSchema,
        })
        .strict(),
    },
    {
      name: `wait_for_${kind}_jobs`,
      description: `Wait until any requested ${label} job finishes. A timeout or interruption ends only the wait, and the jobs keep running. Completed results remain readable.`,
      parameters: Type.Object(
        {
          includeOutput,
          outputSize,
          ids: Type.Array(id, { minItems: 1, maxItems: MAX_WAIT_IDS }),
          timeout: Type.Integer({
            minimum: 1,
            maximum: JOB_WAIT_MAX_MS,
            description: `Maximum wait in milliseconds, up to 5 minutes. To check progress, use read_${kind}_job instead of repeated short waits.`,
          }),
        },
        { additionalProperties: false },
      ),
      parser: z
        .object({
          includeOutput: z.boolean().optional(),
          outputSize: outputSizeSchema,
          ids: z.array(idSchema).min(1).max(MAX_WAIT_IDS),
          timeout: z.number().int().positive().max(JOB_WAIT_MAX_MS),
        })
        .strict(),
    },
  ] as const;
  return definitions.map(
    ({ parser, ...schema }): AgentTool => ({
      schema,
      describe: (call) => {
        const parsed = parser.safeParse(call.arguments);
        return {
          presentation: buildJobPresentation(
            kind,
            schema.name,
            parsed.success ? parsed.data : undefined,
          ),
        };
      },
      execute: (call, context) =>
        executeTool(context, async () => {
          const startedAt = Date.now();
          const parsed = parser.safeParse(call.arguments);
          if (!parsed.success) {
            const reason = `Invalid arguments: ${formatZodError(parsed.error)}`;
            return {
              ...createTextToolOutcome(reason, "blocked"),
              uiEvent: {
                type: "tool_call_blocked" as const,
                toolCallId: call.id,
                toolName: schema.name,
                reason,
                presentation: buildJobPresentation(kind, schema.name, undefined, reason),
              },
            };
          }
          const args = parsed.data;
          try {
            context.signal.throwIfAborted();
            let timedOut = false;
            if ("ids" in args)
              timedOut = await jobs.waitJobs(args.ids, args.timeout, context.signal);
            else if ("id" in args && schema.name === `stop_${kind}_job`)
              await jobs.stopJob(args.id);
            const result = await jobs.inspect(
              "ids" in args ? args.ids : "id" in args ? [args.id] : undefined,
              "id" in args || "ids" in args ? (args.includeOutput ?? true) : false,
              "outputSize" in args ? args.outputSize : undefined,
              context.signal,
            );
            context.signal.throwIfAborted();
            const notes: string[] = [];
            if ("ids" in args && timedOut) notes.push(`Wait timed out after ${args.timeout} ms.`);
            const imageNote = result.omittedImages
              ? `Omitted ${result.omittedImages} image${result.omittedImages === 1 ? "" : "s"}. Read jobs individually to retrieve them.`
              : undefined;
            if (imageNote) notes.push(imageNote);
            const prefix = notes.length ? `${toolInfo(notes.join(" "))}\n` : "";
            const first = result.content[0];
            if (first?.type === "text") first.text = prefix + first.text;
            return {
              outcome: "succeeded" as const,
              content: result.content,
              uiEvent: {
                type: "tool_call_finished" as const,
                toolCallId: call.id,
                toolName: schema.name,
                status: "success" as const,
                presentation: buildJobPresentation(
                  kind,
                  schema.name,
                  args,
                  result.text,
                  buildJobMetadata({
                    text: result.text,
                    omittedImages: result.omittedImages,
                    truncated: result.truncated,
                    timedOut,
                    durationMs: Math.max(0, Date.now() - startedAt),
                  }),
                ),
              },
            };
          } catch (error) {
            const reason = context.signal.aborted
              ? `${kind === "bash" ? "Bash" : "Code"} job operation was cancelled.`
              : error instanceof Error
                ? error.message
                : String(error);
            return {
              ...createTextToolOutcome(reason, context.signal.aborted ? "cancelled" : "failed"),
              uiEvent: {
                type: "tool_call_finished" as const,
                toolCallId: call.id,
                toolName: schema.name,
                status: "error" as const,
                presentation: buildJobPresentation(
                  kind,
                  schema.name,
                  args,
                  context.signal.aborted ? undefined : reason,
                  context.signal.aborted ? ["cancelled"] : undefined,
                ),
              },
            };
          }
        }),
    }),
  );
}
