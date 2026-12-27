import { RemoteHistoryError } from "../history/remote_history_client.js";
import { MAX_READ_LIMIT, MAX_SESSION_BATCH } from "../history/retrieval.js";
import type { HistoryQuery, HistorySessionDescriptor } from "../history/types.js";
import { OpenRouterMissingKeyError, OpenRouterRequestError } from "../models/openrouter.js";
import { tokensToBytes } from "../utils/token.js";
import type { ModelInference } from "./models.js";
import {
  type AnalysisRow,
  analysisRows,
  decisionModel,
  legend,
  mapInference,
  totalUsage,
  type Usage,
} from "./transcript_analysis.js";
import { datedText, searchChunks, split } from "./transcript_format.js";

const tailBudget = tokensToBytes(16_384);

// Stop at the last entry observed on the first page, even if the session keeps growing.
export async function readRows(
  history: HistoryQuery,
  sessionId: string,
  signal: AbortSignal,
  afterEntryId?: string,
) {
  let page = await history.read({ sessionId, afterEntryId, limit: MAX_READ_LIMIT }, signal);
  const { session } = page;
  const rows: AnalysisRow[] = [];
  let bytes = 0;
  while (true) {
    signal.throwIfAborted();
    const end = page.entries.findIndex((entry) => entry.id === session.lastEntryId);
    const entries = end < 0 ? page.entries : page.entries.slice(0, end + 1);
    const next = analysisRows(entries, rows.length);
    rows.push(...next);
    if (afterEntryId !== undefined) {
      for (const row of next) bytes += Buffer.byteLength(row.text) + 1;
      if (bytes - 1 > tailBudget) return { session, rows, tooLarge: true };
    }
    if (end >= 0 || !page.nextCursor) break;
    page = await history.read(
      { sessionId, cursor: page.nextCursor, limit: MAX_READ_LIMIT },
      signal,
    );
  }
  if (session.lastEntryId !== (rows.at(-1)?.entry.id ?? afterEntryId ?? null)) {
    throw new Error("History changed during the read. Try again.");
  }
  return { session, rows, tooLarge: false };
}

function dates(session: HistorySessionDescriptor) {
  return {
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: new Date(session.updatedAt).toISOString(),
  };
}

const guidance = `Judge each session independently against the query. A session is relevant if it contains concrete evidence about the requested subject, including corrections or rejected proposals unless the query excludes them. A passing mention or generic similarity is not enough. A summary is an automatically generated account. A tail contains later entries not covered by it. Session dates give the lifetime of the conversation, not the date of each event.

${legend}`;

type Summary = { title: string; summary: string; tail?: string };
type Evidence = ReturnType<typeof dates> & (Summary | { transcript: string });
type Candidate = {
  sessionId: string;
  evidence: Summary & ReturnType<typeof dates>;
  after?: string;
};

// A tail always gets a call of its own, regardless of its length.
function* summaryBatches(candidates: Candidate[]) {
  const complete = candidates.filter((item) => !item.after);
  if (complete.length) yield complete;
  for (const item of candidates) {
    if (item.after) yield [item];
  }
}

export async function find(
  history: HistoryQuery,
  models: ModelInference,
  query: string,
  { sessionIds, mode }: { sessionIds: string[]; mode: "summary" | "transcript" },
  signal: AbortSignal,
) {
  const ids = [...new Set(sessionIds)];
  const matches: { sessionId: string; relevance: number }[] = [];
  const unevaluated: { sessionId: string; reason: string }[] = [];
  const failed: { sessionId: string; code: string; message: string }[] = [];
  const calls: Usage[] = [];

  function fail(batch: string[], error: unknown) {
    if (
      error instanceof OpenRouterMissingKeyError ||
      ((error instanceof RemoteHistoryError ||
        (error instanceof OpenRouterRequestError && error.code !== "moderation")) &&
        [401, 402, 403].includes(error.status))
    )
      throw error;
    const code =
      error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code
        : "evaluation_failed";
    const message = error instanceof Error ? error.message : String(error);
    for (const sessionId of batch) failed.push({ sessionId, code, message });
  }

  async function score(evidence: Evidence[], signal: AbortSignal) {
    const sessions = evidence.map((item, index) => ({ id: `s${index}`, ...item }));
    const questions = Object.fromEntries(
      sessions.map(({ id }) => [
        id,
        {
          type: "noul",
          instructions: `Session ${id} is relevant to the query.`,
        },
      ]),
    );
    const { answers, usage } = await models.decisions(
      { query, guidance, sessions },
      { model: decisionModel, questions, attachments: [] },
      signal,
    );
    calls.push(usage);
    return sessions.map(({ id }) => {
      const answer = answers[id];
      if (answer?.type !== "noul") throw new Error("missing session relevance score");
      return answer.noul;
    });
  }

  if (mode === "transcript") {
    await mapInference(ids, signal, async (sessionId, active) => {
      try {
        const { session, rows } = await readRows(history, sessionId, active);
        let relevance = 0;
        let coveredThrough = 0;
        for (const chunk of split(rows, searchChunks)) {
          if (chunk.contextLastIndex <= coveredThrough) continue;
          coveredThrough = chunk.contextLastIndex;
          const scores = await score(
            [{ ...dates(session), transcript: datedText(chunk.rows) }],
            active,
          );
          relevance = Math.max(relevance, scores[0]!);
        }
        if (relevance >= 0.6) matches.push({ sessionId, relevance });
      } catch (error) {
        fail([sessionId], error);
      }
    });
  } else {
    for (let start = 0; start < ids.length; start += MAX_SESSION_BATCH) {
      signal.throwIfAborted();
      const batch = ids.slice(start, start + MAX_SESSION_BATCH);
      let descriptors: HistorySessionDescriptor[];
      try {
        descriptors = await history.sessions(batch, signal);
      } catch (error) {
        fail(batch, error);
        continue;
      }
      const byId = new Map(descriptors.map((session) => [session.sessionId, session]));
      const candidates: Candidate[] = [];
      for (const sessionId of batch) {
        const session = byId.get(sessionId);
        if (!session) {
          failed.push({ sessionId, code: "not_found", message: "Unknown history session." });
          continue;
        }
        if (!session.digest) {
          unevaluated.push({ sessionId, reason: "missing_summary" });
          continue;
        }
        const { title, summary, updatedThroughEntryId } = session.digest;
        candidates.push({
          sessionId,
          evidence: { ...dates(session), title, summary },
          after: session.lastEntryId === updatedThroughEntryId ? undefined : updatedThroughEntryId,
        });
      }
      await mapInference(summaryBatches(candidates), signal, async (group, active) => {
        try {
          const first = group[0]!;
          if (first.after) {
            const { rows, tooLarge } = await readRows(
              history,
              first.sessionId,
              active,
              first.after,
            );
            const tail = tooLarge ? undefined : datedText(rows);
            if (tail === undefined || Buffer.byteLength(tail) > tailBudget) {
              unevaluated.push({ sessionId: first.sessionId, reason: "tail_too_large" });
              return;
            }
            first.evidence.tail = tail;
          }
          const scores = await score(
            group.map((item) => item.evidence),
            active,
          );
          // Summaries omit detail. Keep the more permissive screening threshold used by history workflows.
          for (const [index, relevance] of scores.entries()) {
            if (relevance >= 0.15) matches.push({ sessionId: group[index]!.sessionId, relevance });
          }
        } catch (error) {
          fail(
            group.map((item) => item.sessionId),
            error,
          );
        }
      });
    }
  }
  signal.throwIfAborted();
  matches.sort((a, b) => b.relevance - a.relevance || a.sessionId.localeCompare(b.sessionId));
  return { matches, unevaluated, failed, ...totalUsage(calls) };
}
