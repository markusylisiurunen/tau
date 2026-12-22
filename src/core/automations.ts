import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Cron } from "croner";
import { runTauCodeMode, type TauCodeModePackage } from "../code_mode/runtime.js";
import {
  type Activation,
  type AutomationCommand,
  type AutomationStatus,
  automationId,
  manifestSchema,
} from "../protocol/automations.js";
import type { NotificationInbox } from "./agent/notification_inbox.js";
import { configLevels } from "./config/paths.js";
import { codeProgramOptions } from "./tools/code_mode.js";
import { loadCodeProgram } from "./tools/code_modules.js";
import {
  isToolExecutionBackendError,
  normalizeToolExecutionBackendError,
  type ToolExecutionBackend,
} from "./tools/execution_backend.js";

type Execution = AutomationStatus["execution"];
type Initiator = NonNullable<AutomationStatus["startedBy"]>;
type Definition = {
  name: string;
  description?: string;
  execution: Execution;
  source: { code: string } | { file: string };
  input?: Activation["input"];
};
type Instance = {
  options: Activation;
  definition: Definition;
  status: AutomationStatus;
  timer?: NodeJS.Timeout;
  controller?: AbortController;
  done?: Promise<void>;
  next: (now: number) => number | undefined;
};
export type AutomationRun = {
  instanceId: string;
  context: () => Promise<{
    name: string;
    instanceId: string;
    runId: string;
    stateDir: string;
    tempDir: string;
    scheduledAt?: string;
  }>;
};

function schedule(execution: Execution, start: number) {
  switch (execution.type) {
    case "cron": {
      const cron = new Cron(execution.expression, { timezone: execution.timezone, paused: true });
      return (now: number) => cron.nextRun(new Date(now))?.getTime();
    }
    case "interval": {
      const unit = execution.every.slice(-1);
      const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
      const ms = Number(execution.every.slice(0, -1)) * units[unit]!;
      if (!Number.isSafeInteger(ms) || Number.isNaN(new Date(start + ms).getTime()))
        throw new Error("Invalid interval");
      return (now: number) => start + (Math.floor((now - start) / ms) + 1) * ms;
    }
    default:
      return () => undefined;
  }
}

export class Automations {
  private readonly instances = new Map<string, Instance>();
  private closed = false;
  private publish?: (instances: AutomationStatus[]) => Promise<void>;
  constructor(
    private readonly options: {
      backend: ToolExecutionBackend;
      home: string;
      cwd: string;
      sessionId: string;
      inbox?: NotificationInbox;
      packages: (run: AutomationRun) => TauCodeModePackage[];
    },
  ) {}

  bind(publish: (instances: AutomationStatus[]) => Promise<void>) {
    this.publish = publish;
  }

  get active() {
    return [...this.instances.values()].some((i) => i.status.enabled || i.status.running);
  }

  private async changed() {
    return this.publish?.(structuredClone([...this.instances.values()].map((i) => i.status)));
  }

  private async discover() {
    const { home, cwd, backend } = this.options;
    const paths = new Map<string, string>();
    for (const level of configLevels(home, cwd)) {
      const dir = join(level.configDir, "automations");
      try {
        const { entries } = await backend.listDir(dir);
        for (const entry of entries)
          if ((entry.isDirectory || entry.isSymlink) && automationId.safeParse(entry.name).success)
            paths.set(entry.name, join(dir, entry.name));
      } catch (error) {
        if (!isToolExecutionBackendError(normalizeToolExecutionBackendError(error), "not-found"))
          throw error;
      }
    }
    return paths;
  }

  private async manifest(path: string) {
    const file = join(path, "automation.json");
    try {
      const { content } = await this.options.backend.readFile(file);
      return manifestSchema.parse(JSON.parse(content));
    } catch (error) {
      throw new Error(
        `Cannot load ${file}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  private async resolve(input: Activation): Promise<Definition> {
    if ("file" in input || "code" in input)
      return {
        name: input.id,
        source:
          "file" in input ? { file: resolve(this.options.cwd, input.file) } : { code: input.code },
        execution: input.execution,
        input: input.input,
      };
    const path =
      "path" in input
        ? resolve(this.options.cwd, input.path)
        : (await this.discover()).get(input.name);
    if (!path) throw new Error("Unknown automation");
    const spec = await this.manifest(path);
    return {
      name: "name" in input ? input.name : input.id,
      description: spec.description,
      source: { file: join(path, "index.js") },
      execution: input.execution ?? spec.execution,
      input: input.input,
    };
  }

  async command(command: AutomationCommand, by: Initiator): Promise<AutomationStatus[]> {
    if (this.closed) throw new Error("Session closed");
    if (command.action === "list") {
      const results: AutomationStatus[] = [];
      for (const [name, path] of await this.discover()) {
        if (this.instances.has(name)) continue;
        const spec = await this.manifest(path);
        results.push({ name, id: name, ...spec, enabled: false, running: false });
      }
      return structuredClone([...this.instances.values()].map((i) => i.status).concat(results));
    }
    if (command.action === "enable") {
      // A picker selects an instance by ID without exposing its code or input to the client.
      const options =
        "options" in command
          ? command.options
          : (this.instances.get(command.id)?.options ?? { name: command.id });
      return [await this.enable(options, by, false)];
    }
    const instance = this.instances.get(command.id);
    if (command.action === "run" && !instance)
      return [await this.enable({ name: command.id }, by, true)];
    if (!instance) throw new Error(`Unknown instance: ${command.id}`);
    if (command.action === "disable") {
      instance.status.enabled = false;
      delete instance.status.nextRun;
      clearTimeout(instance.timer);
      instance.controller?.abort();
      // An automation may turn itself off from inside a pending bridge call.
      if (instance.status.running && by !== "automation") await instance.done;
      else await this.changed();
    } else if (command.action === "run") {
      if (instance.status.running) throw new Error("Automation already running");
      await this.launch(instance, undefined, true);
    }
    return [structuredClone(instance.status)];
  }

  private async enable(options: Activation, by: Initiator, manual: boolean) {
    const definition = await this.resolve(options);
    const id = "name" in options ? (options.id ?? options.name) : options.id;
    if (this.closed) throw new Error("Session closed");
    const old = this.instances.get(id);
    if (old?.status.enabled || old?.status.running) {
      if (!manual && old.status.enabled && isDeepStrictEqual(old.definition, definition))
        return structuredClone(old.status);
      throw new Error(`Automation ${id} is already active`);
    }
    const { name, description, execution } = definition;
    const now = Date.now();
    const next = schedule(execution, now);
    const status: AutomationStatus = {
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      execution,
      startedBy: by,
      enabled: !manual,
      running: false,
    };
    const instance: Instance = { options, status, definition, next };
    const first =
      execution.type === "cron"
        ? next(now)
        : execution.type === "once"
          ? Date.parse(execution.at)
          : now;
    if (first === undefined && !manual) throw new Error("Schedule has no future runs");
    this.instances.set(id, instance);
    if (manual || first === now) await this.launch(instance, manual ? undefined : first, manual);
    else {
      status.nextRun = first;
      this.arm(instance);
      await this.changed();
    }
    return structuredClone(status);
  }

  private arm(instance: Instance) {
    const { status } = instance;
    if (!status.enabled || status.nextRun === undefined) return;
    const at = status.nextRun;
    instance.timer = setTimeout(
      () => {
        if (Date.now() < at) {
          this.arm(instance);
          return;
        }
        this.launch(instance, at, false);
      },
      Math.min(Math.max(0, at - Date.now()), 2147483647),
    );
  }

  private launch(instance: Instance, at: number | undefined, manual: boolean) {
    clearTimeout(instance.timer);
    const { status } = instance;
    const controller = new AbortController();
    instance.controller = controller;
    status.running = true;
    status.lastRun = Date.now();
    delete status.error;
    delete status.output;
    if (!manual) {
      const next = instance.next(status.lastRun);
      if (next === undefined) delete status.nextRun;
      else status.nextRun = next;
    }
    const started = this.changed();
    instance.done = started
      .then(() => this.execute(instance, controller.signal, at))
      .catch((error) => {
        if (!controller.signal.aborted)
          status.error = error instanceof Error ? error.message : String(error);
      })
      .finally(async () => {
        status.running = false;
        // Advance past slots missed during execution without queuing overlapping runs.
        if (status.nextRun !== undefined && status.nextRun <= Date.now())
          status.nextRun = instance.next(Date.now());
        if (status.nextRun === undefined) {
          delete status.nextRun;
          status.enabled = false;
        }
        if (status.error && !this.closed) {
          const recovery = status.enabled
            ? "The next run is scheduled normally."
            : `Stopped. Only restart if this was your own task and you have corrected the cause. Do not retry blindly or restart a user-enabled automation without permission.`;
          this.options.inbox?.add(
            `Automation ${status.id} failed`,
            `Enabled by ${status.startedBy}. ${recovery}\n${status.error}`,
          );
        }
        this.arm(instance);
        await this.changed();
      })
      .catch((error) => {
        // If the host can no longer publish state, do not keep executing unseen.
        clearTimeout(instance.timer);
        status.enabled = false;
        delete status.nextRun;
        status.error = error instanceof Error ? error.message : String(error);
      });
    return started;
  }

  private async execute(instance: Instance, signal: AbortSignal, at?: number) {
    const { backend, cwd, home, sessionId } = this.options;
    const { definition, status } = instance;
    const program = await loadCodeProgram({ backend, cwd, source: definition.source, signal });
    const runId = randomUUID();
    const stateDir = join(home, ".local", "state", "tau", "automations", sessionId, status.id);
    const tempDir = join(stateDir, "tmp", runId);
    let setup: Promise<void> | undefined;
    const run: AutomationRun = {
      instanceId: status.id,
      context: async () => {
        setup ??= backend
          .runNodeScript(
            `require('node:fs').mkdirSync(process.argv[1],{recursive:true,mode:0o700})`,
            [tempDir],
            { timeoutMs: 5000 },
          )
          .then((result) => {
            if (result.exitCode !== 0) throw new Error(result.stderr);
          });
        await setup;
        return {
          instanceId: status.id,
          name: definition.name,
          runId,
          stateDir,
          tempDir,
          ...(at !== undefined ? { scheduledAt: new Date(at).toISOString() } : {}),
        };
      },
    };
    try {
      const result = await runTauCodeMode({
        ...codeProgramOptions(
          backend,
          { program, packages: this.options.packages(run), input: definition.input },
          signal,
          null,
        ),
        automation: true,
      });
      const output = result.result.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n")
        .slice(-4096);
      if (result.status === "failed") throw new Error(output);
      status.output = output;
    } finally {
      if (setup) {
        await setup;
        const cleanup = await backend.runNodeScript(
          `require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})`,
          [tempDir],
          { timeoutMs: 5000 },
        );
        if (cleanup.exitCode !== 0)
          status.error = cleanup.stderr || "Could not clean automation temp directory";
      }
    }
  }

  async dispose() {
    this.closed = true;
    for (const instance of this.instances.values()) {
      clearTimeout(instance.timer);
      instance.status.enabled = false;
      instance.controller?.abort();
    }
    await Promise.allSettled([...this.instances.values()].map((i) => i.done));
  }
}
