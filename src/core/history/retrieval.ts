import type { HistoryListInput, HistorySessionDescriptor, HistoryTree } from "./types.js";

export const MAX_SESSION_PAGE = 256;
export const MAX_SESSION_BATCH = 64;
export const DEFAULT_READ_LIMIT = 128;
export const MAX_READ_LIMIT = 512;
export const MAX_PAGE_BYTES = 12 * 1024 * 1024;

type Prefix = "" | "history_";
type Row = Record<string, unknown>;

export function sessionMetadata(prefix: Prefix): string {
  return `(SELECT COUNT(*) FROM ${prefix}sessions c WHERE c.parent_session_id = s.session_id) AS child_count,
   (SELECT e.entry_id FROM ${prefix}entries e WHERE e.session_id = s.session_id
    ORDER BY e.position DESC LIMIT 1) AS last_entry_id`;
}

export function sessionFilter(
  prefix: Prefix,
  { parent = "none", attributes, since, until, order }: Omit<HistoryListInput, "limit" | "cursor">,
) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  if (parent === "none") clauses.push("s.parent_session_id IS NULL");
  else if (parent !== "any") {
    clauses.push("s.parent_session_id = ?");
    values.push(parent.sessionId);
  }
  for (const [key, filter] of Object.entries(attributes ?? {})) {
    const condition = typeof filter === "string" ? "a.value = ?" : "INSTR(a.value, ?) > 0";
    clauses.push(
      `EXISTS (SELECT 1 FROM ${prefix}attributes a WHERE a.session_id = s.session_id AND a.key = ? AND ${condition})`,
    );
    values.push(key, typeof filter === "string" ? filter : filter.contains);
  }
  if (since !== undefined) {
    clauses.push("s.updated_at >= ?");
    values.push(since);
  }
  if (until !== undefined) {
    clauses.push("s.created_at < ?");
    values.push(until);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    order: order === "sessionId" ? "s.session_id ASC" : "s.updated_at DESC, s.session_id ASC",
    values,
  };
}

export function descriptorFromRow(row: Row): HistorySessionDescriptor {
  const {
    digest_title: title,
    digest_summary: summary,
    digest_through_entry_id: updatedThroughEntryId,
  } = row;
  return {
    sessionId: String(row.session_id),
    attributes: JSON.parse(String(row.attributes_json)),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(typeof row.parent_session_id === "string"
      ? { parentSessionId: row.parent_session_id }
      : {}),
    childCount: Number(row.child_count),
    lastEntryId: row.last_entry_id === null ? null : String(row.last_entry_id),
    ...(typeof title === "string" &&
    typeof summary === "string" &&
    typeof updatedThroughEntryId === "string"
      ? { digest: { title, summary, updatedThroughEntryId } }
      : {}),
    snippets: [],
  };
}

export function sessionPage<T extends HistorySessionDescriptor>(
  rows: Iterable<Row>,
  limit: number,
  descriptor: (row: Row) => T,
  cursor: (count: number) => string,
) {
  const sessions: T[] = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const row of rows) {
    if (sessions.length === limit) return { sessions, nextCursor: cursor(sessions.length) };
    const session = descriptor(row);
    bytes += encoder.encode(JSON.stringify(session)).byteLength + 1;
    if (sessions.length && bytes > MAX_PAGE_BYTES)
      return { sessions, nextCursor: cursor(sessions.length) };
    sessions.push(session);
  }
  return { sessions };
}

// UNION visits each ID once, even if inconsistent parent links form a cycle.
export function treeQuery(prefix: Prefix): string {
  return `WITH RECURSIVE ancestors(session_id, parent_session_id) AS (
    SELECT session_id, parent_session_id FROM ${prefix}sessions WHERE session_id = ?
    UNION
    SELECT s.session_id, s.parent_session_id FROM ${prefix}sessions s
    JOIN ancestors a ON s.session_id = a.parent_session_id
  ), family(session_id) AS (
    SELECT session_id FROM ancestors
    UNION
    SELECT s.session_id FROM ${prefix}sessions s JOIN family f ON s.parent_session_id = f.session_id
  )
  SELECT s.session_id, s.parent_session_id, s.digest_title FROM family f
  JOIN ${prefix}sessions s ON s.session_id = f.session_id ORDER BY s.created_at, s.session_id`;
}

export function buildTree(rows: Row[], target: string): HistoryTree {
  const nodes = new Map<string, HistoryTree>();
  for (const row of rows) {
    const sessionId = String(row.session_id);
    nodes.set(sessionId, {
      sessionId,
      isTarget: sessionId === target,
      children: [],
      ...(typeof row.digest_title === "string" ? { title: row.digest_title } : {}),
    });
  }
  if (!nodes.has(target)) throw new Error(`history session '${target}' was not found`);
  let root: HistoryTree | undefined;
  for (const row of rows) {
    const node = nodes.get(String(row.session_id))!;
    const parent =
      typeof row.parent_session_id === "string" ? nodes.get(row.parent_session_id) : undefined;
    if (parent) parent.children.push(node);
    else root = node;
  }
  if (!root) throw new Error("history session tree contains a parent cycle");
  return root;
}
