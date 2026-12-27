// Shared selection and semantic search for the history workflows.

import * as history from "@tau/history";
import { ensure, logStart } from "./workflow.js";

const MAX_SESSIONS = 512;

// Reserve room for both find calls, setup and the final agent.
const SELECTION_CALLS = 4096 - 64;

// ── Selection ───────────────────────────────────────────────────────────

export function readSelection(input) {
  const { since, until, scopes = [{}], sessionIds } = input ?? {};
  const start = since === undefined ? -Infinity : Date.parse(since);
  const end = until === undefined ? Date.now() : Date.parse(until);
  ensure(
    since !== undefined || sessionIds !== undefined,
    "Pass since, sessionIds, or both",
  );
  ensure(
    !Number.isNaN(start) && !Number.isNaN(end) && start < end,
    "since and until must be ISO timestamps, with since before until",
  );
  ensure(
    Array.isArray(scopes) && scopes.length,
    "scopes must be a nonempty array of attribute filters",
  );
  ensure(
    sessionIds === undefined ||
      (Array.isArray(sessionIds) && sessionIds.length <= MAX_SESSIONS),
    `sessionIds must be an array of at most ${MAX_SESSIONS} IDs`,
  );
  return { since, until, start, end, scopes, sessionIds };
}

export async function selectCandidates(selection) {
  const { scopes, sessionIds } = selection;
  const found = new Map();
  if (sessionIds) {
    for (const sessionId of sessionIds) {
      const { session } = await selectionRequest(() =>
        history.read(sessionId, { limit: 1 }),
      );
      if (
        inWindow(session, selection) &&
        scopes.some((scope) => matchesScope(session, scope))
      ) {
        found.set(session.sessionId, session);
      }
    }
  } else {
    // Scopes are alternatives, and a session that matches several is kept once.
    for (const attributes of scopes) {
      let cursor;
      do {
        const page = await selectionRequest(() =>
          history.list({
            attributes,
            since: selection.start,
            until: selection.end,
            limit: 256,
            cursor,
          }),
        );
        for (const session of page.sessions) {
          found.set(session.sessionId, session);
        }
        ensure(
          found.size <= MAX_SESSIONS,
          `More than ${MAX_SESSIONS} sessions match. Narrow the time window or scopes.`,
        );
        cursor = page.nextCursor;
      } while (cursor);
    }
  }
  return [...found.values()];
}

function inWindow(session, { since, until, start, end }) {
  return (
    (since === undefined && until === undefined) ||
    (session.createdAt < end && session.updatedAt >= start)
  );
}

function matchesScope(session, scope) {
  return Object.entries(scope).every(([name, filter]) => {
    const value = session.attributes[name];
    return typeof filter === "string"
      ? value === filter
      : value?.includes(filter.contains) === true;
  });
}

export function describeSelection({
  since,
  until,
  start,
  end,
  scopes,
  sessionIds,
}) {
  const parts = [];
  if (since !== undefined || until !== undefined) {
    const from =
      since === undefined ? "the beginning" : new Date(start).toISOString();
    parts.push(
      `sessions overlapping the window from ${from} (inclusive) to ${new Date(end).toISOString()} (exclusive)`,
    );
  }
  if (sessionIds) parts.push(`${sessionIds.length} requested session IDs`);
  if (scopes.some((scope) => Object.keys(scope).length)) {
    parts.push(`scopes ${JSON.stringify(scopes)}`);
  }
  return parts.join(", ");
}

// Count candidates by source, with the Telegram project or Cowork workflow.
export function describeCandidates(candidates) {
  const counts = new Map();
  for (const { attributes } of candidates) {
    const key = [
      attributes.source ?? "no source",
      attributes.project ?? attributes.cowork_workflow,
    ]
      .filter(Boolean)
      .join("/");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const breakdown = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `${key} ${count}`)
    .join(", ");
  const unsummarized = candidates.filter((session) => !session.summary).length;
  return `${candidates.length} sessions (${breakdown || "none"}), ${unsummarized} without a summary`;
}

export function previewNote({ since, until }) {
  if (since === undefined && until === undefined) {
    return "Preview only. The candidates are the requested sessions that match the scopes.";
  }
  return "Preview only. Candidates overlap the window. Classification uses the whole transcript. Missing attributes do not show that a session is outside a scope; older sessions often lack them.";
}

let remainingCalls = SELECTION_CALLS;

async function selectionRequest(request) {
  remainingCalls--;
  ensure(
    remainingCalls >= 0,
    "Selection exceeds the request budget. Split the time window or session IDs and run each part separately.",
  );
  try {
    return await request();
  } catch (error) {
    stopOnOverload([error]);
    throw error;
  }
}

function stopOnOverload(failures) {
  const overload = failures.find((error) => error.code === "overloaded");
  if (overload) {
    throw new Error(
      "History search did not complete: the history service is still overloaded after retries. Try again later.",
      { cause: overload },
    );
  }
}

// ── Semantic search ──────────────────────────────────────────────────────

export async function findMatches(run, candidates, query) {
  if (!candidates.length) return [];
  const sessions = new Map(candidates.map((s) => [s.sessionId, s]));
  const started = Date.now();
  logStart("screen", "@tau/history", `${sessions.size} sessions`);
  const screen = await history.find(query, {
    sessionIds: [...sessions.keys()],
    mode: "summary",
  });
  stopOnOverload(screen.failed);

  // Only a negative screening decision rules a session out.
  const passed = [
    ...screen.matches,
    ...screen.unevaluated,
    ...screen.failed,
  ].map((item) => item.sessionId);
  for (const { sessionId, code, message } of screen.failed) {
    run.warn(
      `Screening ${sessionId} failed (${code}): ${message}. Classifying the full transcript.`,
    );
  }
  const reasons = Object.entries(
    Object.groupBy(screen.unevaluated, (item) => item.reason),
  ).map(([reason, items]) => `${reason}=${items.length}`);
  run.done(
    "screen",
    started,
    screen.usage?.cost ?? 0,
    [
      `passed=${passed.length}/${sessions.size} matched=${screen.matches.length} unevaluated=${screen.unevaluated.length} failed=${screen.failed.length}`,
      ...reasons,
    ].join(" "),
  );
  if (!passed.length) return [];

  const classifying = Date.now();
  logStart("classify", "@tau/history", `${passed.length} sessions`);
  const result = await history.find(query, {
    sessionIds: passed,
    mode: "transcript",
  });
  stopOnOverload(result.failed);
  for (const { sessionId, reason } of result.unevaluated) {
    run.warn(
      `Transcript ${sessionId} was not evaluated and was excluded: ${reason}.`,
    );
  }
  for (const { sessionId, code, message } of result.failed) {
    run.warn(
      `Transcript classification failed for ${sessionId} (${code}): ${message}.`,
    );
  }
  const selected = result.matches.map(({ sessionId }) => {
    const session = sessions.get(sessionId);
    return {
      sessionId,
      title: session.summary?.title ?? null,
      updatedAt: new Date(session.updatedAt).toISOString(),
    };
  });
  run.done(
    "classify",
    classifying,
    result.usage?.cost ?? 0,
    [
      `selected=${selected.length} unevaluated=${result.unevaluated.length} failed=${result.failed.length}`,
      ...selected.map(
        ({ sessionId, title, updatedAt }) =>
          `- ${sessionId} (${updatedAt.slice(0, 10)}) ${title ?? "Untitled"}`,
      ),
    ].join("\n"),
  );
  return selected;
}
