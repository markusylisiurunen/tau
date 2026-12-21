import { describe, expect, it } from "vitest";
import { loadModelResolver, resolveModel } from "../dist/core/models/catalog.js";
import { createBuiltinPersonas, DEFAULT_BUILTIN_PERSONA_ID } from "../dist/core/personas.js";

describe("model catalog", () => {
  it("resolves the default persona to Sonnet from the remote catalog", () => {
    const provider = "anthropic";
    const sonnet = { ...resolveModel(provider, "claude-haiku-5-5"), id: "claude-sonnet-5-6" };
    const resolver = loadModelResolver({ remoteCatalog: new Map([[provider, [sonnet]]]) });
    const personas = createBuiltinPersonas(resolver.resolveConfiguredModel);
    expect(personas.find((p) => p.id === DEFAULT_BUILTIN_PERSONA_ID)?.model).toEqual(sonnet);
  });

  it("builds Codex personas from the remote catalog", () => {
    const provider = "openai-codex";
    const template = resolveModel(provider, "gpt-6-luna");
    const models = ["gpt-6.3-astra", "gpt-6.2-sol"].map((id) => ({
      ...template,
      id,
    }));
    const resolver = loadModelResolver({ remoteCatalog: new Map([[provider, models]]) });
    const personas = createBuiltinPersonas(resolver.resolveConfiguredModel);
    for (const model of models) {
      const prefix = `${model.id}-chatgpt`;
      for (const variant of ["chat", "coder"]) {
        expect(personas.find((p) => p.id === `${prefix}-${variant}`)?.model).toEqual(model);
      }
      const fast = personas.find((p) => p.id === `${prefix}-fast-coder`);
      expect(fast?.model).toEqual(model);
      expect(fast?.settings.serviceTier).toBe("priority");
    }
  });

  it("distinguishes catalog models from synthesized model ids", () => {
    const resolver = loadModelResolver();
    expect(resolver.resolveConfiguredModel("openai", "unbundled-model")).toBeUndefined();
    expect(resolver.resolveModel("openai", "unbundled-model")).toMatchObject({
      provider: "openai",
      id: "unbundled-model",
    });
  });
});
