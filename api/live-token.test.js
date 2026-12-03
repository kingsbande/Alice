const test = require("node:test");
const assert = require("node:assert/strict");

const liveToken = require("./live-token.js");

test("Live setup pins spoken and system response language to US English", () => {
  const setup = liveToken.buildSetup({
    model: "gemini-live",
    voice: "Algieba",
    userName: "Datty",
    pcEnabled: false,
    search: false,
  });

  assert.equal(
    setup.generationConfig.speechConfig.languageCode,
    "en-US",
  );
  assert.equal(
    setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    "Algieba",
  );

  const instruction = liveToken.buildInstruction("Datty");
  assert.match(instruction, /Always speak in English/);
  assert.match(instruction, /microphone is English-language input/);
  assert.match(instruction, /Do not switch languages/);
});

test("Algieba is the default Live voice", () => {
  const previous = process.env.GEMINI_LIVE_VOICE;
  process.env.GEMINI_LIVE_VOICE = "";
  try {
    assert.equal(liveToken.getVoice(), "Algieba");
  } finally {
    if (previous === undefined) delete process.env.GEMINI_LIVE_VOICE;
    else process.env.GEMINI_LIVE_VOICE = previous;
  }
});
