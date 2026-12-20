import type {
  SessionProtocolNativeAgentConfig,
  SessionProtocolPolicy,
  SessionProtocolSettingsSnapshot,
} from "../../protocol/session_protocol.js";
import { getEffectiveAutoCompactThresholdTokens } from "../session/auto_compaction_threshold.js";
import type { Persona } from "../types.js";

export function capturePolicy(
  persona: Persona,
  defaultAutoCompactThresholdTokens: number | null,
  includeAgentContext: boolean,
): SessionProtocolPolicy {
  return {
    personaSource: persona.source,
    personaLabel: persona.label,
    ...(persona.allowedReasoningLevels && {
      allowedReasoningLevels: [...persona.allowedReasoningLevels],
    }),
    subagentLaunchModels: [...persona.subagentLaunchModels],
    ...(persona.subagentAutoCompactThresholdTokens && {
      subagentAutoCompactThresholdTokens: { ...persona.subagentAutoCompactThresholdTokens },
    }),
    defaultAutoCompactThresholdTokens,
    includeAgentContext,
  };
}

export function captureSettings(
  persona: Persona,
  policy: SessionProtocolPolicy,
  override: number | null,
  notifications: boolean,
): SessionProtocolSettingsSnapshot {
  const { reasoning, interleavedThinking, serviceTier } = persona.settings;
  return {
    personaId: persona.id,
    ...(reasoning !== undefined && { reasoning }),
    ...(interleavedThinking !== undefined && { interleavedThinking }),
    ...(serviceTier !== undefined && { serviceTier }),
    autoCompactThresholdTokens: override,
    effectiveAutoCompactThresholdTokens: getEffectiveAutoCompactThresholdTokens(
      persona.model.contextWindow,
      override ?? policy.defaultAutoCompactThresholdTokens,
    ),
    notifications,
  };
}

export function personaFromConfig({
  model,
  settings,
  policy,
  prompt,
}: Pick<SessionProtocolNativeAgentConfig, "model" | "settings" | "policy"> & {
  prompt: { shared: string };
}): Persona {
  const { reasoning, interleavedThinking, serviceTier } = settings;
  return structuredClone({
    id: settings.personaId,
    label: policy.personaLabel,
    source: policy.personaSource,
    model,
    systemPrompt: prompt.shared,
    settings: {
      ...(reasoning !== undefined && { reasoning }),
      ...(interleavedThinking !== undefined && { interleavedThinking }),
      ...(serviceTier !== undefined && { serviceTier }),
    },
    ...(policy.allowedReasoningLevels && { allowedReasoningLevels: policy.allowedReasoningLevels }),
    subagentLaunchModels: policy.subagentLaunchModels,
    ...(policy.subagentAutoCompactThresholdTokens && {
      subagentAutoCompactThresholdTokens: policy.subagentAutoCompactThresholdTokens,
    }),
    ...(policy.defaultAutoCompactThresholdTokens !== null && {
      autoCompactThresholdTokens: policy.defaultAutoCompactThresholdTokens,
    }),
  });
}
