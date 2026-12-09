const test = require("node:test");
const assert = require("node:assert/strict");

const { SPECTRA_PERSONA, capabilitiesBrief } = require("../lib/persona.js");
const liveToken = require("../api/live-token.js");

test("the persona is SPECTRA and keeps the old names out of its mouth", () => {
  assert.match(SPECTRA_PERSONA, /You are SPECTRA/);
  assert.match(SPECTRA_PERSONA, /not Jarvis or Alice/);
  assert.doesNotMatch(SPECTRA_PERSONA, /You are Jarvis/);
});

test("the capability brief names only what is switched on", () => {
  const bare = capabilitiesBrief();
  assert.match(bare, /answer questions and hold a conversation/);
  assert.match(bare, /three-day forecast/);
  assert.match(bare, /draft an email for you to confirm/);
  assert.doesNotMatch(bare, /search the web/);
  assert.doesNotMatch(bare, /phone call/);
  assert.doesNotMatch(bare, /on your PC/);

  const full = capabilitiesBrief({ search: true, email: true, calling: true, pc: true });
  assert.match(full, /search the web for news, prices and scores/);
  assert.match(full, /send a draft email once you confirm it/);
  assert.match(full, /hand a phone call to your own phone/);
  assert.match(full, /open and close apps, folders and sites on your PC/);

  // The instruction that turns the list into a spoken answer travels with it.
  for (const text of [bare, full]) {
    assert.match(text, /asks what you can do/);
    assert.match(text, /never claim a capability that is not on it/);
    // Readable aloud: no bullets or markdown.
    assert.doesNotMatch(text, /^\s*[-*\d]+[.)]\s/mu);
    assert.doesNotMatch(text, /\*\*/);
  }

  // Scripture and web search are named out loud; search only when it is configured.
  assert.match(full, /mention that you can look up Bible verses and search the web/);
  assert.match(bare, /mention that you can look up Bible verses,/);
  assert.doesNotMatch(bare, /search the web/);
  assert.match(full, /look up Bible verses by reference or by topic/);
});

test("the live instruction carries a capability answer the model can speak", () => {
  const setup = liveToken.buildSetup({
    model: "gemini-live",
    voice: "Algieba",
    userName: "",
    pcEnabled: true,
    search: true,
    factsBlock: "",
    transcriptBlock: "",
  });

  const instruction = setup.systemInstruction.parts[0].text;
  assert.match(instruction, /You are SPECTRA/);
  assert.match(instruction, /What you can do: /);
  assert.match(instruction, /look up Bible verses by reference or by topic/);
  assert.match(instruction, /search the web for news, prices and scores/);
  assert.match(instruction, /open and close apps, folders and sites on your PC/);
  assert.match(instruction, /never recite a verse from memory/);

  // The live session can actually fetch scripture, not just talk about it.
  const names = setup.tools[0].functionDeclarations.map((tool) => tool.name);
  assert.ok(names.includes("bible_verse"), names.join(","));
});
