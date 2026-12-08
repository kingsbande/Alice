// Word study shared by the chat pipeline and the live voice tool.
//
// Three no-key providers, split by job:
//   dictionaryapi.dev — the definition, part of speech and an example for a word.
//   Datamuse           — synonyms, antonyms and words with a similar meaning.
//   Wikipedia          — a short encyclopedia summary for a person, place or idea.
//
// None of them needs a key, an account or a signup, so a look-up costs nothing.
// Nothing is cached here: a definition can be corrected upstream, so every request
// goes out fresh and the routes send Cache-Control: no-store. A provider failure
// comes back as "nothing found" rather than an exception, so SPECTRA says it could
// not look the word up instead of inventing a meaning.
//
// Nothing here trusts the model: a word is cleaned and length-checked before it
// reaches the network, and the text SPECTRA quotes always comes back from the
// provider.

const DICTIONARY_URL = "https://api.dictionaryapi.dev/api/v2/entries/en/";
const DATAMUSE_URL = "https://api.datamuse.com/words";
const WIKI_SEARCH_URL = "https://en.wikipedia.org/w/rest.php/v1/search/page";
const WIKI_SUMMARY_URL = "https://en.wikipedia.org/api/rest_v1/page/summary/";
const USER_AGENT = "SPECTRA study assistant (word lookup)";
const TIMEOUT_MS = 6000;
const MAX_WORD_LENGTH = 40;
const MAX_QUERY_LENGTH = 120;
const MAX_DEFINITIONS = 3;
const MAX_RELATED = 8;
const MAX_WIKI_RESULTS = 3;
const MAX_RELATED_WORDS = 3;

// Words that only make sense as a follow-up ("what does it mean?"). They are never
// looked up: they would answer a pronoun question with a dictionary entry.
const PRONOUN_WORDS = new Set([
  "it", "that", "this", "they", "them", "he", "she", "him", "her", "you", "we",
  "i", "me", "us", "word", "term", "phrase", "name", "thing",
]);

/* ---------- cleaning and detection ---------- */

// A short phrase of ordinary words, with the punctuation people type around a word
// in a question removed. Returns "" when the input is not a usable word or phrase.
function cleanPhrase(value, maxWords = MAX_RELATED_WORDS) {
  if (typeof value !== "string") return "";
  const phrase = value
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/[\s,]+(?:please|thanks|for me)$/i, "")
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "")
    .replace(/[?!.,;:]+$/, "")
    .trim();
  if (phrase.length < 2 || phrase.length > MAX_WORD_LENGTH * 3) return "";
  if (phrase.split(" ").length > maxWords) return "";
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'’\- ]*$/u.test(phrase)) return "";
  return phrase;
}

function cleanWord(value) {
  const word = cleanPhrase(value, 1);
  if (!word || /\s/.test(word)) return "";
  // One word has one word's limit; cleanPhrase allows a short phrase.
  return word.length > MAX_WORD_LENGTH ? "" : word;
}

// A topic for Wikipedia: names and titles may carry digits and punctuation that a
// dictionary word never would.
function cleanQuery(value) {
  if (typeof value !== "string") return "";
  const query = value
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/[\s,]+(?:please|thanks)$/i, "")
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "")
    .replace(/[?!.,;:]+$/, "")
    .trim();
  if (query.length < 2 || query.length > MAX_QUERY_LENGTH) return "";
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M}'’&:,\-(). ]*$/u.test(query)) return "";
  return query;
}

// "SPECTRA, what does grace mean?" should be read as a question about grace, not
// as a phrase containing the assistant's name.
const ADDRESS_PREFIX = /^(?:(?:hey|ok|okay)\s+)?spectra[,:]?\s+/i;

const DEFINITION_PATTERNS = [
  /^(?:please\s+)?what\s+(?:does|do)\s+(?:the\s+word\s+|the\s+term\s+)?["'“”‘’]?(.+?)["'“”‘’]?\s+mean\b(?:\s+in\s+[^?.!]+)?\s*[?.!]*(?:\s+please)?\s*$/i,
  /^(?:please\s+)?(?:what(?:'s|\s+is)\s+the\s+meaning\s+of|meaning\s+of|definition\s+of|define)\s+["'“”‘’]?(.+?)["'“”‘’]?\s*[?.!]*(?:\s+please)?\s*$/i,
];

const RELATED_PATTERNS = [
  /\b(?:synonyms?|antonyms?)\s+(?:of|for)\s+(.+)/i,
  /\b(?:words?|terms?)\s+(?:related\s+to|similar\s+to|like)\s+(.+)/i,
  /\banother\s+word\s+for\s+(.+)/i,
  /\brelated\s+words?\s+(?:for|to)\s+(.+)/i,
];

// Wikipedia is only consulted when the request names it or asks for a background
// summary. "Tell me about X" and "who is X" stay with the normal chat answer, so a
// passing remark cannot turn into an encyclopedia dump.
const WIKI_PATTERNS = [
  /\bwikipedia\s+(?:entry\s+|article\s+)?(?:on|about|for)\s+(.+)/i,
  /\b(?:on|from|per)\s+wikipedia[,:]?\s*(.+)/i,
  /\bwiki\s+(?:on|about|for)\s+(.+)/i,
  /\bencyclopedia\s+(?:entry\s+|article\s+)?(?:on|about|for)\s+(.+)/i,
  /\bbiography\s+of\s+(.+)/i,
  /\bbackground\s+on\s+(.+)/i,
];

// One entry point for every shape: a definition, related words, or a Wikipedia
// summary. Returns null when the message is not a study request.
function detectStudyRequest(message) {
  if (typeof message !== "string" || !message.trim()) return null;

  const text = message.trim().replace(ADDRESS_PREFIX, "");
  if (!text || text.length > 400) return null;

  for (const pattern of DEFINITION_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const word = cleanWord(match[1]);
    if (!word || PRONOUN_WORDS.has(word.toLowerCase())) return null;
    return { kind: "definition", word };
  }

  for (const pattern of RELATED_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const word = cleanPhrase(match[1]);
    if (!word || PRONOUN_WORDS.has(word.toLowerCase())) return null;
    return { kind: "related", word };
  }

  for (const pattern of WIKI_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const query = cleanQuery(match[1]);
    if (!query) return null;
    return { kind: "wiki", query };
  }

  return null;
}

/* ---------- providers ---------- */

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        // Wikimedia asks every client to identify itself; browsers cannot set this,
        // which is why the call is made here rather than from the page.
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      },
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Provider text and Wikipedia excerpts arrive as HTML; SPECTRA speaks and quotes
// plain text, so tags and entities are removed before anything else touches it.
function cleanText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&quot;/g, "\"")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function lookUpDefinition(word) {
  const cleaned = cleanWord(word);
  if (!cleaned) return null;

  const data = await fetchJson(`${DICTIONARY_URL}${encodeURIComponent(cleaned)}`);
  const entry = Array.isArray(data) ? data.find((item) => item && typeof item === "object") : null;
  if (!entry) return null;

  const phonetic = cleanText(
    entry.phonetic ||
      (Array.isArray(entry.phonetics)
        ? entry.phonetics.find((item) => item && typeof item.text === "string")?.text
        : ""),
  ).slice(0, 60);

  const definitions = [];
  for (const meaning of Array.isArray(entry.meanings) ? entry.meanings : []) {
    const partOfSpeech = cleanText(meaning && meaning.partOfSpeech).slice(0, 40);
    for (const definition of Array.isArray(meaning && meaning.definitions) ? meaning.definitions : []) {
      const text = cleanText(definition && definition.definition);
      if (!text) continue;
      definitions.push({
        partOfSpeech,
        definition: text.slice(0, 400),
        example: cleanText(definition && definition.example).slice(0, 300),
      });
      if (definitions.length >= MAX_DEFINITIONS) break;
    }
    if (definitions.length >= MAX_DEFINITIONS) break;
  }
  if (!definitions.length) return null;

  return { word: cleanText(entry.word) || cleaned, phonetic, definitions };
}

function datamuseUrl(parameter, word) {
  const url = new URL(DATAMUSE_URL);
  url.search = new URLSearchParams({ [parameter]: word, max: String(MAX_RELATED) });
  return url.href;
}

function datamuseWords(data, exclude) {
  if (!Array.isArray(data)) return [];
  const seen = new Set([exclude.toLowerCase()]);
  const words = [];
  for (const row of data) {
    const word = cleanText(row && row.word).slice(0, 40);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    words.push(word);
    if (words.length >= MAX_RELATED) break;
  }
  return words;
}

// Three Datamuse queries at once: exact synonyms, exact antonyms, and words with a
// similar meaning. One slow or failing query must not cost the other two.
async function lookUpRelated(word) {
  const cleaned = cleanPhrase(word);
  if (!cleaned) return null;

  const [synonyms, antonyms, related] = await Promise.allSettled([
    fetchJson(datamuseUrl("rel_syn", cleaned)),
    fetchJson(datamuseUrl("rel_ant", cleaned)),
    fetchJson(datamuseUrl("ml", cleaned)),
  ]);

  const data = {
    word: cleaned,
    synonyms: datamuseWords(synonyms.status === "fulfilled" ? synonyms.value : null, cleaned),
    antonyms: datamuseWords(antonyms.status === "fulfilled" ? antonyms.value : null, cleaned),
    related: datamuseWords(related.status === "fulfilled" ? related.value : null, cleaned),
  };

  if (!data.synonyms.length && !data.antonyms.length && !data.related.length) return null;
  return data;
}

async function lookUpWiki(query) {
  const cleaned = cleanQuery(query);
  if (!cleaned) return null;

  const searchUrl = new URL(WIKI_SEARCH_URL);
  searchUrl.search = new URLSearchParams({ q: cleaned, limit: String(MAX_WIKI_RESULTS) });
  const data = await fetchJson(searchUrl.href);
  const pages = Array.isArray(data && data.pages) ? data.pages : [];

  const results = pages
    .slice(0, MAX_WIKI_RESULTS)
    .map((page) => ({
      title: cleanText(page && page.title).slice(0, 120),
      description: cleanText(page && page.description).slice(0, 200),
      extract: cleanText(page && page.excerpt).slice(0, 600),
      key: cleanText(page && page.key),
    }))
    .filter((page) => page.title && (page.description || page.extract));

  if (!results.length) return null;

  // The search excerpt is a highlighted fragment; the summary endpoint gives a
  // proper opening paragraph for the top result.
  if (results[0].key) {
    const summary = await fetchJson(`${WIKI_SUMMARY_URL}${encodeURIComponent(results[0].key)}`);
    const extract = cleanText(summary && summary.extract).slice(0, 900);
    if (extract) results[0].extract = extract;
    const description = cleanText(summary && summary.description).slice(0, 200);
    if (description) results[0].description = description;
  }

  return {
    query: cleaned,
    results: results.map(({ key, ...page }) => page),
  };
}

/* ---------- prompts ---------- */

// Injected into the chat prompt, exactly like the Bible block. The definition or
// summary is quoted from the provider, so the model has nothing to recall.
function buildStudyMessage(request, data) {
  if (!request) return "";

  if (request.kind === "definition") {
    if (!data || !data.definitions.length) {
      return `The user asked what "${request.word}" means, but the dictionary returned nothing. Say you couldn't find a definition rather than guessing.`;
    }
    const lines = data.definitions.map((entry, index) =>
      `${index + 1}. ${entry.partOfSpeech ? `(${entry.partOfSpeech}) ` : ""}${entry.definition}` +
      (entry.example ? ` Example: "${entry.example}"` : ""),
    );
    return (
      `Dictionary definition of "${data.word}"${data.phonetic ? ` (${data.phonetic})` : ""}, ` +
      `from the free Dictionary API:\n${lines.join("\n")}\n` +
      "Use these meanings as written and never add a sense that is not listed. " +
      "If the user asked about a verse, explain the word in that verse's context without inventing a translator's note."
    ).slice(0, 1800);
  }

  if (request.kind === "related") {
    if (!data) {
      return `The user asked for words related to "${request.word}", but nothing came back. Say you couldn't find any rather than inventing a list.`;
    }
    const groups = [];
    if (data.synonyms.length) groups.push(`synonyms: ${data.synonyms.join(", ")}`);
    if (data.antonyms.length) groups.push(`antonyms: ${data.antonyms.join(", ")}`);
    if (data.related.length) groups.push(`similar words: ${data.related.join(", ")}`);
    return (
      `Words related to "${data.word}", from Datamuse:\n${groups.join("\n")}\n` +
      "Offer the two or three that fit the user's sentence. A related word is not a definition: " +
      "never present one as meaning the same thing, and never add words that are not listed here."
    ).slice(0, 1200);
  }

  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) {
    return `The user asked for background on "${request.query}", but Wikipedia returned nothing. Say you couldn't find a summary rather than guessing.`;
  }
  const first = results[0];
  return (
    `Wikipedia summary for "${first.title}"${first.description ? ` (${first.description})` : ""}:\n` +
    `${first.extract}\n` +
    "Use only this summary for background facts. If it does not answer the question, say so instead of filling the gap from memory, " +
    "and do not quote it as scripture."
  ).slice(0, 1600);
}

// A live tool response is spoken from, so it stays shorter and plainly punctuated.
function summarizeDefinitionForTool(word, data) {
  if (!data || !data.definitions.length) {
    return `No definition came back for "${word}". Tell the user you could not find one rather than guessing.`;
  }
  const meanings = data.definitions
    .map((entry) => `${entry.partOfSpeech ? `${entry.partOfSpeech}: ` : ""}${entry.definition}`)
    .join("; ");
  return (
    `"${data.word}"${data.phonetic ? ` (${data.phonetic})` : ""}: ${meanings}. ` +
    "Read the meaning as written and do not add senses that are not listed."
  ).slice(0, 1200);
}

function summarizeRelatedForTool(word, data) {
  const groups = [];
  if (data && data.synonyms?.length) groups.push(`synonyms: ${data.synonyms.join(", ")}`);
  if (data && data.antonyms?.length) groups.push(`antonyms: ${data.antonyms.join(", ")}`);
  if (data && data.related?.length) groups.push(`similar words: ${data.related.join(", ")}`);
  if (!groups.length) {
    return `No related words came back for "${word}". Tell the user you could not find any rather than inventing some.`;
  }
  return (
    `Words related to "${data.word}", from Datamuse — ${groups.join("; ")}. ` +
    "Offer the ones that fit, and do not call a related word a definition."
  ).slice(0, 1200);
}

function summarizeWikiForTool(query, data) {
  const first = Array.isArray(data?.results) ? data.results[0] : null;
  if (!first) {
    return `No Wikipedia summary came back for "${query}". Tell the user you could not find one rather than guessing.`;
  }
  return (
    `Wikipedia, "${first.title}"${first.description ? ` — ${first.description}` : ""}: ${first.extract} ` +
    "Use only this summary; say so if it does not answer the question."
  ).slice(0, 1400);
}

// One call for every shape: { kind: "definition" }, { kind: "related" } or
// { kind: "wiki" } in, the provider data out. Null means "nothing found".
async function lookUpStudy(request) {
  if (!request) return null;
  if (request.kind === "definition") return lookUpDefinition(request.word);
  if (request.kind === "related") return lookUpRelated(request.word);
  if (request.kind === "wiki") return lookUpWiki(request.query);
  return null;
}

module.exports = {
  buildStudyMessage,
  cleanPhrase,
  cleanQuery,
  cleanText,
  cleanWord,
  detectStudyRequest,
  lookUpDefinition,
  lookUpRelated,
  lookUpStudy,
  lookUpWiki,
  summarizeDefinitionForTool,
  summarizeRelatedForTool,
  summarizeWikiForTool,
};
