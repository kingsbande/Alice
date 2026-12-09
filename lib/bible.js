// Bible look-up shared by the chat pipeline and the live voice tool.
//
// Two no-key providers, split by job:
//   bible-api.com  — exact passage text for a reference ("John 3:16", "Psalm 23").
//   bolls.life     — keyword search for a topic ("anxiety", "hope") over WEB.
//
// Both are best-effort services with no uptime promise, so every call has a short
// timeout, results are cached briefly, and a failure is reported as "unavailable"
// rather than thrown. The World English Bible is public domain, which is why it is
// the only translation asked for: the quoted text is safe to read aloud and store.
//
// Nothing here trusts the model: a reference is parsed and range-checked before it
// reaches the network, and the verse text always comes back from the provider, so a
// verse can never be invented in the prompt.

const PASSAGE_URL = "https://bible-api.com/";
const SEARCH_URL = "https://bolls.life/v2/find/WEB";
const TRANSLATION = "web";
const TRANSLATION_NAME = "World English Bible";
const TIMEOUT_MS = 6000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 60;
const MAX_RESULTS = 3;
const MAX_REFERENCE_LENGTH = 80;
const MAX_TOPIC_LENGTH = 60;

// The 66 books in canonical order. Bolls identifies a book by its 1-based position
// in this list, so the same table is the id map for search results.
const BOOK_NAMES = [
  "Genesis", "Exodus", "Leviticus", "Numbers", "Deuteronomy", "Joshua", "Judges",
  "Ruth", "1 Samuel", "2 Samuel", "1 Kings", "2 Kings", "1 Chronicles", "2 Chronicles",
  "Ezra", "Nehemiah", "Esther", "Job", "Psalms", "Proverbs", "Ecclesiastes",
  "Song of Solomon", "Isaiah", "Jeremiah", "Lamentations", "Ezekiel", "Daniel",
  "Hosea", "Joel", "Amos", "Obadiah", "Jonah", "Micah", "Nahum", "Habakkuk",
  "Zephaniah", "Haggai", "Zechariah", "Malachi", "Matthew", "Mark", "Luke", "John",
  "Acts", "Romans", "1 Corinthians", "2 Corinthians", "Galatians", "Ephesians",
  "Philippians", "Colossians", "1 Thessalonians", "2 Thessalonians", "1 Timothy",
  "2 Timothy", "Titus", "Philemon", "Hebrews", "James", "1 Peter", "2 Peter",
  "1 John", "2 John", "3 John", "Jude", "Revelation",
];

// Spellings people actually type. The key is what the pattern recognises; the
// value is the canonical name used in the request and in the spoken answer.
const BOOK_ALIASES = {
  psalm: "Psalms",
  psalms: "Psalms",
  song: "Song of Solomon",
  "song of songs": "Song of Solomon",
  "canticles": "Song of Solomon",
  revelations: "Revelation",
  "revelation of john": "Revelation",
  philemon: "Philemon",
  philem: "Philemon",
};

// Book names that are also ordinary English words. A bare "Job 2" or "Mark 3" is
// far more likely to be prose than scripture, so those need a Bible cue word or a
// verse colon before anything is fetched.
const AMBIGUOUS_BOOKS = new Set([
  "Job", "Mark", "John", "Acts", "Numbers", "Kings", "Ruth", "Daniel",
  "James", "Jude", "Titus", "Esther", "Amos", "Hosea", "Micah", "Nahum",
  "Joel", "Ezra",
]);

const CUE_PATTERN = /\b(?:bible|biblical|scripture|scriptures|verse|verses|chapter|passage|gospel|testament|psalm|psalms|quote|read)\b/i;

// "John 3:16", "1 Corinthians 13:4-7", "Psalm 23", "Romans 8:28–30".
function referencePattern() {
  const keys = [...new Set([
    ...BOOK_NAMES.map((name) => name.toLowerCase()),
    ...Object.keys(BOOK_ALIASES).filter((key) => BOOK_ALIASES[key]),
  ])].sort((a, b) => b.length - a.length);

  const names = keys
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"))
    .join("|");

  return new RegExp(
    `\\b(?:([1-3])\\s*)?(${names})\\.?\\s+(\\d{1,3})(?::\\s*(\\d{1,3})(?:\\s*[-–—]\\s*(\\d{1,3}))?)?`,
    "i",
  );
}

const REFERENCE_PATTERN = referencePattern();

function titleFromKey(key) {
  const alias = BOOK_ALIASES[key];
  if (alias) return alias;
  const match = BOOK_NAMES.find((name) => name.toLowerCase() === key);
  return match || "";
}

// Returns { reference, book, chapter, verse, endVerse } or null. A reference is
// accepted only when it looks deliberate: a verse colon, or a Bible cue word, or a
// book name that is not an ordinary word.
function parseReference(text) {
  if (typeof text !== "string" || text.length > 400) return null;

  const match = REFERENCE_PATTERN.exec(text);
  if (!match) return null;

  const [, number, key, chapterText, verseText, endVerseText] = match;
  const book = titleFromKey(key.trim().toLowerCase().replace(/\s+/g, " "));
  if (!book) return null;

  const chapter = Number(chapterText);
  if (!Number.isInteger(chapter) || chapter < 1 || chapter > 150) return null;

  // "1 John 4" is unambiguous because of its number; bare "John 4" is not, and
  // neither is "Mark 3" or "Job 2" without a cue word or a verse colon.
  const hasNumber = Boolean(number) || /^[1-3] /.test(book);
  const hasColon = /:/.test(match[0]);
  if (!hasColon && !hasNumber && AMBIGUOUS_BOOKS.has(book) && !CUE_PATTERN.test(text)) return null;

  const verse = verseText ? Number(verseText) : null;
  if (verse !== null && (!Number.isInteger(verse) || verse < 1 || verse > 176)) return null;

  let endVerse = endVerseText ? Number(endVerseText) : null;
  if (endVerse !== null) {
    if (!Number.isInteger(endVerse) || endVerse < verse || endVerse - verse > 60) return null;
  }

  const prefix = number ? `${Number(number)} ` : "";
  const reference = verse === null
    ? `${book} ${chapter}`
    : `${book} ${chapter}:${verse}${endVerse === null ? "" : `-${endVerse}`}`;
  // The canonical name already carries any leading number, so a stray digit from
  // the pattern ("1 1 John") is never used.
  const finalReference = prefix && !book.startsWith(prefix) ? `${prefix}${reference}` : reference;

  if (finalReference.length > MAX_REFERENCE_LENGTH) return null;
  return { reference: finalReference, book, chapter, verse, endVerse };
}

function cleanTopic(value) {
  if (typeof value !== "string") return "";
  const topic = value
    .replace(/\s+/g, " ")
    .replace(/[\s,]+(?:please|for me|thanks|in the bible)$/i, "")
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "")
    .replace(/^(?:a|an|the|some|any)\s+/i, "")
    .replace(/[?!.,;]+$/, "")
    .trim();
  if (topic.length < 2 || topic.length > MAX_TOPIC_LENGTH) return "";
  if (!/^[\p{L}\p{N} '&:,\-]+$/u.test(topic)) return "";
  return topic;
}

const TOPIC_PATTERNS = [
  /\bwhat\s+does\s+the\s+bible\s+say\s+about\s+(.+)/i,
  /\b(?:bible\s+)?(?:verse|verses|scripture|scriptures|passage|passages)\s+(?:about|on|for|regarding)\s+(.+)/i,
  /\b(?:find|give|show|get)\s+(?:me\s+)?(?:a\s+|some\s+)?(?:bible\s+)?(?:verse|verses|scripture|scriptures|passage)\s+(?:about|on|for|regarding)\s+(.+)/i,
  /\bbible\s+(?:verses?|passages?)\s+(?:about|on|for|regarding)\s+(.+)/i,
];

// One entry point for both modes: a reference is looked up verbatim, otherwise a
// topic becomes a search. Returns null when the message is not about scripture.
function detectBibleRequest(message) {
  if (typeof message !== "string" || !message.trim()) return null;

  const reference = parseReference(message);
  if (reference) return { kind: "reference", ...reference };

  if (/\b(?:bible|biblical|scripture|verse|verses)\b/i.test(message)) {
    for (const pattern of TOPIC_PATTERNS) {
      const match = pattern.exec(message);
      if (!match) continue;
      const topic = cleanTopic(match[1]);
      if (topic) return { kind: "topic", topic };
    }
  }

  return null;
}

function normalizeText(value) {
  return String(value || "")
    // Bolls wraps the matched word in a tag and may carry Strong's numbers. A
    // removed tag must not split the word it wrapped, but a tag between words
    // must not glue them together either.
    .replace(/<\/(?:p|div|span|b|strong|i|em)>|<br\s*\/?>|<p>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/[[\]{}]/g, "")
    .replace(/\s+/g, " ")
    // A tag left a space before the punctuation that followed it.
    .replace(/\s+([,.;:!?])/g, "$1")
    // Some translations open a verse with a quotation mark; the prompt adds its
    // own, so a stray one would be spoken as a stutter.
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "")
    .trim();
}

function bookNameFromId(id) {
  const index = Number(id);
  if (!Number.isInteger(index) || index < 1 || index > BOOK_NAMES.length) return "";
  return BOOK_NAMES[index - 1];
}

/* ---------- providers ---------- */

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "SPECTRA voice assistant (bible lookup)" },
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Passage text for one reference. Returns null when the provider is down or does
// not know the reference, so the caller can say so plainly.
async function fetchPassage(reference) {
  const parsed = typeof reference === "string" ? parseReference(reference) : reference;
  if (!parsed) return null;

  const cached = getCached(`p:${parsed.reference.toLowerCase()}`);
  if (cached) return cached;

  const data = await fetchJson(
    `${PASSAGE_URL}${encodeURIComponent(parsed.reference)}?translation=${TRANSLATION}`,
  );
  const text = normalizeText(data && data.text);
  if (!text) return null;

  const result = {
    reference: normalizeText(data.reference) || parsed.reference,
    text: text.slice(0, 2000),
    translation: TRANSLATION_NAME,
  };
  cache(`p:${parsed.reference.toLowerCase()}`, result);
  return result;
}

// Keyword search over the whole Bible. Bolls ranks by relevance; the top match
// repeated in several verses is normal, so duplicates are dropped.
async function searchVerses(topic) {
  const cleaned = cleanTopic(topic);
  if (!cleaned) return [];

  const cached = getCached(`s:${cleaned.toLowerCase()}`);
  if (cached) return cached;

  const data = await fetchJson(
    `${SEARCH_URL}?search=${encodeURIComponent(cleaned)}&limit=${MAX_RESULTS}&page=1`,
  );
  const rows = Array.isArray(data && data.results) ? data.results : [];

  const seen = new Set();
  const results = [];
  for (const row of rows) {
    const book = bookNameFromId(row && row.book);
    const chapter = Number(row && row.chapter);
    const verse = Number(row && row.verse);
    const text = normalizeText(row && row.text);
    if (!book || !Number.isInteger(chapter) || !Number.isInteger(verse) || !text) continue;
    const reference = `${book} ${chapter}:${verse}`;
    if (seen.has(reference)) continue;
    seen.add(reference);
    results.push({ reference, text: text.slice(0, 600) });
    if (results.length >= MAX_RESULTS) break;
  }

  if (results.length) cache(`s:${cleaned.toLowerCase()}`, results);
  return results;
}

function getCached(key) {
  const entry = bibleCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    bibleCache.delete(key);
    return null;
  }
  return entry.value;
}

function cache(key, value) {
  bibleCache.delete(key);
  bibleCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (bibleCache.size > CACHE_MAX_ENTRIES) {
    bibleCache.delete(bibleCache.keys().next().value);
  }
}

const bibleCache = new Map();

/* ---------- prompts ---------- */

// Injected into the chat prompt, exactly like the web-results block. The verse is
// quoted already, so the model has nothing left to remember and nothing to invent.
function buildBibleMessage(request, data) {
  if (!request) return "";

  if (request.kind === "reference") {
    if (!data || !data.reference) {
      return `The user asked for ${request.reference}, but the Bible text service did not return it. Say you couldn't retrieve that passage rather than quoting it from memory.`;
    }
    return (
      `Bible passage, quoted exactly from the ${data.translation} (public domain):\n` +
      `${data.reference} — "${data.text}"\n` +
      "Use this text as written: read it out, then explain it only if the user asked what it means. " +
      "Never quote a different wording, and never add verses that are not shown here."
    ).slice(0, 2600);
  }

  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) {
    return `The user asked for Bible verses about ${request.topic}, but the search returned nothing. Say you couldn't find a passage rather than quoting scripture from memory.`;
  }
  return (
    `Bible verses about ${request.topic}, quoted exactly from the ${TRANSLATION_NAME} (public domain):\n` +
    results.map((result) => `${result.reference} — "${result.text}"`).join("\n") +
    "\nQuote one or two of these exactly, with their references. Never invent a verse or a reference that is not listed here."
  ).slice(0, 2600);
}

// A live tool response is spoken from, so it stays short and plainly punctuated.
function summarizeBibleForTool(request, data) {
  if (!request) return "";
  if (request.kind === "reference") {
    if (!data || !data.reference) {
      return `No text came back for ${request.reference}. Tell the user you could not retrieve that passage.`;
    }
    return (
      `${data.reference} (${data.translation}, public domain): "${data.text}"\n` +
      "Read it as written. Do not paraphrase, and do not add verses that are not shown."
    ).slice(0, 1800);
  }

  const results = Array.isArray(data && data.results) ? data.results : [];
  if (!results.length) {
    return `No verses came back for "${request.topic}". Tell the user you could not find one rather than quoting scripture from memory.`;
  }
  return (
    `Verses about ${request.topic} (${TRANSLATION_NAME}, public domain):\n` +
    results.map((result) => `${result.reference}: "${result.text}"`).join("\n") +
    "\nRead one or two exactly as written, with the reference."
  ).slice(0, 1800);
}

// One call for both shapes: { kind: "reference" } or { kind: "topic" } in, the
// provider data out. Null means "nothing found", never an exception.
async function lookUpBible(request) {
  if (!request) return null;
  if (request.kind === "reference") return { kind: "reference", ...(await fetchPassage(request.reference)) };
  return { kind: "topic", topic: request.topic, results: await searchVerses(request.topic) };
}

module.exports = {
  BOOK_NAMES,
  TRANSLATION_NAME,
  buildBibleMessage,
  cleanTopic,
  detectBibleRequest,
  fetchPassage,
  lookUpBible,
  normalizeText,
  parseReference,
  searchVerses,
  summarizeBibleForTool,
};
