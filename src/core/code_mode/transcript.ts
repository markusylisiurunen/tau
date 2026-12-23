import { z } from "zod";
import { requireCapability } from "../agent/capabilities.js";
import { resolveOpenRouterModel } from "../models/openrouter.js";
import { Transcript } from "../session/transcript.js";
import {
  answerTranscriptRequest,
  locatedEntrySchema,
  type TranscriptAnswers,
  type TranscriptRequest,
} from "../session/transcript_query.js";
import type { ScopedAgentSupervisor } from "../subagents/agent_supervisor.js";
import { AgentRequestError } from "../subagents/errors.js";
import type { ModelInference } from "./models.js";
import { definePackage, method } from "./package.js";
import { chapters, search } from "./transcript_analysis.js";
import { formattingMethods } from "./transcript_format.js";

const idSchema = z.string().min(1);
const target = z.strictObject({ agentId: z.string().min(1).max(256).optional() });
const entryArgs = z.tuple([idSchema, target.optional()]);
const selection = target.extend({ epoch: z.int().positive().optional() });
const analysis = selection.extend({ model: z.string().min(1) });
const chapterOptions = analysis.extend({ reasoning: z.string().min(1).optional() });
const pageSchema = selection
  .extend({
    from: z.int().positive().optional(),
    to: z.int().positive().optional(),
    before: idSchema.optional(),
    after: idSchema.optional(),
    roles: z
      .array(z.enum(["user", "system", "assistant", "toolResult"]))
      .max(4)
      .optional(),
    toolName: z.string().min(1).max(256).optional(),
    limit: z.int().min(1).max(50).optional(),
  })
  .refine((value) => !value.before || !value.after, "pass before or after, not both")
  .refine(
    ({ from, to, epoch }) => epoch !== undefined || (from === undefined && to === undefined),
    "index ranges require an epoch",
  )
  .refine(
    ({ from, to }) => from === undefined || to === undefined || from <= to,
    "from must not exceed to",
  );

export type TranscriptSource = Transcript | ScopedAgentSupervisor;

export function createTranscriptPackage(source: TranscriptSource, models: ModelInference) {
  async function query<R extends TranscriptRequest>(
    agentId: string | undefined,
    request: R,
    signal: AbortSignal,
  ): Promise<TranscriptAnswers[R["type"]]> {
    signal.throwIfAborted();
    if (source instanceof Transcript) {
      if (agentId !== undefined)
        throw new AgentRequestError("unknown_agent", `Unknown agent ID: ${agentId}`);
      return answerTranscriptRequest(source.entries(), request);
    }
    return source.readTranscript(agentId ?? source.callerId, request, signal);
  }

  function entries({ agentId, epoch }: z.output<typeof selection>, signal: AbortSignal) {
    requireCapability(models.availability, "Model inference");
    return query(agentId, { type: "scan", epoch }, signal);
  }

  return definePackage(
    "transcript",
    "See the agent tree, read any conversation in this session, search by meaning, and map earlier context windows into chapters.",
    {
      ...formattingMethods(locatedEntrySchema),
      tree: method(z.tuple([]), () => {
        if (source instanceof Transcript)
          throw new AgentRequestError("unavailable", "This conversation has no agent tree.");
        return source.transcriptTree();
      }),
      search: method(
        z.tuple([z.string().trim().min(1), analysis]),
        async ([question, options], { signal }) => {
          const model = resolveOpenRouterModel("decisions", options.model);
          return search(await entries(options, signal), question, model, models, signal);
        },
      ),
      chapters: method(z.tuple([chapterOptions]), async ([options], { signal }) => {
        resolveOpenRouterModel("chat", options.model, options.reasoning);
        return chapters(await entries(options, signal), options, models, signal);
      }),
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
