const test = require("node:test");
const assert = require("node:assert/strict");
const {
  selectTools,
  toolSchemas,
  validatePcAction,
} = require("../lib/tools.js");

const capabilities = { apps: [], folders: [], sites: [], controls: ["open_url"] };

test("open_url is offered and its URL is normalized for confirmation", () => {
  for (const message of ["Open fish audio for me", "Go to fish.audio"]) {
    const selected = selectTools({ message, hasPcCapabilities: true, capabilities });
    const tool = selected.find((item) => item.name === "pc_action");
    assert.ok(tool, message);

    const schema = toolSchemas([tool], capabilities)[0].function.parameters;
    assert.ok(schema.anyOf.some((condition) =>
      condition.properties.action.enum.includes("open_url") &&
      condition.required.includes("url")));
  }

  assert.deepEqual(validatePcAction({ action: "open_url", url: "fish.audio" }, capabilities), {
    action: "open_url",
    target: null,
    text: null,
    url: "https://fish.audio/",
  });
});

test("open_url rejects unsafe or malformed addresses and unavailable controls", () => {
  for (const url of [
    "javascript://alert(1)",
    "file:///C:/Windows",
    "ftp://example.com",
    "https://user:pass@example.com",
    "https://bad host.example",
    `https://${"a".repeat(2050)}.example`,
  ]) {
    assert.equal(validatePcAction({ action: "open_url", url }, capabilities), null, url);
  }
  assert.equal(validatePcAction(
    { action: "open_url", url: "https://fish.audio" },
    { ...capabilities, controls: [] },
  ), null);
});
