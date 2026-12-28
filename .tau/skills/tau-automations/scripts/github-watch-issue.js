import { added, watch } from "./lib/github.js";
import {
  connection,
  discussion,
  reportComments,
  number,
} from "./lib/discussion.js";

const labels = connection("labels", "id name");
const assignees = connection("assignees", "id login");
const linkedPRs = connection(
  "closedByPullRequestsReferences",
  "id url",
  "includeClosedPrs:true",
);
const references = connection(
  "timelineItems",
  `
  ... on CrossReferencedEvent { id source { ... on Issue { url } ... on PullRequest { url } } }
`,
  "itemTypes:[CROSS_REFERENCED_EVENT]",
);

await watch({ issue: number }, async (previous, report) => {
  const issue = await discussion(
    "issue",
    `
    title body stateReason milestone { id title }
    ${labels.query} ${assignees.query} ${linkedPRs.query} ${references.query}
  `,
  );
  issue.labels = await labels.read(issue);
  issue.assignees = await assignees.read(issue);
  issue.linkedPRs = await linkedPRs.read(issue);
  issue.references = await references.read(issue);
  const url = issue.url;
  if (previous) {
    reportComments(report, issue.comments, previous.comments);
    if (issue.title !== previous.title)
      report("Title changed", { title: issue.title, url });
    if (issue.body !== previous.body) report("Description edited", { url });
    for (const label of added(issue.labels, previous.labels))
      report("Label added", { label: label.name, url });
    for (const label of added(previous.labels, issue.labels))
      report("Label removed", { label: label.name, url });
    for (const user of added(issue.assignees, previous.assignees))
      report("Assignee added", { assignee: user.login, url });
    for (const user of added(previous.assignees, issue.assignees))
      report("Assignee removed", { assignee: user.login, url });
    if (issue.milestone?.id !== previous.milestone?.id)
      report(issue.milestone ? "Milestone changed" : "Milestone removed", {
        milestone: issue.milestone?.title ?? previous.milestone?.title,
        url,
      });
    // A closing keyword can both link a PR and create a timeline mention.
    const linked = added(issue.linkedPRs, previous.linkedPRs);
    for (const pr of linked) report("PR linked", { url: pr.url });
    for (const event of added(issue.references, previous.references)) {
      if (!linked.some((pr) => pr.url === event.source.url))
        report("New reference", { url: event.source.url });
    }
  }
  const done = issue.state === "CLOSED";
  if (done)
    report("Issue closed", { reason: issue.stateReason?.toLowerCase(), url });
  return { state: issue, done };
});
