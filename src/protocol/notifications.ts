import { z } from "zod";

export const notificationInput = z.strictObject({
  title: z.string().trim().min(1),
  body: z.string().optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});
export const notificationBatch = z.union([notificationInput, z.array(notificationInput).min(1)]);
export type NotificationBatch = z.infer<typeof notificationBatch>;
export const inboxEntry = notificationInput.extend({
  id: z.string(),
  read: z.boolean(),
  delivered: z.boolean(),
});
export type InboxEntry = z.infer<typeof inboxEntry>;
export const inboxChange = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("add"), entries: z.array(inboxEntry) }),
  z.strictObject({ type: z.literal("read"), id: z.string() }),
  z.strictObject({ type: z.literal("deliver"), ids: z.array(z.string()) }),
]);
export type InboxChange = z.infer<typeof inboxChange>;
export function updateInbox(entries: InboxEntry[], change: InboxChange): InboxEntry[] {
  if (change.type === "add") {
    const next = entries.concat(change.entries);
    // Retain pending reminders even if many other notifications have arrived.
    let excess = next.length - 256;
    return next.filter((item) => {
      if (excess <= 0 || (!item.read && !item.delivered)) return true;
      excess--;
      return false;
    });
  }
  if (change.type === "read")
    return entries.map((item) => (item.id === change.id ? { ...item, read: true } : item));
  const ids = new Set(change.ids);
  return entries.map((item) => (ids.has(item.id) ? { ...item, delivered: true } : item));
}
