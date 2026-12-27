// History helpers for context gathering.
//
// The workflow writes these helpers into the run folder, so the gathering
// agent's own programs can import them, and uses them itself to export the
// sessions the agent selects. Tau handles semantic search. The separate
// decide helper lets reviewers ask questions about exported texts.

import * as history from "@tau/history";
import { run } from "@tau/bash";
import { decisions } from "@tau/models";

export const { read, entries, transcript, decide, findSessions } =
  createHelpers({ history, run, decisions });

// The module the gathering agent imports. The helpers reach the Tau packages
// only through their parameters, so their source works unchanged in a file
// of its own.
export function helperSource(statsPath) {
  return `import * as history from "@tau/history";
import { run } from "@tau/bash";
import { decisions } from "@tau/models";

export const { read, entries, transcript, decide, findSessions } =
  (${createHelpers})({ history, run, decisions, statsPath: ${JSON.stringify(statsPath)} });
`;
}

// Code Mode can rename module bindings when it bundles a script. Keep the
// serialized function self-contained so those names never escape into the helper.
function createHelpers({ history, run, decisions, statsPath }) {
  const JEV = "typesafe/jev-1.16";
  const JEV_CONCURRENCY = 10;

  // The user's own conversations. Cowork runs, Ruu, Muru, and test sessions
  // are left out on purpose: they hold no decisions about development work
  // that are not also in GitHub or in these sessions.
  const SESSION_SCOPES = [
    { source: "tui" },
    { source: "claude-code" },
    { source: "antigravity-cli" },
    ...[
      "alfred",
      "bob",
      "ada",
      "freya",
      "pip",
      "wren",
      "markustherobot1",
      "markustherobot2",
      "markustherobot3",
    ].map((bot) => ({ source: "telegram", telegram_bot: bot })),
  ];

  // Keep the same candidate limit as the history workflows.
  const MAX_CANDIDATES = 512;

  const { read } = history;

  // All of a session's entries, or those after `afterEntryId`.
  async function entries(sessionId, options = {}) {
    const all = [];
    let session;
    let cursor;
    do {
      const page = await read(sessionId, {
        limit: 100,
        ...(cursor ? { cursor } : options),
      });
      session = page.session;
      all.push(...page.entries);
      cursor = page.nextCursor;
    } while (cursor);
    return { session, entries: all };
  }

  // A session's whole transcript as compact text, with numbered entries.
  async function transcript(sessionId) {
    const result = await entries(sessionId);

    // Keep messages intact up to the 64 MiB Code Mode payload limit.
    const [window] = await history.format(result.entries, {
      timestamps: true,
      maxMessageTokens: 2 ** 24,
      maxToolArgumentsTokens: 64,
      maxToolResultTokens: 128,
    });
    return { session: result.session, text: window?.text ?? "" };
  }

  // Run fn over items with at most `width` calls in flight, keeping order.
  async function inParallel(items, width, fn) {
    const results = [];
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index], index);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(width, items.length) }, worker),
    );
    return results;
  }

  // Ask Jev the same questions about many texts in parallel. Each item is
  // `{ id, text }`, and `context` is shared state, such as a description of
  // the change. Jev bills the state once per call, so several questions cost
  // little more than one. Returns `{ id, answers }` or `{ id, error }` per
  // item, in order, and the total cost.
  async function decide(items, { questions, context = null }) {
    let cost = 0;
    const results = await inParallel(
      items,
      JEV_CONCURRENCY,
      async ({ id, text }) => {
        try {
          const result = await decisions(
            { context, text },
            { model: JEV, questions },
          );
          cost += result.usage.cost ?? 0;
          return { id, answers: result.answers };
        } catch (error) {
          return { id, error: String(error) };
        }
      },
    );
    return { results, cost };
  }

  // Find sessions where the user shaped a change, highest relevance first.
  // Return sessions Tau could not assess separately, with the reason.
  async function findSessions(options) {
    const start = toTime(options.since, "since");
    const end = toTime(options.until, "until");
    if (start >= end) throw new Error("since must be before until");
    if (typeof options.change !== "string" || !options.change.trim()) {
      throw new Error("change must describe the change");
    }
    const stats = {
      startedAt: Date.now(),
      since: new Date(start).toISOString(),
      until: new Date(end).toISOString(),
      cost: 0,
    };
    try {
      return await searchSessions(options, start, end, stats);
    } catch (error) {
      stats.error = String(error);
      throw error;
    } finally {
      await recordStats(stats);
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

  // The steps of `findSessions`, counting what each step keeps in `stats`.
  async function searchSessions(
    { change, repository, pullRequest, issues = [], branch },
    start,
    end,
    stats,
  ) {
    const query = changeContext({
      change,
      repository,
      pullRequest,
      issues,
      branch,
    });

    const candidates = new Map();
    for (const attributes of SESSION_SCOPES) {
      let cursor;
      do {
        const page = await history.list({
          attributes,
          since: start,
          until: end,
          limit: 256,
          cursor,
        });
        for (const session of page.sessions) {
          candidates.set(session.sessionId, session);
        }
        if (candidates.size > MAX_CANDIDATES) {
          throw new Error(
            `More than ${MAX_CANDIDATES} sessions overlap the window. Narrow it.`,
          );
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    stats.candidates = candidates.size;
    stats.bySource = {};
    for (const { attributes } of candidates.values()) {
      const source = attributes.telegram_bot
        ? `telegram/${attributes.telegram_bot}`
        : attributes.source;
      stats.bySource[source] = (stats.bySource[source] ?? 0) + 1;
    }

    if (!candidates.size) return { sessions: [], unassessed: [] };

    const screen = await history.find(query, {
      sessionIds: [...candidates.keys()],
      mode: "summary",
    });
    stats.cost += screen.usage?.cost ?? 0;
    stopOnOverload(screen.failed);
    stats.screened =
      candidates.size - screen.unevaluated.length - screen.failed.length;
    stats.passedScreening = screen.matches.length;
    stats.unevaluated = Object.entries(
      Object.groupBy(screen.unevaluated, (item) => item.reason),
    ).map(([reason, items]) => `${reason}=${items.length}`);
    stats.screenErrors = screen.failed;

    // Only a negative screening decision rules a session out.
    const passed = [
      ...screen.matches,
      ...screen.unevaluated,
      ...screen.failed,
    ].map((item) => item.sessionId);
    const result = passed.length
      ? await history.find(query, { sessionIds: passed, mode: "transcript" })
      : { matches: [], unevaluated: [], failed: [] };
    stats.classified =
      passed.length - result.unevaluated.length - result.failed.length;
    stats.cost += result.usage?.cost ?? 0;
    stopOnOverload(result.failed);
    const unassessed = [
      ...result.unevaluated.map(({ sessionId, reason }) =>
        gap(candidates.get(sessionId), reason),
      ),
      ...result.failed.map(({ sessionId, code, message }) =>
        gap(
          candidates.get(sessionId),
          `classification failed (${code}): ${message}`,
        ),
      ),
    ];
    const sessions = result.matches.map(({ sessionId, relevance }) => {
      const session = candidates.get(sessionId);
      return {
        sessionId,
        title: session.summary?.title ?? "untitled",
        attributes: session.attributes,
        createdAt: new Date(session.createdAt).toISOString(),
        updatedAt: new Date(session.updatedAt).toISOString(),
        score: relevance,
      };
    });
    stats.matched = sessions.length;
    stats.unassessed = unassessed;
    return { sessions, unassessed };
  }

  // Append a call's stats for the workflow's log. Writing them must not fail
  // the search, so a failed write only loses the line.
  async function recordStats(stats) {
    if (!statsPath) return;
    try {
      await run(`cat >> '${statsPath}'`, {
        stdin: `${JSON.stringify({ ...stats, endedAt: Date.now() })}\n`,
        timeout: 5000,
      });
    } catch {}
  }

  // Identifiers help distinguish similar changes but do not establish intent.
  function changeContext({ change, repository, pullRequest, issues, branch }) {
    const identifiers = [
      repository && `- Repository: ${repository}`,
      pullRequest && `- Pull request: #${pullRequest}`,
      issues.length &&
        `- Issues: ${issues.map((issue) => (typeof issue === "number" ? `#${issue}` : issue)).join(", ")}`,
      branch && `- Branch: ${branch}`,
    ].filter(Boolean);
    return [
      "Find conversations where the user shaped this change by requesting or planning it, making or confirming a decision about it, or directing its implementation. A passing mention or status report alone does not count.",
      `The change:\n\n${change.trim()}`,
      identifiers.length &&
        `Identifiers that sessions about this change may mention. Sharing only the repository does not make a session about this change.\n\n${identifiers.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  function gap(session, reason) {
    return {
      sessionId: session.sessionId,
      title: session.summary?.title ?? "untitled",
      reason,
    };
  }

  function toTime(value, name) {
    const time = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(time)) {
      throw new Error(`${name} must be an ISO timestamp or epoch milliseconds`);
    }
    return time;
  }

  return { read, entries, transcript, decide, findSessions };
}
