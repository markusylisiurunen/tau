import { z } from "zod";
import { CLAUDE_CODE_MODEL_IDS } from "./claude_code_models.js";
import {
  createExternalReadInputSchema,
  type ExternalTokenUsage,
  externalBaseEventSchemas,
  externalTokenCountSchema,
  externalTokenUsageSchema,
} from "./external_subagent_protocol.js";

export type ClaudeCodeTokenUsage = ExternalTokenUsage;

export const claudeCodeInputSchema = z.object({
  prompt: z.string(),
  cwd: z.string(),
  model: z.enum(CLAUDE_CODE_MODEL_IDS),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
  relay: z.boolean(),
  sessionId: z.string().uuid().optional(),
});

export type ClaudeCodeInput = z.infer<typeof claudeCodeInputSchema>;

export const claudeCodeReadInputSchema = createExternalReadInputSchema(z.string().uuid());

export const claudeCodeEventSchema = z.discriminatedUnion("type", [
  ...externalBaseEventSchemas,
  z.object({ type: z.literal("session"), id: z.string().uuid() }),
  z.object({
    type: z.literal("usage"),
    messageId: z.string().min(1).max(256),
    usage: externalTokenUsageSchema,
  }),
  z.object({
    type: z.literal("result"),
    response: z.string().max(4 * 1024 * 1024),
    failed: z.boolean(),
    usage: externalTokenUsageSchema.extend({
      contextWindowUsageTokens: externalTokenCountSchema,
      contextWindow: externalTokenCountSchema,
    }),
    cost: externalTokenCountSchema,
  }),
]);

export type ClaudeCodeEvent = z.infer<typeof claudeCodeEventSchema>;
export type ClaudeCodeResult = Extract<ClaudeCodeEvent, { type: "result" }>;
