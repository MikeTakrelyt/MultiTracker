export const MIN_TARGET_LUFS = -24.0;
export const MAX_TARGET_LUFS = -6.0;
export const MIN_TARGET_PEAK = -12.0;
export const MAX_TARGET_PEAK = -0.5;
export const MIN_NORM_GAIN_DB = -18.0;
export const MAX_NORM_GAIN_DB = 18.0;
export const CLICK_BOOST_STEPS = [0, 3, 6, 9, 12];

export function clampNumber(val, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

export function dbToLinear(db) {
  const num = Number(db);
  if (!Number.isFinite(num)) return 1;
  return Math.pow(10, num / 20);
}

export function linearToDb(lin) {
  const num = Number(lin);
  if (!Number.isFinite(num) || num <= 1e-12) return -Infinity;
  return 20 * Math.log10(num);
}

/**
 * Computes the exact two-stage ITU-R BS.1770-4 K-weighting biquad filter coefficients
 * (Stage 1 pre-filter high-shelf + Stage 2 RLB high-pass) via bilinear transform for `sampleRate`.
 * @param {number} sampleRate
 * @returns {{ s1: { b0: number, b1: number, b2: number, a1: number, a2: number }, s2: { b0: number, b1: number, b2: number, a1: number, a2: number } }}
 */
export function computeKWeightingCoeffs(sampleRate = 48000) {
  const fs = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;

  // Stage 1: ITU-R BS.1770-4 head-shadowing high-shelf
  const db = 3.999843853973347;
  const f0Shelf = 1681.974450955533;
  const qShelf = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f0Shelf) / fs);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0Shelf = 1 + K1 / qShelf + K1 * K1;
  const s1 = {
    b0: (Vh + (Vb * K1) / qShelf + K1 * K1) / a0Shelf,
    b1: (2 * (K1 * K1 - Vh)) / a0Shelf,
    b2: (Vh - (Vb * K1) / qShelf + K1 * K1) / a0Shelf,
    a1: (2 * (K1 * K1 - 1)) / a0Shelf,
    a2: (1 - K1 / qShelf + K1 * K1) / a0Shelf
  };

  // Stage 2: RLB high-pass weighting
  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0Hp) / fs);
  const a0Hp = 1 + K2 / qHp + K2 * K2;
  const s2 = {
    b0: 1 / a0Hp,
    b1: -2 / a0Hp,
    b2: 1 / a0Hp,
    a1: (2 * (K2 * K2 - 1)) / a0Hp,
    a2: (1 - K2 / qHp + K2 * K2) / a0Hp
  };

  return { s1, s2 };
}

function measureFilteredMeanSquare(buf, len, s1, s2) {
  let x1a = 0;
  let x2a = 0;
  let y1a = 0;
  let y2a = 0;
  let x1b = 0;
  let x2b = 0;
  let y1b = 0;
  let y2b = 0;

  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const x = buf[i];
    const w = s1.b0 * x + s1.b1 * x1a + s1.b2 * x2a - s1.a1 * y1a - s1.a2 * y2a;
    x2a = x1a;
    x1a = x;
    y2a = y1a;
    y1a = w;

    const y = s2.b0 * w + s2.b1 * x1b + s2.b2 * x2b - s2.a1 * y1b - s2.a2 * y2b;
    x2b = x1b;
    x1b = w;
    y2b = y1b;
    y1b = y;

    sumSq += y * y;
  }
  return sumSq / len;
}

function buildTrackStereoGains(track, clickLBandR) {
  const vol = Math.max(0, Number(track.volume) || 0);
  const channels = track.buffer?.numberOfChannels || 1;
  const pan = clickLBandR ? 1.0 : Math.max(-1, Math.min(1, Number(track.pan) || 0));

  if (channels <= 1) {
    const x = (pan + 1) * 0.5;
    const gL = vol * Math.cos(x * Math.PI * 0.5);
    const gR = vol * Math.sin(x * Math.PI * 0.5);
    return { isStereo: false, gL, gR };
  }

  // Matches Web Audio StereoPannerNode equal-power stereo panning
  if (pan <= 0) {
    const x = pan + 1;
    const gainL = Math.cos(x * Math.PI * 0.5);
    const gainR = Math.sin(x * Math.PI * 0.5);
    return {
      isStereo: true,
      lFromL: vol,
      lFromR: vol * gainL,
      rFromL: 0,
      rFromR: vol * gainR
    };
  }

  const x = pan;
  const gainL = Math.cos(x * Math.PI * 0.5);
  const gainR = Math.sin(x * Math.PI * 0.5);
  return {
    isStereo: true,
    lFromL: vol * gainL,
    lFromR: 0,
    rFromL: vol * gainR,
    rFromR: vol
  };
}

/**
 * Measures integrated ITU-R BS.1770-4 loudness (LUFS) and sample peak (dBFS) across audible
 * non-Click backing stems, accounting for faders, mute/solo, panning, and `Click L / Band R`.
 * @param {Array<object>} tracks
 * @param {{ clickLBandR?: boolean, maxBlocks?: number }} [options]
 * @returns {{ lufs: number, peakLinear: number, peakDbfs: number, activeTrackCount: number }}
 */
export function analyzeBackingMixLoudness(tracks, { clickLBandR = false, maxBlocks = 80 } = {}) {
  const list = Array.isArray(tracks) ? tracks : [];
  const anySolo = list.some((t) => Boolean(t?.solo));
  const selected = list.filter((t) => {
    if (!t || t.isClick || !t.buffer || (Number(t.volume) || 0) <= 0) return false;
    return anySolo ? Boolean(t.solo && !t.mute) : !t.mute;
  });

  if (!selected.length) {
    return { lufs: -Infinity, peakLinear: 0, peakDbfs: -Infinity, activeTrackCount: 0 };
  }

  const sampleRate = selected[0].buffer.sampleRate || 48000;
  let maxSamples = 0;
  for (const t of selected) {
    if (t.buffer.length > maxSamples) maxSamples = t.buffer.length;
  }
  if (maxSamples <= 0) {
    return { lufs: -Infinity, peakLinear: 0, peakDbfs: -Infinity, activeTrackCount: selected.length };
  }

  const blockSamples = Math.min(maxSamples, Math.max(256, Math.round(0.4 * sampleRate)));
  const maxStart = Math.max(0, maxSamples - blockSamples);
  const targetBlocks = Math.max(1, Math.trunc(maxBlocks));

  const starts = [];
  if (maxStart === 0) {
    starts.push(0);
  } else if (maxSamples <= targetBlocks * blockSamples) {
    const hop = Math.max(1, Math.round(blockSamples * 0.25));
    for (let s = 0; s <= maxStart && starts.length < targetBlocks; s += hop) {
      starts.push(s);
    }
    if (starts[starts.length - 1] < maxStart && starts.length < targetBlocks) {
      starts.push(maxStart);
    }
  } else {
    for (let b = 0; b < targetBlocks; b += 1) {
      starts.push(Math.round((b / (targetBlocks - 1)) * maxStart));
    }
  }

  const prepared = selected.map((track) => {
    const ch0 = track.buffer.getChannelData(0);
    const ch1 = track.buffer.numberOfChannels > 1 ? track.buffer.getChannelData(1) : ch0;
    return {
      len: track.buffer.length,
      ch0,
      ch1,
      gains: buildTrackStereoGains(track, clickLBandR)
    };
  });

  const sumL = new Float32Array(blockSamples);
  const sumR = new Float32Array(blockSamples);
  const { s1, s2 } = computeKWeightingCoeffs(sampleRate);

  let peakLinear = 0;
  const blockMeasures = [];

  for (const start of starts) {
    sumL.fill(0);
    sumR.fill(0);

    for (const item of prepared) {
      if (start >= item.len) continue;
      const copyLen = Math.min(blockSamples, item.len - start);
      const { ch0, ch1, gains } = item;

      if (!gains.isStereo) {
        const gL = gains.gL;
        const gR = gains.gR;
        for (let i = 0; i < copyLen; i += 1) {
          const sample = ch0[start + i];
          sumL[i] += sample * gL;
          sumR[i] += sample * gR;
        }
      } else {
        const { lFromL, lFromR, rFromL, rFromR } = gains;
        for (let i = 0; i < copyLen; i += 1) {
          const inL = ch0[start + i];
          const inR = ch1[start + i];
          sumL[i] += inL * lFromL + inR * lFromR;
          sumR[i] += inL * rFromL + inR * rFromR;
        }
      }
    }

    for (let i = 0; i < blockSamples; i += 1) {
      const aL = Math.abs(sumL[i]);
      const aR = Math.abs(sumR[i]);
      if (aL > peakLinear) peakLinear = aL;
      if (aR > peakLinear) peakLinear = aR;
    }

    const msL = measureFilteredMeanSquare(sumL, blockSamples, s1, s2);
    const msR = measureFilteredMeanSquare(sumR, blockSamples, s1, s2);
    const z = msL + msR;
    if (z > 0) {
      const blockLufs = -0.691 + 10 * Math.log10(z);
      if (blockLufs > -70) {
        blockMeasures.push({ z, lufs: blockLufs });
      }
    }
  }

  const peakDbfs = linearToDb(peakLinear);
  if (!blockMeasures.length) {
    return { lufs: -Infinity, peakLinear, peakDbfs, activeTrackCount: selected.length };
  }

  let absMeanZ = 0;
  for (const m of blockMeasures) absMeanZ += m.z;
  absMeanZ /= blockMeasures.length;
  const relThreshold = -0.691 + 10 * Math.log10(absMeanZ) - 10;

  let gatedSumZ = 0;
  let gatedCount = 0;
  for (const m of blockMeasures) {
    if (m.lufs > relThreshold) {
      gatedSumZ += m.z;
      gatedCount += 1;
    }
  }

  const finalZ = gatedCount > 0 ? gatedSumZ / gatedCount : absMeanZ;
  const lufs = finalZ > 0 ? -0.691 + 10 * Math.log10(finalZ) : -Infinity;

  return {
    lufs: Number.isFinite(lufs) ? Math.round(lufs * 10) / 10 : -Infinity,
    peakLinear,
    peakDbfs: Number.isFinite(peakDbfs) ? Math.round(peakDbfs * 10) / 10 : -Infinity,
    activeTrackCount: selected.length
  };
}

/**
 * Computes the linear and dB gain needed to match `stats` to `config`.
 * When `mode === 'lufs'` and `limiterEnabled === false`, gain is peak-capped to keep peaks <= -1.0 dBFS.
 * @param {{ lufs: number, peakDbfs: number, activeTrackCount: number }} stats
 * @param {{ enabled?: boolean, mode?: string, targetLufs?: number, targetPeak?: number, limiterEnabled?: boolean }} config
 * @returns {{ gainDb: number, gainLinear: number, limitedByPeak: boolean }}
 */
export function computeNormalizationGain(stats, config) {
  if (!config?.enabled || !stats || stats.activeTrackCount <= 0 || !Number.isFinite(stats.peakDbfs)) {
    return { gainDb: 0, gainLinear: 1, limitedByPeak: false };
  }

  let rawGainDb;
  if (config.mode === 'peak') {
    const targetPeak = clampNumber(config.targetPeak ?? -1.0, MIN_TARGET_PEAK, MAX_TARGET_PEAK);
    rawGainDb = targetPeak - stats.peakDbfs;
  } else {
    if (!Number.isFinite(stats.lufs)) {
      return { gainDb: 0, gainLinear: 1, limitedByPeak: false };
    }
    const targetLufs = clampNumber(config.targetLufs ?? -14.0, MIN_TARGET_LUFS, MAX_TARGET_LUFS);
    rawGainDb = targetLufs - stats.lufs;
  }

  let gainDb = Math.max(MIN_NORM_GAIN_DB, Math.min(MAX_NORM_GAIN_DB, rawGainDb));
  let limitedByPeak = false;

  if (config.mode !== 'peak' && config.limiterEnabled === false) {
    const maxSafeGain = -1.0 - stats.peakDbfs;
    if (gainDb > maxSafeGain) {
      gainDb = Math.max(MIN_NORM_GAIN_DB, maxSafeGain);
      limitedByPeak = true;
    }
  }

  const roundedDb = Math.round(gainDb * 10) / 10;
  return {
    gainDb: Object.is(roundedDb, -0) ? 0 : roundedDb,
    gainLinear: dbToLinear(roundedDb),
    limitedByPeak
  };
}
