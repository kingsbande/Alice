const test = require("node:test");
const assert = require("node:assert/strict");

const liveToken = require("../api/live-token.js");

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

test("Live declares the calendar and map tools only when they are configured", () => {
  const names = (setup) => setup.tools[0].functionDeclarations.map((tool) => tool.name);
  const base = {
    model: "gemini-live",
    voice: "Algieba",
    userName: "",
    pcEnabled: false,
    search: false,
    factsBlock: "",
    transcriptBlock: "",
  };

  const previous = {
    id: process.env.GOOGLE_CALENDAR_CLIENT_ID,
    secret: process.env.GOOGLE_CALENDAR_CLIENT_SECRET,
    refresh: process.env.GOOGLE_CALENDAR_REFRESH_TOKEN,
    key: process.env.GOOGLE_CALENDAR_API_KEY,
    apify: process.env.APIFY_API_KEY,
  };
  for (const name of Object.keys(previous)) delete process.env[name];
  try {
    const without = liveToken.buildSetup(base);
    assert.ok(!names(without).includes("calendar_agenda"));
    assert.ok(!names(without).includes("find_places"));

    // An API key reads but cannot write, so no write tool is declared with one.
    process.env.GOOGLE_CALENDAR_API_KEY = "key";
    process.env.APIFY_API_KEY = "token";
    const withApiKey = liveToken.buildSetup(base);
    assert.ok(names(withApiKey).includes("calendar_agenda"));
    assert.ok(names(withApiKey).includes("find_places"));
    assert.ok(!names(withApiKey).includes("calendar_create"));
    assert.ok(!names(withApiKey).includes("calendar_delete"));

    // OAuth is what can add and delete, so both tools appear with it.
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "id";
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET = "secret";
    process.env.GOOGLE_CALENDAR_REFRESH_TOKEN = "refresh";
    const withBoth = liveToken.buildSetup(base);
    assert.ok(names(withBoth).includes("calendar_create"));
    assert.ok(names(withBoth).includes("calendar_delete"));

    const instruction = withBoth.systemInstruction.parts[0].text;
    assert.match(instruction, /call calendar_agenda/);
    assert.match(instruction, /call calendar_create/);
    assert.match(instruction, /call calendar_delete/);
    assert.match(instruction, /call find_places/);
    assert.match(instruction, /read your Google Calendar/);
    assert.match(instruction, /add or delete an event once you confirm/);
    assert.match(instruction, /find nearby businesses/);

    // The Live schema rejects unknown keywords, so nothing outside the allowlist survives.
    const calendarTool = withBoth.tools[0].functionDeclarations.find((tool) => tool.name === "calendar_agenda");
    assert.ok(calendarTool.parameters.properties.when);
    assert.equal(calendarTool.parameters.additionalProperties, undefined);
  } finally {
    for (const [name, value] of Object.entries({
      GOOGLE_CALENDAR_CLIENT_ID: previous.id,
      GOOGLE_CALENDAR_CLIENT_SECRET: previous.secret,
      GOOGLE_CALENDAR_REFRESH_TOKEN: previous.refresh,
      GOOGLE_CALENDAR_API_KEY: previous.key,
      APIFY_API_KEY: previous.apify,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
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
