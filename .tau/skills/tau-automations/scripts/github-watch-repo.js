import { input } from "@tau/core";
import {
  added,
  get,
  pages,
  repo,
  watch,
  onBranch,
  workflowFields,
} from "./lib/github.js";

const supported = ["commits", "workflows", "issues", "prs", "releases", "tags"];
if (
  !Array.isArray(input.events) ||
  !input.events.length ||
  input.events.some((event) => !supported.includes(event))
)
  throw new Error(`Select events from ${supported.join(", ")}`);
const events = new Set(input.events);
const url = `https://github.com/${repo}`;
let branch = input.branch;
if (branch !== undefined && (typeof branch !== "string" || !branch.trim()))
  throw new Error("Expected a branch name");

// GitHub sorts issues by creation time. Keep every ID at the boundary because
// several issues and PRs can share the same creation second.
async function newIssues(previous) {
  const rows = [];
  for (let page = 1; ; page++) {
    const items = await get(
      `issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`,
      "map({id,number,title,author:.user.login,html_url,pull_request,draft,created_at})",
    );
    rows.push(...items);
    const cutoff = previous?.[0]?.created_at ?? rows[0]?.created_at;
    if (items.length < 100 || items.at(-1).created_at < cutoff) break;
  }
  const latest = rows.filter((item) => item.created_at === rows[0].created_at);
  const fresh = previous
    ? added(
        rows.filter(
          (item) =>
            !previous.length || item.created_at >= previous[0].created_at,
        ),
        previous,
      )
    : [];
  return { latest, fresh };
}

await watch({}, async (previous, report) => {
  const state = {};
  if (events.has("commits") || events.has("workflows")) {
    branch ??= (await get("", "{default_branch}")).default_branch;
  }
  if (events.has("commits")) {
    const head = await get(
      `branches/${encodeURIComponent(branch)}`,
      ".commit | {sha}",
    );
    state.sha = head.sha;
    if (previous && state.sha !== previous.sha) {
      const range = `${previous.sha}...${state.sha}`;
      const commits = await pages(
        `compare/${range}`,
        '.commits | map({sha,html_url,message:.commit.message | split("\\n")[0]})',
      );
      for (const commit of commits)
        report(onBranch("New commit", branch), {
          branch,
          commit: commit.sha,
          subject: commit.message,
          url: commit.html_url,
        });
      if (!commits.length)
        report(onBranch("Branch head changed", branch), {
          branch,
          commit: state.sha,
          url: `${url}/compare/${range}`,
        });
    }
  }
  if (events.has("workflows")) {
    // A run can appear in the API after its creation time. Overlap polls by
    // five minutes and remember runs even if they disappear from one response.
    state.since =
      new Date(Date.now() - 5 * 60_000).toISOString().split(".")[0] + "Z";
    const since = previous?.since ?? state.since;
    const created = encodeURIComponent(`>=${since}`);
    const runs = await pages(
      `actions/runs?branch=${encodeURIComponent(branch)}&created=${created}`,
      'if .total_count > 1000 then error("GitHub limits filtered run searches to 1000 results") else .workflow_runs | map({id,name,path,head_branch,head_sha,html_url,created_at}) end',
    );
    const known = previous
      ? previous.runs.filter((run) => run.created_at >= since)
      : [];
    const fresh = added(runs, known);
    state.runs = [...known, ...fresh].map(({ id, created_at }) => ({
      id,
      created_at,
    }));
    if (previous)
      for (const run of fresh)
        report(
          onBranch("Workflow started", run.head_branch),
          workflowFields(run),
        );
  }
  if (events.has("issues") || events.has("prs")) {
    const items = await newIssues(previous?.items);
    state.items = items.latest;
    for (const item of items.fresh) {
      if (!events.has(item.pull_request ? "prs" : "issues")) continue;
      const kind = item.pull_request ? "PR" : "Issue";
      report(`${kind} #${item.number} opened`, {
        [item.pull_request ? "pr" : "issue"]: item.number,
        title: item.title,
        author: item.author,
        draft: item.draft,
        url: item.html_url,
      });
    }
  }
  if (events.has("releases")) {
    const releases = await pages(
      "releases",
      "map({id,draft,tag_name,html_url})",
    );
    state.releases = releases.filter((release) => !release.draft);
    if (previous)
      for (const release of added(state.releases, previous.releases))
        report("Release published", {
          tag: release.tag_name,
          url: release.html_url,
        });
  }
  if (events.has("tags")) {
    state.tags = await pages("tags", "map({id:.name})");
    if (previous)
      for (const tag of added(state.tags, previous.tags))
        report("New tag", {
          tag: tag.id,
          url: `${url}/tree/${encodeURIComponent(tag.id)}`,
        });
  }
  return { state };
});
