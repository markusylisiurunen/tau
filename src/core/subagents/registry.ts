import type { Persona } from "../types.js";
import { relayPreset } from "./relay_presets.js";
import type {
  AntigravitySubagentConfig,
  ClaudeCodeSubagentConfig,
  NativeSubagentConfig,
  SubagentLaunchModel,
} from "./types.js";

type NativeSubagentSettings = Omit<
  NativeSubagentConfig,
  "systemPrompt" | "workingDirectory" | "autoCompactThresholdTokens"
>;
export type SubagentEffectiveSettings =
  | NativeSubagentSettings
  | Omit<ClaudeCodeSubagentConfig, "workingDirectory">
  | Omit<AntigravitySubagentConfig, "workingDirectory">;

export function resolveSubagentEffectiveSettings(args: {
  persona: Persona;
  launchModel?: undefined;
}): NativeSubagentSettings;
export function resolveSubagentEffectiveSettings(args: {
  persona: Persona;
  launchModel?: SubagentLaunchModel;
}): SubagentEffectiveSettings;

export function resolveSubagentEffectiveSettings(args: {
  persona: Persona;
  launchModel?: SubagentLaunchModel;
}): SubagentEffectiveSettings {
  if (args.launchModel?.kind === "claude-code") {
    return {
      kind: "claude-code",
      model: args.launchModel.model,
      effort: args.launchModel.reasoning,
      relay: relayPreset(args.persona)?.launchModel === args.launchModel.normalized,
    };
  }
  if (args.launchModel?.kind === "antigravity") {
    return {
      kind: "antigravity",
      model: args.launchModel.model,
      effort: args.launchModel.reasoning,
      relay: relayPreset(args.persona)?.launchModel === args.launchModel.normalized,
    };
  }
  const settings = { ...args.persona.settings };
  if (args.launchModel) {
    settings.reasoning = args.launchModel.reasoning;
  }
  return {
    kind: "native",
    model: args.launchModel?.model ?? args.persona.model,
    settings,
  };
}

export function describeSubagentLaunchChoices(persona: Persona): {
  inherited: string;
  overrides: string[];
} {
  const { model, settings } = resolveSubagentEffectiveSettings({ persona });
  return {
    inherited: `${model.provider}/${model.id}:${settings.reasoning ?? "none"}`,
    overrides: persona.subagentLaunchModels,
  };
}

export function formatSubagentsForPrompt(persona: Persona): string {
  const { inherited, overrides: launchModels } = describeSubagentLaunchChoices(persona);
  const launchModelsText =
    launchModels.length > 0 ? launchModels.map((entry) => `\`${entry}\``).join(", ") : "none";

  return [
    "",
    "",
    "## Subagents",
    "",
    "You can start general-purpose subagents that work on independent tasks in the background. Start them only when the user or active instructions explicitly ask for delegation, because related work alone is no such request.",
    "",
    'Start and manage subagents with `@tau/agents` in the `code` tool, and read its reference with `docs("@tau/agents")` from `@tau/core` first. It can send a subagent queued or steering input, interrupt it, and read selected parts of its conversation.',
    "",
    "Leave `notifyOnCompletion` at its default and check the value returned by `spawn`. Do independent work while subagents run. When `notifyOnCompletion` is true and only dependent work remains, end your turn. Tau starts a new turn if you are idle when the notification arrives. Read and verify the result then. When it is false, use `wait_for_agents` for results you need before ending your turn.",
    "",
    `- Inherited model: \`${inherited}\``,
    `- Allowed model overrides: ${launchModelsText}`,
    "",
    relayPreset(persona)
      ? "Use the model specified in your relay instructions."
      : "Omit the model override unless the user explicitly asks for a specific model.",
  ].join("\n");
}
