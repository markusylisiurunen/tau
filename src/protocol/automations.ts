import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/);

export { id as automationId };
export const executionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("continuous") }),
  z.strictObject({ type: z.literal("once"), at: z.iso.datetime({ offset: true }) }),
  z.strictObject({ type: z.literal("interval"), every: z.string().regex(/^[1-9]\d*(s|m|h|d)$/) }),
  z.strictObject({
    type: z.literal("cron"),
    expression: z.string().min(1),
    timezone: z.string().optional(),
  }),
]);
export const manifestSchema = z.strictObject({
  description: z.string().optional(),
  execution: executionSchema,
});
const options = { id, input: z.json().optional(), execution: executionSchema };
export const activationSchema = z.union([
  z.strictObject({
    ...options,
    name: id,
    id: id.optional(),
    execution: executionSchema.optional(),
  }),
  z.strictObject({ ...options, path: z.string().min(1), execution: executionSchema.optional() }),
  z.strictObject({ ...options, file: z.string().endsWith(".js") }),
  z.strictObject({ ...options, code: z.string().trim().min(1) }),
]);
export type Activation = z.infer<typeof activationSchema>;
export const automationCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("enable"), options: activationSchema }),
  z.strictObject({ action: z.literal("disable"), id }),
  z.strictObject({ action: z.literal("run"), id }),
  z.strictObject({ action: z.literal("inspect"), id }),
]);
export type AutomationCommand = z.infer<typeof automationCommand>;
export const automationStatus = z.strictObject({
  id,
  name: z.string(),
  description: z.string().optional(),
  execution: executionSchema,
  enabled: z.boolean(),
  running: z.boolean(),
  startedBy: z.enum(["user", "agent", "automation"]).optional(),
  nextRun: z.number().optional(),
  lastRun: z.number().optional(),
  error: z.string().optional(),
  output: z.string().optional(),
});
export type AutomationStatus = z.infer<typeof automationStatus>;
