import { z } from "zod";
import { activationSchema, automationId } from "../../protocol/automations.js";
import type { AutomationRun, Automations } from "../automations.js";
import { definePackage, method } from "./package.js";

export function createAutomationsPackage(registry: Automations, run?: AutomationRun) {
  const by = run ? "automation" : "agent";
  return definePackage(
    "automations",
    "List, enable, run, inspect or disable session automations.",
    {
      list: method(z.tuple([]), (_, { signal }) => registry.list(signal)),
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
          return registry.enable(activation, by, signal);
        },
      ),
      run: method(z.tuple([automationId]), ([id], { signal }) => registry.run(id, by, signal)),
      disable: method(z.tuple([automationId]), ([id]) => registry.disable(id, by)),
      inspect: method(z.tuple([automationId]), ([id]) => registry.inspect(id)),
      context: method(z.tuple([]), () => {
        if (!run) throw new Error("Not running as an automation");
        return run.context();
      }),
    },
  );
}
