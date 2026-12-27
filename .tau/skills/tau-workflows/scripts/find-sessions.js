// Find past Tau sessions that match a description.
//
// 1. Select candidate sessions by time window, attribute scopes, or IDs.
// 2. Tau screens session summaries, then classifies the remaining transcripts.
// 3. A read-only agent reads the selected sessions and lists those that match.
//
// With preview, the workflow stops after selection.

import { input, printText } from "@tau/core";
import {
  preflightModels,
  startRun,
  responseFormat,
  object,
  log,
  tokens,
  ensure,
} from "./lib/workflow.js";
import {
  readSelection,
  selectCandidates,
  describeSelection,
  describeCandidates,
  previewNote,
  findMatches,
} from "./lib/history.js";

const MODELS = {
  final: "openai-codex/gpt-6.1-terra:medium",
};

// Limits in tokens, estimated like Tau at six bytes per token.
const MAX_DESCRIPTION_TOKENS = 2048;

const RESULT = {
  schema: object({
    sessions: {
      type: "array",
      items: object({
        id: { type: "string", description: "The session ID." },
        reason: {
          type: "string",
          description:
            "Why the session matches, short enough to scan in a list.",
        },
      }),
      description: "The matching sessions, most relevant first.",
    },
  }),
  summary: (result) => `matches=${result.sessions.length}`,
  format: (result) =>
    result.sessions
      .map(({ id, reason }) => `- \`${id}\`: ${reason}`)
      .join("\n") || "No matching sessions found.",
};

// ── Inputs ──────────────────────────────────────────────────────────────

const { description, preview = false } = input ?? {};
const selection = readSelection(input);
ensure(
  typeof description === "string" &&
    description.trim() &&
    tokens(description) <= MAX_DESCRIPTION_TOKENS,
  `description must be a nonempty string of at most ${MAX_DESCRIPTION_TOKENS} tokens`,
);

// ── Workflow ────────────────────────────────────────────────────────────

log(`Find sessions: ${describeSelection(selection)}`);
// 1. Select the candidates. A preview stops here.
const candidates = await selectCandidates(selection);
log(`Candidates: ${describeCandidates(candidates)}`);

if (preview) {
  printText(`\n${previewNote(selection)}`);
} else {
  await preflightModels(Object.values(MODELS));
  const run = await startRun({ prefix: "tau-find-sessions" });
  await run.save("candidates.json", JSON.stringify(candidates, null, 2));

  // 2. Screen summaries and tails, then classify the remaining transcripts.
  const selected = await findMatches(
    run,
    candidates,
    `Find conversations that fit this description, even if they do not answer a question:\n\n${description}`,
  );
  await run.save("selected.json", JSON.stringify(selected, null, 2));

  // 3. Read the selected sessions and write the result.
  const result = selected.length
    ? await run.step({
        name: "find",
        model: MODELS.final,
        prompt: finalPrompt(selected),
        output: RESULT,
      })
    : null;
  run.finish(result ? RESULT.format(result) : "No matching sessions found.");
}

// ── Prompts ─────────────────────────────────────────────────────────────

function finalPrompt(selected) {
  return `Find the past Tau sessions that match the description below. An automated filter selected the candidate sessions listed below from ${describeSelection(selection)}. Check each session yourself. Treat search results as leads. Follow the discussion far enough to tell whether the conversation fits the description. When a little more reading could change your conclusion, err on the side of checking.

Use \`@tau/history\` to read a conversation with \`read(sessionId, options)\` or locate evidence with \`search(query, { sessionId })\`. Open truncated matches with \`get(entryId, { sessionId })\` and read surrounding entries as needed. For long conversations, you can use \`@tau/models\` to analyze the discussion in sections and bring only the relevant passages into your own context.

Work read-only. Do not change files, Git, or GitHub, and do not launch other agents. Read only the sessions listed below.

Report the sessions that match, each with a short reason.

Description: ${JSON.stringify(description)}

Candidate sessions, as JSON:
${JSON.stringify(selected, null, 2)}

${responseFormat(RESULT)}`;
}
