class EncounterCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(4096);
    this.count = 0;
    this.port.onmessage = () => {
      if (this.count) this.port.postMessage(this.samples.slice(0, this.count));
      this.port.postMessage('finished');
      this.finished = true;
    };
  }

  process(inputs) {
    if (this.finished) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      this.samples[this.count++] = sample;
      if (this.count === this.samples.length) {
        this.port.postMessage(this.samples, [this.samples.buffer]);
        this.samples = new Float32Array(4096);
        this.count = 0;
      }
    }
    return true;
  }
}

registerProcessor('encounter-capture', EncounterCapture);
