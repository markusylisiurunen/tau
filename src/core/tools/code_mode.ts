import type { ToolCall } from "@earendil-works/pi-ai";
import {
  type CodeModeProgramOptions,
  runTauCodeMode,
  type TauCodeModeJsonValue,
  type TauCodeModePackage,
  type TauCodeModeRuntimeResult,
} from "../../code_mode/runtime.js";
import { readPage } from "../code_mode/package.js";
import type { ToolActivity } from "./activity.js";
import { buildBashPresentation } from "./bash.js";
import { type CodeProgram, readCodeModule } from "./code_modules.js";
import type { ToolExecutionBackend } from "./execution_backend.js";
import { writeOutputFile } from "./output_file.js";
import { buildToolRunPresentation } from "./presentation.js";
import type { ToolImplementationOutcome } from "./registry.js";
import { TOOL_NAME_CODE } from "./tool_names.js";
import type { OutputSize } from "./tool_output.js";

/** Everything one run of the code tool needs, in the foreground or as a background job. */
export type CodeProgramRun = {
  program: CodeProgram;
  packages: TauCodeModePackage[];
  input?: TauCodeModeJsonValue;
};

export function codeProgramOptions(
  backend: ToolExecutionBackend,
  { program, packages, input }: CodeProgramRun,
  signal: AbortSignal,
  timeoutMs: number | null,
): CodeModeProgramOptions {
  return {
    packages,
    pages: { examples: readPage("examples") },
    code: program.code,
    sources: {
      cwd: program.cwd,
      entryPath: program.entryPath,
      read: (path, signal) => readCodeModule(backend, path, signal),
    },
    input: input ?? null,
    signal,
    timeoutMs,
  };
}

export function runCodeProgram(
  backend: ToolExecutionBackend,
  run: CodeProgramRun,
  options: { signal: AbortSignal; timeoutMs: number; outputSize?: OutputSize },
): Promise<TauCodeModeRuntimeResult> {
  return runTauCodeMode({
    ...codeProgramOptions(backend, run, options.signal, options.timeoutMs),
    outputSize: options.outputSize,
    persistOutput: async (output) => {
      if (!output.contextTruncated) return undefined;
      const path = await writeOutputFile(backend, output.content);
      return path ? { path } : undefined;
    },
  });
}

/** Turns a finished foreground run into the tool result and its card. */
export function presentCodeProgramResult(
  call: ToolCall,
  subject: string,
  runtime: TauCodeModeRuntimeResult,
): ToolImplementationOutcome {
  const execution = runtime.execution;
  const presentation = buildBashPresentation({
    toolName: TOOL_NAME_CODE,
    operation: TOOL_NAME_CODE,
    subject,
    truncationInfo: {
      projection: runtime.projection,
      captureTruncated: execution.truncated,
    },
    exitCode: execution.exitCode,
    durationMs: runtime.durationMs,
    includeExitCode: false,
    terminationNotice: runtime.terminationNotice,
  });
  const uiEvent: ToolActivity = {
    type: "code_mode_finished",
    toolCallId: call.id,
    toolName: TOOL_NAME_CODE,
    presentation,
    status: runtime.status === "succeeded" ? "success" : "error",
  };
  return {
    content: runtime.result.content,
    outcome:
      runtime.status === "cancelled" || runtime.status === "timed-out"
        ? "cancelled"
        : runtime.status,
    uiEvent,
  };
}

export function presentCodeProgramBlocked(
  call: ToolCall,
  subject: string,
  reason: string,
  outcome: ToolImplementationOutcome["outcome"],
): ToolImplementationOutcome {
  return {
    content: [{ type: "text", text: reason }],
    outcome,
    uiEvent: {
      type: "code_mode_blocked",
      toolCallId: call.id,
      toolName: TOOL_NAME_CODE,
      reason,
      presentation: buildToolRunPresentation({
        toolName: TOOL_NAME_CODE,
        operation: TOOL_NAME_CODE,
        subject,
        details: [{ text: reason }],
      }),
    },
  };
}
