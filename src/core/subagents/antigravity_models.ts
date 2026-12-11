export const ANTIGRAVITY_PROVIDER = "antigravity";

export const ANTIGRAVITY_MODEL_IDS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
] as const;

export type AntigravityModelId = (typeof ANTIGRAVITY_MODEL_IDS)[number];

export type AntigravityModel = {
  provider: typeof ANTIGRAVITY_PROVIDER;
  id: AntigravityModelId;
};

export type AntigravityEffort = "low" | "medium" | "high" | "xhigh";

const ANTIGRAVITY_MODEL_EFFORTS: Record<AntigravityModelId, readonly AntigravityEffort[]> = {
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
};

export function resolveAntigravityModel(id: string): AntigravityModel | undefined {
  const modelId = ANTIGRAVITY_MODEL_IDS.find((candidate) => candidate === id);
  return modelId ? { provider: ANTIGRAVITY_PROVIDER, id: modelId } : undefined;
}

export function allowedAntigravityEfforts(id: AntigravityModelId): readonly AntigravityEffort[] {
  return ANTIGRAVITY_MODEL_EFFORTS[id];
}

export const NEON_PRESETS = (["low", "medium", "high"] as const).map((effort) => ({
  id: `antigravity-gemini-4-neon-${effort}`,
  effort,
  launchModel: `antigravity/gemini-4-neon:${effort}`,
  label: `Antigravity Gemini 4 Neon (${effort})`,
  targetName: "Antigravity Gemini 4 Neon",
  shortName: "Neon",
}));
