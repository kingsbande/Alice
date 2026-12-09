// Search for the live voice tool. Same providers, cache and wording rules as the
// chat pipeline, so a question asked out loud costs one search, not a second stack.
const { checkAccess } = require("../lib/auth.js");
const { searchWeb, summarizeForTool } = require("../lib/search.js");

const QUERY_LIMIT = 300;
const MAX_RESULTS = 3;

module.exports = async (req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
  if (!query || query.length > QUERY_LIMIT) {
    return res.status(400).json({ error: "search_query" });
  }

  let data;
  try {
    data = await searchWeb(query);
  } catch {
    // A provider outage is not worth a 500: the caller speaks "no results".
    return res.status(200).json({ answer: "", results: [], summary: "" });
  }

  const results = (Array.isArray(data?.results) ? data.results : [])
    .slice(0, MAX_RESULTS)
    .map((result) => ({
      title: String(result?.title || "").slice(0, 200),
      content: String(result?.content || "").slice(0, 600),
    }));
  const answer = String(data?.answer || "").slice(0, 600);

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ answer, results, summary: summarizeForTool({ answer, results }) });
};
