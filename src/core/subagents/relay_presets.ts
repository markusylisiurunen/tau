import type { Persona } from "../types.js";
import { NEON_PRESETS } from "./antigravity_models.js";
import { OPUS_PRESETS } from "./claude_code_models.js";

export type RelayPreset = {
  id: string;
  effort: "low" | "medium" | "high";
  launchModel: string;
  label: string;
  targetName: string;
  shortName: string;
};

export const RELAY_PRESETS: readonly RelayPreset[] = [
  ...OPUS_PRESETS.map((preset) => ({
    ...preset,
    label: `Claude Code Opus 5.5 (${preset.effort})`,
    targetName: "Claude Code Opus",
    shortName: "Opus",
  })),
  ...NEON_PRESETS,
];

export function relayPreset(persona: Persona): RelayPreset | undefined {
  return persona.source === "builtin"
    ? RELAY_PRESETS.find((preset) => preset.id === persona.id)
    : undefined;
}
