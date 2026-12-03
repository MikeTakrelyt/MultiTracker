const DRUM_NAME_REGEX = /drum|schlagzeug|perc|kick|snare|beat|kit/i;
const VALID_BEATS_PER_BAR = new Set([0, 3, 4, 6]);

export const UREI_SAMPLE_URL = './assets/urei-click.wav?v=20261203c';

export const DEFAULT_UREI_CONFIG = Object.freeze({
  enabled: false,
  volume: 0.8,
  beatsPerBar: 4,
  subdivision: 1,
  offsetSec: 0
});

/**
 * Sanitizes UREI click configuration values and clamps ranges cleanly.
 * @param {object} [raw]
 * @param {number} [maxDuration]
 * @returns {{enabled: boolean, volume: number, beatsPerBar: number, subdivision: number, offsetSec: number}}
 */
export function normalizeUreiConfig(raw, maxDuration = Number.MAX_SAFE_INTEGER) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = Boolean(src.enabled);

  const volNum = Number(src.volume);
  const volume = Number.isFinite(volNum)
    ? Math.max(0, Math.min(1, Math.round(volNum * 1000) / 1000))
    : DEFAULT_UREI_CONFIG.volume;

  const beatsNum = Number(src.beatsPerBar);
  const beatsPerBar = VALID_BEATS_PER_BAR.has(beatsNum) ? beatsNum : DEFAULT_UREI_CONFIG.beatsPerBar;

  const subdivision = Number(src.subdivision) === 2 ? 2 : 1;

  const capMax = Number.isFinite(maxDuration) && maxDuration > 10 ? maxDuration : 10;
  const offNum = Number(src.offsetSec);
  const offsetSec = Number.isFinite(offNum)
    ? Math.max(-10, Math.min(capMax, Math.round(offNum * 1000) / 1000))
    : 0;

  return { enabled, volume, beatsPerBar, subdivision, offsetSec };
}

/**
 * Computes all beat/subdivision events inside `[startTime, endTime)` relative to `offsetSec`.
 * @param {number} startTime
 * @param {number} endTime
 * @param {{ bpm: number|null, offsetSec: number, beatsPerBar: number, subdivision: number, duration?: number }} cfg
 * @returns {Array<{ time: number, type: 'accent'|'normal'|'sub', stepIndex: number }>}
 */
export function computeUreiEventsInWindow(startTime, endTime, cfg) {
  const bpm = Number(cfg?.bpm);
  if (!Number.isFinite(bpm) || bpm < 20 || bpm > 350 || !(endTime > startTime)) {
    return [];
  }

  const subdivision = Number(cfg.subdivision) === 2 ? 2 : 1;
  const beatsPerBar = VALID_BEATS_PER_BAR.has(Number(cfg.beatsPerBar)) ? Number(cfg.beatsPerBar) : 4;
  const offsetSec = Number.isFinite(Number(cfg.offsetSec)) ? Number(cfg.offsetSec) : 0;
  const duration = Number.isFinite(Number(cfg.duration)) ? Number(cfg.duration) : 0;

  const stepSec = (60 / bpm) / subdivision;
  const minK = Math.ceil((startTime - 1e-6 - offsetSec) / stepSec);
  const maxK = Math.floor((endTime - 1e-6 - offsetSec) / stepSec);

  const events = [];
  for (let k = minK; k <= maxK; k += 1) {
    const t = offsetSec + k * stepSec;
    if (t < startTime - 1e-6 || t >= endTime - 1e-6) continue;
    if (t < -1e-6) continue;
    if (duration > 0 && t >= duration - 1e-4) continue;

    let type;
    if (subdivision === 2 && ((k % 2) + 2) % 2 !== 0) {
      type = 'sub';
    } else {
      const beatIdx = Math.floor(k / subdivision);
      if (beatsPerBar > 0 && ((beatIdx % beatsPerBar) + beatsPerBar) % beatsPerBar === 0) {
        type = 'accent';
      } else {
        type = 'normal';
      }
    }

    events.push({
      time: Math.max(0, t),
      type,
      stepIndex: k
    });
  }

  return events;
}

/**
 * Scans loaded tracks (preferring Click, then Drums, then any track) for the first audible transient
 * within the first 12 seconds so Beat 1 offset compensates for MP3 encoder padding or count-in silence.
 * @param {Array<{isClick?: boolean, name?: string, buffer?: {sampleRate: number, length: number, getChannelData: Function}}>} tracks
 * @returns {number}
 */
export function detectFirstBeatOffset(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return 0;

  let candidates = tracks.filter((t) => t && t.isClick && t.buffer);
  if (!candidates.length) {
    candidates = tracks.filter((t) => t && t.buffer && DRUM_NAME_REGEX.test(String(t.name || '')));
  }
  if (!candidates.length) {
    candidates = tracks.filter((t) => t && t.buffer);
  }
  if (!candidates.length) return 0;

  let earliestOffset = Infinity;

  for (const track of candidates) {
    const buf = track.buffer;
    const sampleRate = buf.sampleRate;
    const len = buf.length;
    if (!sampleRate || !len) continue;

    const scanLen = Math.min(len, Math.floor(sampleRate * 12));
    const data = buf.getChannelData(0);

    let maxPeak = 0;
    for (let i = 0; i < scanLen; i += 1) {
      const a = Math.abs(data[i]);
      if (a > maxPeak) maxPeak = a;
    }
    if (maxPeak < 0.01) continue;

    const threshold = Math.max(0.015, maxPeak * 0.14);
    let firstIdx = -1;
    for (let i = 0; i < scanLen; i += 1) {
      if (Math.abs(data[i]) >= threshold) {
        firstIdx = i;
        break;
      }
    }
    if (firstIdx !== -1) {
      const onsetSample = Math.max(0, firstIdx - Math.floor(sampleRate * 0.002));
      const sec = Math.round((onsetSample / sampleRate) * 1000) / 1000;
      if (sec < earliestOffset) {
        earliestOffset = sec;
      }
    }
  }

  return Number.isFinite(earliestOffset) ? earliestOffset : 0;
}

function buildUreiHitBuffer(ctx, { coreFreq, harmonicFreq, harmonicDecay, decayTau, transientAmp, peakGain }) {
  const sampleRate = ctx.sampleRate || 48000;
  const durationSec = 0.028;
  const length = Math.max(1, Math.round(sampleRate * durationSec));
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const out = buffer.getChannelData(0);

  const attackLen = Math.max(1, Math.round(sampleRate * 0.00025)); // 0.25 ms micro fade-in to avoid DC click artifact

  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    const attack = i < attackLen ? i / attackLen : 1;
    const env = Math.exp(-t / decayTau);
    const trans = Math.exp(-t / 0.00055) * transientAmp * Math.sin(2 * Math.PI * 4200 * t);
    const core = Math.sin(2 * Math.PI * coreFreq * t);
    const harm = Math.sin(2 * Math.PI * harmonicFreq * t) * Math.exp(-t / harmonicDecay) * 0.28;
    const raw = (core + harm + trans) * env * attack * peakGain;
    out[i] = Math.max(-0.98, Math.min(0.98, raw));
  }

  return buffer;
}

/**
 * Synthesizes fallback UREI 964 click hits (`accent`, `normal`, `sub`) if the WAV sample fails to load.
 * @param {BaseAudioContext} ctx
 * @returns {{ accent: {buffer: AudioBuffer, rate: number}, normal: {buffer: AudioBuffer, rate: number}, sub: {buffer: AudioBuffer, rate: number} }}
 */
export function createUreiBuffers(ctx) {
  return {
    accent: {
      buffer: buildUreiHitBuffer(ctx, {
        coreFreq: 1760,
        harmonicFreq: 3520,
        harmonicDecay: 0.003,
        decayTau: 0.0046,
        transientAmp: 0.45,
        peakGain: 0.88
      }),
      rate: 1.0
    },
    normal: {
      buffer: buildUreiHitBuffer(ctx, {
        coreFreq: 1175,
        harmonicFreq: 2350,
        harmonicDecay: 0.0028,
        decayTau: 0.0042,
        transientAmp: 0.35,
        peakGain: 0.68
      }),
      rate: 1.0
    },
    sub: {
      buffer: buildUreiHitBuffer(ctx, {
        coreFreq: 880,
        harmonicFreq: 1760,
        harmonicDecay: 0.0022,
        decayTau: 0.0032,
        transientAmp: 0.22,
        peakGain: 0.38
      }),
      rate: 1.0
    }
  };
}

function scaleMonoBuffer(ctx, srcBuffer, gainScale) {
  const len = srcBuffer.length;
  const out = ctx.createBuffer(1, len, srcBuffer.sampleRate);
  const dstData = out.getChannelData(0);
  const channels = Math.max(1, srcBuffer.numberOfChannels || 1);

  for (let ch = 0; ch < channels; ch += 1) {
    const srcData = srcBuffer.getChannelData(ch);
    const scale = gainScale / channels;
    for (let i = 0; i < len; i += 1) {
      dstData[i] += srcData[i] * scale;
    }
  }
  return out;
}

/**
 * Fetches and decodes the hardware UREI click WAV sample and derives `accent`, `normal`, and `sub` variants.
 * @param {BaseAudioContext} ctx
 * @param {string} [url]
 * @returns {Promise<{ accent: {buffer: AudioBuffer, rate: number}, normal: {buffer: AudioBuffer, rate: number}, sub: {buffer: AudioBuffer, rate: number} }>}
 */
export async function loadUreiSampleBuffers(ctx, url = UREI_SAMPLE_URL) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`UREI sample HTTP ${response.status}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const decoded = await ctx.decodeAudioData(arrayBuffer);

  return {
    accent: { buffer: scaleMonoBuffer(ctx, decoded, 1.0), rate: 1.33 },
    normal: { buffer: scaleMonoBuffer(ctx, decoded, 0.78), rate: 1.0 },
    sub: { buffer: scaleMonoBuffer(ctx, decoded, 0.42), rate: 0.85 }
  };
}
