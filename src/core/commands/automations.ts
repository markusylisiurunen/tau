import type { AutomationCommand } from "../../protocol/automations.js";
import type { TauSdkSession } from "../../sdk/types.js";
export async function automationCommand(
  session: Pick<TauSdkSession, "automations">,
  args: string[],
): Promise<string> {
  const [action, id] = args;
  const usage = "usage: /automations [enable NAME | disable ID | run ID]";
  let command: AutomationCommand;
  if (!action) command = { action: "list" };
  else if (args.length !== 2 || !id) return usage;
  else if (action === "enable") command = { action, options: { name: id } };
  else if (action === "disable" || action === "run") command = { action, id };
  else return usage;
  const results = await session.automations(command);
  return (
    results
      .map((item) => {
        const status = item.running ? "running" : item.enabled ? "enabled" : "disabled";
        const next = item.nextRun ? ` · next ${new Date(item.nextRun).toISOString()}` : "";
        return `${item.id} · ${status} · ${item.execution.type}${next}${item.error ? " · last run failed" : ""}`;
      })
      .join("\n") || "no automations available."
  );
}
