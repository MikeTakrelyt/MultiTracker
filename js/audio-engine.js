import {
  buildSongCacheKey,
  decodedSongCache,
  fetchStemArrayBuffer,
  getRecommendedConcurrency,
  recordSongCached,
  runWithConcurrency
} from './audio-cache.js?v=20261204c';
import { detectBpmFromTracks, roundBpm } from './bpm-detector.js?v=20261203c';
import { normalizeAiLyricTimeline, normalizeChords } from './chords.js?v=20261211e';
import { auth, extractR2StemLocation, resolveProtectedStemUrl } from './firebase-config.js?v=20261204c';
import {
  CLICK_BOOST_STEPS,
  MAX_TARGET_LUFS,
  MAX_TARGET_PEAK,
  MIN_TARGET_LUFS,
  MIN_TARGET_PEAK,
  analyzeBackingMixLoudness,
  computeNormalizationGain,
  dbToLinear
} from './loudness.js?v=20261211e';
import {
  computeSongId,
  loadMix,
  loadNormalizeSettings,
  saveMix,
  saveNormalizeSettings
} from './storage.js?v=20261211e';
import {
  DEFAULT_UREI_CONFIG,
  computeUreiEventsInWindow,
  createUreiBuffers,
  detectFirstBeatOffset,
  loadUreiSampleBuffers,
  normalizeUreiConfig
} from './urei-click.js?v=20261203c';

const CLICK_NAME_REGEX = /click|klick|metronom|cue|count/i;
const RAMP_TC = 0.012;
const CLICK_AUTO_FADE_SEC = 0.015;
const UREI_LOOKAHEAD_SEC = 0.16;
const UREI_TICK_MS = 25;
const PEAK_HOLD_MS = 1200;
export const MAX_TRACK_OFFSET_MS = 250;

export function clampTrackOffsetMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-MAX_TRACK_OFFSET_MS, Math.min(MAX_TRACK_OFFSET_MS, Math.round(n)));
}

export function computeTrackStartTiming(startWhen, songOffset, offsetMs, trackDuration) {
  const deltaSec = clampTrackOffsetMs(offsetMs) / 1000;
  const rawBufOffset = songOffset - deltaSec;
  const playWhen = rawBufOffset < 0 ? startWhen + (-rawBufOffset) : startWhen;
  const bufOffset = Math.max(0, rawBufOffset);
  if (bufOffset >= trackDuration) return null;
  return { playWhen, bufOffset };
}

/**
 * Normalizes a list of ClickOn / ClickOff cues sorted by ascending time.
 * Cues within 0.05 s of an existing cue replace the earlier entry.
 * @param {Array<{id?: string, state?: string, time?: number}>} list
 * @param {number} [maxDuration]
 * @returns {Array<{id: string, state: 'on'|'off', time: number}>}
 */
export function normalizeClickCues(list, maxDuration = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(list)) return [];
  const cap = Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : Number.MAX_SAFE_INTEGER;
  const cleaned = list
    .filter((c) => c && (c.state === 'on' || c.state === 'off') && Number.isFinite(Number(c.time)))
    .map((c, idx) => ({
      order: idx,
      id:
        typeof c.id === 'string' && c.id
          ? c.id
          : `cc-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      state: c.state === 'on' ? 'on' : 'off',
      time: Math.max(0, Math.min(cap, Math.round(Number(c.time) * 100) / 100))
    }))
    .sort((a, b) => (a.time !== b.time ? a.time - b.time : a.order - b.order));

  const deduped = [];
  for (const cue of cleaned) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(cue.time - prev.time) < 0.05) {
      deduped[deduped.length - 1] = { id: cue.id, state: cue.state, time: cue.time };
    } else {
      deduped.push({ id: cue.id, state: cue.state, time: cue.time });
    }
  }
  return deduped;
}

/**
 * Computes whether the click should be active at `time` given ascending click cues.
 * When `time` precedes the first cue, starts ON if first cue is `off`, else starts OFF.
 * @param {Array<{state: 'on'|'off', time: number}>} clickCues
 * @param {number} time
 * @returns {boolean}
 */
export function isClickActiveAt(clickCues, time) {
  if (!Array.isArray(clickCues) || !clickCues.length) return true;
  const t = Number.isFinite(time) ? time : 0;
  let lastCue = null;
  for (const cue of clickCues) {
    if (cue.time <= t + 1e-4) {
      lastCue = cue;
    } else {
      break;
    }
  }
  if (lastCue) {
    return lastCue.state === 'on';
  }
  return clickCues[0].state === 'off';
}

/**
 * Computes all `[start, end]` intervals within `[0, duration]` where click automation mutes the click.
 * @param {Array<{state: 'on'|'off', time: number}>} clickCues
 * @param {number} duration
 * @returns {Array<{start: number, end: number}>}
 */
export function computeClickOffIntervals(clickCues, duration) {
  if (!Array.isArray(clickCues) || !clickCues.length || !(duration > 0)) return [];
  const intervals = [];
  let cursor = 0;
  let active = isClickActiveAt(clickCues, 0);

  for (const cue of clickCues) {
    const t = Math.max(0, Math.min(duration, cue.time));
    const nextActive = cue.state === 'on';
    if (t > cursor && !active) {
      intervals.push({ start: cursor, end: t });
    }
    cursor = Math.max(cursor, t);
    active = nextActive;
  }

  if (duration > cursor && !active) {
    intervals.push({ start: cursor, end: duration });
  }
  return intervals;
}

export const MARKER_PRESETS = [
  { label: 'Intro', color: '#38bdf8' },
  { label: 'Verse', color: '#22c55e' },
  { label: 'Pre-Chorus', color: '#14b8a6' },
  { label: 'Chorus', color: '#f59e0b' },
  { label: 'Bridge', color: '#a855f7' },
  { label: 'Solo', color: '#ec4899' },
  { label: 'Instrumental', color: '#6366f1' },
  { label: 'Outro', color: '#94a3b8' }
];

export function stemNameFromUrl(url, index = 0) {
  try {
    const base = globalThis.window?.location?.href || 'https://example.invalid/';
    const u = new URL(url, base);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    const noExt = last.replace(/\.[^.]+$/, '');
    const noPrefix = noExt.replace(/^\d+[\s_-]+/, '');
    const clean = noPrefix.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    return clean || noExt || `Spur ${index + 1}`;
  } catch {
    return `Spur ${index + 1}`;
  }
}

export function colorForMarkerLabel(label) {
  const clean = String(label || '').trim().toLowerCase();
  const preset = MARKER_PRESETS.find((p) => clean.includes(p.label.toLowerCase()));
  if (preset) return preset.color;
  const fallback = ['#38bdf8', '#22c55e', '#f59e0b', '#a855f7', '#ec4899', '#14b8a6'];
  let sum = 0;
  for (let i = 0; i < clean.length; i += 1) sum += clean.charCodeAt(i);
  return fallback[sum % fallback.length];
}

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
    this.bandSongId = null;
    this.songId = null;
    this.duration = 0;

    this.bpm = null;
    this.bpmSource = null;
    this.bandSongBpm = null;
    this.bandPresets = [];
    this.activePresetKey = '';

    this.markers = [];
    this.selectedMarkerId = null;
    this.selectedRangeEndId = null;

    this.chords = [];
    this.chordTranspose = 0;
    this.aiLyrics = [];
    this.aiLyricsOffset = 0;

    this.clickCues = [];
    this.selectedClickCueId = null;
    this.clickAutoEnabled = false;

    this.ureiClick = { ...DEFAULT_UREI_CONFIG };
    /** @type {GainNode|null} */
    this.ureiGainNode = null;
    /** @type {GainNode|null} */
    this.ureiAutoGainNode = null;
    /** @type {StereoPannerNode|null} */
    this.ureiPannerNode = null;
    this._ureiBuffers = null;
    this._ureiSamplePromise = null;
    this._ureiTimer = null;
    this._ureiScheduledUntil = 0;
    this._ureiLoopScheduledUntil = null;
    this._ureiActiveSources = new Set();

    this.isPlaying = false;
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this.startContextTime = 0;

    this.masterVolume = 1.0; // 0.0 .. 2.0 (100% = 1.0)
    this.clickLBandR = false;

    this.normalizeConfig = loadNormalizeSettings();
    this.normalizeStats = {
      lufs: -Infinity,
      peakDbfs: -Infinity,
      appliedGainDb: 0,
      limitedByPeak: false,
      activeTrackCount: 0
    };
    /** @type {GainNode|null} */
    this.bandNormGain = null;
    /** @type {DynamicsCompressorNode|null} */
    this.bandLimiter = null;
    /** @type {GainNode|null} */
    this.clickBoostGain = null;
    /** @type {DynamicsCompressorNode|null} */
    this.clickLimiter = null;
    this._normDebounceTimer = null;

    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;

    this._playbackToken = 0;
    this._playRequestSeq = 0;
    this._activeSources = [];
    this._scheduledLoop = null;
    this._ignoreLoopForCurrentPlay = false;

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

      this.bandNormGain = this.ctx.createGain();
      this.bandNormGain.gain.value = 1.0;
      this.bandLimiter = this.ctx.createDynamicsCompressor();
      this.bandLimiter.threshold.value = -1.0;
      this.bandLimiter.knee.value = 2.0;
      this.bandLimiter.ratio.value = 20;
      this.bandLimiter.attack.value = 0.002;
      this.bandLimiter.release.value = 0.08;

      this.clickBoostGain = this.ctx.createGain();
      this.clickBoostGain.gain.value = dbToLinear(this.normalizeConfig.clickBoostDb || 0);
      this.clickLimiter = this.ctx.createDynamicsCompressor();
      this.clickLimiter.threshold.value = -0.5;
      this.clickLimiter.knee.value = 1.0;
      this.clickLimiter.ratio.value = 20;
      this.clickLimiter.attack.value = 0.001;
      this.clickLimiter.release.value = 0.05;

      this._syncBusConnections();

      this.ureiGainNode = this.ctx.createGain();
      this.ureiGainNode.gain.value = 0;
      this.ureiAutoGainNode = this.ctx.createGain();
      this.ureiAutoGainNode.gain.value = 1.0;
      this.ureiPannerNode = this.ctx.createStereoPanner();
      this.ureiPannerNode.pan.value = this.clickLBandR ? -1.0 : 0.0;

      this.ureiGainNode.connect(this.ureiAutoGainNode);
      this.ureiAutoGainNode.connect(this.ureiPannerNode);
      this.ureiPannerNode.connect(this.clickBoostGain);
      this._ureiBuffers = null;
      this._ureiSamplePromise = null;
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
    const title = options.title || `${entries.length} Online-Stems`;
    const resolvedEntries = entries.map((entry, idx) => ({
      entry,
      idx,
      target: resolveProtectedStemUrl(entry.url)
    }));
    const cacheKey = buildSongCacheKey(
      options.bandSongId || options.manifestUrl || 'urls',
      resolvedEntries.map((item) => item.target.cacheUrl)
    );

    const ramHit = decodedSongCache.get(cacheKey);
    if (ramHit) {
      onProgress({
        current: entries.length,
        total: entries.length,
        label: 'Sofort aus Zwischenspeicher'
      });
      return this.loadTracks(ramHit.tracks, {
        title,
        manifestUrl: options.manifestUrl || null,
        bandSongId: options.bandSongId || null,
        defaultMarkers: options.defaultMarkers || null,
        defaultClickCues: options.defaultClickCues || null,
        defaultBpm: typeof options.defaultBpm === 'number' ? options.defaultBpm : null,
        bandPresets: Array.isArray(options.bandPresets) ? options.bandPresets : [],
        defaultChords: Array.isArray(options.defaultChords) ? options.defaultChords : null,
        cacheSource: 'memory'
      });
    }

    let completed = 0;
    let diskHits = 0;
    let totalBytes = 0;
    onProgress({ current: 0, total: entries.length, label: 'Starte paralleles Laden…' });

    const decoded = await runWithConcurrency(
      resolvedEntries,
      getRecommendedConcurrency(),
      async ({ entry, idx, target }) => {
        const fallbackName = this._nameFromUrl(entry.url, idx);
        const displayName = (entry.name || '').trim() || fallbackName;

        const { arrayBuffer, fromCache, bytes } = await fetchStemArrayBuffer(target.fetchUrl, {
          songId: options.bandSongId || null,
          displayName,
          cacheUrl: target.cacheUrl,
          getAuthToken: target.requiresAuth
            ? (forceRefresh) => auth.currentUser?.getIdToken(Boolean(forceRefresh))
            : null
        });

        let buffer;
        try {
          buffer = await ctx.decodeAudioData(arrayBuffer);
        } catch {
          throw new Error(
            `Audio-Datei „${displayName}“ konnte nicht dekodiert werden (Format prüfen oder defekte Datei).`
          );
        }

        completed += 1;
        totalBytes += bytes;
        if (fromCache) diskHits += 1;
        onProgress({
          current: completed,
          total: entries.length,
          label: fromCache ? `Lokal: ${displayName}` : displayName
        });

        return {
          name: displayName,
          buffer,
          r2Key: extractR2StemLocation(entry.url)?.key || null,
          click: typeof entry.click === 'boolean' ? entry.click : undefined,
          defaultMute: Boolean(entry.defaultMute)
        };
      }
    );

    decodedSongCache.set(cacheKey, {
      songId: options.bandSongId || null,
      tracks: decoded
    });

    if (options.bandSongId) {
      await recordSongCached(
        options.bandSongId,
        resolvedEntries.map((item) => item.target.cacheUrl),
        totalBytes
      );
    }

    const cacheSource =
      diskHits === entries.length ? 'disk' : diskHits > 0 ? 'partial' : 'network';

    return this.loadTracks(decoded, {
      title,
      manifestUrl: options.manifestUrl || null,
      bandSongId: options.bandSongId || null,
      defaultMarkers: options.defaultMarkers || null,
      defaultClickCues: options.defaultClickCues || null,
      defaultBpm: typeof options.defaultBpm === 'number' ? options.defaultBpm : null,
      bandPresets: Array.isArray(options.bandPresets) ? options.bandPresets : [],
      defaultChords: Array.isArray(options.defaultChords) ? options.defaultChords : null,
      cacheSource
    });
  }

  _nameFromUrl(url, index) {
    return stemNameFromUrl(url, index);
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
    this.bandSongId = meta.bandSongId || null;
    this.duration = decodedTracks.reduce((max, t) => Math.max(max, t.buffer.duration), 0);
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this.isPlaying = false;
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this.bpm = null;
    this.bpmSource = null;
    this.bandSongBpm = typeof meta.defaultBpm === 'number' ? meta.defaultBpm : null;
    this.bandPresets = Array.isArray(meta.bandPresets) ? meta.bandPresets : [];
    this.activePresetKey = '';
    this.markers = [];
    this.selectedMarkerId = null;
    this.selectedRangeEndId = null;
    this.chords = [];
    this.chordTranspose = 0;
    this.aiLyrics = [];
    this.aiLyricsOffset = 0;
    this.clickCues = [];
    this.selectedClickCueId = null;
    this.clickAutoEnabled = false;
    this.ureiClick = { ...DEFAULT_UREI_CONFIG };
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
      const autoGainNode = this.ctx.createGain();
      autoGainNode.gain.setValueAtTime(1.0, this.ctx.currentTime);
      const pannerNode = this.ctx.createStereoPanner();
      const meterSplitter = this.ctx.createChannelSplitter(2);
      const analyserL = this.ctx.createAnalyser();
      const analyserR = this.ctx.createAnalyser();
      analyserL.fftSize = 1024;
      analyserR.fftSize = 1024;

      gainNode.connect(autoGainNode);
      autoGainNode.connect(pannerNode);

      // Post-fader/post-automation stereo side-tap avoids (L+R)/2 mono downmix attenuation on panned stems
      autoGainNode.connect(meterSplitter);
      meterSplitter.connect(analyserL, 0);
      meterSplitter.connect(analyserR, 1);

      const isClick = hasExplicitClick
        ? Boolean(item.click)
        : anyRegexMatch
          ? regexMatches[idx]
          : idx === 0;

      const trackObj = {
        id: `track-${idx}`,
        index: idx,
        name: item.name,
        r2Key: item.r2Key || null,
        buffer: item.buffer,
        duration: item.buffer.duration,
        volume: 1.0, // 0 .. 2.0
        pan: 0.0,    // -1 .. +1
        mute: Boolean(item.defaultMute),
        solo: false,
        isClick,
        offsetMs: clampTrackOffsetMs(item.offsetMs),
        defaultOffsetMs: clampTrackOffsetMs(item.offsetMs),
        gainNode,
        autoGainNode,
        meterSplitter,
        analyserL,
        analyserR,
        pannerNode,
        meter: { peak: 0, hold: 0, holdUntil: 0, clipped: false }
      };
      this._connectTrackToBus(trackObj);
      return trackObj;
    });

    this.songId = computeSongId(this.tracks, this.manifestUrl);

    // 1. Apply Band default preset if configured on the Firestore song
    const defaultBandPreset = this.bandPresets.find((p) => p && p.isDefault && p.snapshot);
    const presetSetClickAuto =
      defaultBandPreset?.snapshot && typeof defaultBandPreset.snapshot.clickAutoEnabled === 'boolean';
    if (defaultBandPreset) {
      this._applySnapshotData(defaultBandPreset.snapshot, { applyMarkers: true, applyBpm: true });
      this.activePresetKey = `band:${defaultBandPreset.id}`;
    }

    // 2. Apply song-level default markers, click cues & BPM if not already set by band default preset
    if (!this.markers.length && Array.isArray(meta.defaultMarkers)) {
      this.markers = this._normalizeMarkers(meta.defaultMarkers);
    }
    if (!this.clickCues.length && Array.isArray(meta.defaultClickCues) && meta.defaultClickCues.length) {
      this.clickCues = normalizeClickCues(meta.defaultClickCues, this.duration);
      if (!presetSetClickAuto) {
        this.clickAutoEnabled = true;
      }
    }
    if (this.bpm === null && typeof meta.defaultBpm === 'number') {
      this.bpm = roundBpm(meta.defaultBpm);
      this.bpmSource = this.bpm ? 'Band' : null;
    }
    if (Array.isArray(meta.defaultChords)) {
      this.chords = normalizeChords(meta.defaultChords, this.duration);
    }

    // 3. Overlay user's local saved mix if present
    const saved = loadMix(this.songId);
    let restoredMix = false;

    if (saved) {
      restoredMix = this._applySavedMix(saved);
      if (Array.isArray(saved.markers)) {
        this.markers = this._normalizeMarkers(saved.markers);
      }
      if (Array.isArray(saved.clickCues)) {
        this.clickCues = normalizeClickCues(saved.clickCues, this.duration);
      }
      if (typeof saved.clickAutoEnabled === 'boolean') {
        this.clickAutoEnabled = saved.clickAutoEnabled;
      }
      this.ureiClick = { ...DEFAULT_UREI_CONFIG, enabled: false };
      if (typeof saved.chordTranspose === 'number' && Number.isFinite(saved.chordTranspose)) {
        this.chordTranspose = Math.max(-11, Math.min(11, Math.trunc(saved.chordTranspose)));
      }
      if (typeof saved.bpm === 'number') {
        const cleanBpm = roundBpm(saved.bpm);
        if (cleanBpm) {
          this.bpm = cleanBpm;
          this.bpmSource = typeof saved.bpmSource === 'string' && saved.bpmSource ? saved.bpmSource : 'Manuell';
        }
      }
      if (typeof saved.activePresetKey === 'string') {
        this.activePresetKey = saved.activePresetKey;
      }
    }

    // 4. Auto-detect BPM from Click -> Drums -> Mix when no BPM is known yet
    if (this.bpm === null) {
      this.detectBpm({ persist: false, silent: true });
    }

    const cacheSource = meta.cacheSource || 'network';
    this._syncBusConnections();
    this._applyClickBoostGain(true);
    this._applyRoutingAndGains(true);
    this._syncPausedClickAutoGain();
    this.recalculateNormalization({ immediate: true, emit: false });
    this.dispatchEvent(new CustomEvent('tracksloaded', { detail: { restoredMix, cacheSource } }));
    this.dispatchEvent(new CustomEvent('statechange'));
    return { restoredMix, cacheSource };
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
        if (typeof match.volume === 'number') track.volume = Math.max(0, Math.min(1, match.volume));
        if (typeof match.pan === 'number') track.pan = Math.max(-1, Math.min(1, match.pan));
        if (typeof match.mute === 'boolean') track.mute = match.mute;
        if (typeof match.solo === 'boolean') track.solo = match.solo;
        if (typeof match.isClick === 'boolean') track.isClick = match.isClick;
        if (typeof match.offsetMs === 'number' && Number.isFinite(match.offsetMs)) {
          track.offsetMs = clampTrackOffsetMs(match.offsetMs);
        }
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
      clickAutoEnabled: Boolean(this.clickAutoEnabled),
      clickCues: this.clickCues.map((c) => ({
        id: c.id,
        state: c.state,
        time: c.time
      })),
      ureiClick: { ...this.ureiClick },
      bpm: this.bpm,
      bpmSource: this.bpmSource,
      chordTranspose: this.chordTranspose,
      activePresetKey: this.activePresetKey,
      markers: this.markers.map((m) => ({
        id: m.id,
        label: m.label,
        time: m.time,
        color: m.color
      })),
      tracks: this.tracks.map((t) => ({
        name: t.name,
        volume: t.volume,
        pan: t.pan,
        mute: t.mute,
        solo: t.solo,
        isClick: t.isClick,
        offsetMs: clampTrackOffsetMs(t.offsetMs)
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
   * @param {{ ignoreLoop?: boolean }} [options]
   */
  async play(offset, { ignoreLoop = false } = {}) {
    if (!this.tracks.length) return;
    const reqSeq = ++this._playRequestSeq;
    await this.ensureContext();
    if (reqSeq !== this._playRequestSeq) return;
    if (this.ureiClick.enabled && this._ureiSamplePromise) {
      await this._ureiSamplePromise;
      if (reqSeq !== this._playRequestSeq) return;
    }

    this._stopActiveSources({ reason: 'restart' });
    this._ignoreLoopForCurrentPlay = Boolean(ignoreLoop);

    let startOffset = typeof offset === 'number' ? offset : this.pauseOffset;
    startOffset = Math.max(0, Math.min(this.duration, startOffset));

    if (this.isLoopActive() && !this._ignoreLoopForCurrentPlay && (startOffset >= this.loopB || startOffset < this.loopA)) {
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
    const segmentEnd =
      this.isLoopActive() && !this._ignoreLoopForCurrentPlay ? this.loopB : this.duration;
    this._scheduleClickAutomationForSegment(startWhen, startOffset, segmentEnd, {
      cancelAt: this.ctx.currentTime,
      rampInitial: false
    });
    this._startUreiScheduler(startOffset);
    this.dispatchEvent(new CustomEvent('playbackstart', {
      detail: {
        startWhen,
        startOffset,
        duration: this.duration,
        ignoreLoop: this._ignoreLoopForCurrentPlay
      }
    }));
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  _createTrackSourceEntry(track, playWhen, bufOffset, token) {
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
        this._stopUreiScheduler();
        this.dispatchEvent(new CustomEvent('ended'));
        this.dispatchEvent(new CustomEvent('statechange'));
      }
    };

    source.start(playWhen, bufOffset);
    return entry;
  }

  _spawnSourceBatch(startWhen, offset, token) {
    const batch = [];
    for (const track of this.tracks) {
      const timing = computeTrackStartTiming(startWhen, offset, track.offsetMs, track.buffer.duration);
      if (!timing) continue;
      batch.push(this._createTrackSourceEntry(track, timing.playWhen, timing.bufOffset, token));
    }
    return batch;
  }

  _resyncTrackSourceLive(track) {
    if (!this.isPlaying || !this.ctx || !track?.buffer) return;
    if (this._scheduledLoop) {
      this._cancelPendingLoop();
      return;
    }

    const switchWhen = this.ctx.currentTime + 0.015;
    const songPosAtSwitch = Math.min(
      this.duration,
      this.baseOffset + Math.max(0, switchWhen - this.startContextTime)
    );

    const idx = this._activeSources.findIndex((s) => s.track === track);
    if (idx !== -1) {
      const old = this._activeSources[idx];
      old.source.onended = () => {
        try {
          old.source.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      };
      try {
        old.source.stop(switchWhen);
      } catch {
        // Ignore already-stopped source errors.
      }
      this._activeSources.splice(idx, 1);
    }

    const timing = computeTrackStartTiming(
      switchWhen,
      songPosAtSwitch,
      track.offsetMs,
      track.buffer.duration
    );
    if (timing) {
      const entry = this._createTrackSourceEntry(
        track,
        timing.playWhen,
        timing.bufOffset,
        this._playbackToken
      );
      this._activeSources.push(entry);
    }
  }

  pause() {
    this._playRequestSeq += 1;
    if (!this.isPlaying) return;
    this.pauseOffset = this.getCurrentTime();
    this.baseOffset = this.pauseOffset;
    this.isPlaying = false;
    this._stopActiveSources({ reason: 'restart' });
    this._syncPausedClickAutoGain();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  stop() {
    this._playRequestSeq += 1;
    this.isPlaying = false;
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this._stopActiveSources({ reason: 'restart' });
    this._syncPausedClickAutoGain();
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
      this._syncPausedClickAutoGain();
      this.dispatchEvent(new CustomEvent('statechange'));
    }
  }

  _stopActiveSources({ reason = 'stop' } = {}) {
    this._playbackToken += 1;
    this._stopUreiScheduler();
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
    this.dispatchEvent(new CustomEvent('playbackstop', { detail: { reason } }));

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
      if (this._ureiLoopScheduledUntil !== null) {
        this._ureiScheduledUntil = this._ureiLoopScheduledUntil;
        this._ureiLoopScheduledUntil = null;
      } else {
        this._ureiScheduledUntil = this.loopA;
      }
    }

    const elapsed = Math.max(0, this.ctx.currentTime - this.startContextTime);
    const pos = Math.min(this.duration, this.baseOffset + elapsed);

    if (this.isLoopActive() && !this._ignoreLoopForCurrentPlay) {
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
          this._scheduleClickAutomationForSegment(nextWhen, this.loopA, this.loopB, {
            cancelAt: nextWhen,
            rampInitial: false
          });
          this._ureiLoopScheduledUntil = this.loopA;
          this._tickUreiScheduler();
          this.dispatchEvent(new CustomEvent('playbackloop', {
            detail: { when: nextWhen, loopA: this.loopA, loopB: this.loopB }
          }));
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
    if (this.isPlaying) {
      this._rescheduleClickAutomationLive();
      this._rescheduleUreiLive();
    }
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
    if (this.isPlaying) {
      this._rescheduleClickAutomationLive();
      this._rescheduleUreiLive();
    }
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
      this._rescheduleClickAutomationLive();
      this._rescheduleUreiLive();
    } else if (this.isPlaying) {
      this._rescheduleClickAutomationLive();
      this._rescheduleUreiLive();
    }
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  clearLoop() {
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this._cancelPendingLoop();
    if (this.isPlaying) {
      this._rescheduleClickAutomationLive();
      this._rescheduleUreiLive();
    }
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  /**
   * Atomically sets an A/B loop range and jumps to the start if playing outside it.
   * @param {number} startSec
   * @param {number} endSec
   * @param {boolean} [enable]
   * @returns {boolean}
   */
  setLoopRange(startSec, endSec, enable = true) {
    const start = Math.max(0, Math.min(this.duration, startSec));
    const end = Math.max(0, Math.min(this.duration, endSec));
    if (end <= start + 0.1) {
      return false;
    }

    this.loopA = start;
    this.loopB = end;
    this.loopEnabled = Boolean(enable);
    this._scheduledLoop = null;

    if (this.isPlaying && this.loopEnabled) {
      const nowPos = this.getCurrentTime();
      if (nowPos < start || nowPos >= end) {
        this.play(start);
        return true;
      }
      this.play(nowPos);
      return true;
    }

    if (this.isPlaying) {
      this._rescheduleClickAutomationLive();
      this._rescheduleUreiLive();
    } else if (this.loopEnabled) {
      this.pauseOffset = start;
      this.baseOffset = start;
    }
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  // --- Song Structure Markers ---

  _normalizeMarkers(list) {
    if (!Array.isArray(list)) return [];
    const maxDur = this.duration > 0 ? this.duration : Number.MAX_SAFE_INTEGER;
    return list
      .filter((m) => m && typeof m.label === 'string' && Number.isFinite(Number(m.time)))
      .map((m, idx) => {
        const label = m.label.trim().slice(0, 32) || `Marker ${idx + 1}`;
        const time = Math.max(0, Math.min(maxDur, Math.round(Number(m.time) * 100) / 100));
        return {
          id: typeof m.id === 'string' && m.id ? m.id : `m-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          label,
          time,
          color: typeof m.color === 'string' && m.color ? m.color : colorForMarkerLabel(label)
        };
      })
      .sort((a, b) => a.time - b.time);
  }

  addMarker(label, time = this.getCurrentTime(), color = null) {
    if (!this.tracks.length) return null;
    const cleanLabel = String(label || '').trim().slice(0, 32) || 'Marker';
    const clamped = Math.max(0, Math.min(this.duration, Math.round(time * 100) / 100));
    const marker = {
      id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      label: cleanLabel,
      time: clamped,
      color: color || colorForMarkerLabel(cleanLabel)
    };
    this.markers = this._normalizeMarkers([...this.markers, marker]);
    this.selectedMarkerId = marker.id;
    this.selectedRangeEndId = null;
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return marker;
  }

  moveMarker(id, newTime = this.getCurrentTime()) {
    const target = this.markers.find((m) => m.id === id);
    if (!target) return null;
    target.time = Math.max(0, Math.min(this.duration, Math.round(newTime * 100) / 100));
    this.markers = this._normalizeMarkers(this.markers);
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return target;
  }

  removeMarker(id) {
    const prevLen = this.markers.length;
    this.markers = this.markers.filter((m) => m.id !== id);
    if (this.markers.length === prevLen) return false;
    if (this.selectedMarkerId === id) {
      this.selectedMarkerId = null;
      this.selectedRangeEndId = null;
    } else if (this.selectedRangeEndId === id) {
      this.selectedRangeEndId = null;
    }
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  selectMarker(id, { extendRange = false, seekToStart = true } = {}) {
    const idx = this.markers.findIndex((m) => m.id === id);
    if (idx === -1) return null;

    if (extendRange && this.selectedMarkerId && this.selectedMarkerId !== id) {
      this.selectedRangeEndId = id;
    } else {
      this.selectedMarkerId = id;
      this.selectedRangeEndId = null;
    }

    const section = this.getSelectedSection();
    if (seekToStart && section) {
      this.seek(section.start);
    } else {
      this.dispatchEvent(new CustomEvent('statechange'));
    }
    return section;
  }

  getSelectedSection() {
    if (!this.selectedMarkerId || !this.markers.length) return null;
    const idxA = this.markers.findIndex((m) => m.id === this.selectedMarkerId);
    if (idxA === -1) return null;

    let idxB = idxA;
    if (this.selectedRangeEndId) {
      const foundB = this.markers.findIndex((m) => m.id === this.selectedRangeEndId);
      if (foundB !== -1) idxB = foundB;
    }

    const startIdx = Math.min(idxA, idxB);
    const endIdx = Math.max(idxA, idxB);
    const start = this.markers[startIdx].time;
    const end = endIdx + 1 < this.markers.length ? this.markers[endIdx + 1].time : this.duration;
    const spanMarkers = this.markers.slice(startIdx, endIdx + 1);
    const label =
      startIdx === endIdx
        ? this.markers[startIdx].label
        : `${this.markers[startIdx].label} → ${this.markers[endIdx].label}`;

    return {
      start,
      end,
      startIdx,
      endIdx,
      label,
      markers: spanMarkers
    };
  }

  isSectionLooped(section = this.getSelectedSection()) {
    if (!section || !this.isLoopActive()) return false;
    return (
      Math.abs(this.loopA - section.start) < 0.05 &&
      Math.abs(this.loopB - section.end) < 0.05
    );
  }

  loopSelectedSection() {
    const section = this.getSelectedSection();
    if (!section) return { ok: false, reason: 'none' };
    if (section.end <= section.start + 0.1) {
      return { ok: false, reason: 'too_short' };
    }
    if (this.isSectionLooped(section)) {
      this.toggleLoop(false);
      return { ok: true, active: false, section };
    }
    this.setLoopRange(section.start, section.end, true);
    return { ok: true, active: true, section };
  }

  jumpToRelativeMarker(delta) {
    if (!this.markers.length) return null;
    const pos = this.getCurrentTime();
    let target = null;
    if (delta < 0) {
      for (let i = this.markers.length - 1; i >= 0; i -= 1) {
        if (this.markers[i].time < pos - 0.4) {
          target = this.markers[i];
          break;
        }
      }
      if (!target) target = this.markers[0];
    } else {
      for (let i = 0; i < this.markers.length; i += 1) {
        if (this.markers[i].time > pos + 0.15) {
          target = this.markers[i];
          break;
        }
      }
      if (!target) target = this.markers[this.markers.length - 1];
    }
    return this.selectMarker(target.id, { seekToStart: true });
  }

  _cancelPendingLoop() {
    if (!this._scheduledLoop) return;
    const currentPos = this.getCurrentTime();
    this._scheduledLoop = null;
    if (this.isPlaying) {
      this.play(currentPos);
    }
  }

  // --- Automatic Click-On / Click-Off Timeline Automation ---

  isClickAutoEffective() {
    return Boolean(this.clickAutoEnabled && this.clickCues.length > 0);
  }

  isClickAutoActiveAt(time = this.getCurrentTime()) {
    return this.isClickAutoEffective() ? isClickActiveAt(this.clickCues, time) : true;
  }

  getClickOffIntervals() {
    return computeClickOffIntervals(this.clickCues, this.duration);
  }

  setClickAutoEnabled(enabled) {
    this.clickAutoEnabled = Boolean(enabled);
    this._rescheduleClickAutomationLive();
    this._rescheduleUreiLive();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  // --- Song Chords & Live Prompter Transposition ---

  setChords(list) {
    this.chords = normalizeChords(list, this.duration);
    this.dispatchEvent(new CustomEvent('statechange'));
    return this.chords;
  }

  addChord(chordSymbol, time = this.getCurrentTime(), meta = null) {
    if (!this.tracks.length) return null;
    const clamped = Math.max(0, Math.min(this.duration, Math.round(time * 1000) / 1000));
    const entry = {
      id: `ch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: clamped,
      chord: chordSymbol,
      lyric: meta?.lyric || '',
      section: meta?.section || '',
      col: meta?.col || 0,
      nextCol: meta?.nextCol || 0
    };
    const nextList = normalizeChords(
      [...this.chords.filter((c) => Math.abs(c.time - clamped) >= 0.04), entry],
      this.duration
    );
    this.chords = nextList;
    const added = this.chords.find((c) => Math.abs(c.time - clamped) < 0.04) || entry;
    this.dispatchEvent(new CustomEvent('statechange'));
    return added;
  }

  updateChord(id, { chord, time } = {}) {
    const existing = this.chords.find((c) => c.id === id);
    if (!existing) return null;
    const nextList = this.chords.map((c) =>
      c.id === id
        ? {
            ...c,
            id: c.id,
            chord: typeof chord === 'string' ? chord : c.chord,
            time: typeof time === 'number' && Number.isFinite(time) ? time : c.time
          }
        : c
    );
    this.chords = normalizeChords(nextList, this.duration);
    this.dispatchEvent(new CustomEvent('statechange'));
    return this.chords.find((c) => c.id === id) || null;
  }

  removeChord(id) {
    const prevLen = this.chords.length;
    this.chords = this.chords.filter((c) => c.id !== id);
    if (this.chords.length === prevLen) return false;
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  removeChordsFrom(startTime) {
    const threshold = Math.max(0, Number(startTime) || 0);
    const prevLen = this.chords.length;
    this.chords = this.chords.filter((c) => c.time < threshold);
    if (this.chords.length === prevLen) return 0;
    this.dispatchEvent(new CustomEvent('statechange'));
    return prevLen - this.chords.length;
  }

  setChordTranspose(semitones) {
    const next = Math.max(-11, Math.min(11, Math.trunc(Number(semitones) || 0)));
    if (next === this.chordTranspose) return this.chordTranspose;
    this.chordTranspose = next;
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return this.chordTranspose;
  }

  setAiLyrics(lines, offset = this.aiLyricsOffset) {
    const cleanOffset = Math.max(-3, Math.min(3, Math.round((Number(offset) || 0) * 10) / 10));
    this.aiLyricsOffset = cleanOffset;
    this.aiLyrics = Array.isArray(lines)
      ? normalizeAiLyricTimeline(lines, this.duration, 0).filter(
          (item) => !item.isInstrumental && !item.isSectionHeader
        )
      : [];
    this.dispatchEvent(new CustomEvent('statechange'));
    return this.aiLyrics;
  }

  setAiLyricsOffset(offsetSeconds) {
    const next = Math.max(-3, Math.min(3, Math.round((Number(offsetSeconds) || 0) * 10) / 10));
    if (next === this.aiLyricsOffset) return this.aiLyricsOffset;
    this.aiLyricsOffset = next;
    this.dispatchEvent(new CustomEvent('statechange'));
    return this.aiLyricsOffset;
  }

  addClickCue(state, time = this.getCurrentTime()) {
    if (!this.tracks.length) return null;
    if (state !== 'on' && state !== 'off') return null;
    const hadNoCues = this.clickCues.length === 0;
    const clamped = Math.max(0, Math.min(this.duration, Math.round(time * 100) / 100));
    const cue = {
      id: `cc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      state,
      time: clamped
    };
    const withoutNear = this.clickCues.filter((c) => Math.abs(c.time - clamped) >= 0.05);
    this.clickCues = normalizeClickCues([...withoutNear, cue], this.duration);
    this.selectedClickCueId = cue.id;
    if (hadNoCues) {
      this.clickAutoEnabled = true;
    }
    this._rescheduleClickAutomationLive();
    this._rescheduleUreiLive();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return cue;
  }

  moveClickCue(id, newTime = this.getCurrentTime()) {
    const existing = this.clickCues.find((c) => c.id === id);
    if (!existing) return null;
    const clamped = Math.max(0, Math.min(this.duration, Math.round(newTime * 100) / 100));
    const updated = { ...existing, time: clamped };
    const withoutNear = this.clickCues.filter((c) => c.id !== id && Math.abs(c.time - clamped) >= 0.05);
    this.clickCues = normalizeClickCues([...withoutNear, updated], this.duration);
    this.selectedClickCueId = updated.id;
    this._rescheduleClickAutomationLive();
    this._rescheduleUreiLive();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return updated;
  }

  removeClickCue(id) {
    const prevLen = this.clickCues.length;
    this.clickCues = this.clickCues.filter((c) => c.id !== id);
    if (this.clickCues.length === prevLen) return false;
    if (this.selectedClickCueId === id) {
      this.selectedClickCueId = null;
    }
    this._rescheduleClickAutomationLive();
    this._rescheduleUreiLive();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  selectClickCue(id, { seekToStart = true } = {}) {
    const cue = this.clickCues.find((c) => c.id === id);
    if (!cue) return null;
    this.selectedClickCueId = cue.id;
    if (seekToStart) {
      this.seek(cue.time);
    } else {
      this.dispatchEvent(new CustomEvent('statechange'));
    }
    return cue;
  }

  _syncPausedClickAutoGain() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const autoActive = this.isClickAutoEffective();
    const clickVal = !autoActive || isClickActiveAt(this.clickCues, this.pauseOffset) ? 1.0 : 0.0;

    for (const track of this.tracks) {
      if (!track.autoGainNode) continue;
      const param = track.autoGainNode.gain;
      param.cancelScheduledValues(now);
      param.setValueAtTime(track.isClick ? clickVal : 1.0, now);
    }

    if (this.ureiAutoGainNode) {
      const param = this.ureiAutoGainNode.gain;
      param.cancelScheduledValues(now);
      param.setValueAtTime(clickVal, now);
    }
  }

  _scheduleParamAutoGain(
    param,
    isClickTarget,
    startWhen,
    startOffset,
    endSongTime,
    now,
    cancelTime,
    effectiveStartWhen,
    autoEffective,
    fadeSec,
    rampInitial
  ) {
    param.cancelScheduledValues(cancelTime);

    if (!isClickTarget || !autoEffective) {
      if (rampInitial && effectiveStartWhen <= now + 0.002 && param.value !== 1.0) {
        param.setValueAtTime(param.value, effectiveStartWhen);
        param.linearRampToValueAtTime(1.0, effectiveStartWhen + CLICK_AUTO_FADE_SEC);
      } else {
        if (!rampInitial && cancelTime <= now + 0.002) {
          param.setValueAtTime(1.0, now);
        }
        param.setValueAtTime(1.0, effectiveStartWhen);
      }
      return;
    }

    const initialVal = isClickActiveAt(this.clickCues, startOffset) ? 1.0 : 0.0;
    let lastScheduledTime = effectiveStartWhen;
    if (rampInitial && effectiveStartWhen <= now + 0.002 && param.value !== initialVal) {
      param.setValueAtTime(param.value, effectiveStartWhen);
      const initRampEnd = effectiveStartWhen + fadeSec;
      param.linearRampToValueAtTime(initialVal, initRampEnd);
      lastScheduledTime = initRampEnd;
    } else {
      if (!rampInitial && cancelTime <= now + 0.002) {
        param.setValueAtTime(initialVal, now);
      }
      param.setValueAtTime(initialVal, effectiveStartWhen);
    }

    let curVal = initialVal;
    for (const cue of this.clickCues) {
      if (cue.time <= startOffset + 1e-4) continue;
      if (cue.time > endSongTime + 1e-4) break;
      const nextVal = cue.state === 'on' ? 1.0 : 0.0;
      if (nextVal === curVal) continue;

      const cueWhen = startWhen + (cue.time - startOffset);
      if (cueWhen <= now) {
        param.setValueAtTime(nextVal, now);
        lastScheduledTime = Math.max(lastScheduledTime, now);
      } else if (nextVal === 1.0) {
        // ClickOn fade-in finishes cleanly by cueWhen so Beat 1 hits crisp at full level
        const rampStart = Math.max(effectiveStartWhen, lastScheduledTime + 0.001, cueWhen - 0.004);
        const rampEnd = Math.max(rampStart + 0.001, cueWhen);
        param.setValueAtTime(curVal, rampStart);
        param.linearRampToValueAtTime(1.0, rampEnd);
        lastScheduledTime = rampEnd;
      } else {
        const anchorWhen = Math.max(effectiveStartWhen, lastScheduledTime + 0.001, cueWhen);
        const rampEnd = Math.min(anchorWhen + CLICK_AUTO_FADE_SEC, startWhen + (endSongTime - startOffset));
        const safeEnd = Math.max(anchorWhen + 0.001, rampEnd);
        param.setValueAtTime(curVal, anchorWhen);
        param.linearRampToValueAtTime(0.0, safeEnd);
        lastScheduledTime = safeEnd;
      }
      curVal = nextVal;
    }
  }

  _scheduleClickAutomationForSegment(
    startWhen,
    startOffset,
    endSongTime,
    { cancelAt = null, rampInitial = false } = {}
  ) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const cancelTime = cancelAt !== null ? cancelAt : now;
    const effectiveStartWhen = Math.max(now, startWhen);
    const autoEffective = this.isClickAutoEffective();
    const fadeSec = Math.min(CLICK_AUTO_FADE_SEC, Math.max(0.002, endSongTime - startOffset));

    for (const track of this.tracks) {
      if (!track.autoGainNode) continue;
      this._scheduleParamAutoGain(
        track.autoGainNode.gain,
        track.isClick,
        startWhen,
        startOffset,
        endSongTime,
        now,
        cancelTime,
        effectiveStartWhen,
        autoEffective,
        fadeSec,
        rampInitial
      );
    }

    if (this.ureiAutoGainNode) {
      this._scheduleParamAutoGain(
        this.ureiAutoGainNode.gain,
        true,
        startWhen,
        startOffset,
        endSongTime,
        now,
        cancelTime,
        effectiveStartWhen,
        autoEffective,
        fadeSec,
        rampInitial
      );
    }
  }

  _rescheduleClickAutomationLive() {
    if (!this.ctx || !this.tracks.length) return;
    if (!this.isPlaying) {
      this._syncPausedClickAutoGain();
      return;
    }

    const pos = this.getCurrentTime();
    const now = this.ctx.currentTime;
    const segmentEnd = this.isLoopActive() ? this.loopB : this.duration;
    this._scheduleClickAutomationForSegment(now, pos, segmentEnd, {
      cancelAt: now,
      rampInitial: true
    });

    if (this._scheduledLoop && this.isLoopActive()) {
      this._scheduleClickAutomationForSegment(this._scheduledLoop.when, this.loopA, this.loopB, {
        cancelAt: this._scheduledLoop.when,
        rampInitial: true
      });
    }
  }

  // --- Synthetic UREI 964 Click Generator & Lookahead Scheduler ---

  setUreiClickEnabled() {
    this.ureiClick.enabled = false;
    this._stopUreiScheduler();
    this._applyRoutingAndGains();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  setUreiClickVolume(value0to1) {
    const val = Math.max(0, Math.min(1, Number(value0to1) || 0));
    this.ureiClick.volume = Math.round(val * 1000) / 1000;
    if (this.ureiGainNode && this.ctx) {
      const target = this.ureiClick.enabled ? this.ureiClick.volume : 0;
      this.ureiGainNode.gain.setTargetAtTime(target, this.ctx.currentTime, RAMP_TC);
    }
    this._persistMix();
  }

  setUreiClickConfig(partial = {}) {
    this.ureiClick = normalizeUreiConfig(
      { ...this.ureiClick, ...partial, enabled: this.ureiClick.enabled, volume: this.ureiClick.volume },
      this.duration
    );
    this._rescheduleUreiLive();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  nudgeUreiOffset(deltaSec) {
    const next = (this.ureiClick.offsetSec || 0) + Number(deltaSec || 0);
    this.setUreiClickConfig({ offsetSec: next });
    return this.ureiClick.offsetSec;
  }

  setUreiBeat1Here() {
    if (!this.tracks.length) return null;
    const pos = Math.round(this.getCurrentTime() * 1000) / 1000;
    this.setUreiClickConfig({ offsetSec: pos });
    return this.ureiClick.offsetSec;
  }

  autoDetectUreiOffset() {
    if (!this.tracks.length) return 0;
    const detected = detectFirstBeatOffset(this.tracks);
    this.setUreiClickConfig({ offsetSec: detected });
    return detected;
  }

  _startUreiScheduler(startOffset) {
    this._stopUreiScheduler();
    if (!this.isPlaying || !this.ctx || !this.ureiClick.enabled || !this.bpm) return;
    this._ureiScheduledUntil = startOffset;
    this._ureiLoopScheduledUntil = null;
    this._tickUreiScheduler();
    this._ureiTimer = window.setInterval(() => this._tickUreiScheduler(), UREI_TICK_MS);
  }

  _stopUreiScheduler() {
    if (this._ureiTimer !== null) {
      window.clearInterval(this._ureiTimer);
      this._ureiTimer = null;
    }
    this._ureiLoopScheduledUntil = null;
    for (const entry of this._ureiActiveSources) {
      const src = entry.src || entry;
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Ignore already-stopped source errors.
      }
      try {
        src.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    this._ureiActiveSources.clear();
  }

  _rescheduleUreiLive() {
    if (!this.isPlaying) {
      this._stopUreiScheduler();
      return;
    }
    if (!this.ureiClick.enabled || !this.bpm) {
      this._stopUreiScheduler();
      return;
    }
    this._startUreiScheduler(this.getCurrentTime());
  }

  _scheduleUreiWindow(windowStart, windowEnd, refCtxTime, refSongOffset, segDuration) {
    if (!(windowEnd > windowStart) || !this._ureiBuffers || !this.ureiGainNode) return;
    const events = computeUreiEventsInWindow(windowStart, windowEnd, {
      bpm: this.bpm,
      offsetSec: this.ureiClick.offsetSec,
      beatsPerBar: this.ureiClick.beatsPerBar,
      subdivision: this.ureiClick.subdivision,
      duration: segDuration
    });
    if (!events.length) return;

    const now = this.ctx.currentTime;
    for (const ev of events) {
      if (!this.isClickAutoActiveAt(ev.time)) continue;
      const when = refCtxTime + (ev.time - refSongOffset);
      if (when < now - 0.005) continue;
      const entry = this._ureiBuffers[ev.type] || this._ureiBuffers.normal;
      const buf = entry?.buffer || entry;
      if (!buf) continue;

      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      if (entry?.rate && entry.rate !== 1.0) {
        src.playbackRate.value = entry.rate;
      }
      const activeEntry = { src, songTime: ev.time };
      src.connect(this.ureiGainNode);
      this._ureiActiveSources.add(activeEntry);
      src.onended = () => {
        this._ureiActiveSources.delete(activeEntry);
        try {
          src.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      };
      src.start(Math.max(now, when));
    }
  }

  _tickUreiScheduler() {
    if (!this.isPlaying || !this.ctx || !this.ureiClick.enabled || !this.bpm || !this._ureiBuffers) {
      return;
    }

    const pos = this.getCurrentTime();
    if (this.isClickAutoEffective() && !this.isClickAutoActiveAt(pos)) {
      for (const entry of Array.from(this._ureiActiveSources)) {
        if (!this.isClickAutoActiveAt(entry.songTime)) {
          entry.src.onended = null;
          try {
            entry.src.stop();
          } catch {
            // Ignore already-stopped source errors.
          }
          try {
            entry.src.disconnect();
          } catch {
            // Ignore disconnect errors.
          }
          this._ureiActiveSources.delete(entry);
        }
      }
    }
    const lookaheadEnd = pos + UREI_LOOKAHEAD_SEC;

    if (this.isLoopActive()) {
      const segEnd = Math.min(lookaheadEnd, this.loopB);
      if (segEnd > this._ureiScheduledUntil) {
        this._scheduleUreiWindow(
          this._ureiScheduledUntil,
          segEnd,
          this.startContextTime,
          this.baseOffset,
          this.loopB
        );
        this._ureiScheduledUntil = segEnd;
      }

      if (this._scheduledLoop && lookaheadEnd > this.loopB) {
        const overflow = lookaheadEnd - this.loopB;
        const loopStartFrom = this._ureiLoopScheduledUntil !== null ? this._ureiLoopScheduledUntil : this.loopA;
        const loopWindowEnd = Math.min(this.loopB, this.loopA + overflow);
        if (loopWindowEnd > loopStartFrom) {
          this._scheduleUreiWindow(
            loopStartFrom,
            loopWindowEnd,
            this._scheduledLoop.when,
            this.loopA,
            this.loopB
          );
          this._ureiLoopScheduledUntil = loopWindowEnd;
        }
      }
    } else {
      const segEnd = Math.min(lookaheadEnd, this.duration);
      if (segEnd > this._ureiScheduledUntil) {
        this._scheduleUreiWindow(
          this._ureiScheduledUntil,
          segEnd,
          this.startContextTime,
          this.baseOffset,
          this.duration
        );
        this._ureiScheduledUntil = segEnd;
      }
    }
  }

  // --- BPM Detection & Tempo Controls ---

  setBpm(value, source = 'Manuell', { persist = true } = {}) {
    const clean = roundBpm(Number(value));
    if (!clean) return null;
    this.bpm = clean;
    this.bpmSource = source;
    this._rescheduleUreiLive();
    if (persist) this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return { bpm: this.bpm, source: this.bpmSource };
  }

  scaleBpm(factor) {
    if (!this.bpm) return null;
    const scaled = roundBpm(this.bpm * factor);
    if (!scaled) return null;
    this.bpm = scaled;
    this.bpmSource = this.bpmSource || 'Manuell';
    this._rescheduleUreiLive();
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return { bpm: this.bpm, source: this.bpmSource };
  }

  detectBpm({ persist = true, silent = false } = {}) {
    if (!this.tracks.length) return { bpm: null, source: null, confidence: 0 };
    const result = detectBpmFromTracks(this.tracks);
    if (result.bpm) {
      this.bpm = result.bpm;
      this.bpmSource = result.source;
      this._rescheduleUreiLive();
      if (persist) this._persistMix();
    }
    if (!silent) {
      this.dispatchEvent(new CustomEvent('statechange'));
    }
    return result;
  }

  // --- Mix Snapshots (Band & Private Versions) ---

  exportSnapshot() {
    return {
      masterVolume: Math.round(this.masterVolume * 1000) / 1000,
      clickLBandR: Boolean(this.clickLBandR),
      clickAutoEnabled: Boolean(this.clickAutoEnabled),
      clickCues: this.clickCues.map((c) => ({
        id: c.id,
        state: c.state,
        time: c.time
      })),
      ureiClick: { ...this.ureiClick },
      bpm: this.bpm,
      bpmSource: this.bpmSource,
      markers: this.markers.map((m) => ({
        id: m.id,
        label: m.label,
        time: m.time,
        color: m.color
      })),
      tracks: this.tracks.map((t) => ({
        name: t.name,
        volume: Math.round(t.volume * 1000) / 1000,
        pan: Math.round(t.pan * 1000) / 1000,
        mute: Boolean(t.mute),
        solo: Boolean(t.solo),
        isClick: Boolean(t.isClick),
        offsetMs: clampTrackOffsetMs(t.offsetMs)
      }))
    };
  }

  _applySnapshotData(snapshot, { applyMarkers = true, applyBpm = true } = {}) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    this._applySavedMix(snapshot);
    if (applyMarkers && Array.isArray(snapshot.markers)) {
      this.markers = this._normalizeMarkers(snapshot.markers);
      this.selectedMarkerId = null;
      this.selectedRangeEndId = null;
    }
    if (applyMarkers && Array.isArray(snapshot.clickCues)) {
      this.clickCues = normalizeClickCues(snapshot.clickCues, this.duration);
      this.selectedClickCueId = null;
    }
    if (typeof snapshot.clickAutoEnabled === 'boolean') {
      this.clickAutoEnabled = snapshot.clickAutoEnabled;
    }
    this.ureiClick = { ...DEFAULT_UREI_CONFIG, enabled: false };
    if (applyBpm && typeof snapshot.bpm === 'number') {
      const clean = roundBpm(snapshot.bpm);
      if (clean) {
        this.bpm = clean;
        this.bpmSource = typeof snapshot.bpmSource === 'string' && snapshot.bpmSource ? snapshot.bpmSource : 'Version';
      }
    }
    return true;
  }

  applySnapshot(snapshot, { presetKey = '', applyMarkers = true, applyBpm = true, persist = true } = {}) {
    const prevOffsets = new Map(this.tracks.map((t) => [t, clampTrackOffsetMs(t.offsetMs)]));
    if (!this._applySnapshotData(snapshot, { applyMarkers, applyBpm })) return false;
    this.activePresetKey = presetKey;
    this._applyRoutingAndGains();
    this._rescheduleClickAutomationLive();
    this._rescheduleUreiLive();
    if (this.isPlaying) {
      for (const track of this.tracks) {
        if (clampTrackOffsetMs(track.offsetMs) !== prevOffsets.get(track)) {
          this._resyncTrackSourceLive(track);
        }
      }
    }
    this.recalculateNormalization({ immediate: false, emit: false });
    if (persist) this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return true;
  }

  // --- Normalization & Click-Boost Bus ---

  _syncBusConnections() {
    if (!this.ctx || !this.masterGain || !this.bandNormGain || !this.clickBoostGain) return;

    try {
      this.bandNormGain.disconnect();
      this.bandLimiter?.disconnect();
    } catch {
      // Ignore disconnect errors during rewire.
    }
    if (this.normalizeConfig.enabled && this.normalizeConfig.limiterEnabled && this.bandLimiter) {
      this.bandNormGain.connect(this.bandLimiter);
      this.bandLimiter.connect(this.masterGain);
    } else {
      this.bandNormGain.connect(this.masterGain);
    }

    try {
      this.clickBoostGain.disconnect();
      this.clickLimiter?.disconnect();
    } catch {
      // Ignore disconnect errors during rewire.
    }
    if ((Number(this.normalizeConfig.clickBoostDb) || 0) > 0 && this.clickLimiter) {
      this.clickBoostGain.connect(this.clickLimiter);
      this.clickLimiter.connect(this.masterGain);
    } else {
      this.clickBoostGain.connect(this.masterGain);
    }
  }

  _connectTrackToBus(track) {
    if (!track?.pannerNode || !this.bandNormGain || !this.clickBoostGain) return;
    try {
      track.pannerNode.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    track.pannerNode.connect(track.isClick ? this.clickBoostGain : this.bandNormGain);
  }

  _applyClickBoostGain(immediate = false) {
    if (!this.clickBoostGain || !this.ctx) return;
    const boostLin = dbToLinear(this.normalizeConfig.clickBoostDb || 0);
    const now = this.ctx.currentTime;
    if (immediate) {
      this.clickBoostGain.gain.setValueAtTime(boostLin, now);
    } else {
      this.clickBoostGain.gain.setTargetAtTime(boostLin, now, RAMP_TC);
    }
  }

  recalculateNormalization({ immediate = false, emit = true } = {}) {
    if (this._normDebounceTimer) {
      window.clearTimeout(this._normDebounceTimer);
      this._normDebounceTimer = null;
    }

    const stats = analyzeBackingMixLoudness(this.tracks, { clickLBandR: this.clickLBandR });
    const result = computeNormalizationGain(stats, this.normalizeConfig);
    this.normalizeStats = {
      lufs: stats.lufs,
      peakDbfs: stats.peakDbfs,
      appliedGainDb: result.gainDb,
      limitedByPeak: result.limitedByPeak,
      activeTrackCount: stats.activeTrackCount
    };

    if (this.bandNormGain && this.ctx) {
      const targetLinear = this.normalizeConfig.enabled ? result.gainLinear : 1.0;
      const now = this.ctx.currentTime;
      if (immediate) {
        this.bandNormGain.gain.setValueAtTime(targetLinear, now);
      } else {
        this.bandNormGain.gain.setTargetAtTime(targetLinear, now, RAMP_TC);
      }
    }

    if (emit) {
      this.dispatchEvent(new CustomEvent('statechange'));
    }
    return this.normalizeStats;
  }

  _scheduleNormalizationRecalc({ immediate = false, debounceMs = 0 } = {}) {
    if (this._normDebounceTimer) {
      window.clearTimeout(this._normDebounceTimer);
      this._normDebounceTimer = null;
    }
    if (debounceMs > 0) {
      this._normDebounceTimer = window.setTimeout(() => {
        this._normDebounceTimer = null;
        this.recalculateNormalization({ immediate: false, emit: true });
      }, debounceMs);
      return;
    }
    this.recalculateNormalization({ immediate, emit: true });
  }

  setNormalizeEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.normalizeConfig.enabled === next) return this.normalizeConfig.enabled;
    this.normalizeConfig = { ...this.normalizeConfig, enabled: next };
    saveNormalizeSettings(this.normalizeConfig);
    this._syncBusConnections();
    this.recalculateNormalization({ immediate: false, emit: true });
    return next;
  }

  setNormalizeMode(mode) {
    const next = mode === 'peak' ? 'peak' : 'lufs';
    if (this.normalizeConfig.mode === next) return next;
    this.normalizeConfig = { ...this.normalizeConfig, mode: next };
    saveNormalizeSettings(this.normalizeConfig);
    this.recalculateNormalization({ immediate: false, emit: true });
    return next;
  }

  setNormalizeTarget(targetDb) {
    const isPeak = this.normalizeConfig.mode === 'peak';
    const min = isPeak ? MIN_TARGET_PEAK : MIN_TARGET_LUFS;
    const max = isPeak ? MAX_TARGET_PEAK : MAX_TARGET_LUFS;
    const num = Number(targetDb);
    if (!Number.isFinite(num)) return null;
    const stepped = Math.round(Math.max(min, Math.min(max, num)) * 2) / 2;
    this.normalizeConfig = isPeak
      ? { ...this.normalizeConfig, targetPeak: stepped }
      : { ...this.normalizeConfig, targetLufs: stepped };
    saveNormalizeSettings(this.normalizeConfig);
    this.recalculateNormalization({ immediate: false, emit: true });
    return stepped;
  }

  adjustNormalizeTarget(deltaDb) {
    const isPeak = this.normalizeConfig.mode === 'peak';
    const current = isPeak ? this.normalizeConfig.targetPeak : this.normalizeConfig.targetLufs;
    return this.setNormalizeTarget(current + (Number(deltaDb) || 0));
  }

  resetNormalizeTarget() {
    const isPeak = this.normalizeConfig.mode === 'peak';
    return this.setNormalizeTarget(isPeak ? -1.0 : -14.0);
  }

  setClickBoostDb(db) {
    const num = Number(db);
    const valid = CLICK_BOOST_STEPS.includes(num) ? num : 0;
    if (this.normalizeConfig.clickBoostDb === valid) return valid;
    this.normalizeConfig = { ...this.normalizeConfig, clickBoostDb: valid };
    saveNormalizeSettings(this.normalizeConfig);
    this._syncBusConnections();
    this._applyClickBoostGain(false);
    this.dispatchEvent(new CustomEvent('statechange'));
    return valid;
  }

  cycleClickBoost() {
    const cur = Number(this.normalizeConfig.clickBoostDb) || 0;
    const idx = CLICK_BOOST_STEPS.indexOf(cur);
    const next = CLICK_BOOST_STEPS[(idx + 1) % CLICK_BOOST_STEPS.length];
    return this.setClickBoostDb(next);
  }

  // --- Channel & Master Mix Controls ---

  _getTrack(trackId) {
    return this.tracks.find((t) => t.id === trackId) || null;
  }

  setTrackVolume(trackId, value0to1) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.volume = Math.max(0, Math.min(1, value0to1));
    this._applyRoutingAndGains();
    this._persistMix();
    if (!track.isClick) {
      this._scheduleNormalizationRecalc({ debounceMs: 120 });
    }
  }

  setTrackPan(trackId, panNeg1to1) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.pan = Math.max(-1, Math.min(1, panNeg1to1));
    this._applyRoutingAndGains();
    this._persistMix();
    if (!track.isClick && !this.clickLBandR) {
      this._scheduleNormalizationRecalc({ debounceMs: 120 });
    }
  }

  setTrackOffsetMs(trackId, offsetMs) {
    const track = this._getTrack(trackId);
    if (!track) return 0;
    const next = clampTrackOffsetMs(offsetMs);
    if (next === clampTrackOffsetMs(track.offsetMs)) return next;
    track.offsetMs = next;
    if (this.isPlaying) {
      this._resyncTrackSourceLive(track);
    }
    this._persistMix();
    this.dispatchEvent(new CustomEvent('statechange'));
    return next;
  }

  toggleMute(trackId) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.mute = !track.mute;
    this._applyRoutingAndGains();
    this._persistMix();
    if (!track.isClick) {
      this._scheduleNormalizationRecalc({ immediate: false, debounceMs: 0 });
    } else {
      this.dispatchEvent(new CustomEvent('statechange'));
    }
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
    this._scheduleNormalizationRecalc({ immediate: false, debounceMs: 0 });
  }

  toggleClickTrack(trackId) {
    const track = this._getTrack(trackId);
    if (!track) return;
    track.isClick = !track.isClick;
    this._connectTrackToBus(track);
    this._applyRoutingAndGains();
    this._rescheduleClickAutomationLive();
    this._persistMix();
    this._scheduleNormalizationRecalc({ immediate: false, debounceMs: 0 });
  }

  setClickLBandR(enabled) {
    this.clickLBandR = Boolean(enabled);
    this._applyRoutingAndGains();
    this._persistMix();
    this._scheduleNormalizationRecalc({ immediate: false, debounceMs: 0 });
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
    const prevOffsets = new Map(this.tracks.map((t) => [t, clampTrackOffsetMs(t.offsetMs)]));
    for (const track of this.tracks) {
      track.volume = 1.0;
      track.pan = 0.0;
      track.mute = false;
      track.solo = false;
      track.offsetMs = clampTrackOffsetMs(track.defaultOffsetMs);
    }
    this.clearClipIndicators();
    this._applyRoutingAndGains();
    if (this.isPlaying) {
      for (const track of this.tracks) {
        if (track.offsetMs !== prevOffsets.get(track)) {
          this._resyncTrackSourceLive(track);
        }
      }
    }
    this._persistMix();
    this._scheduleNormalizationRecalc({ immediate: false, debounceMs: 0 });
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

    if (this.ureiGainNode && this.ureiPannerNode) {
      const ureiGainTarget = this.ureiClick.enabled ? this.ureiClick.volume : 0;
      const ureiPanTarget = this.clickLBandR ? -1.0 : 0.0;
      if (immediate) {
        this.ureiGainNode.gain.setValueAtTime(ureiGainTarget, now);
        this.ureiPannerNode.pan.setValueAtTime(ureiPanTarget, now);
      } else {
        this.ureiGainNode.gain.setTargetAtTime(ureiGainTarget, now, RAMP_TC);
        this.ureiPannerNode.pan.setTargetAtTime(ureiPanTarget, now, RAMP_TC);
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

  _readAnalyserMaxPeak(analyser) {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(this._meterBuf);
    let maxPeak = 0;
    for (let i = 0; i < this._meterBuf.length; i += 1) {
      const abs = Math.abs(this._meterBuf[i]);
      if (abs > maxPeak) maxPeak = abs;
    }
    return maxPeak;
  }

  _updateMeterState(state, maxPeak, nowMs) {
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

  _sampleAnalyser(analyser, state, nowMs) {
    if (!analyser || !this.isPlaying) {
      state.peak *= 0.82;
      if (state.peak < 0.002) state.peak = 0;
      if (nowMs > state.holdUntil) {
        state.hold = Math.max(state.peak, state.hold * 0.92);
      }
      return state;
    }
    const maxPeak = this._readAnalyserMaxPeak(analyser);
    return this._updateMeterState(state, maxPeak, nowMs);
  }

  _sampleStereoAnalyser(analyserL, analyserR, state, nowMs) {
    if (!analyserL || !analyserR || !this.isPlaying) {
      return this._sampleAnalyser(null, state, nowMs);
    }
    const maxPeak = Math.max(this._readAnalyserMaxPeak(analyserL), this._readAnalyserMaxPeak(analyserR));
    return this._updateMeterState(state, maxPeak, nowMs);
  }

  /**
   * Computes current post-fader stereo peak & hold levels for each track and Master L/R.
   */
  getMeters() {
    const nowMs = performance.now();
    const tracks = this.tracks.map((t) => ({
      id: t.id,
      ...this._sampleStereoAnalyser(t.analyserL, t.analyserR, t.meter, nowMs)
    }));

    const masterL = this._sampleAnalyser(this.masterAnalyserL, this._masterMeterState.l, nowMs);
    const masterR = this._sampleAnalyser(this.masterAnalyserR, this._masterMeterState.r, nowMs);

    return {
      tracks,
      master: { l: masterL, r: masterR }
    };
  }

  _teardownTracks() {
    if (this._normDebounceTimer) {
      window.clearTimeout(this._normDebounceTimer);
      this._normDebounceTimer = null;
    }
    this._stopActiveSources({ reason: 'restart' });
    for (const track of this.tracks) {
      try {
        track.gainNode.disconnect();
        track.autoGainNode?.disconnect();
        track.meterSplitter?.disconnect();
        track.analyserL?.disconnect();
        track.analyserR?.disconnect();
        track.pannerNode.disconnect();
      } catch {
        // Ignore disconnect errors during cleanup.
      }
      track.gainNode = null;
      track.autoGainNode = null;
      track.meterSplitter = null;
      track.analyserL = null;
      track.analyserR = null;
      track.pannerNode = null;
      track.buffer = null;
    }
    this.tracks = [];
    this.normalizeStats = {
      lufs: -Infinity,
      peakDbfs: -Infinity,
      appliedGainDb: 0,
      limitedByPeak: false,
      activeTrackCount: 0
    };
  }

  /**
   * Stops playback, disconnects and releases all audio nodes & buffers,
   * resets transport & loop state, and suspends the AudioContext.
   */
  async reset() {
    this._playRequestSeq += 1;
    this._teardownTracks();
    this.songTitle = '';
    this.manifestUrl = null;
    this.bandSongId = null;
    this.songId = null;
    this.duration = 0;
    this.bpm = null;
    this.bpmSource = null;
    this.bandSongBpm = null;
    this.bandPresets = [];
    this.activePresetKey = '';
    this.pauseOffset = 0;
    this.baseOffset = 0;
    this.startContextTime = 0;
    this.isPlaying = false;
    this.clickLBandR = false;
    this.masterVolume = 1.0;
    this.loopA = null;
    this.loopB = null;
    this.loopEnabled = false;
    this.markers = [];
    this.selectedMarkerId = null;
    this.selectedRangeEndId = null;
    this.chords = [];
    this.chordTranspose = 0;
    this.aiLyrics = [];
    this.aiLyricsOffset = 0;
    this.clickCues = [];
    this.selectedClickCueId = null;
    this.clickAutoEnabled = false;
    this.ureiClick = { ...DEFAULT_UREI_CONFIG };
    this.clearClipIndicators();

    if (this.ureiGainNode && this.ctx) {
      this.ureiGainNode.gain.setValueAtTime(0, this.ctx.currentTime);
    }
    if (this.ureiAutoGainNode && this.ctx) {
      this.ureiAutoGainNode.gain.setValueAtTime(1.0, this.ctx.currentTime);
    }
    if (this.ureiPannerNode && this.ctx) {
      this.ureiPannerNode.pan.setValueAtTime(0, this.ctx.currentTime);
    }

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
