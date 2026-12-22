import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { codeModeError } from "../../code_mode/errors.js";
import { truncateForTokens } from "../utils/truncate.js";
import { MAX_JOBS, waitForJobs } from "./background_jobs.js";
import {
  type BashExecutionResult,
  MAX_COMMAND_CAPTURE_BYTES,
  type ToolExecutionBackend,
} from "./execution_backend.js";
import { inspectJobs, JobOutput } from "./job_output.js";
import type { OutputSize } from "./tool_output.js";

interface BashJob {
  id: string;
  command: string;
  cwd: string;
  log: JobOutput;
  controller: AbortController;
  done: Promise<void>;
  state:
    | { status: "running" }
    | {
        status: "finished";
        result: Pick<BashExecutionResult, "exitCode" | "aborted" | "closeSignal">;
      }
    | { status: "failed"; error: string };
}

export class BashJobRegistry {
  private readonly jobs = new Map<string, BashJob>();
  private readonly pendingLogs = new Set<Promise<string | undefined>>();
  private closed = false;

  async start(
    backend: ToolExecutionBackend,
    command: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    if (this.closed) throw new Error("Bash jobs are closed.");
    if (this.jobs.size >= MAX_JOBS) {
      const oldest = [...this.jobs.values()].find((job) => job.state.status !== "running");
      if (!oldest)
        throw new Error(
          `Bash job limit reached (${MAX_JOBS}). Stop a job before starting another.`,
        );
      this.jobs.delete(oldest.id);
    }
    let started!: () => void;
    const launched = new Promise<void>((resolve) => {
      started = resolve;
    });
    const job: BashJob = {
      id: randomUUID(),
      command: truncateForTokens(command, { maxTokens: 128, strategy: "middle" }).content,
      cwd: truncateForTokens(cwd, { maxTokens: 128, strategy: "middle" }).content,
      log: new JobOutput(backend, this.pendingLogs),
      controller: new AbortController(),
      done: Promise.resolve(),
      state: { status: "running" },
    };
    this.jobs.set(job.id, job);
    const abortLaunch = () => job.controller.abort();
    signal.addEventListener("abort", abortLaunch, { once: true });
    const decoder = new StringDecoder("utf8");
    job.done = (async () => {
      try {
        const result = await backend.runBash(command, {
          cwd,
          signal: job.controller.signal,
          maxCaptureBytes: MAX_COMMAND_CAPTURE_BYTES,
          onStarted: started,
          onOutput: (chunk) => {
            const text = decoder.write(chunk);
            job.log.capture.appendText(text);
          },
        });
        const tail = decoder.end();
        job.log.capture.appendText(tail);
        job.log.capture.truncated ||= result.truncated;
        const { exitCode, aborted, closeSignal } = result;
        job.state = { status: "finished", result: { exitCode, aborted, closeSignal } };
      } catch (error) {
        job.log.capture.appendText(`\n${error instanceof Error ? error.message : String(error)}`);
        job.state = {
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();
    try {
      await Promise.race([launched, job.done]);
      signal.throwIfAborted();
      if (job.state.status === "failed") throw new Error(job.state.error);
      return job.id;
    } finally {
      signal.removeEventListener("abort", abortLaunch);
    }
  }

  private get(id: string): BashJob {
    const job = this.jobs.get(id);
    if (!job)
      throw new Error(
        `Unknown Bash job '${id}' (jobs are not recovered after restart and older completed records may be evicted).`,
      );
    return job;
  }

  read(ids: string[] = [...this.jobs.keys()], includeOutput = true) {
    return ids.map((id) => {
      const job = this.get(id);
      const state = job.state;
      return {
        id: job.id,
        command: job.command,
        workingDirectory: job.cwd,
        ...(includeOutput ? { output: job.log.capture.text } : {}),
        truncated: job.log.capture.truncated,
        status:
          state.status === "finished"
            ? state.result.aborted
              ? "stopped"
              : state.result.exitCode === 0
                ? "succeeded"
                : "failed"
            : state.status,
        ...(state.status === "finished" ? state.result : {}),
        ...(includeOutput && state.status === "failed" ? { error: state.error } : {}),
      };
    });
  }

  async inspect(
    ids = [...this.jobs.keys()],
    includeOutput = true,
    size: OutputSize = "standard",
    signal?: AbortSignal,
  ) {
    const records = this.read([...new Set(ids)], false).map((state) => {
      const fields = [
        `command: ${JSON.stringify(state.command)}`,
        `cwd: ${JSON.stringify(state.workingDirectory)}`,
      ];
      if ("exitCode" in state) fields.push(`exit_code: ${state.exitCode ?? "null"}`);
      if ("closeSignal" in state && state.closeSignal) fields.push(`signal: ${state.closeSignal}`);
      return { id: state.id, status: state.status, fields, output: this.get(state.id).log };
    });
    return inspectJobs("Bash", records, includeOutput, size, signal);
  }

  async stopJob(id: string): Promise<void> {
    const job = this.get(id);
    job.controller.abort();
    await job.done;
    if (job.state.status === "failed") throw new Error(job.state.error);
  }

  async waitJobs(ids: string[], timeout: number, signal: AbortSignal): Promise<boolean> {
    return waitForJobs(
      [...new Set(ids)].map((id) => this.get(id)),
      timeout,
      signal,
    );
  }

  async waitForFinished(ids: string[], timeout: number, signal: AbortSignal) {
    const timedOut = await this.waitJobs(ids, timeout, signal);
    if (timedOut)
      throw codeModeError("wait_timeout", "No Bash job finished before the wait timed out");
    // Pick by state first, because reading a job builds its whole retained output.
    const id = ids.find((jobId) => this.get(jobId).state.status !== "running");
    if (!id) throw new Error("No finished Bash job found");
    return this.read([id])[0];
  }

  get runningCount(): number {
    return [...this.jobs.values()].filter((job) => job.state.status === "running").length;
  }

  get pendingOutput(): boolean {
    return this.pendingLogs.size > 0;
  }

  get hasRunning(): boolean {
    return this.pendingOutput || this.runningCount > 0;
  }

  async waitForIdle(): Promise<void> {
    while (this.hasRunning) {
      await Promise.all([...this.pendingLogs, ...[...this.jobs.values()].map((job) => job.done)]);
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const running = [...this.jobs.values()].filter((job) => job.state.status === "running");
    for (const job of running) job.controller.abort();
    await this.waitForIdle();
    const errors = running.flatMap((job) =>
      job.state.status === "failed" ? [new Error(job.state.error)] : [],
    );
    if (errors.length) throw new AggregateError(errors, "failed to stop Bash jobs");
  }
}
