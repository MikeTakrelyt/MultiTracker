import { computeSongId, loadMix, saveMix } from './storage.js';

const CLICK_NAME_REGEX = /click|klick|metronom|cue|count/i;
const RAMP_TC = 0.012;
const PEAK_HOLD_MS = 1200;

/**
 * Sample-accurate Web Audio API multitrack stem engine.
 * Dispatches custom events: 'statechange', 'tracksloaded', 'ended', 'reset'.
 */
export class AudioEngine extends EventTarget {
  constructor() {
    super();
    /** @type {AudioContext|null} */
    this.ctx = null;
    /** @type {GainNode|null} */
    this.masterGain = null;
    /** @type {ChannelSplitterNode|null} */
    this.masterSplitter = null;
    /** @type {AnalyserNode|null} */
    this.masterAnalyserL = null;
    /** @type {AnalyserNode|null} */
    this.masterAnalyserR = null;

    this.tracks = [];
    this.songTitle = '';
    this.manifestUrl = null;
    this.songId = null;
    this.duration = 0;

    this.isPlaying = false;
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this.startContextTime = 0;

    this.masterVolume = 1.0; // 0.0 .. 2.0 (100% = 1.0)
    this.clickLBandR = false;

    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;

    this._playbackToken = 0;
    this._activeSources = [];
    this._scheduledLoop = null;

    this._meterBuf = new Float32Array(1024);
    this._masterMeterState = {
      l: { peak: 0, hold: 0, holdUntil: 0, clipped: false },
      r: { peak: 0, hold: 0, holdUntil: 0, clipped: false }
    };
  }

  /**
   * Lazily initializes and resumes the shared AudioContext.
   * Must be invoked from a user gesture before playback starts.
   * @returns {Promise<AudioContext>}
   */
  async ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('Dieser Browser unterstützt die Web Audio API nicht.');
      }
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      this.masterSplitter = this.ctx.createChannelSplitter(2);
      this.masterAnalyserL = this.ctx.createAnalyser();
      this.masterAnalyserR = this.ctx.createAnalyser();
      this.masterAnalyserL.fftSize = 1024;
      this.masterAnalyserR.fftSize = 1024;

      this.masterGain.connect(this.ctx.destination);
      this.masterGain.connect(this.masterSplitter);
      this.masterSplitter.connect(this.masterAnalyserL, 0);
      this.masterSplitter.connect(this.masterAnalyserR, 1);
    }

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  /**
   * Decodes local audio files into AudioBuffers and loads them into the mixer.
   * @param {FileList|File[]} fileList
   * @param {(info: {current: number, total: number, label: string}) => void} [onProgress]
   */
  async decodeFiles(fileList, onProgress = () => {}) {
    const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
    if (!files.length) {
      throw new Error('Keine gültigen Audio-Dateien ausgewählt.');
    }

    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const ctx = await this.ensureContext();
    const decoded = [];

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      onProgress({ current: i + 1, total: files.length, label: file.name });
      let arrayBuffer;
      try {
        arrayBuffer = await file.arrayBuffer();
      } catch {
        throw new Error(`Datei „${file.name}“ konnte nicht gelesen werden.`);
      }

      try {
        const buffer = await ctx.decodeAudioData(arrayBuffer);
        decoded.push({
          name: file.name.replace(/\.[^.]+$/, ''),
          buffer
        });
      } catch {
        throw new Error(
          `Datei „${file.name}“ konnte nicht dekodiert werden. Unterstützte Formate: MP3, WAV, OGG/Opus, FLAC, M4A.`
        );
      }
    }

    const title =
      decoded.length === 1
        ? decoded[0].name
        : `${decoded.length} lokale Stems`;

    return this.loadTracks(decoded, { title, manifestUrl: null });
  }

  /**
   * Fetches and decodes external stem URLs (requires valid CORS headers on remote host).
   * @param {Array<{name?: string, url: string, click?: boolean}>} entries
   * @param {{ title?: string, manifestUrl?: string|null, onProgress?: Function }} [options]
   */
  async fetchAndDecodeUrls(entries, options = {}) {
    if (!entries || !entries.length) {
      throw new Error('Keine Stem-URLs angegeben.');
    }

    const ctx = await this.ensureContext();
    const onProgress = options.onProgress || (() => {});
    const decoded = [];

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const fallbackName = this._nameFromUrl(entry.url, i);
      const displayName = (entry.name || '').trim() || fallbackName;
      onProgress({ current: i + 1, total: entries.length, label: displayName });

      let response;
      try {
        response = await fetch(entry.url, { mode: 'cors' });
      } catch {
        throw new Error(
          `Netzwerk- oder CORS-Fehler beim Laden von „${displayName}“ (${entry.url}). ` +
            'Stelle sicher, dass der Server Access-Control-Allow-Origin sendet (siehe CORS-Hinweis).'
        );
      }

      if (!response.ok) {
        throw new Error(
          `HTTP-Fehler ${response.status} (${response.statusText || 'Fehler'}) beim Laden von „${displayName}“.`
        );
      }

      const arrayBuffer = await response.arrayBuffer();
      try {
        const buffer = await ctx.decodeAudioData(arrayBuffer);
        decoded.push({
          name: displayName,
          buffer,
          click: typeof entry.click === 'boolean' ? entry.click : undefined
        });
      } catch {
        throw new Error(
          `Audio-Datei „${displayName}“ konnte nicht dekodiert werden (Format prüfen oder defekte Datei).`
        );
      }
    }

    const title = options.title || `${decoded.length} Online-Stems`;
    return this.loadTracks(decoded, {
      title,
      manifestUrl: options.manifestUrl || null
    });
  }

  _nameFromUrl(url, index) {
    try {
      const u = new URL(url, window.location.href);
      const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      const clean = last.replace(/\.[^.]+$/, '');
      return clean || `Spur ${index + 1}`;
    } catch {
      return `Spur ${index + 1}`;
    }
  }

  /**
   * Replaces current tracks with newly decoded AudioBuffers and restores saved mix if available.
   * @param {Array<{name: string, buffer: AudioBuffer, click?: boolean}>} decodedTracks
   * @param {{ title?: string, manifestUrl?: string|null }} [meta]
   * @returns {{ restoredMix: boolean }}
   */
  loadTracks(decodedTracks, meta = {}) {
    this._teardownTracks();

    this.songTitle = meta.title || `${decodedTracks.length} Stems`;
    this.manifestUrl = meta.manifestUrl || null;
    this.duration = decodedTracks.reduce((max, t) => Math.max(max, t.buffer.duration), 0);
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this.isPlaying = false;
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this.clickLBandR = false;
    this.masterVolume = 1.0;

    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setValueAtTime(1.0, this.ctx.currentTime);
    }
    this.clearClipIndicators();

    // Auto-detect click tracks if none were explicitly annotated in manifest
    const hasExplicitClick = decodedTracks.some((t) => typeof t.click === 'boolean');
    const regexMatches = decodedTracks.map((t) => CLICK_NAME_REGEX.test(t.name));
    const anyRegexMatch = regexMatches.some(Boolean);

    this.tracks = decodedTracks.map((item, idx) => {
      const gainNode = this.ctx.createGain();
      const analyserNode = this.ctx.createAnalyser();
      analyserNode.fftSize = 1024;
      const pannerNode = this.ctx.createStereoPanner();

      gainNode.connect(analyserNode);
      analyserNode.connect(pannerNode);
      pannerNode.connect(this.masterGain);

      const isClick = hasExplicitClick
        ? Boolean(item.click)
        : anyRegexMatch
          ? regexMatches[idx]
          : idx === 0;

      return {
        id: `track-${idx}`,
        index: idx,
        name: item.name,
        buffer: item.buffer,
        duration: item.buffer.duration,
        volume: 1.0, // 0 .. 2.0
        pan: 0.0,    // -1 .. +1
        mute: false,
        solo: false,
        isClick,
        gainNode,
        analyserNode,
        pannerNode,
        meter: { peak: 0, hold: 0, holdUntil: 0, clipped: false }
      };
    });

    this.songId = computeSongId(this.tracks, this.manifestUrl);
    const saved = loadMix(this.songId);
    let restoredMix = false;

    if (saved) {
      restoredMix = this._applySavedMix(saved);
    }

    this._applyRoutingAndGains(true);
    this.dispatchEvent(new CustomEvent('tracksloaded', { detail: { restoredMix } }));
    this.dispatchEvent(new CustomEvent('statechange'));
    return { restoredMix };
  }

  _applySavedMix(saved) {
    let applied = false;
    if (typeof saved.masterVolume === 'number') {
      this.masterVolume = Math.max(0, Math.min(2, saved.masterVolume));
      if (this.masterGain && this.ctx) {
        this.masterGain.gain.setValueAtTime(this.masterVolume, this.ctx.currentTime);
      }
      applied = true;
    }
    if (typeof saved.clickLBandR === 'boolean') {
      this.clickLBandR = saved.clickLBandR;
      applied = true;
    }
    if (Array.isArray(saved.tracks)) {
      const byName = new Map(saved.tracks.map((t) => [t.name, t]));
      for (const track of this.tracks) {
        const match = byName.get(track.name);
        if (!match) continue;
        if (typeof match.volume === 'number') track.volume = Math.max(0, Math.min(2, match.volume));
        if (typeof match.pan === 'number') track.pan = Math.max(-1, Math.min(1, match.pan));
        if (typeof match.mute === 'boolean') track.mute = match.mute;
        if (typeof match.solo === 'boolean') track.solo = match.solo;
        if (typeof match.isClick === 'boolean') track.isClick = match.isClick;
        applied = true;
      }
    }
    return applied;
  }

  _persistMix() {
    if (!this.songId || !this.tracks.length) return;
    saveMix(this.songId, {
      masterVolume: this.masterVolume,
      clickLBandR: this.clickLBandR,
      tracks: this.tracks.map((t) => ({
        name: t.name,
        volume: t.volume,
        pan: t.pan,
        mute: t.mute,
        solo: t.solo,
        isClick: t.isClick
      }))
    });
  }

  isLoopActive() {
    return (
      this.loopEnabled &&
      this.loopA !== null &&
      this.loopB !== null &&
      this.loopB > this.loopA + 0.1
    );
  }

  /**
   * Starts sample-accurate synchronized playback from the current or specified offset.
   * @param {number} [offset]
   */
  async play(offset) {
    if (!this.tracks.length) return;
    await this.ensureContext();

    this._stopActiveSources();

    let startOffset = typeof offset === 'number' ? offset : this.pauseOffset;
    startOffset = Math.max(0, Math.min(this.duration, startOffset));

    if (this.isLoopActive() && (startOffset >= this.loopB || startOffset < this.loopA)) {
      startOffset = this.loopA;
    } else if (startOffset >= this.duration - 0.01) {
      startOffset = 0;
    }

    const token = ++this._playbackToken;
    const startWhen = this.ctx.currentTime + 0.03;
    this.baseOffset = startOffset;
    this.pauseOffset = startOffset;
    this.startContextTime = startWhen;
    this.isPlaying = true;

    this._activeSources = this._spawnSourceBatch(startWhen, startOffset, token);
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  _spawnSourceBatch(startWhen, offset, token) {
    const batch = [];
    for (const track of this.tracks) {
      if (offset >= track.buffer.duration) continue;
      const source = this.ctx.createBufferSource();
      source.buffer = track.buffer;
      source.connect(track.gainNode);

      const entry = { source, track, ended: false };
      source.onended = () => {
        if (token !== this._playbackToken) return;
        entry.ended = true;
        if (this._scheduledLoop && this._scheduledLoop.token === token) return;
        if (!this.isLoopActive() && this._activeSources.every((s) => s.ended)) {
          this.isPlaying = false;
          this.pauseOffset = 0;
          this.baseOffset = 0;
          this._activeSources = [];
          this.dispatchEvent(new CustomEvent('ended'));
          this.dispatchEvent(new CustomEvent('statechange'));
        }
      };

      source.start(startWhen, offset);
      batch.push(entry);
    }
    return batch;
  }

  pause() {
    if (!this.isPlaying) return;
    this.pauseOffset = this.getCurrentTime();
    this.baseOffset = this.pauseOffset;
    this.isPlaying = false;
    this._stopActiveSources();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  stop() {
    this.isPlaying = false;
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this._stopActiveSources();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  seek(seconds) {
    if (!this.tracks.length) return;
    const clamped = Math.max(0, Math.min(this.duration, seconds));
    if (this.isPlaying) {
      this.play(clamped);
    } else {
      this.pauseOffset = clamped;
      this.baseOffset = clamped;
      this.dispatchEvent(new CustomEvent('statechange'));
    }
  }

  _stopActiveSources() {
    this._playbackToken += 1;
    const stopBatch = (batch) => {
      for (const item of batch) {
        item.source.onended = null;
        try {
          item.source.stop();
        } catch {
          // Ignore already-stopped source errors.
        }
        try {
          item.source.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
    };

    stopBatch(this._activeSources);
    this._activeSources = [];

    if (this._scheduledLoop) {
      stopBatch(this._scheduledLoop.sources);
      this._scheduledLoop = null;
    }
  }

  /**
   * Returns current timeline position in seconds and manages sample-accurate A/B loop handoff.
   * @returns {number}
   */
  getCurrentTime() {
    if (!this.isPlaying || !this.ctx) {
      return this.pauseOffset;
    }

    // Promote scheduled loop batch once audio clock reaches loop boundary
    if (this._scheduledLoop && this.ctx.currentTime >= this._scheduledLoop.when) {
      const promoted = this._scheduledLoop;
      this._scheduledLoop = null;
      this._activeSources = promoted.sources;
      this.baseOffset = this.loopA;
      this.startContextTime = promoted.when;
    }

    const elapsed = Math.max(0, this.ctx.currentTime - this.startContextTime);
    const pos = Math.min(this.duration, this.baseOffset + elapsed);

    if (this.isLoopActive()) {
      const remaining = this.loopB - pos;
      if (remaining <= 0 && !this._scheduledLoop) {
        this.play(this.loopA);
        return this.loopA;
      }

      if (remaining > 0.005 && remaining <= 0.08 && !this._scheduledLoop) {
        const nextWhen = this.startContextTime + (this.loopB - this.baseOffset);
        if (nextWhen > this.ctx.currentTime + 0.004) {
          const token = ++this._playbackToken;
          for (const item of this._activeSources) {
            item.source.onended = null;
            try {
              item.source.stop(nextWhen);
            } catch {
              // Ignore stop timing errors.
            }
          }
          const nextSources = this._spawnSourceBatch(nextWhen, this.loopA, token);
          this._scheduledLoop = { when: nextWhen, sources: nextSources, token };
        }
      }
    }

    return pos;
  }

  // --- Loop Controls ---

  setLoopA(seconds = this.getCurrentTime()) {
    const val = Math.max(0, Math.min(this.duration, seconds));
    this.loopA = val;
    if (this.loopB !== null && this.loopB <= val + 0.1) {
      this.loopB = null;
      this.loopEnabled = false;
    }
    this._cancelPendingLoop();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  setLoopB(seconds = this.getCurrentTime()) {
    const val = Math.max(0, Math.min(this.duration, seconds));
    if (this.loopA === null) {
      this.loopA = 0;
    }
    if (val <= this.loopA + 0.1) {
      return false;
    }
    this.loopB = val;
    this.loopEnabled = true;
    this._cancelPendingLoop();
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  toggleLoop(forceState) {
    const next = typeof forceState === 'boolean' ? forceState : !this.loopEnabled;
    if (next && (this.loopA === null || this.loopB === null || this.loopB <= this.loopA + 0.1)) {
      return false;
    }
    this.loopEnabled = next;
    this._cancelPendingLoop();
    if (this.isPlaying && this.isLoopActive()) {
      const nowPos = this.getCurrentTime();
      if (nowPos < this.loopA || nowPos >= this.loopB) {
        this.play(this.loopA);
        return true;
      }
    }
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  clearLoop() {
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this._cancelPendingLoop();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  _cancelPendingLoop() {
    if (!this._scheduledLoop) return;
    const currentPos = this.getCurrentTime();
    this._scheduledLoop = null;
    if (this.isPlaying) {
      this.play(currentPos);
    }
  }

  // --- Channel & Master Mix Controls ---

  _getTrack(trackId) {
    return this.tracks.find((t) => t.id === trackId) || null;
  }

  setTrackVolume(trackId, value0to2) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.volume = Math.max(0, Math.min(2, value0to2));
    this._applyRoutingAndGains();
    this._persistMix();
  }

  setTrackPan(trackId, panNeg1to1) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.pan = Math.max(-1, Math.min(1, panNeg1to1));
    this._applyRoutingAndGains();
    this._persistMix();
  }

  toggleMute(trackId) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.mute = !track.mute;
    this._applyRoutingAndGains();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  toggleSolo(trackId) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.solo = !track.solo;
    if (track.solo && track.mute) {
      track.mute = false;
    }
    this._applyRoutingAndGains();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  toggleClickTrack(trackId) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.isClick = !track.isClick;
    this._applyRoutingAndGains();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  setClickLBandR(enabled) {
    this.clickLBandR = Boolean(enabled);
    this._applyRoutingAndGains();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  setMasterVolume(value0to2) {
    this.masterVolume = Math.max(0, Math.min(2, value0to2));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, RAMP_TC);
    }
    this._persistMix();
  }

  resetMix() {
    this.masterVolume = 1.0;
    this.clickLBandR = false;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(1.0, this.ctx.currentTime, RAMP_TC);
    }
    for (const track of this.tracks) {
      track.volume = 1.0;
      track.pan = 0.0;
      track.mute = false;
      track.solo = false;
    }
    this.clearClipIndicators();
    this._applyRoutingAndGains();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  isTrackAudible(track) {
    const anySolo = this.tracks.some((t) => t.solo);
    return anySolo ? track.solo && !track.mute : !track.mute;
  }

  getEffectivePan(track) {
    if (!this.clickLBandR) return track.pan;
    return track.isClick ? -1.0 : 1.0;
  }

  _applyRoutingAndGains(immediate = false) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const anySolo = this.tracks.some((t) => t.solo);

    for (const track of this.tracks) {
      const audible = anySolo ? track.solo && !track.mute : !track.mute;
      const targetGain = audible ? track.volume : 0;
      const targetPan = this.clickLBandR ? (track.isClick ? -1.0 : 1.0) : track.pan;

      if (immediate) {
        track.gainNode.gain.setValueAtTime(targetGain, now);
        track.pannerNode.pan.setValueAtTime(targetPan, now);
      } else {
        track.gainNode.gain.setTargetAtTime(targetGain, now, RAMP_TC);
        track.pannerNode.pan.setTargetAtTime(targetPan, now, RAMP_TC);
      }
    }
  }

  clearClipIndicators() {
    for (const track of this.tracks) {
      track.meter.clipped = false;
      track.meter.hold = 0;
    }
    this._masterMeterState.l.clipped = false;
    this._masterMeterState.l.hold = 0;
    this._masterMeterState.r.clipped = false;
    this._masterMeterState.r.hold = 0;
  }

  _sampleAnalyser(analyser, state, nowMs) {
    if (!analyser || !this.isPlaying) {
      state.peak *= 0.82;
      if (state.peak < 0.002) state.peak = 0;
      if (nowMs > state.holdUntil) {
        state.hold = Math.max(state.peak, state.hold * 0.92);
      }
      return state;
    }

    analyser.getFloatTimeDomainData(this._meterBuf);
    let maxPeak = 0;
    for (let i = 0; i < this._meterBuf.length; i += 1) {
      const abs = Math.abs(this._meterBuf[i]);
      if (abs > maxPeak) maxPeak = abs;
    }

    // Smooth visual fallback while snapping upward immediately on transients
    state.peak = maxPeak >= state.peak ? maxPeak : state.peak * 0.86 + maxPeak * 0.14;
    if (maxPeak >= 0.99) {
      state.clipped = true;
    }
    if (maxPeak >= state.hold) {
      state.hold = Math.min(1.2, maxPeak);
      state.holdUntil = nowMs + PEAK_HOLD_MS;
    } else if (nowMs > state.holdUntil) {
      state.hold = Math.max(state.peak, state.hold * 0.93);
    }
    return state;
  }

  /**
   * Computes current post-fader peak & hold levels for each track and Master L/R.
   */
  getMeters() {
    const nowMs = performance.now();
    const tracks = this.tracks.map((t) => ({
      id: t.id,
      ...this._sampleAnalyser(t.analyserNode, t.meter, nowMs)
    }));

    const masterL = this._sampleAnalyser(this.masterAnalyserL, this._masterMeterState.l, nowMs);
    const masterR = this._sampleAnalyser(this.masterAnalyserR, this._masterMeterState.r, nowMs);

    return {
      tracks,
      master: { l: masterL, r: masterR }
    };
  }

  _teardownTracks() {
    this._stopActiveSources();
    for (const track of this.tracks) {
      try {
        track.gainNode.disconnect();
        track.analyserNode.disconnect();
        track.pannerNode.disconnect();
      } catch {
        // Ignore disconnect errors during cleanup.
      }
      track.gainNode = null;
      track.analyserNode = null;
      track.pannerNode = null;
      track.buffer = null;
    }
    this.tracks = [];
  }

  /**
   * Stops playback, disconnects and releases all audio nodes & buffers,
   * resets transport & loop state, and suspends the AudioContext.
   */
  async reset() {
    this._teardownTracks();
    this.songTitle = '';
    this.manifestUrl = null;
    this.songId = null;
    this.duration = 0;
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this.startContextTime = 0;
    this.isPlaying = false;
    this.clickLBandR = false;
    this.masterVolume = 1.0;
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this.clearClipIndicators();

    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setValueAtTime(1.0, this.ctx.currentTime);
    }
    if (this.ctx && this.ctx.state === 'running') {
      try {
        await this.ctx.suspend();
      } catch {
        // Ignore suspend failures.
      }
    }

    this.dispatchEvent(new CustomEvent('reset'));
    this.dispatchEvent(new CustomEvent('statechange'));
  }
}
