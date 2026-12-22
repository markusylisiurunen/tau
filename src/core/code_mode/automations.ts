import { z } from "zod";
import { activationSchema, automationId } from "../../protocol/automations.js";
import type { AutomationRun, Automations } from "../automations.js";
import { definePackage, method } from "./package.js";

export function createAutomationsPackage(registry: Automations, run?: AutomationRun) {
  const by = run ? "automation" : "agent";
  const instance = (action: "run" | "disable" | "inspect") =>
    method(
      z.tuple([automationId]),
      async ([id], { signal }) => (await registry.command({ action, id }, by, signal))[0],
    );
  return definePackage(
    "automations",
    "List, enable, run, inspect or disable session automations.",
    {
      list: method(z.tuple([]), (_, { signal }) =>
        registry.command({ action: "list" }, by, signal),
      ),
      listRuns: method(
        z.tuple([z.strictObject({ automation: automationId.optional() }).optional()]),
        ([options]) => registry.runs.list(options?.automation),
      ),
      readRun: method(z.tuple([z.string()]), ([id]) => registry.runs.read(id)),
      enable: method(
        z.tuple([
          z.union([automationId, activationSchema]),
          z.record(z.string(), z.unknown()).optional(),
        ]),
        async ([source, options], { signal }) => {
          if (typeof source !== "string" && options)
            throw new Error("Pass overrides with a name, or a single activation object.");
          const activation = activationSchema.parse(
            typeof source === "string" ? { ...options, name: source } : source,
          );
          return (await registry.command({ action: "enable", options: activation }, by, signal))[0];
        },
      ),
      run: instance("run"),
      disable: instance("disable"),
      inspect: instance("inspect"),
      context: method(z.tuple([]), () => {
        if (!run) throw new Error("Not running as an automation");
        return run.context();
      }),
    },
  );
}
