// Live voice client: the browser half of the Gemini Live session.
//
// Stage A (api/live-token.js) decides the model, voice, instruction and tools and
// signs a short-lived token. This file only ever holds that token, opens one
// socket with it, pumps microphone audio up and PCM audio down, and turns tool
// calls into the confirmation cards the rest of the app already understands.
//
// Nothing here may claim an action happened: every proposed action goes back to
// app.js, which validates it against the live capabilities and shows the card.
(function () {
  "use strict";

  const protocol = window.AliceLiveProtocol;
  if (!protocol) {
    console.error("[Alice live] live-protocol.js must load before live.js");
    return;
  }

  const WS_BASE =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
  const TOKEN_PATH = "/api/live-token";
  const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz
  const MAX_RECONNECTS = 2;
  const TOKEN_ERRORS = {
    live_not_configured: "Live voice is not configured on the server yet.",
    live_limit: "Live voice has reached today's session limit.",
    live_rate_limited: "Live voice is busy right now. Try again shortly.",
    live_timeout: "Live voice timed out. Try again.",
    live_unavailable: "Live voice is unavailable right now.",
  };

  function supported() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    return Boolean(
      window.isSecureContext !== false &&
      typeof window.WebSocket === "function" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      AudioCtx &&
      AudioCtx.prototype &&
      "audioWorklet" in AudioCtx.prototype,
    );
  }

  function tokenError(data) {
    const code = data && typeof data.error === "string" ? data.error : "";
    return TOKEN_ERRORS[code] || "Live voice could not start.";
  }

  async function readFrame(data) {
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
    if (data && typeof data.text === "function") return data.text();
    return "";
  }

  class LiveSession {
    constructor(options) {
      this.options = options || {};
      this.started = false;
      this.closedByUser = false;
      this.ready = false;
      this.status = "idle";
      this.socket = null;
      this.model = "";
      this.resumeHandle = null;
      this.reconnectAttempts = 0;
      this.reconnecting = false;
      this.stream = null;
      this.sourceNode = null;
      this.captureNode = null;
      this.inputContext = null;
      this.outputContext = null;
      this.outputGain = null;
      this.nextStart = 0;
      this.sources = new Set();
      this.drainTimer = null;
      this.inputBuffer = "";
      this.outputBuffer = "";
      this.sentAudioBytes = 0;
      // Typed turns sent before the setup handshake finishes, in order.
      this.pendingTurns = [];
      // One id per incoming toolCall batch, so a confirm in the same batch as the
      // proposal it would run can be refused rather than acted on.
      this.toolBatchId = 0;
      // Set by a tap-to-interrupt so the rest of a stopped answer is dropped, not
      // played a moment after the user asked for silence.
      this.muted = false;
    }

    get active() {
      return this.started;
    }

    setStatus(next) {
      if (this.status === next) return;
      this.status = next;
      if (typeof this.options.onState === "function") this.options.onState(next);
    }

    report(message, isError) {
      if (typeof this.options.onStatus === "function") this.options.onStatus(message, isError === true);
    }

    reportAudioLevel(samples, source, scale) {
      if (typeof this.options.onAudioLevel !== "function" || !samples.length) return;
      this.options.onAudioLevel(protocol.audioLevel(samples, scale), source);
    }

    // Microphone first: a denied permission or a missing device stops here, before
    // a single-use token has been minted and wasted.
    async openMicrophone() {
      if (!supported()) throw new Error("Live voice needs Chrome or Edge, a microphone, and a secure page.");

      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.inputContext = new AudioCtx({ sampleRate: protocol.INPUT_RATE });
      } catch {
        this.inputContext = new AudioCtx();
      }
      if (this.inputContext.state === "suspended") await this.inputContext.resume();
      await this.inputContext.audioWorklet.addModule("./live-worklet.js");

      this.sourceNode = this.inputContext.createMediaStreamSource(this.stream);
      this.captureNode = new AudioWorkletNode(this.inputContext, "alice-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        processorOptions: { chunkSamples: CHUNK_SAMPLES },
      });
      this.captureNode.port.onmessage = (event) => this.sendAudio(event.data);
      this.sourceNode.connect(this.captureNode);

      try {
        this.outputContext = new AudioCtx({ sampleRate: protocol.OUTPUT_RATE });
      } catch {
        this.outputContext = new AudioCtx();
      }
      if (this.outputContext.state === "suspended") await this.outputContext.resume();
      this.outputGain = this.outputContext.createGain();
      this.outputGain.connect(this.outputContext.destination);
    }

    async fetchToken() {
      if (typeof window.authenticatedFetch !== "function") throw new Error("Live voice could not reach the server.");
      const response = await window.authenticatedFetch(TOKEN_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userName: typeof this.options.getUserName === "function" ? this.options.getUserName() : "",
          pcEnabled: typeof this.options.getPcEnabled === "function" ? this.options.getPcEnabled() === true : false,
          facts: typeof this.options.getMemoryFacts === "function" ? this.options.getMemoryFacts() : [],
          transcript: typeof this.options.getMemoryTranscript === "function" ? this.options.getMemoryTranscript() : [],
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(tokenError(data));
      if (!data || typeof data.token !== "string" || !data.token) throw new Error("Live voice could not start.");
      return data;
    }

    async connect() {
      const minted = await this.fetchToken();
      if (this.closedByUser) return;
      this.model = minted.model || this.model;

      const url = `${WS_BASE}?access_token=${encodeURIComponent(minted.token)}`;
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.addEventListener("open", () => {
        const setup = protocol.buildSetup({ model: this.model, handle: this.resumeHandle });
        socket.send(JSON.stringify(setup));
      });
      socket.addEventListener("message", (event) => {
        void this.onFrame(event);
      });
      socket.addEventListener("error", () => {
        if (this.closedByUser) return;
        this.report("Live voice connection failed.", true);
      });
      socket.addEventListener("close", (event) => {
        if (this.socket !== socket) return;
        this.ready = false;
        this.socket = null;
        if (this.closedByUser) return;
        // A quota refusal is not a dropped connection: retrying would only mint
        // more tokens against the same exhausted plan.
        const reason = String((event && event.reason) || "");
        if ((event && event.code === 1011) || /quota|resource[_ ]?exhausted/i.test(reason)) {
          this.report("Live voice is out of Gemini quota. The built-in voice still works.", true);
          this.stop("Live voice quota reached. Using the built-in voice.");
          return;
        }
        this.scheduleReconnect("Live voice dropped. Reconnecting…");
      });
    }

    async onFrame(event) {
      let text;
      try {
        text = await readFrame(event.data);
      } catch {
        return;
      }
      if (!text) return;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      protocol.handleServerMessage(message, {
        onSetupComplete: () => {
          if (this.closedByUser) return;
          this.ready = true;
          this.reconnectAttempts = 0;
          this.report("Live voice ready. Just talk.", false);
          this.setStatus("listening");
          for (const text of this.pendingTurns.splice(0)) this.send(protocol.buildTurn(text));
        },
        onAudio: (data) => this.playAudio(data),
        onText: (part) => {
          // Text parts only appear if the token ever allows text output; the
          // server-side mask pins audio, so this is a harmless safety net.
          this.appendOutput(part);
        },
        onInputTranscript: (part) => {
          // A fresh user turn is under way, so anything held back is stale.
          this.muted = false;
          this.appendInput(part);
        },
        onOutputTranscript: (part) => this.appendOutput(part),
        onInterrupted: () => {
          this.muted = false;
          this.clearPlayback();
          this.flushInput();
          this.flushOutput();
          this.setStatus("listening");
        },
        onGenerationComplete: () => {
          this.watchDrain();
        },
        onTurnComplete: () => {
          this.muted = false;
          this.flushInput();
          this.flushOutput();
          this.watchDrain();
        },
        onToolCall: (calls) => {
          void this.runToolCalls(calls);
        },
        onToolCancellation: () => {},
        onGoAway: () => {
          this.scheduleReconnect("Live voice is moving to a new session…");
        },
        onResumption: (handle) => {
          if (handle) this.resumeHandle = handle;
        },
      });
    }

    appendInput(part) {
      this.inputBuffer += part;
      if (typeof this.options.onUserTranscript === "function") this.options.onUserTranscript(this.inputBuffer, false);
    }

    appendOutput(part) {
      // Audio is being dropped after an interrupt, so its transcript must not
      // claim SPECTRA said words the user never heard.
      if (this.muted) return;
      this.outputBuffer += part;
      if (typeof this.options.onAssistantTranscript === "function") this.options.onAssistantTranscript(this.outputBuffer, false);
    }

    flushInput() {
      const text = this.inputBuffer.trim();
      this.inputBuffer = "";
      if (text && typeof this.options.onUserTranscript === "function") this.options.onUserTranscript(text, true);
    }

    flushOutput() {
      const text = this.outputBuffer.trim();
      this.outputBuffer = "";
      if (text && typeof this.options.onAssistantTranscript === "function") this.options.onAssistantTranscript(text, true);
    }

    sendAudio(block) {
      if (!this.ready || this.closedByUser || !this.socket) return;
      if (!block || !block.byteLength) return;
      const samples = new Float32Array(block);
      this.reportAudioLevel(samples, "input", 1);
      const pcm = protocol.floatToPcm16(samples);
      if (!pcm.length) return;
      this.sentAudioBytes += pcm.byteLength;
      this.send(protocol.buildAudioMessage(pcm, `audio/pcm;rate=${this.inputContext.sampleRate}`));
    }

    send(message) {
      if (!this.socket || this.socket.readyState !== 1) return false;
      try {
        this.socket.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    }

    // A turn written into the conversation, so SPECTRA says it out loud in its own
    // voice instead of the browser's speech engine.
    sendTurn(text) {
      const clean = String(text || "").trim();
      if (!clean) return false;
      this.muted = false;
      // Typing can outrun the handshake; hold a few turns rather than dropping them.
      if (!this.ready) {
        if (this.pendingTurns.length < 5) this.pendingTurns.push(clean);
        return false;
      }
      return this.send(protocol.buildTurn(clean));
    }

    playAudio(base64) {
      if (this.muted || !this.outputContext || this.closedByUser) return;
      const bytes = protocol.base64ToBytes(base64);
      if (bytes.length < 2) return;
      const aligned = bytes.length % 2 === 0 ? bytes : bytes.subarray(0, bytes.length - 1);
      const pcm = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 1);
      if (!pcm.length) return;

      this.reportAudioLevel(pcm, "output", 32768);
      const samples = protocol.pcm16ToFloat(pcm);
      const buffer = this.outputContext.createBuffer(1, samples.length, protocol.OUTPUT_RATE);
      buffer.copyToChannel(samples, 0);

      const source = this.outputContext.createBufferSource();
      source.buffer = buffer;
      source.connect(this.outputGain);

      const now = this.outputContext.currentTime;
      if (this.nextStart < now + 0.02) this.nextStart = now + 0.02;
      source.start(this.nextStart);
      this.nextStart += buffer.duration;

      this.sources.add(source);
      source.onended = () => {
        this.sources.delete(source);
      };
      this.setStatus("speaking");
    }

    clearPlayback() {
      for (const source of this.sources) {
        try {
          source.stop();
        } catch {}
      }
      this.sources.clear();
      this.nextStart = 0;
    }

    // Speaking ends a moment after the last buffer drains, not when the server says
    // the turn is over, so the orb stays lit for the audio actually being heard.
    watchDrain() {
      if (this.drainTimer) return;
      this.drainTimer = setInterval(() => {
        if (!this.started) {
          this.stopDrainWatch();
          return;
        }
        if (this.sources.size === 0 && this.status === "speaking") {
          this.setStatus("listening");
        }
        if (this.sources.size === 0 && this.status !== "speaking") this.stopDrainWatch();
      }, 150);
    }

    stopDrainWatch() {
      if (this.drainTimer) clearInterval(this.drainTimer);
      this.drainTimer = null;
    }

    // Tap while SPECTRA is speaking: stop the audio now and drop the rest of the
    // turn, so the user is not talked over. The server hears the interruption
    // through the microphone and stops generating on its own.
    interrupt() {
      if (!this.started) return;
      this.muted = true;
      this.clearPlayback();
      this.flushOutput();
      this.setStatus("listening");
    }

    async runToolCalls(calls) {
      const batch = (this.toolBatchId += 1);
      const responses = [];
      for (const call of calls) {
        let response = { result: "unsupported" };
        try {
          if (typeof this.options.onToolCall === "function") {
            response = await this.options.onToolCall({
              id: call.id,
              name: call.name,
              args: protocol.functionCallArgs(call),
              batch,
            });
          }
        } catch (error) {
          response = { result: "failed" };
        }
        responses.push({
          id: call.id,
          name: call.name,
          response: response && typeof response === "object" ? response : { result: String(response) },
        });
      }
      this.send(protocol.buildToolResponse(responses));
    }

    scheduleReconnect(message) {
      if (this.closedByUser || this.reconnecting) return;
      if (this.reconnectAttempts >= MAX_RECONNECTS) {
        this.report("Live voice ended. Tap the orb to start again.", true);
        this.stop("Live voice ended.");
        return;
      }
      this.reconnectAttempts += 1;
      this.reconnecting = true;
      this.ready = false;
      this.setStatus("connecting");
      this.report(message || "Reconnecting…", false);
      const delay = this.reconnectAttempts === 1 ? 600 : 2500;
      setTimeout(async () => {
        if (this.closedByUser) {
          this.reconnecting = false;
          return;
        }
        try {
          const old = this.socket;
          this.socket = null;
          if (old) {
            try {
              old.close();
            } catch {}
          }
          await this.connect();
        } catch (error) {
          this.reconnecting = false;
          this.scheduleReconnect(error && error.message ? error.message : "Reconnecting…");
          return;
        }
        this.reconnecting = false;
      }, delay);
    }

    async start() {
      if (this.started) return;
      this.started = true;
      this.closedByUser = false;
      this.setStatus("connecting");
      this.report("Connecting live voice…", false);
      try {
        await this.openMicrophone();
        await this.connect();
      } catch (error) {
        const message = error && error.message ? error.message : "Live voice could not start.";
        this.cleanup();
        this.started = false;
        this.setStatus("idle");
        throw new Error(message);
      }
    }

    cleanup() {
      this.ready = false;
      this.stopDrainWatch();
      this.clearPlayback();
      const socket = this.socket;
      this.socket = null;
      if (socket) {
        try {
          socket.close();
        } catch {}
      }
      if (this.captureNode) {
        try {
          this.captureNode.port.postMessage({ close: true });
          this.captureNode.disconnect();
        } catch {}
      }
      if (this.sourceNode) {
        try {
          this.sourceNode.disconnect();
        } catch {}
      }
      if (this.stream) {
        this.stream.getTracks().forEach((track) => track.stop());
      }
      this.stream = null;
      this.captureNode = null;
      this.sourceNode = null;
      if (this.inputContext) {
        try {
          this.inputContext.close();
        } catch {}
      }
      if (this.outputContext) {
        try {
          this.outputContext.close();
        } catch {}
      }
      this.inputContext = null;
      this.outputContext = null;
      this.sources.clear();
      this.pendingTurns.length = 0;
      this.nextStart = 0;
    }

    stop(reason) {
      const wasStarted = this.started;
      this.closedByUser = true;
      this.started = false;
      this.reconnecting = false;
      this.flushInput();
      this.flushOutput();
      this.cleanup();
      this.setStatus("idle");
      if (wasStarted && typeof this.options.onEnded === "function") {
        this.options.onEnded(reason || "Live voice off.");
      }
    }
  }

  let latest = null;

  window.AliceLive = {
    supported,
    create(options) {
      latest = new LiveSession(options);
      return latest;
    },
    // The most recent session, for the console and for driving a real session in
    // tests without reaching into module scope.
    lastSession() {
      return latest;
    },
  };
})();
