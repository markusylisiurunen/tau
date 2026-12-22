import type { AutomationInstance, AutomationStatus } from "../../protocol/automations.js";

export const automationActions = ["enable", "disable", "run"] as const;
export type AutomationAction = (typeof automationActions)[number];

function byId(a: AutomationStatus, b: AutomationStatus) {
  return a.id.localeCompare(b.id);
}

export function activeAutomations(items: AutomationStatus[]) {
  return items.filter((item) => "startedBy" in item).sort(byId);
}

export function automationChoices(items: AutomationStatus[], action: AutomationAction) {
  if (action === "disable") return activeAutomations(items);
  return items
    .filter((item) => "execution" in item)
    .filter((item) => (action === "run" ? !item.running : !("startedBy" in item)))
    .sort(byId);
}

export function automationSummary(item: AutomationInstance) {
  const status = item.running ? "running" : "enabled";
  const next = item.nextRun ? ` · next ${new Date(item.nextRun).toISOString()}` : "";
  return `${item.id} · ${status} · ${item.execution.type}${next}${item.error ? " · last run failed" : ""}`;
}
