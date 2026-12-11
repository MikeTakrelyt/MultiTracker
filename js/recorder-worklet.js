class MultiTrackerCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._capturing = false;
    this._channels = 1;
    this._chunkTarget = 2048;
    this._accL = new Float32Array(this._chunkTarget);
    this._accR = new Float32Array(this._chunkTarget);
    this._accFill = 0;
    this._chunkStartTime = 0;
    this._meterBlocks = 0;
    this._meterPeak = 0;

    this.port.onmessage = (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'start') {
        this._channels = msg.channels === 2 ? 2 : 1;
        this._capturing = true;
        this._accFill = 0;
        this._chunkStartTime = currentTime;
      } else if (msg.type === 'stop') {
        this._flushChunk();
        this._capturing = false;
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  _flushChunk() {
    if (this._accFill <= 0) return;
    const count = this._accFill;
    const left = this._accL.slice(0, count);
    if (this._channels === 2) {
      const right = this._accR.slice(0, count);
      this.port.postMessage(
        {
          type: 'chunk',
          channels: [left, right],
          frameCount: count,
          contextTime: this._chunkStartTime
        },
        [left.buffer, right.buffer]
      );
    } else {
      this.port.postMessage(
        {
          type: 'chunk',
          channels: [left],
          frameCount: count,
          contextTime: this._chunkStartTime
        },
        [left.buffer]
      );
    }
    this._accFill = 0;
    this._chunkStartTime = currentTime;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0]?.length) {
      return true;
    }

    const ch0 = input[0];
    const ch1 = input.length > 1 && input[1]?.length ? input[1] : null;
    const frames = ch0.length;

    let blockPeak = 0;
    for (let i = 0; i < frames; i += 1) {
      const a0 = Math.abs(ch0[i]);
      if (a0 > blockPeak) blockPeak = a0;
      if (ch1) {
        const a1 = Math.abs(ch1[i]);
        if (a1 > blockPeak) blockPeak = a1;
      }
    }
    if (blockPeak > this._meterPeak) {
      this._meterPeak = blockPeak;
    }
    this._meterBlocks += 1;
    if (this._meterBlocks >= 12) {
      this.port.postMessage({ type: 'meter', peak: this._meterPeak });
      this._meterBlocks = 0;
      this._meterPeak = 0;
    }

    if (this._capturing) {
      if (this._accFill === 0) {
        this._chunkStartTime = currentTime;
      }
      let readPos = 0;
      while (readPos < frames) {
        const space = this._chunkTarget - this._accFill;
        const take = Math.min(space, frames - readPos);
        this._accL.set(ch0.subarray(readPos, readPos + take), this._accFill);
        if (this._channels === 2) {
          this._accR.set((ch1 || ch0).subarray(readPos, readPos + take), this._accFill);
        }
        this._accFill += take;
        readPos += take;
        if (this._accFill >= this._chunkTarget) {
          this._flushChunk();
          if (readPos < frames) {
            this._chunkStartTime = currentTime + readPos / sampleRate;
          }
        }
      }
    }

    return true;
  }
}

registerProcessor('multitracker-capture-processor', MultiTrackerCaptureProcessor);
