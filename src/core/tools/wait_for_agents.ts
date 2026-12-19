import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { z } from "zod";
import type { ScopedAgentSupervisor } from "../subagents/agent_supervisor.js";
import type { SubagentStateSnapshot } from "../subagents/types.js";
import { truncateForTokens } from "../utils/truncate.js";
import { parseToolArgs } from "../utils/zod.js";
import type { ToolActivity } from "./activity.js";
import { buildToolRunPresentation, TOOL_CARD_MAX_LINE_CHARS } from "./presentation.js";
import {
  type AgentTool,
  createTextToolOutcome,
  executeTool,
  type ToolExecutionContext,
  type ToolExecutionOutcome,
  type ToolImplementationOutcome,
} from "./registry.js";
import { buildSubagentPresentation, formatSubagentMetadata } from "./subagent_ui.js";
import { TOOL_NAME_WAIT_FOR_AGENTS } from "./tool_names.js";

const WAIT_FOR_AGENTS_DESCRIPTION = [
  "Use only when completion notifications are off or the user explicitly asks you to wait within this turn.",
  "Wait until at least one of the requested subagents is idle, then return the state of every requested subagent.",
  "When a subagent's latest turn completed, the result also contains that turn's reply.",
  "response_complete is false when the reply was shortened. Use readResponse(id) from @tau/agents in code for the full reply.",
  "Use read({ agentId: id }) from @tau/transcript to inspect messages and tool results, even after a failed or interrupted turn.",
  "response: none means the completed turn ended without a reply, and response: unavailable gives the reason the reply could not be read.",
].join(" ");

const WAIT_FOR_AGENTS_IDS_DESCRIPTION = "List of single-line subagent ids to wait for.";

export const WAIT_FOR_AGENTS_TOOL: Tool = {
  name: TOOL_NAME_WAIT_FOR_AGENTS,
  description: WAIT_FOR_AGENTS_DESCRIPTION,
  parameters: Type.Object(
    {
      maxOutputTokens: Type.Optional(
        Type.Integer({
          description:
            "Estimated token budget for response text, split evenly across the requested subagents. Default 8192.",
          minimum: 1,
          maximum: 65536,
        }),
      ),
      ids: Type.Array(
        Type.String({
          description: WAIT_FOR_AGENTS_IDS_DESCRIPTION,
          pattern: "^[^\\r\\n]+$",
        }),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
};

const waitArgsSchema = z
  .object({
    maxOutputTokens: z.number().int().min(1).max(65536).optional(),
    ids: z
      .array(
        z
          .string()
          .trim()
          .min(1, "must not be empty.")
          .refine((id) => !/[\r\n]/.test(id), "must be a single line."),
      )
      .min(1, "must contain at least one subagent ID."),
  })
  .strict();

function getWaitDurationMs(states: SubagentStateSnapshot[]): number | undefined {
  const durations = states.flatMap((state) =>
    state.run.status === "running" ? [] : [Math.max(0, state.run.finishedAt - state.run.startedAt)],
  );
  return durations.length > 0 ? Math.max(...durations) : undefined;
}

function getWaitCostTotal(states: SubagentStateSnapshot[]): number {
  return states.reduce(
    (sum, state) => (state.run.status === "running" ? sum : sum + state.costTotal),
    0,
  );
}

function formatAgentIdsSubject(ids: string[]): string {
  return ids.join(", ");
}

function getWaitForAgentsSubject(raw: unknown): string {
  const parsedArgs = parseToolArgs(waitArgsSchema, raw);
  return parsedArgs.ok ? formatAgentIdsSubject(parsedArgs.data.ids) : "(invalid arguments)";
}

/** Always registered; without delegation every call is blocked with the reason. */
export function createWaitForAgentsToolDefinition(
  delegation:
    | { available: true; supervisor: ScopedAgentSupervisor }
    | { available: false; reason: string },
): AgentTool {
  return {
    schema: WAIT_FOR_AGENTS_TOOL,
    describe: (toolCall) => {
      const subject = getWaitForAgentsSubject(toolCall.arguments);
      return {
        presentation: buildToolRunPresentation({ toolName: TOOL_NAME_WAIT_FOR_AGENTS, subject }),
      };
    },
    async execute(
      toolCall: ToolCall,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionOutcome> {
      const { signal } = context;
      let ids: string[] = [];
      const subject = getWaitForAgentsSubject(toolCall.arguments);

      const blocked = (reason: string): ToolImplementationOutcome => {
        const outcome = createTextToolOutcome(reason, "blocked");
        const uiEvent: ToolActivity = {
          type: "tool_call_blocked",
          toolCallId: toolCall.id,
          toolName: TOOL_NAME_WAIT_FOR_AGENTS,
          presentation: buildToolRunPresentation({
            toolName: TOOL_NAME_WAIT_FOR_AGENTS,
            subject: subject,
            details: [{ text: reason }],
          }),
          reason,
        };
        return { content: outcome.content, outcome: outcome.outcome, uiEvent };
      };

      const parsedArgs = parseToolArgs(waitArgsSchema, toolCall.arguments);
      if (!parsedArgs.ok) {
        return executeTool(context, () => blocked(`Invalid arguments: ${parsedArgs.error}`));
      }

      if (!delegation.available) {
        const reason = `Starting and managing subagents is unavailable: ${delegation.reason}.`;
        return executeTool(context, () => blocked(reason));
      }
      const supervisor = delegation.supervisor;
      ids = [...new Set(parsedArgs.data.ids)];
      const dedupedTarget = formatAgentIdsSubject(ids);

      return executeTool(
        context,
        async (): Promise<ToolImplementationOutcome> => {
          try {
            const agents = await supervisor.waitForAgents(ids, signal);
            const states = agents.map((state) => supervisor.getSnapshot(state.id)!);
            const outputBudget = Math.floor((parsedArgs.data.maxOutputTokens ?? 8192) / ids.length);
            // One unreadable conversation must not hide the other workers' results.
            const responses = await Promise.all(
              agents.map(async (agent) => {
                if (agent.status !== "idle" || agent.reason !== "completed") return undefined;
                try {
                  return { text: await supervisor.getLastResponse(agent.id, signal) };
                } catch (error) {
                  // Cancellation ends the whole wait, not just this worker's read.
                  if (signal.aborted) throw error;
                  return { error: error instanceof Error ? error.message : String(error) };
                }
              }),
            );
            const resultText = agents
              .map((agent, index) => {
                const lines = [
                  `id: ${agent.id}`,
                  `title: ${JSON.stringify(agent.title)}`,
                  `status: ${agent.status}`,
                  ...(agent.status === "idle" ? [`reason: ${agent.reason}`] : []),
                  `pending: queue=${agent.pending.queue} steer=${agent.pending.steer}`,
                ];
                if (agent.status !== "idle") return lines.join("\n");
                if (agent.reason === "failed") lines.push(`error: ${JSON.stringify(agent.error)}`);
                const response = responses[index];
                if (!response) return lines.join("\n");
                if ("error" in response) {
                  lines.push(`response: unavailable (${response.error})`);
                } else if (response.text === undefined) {
                  lines.push("response: none");
                } else {
                  const output = truncateForTokens(response.text, { maxTokens: outputBudget });
                  lines.push(
                    `response_complete: ${!output.truncated}`,
                    "",
                    "--- response ---",
                    output.content || "(none)",
                  );
                }
                return lines.join("\n");
              })
              .join("\n\n");
            const presentation = buildToolRunPresentation({
              toolName: TOOL_NAME_WAIT_FOR_AGENTS,
              subject: dedupedTarget,
              details: [{ text: resultText }],
              detailTruncation: {
                maxLines: 17,
                maxLineChars: TOOL_CARD_MAX_LINE_CHARS,
                strategy: "middle",
              },
              metadata: formatSubagentMetadata({
                costTotal: getWaitCostTotal(states),
                durationMs: getWaitDurationMs(states),
              }),
            });
            const uiEvent: ToolActivity = {
              type: "tool_call_finished",
              toolCallId: toolCall.id,
              toolName: TOOL_NAME_WAIT_FOR_AGENTS,
              presentation,
              status: "success",
            };
            const outcome = createTextToolOutcome(resultText, "succeeded");
            return { content: outcome.content, outcome: outcome.outcome, uiEvent };
          } catch (error) {
            const errorMessage = (error instanceof Error ? error.message : String(error)).trim();
            const reason = signal.aborted
              ? "Waiting for subagents was cancelled."
              : `Could not wait for subagents: ${errorMessage || "unknown error"}`;
            const presentation = signal.aborted
              ? buildToolRunPresentation({
                  toolName: TOOL_NAME_WAIT_FOR_AGENTS,
                  subject: dedupedTarget,
                })
              : buildSubagentPresentation({
                  toolName: TOOL_NAME_WAIT_FOR_AGENTS,
                  subject: dedupedTarget,
                  output: reason,
                });
            const uiEvent: ToolActivity = {
              type: "tool_call_finished",
              toolCallId: toolCall.id,
              toolName: TOOL_NAME_WAIT_FOR_AGENTS,
              presentation,
              status: "error",
            };
            const outcome = createTextToolOutcome(reason, signal.aborted ? "cancelled" : "failed");
            return { content: outcome.content, outcome: outcome.outcome, uiEvent };
          }
        },
        {
          type: "tool_call_started",
          toolCallId: toolCall.id,
          toolName: TOOL_NAME_WAIT_FOR_AGENTS,
          presentation: buildToolRunPresentation({
            toolName: TOOL_NAME_WAIT_FOR_AGENTS,
            subject: dedupedTarget,
          }),
        },
      );
    },
  };
}
