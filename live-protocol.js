// Pure helpers shared by the Live voice client and its tests. No DOM, no socket:
// everything here can be exercised from Node, which is the only way to prove the
// message shapes without a browser.
//
// The shapes match what the live v1beta endpoint actually sends (checked against a
// real session): binary frames carrying JSON, `serverContent.modelTurn.parts[].
// inlineData` for 24 kHz audio, `outputTranscription`/`inputTranscription`,
// `toolCall.functionCalls`, `sessionResumptionUpdate.newHandle`, `goAway`.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AliceLiveProtocol = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const INPUT_RATE = 16000;
  const OUTPUT_RATE = 24000;
  const INPUT_MIME = `audio/pcm;rate=${INPUT_RATE}`;

  function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer === "function" && typeof Buffer.from === "function") {
      return Buffer.from(view).toString("base64");
    }
    let binary = "";
    const step = 0x8000;
    for (let index = 0; index < view.length; index += step) {
      binary += String.fromCharCode.apply(null, view.subarray(index, index + step));
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    if (typeof text !== "string" || !text) return new Uint8Array(0);
    if (typeof Buffer === "function" && typeof Buffer.from === "function") {
      const buffer = Buffer.from(text, "base64");
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  // The worklet hands over float samples; the wire wants little-endian int16.
  function floatToPcm16(input) {
    const out = new Int16Array(input.length);
    for (let index = 0; index < input.length; index++) {
      const sample = Math.max(-1, Math.min(1, input[index]));
      out[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    return out;
  }

  function pcm16ToFloat(input) {
    const out = new Float32Array(input.length);
    for (let index = 0; index < input.length; index++) out[index] = input[index] / 0x8000;
    return out;
  }

  function audioLevel(samples, scale) {
    if (!samples || !samples.length || !Number.isFinite(scale) || scale <= 0) return 0;
    let sumSquares = 0;
    for (let index = 0; index < samples.length; index++) {
      const sample = samples[index] / scale;
      sumSquares += sample * sample;
    }
    return Math.min(1, Math.sqrt(sumSquares / samples.length) * 6);
  }

  // `model` is required by the setup schema even when the token's field mask
  // already pins it; a resumption handle rides along on reconnect.
  function buildSetup(options) {
    const settings = options || {};
    const model = String(settings.model || "").trim().replace(/^models\//, "");
    if (!model) throw new Error("A Live model is required.");
    const setup = { model: `models/${model}` };
    if (typeof settings.handle === "string" && settings.handle) {
      setup.sessionResumption = { handle: settings.handle };
    }
    return { setup };
  }

  // The rate travels in the MIME type, so a browser that hands back a context at
  // a different rate than asked still sends something the server can read.
  function buildAudioMessage(pcm16, mimeType) {
    return {
      realtimeInput: {
        audio: {
          data: bytesToBase64(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)),
          mimeType: mimeType || INPUT_MIME,
        },
      },
    };
  }

  function buildTurn(text) {
    return {
      clientContent: {
        turns: [{ role: "user", parts: [{ text: String(text) }] }],
        turnComplete: true,
      },
    };
  }

  function buildToolResponse(functionResponses) {
    return { toolResponse: { functionResponses } };
  }

  // The Live API sends a function call's arguments as an object, but tolerate a
  // JSON string so a shape change cannot throw inside a socket handler.
  function functionCallArgs(call) {
    if (!call) return {};
    const args = call.args;
    if (args && typeof args === "object") return args;
    if (typeof args === "string" && args.trim()) {
      try {
        const parsed = JSON.parse(args);
        return parsed && typeof parsed === "object" ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  function call(handler, ...args) {
    if (typeof handler === "function") {
      try {
        handler(...args);
      } catch (error) {
        // One bad handler must not take the socket's message loop down with it.
        if (typeof console !== "undefined" && console.debug) console.debug("[Alice live handler]", error);
      }
    }
  }

  // Routes one decoded server message to the right callback and reports which
  // parts fired, which is what the tests assert on.
  function handleServerMessage(message, handlers) {
    if (!message || typeof message !== "object") return "unknown";
    const h = handlers || {};

    if (message.setupComplete) {
      call(h.onSetupComplete);
      return "setupComplete";
    }

    if (message.serverContent) {
      const content = message.serverContent;
      const fired = [];
      const parts = content.modelTurn && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
      for (const part of parts) {
        if (part && part.inlineData && typeof part.inlineData.data === "string") {
          call(h.onAudio, part.inlineData.data, part.inlineData.mimeType || `audio/pcm;rate=${OUTPUT_RATE}`);
          fired.push("audio");
        }
        if (part && typeof part.text === "string" && part.text) {
          call(h.onText, part.text);
          fired.push("text");
        }
      }
      if (content.inputTranscription && typeof content.inputTranscription.text === "string") {
        call(h.onInputTranscript, content.inputTranscription.text);
        fired.push("inputTranscription");
      }
      if (content.outputTranscription && typeof content.outputTranscription.text === "string") {
        call(h.onOutputTranscript, content.outputTranscription.text);
        fired.push("outputTranscription");
      }
      if (content.interrupted) {
        call(h.onInterrupted);
        fired.push("interrupted");
      }
      if (content.generationComplete) {
        call(h.onGenerationComplete);
        fired.push("generationComplete");
      }
      if (content.turnComplete) {
        call(h.onTurnComplete);
        fired.push("turnComplete");
      }
      return fired.join("+") || "serverContent";
    }

    if (message.toolCall && Array.isArray(message.toolCall.functionCalls) && message.toolCall.functionCalls.length) {
      call(h.onToolCall, message.toolCall.functionCalls);
      return "toolCall";
    }

    if (message.toolCallCancellation && Array.isArray(message.toolCallCancellation.ids)) {
      call(h.onToolCancellation, message.toolCallCancellation.ids);
      return "toolCallCancellation";
    }

    if (message.goAway) {
      call(h.onGoAway, message.goAway.timeLeft || null);
      return "goAway";
    }

    if (message.sessionResumptionUpdate) {
      const update = message.sessionResumptionUpdate;
      call(h.onResumption, typeof update.newHandle === "string" ? update.newHandle : null, update.resumable === true);
      return "sessionResumptionUpdate";
    }

    return "unknown";
  }

  return {
    INPUT_RATE,
    OUTPUT_RATE,
    INPUT_MIME,
    bytesToBase64,
    base64ToBytes,
    floatToPcm16,
    pcm16ToFloat,
    audioLevel,
    buildSetup,
    buildAudioMessage,
    buildTurn,
    buildToolResponse,
    functionCallArgs,
    handleServerMessage,
  };
});
