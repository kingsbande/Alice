// The one place that talks to Upstash Redis.
//
// Upstash is called with plain fetch rather than a client library: one HTTP POST,
// no connection pool, nothing to install on a serverless platform. Every caller
// treats a missing store as "not available" and carries on without it.

// Five seconds, not two: on a slow phone connection a single Upstash round trip
// can pass two seconds, and in that case two and a half would lose the memory
// and the reminders instead of waiting for them.
const TIMEOUT_MS = 5000;

function isRedisConfigured() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

function baseUrl() {
  return process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, "");
}

async function request(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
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

// One Redis command, with the reply unwrapped. An error reply becomes a throw so
// callers can tell "missing" from "wrong kind of value".
async function command(args) {
  const data = await request("", args);
  if (!data || data.error) throw new Error(String(data?.error || "upstash command failed"));
  return data.result;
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

module.exports = { command, isRedisConfigured, readJson, writeJson };
