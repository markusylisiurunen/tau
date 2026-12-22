import type { AutomationStatus } from "../../protocol/automations.js";

export const automationActions = ["enable", "disable", "run"] as const;
export type AutomationAction = (typeof automationActions)[number];

export function automationChoices(items: AutomationStatus[], action: AutomationAction) {
  return items
    .filter((item) => {
      if (action === "run") return !item.running;
      const active = item.enabled || item.running;
      return action === "disable" ? active : !active;
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function automationSummary(item: AutomationStatus) {
  const status = item.running ? "running" : item.enabled ? "enabled" : "disabled";
  const next = item.nextRun ? ` · next ${new Date(item.nextRun).toISOString()}` : "";
  return `${item.id} · ${status} · ${item.execution.type}${next}${item.error ? " · last run failed" : ""}`;
}
