// One word's dictionary meaning, for the live voice tool and for anything that
// wants it without a model in the middle. Key-less, and deliberately not cached:
// the response says no-store so neither the browser nor a CDN can serve a stale
// definition back as a fresh one.
const { checkAccess } = require("./_auth.js");
const {
  cleanWord,
  lookUpDefinition,
  summarizeDefinitionForTool,
} = require("./_study.js");

const INPUT_LIMIT = 120;

// Accepts { word: "grace" } and, because a model may send the wrong field, a
// free-form { query: "grace" } as well.
function readRequest(body) {
  for (const candidate of [body?.word, body?.query]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > INPUT_LIMIT) return null;
    const word = cleanWord(candidate);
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
    data = await lookUpDefinition(request.word);
  } catch {
    // A provider outage is not a server error: the caller is told plainly instead.
    data = null;
  }

  res.setHeader("Cache-Control", "no-store");

  if (!data) {
    return res.status(200).json({
      word: request.word,
      phonetic: "",
      definitions: [],
      summary: summarizeDefinitionForTool(request.word, null),
    });
  }

  return res.status(200).json({
    word: data.word,
    phonetic: data.phonetic,
    definitions: data.definitions,
    summary: summarizeDefinitionForTool(request.word, data),
  });
};

module.exports.readRequest = readRequest;
