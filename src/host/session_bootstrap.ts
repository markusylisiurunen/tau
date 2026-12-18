import { parsePersonaString } from "../core/cli.js";
import type { HostProviderConfig, SessionConfig } from "../core/config/ownership.js";
import type { SessionRuntimeConfigResult } from "../core/config/runtime.js";
import type { ModelResolver } from "../core/models/catalog.js";
import { PersonaSelectionError, resolvePersonaSelection } from "../core/persona_selection.js";
import type { PromptTemplate } from "../core/prompts.js";
import type { Persona, ReasoningEffort, Skill } from "../core/types.js";
import type { SessionProtocolPersonaOverrides } from "../protocol/session_protocol.js";

type PromptReference = Pick<PromptTemplate, "id" | "label" | "path">;

export function promptReferences(prompts: PromptReference[]): PromptReference[] {
  return prompts.map(({ id, label, path }) => ({ id, label, path }));
}

export type SessionBootstrap = {
  persona: Persona;
  initialAutoCompactThresholdTokens?: number;
  discoveredSkills: Skill[];
  personas: Persona[];
  prompts: PromptReference[];
  modelResolver: ModelResolver;
  config: SessionConfig;
};

/** Explicit choices from the entry point. Without one, the session's own default persona applies. */
export type SessionPersonaRequest =
  | { selection: { personaId: string | null } & SessionProtocolPersonaOverrides }
  | { persona?: string; reasoning?: ReasoningEffort };

export type SessionConfigWarningsDiagnostic = {
  event: "session_config_warnings";
  cwd: string;
  warnings: string[];
};

export function resolveSessionBootstrap(options: {
  cwd: string;
  runtime: SessionRuntimeConfigResult;
  recovering: boolean;
  recoveredPersona?: Persona;
  hostProviders: HostProviderConfig;
  personaRequest?: SessionPersonaRequest;
  onDiagnostic?: (diagnostic: SessionConfigWarningsDiagnostic) => void;
}): SessionBootstrap {
  const { cwd, runtime } = options;
  if (runtime.warnings.length > 0) {
    try {
      options.onDiagnostic?.({
        event: "session_config_warnings",
        cwd,
        warnings: runtime.warnings,
      });
    } catch {
      // A failing diagnostics listener must not block the session.
    }
  }
  if (!options.recoveredPersona && runtime.personas.length === 0) {
    throw new Error(
      `no personas available for execution environment cwd '${cwd}'. add a custom persona or enable built-ins.`,
    );
  }

  // A recovered session keeps its stored persona; the host applies it after bootstrap.
  const request = options.recovering ? {} : (options.personaRequest ?? {});
  const selection = "selection" in request ? request.selection : undefined;
  return {
    persona:
      options.recoveredPersona ??
      ("selection" in request
        ? resolvePersonaSelection(
            runtime.personas,
            runtime.config.defaultPersona,
            request.selection.personaId,
            request.selection,
          )
        : selectPersona(runtime, request)),
    ...(selection?.autoCompactThresholdTokens !== undefined
      ? { initialAutoCompactThresholdTokens: selection.autoCompactThresholdTokens }
      : {}),
    discoveredSkills: runtime.skills,
    personas: runtime.personas.map((persona) => structuredClone(persona)),
    prompts: promptReferences(runtime.prompts),
    modelResolver: runtime.bootstrap.modelResolver.resolveModel,
    config: {
      ...runtime.config,
      apiKeys: options.hostProviders.apiKeys,
      googleAiUltra: options.hostProviders.googleAiUltra,
    },
  };
}

function selectPersona(
  runtime: SessionRuntimeConfigResult,
  request: { persona?: string; reasoning?: ReasoningEffort },
): Persona {
  const reference = request.persona ?? runtime.config.defaultPersona;
  const parsed = reference ? parsePersonaString(reference, runtime.personas) : undefined;
  if (request.persona !== undefined && !parsed?.personaId) {
    throw new PersonaSelectionError(
      `unknown persona '${request.persona}'. available personas: ${runtime.personas.map((persona) => persona.id).join(", ")}`,
    );
  }
  const selected =
    runtime.personas.find((persona) => persona.id === parsed?.personaId) ?? runtime.personas[0]!;
  const persona = structuredClone(selected);
  const reasoning = request.reasoning ?? parsed?.reasoning;
  if (reasoning !== undefined) persona.settings.reasoning = reasoning;
  return persona;
}
