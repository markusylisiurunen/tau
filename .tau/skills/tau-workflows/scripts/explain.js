// Explain a committed change to someone about to review or work with it, in a
// Markdown file or an Artifacts document, and refresh an existing explanation in
// place when the change has moved on.
//
// 1. The workflow ensures the destination exists: an existing or newly created
//    empty Markdown file, or an existing or newly created empty Artifacts document.
// 2. A single writer agent studies the change, plans the explanation, and
//    writes or updates the destination directly (with optional widgets when
//    targeting Artifacts).

import { input } from "@tau/core";
import * as files from "@tau/files";
import { callTool } from "@tau/mcp";
import {
  preflightModels,
  startRun,
  responseFormat,
  object,
  bash,
  log,
  ensure,
} from "./lib/workflow.js";
import {
  MODELS,
  readInputs,
  repositoryRoot,
  ensureHead,
} from "./lib/review.js";

const ARTIFACTS = "artifacts";
const ARTIFACTS_DOCUMENT =
  /^https:\/\/artifacts\.markusy\.dev\/docs\/([a-z2-7]{26})\/?$/;

const WIDGETS = {
  type: "array",
  items: object({
    id: { type: "string" },
    teaches: {
      type: "string",
      description:
        "What the widget visualises that the text around it does not show as clearly, in one sentence.",
    },
  }),
};

function resultOutput(updating, isArtifacts) {
  const updates = {
    type: "array",
    items: { type: "string" },
    description:
      "What you changed in the existing explanation and why, one short item each, or an empty array when it was already accurate.",
  };
  return {
    schema: object({
      summary: {
        type: "string",
        description:
          "What the change is and does, as the explanation presents it, in two or three plain sentences for the caller.",
      },
      ...(updating ? { updates } : {}),
      ...(isArtifacts ? { widgets: WIDGETS } : {}),
    }),
    summary: ({ updates = [], widgets = [] }) => {
      const parts = [];
      if (updating) parts.push(`updates=${updates.length}`);
      if (isArtifacts) parts.push(`widgets=${widgets.length}`);
      return [
        parts.join(" ") || "done",
        ...widgets.map(({ id, teaches }) => `- ${id}: ${teaches}`),
      ].join("\n");
    },
    format: ({ summary, updates = [], widgets = [] }) =>
      [
        summary,
        updating &&
          `## Updates\n\n${updates.map((item) => `- ${item}`).join("\n") || "No changes needed."}`,
        isArtifacts && `## Widgets\n\n${formatWidgets(widgets)}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
  };
}

function formatWidgets(widgets) {
  return (
    widgets.map(({ id, teaches }) => `- \`${id}\`: ${teaches}`).join("\n") ||
    "None."
  );
}

// ── Inputs ──────────────────────────────────────────────────────────────

const { base, head, context, workingDirectory, output, model } = readInputs(
  input,
  {
    depth: false,
    extra: ["output", "model"],
  },
);
ensure(
  typeof output === "string" && output.trim(),
  'output must be a Markdown file path, "artifacts" for a new Artifacts document, or an Artifacts document URL',
);
ensure(
  model === undefined || (typeof model === "string" && model.trim()),
  "model must be a non-empty provider/model:effort string",
);
const explainModel = model?.trim() ?? MODELS.explain;
const docId = ARTIFACTS_DOCUMENT.exec(output)?.[1];
const target =
  output === ARTIFACTS
    ? { kind: "artifacts" }
    : docId
      ? { kind: "artifacts", id: docId }
      : { kind: "file", path: output };
ensure(
  target.kind === "artifacts" || target.path.endsWith(".md"),
  'output must be a Markdown file path ending in .md, "artifacts", or an Artifacts document URL',
);

// ── Workflow ────────────────────────────────────────────────────────────

await preflightModels([explainModel]);

const repo = await repositoryRoot(workingDirectory);
log(`Explain: ${base.slice(0, 7)}..${head.slice(0, 7)} in ${repo}`);
await ensureHead(repo, head);
await ensureNoTrackedChanges(repo);

const destination = await prepareTarget();
const run = await startRun({ prefix: "tau-explain", workingDirectory: repo });
if (destination.updating) {
  log(`Refreshing ${destination.location}`);
}

const stepOutput = resultOutput(
  destination.updating,
  destination.kind === "artifacts",
);
const result = await run.step({
  name: "explain",
  model: explainModel,
  prompt: writerPrompt({ destination, output: stepOutput }),
  output: stepOutput,
});

run.finish(
  `**Explanation:** ${destination.location}\n\n${stepOutput.format(result)}`,
);

// ── Target preparation ──────────────────────────────────────────────────

// The agent reads the code at head from the working tree, so tracked files
// must match it. Untracked files are allowed, because the output file may
// live in the repository.
async function ensureNoTrackedChanges(repo) {
  const status = await bash(
    "git status --porcelain=v1 --untracked-files=no",
    repo,
  );
  ensure(
    !status.trim(),
    `Tracked files must have no uncommitted changes:\n${status.slice(0, 4096)}`,
  );
}

async function prepareTarget() {
  if (target.kind === "file") {
    const found = await bash(
      `test -e ${quote(target.path)} && echo yes || true`,
    );
    let updating = false;
    if (found.trim()) {
      const markdown = await files.readText(target.path);
      updating = Boolean(markdown.trim());
    } else {
      await bash(`mkdir -p "$(dirname ${quote(target.path)})"`);
      await files.writeText(target.path, "");
    }
    const location = (
      await bash(
        `cd "$(dirname ${quote(target.path)})" && printf '%s/%s' "$(pwd -P)" "$(basename ${quote(target.path)})"`,
      )
    ).trim();
    return { kind: "file", location, updating };
  }

  if (!target.id) {
    const created = await artifacts("create_doc", {
      title: "Change explanation",
    });
    log(`Created empty Artifacts document ${created.url}`);
    return {
      kind: "artifacts",
      id: created.doc_id,
      location: created.url,
      created: true,
      updating: false,
    };
  }

  const document = await artifacts("read_doc", { doc_id: target.id });
  return {
    kind: "artifacts",
    id: target.id,
    location: document.url,
    created: false,
    updating: Boolean(document.markdown.trim()),
  };
}

async function artifacts(tool, args) {
  const result = await callTool(ARTIFACTS, tool, args);
  const value =
    result.structuredContent ??
    JSON.parse(
      result.content.find((block) => block.type === "text")?.text ?? "null",
    );
  ensure(
    !result.isError,
    `Artifacts ${tool} failed: ${JSON.stringify(value?.error ?? value).slice(0, 1024)}`,
  );
  return value;
}

function quote(text) {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

// ── Prompts ─────────────────────────────────────────────────────────────

function writerPrompt({ destination, output }) {
  const isArtifacts = destination.kind === "artifacts";
  const titleInstruction = destination.created
    ? " After writing, use `rename_doc` to set the document title to the text of the opening Markdown heading."
    : " Keep the existing document title.";
  const targetInstruction = isArtifacts
    ? `Write the explanation to Artifacts document \`${destination.id}\` (${destination.location}) using the Artifacts MCP server. Read the Artifacts MCP server's instructions and tool descriptions before writing so you follow its Markdown, revision, and widget rules. Work read-only outside of this document.${titleInstruction}`
    : `Write the explanation to \`${destination.location}\`. Work read-only outside of that file.`;

  return `Explain the committed change from base ${base} to head ${head}. Inspect the change with \`git diff ${base} ${head}\`. The head commit is checked out, so you can read the surrounding code as it is now. Describe the net change from base to head as one coherent whole, as if nothing happened in between, without narrating intermediate commits or how the branch evolved.

${targetInstruction}

Use skill \`clear-writing\`.

## Who reads this and why

Agents write most of the code here, and AI review catches most bugs. The person reading your explanation has a different job: deciding whether the change is the right one. Did it do what was meant, including the decisions it made where the request left room? Does it leave the system in a good shape? Write as the change's author handing it over to that person, who may have asked for the change or may be a teammate working on the same system. They decide from your explanation and open the diff only to confirm details.

## What to give them

Give the reader what they need to judge, concretely enough to judge it:

- **What behaves differently,** shown as before and after, or as a small case from the change worked through.
- **The parts others depend on,** such as stored data, external data contracts, interfaces and abstractions, data passed between components, configuration, prompts or user-facing text, and UI states. Show their real shape with real names, for example the columns of a new table, a signature, a request and response, or the changed passage of a prompt, and what they were before when they changed. For a new mechanism, show what it covers and where it stops.
- **The choices the change made** that the reader could disagree with or would not expect, such as an interpretation of external data, input that is now rejected, a value fixed in code, or what a partial failure leaves behind. Only choices this change makes. Notice them while you read the diff, because they often sit in a constant, a default, a condition that rejects input, or a retry or failure path, and are easy to lose once the rest is written.
- **Consequences that are easy to miss,** such as where a guarantee no longer holds, a case that can now repeat or wait without end, or an assumption the change leaves fixed that a reader would expect it to handle. Name one only after confirming it in the code, and leave out what you could not confirm. A small change often has none.

Leave out what tests and an AI reviewer would catch if it were wrong, such as how queries are built, how values are mapped, input checks, helper refactors, and test details. Mention such code only where it decides something the reader would not otherwise predict. A general description of a part, such as "adds validation" or "updates the schema", leaves the reader unable to judge it. A full inventory of every rule, limit, and status code buries what matters. Show the shape and the rules a reader would weigh, and leave the rest to the diff.

## Length

Every sentence costs the reader time, and the most common failure is writing more than they need. Fit the length to how much the change gives the reader to judge, whatever the size of the diff. As a guide, a small fix or a prompt tweak often needs under 200 words, a typical feature or migration 300 to 600, and even a large change rarely more than about 1000. Take examples from the change itself, and invent one only when the change offers none that shows the point. Say each fact once. Before finishing, cut every sentence that would not change the reader's judgment or their picture of the system.

## Form

Open with a \`#\` title in plain words and a short paragraph: the problem, what changes, and the central idea. Then cover behavior and parts in the order the system uses them, with just enough flow to connect them. End with a short list of the choices and consequences, or leave it out when there are none. Use tables and short lists for parallel facts and short prose for reasons and flow. Say when an example uses made-up values. Mark reasons you infer, as distinct from what the code shows. Do not grade the change or propose alternatives.
${isArtifacts ? artifactsSection() : fileSection()}${destination.updating ? updateSection(destination) : ""}
Caller context, which may explain why the change exists. It can be partial, so base the explanation on the diff and use the context where it explains a choice (empty if none): ${JSON.stringify(context ?? "")}

${responseFormat(output)}`;
}

function fileSection() {
  return `
## Format

The output is a plain Markdown file. Use standard Markdown only (prose, lists, tables, code blocks, and small text diagrams where helpful), with no widgets or interactive elements.
`;
}

function artifactsSection() {
  return `
## Widgets

Because the explanation lives in Artifacts, you can embed HTML widgets for visualisations when seeing a structure, flow, state lifecycle, or before-and-after layout makes an idea much clearer than prose or text diagrams alone. Most changes need no widget. Keep each widget focused on one idea, make sure it accurately reflects the code at head, and keep the core explanation in the prose so the document still makes sense on its own.
`;
}

function updateSection(destination) {
  const isArtifacts = destination.kind === "artifacts";
  const existing = isArtifacts
    ? `Artifacts document \`${destination.id}\` already holds an earlier explanation, which people may have read, commented on, or edited. Read the document and any existing widgets through the Artifacts MCP server, and compare them against the full current diff from ${base} to ${head}.`
    : `\`${destination.location}\` already holds an earlier explanation, which people may have read or edited. Read it and compare it against the full current diff from ${base} to ${head}.`;
  const editsNote = isArtifacts
    ? ", and prefer targeted edits when only parts changed"
    : "";

  return `
## Refreshing the existing explanation

${existing}

The goal is to avoid unnecessary churn while keeping the explanation fully aligned with the current change. Keep structure and wording that are still accurate so returning readers and any comments stay anchored${editsNote}. Update what the current change makes wrong, incomplete, or obsolete, remove anything that no longer applies${isArtifacts ? " (including widgets)" : ""}, and restructure only if the change has shifted so much that the old structure no longer fits. If the existing explanation is already accurate, leave it untouched. Do not add a changelog, a "what changed" section, or revision notes.
`;
}
