import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { z } from "zod";
import { buildLineDiff } from "../utils/line_diff.js";
import { formatZodError } from "../utils/zod.js";
import type { ToolActivity } from "./activity.js";
import type { ToolExecutionBackend } from "./execution_backend.js";
import { replaceExactText } from "./file_edits.js";
import { buildToolRunPresentation, type ToolCardLine } from "./presentation.js";
import {
  type AgentTool,
  createTextToolOutcome,
  executeTool,
  type ToolExecutionContext,
  type ToolExecutionOutcome,
  type ToolImplementationOutcome,
} from "./registry.js";
import { TOOL_NAME_EDIT } from "./tool_names.js";

const EDIT_DESCRIPTION = [
  "Edit a file by replacing exact text. oldText must match exactly one place in the current file, including whitespace and newlines. Otherwise the call fails and the file is unchanged.",
  "Read the lines you are changing first, for example with `sed -n '40,80p' <file>`, so oldText matches the current content. Several edits in one response apply in order, so each one sees the result of the edits before it. Use write when you are replacing most of a file.",
].join(" ");

const EDIT_PATH_DESCRIPTION = "Single-line absolute or relative path to the file to edit.";
const EDIT_OLD_TEXT_DESCRIPTION =
  "The exact text to replace, including whitespace and newlines. It must match exactly one place in the file. If it matches several, include more surrounding text.";
const EDIT_NEW_TEXT_DESCRIPTION = "The text that replaces oldText.";

export const EDIT_TOOL: Tool = {
  name: TOOL_NAME_EDIT,
  description: EDIT_DESCRIPTION,
  parameters: Type.Object(
    {
      path: Type.String({
        description: EDIT_PATH_DESCRIPTION,
        pattern: "^[^\\r\\n]+$",
      }),
      oldText: Type.String({ description: EDIT_OLD_TEXT_DESCRIPTION }),
      newText: Type.String({ description: EDIT_NEW_TEXT_DESCRIPTION }),
    },
    { additionalProperties: false },
  ),
};

const editArgsSchema = z
  .object({
    path: z.string(),
    oldText: z.string(),
    newText: z.string(),
  })
  .strict();

function parseEditArgs(
  raw: unknown,
):
  | { ok: true; data: { path: string; oldText: string; newText: string } }
  | { ok: false; error: string } {
  const parsed = editArgsSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: formatZodError(parsed.error) };
  }
  const path = parsed.data.path.trim();
  if (!path) {
    return { ok: false, error: "path must not be empty." };
  }
  if (/[\r\n]/.test(path)) {
    return { ok: false, error: "path must be a single line." };
  }
  if (!parsed.data.oldText) {
    return { ok: false, error: "oldText must not be empty." };
  }
  return { ok: true, data: { ...parsed.data, path } };
}

function getEditSubject(raw: unknown): string {
  const parsedArgs = parseEditArgs(raw);
  return parsedArgs.ok ? parsedArgs.data.path : "(invalid arguments)";
}

function formatSignedDelta(value: number, unit: string): string {
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value} ${unit}${Math.abs(value) === 1 ? "" : "s"}`;
}

function buildEditPresentation(args: {
  subject: string;
  diffLines: string[];
  added: number;
  removed: number;
  oldLength: number;
  newLength: number;
}) {
  const details: ToolCardLine[] = args.diffLines.map((text) => {
    if (text.startsWith("+ ")) return { text, tone: "added", wrap: "character" };
    if (text.startsWith("- ")) return { text, tone: "removed", wrap: "character" };
    return { text, wrap: "character" };
  });
  return buildToolRunPresentation({
    toolName: TOOL_NAME_EDIT,
    subject: args.subject,
    details,
    detailTruncation: false,
    metadata: [
      formatSignedDelta(args.added - args.removed, "line"),
      formatSignedDelta(args.newLength - args.oldLength, "char"),
    ],
  });
}

export function createEditToolDefinition(backend: ToolExecutionBackend): AgentTool {
  return {
    schema: EDIT_TOOL,
    describe: (toolCall) => {
      const subject = getEditSubject(toolCall.arguments);
      return {
        presentation: buildToolRunPresentation({ toolName: TOOL_NAME_EDIT, subject }),
      };
    },
    async execute(
      toolCall: ToolCall,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionOutcome> {
      return executeTool(context, async () => {
        const parsedArgs = parseEditArgs(toolCall.arguments);
        const path = parsedArgs.ok ? parsedArgs.data.path : "";
        const subject = getEditSubject(toolCall.arguments);

        const blocked = (
          reason: string,
          semanticOutcome: ToolExecutionOutcome["outcome"] = "blocked",
        ): ToolImplementationOutcome => {
          const outcome = createTextToolOutcome(reason, semanticOutcome);
          const uiEvent: ToolActivity = {
            type: "edit_blocked",
            toolCallId: toolCall.id,
            path: path || "(invalid path)",
            presentation: buildToolRunPresentation({
              toolName: TOOL_NAME_EDIT,
              subject: subject,
              details: [{ text: reason }],
            }),
            reason,
          };
          return { content: outcome.content, outcome: outcome.outcome, uiEvent };
        };

        if (!parsedArgs.ok) {
          return blocked(`Invalid arguments: ${parsedArgs.error}`);
        }

        const { oldText, newText } = parsedArgs.data;

        let content: string;
        try {
          const result = await backend.readFile(path);
          content = result.content;
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e);
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            return blocked(`File not found at '${path}'. Verify the path is correct.`);
          }
          return blocked(`Could not read file: ${errorMessage}`, "failed");
        }

        let newContent: string;
        try {
          newContent = replaceExactText(content, oldText, newText);
        } catch (error) {
          return blocked(
            `No changes made to ${path}. ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        try {
          await backend.writeFile(path, newContent);

          const { lines: diffLines, added, removed } = buildLineDiff(oldText, newText);
          const outcome = createTextToolOutcome(`Edited ${path}.`, "succeeded");
          const uiEvent: ToolActivity = {
            type: "edit_success",
            toolCallId: toolCall.id,
            path,
            presentation: buildEditPresentation({
              subject: subject,
              diffLines,
              added,
              removed,
              oldLength: oldText.length,
              newLength: newText.length,
            }),
          };
          return { content: outcome.content, outcome: outcome.outcome, uiEvent };
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e);
          return blocked(`Could not write file: ${errorMessage}`, "failed");
        }
      });
    },
  };
}
