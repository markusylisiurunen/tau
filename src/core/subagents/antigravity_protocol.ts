import { z } from "zod";
import { ANTIGRAVITY_MODEL_IDS } from "./antigravity_models.js";
import type { TraceRequest } from "./trace.js";

const tokenCount = z.number().finite().nonnegative();
const tokenUsageSchema = z.object({
  input: tokenCount,
  output: tokenCount,
  cacheRead: tokenCount,
  cacheWrite: tokenCount,
});

export type AntigravityTokenUsage = z.infer<typeof tokenUsageSchema>;

export const antigravityInputSchema = z.object({
  prompt: z.string(),
  cwd: z.string(),
  model: z.enum(ANTIGRAVITY_MODEL_IDS),
  effort: z.enum(["low", "medium", "high", "xhigh"]),
  relay: z.boolean(),
  sessionId: z.string().min(1).optional(),
});

export type AntigravityInput = z.infer<typeof antigravityInputSchema>;

export const antigravityReadInputSchema = z.object({
  cwd: z.string(),
  sessionId: z.string().min(1),
  // A TraceRequest, which the trace functions validate as they answer it.
  request: z.custom<TraceRequest>((value) => typeof value === "object" && value !== null),
});

const historyEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"),
    entry: z
      .object({
        id: z.string(),
        sourceIds: z.array(z.string()),
        type: z.enum(["user", "assistant"]),
        content: z.string(),
      })
      .strict(),
  }),
  z.object({
    type: z.literal("toolCall"),
    callId: z.string(),
    sourceId: z.string(),
    name: z.string(),
    arguments: z.json(),
  }),
  z
    .object({
      type: z.literal("toolResult"),
      callId: z.string(),
      sourceId: z.string(),
      result: z.json(),
      outcome: z.enum(["succeeded", "failed", "blocked", "cancelled"]),
    })
    .strict(),
  z.object({ type: z.literal("diagnostic"), message: z.string() }),
]);

export const antigravityEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("history"), event: historyEventSchema }),
  z.object({ type: z.literal("control"), path: z.string().min(1) }),
  z.object({ type: z.literal("unconsumed_input"), message: z.string() }),
  z.object({ type: z.literal("trace_answer"), answer: z.json().optional() }),
  z.object({ type: z.literal("trace_error"), code: z.string(), message: z.string().max(8192) }),
  z.object({ type: z.literal("session"), id: z.string().min(1) }),
  z.object({ type: z.literal("assistant"), text: z.string().max(8192) }),
  z.object({
    type: z.literal("usage"),
    usage: tokenUsageSchema,
    contextWindowUsageTokens: tokenCount.optional(),
    contextWindow: tokenCount.optional(),
  }),
  z.object({
    type: z.literal("tool"),
    name: z.string().max(256),
    subject: z.string().max(1024),
    failed: z.boolean(),
  }),
  z.object({
    type: z.literal("result"),
    response: z.string().max(4 * 1024 * 1024),
    failed: z.boolean(),
    interrupted: z.boolean().optional(),
    contextWindowUsageTokens: tokenCount.optional(),
    contextWindow: tokenCount.optional(),
  }),
  z.object({ type: z.literal("error"), message: z.string().max(8192) }),
]);

export type AntigravityEvent = z.infer<typeof antigravityEventSchema>;
export type AntigravityResult = Extract<AntigravityEvent, { type: "result" }>;
