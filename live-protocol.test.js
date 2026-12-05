const test = require("node:test");
const assert = require("node:assert/strict");
const protocol = require("./live-protocol.js");

test("audio survives the float -> int16 -> base64 -> float round trip", () => {
  const input = new Float32Array([0, 0.5, -0.5, 1, -1, 1.5, -1.5, 0.123]);
  const pcm = protocol.floatToPcm16(input);
  assert.equal(pcm.length, input.length);
  assert.equal(pcm[3], 0x7fff);
  assert.equal(pcm[4], -0x8000);
  // Over-range samples are clamped, not wrapped: a loud input must not become noise.
  assert.equal(pcm[5], 0x7fff);
  assert.equal(pcm[6], -0x8000);

  const encoded = protocol.bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  const bytes = protocol.base64ToBytes(encoded);
  assert.equal(bytes.length, pcm.length * 2);

  const aligned = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  const back = protocol.pcm16ToFloat(aligned);
  assert.equal(back.length, input.length);
  for (let index = 0; index < input.length; index++) {
    const expected = Math.max(-1, Math.min(1, input[index]));
    assert.ok(Math.abs(back[index] - expected) < 0.001, `sample ${index}`);
  }
});

test("the audio message carries 16 kHz PCM in the MIME type", () => {
  const pcm = new Int16Array([1, 2, 3]);
  const message = protocol.buildAudioMessage(pcm);
  assert.equal(message.realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
  const bytes = protocol.base64ToBytes(message.realtimeInput.audio.data);
  assert.equal(bytes.length, 6);

  // A context that hands back another rate must be described honestly.
  const custom = protocol.buildAudioMessage(pcm, "audio/pcm;rate=48000");
  assert.equal(custom.realtimeInput.audio.mimeType, "audio/pcm;rate=48000");
});

test("audio level detects silence and normalizes float and PCM speech samples", () => {
  assert.equal(protocol.audioLevel(new Float32Array([0, 0, 0]), 1), 0);
  assert.ok(Math.abs(protocol.audioLevel(new Float32Array([0.1, -0.1]), 1) - 0.6) < 0.001);
  assert.ok(Math.abs(protocol.audioLevel(new Int16Array([3277, -3277]), 32768) - 0.6) < 0.001);
  assert.equal(protocol.audioLevel([], 1), 0);
});

test("setup always names the model and only adds resumption when resuming", () => {
  assert.deepEqual(protocol.buildSetup({ model: "gemini-3.8-live" }), {
    setup: { model: "models/gemini-3.8-live" },
  });
  assert.deepEqual(protocol.buildSetup({ model: "models/gemini-3.8-live", handle: "abc" }), {
    setup: { model: "models/gemini-3.8-live", sessionResumption: { handle: "abc" } },
  });
  assert.throws(() => protocol.buildSetup({}), /model/i);
  assert.throws(() => protocol.buildSetup(), /model/i);
});

test("a captured server frame is routed to audio, transcription and turn end", () => {
  const fired = [];
  const handlers = {
    onSetupComplete: () => fired.push("setup"),
    onAudio: (data, mime) => fired.push(`audio:${mime}:${protocol.base64ToBytes(data).length}`),
    onOutputTranscript: (text) => fired.push(`out:${text}`),
    onInputTranscript: (text) => fired.push(`in:${text}`),
    onTurnComplete: () => fired.push("turn"),
    onInterrupted: () => fired.push("interrupted"),
    onResumption: (handle) => fired.push(`handle:${handle}`),
  };

  assert.equal(protocol.handleServerMessage({ setupComplete: {} }, handlers), "setupComplete");
  assert.equal(
    protocol.handleServerMessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: protocol.bytesToBase64(new Uint8Array(480)) } }] },
        outputTranscription: { text: "Hello there" },
      },
    }, handlers),
    "audio+outputTranscription",
  );
  assert.equal(protocol.handleServerMessage({ serverContent: { inputTranscription: { text: "hi" } } }, handlers), "inputTranscription");
  assert.equal(protocol.handleServerMessage({ serverContent: { interrupted: true } }, handlers), "interrupted");
  assert.equal(protocol.handleServerMessage({ serverContent: { turnComplete: true } }, handlers), "turnComplete");
  assert.equal(
    protocol.handleServerMessage({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } }, handlers),
    "sessionResumptionUpdate",
  );

  assert.deepEqual(fired, [
    "setup",
    "audio:audio/pcm;rate=24000:480",
    "out:Hello there",
    "in:hi",
    "interrupted",
    "turn",
    "handle:h-1",
  ]);
});

test("tool calls, cancellations and goAway are recognised, and junk is ignored", () => {
  const calls = [];
  const handlers = {
    onToolCall: (list) => calls.push(list),
    onToolCancellation: (ids) => calls.push(ids),
    onGoAway: (timeLeft) => calls.push(timeLeft),
  };

  const message = { toolCall: { functionCalls: [{ id: "c1", name: "draft_email", args: { recipient: "mr banda" } }] } };
  assert.equal(protocol.handleServerMessage(message, handlers), "toolCall");
  assert.deepEqual(calls.shift(), [{ id: "c1", name: "draft_email", args: { recipient: "mr banda" } }]);

  assert.equal(protocol.handleServerMessage({ toolCallCancellation: { ids: ["c1"] } }, handlers), "toolCallCancellation");
  assert.deepEqual(calls.shift(), ["c1"]);

  assert.equal(protocol.handleServerMessage({ goAway: { timeLeft: "8s" } }, handlers), "goAway");
  assert.equal(calls.shift(), "8s");

  // The real endpoint sent empty {} frames during the probe; they must be inert.
  assert.equal(protocol.handleServerMessage({}, handlers), "unknown");
  assert.equal(protocol.handleServerMessage(null, handlers), "unknown");
  assert.equal(protocol.handleServerMessage({ serverContent: {} }, handlers), "serverContent");
  assert.equal(calls.length, 0);
});

test("a handler that throws does not stop the message from being processed", () => {
  const routed = [];
  const result = protocol.handleServerMessage({
    serverContent: { modelTurn: { parts: [
      { inlineData: { data: protocol.bytesToBase64(new Uint8Array(4)) } },
      { inlineData: { data: protocol.bytesToBase64(new Uint8Array(4)) } },
    ] } },
  }, {
    onAudio: (data) => {
      routed.push(data.length);
      throw new Error("boom");
    },
  });
  assert.equal(result, "audio+audio");
  assert.equal(routed.length, 2);
});

test("function call arguments are accepted as an object or a JSON string", () => {
  assert.deepEqual(protocol.functionCallArgs({ args: { action: "open_app", target: "notepad" } }), {
    action: "open_app",
    target: "notepad",
  });
  assert.deepEqual(protocol.functionCallArgs({ args: '{"decision":"confirm"}' }), { decision: "confirm" });
  assert.deepEqual(protocol.functionCallArgs({ args: "not json" }), {});
  assert.deepEqual(protocol.functionCallArgs({}), {});
  assert.deepEqual(protocol.functionCallArgs(null), {});
});

test("tool responses and turns use the documented envelopes", () => {
  const response = protocol.buildToolResponse([{ id: "c1", name: "draft_email", response: { result: "shown" } }]);
  assert.deepEqual(response, {
    toolResponse: { functionResponses: [{ id: "c1", name: "draft_email", response: { result: "shown" } }] },
  });

  assert.deepEqual(protocol.buildTurn("The email was sent."), {
    clientContent: { turns: [{ role: "user", parts: [{ text: "The email was sent." }] }], turnComplete: true },
  });
});
