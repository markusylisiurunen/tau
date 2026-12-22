import { expect, it, vi } from "vitest";
import {
  createNotificationDelivery,
  NotificationInbox,
} from "../dist/core/agent/notification_inbox.js";
import { createNotificationsPackage } from "../dist/core/code_mode/notifications.js";

it("keeps unread and delivery state separate across package reads and concurrent arrivals", async () => {
  const inbox = new NotificationInbox();
  const { api } = createNotificationsPackage(inbox);
  const context = { signal: new AbortController().signal };
  const list = (options) => api.list(options ? [options] : [], context);
  const read = (id) => api.read([id], context);
  inbox.add("first", "details");
  const [first] = inbox.list().map((entry) => entry.id);
  await list();
  expect(inbox.list()[0].read).toBe(false);
  const signal = inbox.signal();
  inbox.add("second");
  inbox.delivered(signal);
  const second = inbox.list()[1].id;
  expect(inbox.hasUndelivered()).toBe(true);
  expect(inbox.signal().map((entry) => entry.id)).toEqual([first, second]);
  expect(await read(first)).toMatchObject({ id: first, read: true, body: "details" });
  expect(inbox.list()[0]).toMatchObject({ read: true, body: "details" });
  expect((await list()).map((entry) => entry.id)).toEqual([second]);
  expect((await list({ includeRead: true })).map((entry) => entry.id)).toEqual([first, second]);
  expect(inbox.signal().map((entry) => entry.id)).toEqual([second]);
  inbox.delivered(inbox.signal());
  expect(inbox.signal()).toBeUndefined();
  expect(inbox.list()[1].read).toBe(false);
  await expect(read("missing")).rejects.toMatchObject({ code: "unknown_notification" });
  inbox.add("third");
  await read(second);
  await read(inbox.list()[2].id);
  expect(inbox.signal()).toBeUndefined();
  expect(inbox.list()).toHaveLength(3);
});

it("keeps pending entries and full bodies while bounding titles and delivery size", () => {
  const inbox = new NotificationInbox();
  inbox.add("first");
  const first = inbox.list()[0].id;
  for (let i = 0; i < 256; i++) inbox.add("x".repeat(1024), "y".repeat(16384));
  expect(inbox.list()).toHaveLength(257);
  expect(inbox.read(first)).toMatchObject({ read: true });
  const delivery = createNotificationDelivery(inbox.signal());
  expect(delivery.listed.map((entry) => entry.id)).toEqual(
    inbox
      .list()
      .slice(-32)
      .map((entry) => entry.id),
  );
  expect(delivery.omitted).toBe(256 - 32);
  // History from before a restart names old IDs, so a new inbox must not reuse them.
  const restarted = new NotificationInbox();
  restarted.add("first");
  expect(restarted.list()[0].id).not.toBe(first);
  expect(
    inbox
      .list()
      .slice(1)
      .every((entry) => entry.title.length < 1024 && entry.body.length === 16384),
  ).toBe(true);
});

it("limits explicit notifications per job, including concurrent sends", async () => {
  const inbox = new NotificationInbox();
  const sender = (id) => {
    const { api } = createNotificationsPackage(inbox, { type: "job", id });
    return () => api.notify([{ title: "event" }], { signal: new AbortController().signal });
  };
  const send = sender("first");
  await Promise.all(Array.from({ length: 128 }, send));
  await expect(send()).rejects.toMatchObject({ code: "notification_limit" });
  await sender("second")();
  expect(inbox.list()).toHaveLength(129);
});

it("wakes once when a batch is due and does not include future reminders in earlier turns", async () => {
  vi.useFakeTimers();
  const inbox = new NotificationInbox();
  try {
    const at = new Date(Date.now() + 60_000).toISOString();
    const delivered = [];
    inbox.subscribe(() => {
      const items = inbox.signal();
      if (items) delivered.push(items);
    });
    const { api } = createNotificationsPackage(inbox, { type: "foreground" });
    await api.notify(
      [
        [
          { title: "one", at },
          { title: "two", at },
        ],
      ],
      { signal: new AbortController().signal },
    );
    expect(inbox.list()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toMatchObject([[{ title: "one" }, { title: "two" }]]);
  } finally {
    inbox.dispose();
    vi.useRealTimers();
  }
});
