import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import { notificationBatch } from "../../protocol/notifications.js";
import type { NotificationInbox } from "../agent/notification_inbox.js";
import { type CodeModePackage, definePackage, method } from "./package.js";

const MAX_JOB_NOTIFICATIONS = 128;
const notificationId = z.string().min(1).max(256);

export function createNotificationsPackage(
  inbox: NotificationInbox,
  source?: { type: "foreground" } | { type: "job" | "automation"; id: string },
): CodeModePackage {
  let sent = 0;
  return definePackage(
    "notifications",
    "Read the session inbox, send notifications or schedule reminders.",
    {
      notify: method(z.tuple([notificationBatch]), async ([input]) => {
        const messages = Array.isArray(input) ? input : [input];
        if (!source)
          throw codeModeError("unavailable", "Notifications are unavailable in this session.");
        if (source.type !== "automation" && sent + messages.length > MAX_JOB_NOTIFICATIONS)
          throw codeModeError(
            "notification_limit",
            `A program can send at most ${MAX_JOB_NOTIFICATIONS} notifications.`,
          );
        sent += messages.length;
        const prefix =
          source.type === "foreground"
            ? ""
            : `${source.type === "job" ? "code job" : "automation"} ${source.id}: `;
        try {
          await inbox.send(messages.map((item) => ({ ...item, title: prefix + item.title })));
        } catch (error) {
          sent -= messages.length;
          throw error;
        }
        return null;
      }),
      list: method(
        z.tuple([
          z
            .strictObject({
              includeRead: z.boolean().optional(),
              includeScheduled: z.boolean().optional(),
            })
            .optional(),
        ]),
        ([options]) =>
          inbox
            .list(options?.includeScheduled)
            .filter((entry) => options?.includeRead || !entry.read)
            .map(({ body: _, ...summary }) => summary),
      ),
      cancel: method(z.tuple([notificationId]), ([id]) => inbox.cancel(id)),
      read: method(z.tuple([notificationId]), async ([id]) => {
        const notification = await inbox.read(id);
        if (!notification) {
          throw codeModeError("unknown_notification", `Unknown notification ${id}.`);
        }
        return notification;
      }),
    },
  );
}
