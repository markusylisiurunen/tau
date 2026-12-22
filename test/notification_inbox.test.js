import { expect, it, vi } from "vitest";
import { runTauCodeMode } from "../dist/code_mode/runtime.js";
import { NotificationInbox } from "../dist/core/agent/notification_inbox.js";
import { createNotificationsPackage } from "../dist/core/code_mode/notifications.js";

it("runs the documented read loop over a full inbox through the Code Mode bridge", async () => {
  const inbox = new NotificationInbox();
  inbox.add("job finished");
  await inbox.send(
    Array.from({ length: 255 }, (_, i) => ({ title: String(i), body: `body-${i}` })),
  );
  const pkg = createNotificationsPackage(inbox);
  const code = pkg.documentation.split("```js\n")[1].split("```")[0];
  const result = await runTauCodeMode({ packages: [pkg], timeoutMs: 10000, code });
  expect(result.status).toBe("succeeded");
  expect(inbox.list().every((item) => item.read)).toBe(true);
  expect(result.result.content[0].text).toContain("body-254");
});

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
  expect(inbox.signal().map((entry) => entry.id)).toEqual([second]);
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

it("presents every pending title once and evicts only delivered entries for a new batch", async () => {
  const inbox = new NotificationInbox();
  await inbox.send(Array.from({ length: 256 }, (_, i) => ({ title: String(i) })));
  const pending = inbox.signal();
  expect(pending).toHaveLength(256);
  await expect(inbox.send({ title: "overflow" })).rejects.toThrow();
  inbox.delivered([pending[1]]);
  await expect(inbox.send([{ title: "one" }, { title: "two" }])).rejects.toThrow();
  expect(inbox.list()).toHaveLength(256);
  await inbox.send({ title: "last" });
  expect(inbox.signal().map((item) => item.title)).toEqual([
    "0",
    ...pending.slice(2).map((item) => item.title),
    "last",
  ]);
});

it("rejects excess UTF-8 bytes before accepting any part of a notification batch", async () => {
  const inbox = new NotificationInbox();
  const body = "€".repeat(65536);
  const entry = { title: "x".repeat(1024), body };
  await expect(inbox.send([entry, { ...entry, body: `${body}!` }])).rejects.toThrow();
  expect(inbox.list()).toEqual([]);
  await inbox.send(Array(42).fill(entry));
  await expect(inbox.send(entry)).rejects.toThrow();
  const [first] = inbox.list();
  expect(first.title.length).toBeLessThan(1024);
  expect((await inbox.read(first.id)).body).toBe(body);
  await inbox.send(entry);
  expect(inbox.list()).toHaveLength(42);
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

it("does not rearm the inbox when a pending reminder write finishes after disposal", async () => {
  vi.useFakeTimers();
  const inbox = new NotificationInbox();
  const write = Promise.withResolvers();
  let entries = [];
  inbox.bind({
    entries: () => entries,
    commit: async (change) => {
      await write.promise;
      entries = change.entries;
    },
  });
  try {
    const pending = inbox.send({ title: "later", at: new Date(Date.now() + 60000).toISOString() });
    inbox.dispose();
    write.resolve();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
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
          { title: "cancel me", at: new Date(Date.now() + 30000).toISOString() },
        ],
      ],
      { signal: new AbortController().signal },
    );
    const context = { signal: new AbortController().signal };
    expect(await api.list([], context)).toEqual([]);
    const scheduled = await api.list([{ includeScheduled: true }], context);
    expect(scheduled).toHaveLength(3);
    expect(scheduled[0].at).toBe(at);
    expect(await api.cancel([scheduled[2].id], context)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await api.cancel([scheduled[0].id], context)).toBe(false);
    expect(delivered).toMatchObject([[{ title: "one" }, { title: "two" }]]);
  } finally {
    inbox.dispose();
    vi.useRealTimers();
  }
});
