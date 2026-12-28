import { input } from "@tau/core";
import {
  added,
  get,
  pages,
  positiveId,
  watch,
  workflowFields,
} from "./lib/github.js";

const runId = positiveId(input.runId);
const path = `actions/runs/${runId}`;
await watch({}, async (previous, report) => {
  const run = await get(
    path,
    "{id,name,path,head_branch,head_sha,status,conclusion,html_url}",
  );
  const done = run.status === "completed";
  let failed = [];
  if (!done || previous) {
    const jobs = await pages(
      `${path}/jobs?filter=latest`,
      ".jobs | map({id,name,conclusion,html_url})",
    );
    failed = jobs.filter((job) =>
      ["failure", "timed_out"].includes(job.conclusion),
    );
    if (previous) {
      for (const job of added(failed, previous.failed))
        report(
          job.conclusion === "timed_out" ? "A job timed out" : "A job failed",
          workflowFields(run, {
            job: job.name,
            conclusion: job.conclusion,
            url: job.html_url,
          }),
        );
    }
  }
  if (run.status === "waiting" && previous?.status !== "waiting")
    report("Workflow is waiting", workflowFields(run));
  if (done) {
    const title =
      {
        success: "Workflow succeeded",
        failure: "Workflow failed",
        cancelled: "Workflow was cancelled",
        timed_out: "Workflow timed out",
        skipped: "Workflow was skipped",
      }[run.conclusion] ?? "Workflow completed";
    report(title, workflowFields(run, { conclusion: run.conclusion }));
  }
  return { state: { status: run.status, failed }, done };
});
