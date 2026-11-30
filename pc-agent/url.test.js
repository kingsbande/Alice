const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeHttpUrl } = require("./url.js");

test("normalizes bare domains and preserves valid HTTP URLs", () => {
  assert.equal(normalizeHttpUrl("fish.audio"), "https://fish.audio/");
  assert.equal(normalizeHttpUrl("http://example.com/path?q=1"), "http://example.com/path?q=1");
});

test("rejects unsafe and malformed URLs", () => {
  for (const value of [
    "javascript://alert(1)",
    "file:///C:/Windows",
    "ftp://example.com",
    "https://user:pass@example.com",
    "https://bad host.example",
    `https://${"a".repeat(2050)}.example`,
  ]) {
    assert.equal(normalizeHttpUrl(value), null, value);
  }
});
