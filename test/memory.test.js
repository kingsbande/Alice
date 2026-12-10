// Memory store tests. Upstash is replaced by an in-process fake that answers the
// same REST command shapes, so scope choice, the set layout and the one-time
// copy of a device's old facts are all checked without a network call.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const memory = require("../lib/memory.js");

const URL_ENV = "UPSTASH_REDIS_REST_URL";
const TOKEN_ENV = "UPSTASH_REDIS_REST_TOKEN";
const SCOPE_ENV = "SPECTRA_MEMORY_ID";

const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const DEVICE_B = "22222222-2222-4222-8222-222222222222";

function fakeRedis(seed = {}) {
  const keys = new Map();
  for (const [key, value] of Object.entries(seed)) {
    keys.set(key, { type: "string", value: JSON.stringify(value) });
  }

  global.fetch = async (_url, init) => {
    const [name, ...args] = JSON.parse(init.body);
    const reply = (result) => ({ ok: true, status: 200, json: async () => ({ result }) });
    const fail = (error) => ({ ok: true, status: 200, json: async () => ({ error }) });
    const entry = keys.get(args[0]);

    if (name === "TYPE") return reply(entry ? entry.type : "none");
    if (name === "GET") {
      if (!entry) return reply(null);
      if (entry.type !== "string") return fail("WRONGTYPE Operation against a key holding the wrong kind of value");
      return reply(entry.value);
    }
    if (name === "SET") {
      keys.set(args[0], { type: "string", value: String(args[1]) });
      return reply("OK");
    }
    if (name === "DEL") {
      return reply(keys.delete(args[0]) ? 1 : 0);
    }
    if (name === "SMEMBERS") {
      if (!entry) return reply([]);
      if (entry.type !== "set") return fail("WRONGTYPE Operation against a key holding the wrong kind of value");
      return reply([...entry.value]);
    }
    if (name === "SADD") {
      if (!entry) keys.set(args[0], { type: "set", value: new Set() });
      const target = keys.get(args[0]);
      if (target.type !== "set") return fail("WRONGTYPE Operation against a key holding the wrong kind of value");
      let added = 0;
      for (const member of args.slice(1)) {
        if (!target.value.has(member)) {
          target.value.add(member);
          added += 1;
        }
      }
      return reply(added);
    }
    if (name === "SREM") {
      if (!entry || entry.type !== "set") return reply(0);
      let removed = 0;
      for (const member of args.slice(1)) {
        if (entry.value.delete(member)) removed += 1;
      }
      return reply(removed);
    }
    return fail(`ERR unknown command ${name}`);
  };

  return keys;
}

function configure(scope) {
  process.env[URL_ENV] = "https://redis.example";
  process.env[TOKEN_ENV] = "test-token";
  if (scope === undefined) delete process.env[SCOPE_ENV];
  else process.env[SCOPE_ENV] = scope;
}

function restoreEnv() {
  delete process.env[URL_ENV];
  delete process.env[TOKEN_ENV];
  delete process.env[SCOPE_ENV];
}

function factMember(text, extra = {}) {
  return JSON.stringify({ id: extra.id || `fact-${text.length}`, text, createdAt: extra.createdAt || 1, source: extra.source || "user" });
}

test("no shared id keeps memory per device", () => {
  configure(undefined);
  assert.equal(memory.isSharedMemory(), false);
  assert.equal(memory.resolveScope(DEVICE_A), DEVICE_A);
  assert.equal(memory.resolveScope(DEVICE_B), DEVICE_B);
  assert.equal(memory.resolveScope("not-a-uuid"), "");
  restoreEnv();
});

test("a shared id gives every device the same scope", () => {
  const shared = "6f0c1f0e-0f1f-4a1f-9a1f-2b3c4d5e6f70";
  configure(shared);
  assert.equal(memory.isSharedMemory(), true);
  assert.equal(memory.resolveScope(DEVICE_A), shared);
  assert.equal(memory.resolveScope(DEVICE_B), shared);
  restoreEnv();
});

test("a malformed shared id falls back to per-device memory", () => {
  for (const bad of ["short", "has space in it", "semi;colon;and;things", "x".repeat(80)]) {
    configure(bad);
    assert.equal(memory.isSharedMemory(), false, bad);
    assert.equal(memory.resolveScope(DEVICE_A), DEVICE_A);
    restoreEnv();
  }
});

test("facts round-trip through a set, with no duplicates", async () => {
  configure(undefined);
  fakeRedis();

  await memory.addFact(DEVICE_A, "Lives in Blantyre");
  await memory.addFact(DEVICE_A, "lives in blantyre");
  const facts = await memory.addFact(DEVICE_A, "Works nights");

  assert.equal(facts.length, 2);
  assert.deepEqual(facts.map((fact) => fact.text), ["Lives in Blantyre", "Works nights"]);

  const removed = await memory.deleteFact(DEVICE_A, facts[0].id);
  assert.deepEqual(removed.map((fact) => fact.text), ["Works nights"]);

  assert.deepEqual(await memory.clearFacts(DEVICE_A), []);
  assert.deepEqual(await memory.getFacts(DEVICE_A), []);
  restoreEnv();
});

test("a bucket saved as a plain JSON array is converted in place", async () => {
  configure(undefined);
  const keys = fakeRedis({
    [`alice:v1:${DEVICE_A}:facts`]: [{ id: "fact-old", text: "Plays guitar", createdAt: 5 }],
  });

  const facts = await memory.getFacts(DEVICE_A);
  assert.deepEqual(facts.map((fact) => fact.text), ["Plays guitar"]);
  assert.equal(keys.get(`alice:v1:${DEVICE_A}:facts`).type, "set");
  restoreEnv();
});

test("a device's old facts are copied into the shared bucket once", async () => {
  const shared = "shared-scope-1";
  configure(shared);
  const keys = fakeRedis({
    [`alice:v1:${DEVICE_A}:facts`]: [{ id: "fact-a", text: "Lives in Blantyre", createdAt: 1 }],
    [`alice:v1:${DEVICE_B}:facts`]: [{ id: "fact-b", text: "Works nights", createdAt: 2 }],
  });

  const first = await memory.getSnapshot(shared, DEVICE_A);
  assert.deepEqual(first.facts.map((fact) => fact.text), ["Lives in Blantyre"]);
  assert.equal(first.shared, true);

  // A second visit from the same device must not copy anything again.
  const again = await memory.getSnapshot(shared, DEVICE_A);
  assert.equal(again.facts.length, 1);

  // The other device adds its own facts to the same bucket.
  const second = await memory.getSnapshot(shared, DEVICE_B);
  assert.deepEqual(second.facts.map((fact) => fact.text), ["Lives in Blantyre", "Works nights"]);
  assert.equal(keys.get(`alice:v1:${shared}:migrated:${DEVICE_B}`).value, "1");
  restoreEnv();
});

test("the transcript stays with the device while facts are shared", async () => {
  const shared = "shared-scope-2";
  configure(shared);
  fakeRedis({
    [`alice:v1:${DEVICE_A}:transcript`]: [{ role: "user", content: "hello", at: 1 }],
  });

  const snapshot = await memory.getSnapshot(shared, DEVICE_A);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.transcript.length, 1);
  assert.equal(snapshot.transcript[0].content, "hello");

  const other = await memory.getSnapshot(shared, DEVICE_B);
  assert.deepEqual(other.transcript, []);
  restoreEnv();
});

test("without Redis the snapshot reports an unavailable store", async () => {
  delete process.env[URL_ENV];
  delete process.env[TOKEN_ENV];
  delete process.env[SCOPE_ENV];

  const snapshot = await memory.getSnapshot(DEVICE_A, DEVICE_A);
  assert.deepEqual(snapshot, { available: false, shared: false, facts: [], transcript: [] });
  restoreEnv();
});
