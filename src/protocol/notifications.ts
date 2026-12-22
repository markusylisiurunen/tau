import { z } from "zod";
import { tokensToBytes } from "../core/utils/token.js";

export const MAX_INBOX_ENTRIES = 256;
export const MAX_INBOX_BYTES = 8 * 1024 * 1024;
export const MAX_NOTIFICATION_BODY_BYTES = tokensToBytes(32_768);

export class InboxFullError extends Error {}
export class NotificationsDisabledError extends Error {}

export const notificationInput = z.strictObject({
  title: z.string().trim().min(1),
  body: z
    .string()
    .refine(
      (body) => Buffer.byteLength(body) <= MAX_NOTIFICATION_BODY_BYTES,
      `notification body exceeds ${MAX_NOTIFICATION_BODY_BYTES} UTF-8 bytes`,
    )
    .optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});
export const notificationBatch = z.union([
  notificationInput,
  z.array(notificationInput).min(1).max(MAX_INBOX_ENTRIES),
]);
export type NotificationBatch = z.infer<typeof notificationBatch>;
export const inboxEntry = notificationInput.extend({
  id: z.string(),
  read: z.boolean(),
  delivered: z.boolean(),
});
export type InboxEntry = z.infer<typeof inboxEntry>;

export function isPendingReminder(entry: InboxEntry): entry is InboxEntry & { at: string } {
  return entry.at !== undefined && !entry.read && !entry.delivered;
}

export const inboxChange = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("add"), entries: z.array(inboxEntry) }),
  z.strictObject({ type: z.literal("read"), id: z.string() }),
  z.strictObject({ type: z.literal("cancel"), id: z.string() }),
  z.strictObject({ type: z.literal("deliver"), ids: z.array(z.string()) }),
]);
export type InboxChange = z.infer<typeof inboxChange>;

// Unchanged entries are shared across revisions, including during log replay.
const entrySizes = new WeakMap<InboxEntry, number>();
function entryBytes(entry: InboxEntry) {
  let bytes = entrySizes.get(entry);
  if (bytes === undefined) {
    bytes = Buffer.byteLength(JSON.stringify(entry));
    entrySizes.set(entry, bytes);
  }
  return bytes;
}

export function updateInbox(entries: InboxEntry[], change: InboxChange): InboxEntry[] {
  if (change.type === "add") {
    const next = entries.concat(change.entries);
    let count = next.length;
    // JSON array brackets and separators, plus each entry.
    let bytes = 2 + Math.max(0, count - 1);
    for (const entry of next) bytes += entryBytes(entry);
    const fits = () => count <= MAX_INBOX_ENTRIES && bytes <= MAX_INBOX_BYTES;
    if (fits()) return next;
    const retained = next.filter((item) => {
      if (fits() || (!item.delivered && !item.read)) return true;
      bytes -= entryBytes(item) + (count > 1 ? 1 : 0);
      count--;
      return false;
    });
    if (!fits())
      throw new InboxFullError("notification inbox full (256 entries or 8 MiB). batch rejected.");
    return retained;
  }
  if (change.type === "cancel") return entries.filter((item) => item.id !== change.id);
  if (change.type === "read")
    return entries.map((item) => (item.id === change.id ? { ...item, read: true } : item));
  const ids = new Set(change.ids);
  return entries.map((item) => (ids.has(item.id) ? { ...item, delivered: true } : item));
}
