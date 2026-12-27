import {
  buildTauCodeModeToolDescription,
  codeModeErrorText,
  parseCodeModeArguments,
  runCodeModeDefinition,
  type TauCodeModeDefinition,
  validateTauCodeModeDefinition,
} from "../code_mode/runtime.js";
import {
  codeStatusLabel,
  executionMetadata,
  TOOL_CARD_DEFAULT_DETAILS_MAX_LINES,
} from "../core/tools/presentation.js";
import { outputSizeDescription, outputSizes } from "../core/tools/tool_output.js";
import type { TauClientToolPresentation } from "./client_tool_presentation.js";
import { truncateTauClientToolText } from "./client_tool_presentation.js";
import type { TauSdkClientTool } from "./types.js";

export type TauSdkCodeModeClientToolOptions = TauCodeModeDefinition & {
  description: string;
};

export function createTauCodeModeClientTool(
  options: TauSdkCodeModeClientToolOptions,
): TauSdkClientTool {
  const definition: TauCodeModeDefinition = {
    name: options.name,
    documentation: options.documentation,
    api: options.api,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.persistOutput === undefined ? {} : { persistOutput: options.persistOutput }),
  };
  const handlers = createTauCodeModeHandlers(definition);
  const description = buildTauCodeModeToolDescription({
    name: options.name,
    description: options.description,
    timeoutMs: options.timeoutMs,
  });

  return {
    schema: {
      name: options.name,
      description,
      parameters: {
        type: "object",
        properties: {
          outputSize: {
            type: "string",
            enum: [...outputSizes],
            description: outputSizeDescription,
          },
          code: {
            type: "string",
            description:
              "JavaScript source to execute. Print text with printText and forward images with awaited printImage, both from @tau/core.",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
      ...(options.timeoutMs === undefined ? {} : { executionTimeoutMs: options.timeoutMs }),
    },
    ...handlers,
  };
}

/** Runs programs for a code-mode client tool, whether the SDK or a command hosts it. */
export function createTauCodeModeHandlers(definition: TauCodeModeDefinition): {
  describe(args: unknown): TauClientToolPresentation;
  execute: TauSdkClientTool["execute"];
} {
  validateTauCodeModeDefinition(definition);
  return {
    describe: (args) => createCodeModePresentation(parseCodeModeArguments(args).code),
    execute: async (args, context) => {
      const { code, outputSize } = parseCodeModeArguments(args);
      const runtime = await runCodeModeDefinition({
        ...definition,
        code,
        outputSize,
        signal: context.signal,
        invocation: {
          sessionId: context.sessionId,
          agentId: context.agentId,
          callId: context.callId,
        },
        executionEnvironment: context.executionEnvironment,
      });
      const text = runtime.projection.content.trimEnd();
      const error = runtime.status === "succeeded" ? undefined : codeModeErrorText(runtime.result);
      const presentation = {
        ...createCodeModePresentation(code),
        metadata: executionMetadata({
          content: error ?? runtime.result.content,
          truncated: runtime.projection.truncated || runtime.execution.truncated,
          durationMs: runtime.durationMs,
          status: codeStatusLabel(runtime.status),
        }),
        details: text
          ? truncateTauClientToolText(text, {
              maxLines: TOOL_CARD_DEFAULT_DETAILS_MAX_LINES,
              strategy: "middle",
            })
              .split("\n")
              .map((text) => ({ text }))
          : [],
      };
      return error === undefined
        ? { ...runtime.result, presentation }
        : { ok: false, error, presentation };
    },
  };
}

function createCodeModePresentation(code: string) {
  return {
    subject: truncateTauClientToolText(code),
    subjectWrap: "character" as const,
  };
}
