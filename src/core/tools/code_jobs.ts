import { randomUUID } from "node:crypto";
import { executeCodeModeProgram } from "../../code_mode/runtime.js";
import { truncateForTokens } from "../utils/truncate.js";
import { MAX_JOBS, waitForJobs } from "./background_jobs.js";
import { type CodeProgramRun, codeProgramOptions } from "./code_mode.js";
import type { ToolExecutionBackend } from "./execution_backend.js";
import { inspectJobs, JobOutput } from "./job_output.js";
import type { OutputSize } from "./tool_output.js";

const FINISHED_CAPTURE_BUDGET = 64 * 1024 * 1024;

type CodeJob = {
  id: string;
  source: string;
  cwd: string;
  status: "running" | "succeeded" | "failed" | "stopped";
  controller: AbortController;
  output: JobOutput;
  done: Promise<void>;
};

export class CodeJobRegistry {
  private readonly jobs = new Map<string, CodeJob>();
  private readonly pendingLogs = new Set<Promise<string | undefined>>();
  private trimming?: Promise<void>;
  private closed = false;

  start(options: {
    source: string;
    backend: ToolExecutionBackend;
    createRun(id: string): CodeProgramRun;
    onCompletion?(id: string, status: "succeeded" | "failed"): void;
  }): string {
    if (this.closed) throw new Error("Code jobs are closed.");
    if (this.jobs.size >= MAX_JOBS) {
      const oldest = [...this.jobs.values()].find((job) => job.status !== "running");
      if (!oldest)
        throw new Error(
          `Code job limit reached (${MAX_JOBS}). Stop a job before starting another.`,
        );
      this.jobs.delete(oldest.id);
    }
    const id = randomUUID();
    const run = options.createRun(id);
    const job: CodeJob = {
      id,
      source: truncateForTokens(options.source, { maxTokens: 128, strategy: "middle" }).content,
      cwd: truncateForTokens(run.program.cwd, { maxTokens: 128, strategy: "middle" }).content,
      status: "running",
      controller: new AbortController(),
      output: new JobOutput(options.backend, this.pendingLogs),
      done: Promise.resolve(),
    };
    this.jobs.set(job.id, job);
    job.done = (async () => {
      try {
        const result = await executeCodeModeProgram(
          codeProgramOptions(options.backend, run, job.controller.signal, null),
          job.output.capture,
        );
        job.status =
          result.status === "cancelled"
            ? "stopped"
            : result.status === "succeeded"
              ? "succeeded"
              : "failed";
      } catch (error) {
        job.output.capture.appendText(
          `${error instanceof Error ? error.stack || error.message : String(error)}\n`,
        );
        job.status = job.controller.signal.aborted ? "stopped" : "failed";
      }
      this.trimming ??= this.trimFinishedOutput();
      if (!job.controller.signal.aborted && job.status !== "stopped") {
        options.onCompletion?.(job.id, job.status);
      }
    })();
    return job.id;
  }

  private async trimFinishedOutput(): Promise<void> {
    // Coalesce simultaneous completions and spill only one capture at a time.
    await Promise.resolve();
    try {
      const attempted = new Set<JobOutput>();
      while (true) {
        const finished = [...this.jobs.values()].filter((job) => job.status !== "running");
        const bytes = finished.reduce((sum, job) => sum + job.output.capture.byteLength, 0);
        if (bytes <= FINISHED_CAPTURE_BUDGET) return;
        const oldest = finished.find(
          ({ output }) =>
            output.capture.byteLength > FINISHED_CAPTURE_BUDGET / MAX_JOBS &&
            !attempted.has(output),
        );
        if (!oldest) return;
        attempted.add(oldest.output);
        await oldest.output.spill();
      }
    } finally {
      this.trimming = undefined;
    }
  }

  private get(id: string): CodeJob {
    const job = this.jobs.get(id);
    if (!job)
      throw new Error(
        `Unknown code job '${id}' (jobs are not recovered after restart and older completed records may be evicted).`,
      );
    return job;
  }

  async inspect(
    ids = [...this.jobs.keys()],
    includeOutput = true,
    size: OutputSize = "standard",
    signal?: AbortSignal,
  ) {
    const records = [...new Set(ids)].map((id) => {
      const job = this.get(id);
      return {
        id,
        status: job.status,
        fields: [`source: ${JSON.stringify(job.source)}`, `cwd: ${JSON.stringify(job.cwd)}`],
        output: job.output,
      };
    });
    return inspectJobs("code", records, includeOutput, size, signal);
  }

  async stopJob(id: string): Promise<void> {
    const job = this.get(id);
    job.controller.abort();
    await job.done;
  }

  async waitJobs(ids: string[], timeout: number, signal: AbortSignal): Promise<boolean> {
    return waitForJobs(
      [...new Set(ids)].map((id) => this.get(id)),
      timeout,
      signal,
    );
  }

  get runningCount(): number {
    return [...this.jobs.values()].filter((job) => job.status === "running").length;
  }

  get pendingOutput(): boolean {
    return !!this.trimming || this.pendingLogs.size > 0;
  }

  get hasRunning(): boolean {
    return this.pendingOutput || this.runningCount > 0;
  }

  async waitForIdle(): Promise<void> {
    while (this.hasRunning)
      await Promise.all([
        this.trimming,
        ...this.pendingLogs,
        ...[...this.jobs.values()].map((job) => job.done),
      ]);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const running = [...this.jobs.values()].filter((job) => job.status === "running");
    for (const job of running) job.controller.abort();
    await this.waitForIdle();
  }
}
