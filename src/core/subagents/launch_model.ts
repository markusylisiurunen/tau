import type { Api, Model } from "@earendil-works/pi-ai";
import { listProviders } from "../models/catalog.js";
import { parseModelId } from "../models/model_id.js";
import { REASONING_LEVELS, ReasoningEffortSchema } from "../types.js";
import {
  ANTIGRAVITY_PROVIDER,
  type AntigravityEffort,
  allowedAntigravityEfforts,
  resolveAntigravityModel,
} from "./antigravity_models.js";
import { CLAUDE_CODE_PROVIDER, resolveClaudeCodeModel } from "./claude_code_models.js";
import type { SubagentLaunchModel } from "./types.js";

export type LaunchModelResolver = (provider: string, modelId: string) => Model<Api> | undefined;

function parseProvider(raw: string): string | undefined {
  const provider = raw.trim().toLowerCase();
  if (!provider) {
    return undefined;
  }

  if (
    provider !== CLAUDE_CODE_PROVIDER &&
    provider !== ANTIGRAVITY_PROVIDER &&
    !listProviders().includes(provider)
  ) {
    return undefined;
  }

  return provider;
}

export function parseSubagentLaunchModel(
  value: string,
  options: { resolveModel: LaunchModelResolver },
): {
  launchModel?: SubagentLaunchModel;
  error?: string;
} {
  const raw = value.trim();
  if (!raw) {
    return { error: "must be a non-empty string in format <provider>/<model>:<effort>" };
  }

  const effortSeparator = raw.lastIndexOf(":");
  if (effortSeparator <= 0 || effortSeparator >= raw.length - 1) {
    return { error: "must use format <provider>/<model>:<effort>" };
  }

  const modelPart = raw.slice(0, effortSeparator).trim();
  const effortPart = raw
    .slice(effortSeparator + 1)
    .trim()
    .toLowerCase();

  const target = parseModelId(modelPart);
  if (!target) {
    return { error: "must use format <provider>/<model>:<effort>" };
  }

  const { provider: providerPart, modelId: modelIdPart } = target;

  const provider = parseProvider(providerPart);
  if (!provider) {
    return { error: `unknown provider '${providerPart.trim()}'` };
  }

  const reasoning = ReasoningEffortSchema.safeParse(effortPart);
  if (!reasoning.success) {
    return {
      error: `invalid reasoning effort. expected one of: ${REASONING_LEVELS.join(", ")}`,
    };
  }
  if (provider === CLAUDE_CODE_PROVIDER) {
    if (reasoning.data === "none" || reasoning.data === "minimal") {
      return { error: "Claude Code launch models require low, medium, high, xhigh, or max effort" };
    }
    const model = resolveClaudeCodeModel(modelIdPart);
    if (!model) return { error: `unknown model '${provider}/${modelIdPart}'` };
    return {
      launchModel: {
        kind: "claude-code",
        model,
        reasoning: reasoning.data,
        normalized: `${provider}/${model.id}:${reasoning.data}`,
      },
    };
  }
  if (provider === ANTIGRAVITY_PROVIDER) {
    const model = resolveAntigravityModel(modelIdPart);
    if (!model) return { error: `unknown model '${provider}/${modelIdPart}'` };
    const allowed = allowedAntigravityEfforts(model.id);
    if (!allowed.includes(reasoning.data as AntigravityEffort)) {
      return {
        error: `Antigravity model '${model.id}' requires ${allowed.join(", ")} effort`,
      };
    }
    return {
      launchModel: {
        kind: "antigravity",
        model,
        reasoning: reasoning.data as AntigravityEffort,
        normalized: `${provider}/${model.id}:${reasoning.data}`,
      },
    };
  }
  const model = options.resolveModel(provider, modelIdPart);
  if (!model) return { error: `unknown model '${provider}/${modelIdPart}'` };
  return {
    launchModel: {
      kind: "native",
      model,
      reasoning: reasoning.data,
      normalized: `${provider}/${model.id}:${reasoning.data}`,
    },
  };
}

export function parseSubagentLaunchModelList(
  raw: unknown,
  options: { resolveModel: LaunchModelResolver },
): {
  launchModels?: string[];
  error?: string;
} {
  if (raw === undefined) {
    return {};
  }

  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) {
    return { error: "must be a list of strings" };
  }

  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    const parsed = parseSubagentLaunchModel(entry, options);
    if (parsed.error) {
      return { error: parsed.error };
    }

    const spec = parsed.launchModel;
    if (!spec || seen.has(spec.normalized)) {
      continue;
    }

    seen.add(spec.normalized);
    normalized.push(spec.normalized);
  }

  return { launchModels: normalized };
}
