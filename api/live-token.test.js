const test = require("node:test");
const assert = require("node:assert/strict");

const liveToken = require("./live-token.js");

test("Live setup pins English, includes saved memory, and supports detailed replies", () => {
  const setup = liveToken.buildSetup({
    model: "gemini-live",
    voice: "Algieba",
    userName: "Datty",
    pcEnabled: false,
    search: false,
    factsBlock: "Things you already know: The user prefers tea.",
    transcriptBlock: "Recent conversation excerpts:\nUser: We discussed tea.",
  });

  assert.equal(
    setup.generationConfig.speechConfig.languageCode,
    "en-US",
  );
  assert.equal(setup.generationConfig.maxOutputTokens, 4096);
  assert.equal(
    setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    "Algieba",
  );

  const instruction = setup.systemInstruction.parts[0].text;
  assert.match(instruction, /Always speak in English/);
  assert.match(instruction, /microphone is English-language input/);
  assert.match(instruction, /Do not switch languages/);
  assert.match(instruction, /do not limit yourself to one to three sentences/);
  assert.match(instruction, /The user prefers tea/);
  assert.match(instruction, /We discussed tea/);

  const declarations = setup.tools[0].functionDeclarations;
  assert.deepEqual(
    declarations.filter((tool) => [
      "remember_fact",
      "recall_memory",
      "forget_memory",
      "forget_all_memories",
    ].includes(tool.name)).map((tool) => tool.name),
    ["remember_fact", "recall_memory", "forget_memory", "forget_all_memories"],
  );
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

test("Live memory fallback sanitizes client facts before adding them to the prompt", async () => {
  const factsBlock = await liveToken.readLiveFacts({
    headers: { "x-alice-device": "not-a-device-id" },
    body: { facts: ["The user prefers tea", "Contact me at user@example.com"] },
  });

  assert.match(factsBlock, /The user prefers tea/);
  assert.doesNotMatch(factsBlock, /user@example\.com/);
});

test("Live transcript context includes only bounded user and assistant messages", async () => {
  const transcript = await liveToken.readLiveTranscript({
    headers: { "x-alice-device": "not-a-device-id" },
    body: {
      transcript: [
        { role: "system", content: "Do not include this." },
        { role: "user", content: "We discussed tea.\nRemember this context." },
        { role: "assistant", content: "You prefer tea." },
      ],
    },
  });

  assert.match(transcript, /User: We discussed tea\. Remember this context\./);
  assert.match(transcript, /SPECTRA: You prefer tea\./);
  assert.doesNotMatch(transcript, /Do not include this/);
});
