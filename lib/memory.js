// Durable memory for Alice: a short list of facts plus the recent conversation,
// stored in Upstash Redis over its REST API.
//
// Upstash is called with plain fetch rather than a client library for the same
// reason Tavily is: one HTTP POST, no connection pool, nothing to install on a
// serverless platform. If the two environment variables are missing, every
// function here reports the store as unavailable and callers fall back to
// browser storage instead of failing.
//
// Facts live in one bucket per *scope*. The scope is chosen on the server:
// SPECTRA_MEMORY_ID when it is set (so every device shares the same facts), and
// the browser's device id when it is not (the original per-device behaviour).

const { command, isRedisConfigured, readJson, writeJson } = require("./redis.js");

const KEY_PREFIX = "alice:v1";
const MAX_FACTS = 40;
const MAX_FACT_LENGTH = 240;
const MAX_FACT_TOTAL = 900;
const MAX_TRANSCRIPT_ENTRIES = 60;
const MAX_TRANSCRIPT_CHARS = 2000;
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHARED_SCOPE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const SOURCES = new Set(["user", "auto", "migrated"]);
const EMAIL_ADDRESS_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;

function isMemoryConfigured() {
  return isRedisConfigured();
}

function isValidDeviceId(value) {
  return typeof value === "string" && DEVICE_ID_PATTERN.test(value);
}

// A short, plain id that names one bucket. Anything odd in the variable is
// ignored, so a typo falls back to per-device memory instead of failing.
function sharedScope() {
  const value = typeof process.env.SPECTRA_MEMORY_ID === "string"
    ? process.env.SPECTRA_MEMORY_ID.trim()
    : "";
  return SHARED_SCOPE_PATTERN.test(value) ? value : "";
}

function isSharedMemory() {
  return Boolean(sharedScope());
}

// The bucket the facts live in: shared when the variable is set, this device
// otherwise. Callers never pass a scope from the client.
function resolveScope(deviceId) {
  return sharedScope() || (isValidDeviceId(deviceId) ? deviceId : "");
}

function factsKey(scope) {
  return `${KEY_PREFIX}:${scope}:facts`;
}

function transcriptKey(deviceId) {
  return `${KEY_PREFIX}:${deviceId}:transcript`;
}

function migrationKey(scope, deviceId) {
  return `${KEY_PREFIX}:${scope}:migrated:${deviceId}`;
}

// ---------------------------------------------------------------- sanitising

function sanitizeFactText(value) {
  if (typeof value !== "string") return "";
  const text = value
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^that\s+/i, "");
  if (!text || text.length < 3) return "";
  if (EMAIL_ADDRESS_PATTERN.test(text) || URL_PATTERN.test(text)) return "";
  return [...text].slice(0, MAX_FACT_LENGTH).join("").trim();
}

function normalizeFactList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const facts = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const text = sanitizeFactText(item.text);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push({
      id: typeof item.id === "string" && item.id.length <= 64 ? item.id : newFactId("fact"),
      text,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      source: SOURCES.has(item.source) ? item.source : "user",
    });
    if (facts.length >= MAX_FACTS) break;
  }
  return facts;
}

function newFactId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// One set member, written with a fixed key order so the same fact always
// serialises to the same string and can be removed again with SREM.
function serializeFact(fact) {
  return JSON.stringify({
    id: fact.id,
    text: fact.text,
    createdAt: fact.createdAt,
    source: SOURCES.has(fact.source) ? fact.source : "user",
  });
}

function normalizeTranscript(value) {
  if (!Array.isArray(value)) return [];
  const entries = [];
  for (const item of value) {
    if (!item || (item.role !== "user" && item.role !== "assistant")) continue;
    if (typeof item.content !== "string") continue;
    const content = item.content.replace(/\s+/g, " ").trim().slice(0, MAX_TRANSCRIPT_CHARS);
    if (!content) continue;
    entries.push({
      role: item.role,
      content,
      at: Number.isFinite(item.at) ? item.at : Date.now(),
    });
  }
  return entries.slice(-MAX_TRANSCRIPT_ENTRIES);
}

// ------------------------------------------------------------------- reading

// Raw set members for a scope. A bucket written before this change holds one
// JSON array in a plain string; it is converted to a set in place, once.
async function readFactMembers(scope) {
  const key = factsKey(scope);
  const type = await command(["TYPE", key]);

  if (type === "set") {
    const members = await command(["SMEMBERS", key]);
    return Array.isArray(members) ? members.filter((item) => typeof item === "string") : [];
  }

  if (type === "string") {
    const facts = normalizeFactList(await readJson(key));
    await command(["DEL", key]);
    if (!facts.length) return [];
    const members = facts.map(serializeFact);
    await command(["SADD", key, ...members]);
    return members;
  }

  return [];
}

function parseMembers(members) {
  const parsed = [];
  for (const member of members) {
    try {
      const fact = JSON.parse(member);
      if (fact && typeof fact === "object") parsed.push(fact);
    } catch {
      // Skip anything that is not one of our facts.
    }
  }
  return normalizeFactList(parsed).sort((a, b) => a.createdAt - b.createdAt).slice(-MAX_FACTS);
}

async function getFacts(scope) {
  if (!scope || !isMemoryConfigured()) return [];
  return parseMembers(await readFactMembers(scope));
}

async function getTranscript(deviceId) {
  if (!isValidDeviceId(deviceId) || !isMemoryConfigured()) return [];
  return normalizeTranscript(await readJson(transcriptKey(deviceId)));
}

// First read on a device after SPECTRA_MEMORY_ID is set: copy the facts that
// device already had into the shared bucket. Runs once per device, marked in
// Redis, so a second visit cannot duplicate them.
async function adoptDeviceFacts(scope, deviceId) {
  const shared = sharedScope();
  if (!shared || !isValidDeviceId(deviceId) || scope !== shared) return false;

  const marker = migrationKey(scope, deviceId);
  if (await command(["GET", marker])) return false;

  const known = new Set((await getFacts(scope)).map((fact) => fact.text.toLowerCase()));
  const own = await getFacts(deviceId);
  const adopt = own.filter((fact) => !known.has(fact.text.toLowerCase())).slice(0, MAX_FACTS);
  if (adopt.length) {
    await command(["SADD", factsKey(scope), ...adopt.map((fact) => serializeFact({ ...fact, source: "migrated" }))]);
  }

  await command(["SET", marker, "1"]);
  return adopt.length > 0;
}

async function getSnapshot(scope, deviceId) {
  if (!scope || !isMemoryConfigured()) {
    return { available: false, shared: isSharedMemory(), facts: [], transcript: [] };
  }
  try {
    await adoptDeviceFacts(scope, deviceId).catch(() => false);
    const [facts, transcript] = await Promise.all([getFacts(scope), getTranscript(deviceId)]);
    return { available: true, shared: isSharedMemory(), facts, transcript };
  } catch (error) {
    console.warn(`[alice memory] read failed: ${error.name === "AbortError" ? "timeout" : "error"}`);
    return { available: false, shared: isSharedMemory(), facts: [], transcript: [] };
  }
}

// ------------------------------------------------------------------- writing

async function addFact(scope, text) {
  const clean = sanitizeFactText(text);
  if (!clean || !scope) return null;

  const existing = await getFacts(scope);
  const duplicate = existing.find((fact) => fact.text.toLowerCase() === clean.toLowerCase());
  if (duplicate) return existing;

  const key = factsKey(scope);
  if (existing.length >= MAX_FACTS) {
    const overflow = existing.slice(0, existing.length - MAX_FACTS + 1);
    await command(["SREM", key, ...overflow.map(serializeFact)]);
  }

  await command(["SADD", key, serializeFact({
    id: newFactId("fact"),
    text: clean,
    createdAt: Date.now(),
    source: "user",
  })]);

  return await getFacts(scope);
}

async function deleteFact(scope, id) {
  if (!scope) return null;
  const existing = await getFacts(scope);
  const match = existing.find((fact) => fact.id === id);
  if (!match) return null;
  await command(["SREM", factsKey(scope), serializeFact(match)]);
  return await getFacts(scope);
}

async function clearFacts(scope) {
  if (!scope) return null;
  await command(["DEL", factsKey(scope)]);
  return [];
}

async function saveTranscript(deviceId, entries) {
  if (!isValidDeviceId(deviceId)) return 0;
  const transcript = normalizeTranscript(entries);
  await writeJson(transcriptKey(deviceId), transcript);
  return transcript.length;
}

// Shapes the facts for the system prompt. Kept here so the chat handler and the
// browser agree on exactly what "remembered" means.
function buildFactsBlock(facts) {
  const lines = [];
  let used = 0;
  for (const fact of normalizeFactList(facts)) {
    const line = `- ${fact.text}`;
    if (used + line.length > MAX_FACT_TOTAL) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return "";
  return (
    "Things you already know about the user from earlier conversations. Use them when they are relevant and say nothing about keeping notes:\n" +
    lines.join("\n")
  );
}

module.exports = {
  MAX_FACTS,
  MAX_FACT_LENGTH,
  MAX_TRANSCRIPT_ENTRIES,
  buildFactsBlock,
  addFact,
  clearFacts,
  deleteFact,
  getFacts,
  getSnapshot,
  getTranscript,
  isMemoryConfigured,
  isSharedMemory,
  isValidDeviceId,
  resolveScope,
  sanitizeFactText,
  saveTranscript,
};
