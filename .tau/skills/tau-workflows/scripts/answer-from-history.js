// Answer a question from past Tau sessions.
//
// 1. Select candidate sessions by time window, attribute scopes, or IDs.
// 2. Tau screens session summaries, then classifies the remaining transcripts.
// 3. A read-only agent reads the selected sessions and answers the question.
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
const MAX_QUESTION_TOKENS = 2048;

const RESULT = {
  schema: object({
    answer: {
      type: "string",
      description:
        "The answer, in Markdown. Cite sources inline as [1], [2], and so on, where the number is the one-based position of the session in sessionIds.",
    },
    sessionIds: {
      type: "array",
      items: { type: "string" },
      description: "The sessions the answer cites, in citation order.",
    },
  }),
  summary: (result) => `sources=${result.sessionIds.length}`,
  format: ({ answer, sessionIds }) =>
    [
      answer,
      sessionIds.map((id, index) => `- [${index + 1}]: \`${id}\``).join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n"),
};

// ── Inputs ──────────────────────────────────────────────────────────────

const { question, preview = false } = input ?? {};
const selection = readSelection(input);
ensure(
  typeof question === "string" &&
    question.trim() &&
    tokens(question) <= MAX_QUESTION_TOKENS,
  `question must be a nonempty string of at most ${MAX_QUESTION_TOKENS} tokens`,
);

// ── Workflow ────────────────────────────────────────────────────────────

log(`Answer from history: ${describeSelection(selection)}`);
// 1. Select the candidates. A preview stops here.
const candidates = await selectCandidates(selection);
log(`Candidates: ${describeCandidates(candidates)}`);

if (preview) {
  printText(`\n${previewNote(selection)}`);
} else {
  await preflightModels(Object.values(MODELS));
  const run = await startRun({ prefix: "tau-answer-from-history" });
  await run.save("candidates.json", JSON.stringify(candidates, null, 2));

  // 2. Screen summaries and tails, then classify the remaining transcripts.
  const selected = await findMatches(
    run,
    candidates,
    `Find evidence that helps answer this question, including partial answers, contradictions and later changes:\n\n${question}`,
  );
  await run.save("selected.json", JSON.stringify(selected, null, 2));

  // 3. Read the selected sessions and write the result.
  const result = selected.length
    ? await run.step({
        name: "answer",
        model: MODELS.final,
        prompt: finalPrompt(selected),
        output: RESULT,
      })
    : null;
  run.finish(result ? RESULT.format(result) : "No relevant sessions found.");
}

// ── Prompts ─────────────────────────────────────────────────────────────

function finalPrompt(selected) {
  return `Answer the question below from past Tau sessions. An automated filter selected the sessions listed below from ${describeSelection(selection)}. Check each session yourself. Treat search results as leads. Follow the discussion far enough to see whether later messages confirm, qualify or overturn what you found. When a little more reading could change your conclusion, err on the side of checking.

Use \`@tau/history\` to read a conversation with \`read(sessionId, options)\` or locate evidence with \`search(query, { sessionId })\`. Open truncated matches with \`get(entryId, { sessionId })\` and read surrounding entries as needed. For long conversations, you can use \`@tau/models\` to analyze the discussion in sections and bring only the relevant passages into your own context.

Work read-only. Do not change files, Git, or GitHub, and do not launch other agents. Read only the sessions listed below.

Base the answer only on what you read. Distinguish proposals and open discussion from agreed decisions and completed actions, and a participant's claims from verified facts and your own inferences. When sources conflict, or a later session changed an earlier answer, say so and give the dates. If the sessions do not answer the question, say so plainly instead of guessing.

Question: ${JSON.stringify(question)}

Selected sessions, as JSON:
${JSON.stringify(selected, null, 2)}

${responseFormat(RESULT)}`;
}
