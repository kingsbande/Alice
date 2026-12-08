// Synonyms, antonyms and similar words for one word or short phrase. Datamuse
// answers without a key, and the response is never cached: a corrected list must
// not be shadowed by an old one.
const { checkAccess } = require("./_auth.js");
const {
  cleanPhrase,
  lookUpRelated,
  summarizeRelatedForTool,
} = require("./_study.js");

const INPUT_LIMIT = 120;

function readRequest(body) {
  for (const candidate of [body?.word, body?.query]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > INPUT_LIMIT) return null;
    const word = cleanPhrase(candidate);
    if (word) return { word };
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
    return res.status(400).json({ error: "word", message: "Ask for one word, for example grace." });
  }

  let data = null;
  try {
    data = await lookUpRelated(request.word);
  } catch {
    data = null;
  }

  res.setHeader("Cache-Control", "no-store");

  return res.status(200).json({
    word: data ? data.word : request.word,
    synonyms: data ? data.synonyms : [],
    antonyms: data ? data.antonyms : [],
    related: data ? data.related : [],
    summary: summarizeRelatedForTool(request.word, data),
  });
};

module.exports.readRequest = readRequest;
