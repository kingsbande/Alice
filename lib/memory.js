// Durable memory for Alice: a short list of facts plus the recent conversation,
// stored in Upstash Redis over its REST API.
//
// Upstash is called with plain fetch rather than a client library for the same
// reason Tavily is: one HTTP POST, no connection pool, nothing to install on a
// serverless platform. If the two environment variables are missing, every
// function here reports the store as unavailable and callers fall back to
// browser storage instead of failing.

const MEMORY_TIMEOUT_MS = 2500;
const KEY_PREFIX = "alice:v1";
const MAX_FACTS = 40;
const MAX_FACT_LENGTH = 240;
const MAX_FACT_TOTAL = 900;
const MAX_TRANSCRIPT_ENTRIES = 60;
const MAX_TRANSCRIPT_CHARS = 2000;
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_ADDRESS_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;

function isMemoryConfigured() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

function isValidDeviceId(value) {
  return typeof value === "string" && DEVICE_ID_PATTERN.test(value);
}

function factsKey(deviceId) {
  return `${KEY_PREFIX}:${deviceId}:facts`;
}

function transcriptKey(deviceId) {
  return `${KEY_PREFIX}:${deviceId}:transcript`;
}

function baseUrl() {
  return process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, "");
}

async function request(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MEMORY_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl()}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstash returned ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(key) {
  const data = await request("", ["GET", key]);
  if (typeof data?.result !== "string") return null;
  try {
    return JSON.parse(data.result);
  } catch {
    return null;
  }
}

async function writeJson(key, value) {
  const data = await request("", ["SET", key, JSON.stringify(value)]);
  if (!data || data.error || data.result !== "OK") throw new Error("upstash write was not acknowledged");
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
    });
    if (facts.length >= MAX_FACTS) break;
  }
  return facts;
}

function newFactId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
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

async function getFacts(deviceId) {
  if (!isValidDeviceId(deviceId) || !isMemoryConfigured()) return [];
  return normalizeFactList(await readJson(factsKey(deviceId)));
}

async function getTranscript(deviceId) {
  if (!isValidDeviceId(deviceId) || !isMemoryConfigured()) return [];
  return normalizeTranscript(await readJson(transcriptKey(deviceId)));
}

async function getSnapshot(deviceId) {
  if (!isValidDeviceId(deviceId) || !isMemoryConfigured()) {
    return { available: false, facts: [], transcript: [] };
  }
  try {
    const [factsRaw, transcriptRaw] = await Promise.all([
      readJson(factsKey(deviceId)),
      readJson(transcriptKey(deviceId)),
    ]);
    return {
      available: true,
      facts: normalizeFactList(factsRaw),
      transcript: normalizeTranscript(transcriptRaw),
    };
  } catch (error) {
    console.warn(`[alice memory] read failed: ${error.name === "AbortError" ? "timeout" : "error"}`);
    return { available: false, facts: [], transcript: [] };
  }
}

// ------------------------------------------------------------------- writing

async function addFact(deviceId, text) {
  const clean = sanitizeFactText(text);
  if (!clean || !isValidDeviceId(deviceId)) return null;

  const existing = await getFacts(deviceId);
  const duplicate = existing.find((fact) => fact.text.toLowerCase() === clean.toLowerCase());
  if (duplicate) return existing;

  const facts = [...existing, {
    id: newFactId("fact"),
    text: clean,
    createdAt: Date.now(),
    source: "user",
  }].slice(-MAX_FACTS);

  await writeJson(factsKey(deviceId), facts);
  return facts;
}

async function deleteFact(deviceId, id) {
  if (!isValidDeviceId(deviceId)) return null;
  const existing = await getFacts(deviceId);
  const facts = existing.filter((fact) => fact.id !== id);
  if (facts.length === existing.length) return null;
  await writeJson(factsKey(deviceId), facts);
  return facts;
}

async function clearFacts(deviceId) {
  if (!isValidDeviceId(deviceId)) return null;
  await writeJson(factsKey(deviceId), []);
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
  isValidDeviceId,
  sanitizeFactText,
  saveTranscript,
};
