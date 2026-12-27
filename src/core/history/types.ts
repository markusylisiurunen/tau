import type { z } from "zod";
import type {
  historyEntrySchema,
  historySessionDescriptorSchema,
  userContentSchema,
} from "./schema.js";

export type SessionAttributes = Record<string, string>;
export type HistoryAttributeFilter = string | { contains: string };
export type HistoryAttributeFilters = Record<string, HistoryAttributeFilter>;

export type HistoryUserContent = z.infer<typeof userContentSchema>;
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export type HistoryTextEntry = Exclude<HistoryEntry, { type: "tool" }>;
export type HistoryToolEntry = Extract<HistoryEntry, { type: "tool" }>;

export type HistoryDigest = {
  title: string;
  summary: string;
  updatedThroughEntryId: string;
};

export type HistorySessionDescriptor = z.infer<typeof historySessionDescriptorSchema>;

// Absent means "none": only sessions without a parent.
export type HistoryListParent = "none" | "any" | { sessionId: string };

export type HistoryListInput = {
  order?: "sessionId";
  attributes?: HistoryAttributeFilters;
  parent?: HistoryListParent;
  since?: number;
  until?: number;
  limit: number;
  cursor?: string;
};

export type HistoryListResult = {
  sessions: HistorySessionDescriptor[];
  nextCursor?: string;
};

export type HistoryReadInput = {
  sessionId: string;
  limit: number;
} & ({ cursor?: string; afterEntryId?: never } | { afterEntryId: string; cursor?: never });

export type HistoryReadResult = {
  session: HistorySessionDescriptor;
  entries: HistoryEntry[];
  nextCursor?: string;
};

export type HistoryRemoteTarget = {
  endpoint: string;
  apiKey: string;
};

export type HistorySessionRecord = {
  sessionId: string;
  attributes: SessionAttributes;
  createdAt: number;
  parentSessionId?: string;
};

export type HistoryReplicationOperation =
  | {
      id: string;
      sessionId: string;
      type: "create";
      session: HistorySessionRecord;
    }
  | {
      id: string;
      sessionId: string;
      type: "append";
      entries: HistoryEntry[];
    };

export type HistoryTree = {
  sessionId: string;
  title?: string;
  isTarget: boolean;
  children: HistoryTree[];
};

export interface HistoryQuery {
  sessions(sessionIds: string[], signal?: AbortSignal): Promise<HistorySessionDescriptor[]>;
  get(sessionId: string, entryId: string, signal?: AbortSignal): Promise<HistoryEntry>;
  tree(sessionId: string, signal?: AbortSignal): Promise<HistoryTree>;
  list(input: HistoryListInput, signal?: AbortSignal): Promise<HistoryListResult>;
  read(input: HistoryReadInput, signal?: AbortSignal): Promise<HistoryReadResult>;
}
