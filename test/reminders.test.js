// Reminder tests: the phrase parser, and the sorted-set store behind a fake
// Upstash. The clock is fixed so "at 4pm" means the same thing on every run.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const reminders = require("../lib/reminders.js");

const DEVICE = "11111111-1111-4111-8111-111111111111";
// 10:00 in Blantyre (UTC+2).
const NOW = Date.parse("2026-12-09T08:00:00Z");
const SCOPE = "shared-check";
// The store checks the real clock, so storage tests stay well ahead of it.
const LATER = Date.now() + 7 * 86400000;

function fakeZSetStore() {
  const sets = new Map();
  global.fetch = async (_url, init) => {
    const [name, ...args] = JSON.parse(init.body);
    const reply = (result) => ({ ok: true, status: 200, json: async () => ({ result }) });
    const fail = (error) => ({ ok: true, status: 200, json: async () => ({ error }) });
    const key = args[0];
    const set = sets.get(key) || new Map();

    if (name === "ZADD") {
      set.set(args[2], Number(args[1]));
      sets.set(key, set);
      return reply(1);
    }
    if (name === "ZCARD") {
      return reply(set.size);
    }
    if (name === "ZRANGE") {
      const sorted = [...set.entries()].sort((a, b) => a[1] - b[1]).map(([member]) => member);
      const start = Number(args[1]);
      const stop = Number(args[2]) === -1 ? sorted.length - 1 : Number(args[2]);
      return reply(sorted.slice(start, stop + 1));
    }
    if (name === "ZRANGEBYSCORE") {
      const max = Number(args[2]);
      const due = [...set.entries()].filter(([, score]) => score <= max).sort((a, b) => a[1] - b[1]).map(([member]) => member);
      return reply(due);
    }
    if (name === "ZREM") {
      let removed = 0;
      for (const member of args.slice(1)) {
        if (set.delete(member)) removed += 1;
      }
      return reply(removed);
    }
    return fail(`ERR unknown command ${name}`);
  };
  return sets;
}

function configure() {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
}

function restoreEnv() {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
}

test("a reminder in a number of minutes is read", () => {
  const parsed = reminders.parseReminderRequest("remind me in 20 minutes to stretch", { now: NOW });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.text, "stretch");
  assert.equal(parsed.dueAt, NOW + 20 * 60000);
});

test("a clock time today is read, with am and pm", () => {
  const evening = reminders.parseReminderRequest("remind me at 4pm to call Mr Banda", { now: NOW });
  assert.equal(evening.text, "call Mr Banda");
  assert.equal(reminders.formatDueAt(evening.dueAt), "Wed 9 Dec, 16:00");

  const afternoon = reminders.parseReminderRequest("remind me at 2:30pm to send the report", { now: NOW });
  assert.equal(reminders.formatDueAt(afternoon.dueAt), "Wed 9 Dec, 14:30");
});

test("a time already gone today moves to tomorrow", () => {
  const parsed = reminders.parseReminderRequest("remind me at 7am to take the tablets", { now: NOW });
  assert.equal(reminders.formatDueAt(parsed.dueAt), "Thu 10 Dec, 07:00");
});

test("tomorrow at a time is read", () => {
  const parsed = reminders.parseReminderRequest("remind me tomorrow at 9 to send the report", { now: NOW });
  assert.equal(parsed.text, "send the report");
  assert.equal(reminders.formatDueAt(parsed.dueAt), "Thu 10 Dec, 09:00");
});

test("a bare hour takes the next reading that is ahead", () => {
  // 10:00 now, so "at 4" is 16:00 today, not 04:00.
  const parsed = reminders.parseReminderRequest("remind me at 4 to water the plants", { now: NOW });
  assert.equal(reminders.formatDueAt(parsed.dueAt), "Wed 9 Dec, 16:00");
});

test("a phrase with no time or no subject is refused", () => {
  assert.match(reminders.parseReminderRequest("remind me to do things", { now: NOW }).error, /when and what/i);
  assert.match(reminders.parseReminderRequest("please remember this", { now: NOW }).error, /Start with "remind me"/i);
  assert.match(reminders.parseReminderRequest("remind me at 4pm to", { now: NOW }).error, /what to remind/i);
  assert.match(reminders.parseReminderRequest("remind me at half past four to go", { now: NOW }).error, /could not read that time/i);
});

test("an address or a link is refused in a reminder", () => {
  assert.equal(reminders.sanitizeReminderText("email me at me@example.com"), "");
  assert.equal(reminders.sanitizeReminderText("read https://example.com"), "");
  assert.equal(reminders.sanitizeReminderText("Call Mr Banda"), "Call Mr Banda");
});

test("reminders round-trip through the store and are claimed once", async () => {
  configure();
  fakeZSetStore();

  const first = await reminders.addReminder(SCOPE, "Call Mr Banda", LATER + 3600000);
  assert.ok(first.id);
  await reminders.addReminder(SCOPE, "Water the plants", LATER + 1800000);

  const listed = await reminders.listReminders(SCOPE);
  assert.deepEqual(listed.map((item) => item.text), ["Water the plants", "Call Mr Banda"]);

  // Nothing is due yet.
  assert.deepEqual(await reminders.claimDueReminders(SCOPE, LATER), []);

  const claimed = await reminders.claimDueReminders(SCOPE, LATER + 2000000);
  assert.deepEqual(claimed.map((item) => item.text), ["Water the plants"]);

  // A second claim cannot deliver the same reminder again.
  assert.deepEqual(await reminders.claimDueReminders(SCOPE, LATER + 2000000), []);

  assert.equal(await reminders.deleteReminder(SCOPE, first.id), true);
  assert.deepEqual(await reminders.listReminders(SCOPE), []);
  restoreEnv();
});

test("a bad time or a missing store just refuses the reminder", async () => {
  configure();
  fakeZSetStore();
  assert.equal(await reminders.addReminder(SCOPE, "Late thing", Date.now() - 1000), null);

  delete process.env.UPSTASH_REDIS_REST_URL;
  assert.deepEqual(await reminders.listReminders(SCOPE), []);
  assert.equal(await reminders.addReminder(SCOPE, "No store", Date.now() + 60000), null);
  restoreEnv();
});

test("the shared scope is used for reminders so every device sees them", async () => {
  configure();
  fakeZSetStore();
  const memory = require("../lib/memory.js");
  process.env.SPECTRA_MEMORY_ID = "shared-reminders";

  const scopeA = memory.resolveScope(DEVICE);
  const scopeB = memory.resolveScope("22222222-2222-4222-8222-222222222222");
  assert.equal(scopeA, scopeB);

  await reminders.addReminder(scopeA, "Shared reminder", LATER + 600000);
  assert.deepEqual((await reminders.listReminders(scopeB)).map((item) => item.text), ["Shared reminder"]);

  delete process.env.SPECTRA_MEMORY_ID;
  restoreEnv();
});
