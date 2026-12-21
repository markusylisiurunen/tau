import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { CodeModeOutput } from "../../code_mode/output.js";
import { SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES } from "../../protocol/session_protocol.js";
import type { ToolExecutionBackend } from "./execution_backend.js";
import { writeOutputFile } from "./output_file.js";
import { describeLog, type OutputSize, outputTokens } from "./tool_output.js";

type Preview = {
  content: Array<TextContent | ImageContent>;
  metadata: string[];
  truncated: boolean;
  log?: Promise<string | undefined>;
};

export class JobOutput {
  capture = new CodeModeOutput();
  private previews?: Record<OutputSize, Preview>;
  private log?: Promise<string | undefined>;

  constructor(
    private readonly backend: ToolExecutionBackend,
    private readonly pendingLogs: Set<Promise<string | undefined>>,
  ) {}

  async spill(): Promise<void> {
    const standard = this.project("standard", false);
    if (standard.log && !(await standard.log)) return;
    this.previews = { standard, extended: this.project("extended", false) };
    this.capture = new CodeModeOutput();
  }

  project(size: OutputSize, running: boolean): Preview {
    if (this.previews) return this.previews[size];
    const { text, projection, content } = this.capture.project(outputTokens(size));
    const metadata: string[] = [];
    if (this.capture.truncated) metadata.push("capture: truncated; earlier text was discarded");
    if (projection.truncated) {
      metadata.push(
        running ? "output: truncated; read the job again after it finishes" : "output: truncated",
      );
    }
    if (projection.truncated && !running && !this.log) {
      const log = writeOutputFile(this.backend, text).then((path) => {
        this.pendingLogs.delete(log);
        if (path) return describeLog(path, text, projection);
        this.log = undefined;
        return undefined;
      });
      this.pendingLogs.add(log);
      this.log = log;
    }
    return {
      content,
      metadata,
      truncated: projection.truncated || this.capture.truncated,
      log: projection.truncated ? this.log : undefined,
    };
  }
}

type JobRecord = {
  id: string;
  status: string;
  fields: string[];
  output: JobOutput;
};

export async function inspectJobs(
  label: string,
  records: JobRecord[],
  includeOutput: boolean,
  size: OutputSize,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const content: Array<TextContent | ImageContent> = [];
  let truncated = false;
  let images = 0;
  function append(text: string) {
    const last = content.at(-1);
    if (last?.type === "text") last.text += text;
    else content.push({ type: "text", text });
  }
  if (!records.length) append(`No ${label} jobs.`);
  // Snapshot live output with its status before waiting for any log writes.
  const live = records.map(({ status, output }) =>
    includeOutput && status === "running" ? output.project(size, true) : undefined,
  );
  for (const [index, { id, status, fields, output }] of records.entries()) {
    signal?.throwIfAborted();
    const body = includeOutput ? (live[index] ?? output.project(size, false)) : undefined;
    if (content.length) append("\n\n");
    const lines = [`id: ${id}`, `status: ${status}`, ...fields];
    if (body) {
      lines.push(...body.metadata);
      if (body.log) {
        const log = await waitForLog(body.log, signal);
        lines.push(`text_log: ${log ?? "unavailable"}`);
      }
      truncated ||= body.truncated;
      if (body.content.length) lines.push("", "--- output ---", "");
      else lines.push("output: none");
    }
    append(lines.join("\n"));
    for (const part of body?.content ?? []) {
      if (part.type === "text") append(part.text);
      else if (++images <= SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES) content.push(part);
    }
  }
  const omittedImages = Math.max(0, images - SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES);
  const text = content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("");
  return { text, content, truncated: truncated || omittedImages > 0, omittedImages };
}

// Cancelling one reader must not cancel a write shared with other readers.
async function waitForLog(log: Promise<string | undefined>, signal?: AbortSignal) {
  if (!signal) return log;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([log, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
