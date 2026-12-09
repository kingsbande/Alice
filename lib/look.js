// The three no-key study handlers — a dictionary meaning, related words and a
// Wikipedia summary — served by one Vercel Function (api/look.js). Hobby allows 12
// functions per deployment, so three near-identical routes became one route with an
// action: /api/look?action=define, ?action=related, ?action=wiki.
//
// Nothing is cached here: every response says no-store, so neither the browser nor a
// CDN can serve a corrected definition back as a stale one. A provider failure comes
// back as "nothing found" rather than an exception, so SPECTRA says it could not look
// the word up instead of inventing a meaning.

const { checkAccess } = require("./auth.js");
const {
  cleanPhrase,
  cleanQuery,
  cleanWord,
  lookUpDefinition,
  lookUpRelated,
  lookUpWiki,
  summarizeDefinitionForTool,
  summarizeRelatedForTool,
  summarizeWikiForTool,
} = require("./study.js");

const INPUT_LIMIT = 120;

function readGuest(res, access) {
  return res.status(401).json({ error: access.error });
}

function readRequest(req, res) {
  if (req.method === "POST") return true;
  res.setHeader("Allow", "POST");
  res.status(405).json({ error: "Use POST." });
  return false;
}

// One word's dictionary meaning: { word: "grace" }, and a free-form { query } as
// well because a model may send the wrong field.
function readDefinitionRequest(body) {
  for (const candidate of [body?.word, body?.query]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > INPUT_LIMIT) return null;
    const word = cleanWord(candidate);
    if (word) return { word };
  }
  return null;
}

async function define(req, res) {
  const access = checkAccess(req);
  if (!access.ok) return readGuest(res, access);
  if (!readRequest(req, res)) return undefined;

  const request = readDefinitionRequest(req.body);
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
}

// Synonyms, antonyms and similar words for one word or short phrase.
function readRelatedRequest(body) {
  for (const candidate of [body?.word, body?.query]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > INPUT_LIMIT) return null;
    const word = cleanPhrase(candidate);
    if (word) return { word };
  }
  return null;
}

async function related(req, res) {
  const access = checkAccess(req);
  if (!access.ok) return readGuest(res, access);
  if (!readRequest(req, res)) return undefined;

  const request = readRelatedRequest(req.body);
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
}

// A short Wikipedia summary for a person, place or idea.
function readWikiRequest(body) {
  for (const candidate of [body?.query, body?.title]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > INPUT_LIMIT) return null;
    const query = cleanQuery(candidate);
    if (query) return { query };
  }
  return null;
}

async function wiki(req, res) {
  const access = checkAccess(req);
  if (!access.ok) return readGuest(res, access);
  if (!readRequest(req, res)) return undefined;

  const request = readWikiRequest(req.body);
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
}

define.readRequest = readDefinitionRequest;
related.readRequest = readRelatedRequest;
wiki.readRequest = readWikiRequest;

module.exports = { define, related, wiki };
