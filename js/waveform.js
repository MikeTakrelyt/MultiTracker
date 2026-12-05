/**
 * Assigns each tag item `{ x, width }` to the lowest non-overlapping row `0 .. maxRows - 1`.
 * Falls back to the row ending earliest when all rows are occupied so no label is dropped.
 * @param {Array<{ x: number, width: number }>} items
 * @param {{ gap?: number, maxRows?: number }} [options]
 * @returns {{ placed: Array<{ x: number, width: number, row: number }>, usedRows: number }}
 */
export function layoutTagRows(items, { gap = 3, maxRows = 3 } = {}) {
  if (!Array.isArray(items) || !items.length) {
    return { placed: [], usedRows: 0 };
  }
  const limit = Math.max(1, maxRows);
  const rowRight = new Array(limit).fill(-Infinity);
  const placed = [];
  let maxRowUsed = 0;

  for (const item of items) {
    let chosen = -1;
    for (let r = 0; r < limit; r += 1) {
      if (item.x >= rowRight[r] + gap) {
        chosen = r;
        break;
      }
    }
    if (chosen === -1) {
      let earliestIdx = 0;
      for (let r = 1; r < limit; r += 1) {
        if (rowRight[r] < rowRight[earliestIdx]) {
          earliestIdx = r;
        }
      }
      chosen = earliestIdx;
    }
    rowRight[chosen] = Math.max(rowRight[chosen], item.x + item.width);
    if (chosen > maxRowUsed) maxRowUsed = chosen;
    placed.push({ ...item, row: chosen });
  }

  return { placed, usedRows: maxRowUsed + 1 };
}

export const TRACK_WAVEFORM_COLORS = [
  '#2dd4bf',
  '#4ade80',
  '#fbbf24',
  '#c084fc',
  '#f472b6',
  '#38bdf8',
  '#fb7185',
  '#818cf8'
];

/**
 * Computes raw and normalized per-bucket peak envelopes for a single track buffer.
 * Values below `silenceFloor` (approx. -48 dB) flatten to 0 so silence stays visually flat.
 * @param {AudioBuffer} buffer
 * @param {number} totalDuration
 * @param {{ buckets?: number, silenceFloor?: number }} [options]
 * @returns {{ raw: Float32Array, normalized: Float32Array, maxPeak: number }}
 */
export function computeTrackPeaks(buffer, totalDuration, { buckets = 900, silenceFloor = 0.004 } = {}) {
  const raw = new Float32Array(buckets);
  const normalized = new Float32Array(buckets);

  if (!buffer || !(totalDuration > 0) || !(buffer.length > 0)) {
    return { raw, normalized, maxPeak: 0 };
  }

  const channels = Math.max(1, buffer.numberOfChannels || 1);
  const len = buffer.length;
  const trackDuration = buffer.duration || 0;
  const trackBuckets = Math.max(1, Math.round((trackDuration / totalDuration) * buckets));
  const samplesPerBucket = len / trackBuckets;

  let maxPeak = 0;
  for (let ch = 0; ch < channels; ch += 1) {
    const data = buffer.getChannelData(ch);
    for (let b = 0; b < trackBuckets && b < buckets; b += 1) {
      const start = Math.floor(b * samplesPerBucket);
      const end = Math.min(len, Math.floor((b + 1) * samplesPerBucket));
      const step = Math.max(1, Math.floor((end - start) / 40));
      let maxVal = 0;
      for (let i = start; i < end; i += step) {
        const v = Math.abs(data[i]);
        if (v > maxVal) maxVal = v;
      }
      if (maxVal > raw[b]) raw[b] = maxVal;
      if (raw[b] > maxPeak) maxPeak = raw[b];
    }
  }

  const denom = Math.max(maxPeak, silenceFloor);
  for (let b = 0; b < buckets; b += 1) {
    const v = raw[b];
    normalized[b] = v < silenceFloor ? 0 : Math.min(1, v / denom);
  }

  return { raw, normalized, maxPeak };
}

/**
 * Interactive combined sum waveform canvas with pointer scrubbing, A/B loop overlay,
 * and optional stackable per-track waveform lanes directly below.
 */
export class WaveformView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ onSeek?: (seconds: number) => void, lanesContainer?: HTMLElement|null, onLaneClose?: (trackId: string) => void }} [options]
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSeek = options.onSeek || (() => {});
    this.lanesContainer = options.lanesContainer || null;
    this.onLaneClose = options.onLaneClose || (() => {});

    this.peaks = new Float32Array(0);
    this.trackPeaks = new Map();
    this.openTrackIds = new Set();
    this._laneElements = new Map();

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

  _bindScrubSurface(targetCanvas) {
    let scrubbingHere = false;

    const ratioFromEvent = (e) => {
      const rect = targetCanvas.getBoundingClientRect();
      if (!rect.width) return 0;
      return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    };

    targetCanvas.addEventListener('pointerdown', (e) => {
      if (!this.duration) return;
      scrubbingHere = true;
      this.isScrubbing = true;
      targetCanvas.setPointerCapture(e.pointerId);
      const ratio = ratioFromEvent(e);
      this.hoverRatio = ratio;
      this.onSeek(ratio * this.duration);
    });

    targetCanvas.addEventListener('pointermove', (e) => {
      if (!this.duration) return;
      const ratio = ratioFromEvent(e);
      this.hoverRatio = ratio;
      if (scrubbingHere) {
        this.onSeek(ratio * this.duration);
      } else {
        this.render();
      }
    });

    const endScrub = (e) => {
      if (!scrubbingHere) return;
      scrubbingHere = false;
      this.isScrubbing = false;
      if (targetCanvas.hasPointerCapture(e.pointerId)) {
        targetCanvas.releasePointerCapture(e.pointerId);
      }
      this.render();
    };

    targetCanvas.addEventListener('pointerup', endScrub);
    targetCanvas.addEventListener('pointercancel', endScrub);
    targetCanvas.addEventListener('pointerleave', () => {
      if (!scrubbingHere) {
        this.hoverRatio = null;
        this.render();
      }
    });
  }

  _bindEvents() {
    this._resizeObserver = new ResizeObserver(() => this._syncCanvasSize());
    this._resizeObserver.observe(this.canvas);
    this._syncCanvasSize();
    this._bindScrubSurface(this.canvas);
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

    this.trackPeaks.clear();
    this.openTrackIds.clear();
    this._destroyAllLanes();

    if (!tracks.length || !this.duration) {
      this.peaks = sumPeaks;
      this.render();
      return;
    }

    for (let idx = 0; idx < tracks.length; idx += 1) {
      const track = tracks[idx];
      const buf = track.buffer;
      if (!buf) continue;

      const trackIndex = typeof track.index === 'number' ? track.index : idx;
      const { raw, normalized } = computeTrackPeaks(buf, this.duration, {
        buckets,
        silenceFloor: 0.004
      });

      for (let b = 0; b < buckets; b += 1) {
        sumPeaks[b] += raw[b];
      }

      if (track.id) {
        this.trackPeaks.set(track.id, {
          id: track.id,
          index: trackIndex,
          name: track.name || `Spur ${trackIndex + 1}`,
          isClick: Boolean(track.isClick),
          color: TRACK_WAVEFORM_COLORS[trackIndex % TRACK_WAVEFORM_COLORS.length],
          peaks: normalized
        });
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

  /**
   * Updates which per-track waveform lanes are displayed below the main waveform.
   * @param {Iterable<string>} trackIds
   */
  setOpenTrackIds(trackIds) {
    this.openTrackIds = new Set(Array.from(trackIds || []).filter((id) => this.trackPeaks.has(id)));
    this._reconcileLanes();
    this._renderAllLanes();
  }

  _destroyAllLanes() {
    for (const lane of this._laneElements.values()) {
      lane.resizeObserver?.disconnect();
      lane.el.remove();
    }
    this._laneElements.clear();
    if (this.lanesContainer) {
      this.lanesContainer.innerHTML = '';
      this.lanesContainer.hidden = true;
    }
  }

  _reconcileLanes() {
    if (!this.lanesContainer) return;

    const orderedTracks = Array.from(this.openTrackIds)
      .map((id) => this.trackPeaks.get(id))
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);

    const activeIds = new Set(orderedTracks.map((t) => t.id));
    for (const [id, lane] of Array.from(this._laneElements.entries())) {
      if (!activeIds.has(id)) {
        lane.resizeObserver?.disconnect();
        lane.el.remove();
        this._laneElements.delete(id);
      }
    }

    for (const trackMeta of orderedTracks) {
      let lane = this._laneElements.get(trackMeta.id);
      if (!lane) {
        lane = this._createLaneDom(trackMeta);
        this._laneElements.set(trackMeta.id, lane);
      }
      this.lanesContainer.appendChild(lane.el);
    }

    this.lanesContainer.hidden = orderedTracks.length === 0;
    for (const lane of this._laneElements.values()) {
      this._syncLaneCanvasSize(lane);
    }
  }

  _createLaneDom(trackMeta) {
    const el = document.createElement('div');
    el.className = 'track-waveform-lane';
    el.dataset.trackId = trackMeta.id;

    const canvas = document.createElement('canvas');
    canvas.className = 'track-waveform-canvas';
    canvas.setAttribute('aria-label', `Wellenform für ${trackMeta.name}`);

    const label = document.createElement('span');
    label.className = 'track-waveform-label';
    const dot = document.createElement('span');
    dot.className = 'track-waveform-dot';
    dot.style.backgroundColor = trackMeta.color;
    const text = document.createElement('span');
    text.textContent = `CH ${String(trackMeta.index + 1).padStart(2, '0')} · ${trackMeta.name}`;
    label.append(dot, text);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'track-waveform-close';
    closeBtn.setAttribute('aria-label', `${trackMeta.name} Waveform schließen`);
    closeBtn.title = 'Spur-Waveform ausblenden';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onLaneClose(trackMeta.id);
    });

    el.append(canvas, label, closeBtn);

    const lane = {
      id: trackMeta.id,
      el,
      canvas,
      ctx: canvas.getContext('2d'),
      width: 0,
      height: 0,
      dpr: 1,
      resizeObserver: null
    };

    const ro = new ResizeObserver(() => this._syncLaneCanvasSize(lane));
    ro.observe(canvas);
    lane.resizeObserver = ro;
    this._bindScrubSurface(canvas);

    return lane;
  }

  _syncLaneCanvasSize(lane) {
    const rect = lane.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));

    if (w !== lane.width || h !== lane.height || dpr !== lane.dpr) {
      lane.width = w;
      lane.height = h;
      lane.dpr = dpr;
      lane.canvas.width = Math.round(w * dpr);
      lane.canvas.height = Math.round(h * dpr);
      const trackMeta = this.trackPeaks.get(lane.id);
      if (trackMeta) {
        this._renderTrackLane(lane, trackMeta);
      }
    }
  }

  _renderAllLanes() {
    if (!this._laneElements.size) return;
    for (const [id, lane] of this._laneElements.entries()) {
      const trackMeta = this.trackPeaks.get(id);
      if (trackMeta) {
        this._renderTrackLane(lane, trackMeta);
      }
    }
  }

  _renderTrackLane(lane, trackMeta) {
    const ctx = lane.ctx;
    const w = lane.width;
    const h = lane.height;
    if (!ctx || !w || !h) return;

    ctx.save();
    ctx.scale(lane.dpr, lane.dpr);
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#0b1018';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    if (this.duration > 0 && this.selectedSection && this.selectedSection.end > this.selectedSection.start) {
      const sx = (this.selectedSection.start / this.duration) * w;
      const ex = (this.selectedSection.end / this.duration) * w;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
      ctx.fillRect(sx, 0, Math.max(2, ex - sx), h);
    }

    if (trackMeta.isClick && this.duration > 0 && this.clickCues.length > 0 && this.clickOffIntervals.length > 0) {
      ctx.save();
      ctx.globalAlpha = this.clickAutoEnabled ? 1.0 : 0.25;
      ctx.fillStyle = 'rgba(239, 68, 68, 0.08)';
      for (const iv of this.clickOffIntervals) {
        const ix = (iv.start / this.duration) * w;
        const iw = Math.max(2, ((iv.end - iv.start) / this.duration) * w);
        ctx.fillRect(ix, 0, iw, h);
      }
      ctx.restore();
    }

    if (this.duration > 0 && (this.loopA !== null || this.loopB !== null)) {
      const xA = this.loopA !== null ? (this.loopA / this.duration) * w : null;
      const xB = this.loopB !== null ? (this.loopB / this.duration) * w : null;
      if (xA !== null && xB !== null && xB > xA) {
        ctx.fillStyle = this.loopEnabled
          ? 'rgba(245, 158, 11, 0.16)'
          : 'rgba(148, 163, 184, 0.08)';
        ctx.fillRect(xA, 0, xB - xA, h);
      }
      ctx.strokeStyle = this.loopEnabled ? '#f59e0b' : '#94a3b8';
      ctx.lineWidth = 1.25;
      if (xA !== null) {
        ctx.beginPath();
        ctx.moveTo(xA, 0);
        ctx.lineTo(xA, h);
        ctx.stroke();
      }
      if (xB !== null) {
        ctx.beginPath();
        ctx.moveTo(xB, 0);
        ctx.lineTo(xB, h);
        ctx.stroke();
      }
    }

    const playRatio = this.duration > 0 ? Math.max(0, Math.min(1, this.currentTime / this.duration)) : 0;
    const playX = playRatio * w;

    const peaks = trackMeta.peaks;
    if (peaks && peaks.length > 0) {
      const barStep = 3;
      const barW = 2;
      const count = Math.floor(w / barStep);
      const midY = h / 2;
      const maxBarHalf = h * 0.42;

      for (let i = 0; i < count; i += 1) {
        const x = i * barStep;
        const bucketIdx = Math.min(
          peaks.length - 1,
          Math.floor((i / Math.max(1, count)) * peaks.length)
        );
        const amp = peaks[bucketIdx];
        if (amp <= 0) continue;

        const barHalf = Math.max(1.5, amp * maxBarHalf);
        const isPlayed = x <= playX;

        ctx.save();
        ctx.fillStyle = trackMeta.color;
        ctx.globalAlpha = isPlayed ? 0.96 : 0.36;
        ctx.fillRect(x, midY - barHalf, barW, barHalf * 2);
        ctx.restore();
      }
    }

    if (this.duration > 0 && this.markers.length > 0) {
      for (const m of this.markers) {
        const mx = Math.max(0, Math.min(w - 1, (m.time / this.duration) * w));
        ctx.save();
        ctx.strokeStyle = m.color || '#38bdf8';
        ctx.globalAlpha = 0.52;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(mx, 0);
        ctx.lineTo(mx, h);
        ctx.stroke();
        ctx.restore();
      }
    }

    if (this.hoverRatio !== null && this.duration > 0) {
      const hx = this.hoverRatio * w;
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, h);
      ctx.stroke();
    }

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
    this.trackPeaks.clear();
    this.openTrackIds.clear();
    this._destroyAllLanes();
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

    // Song structure markers (dashed vertical lines + multi-row labels along bottom edge)
    if (this.duration > 0 && this.markers.length > 0) {
      ctx.font = '700 10px Inter, system-ui, sans-serif';
      const markerItems = [];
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
        const pillW = Math.min(92, textW + 10);
        const pillX = Math.max(0, Math.min(w - pillW, mx));
        markerItems.push({ x: pillX, width: pillW, label: m.label, color });
      }

      const { placed, usedRows } = layoutTagRows(markerItems, { gap: 3, maxRows: 3 });
      const rowH = 15;
      const rowStep = 17;
      const baseY = h - usedRows * rowStep + 1;

      for (const item of placed) {
        const py = baseY + item.row * rowStep;
        ctx.fillStyle = item.color;
        ctx.fillRect(item.x, py, item.width, rowH);
        ctx.fillStyle = '#090d12';
        ctx.fillText(item.label, item.x + 5, py + 11, item.width - 8);
      }
    }

    // Click-On / Click-Off cues (dotted vertical lines + multi-row compact tags along top edge)
    if (this.duration > 0 && this.clickCues.length > 0) {
      ctx.save();
      ctx.globalAlpha = this.clickAutoEnabled ? 0.92 : 0.35;
      ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      const cueItems = [];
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
        const tagX = Math.max(0, Math.min(w - tagW, cx));
        cueItems.push({ x: tagX, width: tagW, tagText, color });
      }

      const { placed } = layoutTagRows(cueItems, { gap: 3, maxRows: 2 });
      for (const item of placed) {
        const py = item.row * 14;
        ctx.fillStyle = item.color;
        ctx.fillRect(item.x, py, item.width, 13);
        ctx.fillStyle = '#090d12';
        ctx.fillText(item.tagText, item.x + 4, py + 10);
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
    this._renderAllLanes();
  }
}
