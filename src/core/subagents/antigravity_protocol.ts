import { z } from "zod";
import { ANTIGRAVITY_MODEL_IDS } from "./antigravity_models.js";
import {
  createExternalReadInputSchema,
  type ExternalTokenUsage,
  externalBaseEventSchemas,
  externalTokenCountSchema,
  externalTokenUsageSchema,
} from "./external_subagent_protocol.js";

export type AntigravityTokenUsage = ExternalTokenUsage;

export const antigravityInputSchema = z.object({
  prompt: z.string(),
  cwd: z.string(),
  model: z.enum(ANTIGRAVITY_MODEL_IDS),
  effort: z.enum(["low", "medium", "high", "xhigh"]),
  relay: z.boolean(),
  sessionId: z.string().min(1).optional(),
});

export type AntigravityInput = z.infer<typeof antigravityInputSchema>;

export const antigravityReadInputSchema = createExternalReadInputSchema(z.string().min(1));

export const antigravityEventSchema = z.discriminatedUnion("type", [
  ...externalBaseEventSchemas,
  z.object({ type: z.literal("session"), id: z.string().min(1) }),
  z.object({
    type: z.literal("usage"),
    usage: externalTokenUsageSchema,
    contextWindowUsageTokens: externalTokenCountSchema.optional(),
    contextWindow: externalTokenCountSchema.optional(),
  }),
  z.object({
    type: z.literal("result"),
    response: z.string().max(4 * 1024 * 1024),
    failed: z.boolean(),
    interrupted: z.boolean().optional(),
    contextWindowUsageTokens: externalTokenCountSchema.optional(),
    contextWindow: externalTokenCountSchema.optional(),
  }),
]);

export type AntigravityEvent = z.infer<typeof antigravityEventSchema>;
export type AntigravityResult = Extract<AntigravityEvent, { type: "result" }>;
