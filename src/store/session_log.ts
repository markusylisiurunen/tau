import { randomUUID } from "node:crypto";
import { type FileHandle, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { AgentState, HistoryEntry } from "../core/agent/agent_runtime.js";
import { buildToolRecoveryUserMessage, completeToolResults } from "../core/agent/tool_recovery.js";
import { isNotLegacyContinuation } from "../core/session/compaction.js";
import { Transcript } from "../core/session/transcript.js";
import {
  getSummaryCompactionMetadataFromMessage,
  hasToolRecoveryMetadata,
} from "../core/utils/user_metadata.js";
import {
  modelMessageSchema,
  modelToolCallSchema,
  modelToolResultMessageSchema,
  type SessionProtocolSnapshot as Snapshot,
  sessionProtocolAgentStateSnapshotSchema,
  sessionSnapshotFields,
} from "../protocol/session_protocol.js";
import {
  conversationEntries,
  type SessionWindowChange,
  validateSessionStoreSnapshot,
} from "./session_store.js";

const id = z.string().min(1);
const header = z.strictObject({
  format: z.literal("tau-session-log"),
  version: z.literal(1),
  sessionId: id,
  executionEnvironment: sessionSnapshotFields.executionEnvironment,
});
// The session picker only needs the environment. Reading transcripts here would make
// opening one session proportional to the entire lifetime of every session.
export async function readSessionHeader(path: string, sessionId: string) {
  const file = await open(path, "r");
  try {
    for await (const line of file.readLines()) {
      const value = header.parse(JSON.parse(line));
      if (value.sessionId !== sessionId) throw new Error("session id mismatch");
      return { executionEnvironment: value.executionEnvironment, lifecycle: "idle" as const };
    }
    throw new Error("missing session log header");
  } finally {
    await file.close();
  }
}

const entry: z.ZodType<HistoryEntry> = z.strictObject({ id, message: modelMessageSchema });
const handoff = z.strictObject({ through: id, entry });
const count = z.int().nonnegative();
const { messages, timeline, turns, agents, tools, facets, operations } = sessionSnapshotFields;
const fields = z
  .object(sessionSnapshotFields)
  .omit({
    revision: true,
    messages: true,
    timeline: true,
    turns: true,
    agents: true,
    tools: true,
    facets: true,
    operations: true,
  })
  .partial()
  .strict();
const callSchema: z.ZodType<ToolCall> = modelToolCallSchema.extend({
  arguments: z.record(z.string(), z.json()),
});
const resultSchema: z.ZodType<ToolResultMessage> = modelToolResultMessageSchema.extend({
  details: z.json().optional(),
});
const recordSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("session"),
    revision: count,
    fields,
    turns: turns.optional(),
    agents: agents.optional(),
    removedAgents: z.array(id).optional(),
    tools: tools.optional(),
    facets: facets.optional(),
    operations: operations.optional(),
    messages: messages.optional(),
    from: count.optional(),
    handoff: handoff.optional(),
    timeline: timeline.optional(),
    timelineFrom: count.optional(),
    incomplete: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("worker"),
    agentId: id,
    state: sessionProtocolAgentStateSnapshotSchema,
    from: count,
    entries: z.array(entry),
    handoff: handoff.optional(),
    incomplete: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("call"),
    agentId: id,
    messageId: id,
    call: callSchema,
  }),
  z.strictObject({ type: z.literal("result"), agentId: id, messageId: id, message: resultSchema }),
  z.strictObject({ type: z.literal("past"), agentId: id, epoch: count, entry }),
]);
type RecordLine = z.infer<typeof recordSchema>;

type SessionLine = Extract<RecordLine, { type: "session" }>;

function changes<T>(previous: Record<string, T> | undefined, next: Record<string, T>) {
  const changed = Object.entries(next).filter(
    ([key, value]) => !isDeepStrictEqual(previous?.[key], value),
  );
  return changed.length ? Object.fromEntries(changed) : undefined;
}

function common<T>(previous: T[] | undefined, next: T[]) {
  let i = 0;
  while (
    previous &&
    i < previous.length &&
    i < next.length &&
    isDeepStrictEqual(previous[i], next[i])
  )
    i++;
  return i;
}

// A streamed call is durable at admission. Its draft and live progress belong only to clients.
function durable(snapshot: Snapshot): Snapshot {
  const messages = snapshot.messages.filter((m) => m.state !== "draft");
  const ids = new Set(messages.map((m) => m.id));
  const tools = Object.fromEntries(
    Object.entries(snapshot.tools).filter(
      ([, tool]) => tool.status !== "streaming" && ids.has(tool.call.messageId),
    ),
  );
  const facets = Object.fromEntries(
    Object.entries(snapshot.facets)
      .filter(([, facet]) => {
        if (facet.subject.type !== "tool") return true;
        const tool = tools[facet.subject.id];
        return tool && tool.status !== "queued" && tool.status !== "running";
      })
      .map(([key, facet]) => {
        const events = facet.data.events;
        return [
          key,
          facet.kind === "tau.tool-ui-events" && Array.isArray(events)
            ? { ...facet, data: { ...facet.data, events: events.slice(-1) } }
            : facet,
        ];
      }),
  );
  for (const [id, tool] of Object.entries(tools)) {
    if (tool.facetIds.some((key) => !Object.hasOwn(facets, key)))
      tools[id] = { ...tool, facetIds: tool.facetIds.filter((key) => Object.hasOwn(facets, key)) };
  }
  const items = snapshot.timeline.items.filter((item) => {
    if (item.type === "message") return ids.has(item.messageId);
    if (item.type === "tool") return Object.hasOwn(tools, item.toolId);
    if (item.type === "notice" && item.notice.subject.type === "tool")
      return Object.hasOwn(tools, item.notice.subject.id);
    return true;
  });
  return { ...snapshot, messages, tools, facets, timeline: { ...snapshot.timeline, items } };
}

function applyHandoff<T extends { id: string; message: unknown }>(
  previous: T[],
  through: string,
  note: T,
): T[] {
  const at = previous.findIndex((item) => item.id === through);
  if (at < 0 || !getSummaryCompactionMetadataFromMessage(note.message as Message))
    throw new Error("invalid handoff boundary or note");
  return [
    note,
    ...previous.slice(at + 1).filter((item) => isNotLegacyContinuation(item as HistoryEntry)),
  ];
}

function sessionChange(
  previous: Snapshot | undefined,
  next: Snapshot,
  through?: string,
): SessionLine {
  const { revision, messages, timeline, turns, agents, tools, operations, facets, ...values } =
    next;
  const fields = Object.fromEntries(
    Object.entries(values).filter(
      ([key, value]) => !previous || !isDeepStrictEqual(previous[key as keyof Snapshot], value),
    ),
  );
  const reset = previous && previous.timeline.epoch !== timeline.epoch;
  if (!!reset !== (through !== undefined)) throw new Error("a window change requires a handoff");
  const removedAgents = Object.keys(previous?.agents ?? {}).filter(
    (id) => !Object.hasOwn(agents, id),
  );
  const note = through ? conversationEntries(next)[0] : undefined;
  if (through && !note) throw new Error("missing handoff entry");
  const from = common(previous?.messages, messages);
  const timelineFrom = common(previous?.timeline.items, timeline.items);
  return {
    type: "session",
    revision,
    fields,
    turns: changes(previous?.turns, turns),
    agents: changes(previous?.agents, agents),
    removedAgents: removedAgents.length ? removedAgents : undefined,
    tools: changes(reset ? undefined : previous?.tools, tools),
    operations: changes(reset ? undefined : previous?.operations, operations),
    facets: changes(reset ? undefined : previous?.facets, facets),
    ...(through && note
      ? { handoff: { through, entry: note } }
      : from !== messages.length || from !== previous?.messages.length
        ? { from, messages: messages.slice(from) }
        : {}),
    ...(timelineFrom !== timeline.items.length ||
    !previous ||
    previous.timeline.sequence !== timeline.sequence ||
    timelineFrom !== previous.timeline.items.length ||
    reset
      ? { timelineFrom, timeline: { ...timeline, items: timeline.items.slice(timelineFrom) } }
      : {}),
  };
}

function workerChange(
  previous: AgentState | undefined,
  next: AgentState,
  through?: string,
): Extract<RecordLine, { type: "worker" }> {
  const { agentId, historyEntries, ...state } = next;
  const from = common(previous?.historyEntries, historyEntries);

  return {
    type: "worker",
    agentId,
    state,
    from,
    entries: through ? [] : historyEntries.slice(from),
    ...(through ? { handoff: { through, entry: historyEntries[0]! } } : {}),
  };
}

function applyEntries<T extends { id: string }>(previous: T[], from: number, added: T[]): T[] {
  if (from > previous.length) throw new Error("missing predecessor in session log");
  return previous.slice(0, from).concat(added);
}

function applySession(previous: Snapshot | undefined, line: SessionLine): Snapshot {
  if (
    (line.from === undefined) !== (line.messages === undefined) ||
    (line.timelineFrom === undefined) !== (line.timeline === undefined) ||
    (line.handoff && line.messages)
  )
    throw new Error("inconsistent session change");
  if (
    previous &&
    (line.timeline && line.timeline.epoch !== previous.timeline.epoch
      ? !line.handoff || line.timeline.epoch !== previous.timeline.epoch + 1
      : !!line.handoff)
  )
    throw new Error("invalid session epoch");
  const reset = line.timeline && line.timeline.epoch !== previous?.timeline.epoch;
  const old = reset ? undefined : previous;
  const next = {
    ...previous,
    ...line.fields,
    revision: line.revision,
    messages: line.handoff
      ? [
          previous!.messages[0]!,
          ...applyHandoff(previous!.messages.slice(1), line.handoff.through, {
            ...line.handoff.entry,
            state: "committed" as const,
            modelVisible: true,
          } as Snapshot["messages"][number]),
        ]
      : line.messages
        ? applyEntries(previous?.messages ?? [], line.from!, line.messages)
        : (previous?.messages ?? []),
    timeline: line.timeline
      ? {
          ...line.timeline,
          items: applyEntries(
            previous?.timeline.items ?? [],
            line.timelineFrom!,
            line.timeline.items,
          ),
        }
      : previous?.timeline,
    turns: { ...previous?.turns, ...line.turns },
    agents: { ...previous?.agents, ...line.agents },
    tools: { ...old?.tools, ...line.tools },
    facets: { ...old?.facets, ...line.facets },
    operations: { ...old?.operations, ...line.operations },
  };
  for (const id of line.removedAgents ?? []) delete next.agents[id];
  if (!previous) return validateSessionStoreSnapshot(next as Snapshot);
  if (line.revision <= previous.revision) throw new Error("session revision did not advance");
  return next as Snapshot;
}

async function readLine(path: string, offset: number, length: number) {
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await file.read(bytes, read, length - read, offset + read);
      if (!bytesRead) throw new Error("incomplete transcript record");
      read += bytesRead;
    }
    return JSON.parse(bytes.toString()) as RecordLine;
  } finally {
    await file.close();
  }
}

function bindEntry(load: (id: string) => Promise<Message>, id: string) {
  return () => load(id);
}

function loader(path: string, offset: number, length: number) {
  return async (id: string): Promise<Message> => {
    const record = await readLine(path, offset, length);
    const entries =
      "handoff" in record && record.handoff
        ? [record.handoff.entry]
        : record.type === "past"
          ? [record.entry]
          : record.type === "session"
            ? record.messages
            : record.type === "worker"
              ? record.entries
              : [];
    const item = entries?.find((e) => e.id === id);
    if (!item) throw new Error("transcript entry no longer available");
    return item.message as Message;
  };
}

type PendingCall = { messageId: string; call: ToolCall; result?: ToolResultMessage };

export class SessionLog {
  snapshot?: Snapshot;
  workers = new Map<string, AgentState>();
  private transcripts = new Map<string, Transcript>();
  private readonly admitted = new Map<string, Map<string, PendingCall>>();
  private offset = 0;
  constructor(
    readonly sessionId: string,
    readonly path: string,
  ) {}

  transcript(agentId: string) {
    let index = this.transcripts.get(agentId);
    if (!index) {
      index = new Transcript();
      this.transcripts.set(agentId, index);
    }
    return index;
  }

  private prepare(line: RecordLine, length: number): () => void {
    const load = loader(this.path, this.offset, length);
    const agentId = line.type === "session" ? this.sessionId : line.agentId;
    const transcript = this.transcript(agentId);
    const advance = () => {
      this.offset += length;
    };
    if (line.type === "past") {
      if (this.snapshot || line.epoch < 1) throw new Error("invalid historical entry");
      const { id, message } = line.entry;
      return () => {
        transcript.restorePast({
          id,
          epoch: line.epoch,
          role: message.role,
          load: bindEntry(load, id),
        });
        advance();
      };
    }
    if (!this.snapshot && line.type !== "session") throw new Error("missing initial session state");
    if (line.type === "call") {
      const calls = this.admitted.get(agentId) ?? new Map<string, PendingCall>();
      if (calls.has(line.call.id)) throw new Error("duplicate admitted tool call");
      return () => {
        calls.set(line.call.id, { messageId: line.messageId, call: line.call });
        this.admitted.set(agentId, calls);
        advance();
      };
    }
    if (line.type === "result") {
      const call = this.admitted.get(agentId)?.get(line.message.toolCallId);
      if (!call || call.messageId !== line.messageId || call.result)
        throw new Error("unexpected buffered tool result");
      return () => {
        call.result = line.message;
        advance();
      };
    }
    let publish: () => void;
    let entries: HistoryEntry[];
    if (line.type === "worker") {
      if (agentId === this.sessionId || (line.handoff && (line.entries.length || line.from)))
        throw new Error("invalid worker record");
      const previous = this.workers.get(agentId)?.historyEntries ?? [];
      entries = line.handoff
        ? applyHandoff(previous, line.handoff.through, line.handoff.entry)
        : applyEntries(previous, line.from, line.entries);
      publish = () =>
        this.workers.set(agentId, { agentId, ...line.state, historyEntries: entries });
    } else {
      const next = applySession(this.snapshot, line);
      if (next.sessionId !== this.sessionId) throw new Error("session id mismatch");
      publish = () => {
        this.snapshot = next;
      };
      if (!line.messages && !line.handoff)
        return () => {
          publish();
          advance();
        };
      entries = conversationEntries(next);
    }
    const ids = new Set(
      line.handoff
        ? [line.handoff.entry.id]
        : (line.type === "worker" ? line.entries : line.messages!).map((e) => e.id),
    );
    const update = transcript.prepare(entries, line.handoff?.through, { ids, load });
    return () => {
      publish();
      if (line.incomplete) transcript.incomplete = true;
      update();
      const calls = this.admitted.get(agentId);
      if (calls?.size)
        for (const { id, message } of entries) {
          if (!ids.has(id)) continue;
          if (message.role === "toolResult") calls.delete(message.toolCallId);
          if (
            message.role === "assistant" &&
            message.stopReason !== "error" &&
            message.stopReason !== "aborted"
          ) {
            // After assistant commit the ordinary runtime recovery owns missing results.
            for (const [key, call] of calls)
              if (call.messageId === id && !call.result) calls.delete(key);
          }
          if (hasToolRecoveryMetadata(message)) calls.clear();
        }
      advance();
    };
  }

  async scan(file: FileHandle, repair: boolean) {
    let rest: Buffer[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        if (end === -1) {
          rest.push(chunk.subarray(start));
          break;
        }
        const bytes = Buffer.concat([...rest, chunk.subarray(start, end)]);
        const line = JSON.parse(decoder.decode(bytes));
        if (this.offset === 0) {
          if (header.parse(line).sessionId !== this.sessionId)
            throw new Error("session id mismatch");
          this.offset = bytes.length + 1;
        } else this.prepare(recordSchema.parse(line), bytes.length + 1)();
        rest = [];
        start = end + 1;
      }
    }
    if (!this.offset || !this.snapshot) throw new Error("missing session header or initial state");
    validateSessionStoreSnapshot(this.snapshot);
    if (rest.length && repair) {
      await file.truncate(this.offset);
      await file.sync();
    }
  }

  async recoverCalls() {
    for (const [agentId, calls] of this.admitted) {
      if (!calls.size) continue;
      const pending = [...calls.values()];
      const previous =
        agentId === this.sessionId
          ? conversationEntries(this.snapshot!)
          : this.workers.get(agentId)?.historyEntries;
      if (!previous) throw new Error("tool call has no conversation");
      const committed = previous.some(
        ({ id, message }) =>
          id === pending[0]!.messageId &&
          message.role === "assistant" &&
          message.stopReason !== "error" &&
          message.stopReason !== "aborted",
      );
      const toolCalls = pending.map((item) => item.call);
      const results = pending.flatMap((item) => (item.result ? [item.result] : []));
      const timestamp = Date.now();
      const messages = committed
        ? results
        : [
            buildToolRecoveryUserMessage({
              errorMessage: "Session interrupted before the response was saved.",
              toolCalls,
              toolResults: completeToolResults(toolCalls, results, timestamp),
              continueOriginalRequest: false,
              timestamp,
            }),
          ];
      const additions = messages.map((message) => ({ id: `history-${randomUUID()}`, message }));
      if (agentId === this.sessionId) {
        const prev = this.snapshot!;
        await this.commit({
          ...prev,
          revision: prev.revision + 1,
          agentState: { ...prev.agentState, revision: prev.agentState.revision + additions.length },
          messages: [
            ...prev.messages,
            ...additions.map((entry) => ({
              ...entry,
              state: "committed" as const,
              modelVisible: true,
            })),
          ],
        });
      } else {
        const prev = this.workers.get(agentId);
        if (prev)
          await this.saveWorker({
            ...prev,
            revision: prev.revision + additions.length,
            historyEntries: [...prev.historyEntries, ...additions],
          });
      }
    }
  }

  private async append(line: RecordLine) {
    const bytes = Buffer.from(`${JSON.stringify(line)}\n`);
    const publish = this.prepare(recordSchema.parse(line), bytes.length);
    const file = await open(this.path, "r+");
    try {
      if ((await file.stat()).size !== this.offset)
        throw new Error("session log changed outside its writer");
      try {
        let written = 0;
        while (written < bytes.length) {
          const { bytesWritten } = await file.write(
            bytes,
            written,
            bytes.length - written,
            this.offset + written,
          );
          if (!bytesWritten) throw new Error("session log write made no progress");
          written += bytesWritten;
        }
        await file.sync();
      } catch (error) {
        await file.truncate(this.offset);
        await file.sync();
        throw error;
      }
      publish();
    } finally {
      await file.close();
    }
  }

  async bufferResult(agentId: string, messageId: string, message: ToolResultMessage) {
    await this.append({ type: "result", agentId, messageId, message });
  }

  async admit(agentId: string, messageId: string, call: ToolCall) {
    await this.append({ type: "call", agentId, messageId, call });
  }
  async saveWorker(state: AgentState, through?: string) {
    const previous = this.workers.get(state.agentId);
    const line = workerChange(previous, state, through);
    if (
      line.handoff &&
      !isDeepStrictEqual(
        applyHandoff(previous!.historyEntries, line.handoff.through, line.handoff.entry),
        state.historyEntries,
      )
    )
      throw new Error("worker handoff changed pending input");
    await this.append(line);
  }

  async commit(snapshot: Snapshot, window?: SessionWindowChange) {
    const next = durable(snapshot);
    const previous = this.snapshot;
    if (!previous) return this.replace(next);
    if (next.revision <= previous.revision) throw new Error("session revision did not advance");
    if (window?.type === "rewind") {
      const at = previous.messages.findIndex((item) => item.id === window.id);
      if (at < 1 || !isDeepStrictEqual(previous.messages.slice(0, at), next.messages))
        throw new Error("invalid rewind boundary");
      return this.replace(next);
    }
    const line = sessionChange(previous, next, window?.through);
    if (line.handoff && !isDeepStrictEqual(applySession(previous, line).messages, next.messages))
      throw new Error("handoff changed pending input");
    if (line.messages) {
      const ids = new Set(next.messages.map((m) => m.id));
      if (previous.messages.some((m) => !ids.has(m.id)))
        throw new Error("removing session messages requires an explicit rewind");
    }
    await this.append(line);
  }

  async replace(next: Snapshot, legacy = false) {
    const path = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const fresh = new SessionLog(this.sessionId, this.path);
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.chmod(0o600);
        const first = `${JSON.stringify({
          format: "tau-session-log",
          version: 1,
          sessionId: this.sessionId,
          executionEnvironment: next.executionEnvironment,
        })}\n`;
        await file.writeFile(first);
        fresh.offset = Buffer.byteLength(first);
        const write = async (line: RecordLine) => {
          const bytes = Buffer.from(`${JSON.stringify(line)}\n`);
          await file.writeFile(bytes);
          fresh.prepare(recordSchema.parse(line), bytes.length)();
        };
        for (const [agentId, transcript] of this.transcripts) {
          if (agentId !== this.sessionId && !Object.hasOwn(next.agents, agentId)) continue;
          for (const item of transcript.items) {
            if (item.epoch === transcript.epoch) break;
            await write({
              type: "past",
              agentId,
              epoch: item.epoch,
              entry: { id: item.id, message: await item.load() },
            });
          }
        }
        const line = sessionChange(undefined, next);
        if (
          this.transcript(this.sessionId).incomplete ||
          (legacy &&
            (next.timeline.epoch > 1 ||
              conversationEntries(next).some((e) =>
                getSummaryCompactionMetadataFromMessage(e.message),
              )))
        )
          line.incomplete = true;
        await write(line);
        for (const [agentId, state] of this.workers) {
          if (!Object.hasOwn(next.agents, agentId)) continue;
          const worker = workerChange(undefined, state);
          if (
            this.transcript(agentId).incomplete ||
            (legacy &&
              state.historyEntries.some((e) => getSummaryCompactionMetadataFromMessage(e.message)))
          )
            worker.incomplete = true;
          await write(worker);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, this.path);
      const directory = await open(dirname(this.path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      this.snapshot = fresh.snapshot;
      this.workers = fresh.workers;
      this.transcripts = fresh.transcripts;
      this.offset = fresh.offset;
    } finally {
      await rm(path, { force: true });
    }
  }
}
