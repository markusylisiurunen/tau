import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import { MAX_NOTIFICATIONS, type NotificationInbox } from "../agent/notification_inbox.js";
import { type CodeModePackage, definePackage, method } from "./package.js";

const MAX_JOB_NOTIFICATIONS = 16;

export function createNotificationsPackage(
  inbox: NotificationInbox,
  jobId?: string,
): CodeModePackage {
  let sent = 0;
  return definePackage(
    "notifications",
    "Read notifications from workers and code jobs, or notify yourself from a background code job.",
    {
      notify: method(
        z.tuple([z.strictObject({ title: z.string().trim().min(1), body: z.string().optional() })]),
        ([{ title, body }]) => {
          if (!jobId)
            throw codeModeError(
              "unavailable",
              "Only background code jobs of the main agent in sessions with notifications enabled can notify.",
            );
          if (sent >= MAX_JOB_NOTIFICATIONS)
            throw codeModeError(
              "notification_limit",
              `A code job can send at most ${MAX_JOB_NOTIFICATIONS} notifications.`,
            );
          sent++;
          inbox.add(`code job ${jobId}: ${title}`, body);
          return null;
        },
      ),
      list: method(
        z.tuple([z.strictObject({ includeRead: z.boolean().optional() }).optional()]),
        ([options]) =>
          inbox
            .list()
            .filter((entry) => options?.includeRead || !entry.read)
            .map(({ id, title, read }) => ({ id, title, read })),
      ),
      read: method(z.tuple([z.string().min(1).max(256)]), ([id]) => {
        const notification = inbox.read(id);
        if (!notification) {
          throw codeModeError(
            "unknown_notification",
            `Unknown notification ${id}. Only the ${MAX_NOTIFICATIONS} newest are kept, and none survive a restart.`,
          );
        }
        return notification;
      }),
    },
  );
}
