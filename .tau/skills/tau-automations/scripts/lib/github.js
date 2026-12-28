import { text } from "@tau/bash";
import { input, printText, sleep } from "@tau/core";
import { notify } from "@tau/notifications";

export const { repo } = input;
if (
  !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
  repo.split("/").some((part) => /^\.+$/.test(part))
)
  throw new Error("Expected repo: owner/name");

export function positiveId(value) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error("Expected a positive numeric ID");
  return value;
}

export async function get(path, filter) {
  const output = await text(`gh api "$(cat)" --jq '${filter}'`, {
    stdin: `repos/${repo}${path ? `/${path}` : ""}`,
    timeout: 30_000,
  });
  return JSON.parse(output);
}

export async function pages(path, filter) {
  const rows = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; ; page++) {
    const items = await get(
      `${path}${separator}per_page=100&page=${page}`,
      filter,
    );
    rows.push(...items);
    if (items.length < 100) return rows;
  }
}

export function added(items, previous) {
  const known = new Set(previous.map((item) => item.id));
  return items.filter((item) => {
    if (known.has(item.id)) return false;
    known.add(item.id);
    return true;
  });
}

const textFields = new Set([
  "title",
  "subject",
  "workflow",
  "job",
  "check",
  "path",
  "label",
  "milestone",
  "tag",
]);

function shortBranch(value) {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,63}$/.test(value);
}

export function onBranch(title, branch) {
  return branch && shortBranch(branch) ? `${title} on ${branch}` : title;
}

export function workflowFields(run, { url, ...details } = {}) {
  return {
    branch: run.head_branch,
    commit: run.head_sha,
    workflow: run.name ?? run.path,
    run: run.id,
    ...details,
    url: url ?? run.html_url,
  };
}

function notification({ title, fields }) {
  const lines = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const quote =
      textFields.has(key) ||
      (key === "branch" && !shortBranch(value)) ||
      /[\r\n]/.test(value);
    lines.push(`${key}: ${quote ? JSON.stringify(value) : value}`);
  }
  return { title, body: lines.join("\n") };
}

export async function watch(target, poll) {
  const interval = 30_000;
  let previous;
  let failures = 0;
  while (true) {
    const events = [];
    function report(title, fields) {
      events.push({ title, fields: { repo, ...target, ...fields } });
    }
    let result;
    try {
      result = await poll(previous, report);
      failures = 0;
    } catch (error) {
      if (++failures >= 3) throw error;
      printText(`Poll failed: ${error.message}. Retrying.`);
      await sleep(interval * 2 ** failures);
      continue;
    }
    if (events.length) await notify(events.map(notification));
    if (result.done) return;
    const delay =
      previous === undefined ? Math.floor(Math.random() * interval) : interval;
    previous = result.state;
    await sleep(delay);
  }
}
