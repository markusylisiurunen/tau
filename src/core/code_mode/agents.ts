import { resolve } from "node:path";
import { z } from "zod";
import type { SessionProtocolAgent } from "../../protocol/session_protocol.js";
import {
  type AgentCapabilities,
  type Availability,
  requireCapability,
} from "../agent/capabilities.js";
import type { SessionRuntimeSettings } from "../config/index.js";
import type { HistoryQuery } from "../history/types.js";
import type { McpManager } from "../mcp/manager.js";
import type { ModelResolver } from "../models/catalog.js";
import { capturePolicy, captureSettings } from "../runtime/agent_config.js";
import type { AgentSupervisor } from "../subagents/agent_supervisor.js";
import { AgentRequestError } from "../subagents/errors.js";
import { parseSubagentLaunchModel } from "../subagents/launch_model.js";
import {
  describeSubagentLaunchChoices,
  resolveSubagentEffectiveSettings,
} from "../subagents/registry.js";
import { relayPreset } from "../subagents/relay_presets.js";
import type {
  InheritedPrompt,
  ResolveSubagentPrompt,
  SubagentLaunchModel,
  SubagentRuntimeConfig,
} from "../subagents/types.js";
import type { AgentJobRegistry } from "../tools/agent_jobs.js";
import type { ToolExecutionBackend } from "../tools/execution_backend.js";
import type { Persona } from "../types.js";
import { resolveModelNotice } from "../utils/model_notices.js";
import { type CodeModeMethod, type CodeModePackage, definePackage, method } from "./package.js";

export type AgentsPackageOptions = {
  callerId: string;
  backend: ToolExecutionBackend;
  jobs: AgentJobRegistry;
  supervisor: AgentSupervisor;
  persona: Persona;
  autoCompactThresholdTokens: number | null;
  defaultAutoCompactThresholdTokens: number | null;
  config: SessionRuntimeSettings;
  modelResolver: ModelResolver;
  parentPrompt: InheritedPrompt;
  includeAgentContext: boolean;
  history: HistoryQuery;
  mcp: () => McpManager;
  cwd: string;
  resolveSubagentPrompt?: ResolveSubagentPrompt;
};
const id = z.string().min(1).max(256);
const ref = z.string().min(1).max(1024);
const workerMessage = z
  .string()
  .trim()
  .min(1)
  .max(256 * 1024);
const spawnOptions = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^\r\n]+$/),
  model: z.string().min(1).optional(),
  workingDirectory: z
    .string()
    .min(1)
    .regex(/^[^\r\n]+$/)
    .optional(),
  notifyOnCompletion: z.boolean().optional(),
});
const traceOptions = z.strictObject({
  kinds: z
    .array(z.enum(["input", "assistant", "tool_call", "tool_result"]))
    .max(4)
    .optional(),
  toolName: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().max(4096).optional(),
});

async function resolveSubagentConfig(
  options: AgentsPackageOptions,
  launchModel: SubagentLaunchModel | undefined,
  cwd: string,
): Promise<SubagentRuntimeConfig> {
  const settings = resolveSubagentEffectiveSettings({ persona: options.persona, launchModel });
  if (settings.kind === "claude-code" || settings.kind === "antigravity")
    return { ...settings, workingDirectory: cwd };
  const environment =
    cwd === resolve(options.cwd)
      ? options.parentPrompt.environment
      : await options.resolveSubagentPrompt?.({
          cwd,
          includeAgentContext: options.includeAgentContext,
        });
  if (environment === undefined)
    throw new Error("Subagent working-directory instructions are unavailable");
  const persona = { ...options.persona, model: settings.model, settings: settings.settings };
  const threshold = launchModel
    ? (persona.subagentAutoCompactThresholdTokens?.[
        `${settings.model.provider}/${settings.model.id}`
      ] ?? null)
    : options.defaultAutoCompactThresholdTokens;
  const policy = capturePolicy(persona, threshold, options.includeAgentContext);
  const modelNotice = launchModel
    ? resolveModelNotice(options.config, settings.model)
    : options.parentPrompt.modelNotice;
  return {
    kind: "native",
    model: settings.model,
    workingDirectory: cwd,
    policy,
    settings: captureSettings(
      persona,
      policy,
      launchModel ? null : options.autoCompactThresholdTokens,
      false,
    ),
    base: { shared: options.parentPrompt.shared, environment, ...(modelNotice && { modelNotice }) },
  };
}

/** Rebind only resources. A saved worker has its own instructions and launch policy. */
export async function resolveSavedSubagentConfig(
  options: AgentsPackageOptions,
  state: SessionProtocolAgent,
): Promise<SubagentRuntimeConfig> {
  const { workingDirectory, model, settings } = state;
  if (state.runtime === "native") {
    if (workingDirectory !== options.cwd) await options.backend.listDir(workingDirectory);
    return {
      kind: "native",
      workingDirectory,
      model: state.model,
      settings: state.settings,
      policy: state.policy,
      prompt: state.prompt,
    };
  }
  const identity = `${model.provider}/${model.id}:${settings.reasoning}`;
  const { launchModel, error } = parseSubagentLaunchModel(identity, {
    resolveModel: options.modelResolver,
  });
  if (state.runtime === "claudeCode" && launchModel?.kind === "claude-code") {
    return {
      kind: launchModel.kind,
      model: launchModel.model,
      effort: launchModel.reasoning,
      relay: state.settings.relay,
      workingDirectory,
    };
  }
  if (state.runtime === "antigravity" && launchModel?.kind === "antigravity") {
    return {
      kind: launchModel.kind,
      model: launchModel.model,
      effort: launchModel.reasoning,
      relay: state.settings.relay,
      workingDirectory,
    };
  }
  throw new Error(error ?? `unknown external model '${identity}'`);
}

export const agentsPackageDescription =
  "Start and steer workers, receive completion notifications, and read what they did.";

const AGENTS_FUNCTIONS = [
  "launchOptions",
  "spawn",
  "list",
  "read",
  "sendInput",
  "interrupt",
  "waitUntilIdle",
  "readResponse",
  "trace",
  "readContent",
  "readText",
  "setCompletionNotification",
] as const;
type AgentsMethods = Record<(typeof AGENTS_FUNCTIONS)[number], CodeModeMethod>;
const DELEGATION = "Starting and managing subagents";
const COMPLETION_NOTIFICATIONS = "Completion notifications";

/** `@tau/agents` for an agent without delegation: the same exports, each failing with the reason. */
export function createUnavailableAgentsPackage(delegation: Availability): CodeModePackage {
  const methods = Object.fromEntries(
    AGENTS_FUNCTIONS.map((name) => [
      name,
      method(z.tuple([]).rest(z.unknown()), () => requireCapability(delegation, DELEGATION)),
    ]),
  ) as AgentsMethods;
  return definePackage("agents", agentsPackageDescription, methods);
}

export function createAgentsPackage(
  options: AgentsPackageOptions,
  capabilities: AgentCapabilities,
): CodeModePackage {
  const supervisor = options.supervisor.scope(options.callerId);
  const notifications = capabilities.completionNotifications;
  const message = relayPreset(options.persona)
    ? z
        .string()
        .max(256 * 1024)
        .regex(/\S/)
    : workerMessage;
  const parseAllowedLaunchModel = (model: string) => {
    const { launchModel, error } = parseSubagentLaunchModel(model, {
      resolveModel: options.modelResolver,
    });
    if (!launchModel || !options.persona.subagentLaunchModels.includes(launchModel.normalized))
      throw new AgentRequestError(
        "operation_failed",
        error ?? "Subagent launch model is not allowed",
      );
    return launchModel;
  };
  const methods: AgentsMethods = {
    launchOptions: method(z.tuple([]), () => {
      const choices = describeSubagentLaunchChoices(options.persona);
      return {
        inherited: { model: choices.inherited },
        overrides: choices.overrides.flatMap((model) => {
          try {
            return [{ model: parseAllowedLaunchModel(model).normalized }];
          } catch {
            return [];
          }
        }),
        capacity: supervisor.getCapacity(),
      };
    }),
    spawn: method(z.tuple([message, spawnOptions]), async ([prompt, input], context) => {
      if (input.notifyOnCompletion) requireCapability(notifications, COMPLETION_NOTIFICATIONS);
      const launchEpoch = supervisor.prepareSpawn();
      const launchModel = input.model ? parseAllowedLaunchModel(input.model) : undefined;
      const cwd = resolve(options.cwd, input.workingDirectory ?? ".");
      const runtimeConfig = await resolveSubagentConfig(options, launchModel, cwd);
      context.signal.throwIfAborted();
      return supervisor.spawn({
        ...options,
        runtimeConfig,
        notifyOnCompletion: input.notifyOnCompletion ?? notifications.available,
        launchEpoch,
        agents: options,
        prompt,
        title: input.title,
        personaId: options.persona.id,
      });
    }),
    list: method(z.tuple([]), () => ({
      agents: supervisor.list(),
      capacity: supervisor.getCapacity(),
    })),
    read: method(z.tuple([id]), ([agentId]) => supervisor.read(agentId)),
    sendInput: method(
      z.tuple([id, message, z.strictObject({ mode: z.enum(["queue", "steer"]) })]),
      ([agentId, prompt, { mode }]) => supervisor.sendInput({ id: agentId, prompt, mode }),
    ),
    interrupt: method(
      z.tuple([
        id,
        z
          .strictObject({
            wait: z.boolean().optional(),
            scope: z.enum(["agent", "subtree"]).optional(),
          })
          .optional(),
      ]),
      ([agentId, settings], { signal }) =>
        supervisor.interrupt(agentId, signal, settings?.wait ?? true, settings?.scope ?? "agent"),
    ),
    waitUntilIdle: method(z.tuple([id]), async ([agentId], { signal }) => {
      const [state] = await supervisor.waitForAgents([agentId], signal);
      return state;
    }),
    readResponse: method(z.tuple([id]), async ([agentId], { signal }) => {
      const state = supervisor.read(agentId);
      if (state.status !== "idle" || state.reason !== "completed") {
        throw new AgentRequestError(
          "operation_failed",
          "The latest worker turn did not complete normally",
        );
      }
      const response = await supervisor.getLastResponse(agentId, signal);
      if (response === undefined)
        throw new AgentRequestError("expired_content", "No worker response is available");
      return response;
    }),
    trace: method(z.tuple([id, traceOptions.optional()]), ([agentId, filters], { signal }) =>
      supervisor.readTrace(agentId, { type: "trace", options: filters ?? {} }, signal),
    ),
    readContent: method(
      z.tuple([id, ref, z.strictObject({ cursor: z.string().max(4096).optional() }).optional()]),
      ([agentId, contentRef, settings], { signal }) =>
        supervisor.readTrace(
          agentId,
          {
            type: "content",
            ref: contentRef,
            ...(settings?.cursor ? { cursor: settings.cursor } : {}),
          },
          signal,
        ),
    ),
    readText: method(z.tuple([id, ref]), ([agentId, contentRef], { signal }) =>
      supervisor.readTrace(agentId, { type: "text", ref: contentRef }, signal),
    ),
    setCompletionNotification: method(z.tuple([id, z.boolean()]), ([agentId, enabled]) => {
      requireCapability(notifications, COMPLETION_NOTIFICATIONS);
      supervisor.setCompletionNotification(agentId, enabled);
      return supervisor.read(agentId);
    }),
  };
  return definePackage("agents", agentsPackageDescription, methods);
}
