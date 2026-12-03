/**
 * Interactive combined sum waveform canvas with pointer scrubbing and A/B loop overlay.
 */
export class WaveformView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ onSeek?: (seconds: number) => void }} [options]
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSeek = options.onSeek || (() => {});

    this.peaks = new Float32Array(0);
    this.duration = 0;
    this.currentTime = 0;
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this.markers = [];
    this.selectedSection = null;
    this.clickCues = [];
    this.clickOffIntervals = [];
    this.clickAutoEnabled = false;
    this.hoverRatio = null;
    this.isScrubbing = false;

    this._width = 0;
    this._height = 0;
    this._dpr = 1;

    this._bindEvents();
  }

  _bindEvents() {
    this._resizeObserver = new ResizeObserver(() => this._syncCanvasSize());
    this._resizeObserver.observe(this.canvas);
    this._syncCanvasSize();

    const ratioFromEvent = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width) return 0;
      return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.duration) return;
      this.isScrubbing = true;
      this.canvas.setPointerCapture(e.pointerId);
      const ratio = ratioFromEvent(e);
      this.hoverRatio = ratio;
      this.onSeek(ratio * this.duration);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.duration) return;
      const ratio = ratioFromEvent(e);
      this.hoverRatio = ratio;
      if (this.isScrubbing) {
        this.onSeek(ratio * this.duration);
      } else {
        this.render();
      }
    });

    const endScrub = (e) => {
      if (!this.isScrubbing) return;
      this.isScrubbing = false;
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
      this.render();
    };

    this.canvas.addEventListener('pointerup', endScrub);
    this.canvas.addEventListener('pointercancel', endScrub);
    this.canvas.addEventListener('pointerleave', () => {
      this.hoverRatio = null;
      this.render();
    });
  }

  _syncCanvasSize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));

    if (w !== this._width || h !== this._height || dpr !== this._dpr) {
      this._width = w;
      this._height = h;
      this._dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.render();
    }
  }

  /**
   * Computes a normalized combined peak envelope across all loaded track buffers.
   * @param {Array<{buffer: AudioBuffer}>} tracks
   * @param {number} duration
   */
  setBuffers(tracks, duration) {
    this.duration = duration || 0;
    const buckets = 900;
    const sumPeaks = new Float32Array(buckets);

    if (!tracks.length || !this.duration) {
      this.peaks = sumPeaks;
      this.render();
      return;
    }

    for (const track of tracks) {
      const buf = track.buffer;
      if (!buf) continue;
      const channels = buf.numberOfChannels;
      const len = buf.length;
      const trackDuration = buf.duration;
      const trackBuckets = Math.max(1, Math.round((trackDuration / this.duration) * buckets));

      for (let ch = 0; ch < channels; ch += 1) {
        const data = buf.getChannelData(ch);
        const samplesPerBucket = len / trackBuckets;
        for (let b = 0; b < trackBuckets && b < buckets; b += 1) {
          const start = Math.floor(b * samplesPerBucket);
          const end = Math.min(len, Math.floor((b + 1) * samplesPerBucket));
          const step = Math.max(1, Math.floor((end - start) / 40));
          let maxVal = 0;
          for (let i = start; i < end; i += step) {
            const v = Math.abs(data[i]);
            if (v > maxVal) maxVal = v;
          }
          sumPeaks[b] += maxVal / channels;
        }
      }
    }

    let globalMax = 0;
    for (let i = 0; i < buckets; i += 1) {
      if (sumPeaks[i] > globalMax) globalMax = sumPeaks[i];
    }

    const norm = globalMax > 0.001 ? 1 / globalMax : 1;
    for (let i = 0; i < buckets; i += 1) {
      sumPeaks[i] = Math.min(1, sumPeaks[i] * norm);
    }

    this.peaks = sumPeaks;
    this.render();
  }

  setProgress(currentTime) {
    this.currentTime = currentTime;
    this.render();
  }

  setLoop(loopA, loopB, loopEnabled) {
    this.loopA = loopA;
    this.loopB = loopB;
    this.loopEnabled = loopEnabled;
    this.render();
  }

  setMarkers(markers, selectedSection) {
    this.markers = Array.isArray(markers) ? markers : [];
    this.selectedSection = selectedSection || null;
    this.render();
  }

  setClickAutomation(clickCues, clickOffIntervals, enabled) {
    this.clickCues = Array.isArray(clickCues) ? clickCues : [];
    this.clickOffIntervals = Array.isArray(clickOffIntervals) ? clickOffIntervals : [];
    this.clickAutoEnabled = Boolean(enabled);
    this.render();
  }

  clear() {
    this.peaks = new Float32Array(0);
    this.duration = 0;
    this.currentTime = 0;
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this.markers = [];
    this.selectedSection = null;
    this.clickCues = [];
    this.clickOffIntervals = [];
    this.clickAutoEnabled = false;
    this.hoverRatio = null;
    this.render();
  }

  render() {
    const ctx = this.ctx;
    if (!ctx || !this._width || !this._height) return;

    const w = this._width;
    const h = this._height;
    ctx.save();
    ctx.scale(this._dpr, this._dpr);
    ctx.clearRect(0, 0, w, h);

    // Subtle background & center line
    ctx.fillStyle = '#0d121a';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Selected song section highlight
    if (this.duration > 0 && this.selectedSection && this.selectedSection.end > this.selectedSection.start) {
      const sx = (this.selectedSection.start / this.duration) * w;
      const ex = (this.selectedSection.end / this.duration) * w;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.fillRect(sx, 0, Math.max(2, ex - sx), h);
    }

    // Click-OFF regions overlay along top edge
    if (this.duration > 0 && this.clickCues.length > 0 && this.clickOffIntervals.length > 0) {
      ctx.save();
      ctx.globalAlpha = this.clickAutoEnabled ? 1.0 : 0.25;
      for (const iv of this.clickOffIntervals) {
        const ix = (iv.start / this.duration) * w;
        const iw = Math.max(2, ((iv.end - iv.start) / this.duration) * w);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.07)';
        ctx.fillRect(ix, 0, iw, h);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.34)';
        ctx.fillRect(ix, 0, iw, 6);
      }
      ctx.restore();
    }

    // A/B Loop region overlay
    if (this.duration > 0 && (this.loopA !== null || this.loopB !== null)) {
      const xA = this.loopA !== null ? (this.loopA / this.duration) * w : null;
      const xB = this.loopB !== null ? (this.loopB / this.duration) * w : null;

      if (xA !== null && xB !== null && xB > xA) {
        ctx.fillStyle = this.loopEnabled
          ? 'rgba(245, 158, 11, 0.18)'
          : 'rgba(148, 163, 184, 0.1)';
        ctx.fillRect(xA, 0, xB - xA, h);
      }

      const drawFlag = (x, label, color) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();

        ctx.fillStyle = color;
        ctx.fillRect(x, 0, 16, 15);
        ctx.fillStyle = '#090d12';
        ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(label, x + 4, 11);
      };

      const markerColor = this.loopEnabled ? '#f59e0b' : '#94a3b8';
      if (xA !== null) drawFlag(Math.min(w - 16, Math.max(0, xA)), 'A', markerColor);
      if (xB !== null) drawFlag(Math.min(w - 16, Math.max(0, xB)), 'B', markerColor);
    }

    // Waveform bars
    const playRatio = this.duration > 0 ? Math.max(0, Math.min(1, this.currentTime / this.duration)) : 0;
    const playX = playRatio * w;

    if (this.peaks.length > 0) {
      const barStep = 3;
      const barW = 2;
      const count = Math.floor(w / barStep);
      const midY = h / 2;
      const maxBarHalf = h * 0.43;

      for (let i = 0; i < count; i += 1) {
        const x = i * barStep;
        const bucketIdx = Math.min(
          this.peaks.length - 1,
          Math.floor((i / Math.max(1, count)) * this.peaks.length)
        );
        const amp = Math.max(0.04, this.peaks[bucketIdx]);
        const barHalf = amp * maxBarHalf;
        const isPlayed = x <= playX;

        ctx.fillStyle = isPlayed ? '#38bdf8' : 'rgba(148, 163, 184, 0.36)';
        ctx.fillRect(x, midY - barHalf, barW, barHalf * 2);
      }
    }

    // Song structure markers (dashed vertical lines + labels along bottom edge)
    if (this.duration > 0 && this.markers.length > 0) {
      ctx.font = '700 10px Inter, system-ui, sans-serif';
      let lastLabelRight = -Infinity;
      for (const m of this.markers) {
        const mx = Math.max(0, Math.min(w - 1, (m.time / this.duration) * w));
        const color = m.color || '#38bdf8';

        ctx.save();
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.72;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(mx, 0);
        ctx.lineTo(mx, h);
        ctx.stroke();
        ctx.restore();

        const textW = ctx.measureText(m.label).width;
        const pillW = Math.min(84, textW + 10);
        const pillX = Math.min(w - pillW, mx);
        if (pillX >= lastLabelRight + 3) {
          ctx.fillStyle = color;
          ctx.fillRect(pillX, h - 16, pillW, 15);
          ctx.fillStyle = '#090d12';
          ctx.fillText(m.label, pillX + 5, h - 5, pillW - 8);
          lastLabelRight = pillX + pillW;
        }
      }
    }

    // Click-On / Click-Off cues (dotted vertical lines + compact tags along top edge)
    if (this.duration > 0 && this.clickCues.length > 0) {
      ctx.save();
      ctx.globalAlpha = this.clickAutoEnabled ? 0.92 : 0.35;
      ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      let lastTagRight = -Infinity;
      for (const cue of this.clickCues) {
        const cx = Math.max(0, Math.min(w - 1, (cue.time / this.duration) * w));
        const color = cue.state === 'on' ? '#22c55e' : '#ef4444';
        const tagText = cue.state === 'on' ? 'ON' : 'OFF';

        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, h);
        ctx.stroke();
        ctx.restore();

        const tagW = ctx.measureText(tagText).width + 8;
        const tagX = Math.min(w - tagW, cx);
        if (tagX >= lastTagRight + 3) {
          ctx.fillStyle = color;
          ctx.fillRect(tagX, 0, tagW, 13);
          ctx.fillStyle = '#090d12';
          ctx.fillText(tagText, tagX + 4, 10);
          lastTagRight = tagX + tagW;
        }
      }
      ctx.restore();
    }

    // Hover cursor
    if (this.hoverRatio !== null && this.duration > 0) {
      const hx = this.hoverRatio * w;
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, h);
      ctx.stroke();
    }

    // Playhead
    if (this.duration > 0) {
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(playX, 0);
      ctx.lineTo(playX, h);
      ctx.stroke();
    }

    ctx.restore();
  }
}
