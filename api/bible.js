// Bible look-up for the live voice tool. The chat pipeline builds its verse block
// server-side, but a live session has no such pipeline, so the model calls this
// instead and gets the exact text back to read aloud.
const { checkAccess } = require("../lib/auth.js");
const {
  detectBibleRequest,
  lookUpBible,
  summarizeBibleForTool,
} = require("../lib/bible.js");

const INPUT_LIMIT = 120;

// Accepts either shape: { reference: "John 3:16" } or { topic: "anxiety" }.
// A free-form `query` is also understood, because a model that ignores the split
// should still get an answer rather than a validation error.
function readRequest(body) {
  const reference = typeof body?.reference === "string" ? body.reference.trim() : "";
  if (reference) {
    if (reference.length > INPUT_LIMIT) return null;
    const detected = detectBibleRequest(reference);
    return detected && detected.kind === "reference" ? detected : null;
  }

  const topic = typeof body?.topic === "string" ? body.topic.trim() : "";
  if (topic) {
    if (topic.length > INPUT_LIMIT) return null;
    return { kind: "topic", topic };
  }

  const query = typeof body?.query === "string" ? body.query.trim() : "";
  if (query) {
    if (query.length > INPUT_LIMIT) return null;
    return detectBibleRequest(query);
  }

  return null;
}

module.exports = async (req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  const request = readRequest(req.body);
  if (!request) {
    return res.status(400).json({ error: "bible_query", message: "Ask for a reference such as John 3:16, or a topic." });
  }

  let data = null;
  try {
    data = await lookUpBible(request);
  } catch {
    // A provider outage is not a server error: the model is told plainly instead.
    data = null;
  }

  res.setHeader("Cache-Control", "no-store");

  if (request.kind === "reference") {
    if (!data || !data.reference) {
      return res.status(200).json({ reference: "", text: "", summary: summarizeBibleForTool(request, null) });
    }
    return res.status(200).json({
      reference: data.reference,
      text: data.text,
      translation: data.translation,
      summary: summarizeBibleForTool(request, data),
    });
  }

  const results = Array.isArray(data?.results) ? data.results : [];
  return res.status(200).json({
    topic: request.topic,
    results,
    summary: summarizeBibleForTool(request, { results }),
  });
};

module.exports.readRequest = readRequest;
