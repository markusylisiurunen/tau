import { z } from "zod";

export const MAX_AUTOMATION_DIAGNOSTIC_LENGTH = 4096;
const description = z.string().max(4096).optional();
const initiator = z.enum(["user", "agent", "automation"]);
export type Initiator = z.infer<typeof initiator>;
const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/);

export { id as automationId };
export const executionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("continuous") }),
  z.strictObject({ type: z.literal("once"), at: z.iso.datetime({ offset: true }).max(64) }),
  z.strictObject({
    type: z.literal("interval"),
    every: z
      .string()
      .max(32)
      .regex(/^[1-9]\d*(s|m|h|d)$/),
  }),
  z.strictObject({
    type: z.literal("cron"),
    expression: z.string().min(1).max(512),
    timezone: z.string().max(128).optional(),
  }),
]);
export const manifestSchema = z.strictObject({
  description,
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
export const automationCommand = z.union([
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("enable"), options: activationSchema }),
  z.strictObject({ action: z.enum(["enable", "disable", "run", "inspect"]), id }),
]);
export type AutomationCommand = z.infer<typeof automationCommand>;
export const automationInstance = z.strictObject({
  id,
  name: id,
  description,
  execution: executionSchema,
  enabled: z.boolean(),
  running: z.boolean(),
  startedBy: initiator,
  nextRun: z.number().optional(),
  lastRun: z.number().optional(),
  error: z.string().max(MAX_AUTOMATION_DIAGNOSTIC_LENGTH).optional(),
  runId: z.string().max(128).optional(),
});
export type AutomationInstance = z.infer<typeof automationInstance>;
export const automationStatus = z.union([
  automationInstance,
  manifestSchema.extend({ id, name: id, enabled: z.literal(false), running: z.literal(false) }),
  z.strictObject({
    id,
    name: id,
    enabled: z.literal(false),
    running: z.literal(false),
    diagnostic: z.string().max(MAX_AUTOMATION_DIAGNOSTIC_LENGTH),
  }),
]);
export type AutomationStatus = z.infer<typeof automationStatus>;

const run = { id: z.string().min(1), instanceId: id, startedAt: z.number().int() };
const running = z.strictObject({ ...run, status: z.literal("running") });
const finished = z.strictObject({
  ...run,
  status: z.enum(["succeeded", "failed", "cancelled"]),
  finishedAt: z.number().int(),
  truncated: z.boolean(),
});
export const automationRunSummary = z.discriminatedUnion("status", [running, finished]);
export type AutomationRunSummary = z.infer<typeof automationRunSummary>;
export const automationRun = z.discriminatedUnion("status", [
  running.extend({ output: z.string(), truncated: z.boolean() }),
  finished.extend({ output: z.string() }),
]);
export type AutomationRun = z.infer<typeof automationRun>;
