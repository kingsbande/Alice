const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizeForTool, buildWebResultsMessage } = require("../lib/search.js");

test("an empty search formats as nothing so the caller can say it is unsure", () => {
  assert.equal(summarizeForTool({ answer: "", results: [] }), "");
  assert.equal(summarizeForTool(null), "");
  assert.equal(summarizeForTool({ answer: "", results: [{ title: "", content: "   " }] }), "");
});

test("a tool summary is spoken-ready: sources stripped, numbered, and bounded", () => {
  const summary = summarizeForTool({
    answer: "AI news is busy today, see https://example.com/story for more.",
    results: [
      { title: "Story one", content: "Something happened. Read more at www.example.org/one" },
      { title: "Story two", content: "Another thing happened." },
    ],
  });

  assert.match(summary, /^Web results/);
  assert.match(summary, /Summary: AI news is busy today, see\s+for more\./);
  assert.match(summary, /1\. Story one: Something happened\. Read more at\s*$/m);
  assert.match(summary, /2\. Story two: Another thing happened\./);
  assert.equal(/https?:\/\//.test(summary), false);
  assert.equal(/www\./.test(summary), false);

  const long = summarizeForTool({
    answer: "a".repeat(500),
    results: Array.from({ length: 3 }, () => ({ title: "t", content: "c".repeat(400) })),
  });
  assert.ok(long.length <= 900, `summary length ${long.length}`);
});

test("the chat prompt block keeps its guidance and stays under the cap", () => {
  const block = buildWebResultsMessage("Summary line", [
    { title: "One", content: "First body https://example.com/x" },
  ]);
  assert.match(block, /^Web results/);
  assert.match(block, /Search summary: Summary line/);
  assert.equal(/https?:\/\//.test(block), false);
  assert.ok(block.length <= 1200);

  const huge = buildWebResultsMessage("b".repeat(400), [
    { title: "T".repeat(400), content: "C".repeat(2000) },
  ]);
  assert.ok(huge.length <= 1200, `block length ${huge.length}`);
});
