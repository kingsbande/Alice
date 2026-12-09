const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildBibleMessage,
  cleanTopic,
  detectBibleRequest,
  normalizeText,
  parseReference,
  summarizeBibleForTool,
} = require("../lib/bible.js");
const bible = require("../api/bible.js");

test("provider markup never reaches the spoken text", () => {
  // A removed tag must not split the word it wrapped, nor leave a space before
  // the punctuation that followed it.
  assert.equal(normalizeText("a future <span>hope</span> , and"), "a future hope, and");
  assert.equal(normalizeText("line one<br>line two"), "line one line two");
  assert.equal(normalizeText("\u201cWhich of you can add one moment?\u201d"), "Which of you can add one moment?");
  assert.equal(normalizeText(null), "");
});

test("references are parsed into a canonical form", () => {
  const cases = [
    ["Read John 3:16 to me", "John 3:16"],
    ["1 Corinthians 13:4-7", "1 Corinthians 13:4-7"],
    ["Romans 8:28–30", "Romans 8:28-30"],
    ["2 Timothy 3:16-17", "2 Timothy 3:16-17"],
    ["Psalm 23", "Psalms 23"],
    ["psalm 91:1", "Psalms 91:1"],
    ["1 John 4:8", "1 John 4:8"],
    ["Song of Solomon 2:1", "Song of Solomon 2:1"],
    ["Revelation 21:4", "Revelation 21:4"],
    ["mark 2:14 please", "Mark 2:14"],
  ];
  for (const [input, expected] of cases) {
    const parsed = parseReference(input);
    assert.ok(parsed, input);
    assert.equal(parsed.reference, expected, input);
  }
});

test("ordinary prose is not mistaken for scripture", () => {
  for (const input of [
    "why is the sky blue",
    "open youtube",
    "I got the job 2 days ago",
    "mark 2 items as done",
    "numbers 6 and 7 look wrong",
    "Job 1",
    "Mark 2",
  ]) {
    assert.equal(detectBibleRequest(input), null, input);
  }
  // The same words become a reference once a cue word or a verse colon is there.
  assert.equal(detectBibleRequest("Job 1:21").reference, "Job 1:21");
  assert.equal(detectBibleRequest("read Job 1").reference, "Job 1");
});

test("impossible references are refused instead of sent upstream", () => {
  assert.equal(parseReference("John 999:1"), null);
  assert.equal(parseReference("John 3:999"), null);
  assert.equal(parseReference("John 3:20-5"), null);
  assert.equal(parseReference("Psalms 119:1-70"), null);
  assert.equal(parseReference("x".repeat(500)), null);
});

test("a topic request is recognised and cleaned up", () => {
  assert.deepEqual(detectBibleRequest("what does the bible say about anxiety?"), {
    kind: "topic",
    topic: "anxiety",
  });
  assert.deepEqual(detectBibleRequest("find me a verse about hope, please"), {
    kind: "topic",
    topic: "hope",
  });
  assert.deepEqual(detectBibleRequest("verses on forgiveness"), {
    kind: "topic",
    topic: "forgiveness",
  });
  assert.equal(cleanTopic("  the fear of the Lord "), "fear of the Lord");
  assert.equal(cleanTopic("<script>"), "");
  assert.equal(cleanTopic("a"), "");
});

test("the chat block quotes the provider text and forbids invention", () => {
  const passage = { reference: "John 3:16", text: "For God so loved the world.", translation: "World English Bible" };
  const block = buildBibleMessage({ kind: "reference", reference: "John 3:16" }, passage);
  assert.match(block, /John 3:16 — "For God so loved the world\."/);
  assert.match(block, /World English Bible/);
  assert.match(block, /never add verses that are not shown here/i);

  const missing = buildBibleMessage({ kind: "reference", reference: "John 3:16" }, null);
  assert.match(missing, /couldn't retrieve that passage/i);
  assert.doesNotMatch(missing, /For God so loved/);

  const searchBlock = buildBibleMessage(
    { kind: "topic", topic: "anxiety" },
    { results: [{ reference: "1 Peter 5:7", text: "Cast all your worries on him." }] },
  );
  assert.match(searchBlock, /1 Peter 5:7 — "Cast all your worries on him\."/);
  assert.match(searchBlock, /Never invent a verse/);

  const noResults = buildBibleMessage({ kind: "topic", topic: "anxiety" }, { results: [] });
  assert.match(noResults, /returned nothing/i);
});

test("the live tool summary is short and speaks the reference", () => {
  const summary = summarizeBibleForTool(
    { kind: "reference", reference: "Psalms 23" },
    { reference: "Psalms 23", text: "Yahweh is my shepherd.", translation: "World English Bible" },
  );
  assert.match(summary, /^Psalms 23 \(World English Bible/);
  assert.match(summary, /Read it as written/);

  const empty = summarizeBibleForTool({ kind: "topic", topic: "hope" }, { results: [] });
  assert.match(empty, /could not find one/i);
});

test("the endpoint reads a reference, a topic, or a free-form query, and rejects junk", () => {
  assert.deepEqual(bible.readRequest({ reference: "John 3:16" }), {
    kind: "reference",
    reference: "John 3:16",
    book: "John",
    chapter: 3,
    verse: 16,
    endVerse: null,
  });
  assert.deepEqual(bible.readRequest({ topic: "hope" }), { kind: "topic", topic: "hope" });
  assert.equal(bible.readRequest({ query: "verse about patience" }).topic, "patience");
  assert.equal(bible.readRequest({ reference: "not a reference" }), null);
  assert.equal(bible.readRequest({ reference: "x".repeat(200) }), null);
  assert.equal(bible.readRequest({}), null);
});
