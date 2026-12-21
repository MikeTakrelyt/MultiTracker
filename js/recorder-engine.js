import { loadRecorderSettings, saveRecorderSettings } from './storage.js?v=20261211f';
import { Mp3Encoder } from './vendor/lamejs.js';

export const CROSSFADE_SEC = 0.02;
const MIN_CLIP_DURATION_SEC = 0.05;
const WORKLET_URL = './js/recorder-worklet.js?v=20261211f';

const NORM_TARGET_RMS = Math.pow(10, -14 / 20);
const NORM_CEILING = Math.pow(10, -1.0 / 20);
const NORM_SOFT_KNEE = 0.75;
const NORM_MAX_GAIN = Math.pow(10, 30 / 20);
const NORM_MIN_SIGNAL_PEAK = 0.0005;
const NORM_GATE_ABS = Math.pow(10, -50 / 20);

function softLimitSample(x, threshold = NORM_SOFT_KNEE, ceiling = NORM_CEILING) {
  const ax = Math.abs(x);
  if (ax <= threshold) return x;
  const headroom = ceiling - threshold;
  const limited = threshold + headroom * Math.tanh((ax - threshold) / headroom);
  return x < 0 ? -limited : limited;
}

export function analyzePcmLoudness(channelGroups) {
  let peak = 0;
  let activeSqSum = 0;
  let activeCount = 0;
  let allSqSum = 0;
  let allCount = 0;

  for (const channels of Array.isArray(channelGroups) ? channelGroups : []) {
    if (!Array.isArray(channels) || !channels[0]?.length) continue;
    const chCount = channels.length;
    const frames = channels[0].length;
    for (let i = 0; i < frames; i += 1) {
      let framePeak = 0;
      let frameSq = 0;
      for (let c = 0; c < chCount; c += 1) {
        const v = channels[c]?.[i] || 0;
        const av = Math.abs(v);
        if (av > framePeak) framePeak = av;
        frameSq += v * v;
      }
      const meanSq = frameSq / chCount;
      if (framePeak > peak) peak = framePeak;
      allSqSum += meanSq;
      allCount += 1;
      if (framePeak >= NORM_GATE_ABS) {
        activeSqSum += meanSq;
        activeCount += 1;
      }
    }
  }

  const fallbackRms = allCount > 0 ? Math.sqrt(allSqSum / allCount) : 0;
  const activeRms = activeCount > 0 ? Math.sqrt(activeSqSum / activeCount) : fallbackRms;
  return { peak, activeRms };
}

export function computeRecorderNormGain(
  channelGroups,
  { targetRms = NORM_TARGET_RMS, ceiling = NORM_CEILING, maxGain = NORM_MAX_GAIN } = {}
) {
  const { peak, activeRms } = analyzePcmLoudness(channelGroups);
  if (peak < NORM_MIN_SIGNAL_PEAK) {
    return { gain: 1, gainDb: 0, peak, activeRms, tooQuiet: true, alreadyNormalized: false };
  }
  const rmsGain = activeRms > 1e-6 ? targetRms / activeRms : ceiling / peak;
  const gain = Math.max(0.25, Math.min(maxGain, rmsGain));
  const gainDb = 20 * Math.log10(gain);
  if (Math.abs(gainDb) < 0.35 && peak <= ceiling + 0.005) {
    return { gain: 1, gainDb: 0, peak, activeRms, tooQuiet: false, alreadyNormalized: true };
  }
  return { gain, gainDb, peak, activeRms, tooQuiet: false, alreadyNormalized: false };
}

export function applyGainAndSoftLimit(channels, gain) {
  return channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i += 1) {
      out[i] = softLimitSample(ch[i] * gain);
    }
    return out;
  });
}

function sliceChannels(channels, startSample, endSample) {
  return channels.map((ch) => ch.slice(startSample, endSample));
}

export function buildPeakEnvelope(channels, buckets = 160) {
  const out = new Float32Array(buckets);
  if (!Array.isArray(channels) || !channels.length || !channels[0]?.length) {
    return out;
  }
  const len = channels[0].length;
  for (let b = 0; b < buckets; b += 1) {
    const start = Math.floor((b / buckets) * len);
    const end = Math.max(start + 1, Math.min(len, Math.floor(((b + 1) / buckets) * len)));
    const step = Math.max(1, Math.floor((end - start) / 32));
    let peak = 0;
    for (const ch of channels) {
      for (let i = start; i < end; i += step) {
        const v = Math.abs(ch[i]);
        if (v > peak) peak = v;
      }
    }
    out[b] = peak;
  }
  return out;
}

/**
 * Inserts `newClip` into an existing clip list without overlaps: trims or splits overlapped
 * existing clips cleanly so every timeline position plays at most one take.
 * @param {Array<object>} existingClips
 * @param {object} newClip
 * @returns {Array<object>}
 */
export function insertClipWithTrim(existingClips, newClip) {
  const inStart = Math.max(0, Number(newClip?.startTime) || 0);
  const inEnd = Math.max(inStart, Number(newClip?.endTime) || 0);
  if (inEnd - inStart < MIN_CLIP_DURATION_SEC) {
    return Array.isArray(existingClips) ? [...existingClips] : [];
  }

  const next = [];
  for (const clip of Array.isArray(existingClips) ? existingClips : []) {
    if (!clip || !Array.isArray(clip.channels) || !clip.channels[0]?.length) continue;
    const cStart = Number(clip.startTime) || 0;
    const cEnd = Number(clip.endTime) || 0;
    const sr = Number(clip.sampleRate) || newClip.sampleRate || 48000;
    const totalFrames = clip.channels[0].length;

    // Completely outside new clip -> keep unchanged
    if (cEnd <= inStart || cStart >= inEnd) {
      next.push(clip);
      continue;
    }

    // Left surviving fragment before newClip.startTime
    if (cStart < inStart && inStart - cStart >= MIN_CLIP_DURATION_SEC) {
      const keepFrames = Math.min(totalFrames, Math.max(1, Math.round((inStart - cStart) * sr)));
      const leftCh = sliceChannels(clip.channels, 0, keepFrames);
      next.push({
        ...clip,
        id: `${clip.id}-L`,
        startTime: cStart,
        endTime: Math.round((cStart + keepFrames / sr) * 1000) / 1000,
        channels: leftCh,
        peaks: buildPeakEnvelope(leftCh),
        buffer: null
      });
    }

    // Right surviving fragment after newClip.endTime
    if (cEnd > inEnd && cEnd - inEnd >= MIN_CLIP_DURATION_SEC) {
      const cutFrames = Math.min(totalFrames, Math.max(0, Math.round((inEnd - cStart) * sr)));
      if (totalFrames - cutFrames > Math.round(MIN_CLIP_DURATION_SEC * sr)) {
        const rightCh = sliceChannels(clip.channels, cutFrames, totalFrames);
        next.push({
          ...clip,
          id: `${clip.id}-R`,
          startTime: Math.round((cStart + cutFrames / sr) * 1000) / 1000,
          endTime: cEnd,
          channels: rightCh,
          peaks: buildPeakEnvelope(rightCh),
          buffer: null
        });
      }
    }
  }

  const preparedNew = {
    ...newClip,
    startTime: Math.round(inStart * 1000) / 1000,
    endTime: Math.round(inEnd * 1000) / 1000,
    peaks: newClip.peaks || buildPeakEnvelope(newClip.channels),
    muted: Boolean(newClip.muted)
  };
  next.push(preparedNew);
  next.sort((a, b) => a.startTime - b.startTime);
  return next;
}

/**
 * Renders non-muted clips onto a full song-length PCM timeline starting at `00:00.0`,
 * applying equal-power fade-ins/fade-outs at clip boundaries and optional `-1.0 dBFS` peak normalization.
 * @param {Array<object>} clips
 * @param {{ totalDuration: number, sampleRate: number, channels?: number, crossfadeSec?: number, normalizePeak?: boolean }} options
 * @returns {{ channels: Array<Float32Array>, sampleRate: number, totalSamples: number, peak: number }}
 */
export function renderClipsToPcm(
  clips,
  { totalDuration, sampleRate, channels = 1, crossfadeSec = CROSSFADE_SEC, normalizePeak = false } = {}
) {
  const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
  const outChCount = channels === 2 ? 2 : 1;
  const maxClipEnd = (Array.isArray(clips) ? clips : []).reduce(
    (max, c) => Math.max(max, Number(c?.endTime) || 0),
    0
  );
  const dur = Math.max(0.1, Number(totalDuration) || maxClipEnd || 1);
  const totalSamples = Math.max(1, Math.ceil(dur * sr));
  const out = Array.from({ length: outChCount }, () => new Float32Array(totalSamples));

  for (const clip of Array.isArray(clips) ? clips : []) {
    if (!clip || clip.muted || !Array.isArray(clip.channels) || !clip.channels[0]?.length) continue;

    const startSample = Math.max(0, Math.round((Number(clip.startTime) || 0) * sr));
    if (startSample >= totalSamples) continue;

    const clipLen = clip.channels[0].length;
    const writeFrames = Math.min(clipLen, totalSamples - startSample);
    if (writeFrames <= 0) continue;

    const fadeFrames = Math.min(
      Math.floor(writeFrames / 2),
      Math.max(0, Math.round((Number(crossfadeSec) || 0) * sr))
    );

    const srcL = clip.channels[0];
    const srcR = clip.channels[1] || srcL;

    for (let i = 0; i < writeFrames; i += 1) {
      let env = 1.0;
      if (fadeFrames > 0) {
        if (i < fadeFrames) {
          env *= Math.sin(((i + 0.5) / fadeFrames) * Math.PI * 0.5);
        }
        const rem = writeFrames - 1 - i;
        if (rem < fadeFrames) {
          env *= Math.sin(((rem + 0.5) / fadeFrames) * Math.PI * 0.5);
        }
      }

      if (outChCount === 1) {
        const mono = clip.channels.length > 1 ? 0.5 * (srcL[i] + srcR[i]) : srcL[i];
        out[0][startSample + i] += mono * env;
      } else {
        out[0][startSample + i] += srcL[i] * env;
        out[1][startSample + i] += srcR[i] * env;
      }
    }
  }

  let peak = 0;
  for (const ch of out) {
    for (let i = 0; i < ch.length; i += 1) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }

  if (normalizePeak) {
    const { gain, tooQuiet, alreadyNormalized } = computeRecorderNormGain([out]);
    if (!tooQuiet && (!alreadyNormalized || peak > NORM_CEILING)) {
      let limitedPeak = 0;
      for (const ch of out) {
        for (let i = 0; i < ch.length; i += 1) {
          const v = softLimitSample(ch[i] * gain);
          ch[i] = v;
          const a = Math.abs(v);
          if (a > limitedPeak) limitedPeak = a;
        }
      }
      peak = limitedPeak;
    }
  } else if (peak > 0.995) {
    const scale = 0.99 / peak;
    for (const ch of out) {
      for (let i = 0; i < ch.length; i += 1) {
        ch[i] *= scale;
      }
    }
    peak *= scale;
  }

  return { channels: out, sampleRate: sr, totalSamples, peak };
}

/**
 * Encodes mono or stereo Float32Array PCM buffers to a standard 16-bit PCM WAV byte array.
 * @param {Array<Float32Array>} channelData
 * @param {number} sampleRate
 * @returns {Uint8Array}
 */
export function encodePcmToWavBytes(channelData, sampleRate) {
  const channels = Array.isArray(channelData) && channelData.length === 2 ? 2 : 1;
  const frames = channelData[0]?.length || 0;
  const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
  const dataBytes = frames * channels * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  if (channels === 1) {
    const ch0 = channelData[0];
    for (let i = 0; i < frames; i += 1) {
      const s = Math.max(-1, Math.min(1, ch0[i]));
      view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      pos += 2;
    }
  } else {
    const chL = channelData[0];
    const chR = channelData[1];
    for (let i = 0; i < frames; i += 1) {
      const sL = Math.max(-1, Math.min(1, chL[i]));
      const sR = Math.max(-1, Math.min(1, chR[i]));
      view.setInt16(pos, sL < 0 ? sL * 0x8000 : sL * 0x7fff, true);
      view.setInt16(pos + 2, sR < 0 ? sR * 0x8000 : sR * 0x7fff, true);
      pos += 4;
    }
  }

  return new Uint8Array(buf);
}

export function encodePcmToWavBlob(channelData, sampleRate) {
  return new Blob([encodePcmToWavBytes(channelData, sampleRate)], { type: 'audio/wav' });
}

function floatToInt16Array(floatArr) {
  const out = new Int16Array(floatArr.length);
  for (let i = 0; i < floatArr.length; i += 1) {
    const s = Math.max(-1, Math.min(1, floatArr[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/**
 * Encodes mono or stereo Float32Array PCM buffers to a compact MP3 Uint8Array (default 192 kbps).
 * @param {Array<Float32Array>} channelData
 * @param {number} sampleRate
 * @param {{ kbps?: number }} [options]
 * @returns {Uint8Array}
 */
export function encodePcmToMp3Bytes(channelData, sampleRate, { kbps = 192 } = {}) {
  const channels = Array.isArray(channelData) && channelData.length === 2 ? 2 : 1;
  const sr = Math.max(8000, Math.round(Number(sampleRate) || 44100));
  const encoder = new Mp3Encoder(channels, sr, kbps);
  const blockSize = 1152;
  const chunks = [];
  let totalBytes = 0;

  const left16 = floatToInt16Array(channelData[0]);
  const right16 = channels === 2 ? floatToInt16Array(channelData[1]) : null;

  for (let i = 0; i < left16.length; i += blockSize) {
    const lSlice = left16.subarray(i, i + blockSize);
    const mp3buf = right16
      ? encoder.encodeBuffer(lSlice, right16.subarray(i, i + blockSize))
      : encoder.encodeBuffer(lSlice);
    if (mp3buf?.length) {
      chunks.push(mp3buf);
      totalBytes += mp3buf.length;
    }
  }

  const endBuf = encoder.flush();
  if (endBuf?.length) {
    chunks.push(endBuf);
    totalBytes += endBuf.length;
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function encodePcmToMp3Blob(channelData, sampleRate, options = {}) {
  return new Blob([encodePcmToMp3Bytes(channelData, sampleRate, options)], { type: 'audio/mpeg' });
}

const HARMONIC_CLICK_REGEX = /\b(click|klick|metronom|cue|count)\b/i;
const HARMONIC_DRUM_REGEX =
  /\b(drum|drums|schlagzeug|perc|percussion|kick|bd|bassdrum|snare|sd|hihat|hi-hat|hh|tom|toms|cymbal|overhead|oh|room|clap|shaker|tambourine|loop|sfx|fx|crowd|applause)\b/i;
const HARMONIC_VOCAL_REGEX =
  /\b(voc|vox|vocal|vocals|gesang|stimme|hauptstimme|lead\s*vox|backing\s*vox|bgv|choir|chor|sing|singer)\b/i;

/**
 * Returns a mixing weight for harmonic chord analysis:
 * attenuates drums/percussion/SFX so bass, guitar, keys, and vocals stand out clearly.
 * @param {string} trackName
 * @returns {number}
 */
export function getHarmonicFocusTrackGain(trackName) {
  const clean = String(trackName || '')
    .replace(/[_\-.]+/g, ' ')
    .trim();
  if (!clean) return 1.0;
  if (HARMONIC_CLICK_REGEX.test(clean)) return 0;
  if (HARMONIC_DRUM_REGEX.test(clean)) return 0.25;
  if (HARMONIC_VOCAL_REGEX.test(clean)) return 0.75;
  return 1.0;
}

/**
 * Downmixes non-click AudioEngine tracks (or a selected slice) into a mono MP3 Blob
 * suitable for high-accuracy AI harmony/chord analysis uploads.
 * @param {Array<{ name?: string, isClick?: boolean, offsetMs?: number, buffer: AudioBuffer | { sampleRate: number, length: number, numberOfChannels: number, getChannelData: (ch: number) => Float32Array } }>} tracks
 * @param {number} duration
 * @param {{ targetSampleRate?: number, kbps?: number, startSec?: number, endSec?: number|null, harmonicFocus?: boolean }} [options]
 * @returns {Blob}
 */
export function renderBackingDownmixMp3Blob(
  tracks,
  duration = 0,
  {
    targetSampleRate = 44100,
    kbps = 96,
    startSec = 0,
    endSec = null,
    harmonicFocus = true
  } = {}
) {
  const valid = (Array.isArray(tracks) ? tracks : []).filter(
    (t) => t && t.buffer && t.buffer.length > 0 && typeof t.buffer.getChannelData === 'function'
  );
  const nonClick = valid.filter((t) => !t.isClick);
  const usable = nonClick.length ? nonClick : valid;
  if (!usable.length) {
    throw new Error('Keine Audio-Spuren für den Backing-Mix vorhanden.');
  }

  let gains = usable.map((t) => (harmonicFocus ? getHarmonicFocusTrackGain(t.name) : 1.0));
  if (harmonicFocus && gains.every((g) => g <= 0.25)) {
    gains = usable.map(() => 1.0);
  }

  const maxTrackDur = usable.reduce((max, t) => {
    const sr = Number(t.buffer.sampleRate) || 48000;
    return Math.max(max, t.buffer.length / sr);
  }, 0);
  const totalDur = Math.max(0.5, Number(duration) || maxTrackDur || 1);
  const safeStart = Math.max(0, Math.min(totalDur - 0.25, Number(startSec) || 0));
  const safeEnd =
    endSec !== null && Number.isFinite(Number(endSec)) && Number(endSec) > safeStart + 0.25
      ? Math.min(totalDur, Number(endSec))
      : totalDur;
  const clipDur = Math.max(0.25, safeEnd - safeStart);

  const outSr = Math.max(8000, Math.round(Number(targetSampleRate) || 44100));
  const outLen = Math.max(1, Math.ceil(clipDur * outSr));
  const mono = new Float32Array(outLen);

  for (let tIdx = 0; tIdx < usable.length; tIdx += 1) {
    const gain = gains[tIdx];
    if (gain <= 0) continue;
    const track = usable[tIdx];
    const buf = track.buffer;
    const srcSr = Number(buf.sampleRate) || outSr;
    const srcLen = buf.length;
    const chCount = Math.max(1, buf.numberOfChannels || 1);
    const ch0 = buf.getChannelData(0);
    const ch1 = chCount > 1 ? buf.getChannelData(1) : null;
    const offsetSec = (Number(track.offsetMs) || 0) / 1000;

    for (let i = 0; i < outLen; i += 1) {
      const songTime = safeStart + i / outSr;
      const srcPos = (songTime - offsetSec) * srcSr;
      if (srcPos < 0 || srcPos >= srcLen - 1) continue;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const s0 = ch1 ? 0.5 * (ch0[idx] + ch1[idx]) : ch0[idx];
      const s1 = ch1 ? 0.5 * (ch0[idx + 1] + ch1[idx + 1]) : ch0[idx + 1];
      mono[i] += (s0 + (s1 - s0) * frac) * gain;
    }
  }

  let peak = 0;
  for (let i = 0; i < outLen; i += 1) {
    const a = Math.abs(mono[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.0001) {
    const scale = 0.9 / peak;
    for (let i = 0; i < outLen; i += 1) {
      mono[i] *= scale;
    }
  }

  return encodePcmToMp3Blob([mono], outSr, { kbps });
}

/**
 * Measures the roundtrip encode+decode filterbank delay (in ms) introduced by LAME MP3
 * encoding + browser decodeAudioData without a Xing/LAME trim header.
 * Returns a positive integer ms (0..120) or 0 if unavailable.
 */
export async function measureMp3RoundtripDelayMs(ctx, sampleRate = 48000, { kbps = 192 } = {}) {
  if (!ctx || typeof ctx.decodeAudioData !== 'function') return 0;
  try {
    const sr = Math.max(8000, Math.round(Number(sampleRate) || ctx.sampleRate || 48000));
    const totalSamples = Math.round(0.15 * sr);
    const impulseIdx = Math.round(0.05 * sr);
    const mono = new Float32Array(totalSamples);
    mono[impulseIdx] = 1.0;

    const mp3Bytes = encodePcmToMp3Bytes([mono], sr, { kbps });
    const copyBuf = mp3Bytes.buffer.slice(mp3Bytes.byteOffset, mp3Bytes.byteOffset + mp3Bytes.byteLength);
    const decoded = await ctx.decodeAudioData(copyBuf);
    const ch = decoded.getChannelData(0);

    let peakIdx = 0;
    let peakVal = 0;
    for (let i = 0; i < ch.length; i += 1) {
      const av = Math.abs(ch[i]);
      if (av > peakVal) {
        peakVal = av;
        peakIdx = i;
      }
    }
    if (peakVal < 0.05) return 0;

    const delaySec = peakIdx / decoded.sampleRate - impulseIdx / sr;
    const delayMs = Math.round(delaySec * 1000);
    return delayMs >= 0 && delayMs <= 120 ? delayMs : 0;
  } catch {
    return 0;
  }
}

/**
 * Manages live audio capture (zero browser software monitoring), pre-roll countdown,
 * auto-punch-out, non-destructive clip timeline with 20 ms crossfades, undo stack,
 * synchronized draft playback alongside `AudioEngine`, and final MP3/WAV export.
 */
export class RecorderEngine extends EventTarget {
  /**
   * @param {import('./audio-engine.js').AudioEngine} engine
   */
  constructor(engine) {
    super();
    this.engine = engine;
    this.config = loadRecorderSettings();

    this.clips = [];
    this.undoStack = [];
    this.devices = [];

    this.isOpen = false;
    this.state = 'idle'; // 'idle' | 'preroll' | 'recording'
    this.inputReady = false;
    this.inputError = '';
    this.inputPeak = 0;
    this.inputClipped = false;
    this.prerollRemainingSec = 0;
    this.punchInSec = 0;
    this.punchOutSec = null;
    this.liveRecEndSec = 0;

    this._stream = null;
    this._mediaSource = null;
    this._captureNode = null;
    this._silentSink = null;
    this._workletLoadedCtx = null;

    this.playbackGain = null;
    this._activeClipSources = [];

    this._capturedChunks = [];
    this._recMeta = null;
    this._recRaf = null;
    this._leadTimer = null;
    this._startingRecording = false;
    this._stoppingPromise = null;

    this._bindEngineSync();
  }

  _bindEngineSync() {
    this.engine.addEventListener('playbackstart', (e) => {
      const { startWhen, startOffset } = e.detail || {};
      this._scheduleDraftClipsFrom(startWhen, startOffset);
    });
    this.engine.addEventListener('playbackloop', (e) => {
      const { when, loopA } = e.detail || {};
      this._scheduleDraftClipsFrom(when, loopA, { keepActiveBefore: when });
    });
    this.engine.addEventListener('playbackstop', (e) => {
      this._stopDraftClipSources();
      if (e?.detail?.reason === 'restart' || this._startingRecording) return;
      if (this.state === 'preroll' || this.state === 'recording') {
        void this.stopRecording({ fromEngineStop: true });
      }
    });
    this.engine.addEventListener('ended', () => {
      this._stopDraftClipSources();
      if (this.state === 'preroll' || this.state === 'recording') {
        void this.stopRecording({ fromEngineStop: true, exactEndSec: this.engine.duration });
      }
    });
    this.engine.addEventListener('tracksloaded', () => {
      this.clearAllClips({ recordUndo: false });
    });
    this.engine.addEventListener('reset', () => {
      this.disarmInput();
      this.clearAllClips({ recordUndo: false });
    });
  }

  _emitChange() {
    this.dispatchEvent(new CustomEvent('change'));
  }

  _emitProgress() {
    this.dispatchEvent(new CustomEvent('progress'));
  }

  _ensurePlaybackGain() {
    if (!this.engine.ctx || !this.engine.masterGain) return null;
    if (!this.playbackGain || this.playbackGain.context !== this.engine.ctx) {
      this.playbackGain = this.engine.ctx.createGain();
      this.playbackGain.gain.value = this.config.monitorVolume ?? 1.0;
      this.playbackGain.connect(this.engine.masterGain);
    }
    return this.playbackGain;
  }

  _ensureClipBuffer(clip) {
    if (clip.buffer || !this.engine.ctx || !clip.channels?.length) return clip.buffer;
    const frames = clip.channels[0].length;
    const chCount = clip.channels.length;
    const buf = this.engine.ctx.createBuffer(chCount, frames, clip.sampleRate || this.engine.ctx.sampleRate);
    for (let ch = 0; ch < chCount; ch += 1) {
      buf.copyToChannel(clip.channels[ch], ch);
    }
    clip.buffer = buf;
    return buf;
  }

  _stopDraftClipSources() {
    for (const item of this._activeClipSources) {
      try {
        item.source.stop();
      } catch {
        // Ignore stopped source errors.
      }
      try {
        item.source.disconnect();
        item.envGain.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    this._activeClipSources = [];
  }

  _scheduleDraftClipsFrom(startWhen, songStartOffset, { keepActiveBefore = null } = {}) {
    if (!this.engine.ctx || !this.clips.length) return;
    if (keepActiveBefore === null) {
      this._stopDraftClipSources();
    }
    const masterMonitor = this._ensurePlaybackGain();
    if (!masterMonitor) return;

    const maxPlayEnd =
      this.state !== 'idle' && this._recMeta ? this._recMeta.punchInSec : null;

    for (const clip of this.clips) {
      if (clip.muted) continue;
      if (clip.endTime <= songStartOffset + 0.005) continue;
      if (maxPlayEnd !== null && clip.startTime >= maxPlayEnd - 0.005) continue;

      const buf = this._ensureClipBuffer(clip);
      if (!buf) continue;

      const offsetInClip = Math.max(0, songStartOffset - clip.startTime);
      const when = startWhen + Math.max(0, clip.startTime - songStartOffset);
      const remainingClip = Math.max(0, buf.duration - offsetInClip);
      const cappedDur =
        maxPlayEnd !== null
          ? Math.max(0, Math.min(remainingClip, maxPlayEnd - Math.max(songStartOffset, clip.startTime)))
          : remainingClip;

      if (cappedDur <= 0.005) continue;

      const envGain = this.engine.ctx.createGain();
      const fadeIn = Math.min(CROSSFADE_SEC, cappedDur * 0.45);
      const fadeOut = Math.min(CROSSFADE_SEC, cappedDur * 0.45);

      if (offsetInClip < 0.002 && fadeIn > 0.002) {
        envGain.gain.setValueAtTime(0, when);
        envGain.gain.linearRampToValueAtTime(1.0, when + fadeIn);
      } else {
        envGain.gain.setValueAtTime(1.0, when);
      }
      if (fadeOut > 0.002 && cappedDur > fadeOut) {
        envGain.gain.setValueAtTime(1.0, when + cappedDur - fadeOut);
        envGain.gain.linearRampToValueAtTime(0, when + cappedDur);
      }

      const source = this.engine.ctx.createBufferSource();
      source.buffer = buf;
      source.connect(envGain);
      envGain.connect(masterMonitor);
      source.start(when, offsetInClip, cappedDur);

      this._activeClipSources.push({ source, envGain });
    }
  }

  async refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      this.devices = list.filter((d) => d.kind === 'audioinput');
    } catch {
      this.devices = [];
    }
    return this.devices;
  }

  /**
   * Opens microphone / audio-interface input for live metering & sample-accurate PCM capture.
   * Deliberately connects the capture node ONLY to a zero-gain sink so there is zero software monitoring.
   */
  async armInput() {
    this.inputError = '';
    if (!navigator.mediaDevices?.getUserMedia) {
      this.inputError = 'Dieser Browser unterstützt keine Audio-Aufnahme (getUserMedia fehlt).';
      this.inputReady = false;
      this._emitChange();
      return false;
    }

    try {
      const ctx = await this.engine.ensureContext();
      this._ensurePlaybackGain();

      if (this._stream) {
        this._teardownInputNodes();
      }

      const constraints = {
        audio: {
          channelCount: this.config.channels === 2 ? { ideal: 2 } : { ideal: 1 },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      };
      if (this.config.deviceId) {
        constraints.audio.deviceId = { ideal: this.config.deviceId };
      }

      this._stream = await navigator.mediaDevices.getUserMedia(constraints);
      await this.refreshDevices();

      const track = this._stream.getAudioTracks()[0];
      const usedDeviceId = track?.getSettings?.()?.deviceId;
      if (usedDeviceId && !this.config.deviceId) {
        this.config = { ...this.config, deviceId: usedDeviceId };
        saveRecorderSettings(this.config);
      }

      this._mediaSource = ctx.createMediaStreamSource(this._stream);
      this._silentSink = ctx.createGain();
      this._silentSink.gain.value = 0;
      this._silentSink.connect(ctx.destination);

      if (ctx.audioWorklet) {
        if (this._workletLoadedCtx !== ctx) {
          await ctx.audioWorklet.addModule(WORKLET_URL);
          this._workletLoadedCtx = ctx;
        }
        const worklet = new AudioWorkletNode(ctx, 'multitracker-capture-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 2
        });
        worklet.port.onmessage = (evt) => this._handleCaptureMessage(evt.data);
        this._mediaSource.connect(worklet);
        worklet.connect(this._silentSink);
        this._captureNode = worklet;
      } else {
        const sp = ctx.createScriptProcessor(2048, 2, 1);
        sp.onaudioprocess = (evt) => {
          const inL = evt.inputBuffer.getChannelData(0);
          const inR = evt.inputBuffer.numberOfChannels > 1 ? evt.inputBuffer.getChannelData(1) : inL;
          let peak = 0;
          for (let i = 0; i < inL.length; i += 1) {
            const p = Math.max(Math.abs(inL[i]), Math.abs(inR[i]));
            if (p > peak) peak = p;
          }
          this._handleCaptureMessage({ type: 'meter', peak });
          if (this._recMeta?.active) {
            const ch = this._recMeta.channels === 2
              ? [new Float32Array(inL), new Float32Array(inR)]
              : [new Float32Array(inL)];
            this._handleCaptureMessage({
              type: 'chunk',
              channels: ch,
              frameCount: inL.length,
              contextTime: ctx.currentTime
            });
          }
        };
        this._mediaSource.connect(sp);
        sp.connect(this._silentSink);
        this._captureNode = sp;
      }

      this.inputReady = true;
      this._emitChange();
      return true;
    } catch (err) {
      this.inputReady = false;
      this.inputError =
        err?.name === 'NotAllowedError'
          ? 'Mikrofon-/Audio-Interface-Zugriff wurde im Browser blockiert.'
          : err?.message || 'Audio-Eingang konnte nicht geöffnet werden.';
      this._emitChange();
      return false;
    }
  }

  _teardownInputNodes() {
    try {
      this._mediaSource?.disconnect();
      if (this._captureNode) {
        if (this._captureNode.port) {
          this._captureNode.port.onmessage = null;
        }
        this._captureNode.onaudioprocess = null;
        this._captureNode.disconnect();
      }
      this._silentSink?.disconnect();
    } catch {
      // Ignore cleanup errors.
    }
    this._mediaSource = null;
    this._captureNode = null;
    this._silentSink = null;

    if (this._stream) {
      for (const t of this._stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
      this._stream = null;
    }
  }

  disarmInput() {
    if (this.state !== 'idle') {
      void this.stopRecording({ fromEngineStop: true });
    }
    this._teardownInputNodes();
    this.inputReady = false;
    this.inputPeak = 0;
    this.inputClipped = false;
    this._emitChange();
  }

  _handleCaptureMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'meter') {
      this.inputPeak = Number(msg.peak) || 0;
      if (this.inputPeak >= 0.99) {
        this.inputClipped = true;
      }
      this.dispatchEvent(new CustomEvent('meter', {
        detail: { peak: this.inputPeak, clipped: this.inputClipped }
      }));
      return;
    }

    if (msg.type === 'chunk' && this._recMeta) {
      this._capturedChunks.push(msg);
      return;
    }

    if (msg.type === 'stopped' && this._recMeta?.stopResolve) {
      this._recMeta.stopResolve();
    }
  }

  clearInputClip() {
    this.inputClipped = false;
    this.dispatchEvent(new CustomEvent('meter', { detail: { peak: this.inputPeak, clipped: false } }));
  }

  getPunchRange() {
    if (this.config.autoPunchOut && this.engine.isLoopActive()) {
      return { punchIn: this.engine.loopA, punchOut: this.engine.loopB, source: 'loop' };
    }
    const sel = this.config.autoPunchOut ? this.engine.getSelectedSection?.() : null;
    if (sel && Number.isFinite(sel.start) && Number.isFinite(sel.end) && sel.end > sel.start + 0.1) {
      return { punchIn: sel.start, punchOut: sel.end, source: 'section' };
    }
    return { punchIn: this.engine.getCurrentTime(), punchOut: null, source: 'playhead' };
  }

  _clearLeadCountdown() {
    if (!this._leadTimer) return;
    if (this._leadTimer.kind === 'raf' && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._leadTimer.id);
    } else if (this._leadTimer.kind === 'timeout') {
      globalThis.clearTimeout(this._leadTimer.id);
    }
    this._leadTimer = null;
  }

  _clearRecMonitorLoop() {
    if (!this._recRaf) return;
    if (this._recRaf.kind === 'raf' && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._recRaf.id);
    } else if (this._recRaf.kind === 'timeout') {
      globalThis.clearTimeout(this._recRaf.id);
    }
    this._recRaf = null;
  }

  _startLeadCountdown(leadWaitSec, playStart) {
    this._clearLeadCountdown();
    const nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const endMs = nowFn() + leadWaitSec * 1000;
    const playPreRollSec = Math.max(0, this.punchInSec - playStart);

    const step = () => {
      if (this.state === 'idle' || !this._recMeta?.active || !this._recMeta.inLeadCountdown) {
        this._leadTimer = null;
        return;
      }
      const remLeadSec = Math.max(0, (endMs - nowFn()) / 1000);
      this.prerollRemainingSec = remLeadSec + playPreRollSec;
      this._emitProgress();

      if (remLeadSec <= 0.005) {
        this._leadTimer = null;
        this._recMeta.inLeadCountdown = false;
        void this._beginPlaybackCapture(playStart);
        return;
      }

      if (typeof globalThis.requestAnimationFrame === 'function') {
        this._leadTimer = { kind: 'raf', id: globalThis.requestAnimationFrame(step) };
      } else {
        this._leadTimer = { kind: 'timeout', id: globalThis.setTimeout(step, 16) };
      }
    };

    if (typeof globalThis.requestAnimationFrame === 'function') {
      this._leadTimer = { kind: 'raf', id: globalThis.requestAnimationFrame(step) };
    } else {
      this._leadTimer = { kind: 'timeout', id: globalThis.setTimeout(step, 16) };
    }
  }

  async _beginPlaybackCapture(playStart) {
    if (!this._recMeta || !this._recMeta.active) return;
    const ctx = this.engine.ctx;
    const onStartOnce = (evt) => {
      if (this._recMeta) {
        this._recMeta.startWhen = evt.detail?.startWhen ?? ctx.currentTime + 0.03;
      }
    };

    this._startingRecording = true;
    try {
      this.engine.addEventListener('playbackstart', onStartOnce, { once: true });
      if (this._captureNode?.port) {
        this._captureNode.port.postMessage({ type: 'start', channels: this._recMeta.channels });
      }
      await this.engine.play(playStart, { ignoreLoop: true });
      if (!this._recMeta || !this._recMeta.active) {
        this.engine.removeEventListener('playbackstart', onStartOnce);
        return;
      }
      if (this._recMeta.startWhen === null) {
        this._recMeta.startWhen = this.engine.startContextTime || ctx.currentTime;
      }
    } finally {
      this._startingRecording = false;
    }

    this._startRecMonitorLoop();
    this._emitChange();
  }

  async startRecording() {
    if (this.state !== 'idle' || !this.engine.tracks.length) return false;
    if (!this.inputReady) {
      const ok = await this.armInput();
      if (!ok) return false;
    }

    const { punchIn, punchOut } = this.getPunchRange();
    if (punchIn >= this.engine.duration - 0.1) {
      this.inputError = 'Playhead steht am Song-Ende – bitte weiter vorn starten.';
      this._emitChange();
      return false;
    }

    const preRoll = Math.max(0, Number(this.config.preRollSec) || 0);
    const playStart = Math.max(0, punchIn - preRoll);
    const leadWaitSec = Math.max(0, preRoll - punchIn);
    const ctx = this.engine.ctx;

    this._capturedChunks = [];
    this.punchInSec = punchIn;
    this.punchOutSec = punchOut;
    this.liveRecEndSec = punchIn;
    this.prerollRemainingSec = preRoll;
    this.state = preRoll > 0.05 ? 'preroll' : 'recording';

    this._recMeta = {
      active: true,
      inLeadCountdown: leadWaitSec > 0.05,
      channels: this.config.channels === 2 ? 2 : 1,
      sampleRate: ctx.sampleRate,
      punchInSec: punchIn,
      punchOutSec: punchOut,
      playStartSongOffset: playStart,
      startWhen: null,
      stopResolve: null
    };

    if (leadWaitSec > 0.05) {
      if (this.engine.isPlaying) {
        this._startingRecording = true;
        try {
          this.engine.pause();
        } finally {
          this._startingRecording = false;
        }
      }
      this._emitChange();
      this._startLeadCountdown(leadWaitSec, playStart);
      return true;
    }

    await this._beginPlaybackCapture(playStart);
    return true;
  }

  _startRecMonitorLoop() {
    this._clearRecMonitorLoop();
    const tick = () => {
      if (this.state === 'idle' || !this._recMeta) return;
      const prevState = this.state;
      const pos = this.engine.getCurrentTime();

      if (pos < this.punchInSec - 0.01) {
        this.state = 'preroll';
        this.prerollRemainingSec = Math.max(0, this.punchInSec - pos);
      } else {
        this.state = 'recording';
        this.prerollRemainingSec = 0;
        this.liveRecEndSec = pos;
      }

      if (this.punchOutSec !== null && pos >= this.punchOutSec) {
        void this.stopRecording({ exactEndSec: this.punchOutSec });
        return;
      }
      if (!this.engine.isPlaying && this.state !== 'idle') {
        void this.stopRecording({ fromEngineStop: true });
        return;
      }

      if (this.state !== prevState) {
        this._emitChange();
      } else {
        this._emitProgress();
      }

      if (typeof globalThis.requestAnimationFrame === 'function') {
        this._recRaf = { kind: 'raf', id: globalThis.requestAnimationFrame(tick) };
      } else {
        this._recRaf = { kind: 'timeout', id: globalThis.setTimeout(tick, 16) };
      }
    };

    if (typeof globalThis.requestAnimationFrame === 'function') {
      this._recRaf = { kind: 'raf', id: globalThis.requestAnimationFrame(tick) };
    } else {
      this._recRaf = { kind: 'timeout', id: globalThis.setTimeout(tick, 16) };
    }
  }

  async stopRecording({ fromEngineStop = false, exactEndSec = null } = {}) {
    if (this._stoppingPromise) return this._stoppingPromise;
    if (this.state === 'idle' || !this._recMeta) return null;

    this._stoppingPromise = (async () => {
      this._clearLeadCountdown();
      this._clearRecMonitorLoop();

      const meta = this._recMeta;
      meta.active = false;

      if (meta.inLeadCountdown) {
        this._capturedChunks = [];
        this._recMeta = null;
        this.state = 'idle';
        this.prerollRemainingSec = 0;
        this._emitChange();
        return null;
      }

      const rawEndPos =
        exactEndSec !== null
          ? exactEndSec
          : this.engine.isPlaying
            ? this.engine.getCurrentTime()
            : Math.max(this.engine.getCurrentTime(), this.liveRecEndSec);
      const endPos = Math.min(this.engine.duration, rawEndPos);

      if (this._captureNode?.port) {
        await new Promise((resolve) => {
          const timer = globalThis.setTimeout(resolve, 120);
          meta.stopResolve = () => {
            globalThis.clearTimeout(timer);
            resolve();
          };
          this._captureNode.port.postMessage({ type: 'stop' });
        });
      }

      if (!fromEngineStop && this.engine.isPlaying) {
        this.engine.pause();
      }

      const chunks = this._capturedChunks;
      this._capturedChunks = [];
      this._recMeta = null;
      this.state = 'idle';
      this.prerollRemainingSec = 0;

      if (endPos - meta.punchInSec < MIN_CLIP_DURATION_SEC || !chunks.length || meta.startWhen === null) {
        this.engine.seek(meta.punchInSec);
        this._emitChange();
        return null;
      }

      const ctx = this.engine.ctx;
      const browserLatency =
        (Number.isFinite(ctx?.baseLatency) ? ctx.baseLatency : 0) +
        (Number.isFinite(ctx?.outputLatency) ? ctx.outputLatency : 0);
      const userOffsetSec = (Number(this.config.latencyOffsetMs) || 0) / 1000;
      const totalLatencySec = browserLatency + userOffsetSec;

      const sr = meta.sampleRate;
      const targetFrames = Math.max(1, Math.round((endPos - meta.punchInSec) * sr));
      const chCount = meta.channels === 2 ? 2 : 1;
      const outChannels = Array.from({ length: chCount }, () => new Float32Array(targetFrames));
      let wroteAny = false;

      for (const chunk of chunks) {
        const chunkSongStart =
          meta.playStartSongOffset + (chunk.contextTime - meta.startWhen) - totalLatencySec;
        const firstDestIdx = Math.round((chunkSongStart - meta.punchInSec) * sr);
        const frames = chunk.frameCount || chunk.channels?.[0]?.length || 0;

        for (let i = 0; i < frames; i += 1) {
          const destIdx = firstDestIdx + i;
          if (destIdx < 0 || destIdx >= targetFrames) continue;
          wroteAny = true;
          for (let ch = 0; ch < chCount; ch += 1) {
            const srcArr = chunk.channels[ch] || chunk.channels[0];
            outChannels[ch][destIdx] = srcArr[i];
          }
        }
      }

      if (!wroteAny) {
        this.engine.seek(meta.punchInSec);
        this._emitChange();
        return null;
      }

      const newClip = {
        id: `rec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        startTime: Math.round(meta.punchInSec * 1000) / 1000,
        endTime: Math.round((meta.punchInSec + targetFrames / sr) * 1000) / 1000,
        sampleRate: sr,
        channels: outChannels,
        peaks: buildPeakEnvelope(outChannels),
        muted: false,
        buffer: null
      };
      this._ensureClipBuffer(newClip);

      this.undoStack.push(this.clips);
      if (this.undoStack.length > 25) this.undoStack.shift();
      this.clips = insertClipWithTrim(this.clips, newClip);

      this.engine.seek(newClip.endTime);
      this._emitChange();
      return newClip;
    })();

    try {
      return await this._stoppingPromise;
    } finally {
      this._stoppingPromise = null;
    }
  }

  toggleClipMute(clipId) {
    const clip = this.clips.find((c) => c.id === clipId);
    if (!clip) return;
    clip.muted = !clip.muted;
    if (this.engine.isPlaying) {
      this._scheduleDraftClipsFrom(this.engine.ctx.currentTime, this.engine.getCurrentTime());
    }
    this._emitChange();
  }

  deleteClip(clipId) {
    const idx = this.clips.findIndex((c) => c.id === clipId);
    if (idx === -1) return;
    this.undoStack.push(this.clips);
    if (this.undoStack.length > 25) this.undoStack.shift();
    this.clips = this.clips.filter((c) => c.id !== clipId);
    if (this.engine.isPlaying) {
      this._scheduleDraftClipsFrom(this.engine.ctx.currentTime, this.engine.getCurrentTime());
    }
    this._emitChange();
  }

  undo() {
    if (!this.undoStack.length || this.state !== 'idle') return false;
    this.clips = this.undoStack.pop();
    if (this.engine.isPlaying) {
      this._scheduleDraftClipsFrom(this.engine.ctx.currentTime, this.engine.getCurrentTime());
    }
    this._emitChange();
    return true;
  }

  normalizeClips() {
    if (this.state !== 'idle') return { applied: false, reason: 'busy' };
    const activeClips = this.clips.filter((c) => !c.muted && c.channels?.[0]?.length);
    if (!activeClips.length) return { applied: false, reason: 'empty' };

    const analysis = computeRecorderNormGain(activeClips.map((c) => c.channels));
    if (analysis.tooQuiet) return { applied: false, reason: 'too-quiet' };
    if (analysis.alreadyNormalized) {
      return { applied: false, reason: 'already-normalized', gainDb: 0 };
    }

    this.undoStack.push(this.clips);
    if (this.undoStack.length > 25) this.undoStack.shift();

    this.clips = this.clips.map((clip) => {
      if (clip.muted || !clip.channels?.[0]?.length) return clip;
      const newChannels = applyGainAndSoftLimit(clip.channels, analysis.gain);
      const updated = {
        ...clip,
        channels: newChannels,
        peaks: buildPeakEnvelope(newChannels),
        buffer: null
      };
      this._ensureClipBuffer(updated);
      return updated;
    });

    if (this.engine.isPlaying) {
      this._scheduleDraftClipsFrom(this.engine.ctx.currentTime, this.engine.getCurrentTime());
    }
    this._emitChange();
    return { applied: true, gainDb: analysis.gainDb, clipCount: activeClips.length };
  }

  clearAllClips({ recordUndo = true } = {}) {
    this._stopDraftClipSources();
    if (recordUndo && this.clips.length) {
      this.undoStack.push(this.clips);
      if (this.undoStack.length > 25) this.undoStack.shift();
    } else if (!recordUndo) {
      this.undoStack = [];
    }
    this.clips = [];
    this._emitChange();
  }

  previewClip(clipId) {
    const clip = this.clips.find((c) => c.id === clipId);
    if (!clip) return;
    if (clip.muted) clip.muted = false;
    this.engine.play(Math.max(0, clip.startTime - 0.5), { ignoreLoop: true });
    this._emitChange();
  }

  setMonitorVolume(val0to3) {
    const clamped = Math.max(0, Math.min(3.0, Math.round((Number(val0to3) || 0) * 100) / 100));
    this.setConfig({ monitorVolume: clamped });
    if (this.playbackGain && this.engine.ctx) {
      this.playbackGain.gain.setTargetAtTime(clamped, this.engine.ctx.currentTime, 0.015);
    }
  }

  setConfig(patch) {
    this.config = { ...this.config, ...patch };
    saveRecorderSettings(this.config);
    this._emitChange();
  }

  async setInputDeviceAndChannels({ deviceId = this.config.deviceId, channels = this.config.channels } = {}) {
    this.config = {
      ...this.config,
      deviceId: String(deviceId || ''),
      channels: channels === 2 ? 2 : 1
    };
    saveRecorderSettings(this.config);
    if (this.isOpen) {
      await this.armInput();
    } else {
      this._emitChange();
    }
  }

  /**
   * Renders all active clips into a song-length MP3 or WAV `File` starting cleanly at `00:00.0`.
   */
  renderFinalFile({
    trackName = 'Aufnahme',
    format = this.config.exportFormat,
    normalizeExport = this.config.normalizeExport
  } = {}) {
    const activeClips = this.clips.filter((c) => !c.muted && c.channels?.[0]?.length);
    if (!activeClips.length) {
      throw new Error('Keine aktiven Aufnahme-Parts vorhanden.');
    }

    const sampleRate = activeClips[0].sampleRate || this.engine.ctx?.sampleRate || 48000;
    const chCount = this.config.channels === 2 || activeClips.some((c) => c.channels.length === 2) ? 2 : 1;
    const rendered = renderClipsToPcm(activeClips, {
      totalDuration: this.engine.duration,
      sampleRate,
      channels: chCount,
      crossfadeSec: CROSSFADE_SEC,
      normalizePeak: Boolean(normalizeExport)
    });

    const cleanName = String(trackName || 'Aufnahme').trim().slice(0, 80) || 'Aufnahme';
    const fileBase = cleanName.replace(/[^\w.\-() ]+/g, '_').trim() || 'Aufnahme';

    if (format === 'wav') {
      const wavBlob = encodePcmToWavBlob(rendered.channels, rendered.sampleRate);
      return new File([wavBlob], `${fileBase}.wav`, { type: 'audio/wav' });
    }

    const mp3Blob = encodePcmToMp3Blob(rendered.channels, rendered.sampleRate, { kbps: 192 });
    return new File([mp3Blob], `${fileBase}.mp3`, { type: 'audio/mpeg' });
  }
}
