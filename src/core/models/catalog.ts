import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { GOOGLE_AI_ULTRA_PROVIDER_ID } from "../auth/providers/google_ai_ultra.js";
import type { RemoteModelCatalogSnapshot } from "./remote_catalog.js";
import { supplementalModels } from "./supplemental_models.js";

type CatalogState = {
  providers: Map<string, Map<string, Model<Api>>>;
};

export type ModelResolver = (provider: string, modelId: string) => Model<Api> | undefined;

export type LoadedModelResolver = {
  resolveModel: ModelResolver;
  resolveConfiguredModel: ModelResolver;
};

let catalogState: CatalogState | undefined;

function ensureProviderModels(
  providers: Map<string, Map<string, Model<Api>>>,
  provider: string,
): Map<string, Model<Api>> {
  const existing = providers.get(provider);
  if (existing) {
    return existing;
  }

  const created = new Map<string, Model<Api>>();
  providers.set(provider, created);
  return created;
}

function registerModel(args: {
  providers: Map<string, Map<string, Model<Api>>>;
  provider: string;
  model: Model<Api>;
  source: string;
}): void {
  const providerModels = ensureProviderModels(args.providers, args.provider);
  const existing = providerModels.get(args.model.id);
  if (existing) {
    throw new Error(
      `duplicate model registration for '${args.provider}:${args.model.id}' from ${args.source}`,
    );
  }

  providerModels.set(args.model.id, args.model);
}

function createCatalogState(remoteCatalog?: RemoteModelCatalogSnapshot): CatalogState {
  const providers = new Map<string, Map<string, Model<Api>>>();

  for (const provider of getBuiltinProviders()) {
    for (const model of getBuiltinModels(provider)) {
      registerModel({
        providers,
        provider,
        model,
        source: "pi-ai",
      });
    }
  }

  for (const [provider, models] of remoteCatalog ?? []) {
    if (provider === GOOGLE_AI_ULTRA_PROVIDER_ID) continue;
    const providerModels = providers.get(provider);
    if (!providerModels) continue;
    for (const model of models) {
      providerModels.set(model.id, model);
    }
  }

  for (const model of supplementalModels) {
    const providerModels = providers.get(model.provider);
    if (!providerModels || providerModels.has(model.id)) continue;
    providerModels.set(model.id, model);
  }

  return { providers };
}

function getCatalogState(): CatalogState {
  if (!catalogState) {
    catalogState = createCatalogState();
  }

  return catalogState;
}

function cloneCompat(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }

  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function cloneModel(model: Model<Api>): Model<Api> {
  return {
    ...model,
    input: [...model.input],
    cost: {
      ...model.cost,
      ...(model.cost.tiers ? { tiers: model.cost.tiers.map((tier) => ({ ...tier })) } : {}),
    },
    ...(model.headers ? { headers: { ...model.headers } } : {}),
    ...(model.compat !== undefined
      ? { compat: cloneCompat(model.compat) as Model<Api>["compat"] }
      : {}),
  };
}

export function loadModelResolver(
  options: { remoteCatalog?: RemoteModelCatalogSnapshot } = {},
): LoadedModelResolver {
  const state = options.remoteCatalog
    ? createCatalogState(options.remoteCatalog)
    : getCatalogState();
  function lookup(providerRaw: string, modelIdRaw: string, allowSynthetic: boolean) {
    const provider = providerRaw.trim().toLowerCase();
    const modelId = modelIdRaw.trim();
    const models = state.providers.get(provider);
    if (!models || !modelId) return undefined;
    const existing = models.get(modelId);
    if (existing) return cloneModel(existing);
    if (!allowSynthetic || provider === GOOGLE_AI_ULTRA_PROVIDER_ID) return undefined;
    const template = models.values().next().value;
    return template ? { ...cloneModel(template), id: modelId, name: modelId } : undefined;
  }

  return {
    resolveModel: (provider, id) => lookup(provider, id, true),
    resolveConfiguredModel: (provider, id) => lookup(provider, id, false),
  };
}

export function listProviders(): string[] {
  return [...getCatalogState().providers.keys()];
}

export function listModels(provider: string): Model<Api>[] {
  const providerModels = getCatalogState().providers.get(provider);
  return providerModels ? [...providerModels.values()] : [];
}

export function resolveModel(provider: string, modelId: string): Model<Api> | undefined {
  return getCatalogState().providers.get(provider)?.get(modelId);
}

export function resolveModelOrThrow(provider: string, modelId: string): Model<Api> {
  const model = resolveModel(provider, modelId);
  if (!model) {
    throw new Error(`failed to resolve model '${provider}:${modelId}'`);
  }

  return model;
}
