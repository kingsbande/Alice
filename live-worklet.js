// Microphone capture for Live voice. Runs on the audio thread and hands the main
// thread fixed-size blocks of raw float samples, so no deprecated
// ScriptProcessorNode is needed and nothing is resampled twice.
//
// The context is created at 16 kHz, so these samples are already in the rate the
// Live API expects; live.js converts them to little-endian int16 and base64.
class AliceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const settings = (options && options.processorOptions) || {};
    this.chunkSize = Number.isSafeInteger(settings.chunkSamples) && settings.chunkSamples > 0
      ? settings.chunkSamples
      : 1600;
    this.buffer = new Float32Array(this.chunkSize);
    this.offset = 0;
    this.closed = false;
    this.port.onmessage = (event) => {
      if (event.data && event.data.close) this.closed = true;
    };
  }

  process(inputs) {
    if (this.closed) return false;
    const input = inputs[0];
    if (!input || !input.length) return true;
    const channel = input[0];
    if (!channel || !channel.length) return true;

    for (let index = 0; index < channel.length; index++) {
      this.buffer[this.offset++] = channel[index];
      if (this.offset === this.chunkSize) {
        const block = this.buffer.slice(0, this.chunkSize);
        this.port.postMessage(block.buffer, [block.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("alice-capture", AliceCapture);
