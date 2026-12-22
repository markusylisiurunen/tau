import { expect, it, vi } from "vitest";
import { runTauCodeMode } from "../dist/code_mode/runtime.js";
import {
  createMemoryInboxStore,
  NotificationInbox,
} from "../dist/core/agent/notification_inbox.js";
import { createNotificationsPackage } from "../dist/core/code_mode/notifications.js";

it("runs the documented read loop over a full inbox through the Code Mode bridge", async () => {
  const inbox = new NotificationInbox(createMemoryInboxStore());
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
  const store = createMemoryInboxStore();
  const inbox = new NotificationInbox(store);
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
  await store.commit({ type: "deliver", ids: signal.map((item) => item.id) });
  const second = inbox.list()[1].id;
  expect(inbox.hasUndelivered()).toBe(true);
  expect(inbox.signal().map((entry) => entry.id)).toEqual([second]);
  expect(await read(first)).toMatchObject({ id: first, read: true, body: "details" });
  expect(inbox.list()[0]).toMatchObject({ read: true, body: "details" });
  expect((await list()).map((entry) => entry.id)).toEqual([second]);
  expect((await list({ includeRead: true })).map((entry) => entry.id)).toEqual([first, second]);
  expect(inbox.signal().map((entry) => entry.id)).toEqual([second]);
  await store.commit({ type: "deliver", ids: [second] });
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
  const store = createMemoryInboxStore();
  const inbox = new NotificationInbox(store);
  const { api } = createNotificationsPackage(inbox, { type: "foreground" });
  const send = (input) => api.notify([input], { signal: new AbortController().signal });
  await send(Array.from({ length: 256 }, (_, i) => ({ title: `scheduled notification ${i}` })));
  const pending = inbox.signal();
  expect(pending).toHaveLength(256);
  await expect(send({ title: "overflow" })).rejects.toThrow();
  await store.commit({ type: "deliver", ids: [pending[1].id] });
  await expect(send([{ title: "one" }, { title: "two" }])).rejects.toThrow();
  expect(inbox.list()).toHaveLength(256);
  await send({ title: "last" });
  expect(inbox.signal().map((item) => item.title)).toEqual([
    "scheduled notification 0",
    ...pending.slice(2).map((item) => item.title),
    "last",
  ]);
});

it("rejects excess UTF-8 bytes before accepting any part of a notification batch", async () => {
  const inbox = new NotificationInbox(createMemoryInboxStore());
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

it("blocks delivery and duplicate cancellation while a reminder cancellation is saving", async () => {
  vi.useFakeTimers();
  const store = createMemoryInboxStore();
  const inbox = new NotificationInbox(store);
  const write = Promise.withResolvers();
  try {
    await inbox.send({ title: "later", at: new Date(Date.now() + 1000).toISOString() });
    const [{ id }] = inbox.list(true);
    vi.spyOn(store, "commit").mockReturnValueOnce(write.promise);
    const pending = inbox.cancel(id);
    expect(await inbox.cancel(id)).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(inbox.signal()).toBeUndefined();
    write.reject(new Error("disk full"));
    await expect(pending).rejects.toThrow();
    expect(inbox.signal()).toMatchObject([{ id }]);
  } finally {
    inbox.dispose();
    vi.useRealTimers();
  }
});

it("does not rearm the inbox when a pending reminder write finishes after disposal", async () => {
  vi.useFakeTimers();
  const write = Promise.withResolvers();
  let entries = [];
  const inbox = new NotificationInbox({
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
  const inbox = new NotificationInbox(createMemoryInboxStore());
  try {
    const at = new Date(Date.now() + 60_000).toISOString();
    const delivered = [];
    inbox.subscribe(() => {
      const delivery = inbox.signal();
      if (delivery) delivered.push(delivery);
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
