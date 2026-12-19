import { z } from "zod";
import type { Transcript } from "../session/transcript.js";
import { answerTranscriptRequest, type TranscriptRequest } from "../session/transcript_query.js";
import type { ScopedAgentSupervisor } from "../subagents/agent_supervisor.js";
import { AgentRequestError } from "../subagents/errors.js";
import { definePackage, method } from "./package.js";

const idSchema = z.string().min(1);
const target = z.strictObject({ agentId: z.string().min(1).max(256).optional() });
const entryArgs = z.tuple([idSchema, target.optional()]);
const pageSchema = target
  .extend({
    before: idSchema.optional(),
    after: idSchema.optional(),
    roles: z
      .array(z.enum(["user", "system", "assistant", "toolResult"]))
      .max(4)
      .optional(),
    toolName: z.string().min(1).max(256).optional(),
    limit: z.int().min(1).max(50).optional(),
  })
  .refine((value) => !value.before || !value.after, "pass before or after, not both");

export function createTranscriptPackage(
  transcript: () => Transcript,
  supervisor?: ScopedAgentSupervisor,
) {
  function query(agentId: string | undefined, request: TranscriptRequest, signal: AbortSignal) {
    if (agentId === undefined) return answerTranscriptRequest(transcript().entries(), request);
    if (!supervisor)
      throw new AgentRequestError("unknown_agent", `Unknown subagent ID: ${agentId}`);
    return supervisor.readTranscript(agentId, request, signal);
  }

  return definePackage(
    "transcript",
    "Read your conversation or a descendant's, including tool calls, results and earlier context windows.",
    {
      read: method(z.tuple([pageSchema.optional()]), ([input], { signal }) => {
        const { agentId, ...options } = input ?? {};
        return query(agentId, { type: "read", options }, signal);
      }),
      get: method(entryArgs, ([id, options], { signal }) =>
        query(options?.agentId, { type: "get", id }, signal),
      ),
      readContent: method(entryArgs, ([id, options], { signal }) =>
        query(options?.agentId, { type: "readContent", id }, signal),
      ),
      readText: method(entryArgs, ([id, options], { signal }) =>
        query(options?.agentId, { type: "readText", id }, signal),
      ),
    },
  );
}
