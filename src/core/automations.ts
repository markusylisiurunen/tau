import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Cron } from "croner";
import { MAX_SOURCE_BYTES } from "../code_mode/compiler.js";
import type { CodeModeOutput } from "../code_mode/output.js";
import { executeCodeModeProgram, type TauCodeModePackage } from "../code_mode/runtime.js";
import {
  type Activation,
  type AutomationInstance,
  type AutomationStatus,
  automationId,
  type Initiator,
  MAX_AUTOMATION_DIAGNOSTIC_LENGTH,
  manifestSchema,
} from "../protocol/automations.js";
import type { NotificationInbox } from "./agent/notification_inbox.js";
import { AutomationRuns } from "./automation_runs.js";
import { configLevels } from "./config/paths.js";
import { codeProgramOptions } from "./tools/code_mode.js";
import { loadCodeProgram } from "./tools/code_modules.js";
import {
  isToolExecutionBackendError,
  normalizeToolExecutionBackendError,
  type ToolExecutionBackend,
} from "./tools/execution_backend.js";

const MAX_ACTIVE_AUTOMATIONS = 64;
const MAX_ACTIVATION_BYTES = 64 * 1024 * 1024;

export class AutomationError extends Error {}

type Execution = AutomationInstance["execution"];
type Definition = {
  name: string;
  description?: string;
  execution: Execution;
  source: { code: string } | { file: string };
  input?: Activation["input"];
};
type StoppedFailure = { instanceId: string; runId: string; error: string };
type Publish = (instances: AutomationInstance[], failure?: StoppedFailure) => Promise<void>;
type Instance = {
  definition: Definition;
  bytes: number;
  status: AutomationInstance;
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
      try {
        const cron = new Cron(execution.expression, { timezone: execution.timezone, paused: true });
        const next = (now: number) => cron.nextRun(new Date(now))?.getTime();
        // Croner validates the time zone only when calculating a date.
        return { first: next(start), next };
      } catch (error) {
        throw new AutomationError(
          `invalid cron schedule: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    case "interval": {
      const unit = execution.every.slice(-1);
      const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
      const ms = Number(execution.every.slice(0, -1)) * units[unit]!;
      if (!Number.isSafeInteger(ms) || Number.isNaN(new Date(start + ms).getTime()))
        throw new AutomationError("invalid interval");
      return {
        first: start,
        next: (now: number) => start + (Math.floor((now - start) / ms) + 1) * ms,
      };
    }
    case "once":
      return { first: Date.parse(execution.at), next: () => undefined };
    case "continuous":
      return { first: start, next: () => undefined };
  }
}

export class Automations {
  readonly runs = new AutomationRuns();
  private readonly instances = new Map<string, Instance>();
  private closed = false;
  private publish?: Publish;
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

  bind(publish: Publish) {
    this.publish = publish;
  }

  get activeCount() {
    return this.instances.size;
  }

  private async changed(failure?: StoppedFailure) {
    return this.publish?.(
      structuredClone([...this.instances.values()].map((i) => i.status)),
      failure,
    );
  }

  private async discover(signal?: AbortSignal) {
    const { home, cwd, backend } = this.options;
    const paths = new Map<string, string[]>();
    for (const level of configLevels(home, cwd)) {
      signal?.throwIfAborted();
      const dir = join(level.configDir, "automations");
      try {
        const { entries } = await backend.listDir(dir);
        for (const entry of entries)
          if ((entry.isDirectory || entry.isSymlink) && automationId.safeParse(entry.name).success)
            paths.set(entry.name, [join(dir, entry.name), ...(paths.get(entry.name) ?? [])]);
      } catch (error) {
        if (!isToolExecutionBackendError(normalizeToolExecutionBackendError(error), "not-found"))
          throw error;
      }
    }
    return paths;
  }

  private async manifest(paths: string[], signal?: AbortSignal) {
    for (const path of paths) {
      signal?.throwIfAborted();
      const file = join(path, "automation.json");
      try {
        const { content } = await this.options.backend.readFileBinary(file, {
          maxBytes: 64 * 1024,
        });
        const spec = manifestSchema.parse(JSON.parse(content.toString("utf8")));
        schedule(spec.execution, Date.now());
        return { path, spec };
      } catch (error) {
        if (isToolExecutionBackendError(normalizeToolExecutionBackendError(error), "not-found"))
          continue;
        throw new AutomationError(
          `cannot load ${file}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    return undefined;
  }

  private async resolve(input: Activation, signal?: AbortSignal): Promise<Definition> {
    if ("file" in input || "code" in input)
      return {
        name: input.id,
        source:
          "file" in input ? { file: resolve(this.options.cwd, input.file) } : { code: input.code },
        execution: input.execution,
        input: input.input,
      };
    const paths =
      "path" in input
        ? [resolve(this.options.cwd, input.path)]
        : ((await this.discover(signal)).get(input.name) ?? []);
    const manifest = await this.manifest(paths, signal);
    if (!manifest)
      throw new AutomationError(
        `no automation definition found for ${"path" in input ? input.path : input.name}`,
      );
    const { path, spec } = manifest;
    return {
      name: "name" in input ? input.name : input.id,
      description: spec.description,
      source: { file: join(path, "index.js") },
      execution: input.execution ?? spec.execution,
      input: input.input,
    };
  }

  private assertOpen(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Session closed");
  }

  async list(signal?: AbortSignal): Promise<AutomationStatus[]> {
    this.assertOpen(signal);
    const results: AutomationStatus[] = [];
    for (const [name, paths] of await this.discover(signal)) {
      try {
        const manifest = await this.manifest(paths, signal);
        if (manifest)
          results.push({ name, id: name, ...manifest.spec, enabled: false, running: false });
      } catch (error) {
        signal?.throwIfAborted();
        results.push({
          name,
          id: name,
          enabled: false,
          running: false,
          diagnostic: (error instanceof Error ? error.message : String(error)).slice(
            0,
            MAX_AUTOMATION_DIAGNOSTIC_LENGTH,
          ),
        });
      }
    }
    const live = [...this.instances.values()].map((i) => i.status);
    return structuredClone([...live, ...results.filter((item) => !this.instances.has(item.id))]);
  }

  private instance(id: string) {
    this.assertOpen();
    const instance = this.instances.get(id);
    if (!instance) throw new AutomationError(`unknown instance: ${id}`);
    return instance;
  }

  inspect(id: string): AutomationInstance {
    return structuredClone(this.instance(id).status);
  }

  async disable(id: string, by: Initiator): Promise<AutomationInstance> {
    const instance = this.instance(id);
    instance.status.enabled = false;
    delete instance.status.nextRun;
    this.disarm(instance);
    instance.controller?.abort();
    // An automation may turn itself off from inside a pending bridge call.
    if (!instance.status.running) {
      this.instances.delete(id);
      await this.changed();
    } else if (by !== "automation") await instance.done;
    return structuredClone(instance.status);
  }

  async run(id: string, by: Initiator, signal?: AbortSignal): Promise<AutomationInstance> {
    this.assertOpen(signal);
    const instance = this.instances.get(id);
    if (!instance) return this.activate({ name: id }, by, true, signal);
    if (instance.status.running) throw new AutomationError("automation already running");
    await this.launch(instance);
    return structuredClone(instance.status);
  }

  async enable(
    options: Activation,
    by: Initiator,
    signal?: AbortSignal,
  ): Promise<AutomationInstance> {
    this.assertOpen(signal);
    return this.activate(options, by, false, signal);
  }

  private async activate(
    options: Activation,
    by: Initiator,
    manual: boolean,
    signal?: AbortSignal,
  ) {
    const definition = await this.resolve(options, signal);
    this.assertOpen(signal);
    const id = "name" in options ? (options.id ?? options.name) : options.id;
    const old = this.instances.get(id);
    if (old) {
      if (!manual && old.status.enabled && isDeepStrictEqual(old.definition, definition))
        return structuredClone(old.status);
      throw new AutomationError(`automation ${id} is already active`);
    }
    if (this.instances.size >= MAX_ACTIVE_AUTOMATIONS)
      throw new AutomationError(`active automation limit reached (${MAX_ACTIVE_AUTOMATIONS})`);
    const { name, description, execution, source, input } = definition;
    const sourceBytes = "code" in source ? Buffer.byteLength(source.code) : 0;
    if (sourceBytes > MAX_SOURCE_BYTES) throw new AutomationError("inline program exceeds 8 MiB");
    const bytes =
      sourceBytes + (input === undefined ? 0 : Buffer.byteLength(JSON.stringify(input)));
    let total = bytes;
    for (const active of this.instances.values()) total += active.bytes;
    if (total > MAX_ACTIVATION_BYTES)
      throw new AutomationError("active automation code and inputs exceed 64 MiB");
    const now = Date.now();
    const { first, next } = schedule(execution, now);
    const status: AutomationInstance = {
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      execution,
      startedBy: by,
      enabled: !manual,
      running: false,
    };
    const instance: Instance = { status, definition, bytes, next };
    if (!manual && (first === undefined || (execution.type === "once" && first <= now)))
      throw new AutomationError("schedule has no future runs");
    this.instances.set(id, instance);
    if (manual || first === now) await this.launch(instance, manual ? undefined : first);
    else {
      status.nextRun = first;
      try {
        await this.changed();
        this.arm(instance);
      } catch (error) {
        if (this.instances.get(id) === instance) this.instances.delete(id);
        throw error;
      }
    }
    return structuredClone(status);
  }

  private arm(instance: Instance) {
    const { status } = instance;
    this.disarm(instance);
    if (
      this.instances.get(status.id) !== instance ||
      !status.enabled ||
      status.running ||
      status.nextRun === undefined
    )
      return;
    const at = status.nextRun;
    const timer = setTimeout(
      () => {
        if (instance.timer !== timer) return;
        if (Date.now() < at) {
          this.arm(instance);
          return;
        }
        this.launch(instance, at);
      },
      Math.min(Math.max(0, at - Date.now()), 2147483647),
    );
    instance.timer = timer;
  }

  private disarm(instance: Instance) {
    clearTimeout(instance.timer);
    delete instance.timer;
  }

  private launch(instance: Instance, scheduledAt?: number) {
    this.disarm(instance);
    const { status } = instance;
    const controller = new AbortController();
    instance.controller = controller;
    status.running = true;
    status.lastRun = Date.now();
    delete status.error;
    const run = this.runs.start(status.id, status.lastRun);
    status.runId = run.id;
    if (scheduledAt !== undefined) {
      const next = instance.next(status.lastRun);
      if (next === undefined) delete status.nextRun;
      else status.nextRun = next;
    }
    const started = this.changed();
    instance.done = started
      .then(() =>
        this.execute(instance, run.id, run.capture, controller.signal, scheduledAt).catch(
          (error) => {
            if (!controller.signal.aborted)
              run.capture.appendText(`\n${error instanceof Error ? error.message : String(error)}`);
            return "failed" as const;
          },
        ),
      )
      .then(async (result) => {
        const outcome = controller.signal.aborted ? "cancelled" : result;
        const output = this.runs.finish(run.id, outcome);
        // A sliced string can keep a large log alive after its run leaves history.
        if (outcome === "failed")
          status.error =
            Buffer.from(output.slice(-MAX_AUTOMATION_DIAGNOSTIC_LENGTH)).toString() ||
            "Automation failed";
        status.running = false;
        // Advance past slots missed during execution without queuing overlapping runs.
        if (status.nextRun !== undefined && status.nextRun <= Date.now())
          status.nextRun = instance.next(Date.now());
        if (status.nextRun === undefined) {
          delete status.nextRun;
          status.enabled = false;
          this.instances.delete(status.id);
        }
        if (status.error && !this.closed) {
          const recovery = status.enabled
            ? "The next run is scheduled normally."
            : `Stopped. Only restart if this was your own task and you have corrected the cause. Do not retry blindly or restart a user-enabled automation without permission.`;
          this.options.inbox?.add(
            `Automation ${status.id} failed`,
            `Run ${run.id}. Enabled by ${status.startedBy}. ${recovery}\n${status.error}`,
          );
        }
        this.arm(instance);
        await this.changed(
          status.error && !status.enabled
            ? { instanceId: status.id, runId: run.id, error: status.error }
            : undefined,
        );
      })
      .catch((error) => {
        // If the host can no longer publish state, do not keep executing unseen.
        if (status.running) {
          this.runs.finish(run.id, "cancelled");
          status.running = false;
        }
        this.disarm(instance);
        if (this.instances.get(status.id) === instance) this.instances.delete(status.id);
        status.enabled = false;
        delete status.nextRun;
        status.error = (error instanceof Error ? error.message : String(error)).slice(
          0,
          MAX_AUTOMATION_DIAGNOSTIC_LENGTH,
        );
      });
    return started;
  }

  private async execute(
    instance: Instance,
    runId: string,
    capture: CodeModeOutput,
    signal: AbortSignal,
    scheduledAt?: number,
  ) {
    const { backend, cwd, home, sessionId } = this.options;
    const { definition, status } = instance;
    const program = await loadCodeProgram({ backend, cwd, source: definition.source, signal });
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
          ...(scheduledAt !== undefined
            ? { scheduledAt: new Date(scheduledAt).toISOString() }
            : {}),
        };
      },
    };
    let failed = false;
    try {
      const result = await executeCodeModeProgram(
        codeProgramOptions(
          backend,
          { program, packages: this.options.packages(run), input: definition.input },
          signal,
          null,
        ),
        capture,
      );
      failed = result.status === "failed";
    } finally {
      if (setup) {
        await setup;
        const cleanup = await backend.runNodeScript(
          `require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})`,
          [tempDir],
          { timeoutMs: 5000 },
        );
        if (cleanup.exitCode !== 0) {
          const detail = cleanup.stderr || "Could not clean automation temp directory";
          capture.appendText(`\n${detail}`);
          failed = true;
        }
      }
    }
    return failed ? ("failed" as const) : ("succeeded" as const);
  }

  async dispose() {
    this.closed = true;
    for (const instance of this.instances.values()) {
      this.disarm(instance);
      instance.status.enabled = false;
      delete instance.status.nextRun;
      if (!instance.status.running) this.instances.delete(instance.status.id);
      instance.controller?.abort();
    }
    await Promise.allSettled([...this.instances.values()].map((i) => i.done));
  }
}
