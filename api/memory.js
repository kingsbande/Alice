// Alice's durable memory endpoint.
//
//   GET    /api/memory            -> { available, facts, transcript }
//   POST   /api/memory  { text }  -> remember one fact
//   DELETE /api/memory?id=…       -> forget one fact
//   DELETE /api/memory?all=1      -> forget everything
//   PUT    /api/memory  { transcript } -> save the recent conversation
//
// Every request needs the access code and the browser's device id. Facts are
// scoped on the server: one shared bucket when SPECTRA_MEMORY_ID is set, the
// device's own bucket when it is not. The conversation stays per device.

const { checkAccess } = require("../lib/auth.js");
const {
  addFact,
  clearFacts,
  deleteFact,
  getSnapshot,
  isMemoryConfigured,
  isSharedMemory,
  isValidDeviceId,
  resolveScope,
  sanitizeFactText,
  saveTranscript,
} = require("../lib/memory.js");

function parseBody(req) {
  const body = req.body;
  if (body && typeof body === "object") return body;
  if (typeof body === "string" && body.trim()) {
    try {
      return JSON.parse(body);
    } catch {
      return {};
    }
  }
  return {};
}

function readDeviceId(req) {
  const value = req.headers?.["x-alice-device"];
  return typeof value === "string" && isValidDeviceId(value.trim()) ? value.trim() : "";
}

module.exports = async (req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  const deviceId = readDeviceId(req);
  if (!deviceId) {
    return res.status(400).json({ error: "Missing or invalid device id." });
  }

  const scope = resolveScope(deviceId);
  const shared = isSharedMemory();

  // Unconfigured storage is not an error: the browser keeps its own copy and
  // chat carries on without long-term facts.
  if (!isMemoryConfigured()) {
    return res.status(200).json({ available: false, shared, facts: [], transcript: [] });
  }

  const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";

  try {
    if (method === "GET") {
      const snapshot = await getSnapshot(scope, deviceId);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(snapshot);
    }

    if (method === "POST") {
      const text = sanitizeFactText(parseBody(req).text);
      if (!text) {
        return res.status(400).json({ error: "Send a short, plain-text memory to keep." });
      }
      const facts = await addFact(scope, text);
      if (!facts) return res.status(400).json({ error: "That memory could not be saved." });
      return res.status(200).json({ available: true, shared, facts });
    }

    if (method === "DELETE") {
      const all = req.query?.all === "1" || req.query?.all === "true";
      const id = typeof req.query?.id === "string" ? req.query.id : "";
      if (!all && !id) {
        return res.status(400).json({ error: "Choose a memory to forget, or all of them." });
      }
      const facts = all ? await clearFacts(scope) : await deleteFact(scope, id);
      if (!facts) return res.status(404).json({ error: "There is no such memory." });
      return res.status(200).json({ available: true, shared, facts });
    }

    if (method === "PUT") {
      const transcript = parseBody(req).transcript;
      if (!Array.isArray(transcript)) {
        return res.status(400).json({ error: "Send the conversation as a list of messages." });
      }
      const count = await saveTranscript(deviceId, transcript);
      return res.status(200).json({ available: true, count });
    }

    res.setHeader("Allow", "GET, POST, PUT, DELETE");
    return res.status(405).json({ error: "Unsupported method." });
  } catch (error) {
    // Redis is optional: never let it turn a chat into a failure.
    console.warn(`[alice memory] request failed: ${error.name === "AbortError" ? "timeout" : "error"}`);
    if (method === "GET") {
      return res.status(200).json({ available: false, facts: [], transcript: [] });
    }
    return res.status(503).json({ available: false, error: "Memory is unavailable right now." });
  }
};
