import { added, watch } from "./lib/github.js";
import {
  connection,
  discussion,
  reportComments,
  number,
} from "./lib/discussion.js";

const reviews = connection(
  "reviews",
  "id url state author { login } commit { oid }",
);
const inlineComments = connection("comments", "id url state author { login }");
const threads = connection(
  "reviewThreads",
  `__typename id isResolved path ${inlineComments.query}`,
);
const contexts = connection(
  "contexts",
  `
  ... on CheckRun { id name conclusion detailsUrl }
  ... on StatusContext { id context state targetUrl }
`,
);

async function snapshot() {
  const pr = await discussion(
    "pullRequest",
    `
    isDraft headRefName headRefOid mergeable
    ${reviews.query}
    ${threads.query}
    statusCheckRollup { __typename id state ${contexts.query} }
  `,
  );
  pr.reviews = (await reviews.read(pr)).filter(
    (review) => review.state !== "PENDING",
  );
  pr.reviewThreads = await threads.read(pr);
  for (const thread of pr.reviewThreads)
    thread.comments = (await inlineComments.read(thread)).filter(
      (comment) => comment.state === "SUBMITTED",
    );
  pr.reviewThreads = pr.reviewThreads.filter(
    (thread) => thread.comments.length,
  );
  const checks = pr.statusCheckRollup
    ? await contexts.read(pr.statusCheckRollup)
    : [];
  pr.failures = checks.filter((check) =>
    [
      "FAILURE",
      "ERROR",
      "TIMED_OUT",
      "CANCELLED",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
    ].includes(check.conclusion ?? check.state),
  );
  return pr;
}

await watch({ pr: number }, async (previous, report) => {
  const pr = await snapshot();
  const url = pr.url;
  const commit = pr.headRefOid;
  if (previous) {
    reportComments(report, pr.comments, previous.comments);
    for (const review of added(pr.reviews, previous.reviews)) {
      const author = review.author?.login;
      report(`${author ?? "A deleted user"} submitted a review`, {
        author,
        state: review.state.toLowerCase(),
        commit: review.commit?.oid,
        url: review.url,
      });
    }
    const oldThreads = new Map(
      previous.reviewThreads.map((thread) => [thread.id, thread]),
    );
    for (const thread of pr.reviewThreads) {
      const old = oldThreads.get(thread.id);
      reportComments(report, thread.comments, old?.comments ?? [], thread.path);
      if (old && old.isResolved !== thread.isResolved)
        report(thread.isResolved ? "Thread resolved" : "Thread reopened", {
          path: thread.path,
          url: thread.comments[0]?.url ?? url,
        });
    }
    const pushed = commit !== previous.headRefOid;
    if (pushed)
      report("PR head changed", {
        branch: pr.headRefName,
        commit,
        url: `${url}/commits/${commit}`,
      });
    if (pr.isDraft !== previous.isDraft)
      report(pr.isDraft ? "Converted to draft" : "Ready for review", {
        draft: pr.isDraft,
        url,
      });
    if (pr.mergeable === "UNKNOWN") pr.mergeable = previous.mergeable;
    if (previous.mergeable !== "UNKNOWN" && pr.mergeable !== previous.mergeable)
      report(
        pr.mergeable === "CONFLICTING"
          ? "Merge conflicts appeared"
          : "Merge conflicts cleared",
        { commit, url },
      );
    for (const check of added(pr.failures, previous.failures)) {
      const conclusion = (check.conclusion ?? check.state).toLowerCase();
      const title =
        {
          cancelled: "A check was cancelled",
          timed_out: "A check timed out",
          action_required: "A check requires action",
          stale: "A check became stale",
        }[conclusion] ?? "A check failed";
      report(title, {
        commit,
        check: check.name ?? check.context,
        conclusion,
        url: check.detailsUrl || check.targetUrl || url,
      });
    }
    if (
      pr.statusCheckRollup?.state === "SUCCESS" &&
      !pr.failures.length &&
      (pushed || previous.statusCheckRollup?.state !== "SUCCESS")
    )
      report("All checks passed", { commit, url: `${url}/checks` });
  }
  const done = pr.state !== "OPEN";
  if (done) report(pr.state === "MERGED" ? "PR merged" : "PR closed", { url });
  return { state: pr, done };
});
