const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildStudyMessage,
  cleanPhrase,
  cleanWord,
  detectStudyRequest,
  summarizeDefinitionForTool,
  summarizeRelatedForTool,
  summarizeWikiForTool,
} = require("./_study.js");
const { detectBibleRequest } = require("./_bible.js");
const define = require("./define.js");
const related = require("./related.js");
const wiki = require("./wiki.js");

test("definition requests are recognised, and pronouns are left alone", () => {
  assert.deepEqual(detectStudyRequest("what does grace mean?"), { kind: "definition", word: "grace" });
  assert.deepEqual(detectStudyRequest("define selah"), { kind: "definition", word: "selah" });
  assert.deepEqual(detectStudyRequest("What's the meaning of mercy"), { kind: "definition", word: "mercy" });
  assert.deepEqual(detectStudyRequest("what does \"selah\" mean"), { kind: "definition", word: "selah" });
  assert.deepEqual(detectStudyRequest("what does grace mean in Ephesians 2:8"), { kind: "definition", word: "grace" });
  assert.deepEqual(detectStudyRequest("SPECTRA, what does hope mean?"), { kind: "definition", word: "hope" });

  // A follow-up about "it" must reach the model, not the dictionary.
  for (const input of [
    "what does it mean",
    "what does that mean",
    "what does this mean for us",
    "what does grace mean and how is it used",
    "what does the bible say about grace",
    "how do I define my goals",
    "what does 2+2 mean",
  ]) {
    assert.equal(detectStudyRequest(input), null, input);
  }
});

test("a word asked about inside a verse is still a study request", () => {
  // The chat pipeline now keeps both blocks for one sentence like this: the verse
  // quoted from the Bible provider, and the word defined from the dictionary.
  const message = "what does propitiation mean in Romans 3:25";
  assert.deepEqual(detectStudyRequest(message), { kind: "definition", word: "propitiation" });
  assert.equal(detectBibleRequest(message).reference, "Romans 3:25");

  const withAddress = "SPECTRA, what does grace mean in Ephesians 2:8?";
  assert.deepEqual(detectStudyRequest(withAddress), { kind: "definition", word: "grace" });
  assert.equal(detectBibleRequest(withAddress).reference, "Ephesians 2:8");
});

test("related-word and Wikipedia requests are recognised only on a clear cue", () => {
  assert.deepEqual(detectStudyRequest("synonyms for grace"), { kind: "related", word: "grace" });
  assert.deepEqual(detectStudyRequest("what are the antonyms of pride"), { kind: "related", word: "pride" });
  assert.deepEqual(detectStudyRequest("words related to hope please"), { kind: "related", word: "hope" });
  assert.deepEqual(detectStudyRequest("another word for mercy"), { kind: "related", word: "mercy" });

  assert.deepEqual(detectStudyRequest("wikipedia on the Book of Jonah"), {
    kind: "wiki",
    query: "the Book of Jonah",
  });
  assert.deepEqual(detectStudyRequest("give me the biography of Martin Luther"), {
    kind: "wiki",
    query: "Martin Luther",
  });

  // An ordinary request for context stays with the normal answer.
  for (const input of [
    "tell me about the book of Jonah",
    "who is the president of Kenya",
    "why is the sky blue",
    "read Psalm 23",
    "open youtube",
  ]) {
    assert.equal(detectStudyRequest(input), null, input);
  }
});

test("a word is cleaned and length-checked before it reaches the network", () => {
  assert.equal(cleanWord("  “Grace.”  "), "Grace");
  assert.equal(cleanWord("God's"), "God's");
  assert.equal(cleanWord("two words"), "");
  assert.equal(cleanWord("<script>"), "");
  assert.equal(cleanWord("a"), "");
  assert.equal(cleanWord("x".repeat(60)), "");
  assert.equal(cleanPhrase("still waters"), "still waters");
  assert.equal(cleanPhrase("one two three four five"), "");
});

test("the chat block quotes the provider text and forbids invention", () => {
  const definition = buildStudyMessage(
    { kind: "definition", word: "grace" },
    {
      word: "grace",
      phonetic: "/ɡreɪs/",
      definitions: [{ partOfSpeech: "noun", definition: "Unmerited favour.", example: "Grace be with you." }],
    },
  );
  assert.match(definition, /Unmerited favour\./);
  assert.match(definition, /\(noun\)/);
  assert.match(definition, /never add a sense that is not listed/i);

  const missingDefinition = buildStudyMessage({ kind: "definition", word: "zzzz" }, null);
  assert.match(missingDefinition, /couldn't find a definition/i);
  assert.doesNotMatch(missingDefinition, /Unmerited/);

  const relatedBlock = buildStudyMessage(
    { kind: "related", word: "grace" },
    { word: "grace", synonyms: ["mercy", "favour"], antonyms: [], related: ["kindness"] },
  );
  assert.match(relatedBlock, /synonyms: mercy, favour/);
  assert.match(relatedBlock, /similar words: kindness/);
  assert.match(relatedBlock, /not a definition/i);

  const wikiBlock = buildStudyMessage(
    { kind: "wiki", query: "Book of Jonah" },
    { query: "Book of Jonah", results: [{ title: "Book of Jonah", description: "book of the Bible", extract: "Jonah is the fifth of the Twelve Minor Prophets." }] },
  );
  assert.match(wikiBlock, /fifth of the Twelve Minor Prophets/);
  assert.match(wikiBlock, /Use only this summary/i);

  const missingWiki = buildStudyMessage({ kind: "wiki", query: "nowhere" }, { results: [] });
  assert.match(missingWiki, /couldn't find a summary/i);
});

test("the live tool summaries are short and speak what came back", () => {
  const definition = summarizeDefinitionForTool("grace", {
    word: "grace",
    phonetic: "/ɡreɪs/",
    definitions: [{ partOfSpeech: "noun", definition: "Unmerited favour." }],
  });
  assert.match(definition, /^"grace" \(\/ɡreɪs\/\): noun: Unmerited favour\./);
  assert.match(definition, /do not add senses/i);

  assert.match(
    summarizeDefinitionForTool("zzzz", null),
    /could not find one rather than guessing/i,
  );
  assert.match(
    summarizeRelatedForTool("grace", { word: "grace", synonyms: ["mercy"], antonyms: [], related: [] }),
    /synonyms: mercy/,
  );
  assert.match(summarizeRelatedForTool("grace", null), /rather than inventing some/i);
  assert.match(
    summarizeWikiForTool("Jonah", { results: [{ title: "Book of Jonah", description: "", extract: "A prophet." }] }),
    /^Wikipedia, "Book of Jonah"/,
  );
  assert.match(summarizeWikiForTool("nowhere", null), /could not find one/i);
});

test("the endpoints read a word or a topic and reject junk", () => {
  assert.deepEqual(define.readRequest({ word: "grace" }), { word: "grace" });
  assert.deepEqual(define.readRequest({ query: "grace" }), { word: "grace" });
  assert.equal(define.readRequest({ word: "two words" }), null);
  assert.equal(define.readRequest({ word: "x".repeat(200) }), null);
  assert.equal(define.readRequest({}), null);

  assert.deepEqual(related.readRequest({ word: "still waters" }), { word: "still waters" });
  assert.equal(related.readRequest({ word: "<b>" }), null);

  assert.deepEqual(wiki.readRequest({ query: "Book of Jonah" }), { query: "Book of Jonah" });
  assert.deepEqual(wiki.readRequest({ title: "Martin Luther" }), { query: "Martin Luther" });
  assert.equal(wiki.readRequest({ query: "x".repeat(200) }), null);
  assert.equal(wiki.readRequest({}), null);
});
