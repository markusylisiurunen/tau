import { randomUUID } from "node:crypto";
import { CodeModeOutput } from "../code_mode/output.js";
import type { AutomationRun, AutomationRunSummary } from "../protocol/automations.js";

const MAX_FINISHED_RUNS = 8192;
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

type Running = Extract<AutomationRunSummary, { status: "running" }>;
type Finished = Exclude<AutomationRunSummary, Running>;

export class AutomationRunNotFoundError extends Error {}

export class AutomationRuns {
  private readonly active = new Map<string, { summary: Running; capture: CodeModeOutput }>();
  private readonly history = new Map<
    string,
    { summary: Finished; output: string; bytes: number }
  >();
  private bytes = 0;

  start(instanceId: string, startedAt: number) {
    const summary: Running = { id: randomUUID(), instanceId, startedAt, status: "running" };
    const capture = new CodeModeOutput();
    this.active.set(summary.id, { summary, capture });
    return { id: summary.id, capture };
  }

  finish(id: string, status: Finished["status"]) {
    const run = this.active.get(id)!;
    this.active.delete(id);
    const summary = {
      ...run.summary,
      status,
      finishedAt: Date.now(),
      truncated: run.capture.truncated,
    };
    // Keep only the text, not the capture's chunk buffers or image slots.
    const output = run.capture.text;
    const bytes = Buffer.byteLength(output) + Buffer.byteLength(JSON.stringify(summary));
    this.history.set(id, { summary, output, bytes });
    this.bytes += bytes;
    while (this.history.size > MAX_FINISHED_RUNS || this.bytes > MAX_HISTORY_BYTES) {
      const oldest = this.history.values().next().value!;
      this.history.delete(oldest.summary.id);
      this.bytes -= oldest.bytes;
    }
    return output;
  }

  list(automation?: string): AutomationRunSummary[] {
    return [...this.history.values(), ...this.active.values()]
      .filter(({ summary }) => automation === undefined || summary.instanceId === automation)
      .map(({ summary }) => ({ ...summary }))
      .reverse();
  }

  read(id: string): AutomationRun {
    const current = this.active.get(id);
    if (current)
      return {
        ...current.summary,
        output: current.capture.text,
        truncated: current.capture.truncated,
      };
    const past = this.history.get(id);
    if (!past) throw new AutomationRunNotFoundError(`unknown automation run: ${id}`);
    return { ...past.summary, output: past.output };
  }
}
