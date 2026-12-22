import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import { notificationBatch } from "../../protocol/notifications.js";
import type { NotificationInbox } from "../agent/notification_inbox.js";
import type { AutomationRun } from "../automations.js";
import { type CodeModePackage, definePackage, method } from "./package.js";

export type ProgramSource =
  { type: "foreground" } | { type: "job"; id: string } | { type: "automation"; run: AutomationRun };

const notificationId = z.string().min(1).max(256);

export function createNotificationsPackage(
  inbox: NotificationInbox,
  source?: ProgramSource,
): CodeModePackage {
  return definePackage(
    "notifications",
    "Read the session inbox, send notifications or schedule reminders.",
    {
      notify: method(z.tuple([notificationBatch]), async ([input]) => {
        const messages = Array.isArray(input) ? input : [input];
        if (!source)
          throw codeModeError("unavailable", "Notifications are unavailable in this session.");
        const prefix =
          source.type === "foreground"
            ? ""
            : source.type === "job"
              ? `code job ${source.id}: `
              : `automation ${source.run.instanceId}: `;
        await inbox.send(messages.map((item) => ({ ...item, title: prefix + item.title })));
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
