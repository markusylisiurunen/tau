import { agentSystemPrompt, type SessionProtocolPrompt } from "../../protocol/session_protocol.js";
import { type AgentCapabilities, formatCapabilitiesForPrompt } from "../agent/capabilities.js";
import type { McpServerSummary } from "../mcp/manager.js";
import { formatSubagentsForPrompt } from "../subagents/registry.js";
import type { Persona } from "../types.js";
import {
  buildEnvironmentTag,
  buildMcpServersBlock,
  TAU_HARNESS_PROMPT,
} from "../utils/context_builder.js";
import { formatModelPromptNotes } from "./model_prompt_notes.js";

type EnvironmentArgs = {
  sessionId?: string;
  cwd: string;
  repoRoot?: string;
  repository?: string;
  sessionStartedAt: string;
  platform: NodeJS.Platform;
  skillsBlock?: string;
  projectContextBlock?: string;
  mcpServers: readonly McpServerSummary[];
};

export type ComposeSessionPromptsArgs = EnvironmentArgs & {
  persona: Persona;
  capabilities: AgentCapabilities;
  modelNotice?: string;
};

function sections(...parts: (string | undefined)[]): string {
  return parts
    .map((part) => part?.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function composeEnvironment(args: EnvironmentArgs): string {
  return sections(
    args.skillsBlock,
    buildMcpServersBlock(args.mcpServers),
    buildEnvironmentTag(args),
    args.projectContextBlock,
  );
}

export function composeAgentInstructions(
  persona: Persona,
  capabilities: AgentCapabilities,
): string {
  return sections(
    capabilities.delegation.available ? formatSubagentsForPrompt(persona) : undefined,
    formatCapabilitiesForPrompt(capabilities),
    formatModelPromptNotes(persona.model),
  );
}

export type SessionPromptComposition = {
  prompt: SessionProtocolPrompt;
  baseSystemPrompt: string;
};

export function composeMainPrompt(
  args: Pick<ComposeSessionPromptsArgs, "persona" | "capabilities" | "modelNotice">,
  environment: string,
): SessionProtocolPrompt {
  return {
    identity: "",
    shared: sections(args.persona.systemPrompt, TAU_HARNESS_PROMPT),
    environment,
    agent: composeAgentInstructions(args.persona, args.capabilities),
    ...(args.modelNotice && { modelNotice: args.modelNotice }),
  };
}

export function composeSessionPrompts(args: ComposeSessionPromptsArgs): SessionPromptComposition {
  const prompt = composeMainPrompt(args, composeEnvironment(args));
  return { prompt, baseSystemPrompt: agentSystemPrompt(prompt) };
}
