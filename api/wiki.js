// A short Wikipedia summary for a person, place or idea: the background a verse or
// a name in it often needs. Key-less, and not cached, so a corrected article is
// never shadowed by an old copy.
const { checkAccess } = require("./_auth.js");
const {
  cleanQuery,
  lookUpWiki,
  summarizeWikiForTool,
} = require("./_study.js");

const INPUT_LIMIT = 120;

function readRequest(body) {
  for (const candidate of [body?.query, body?.title]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > INPUT_LIMIT) return null;
    const query = cleanQuery(candidate);
    if (query) return { query };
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
    return res.status(400).json({ error: "query", message: "Ask for a topic, for example Book of Jonah." });
  }

  let data = null;
  try {
    data = await lookUpWiki(request.query);
  } catch {
    data = null;
  }

  res.setHeader("Cache-Control", "no-store");

  const results = Array.isArray(data?.results) ? data.results : [];
  return res.status(200).json({
    query: request.query,
    results,
    summary: summarizeWikiForTool(request.query, data),
  });
};

module.exports.readRequest = readRequest;
