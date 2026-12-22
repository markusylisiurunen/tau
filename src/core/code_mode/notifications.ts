import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import { notificationBatch } from "../../protocol/notifications.js";
import type { NotificationInbox } from "../agent/notification_inbox.js";
import { type CodeModePackage, definePackage, method } from "./package.js";

const MAX_JOB_NOTIFICATIONS = 128;

export function createNotificationsPackage(
  inbox: NotificationInbox,
  source?: { type: "foreground" } | { type: "job" | "automation"; id: string },
): CodeModePackage {
  let sent = 0;
  return definePackage(
    "notifications",
    "Read the session inbox, schedule reminders, or send notifications from background jobs and automations.",
    {
      notify: method(z.tuple([notificationBatch]), async ([input]) => {
        const messages = Array.isArray(input) ? input : [input];
        if (!source || (source.type === "foreground" && !messages.every((item) => item.at)))
          throw codeModeError(
            "unavailable",
            "Immediate notifications require a background job or automation with notifications enabled.",
          );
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
        inbox.send(messages.map((item) => ({ ...item, title: prefix + item.title })));
        await inbox.flushed();
        return null;
      }),
      list: method(
        z.tuple([z.strictObject({ includeRead: z.boolean().optional() }).optional()]),
        ([options]) =>
          inbox
            .list()
            .filter((entry) => options?.includeRead || !entry.read)
            .map(({ id, title, read }) => ({ id, title, read })),
      ),
      read: method(z.tuple([z.string().min(1).max(256)]), async ([id]) => {
        const notification = inbox.read(id);
        if (!notification) {
          throw codeModeError("unknown_notification", `Unknown notification ${id}.`);
        }
        await inbox.flushed();
        return notification;
      }),
    },
  );
}
