import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TEMPLATE_PLACEHOLDER_PATTERN = /\{\{([a-zA-Z0-9_]+)\}\}/g;

const STATIC_PROMPT_PATHS = {
  "subagent-prefix": "./prompts/subagent-prefix.md",
} as const;

export type StaticPromptId = keyof typeof STATIC_PROMPT_PATHS;

export function getStaticPromptPath(promptId: StaticPromptId): string {
  return fileURLToPath(new URL(STATIC_PROMPT_PATHS[promptId], import.meta.url));
}

export function loadStaticPrompt(promptId: StaticPromptId): string {
  return readFileSync(getStaticPromptPath(promptId), "utf8");
}

function interpolateTemplate(template: string, values: Record<string, string>): string {
  const templatePlaceholders = Array.from(template.matchAll(TEMPLATE_PLACEHOLDER_PATTERN))
    .map((match) => match[1])
    .filter((key): key is string => typeof key === "string");
  const uniqueTemplatePlaceholders = new Set(templatePlaceholders);

  const missingPlaceholders = Object.keys(values)
    .filter((key) => !uniqueTemplatePlaceholders.has(key))
    .map((key) => `{{${key}}}`);
  if (missingPlaceholders.length > 0) {
    throw new Error(`template is missing placeholders: ${missingPlaceholders.join(", ")}`);
  }

  const unresolvedPlaceholders = Array.from(uniqueTemplatePlaceholders)
    .filter((key) => !Object.hasOwn(values, key))
    .map((key) => `{{${key}}}`);
  if (unresolvedPlaceholders.length > 0) {
    throw new Error(`template has unresolved placeholders: ${unresolvedPlaceholders.join(", ")}`);
  }

  return template.replace(TEMPLATE_PLACEHOLDER_PATTERN, (_match, key: string) => values[key] ?? "");
}

const SUBAGENT_PREFIX_PROMPT = loadStaticPrompt("subagent-prefix").trim();

function renderAgentChain(sessionIds: string[]): string {
  const selfIndex = sessionIds.length - 1;
  return sessionIds
    .map((sessionId, index) => {
      const roles = [
        ...(index === 0 ? ["main agent"] : []),
        ...(index === selfIndex - 1 ? ["your parent"] : []),
        ...(index === selfIndex ? ["you"] : []),
      ];
      return roles.length > 0 ? `${sessionId} (${roles.join(", ")})` : sessionId;
    })
    .join(" → ");
}

export function renderSubagentPrefixPrompt(args: { sessionIds: string[] }): string {
  if (args.sessionIds.length < 2) {
    throw new Error("subagent session chain must include the main agent and the subagent");
  }
  return interpolateTemplate(SUBAGENT_PREFIX_PROMPT, {
    agent_chain: renderAgentChain(args.sessionIds),
  });
}
