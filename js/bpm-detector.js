const DRUM_NAME_REGEX = /drum|schlagzeug|perc|kick|snare|beat|kit/i;

/**
 * Formats a raw BPM estimate nicely (snapping to integer if within ±0.15 BPM).
 * @param {number} raw
 * @returns {number|null}
 */
export function roundBpm(raw) {
  if (!Number.isFinite(raw) || raw < 20 || raw > 350) return null;
  const nearestInt = Math.round(raw);
  if (Math.abs(raw - nearestInt) <= 0.15) {
    return nearestInt;
  }
  return Math.round(raw * 10) / 10;
}

/**
 * Extracts a mono Float32Array slice from one or more AudioBuffers,
 * skipping leading silence so intro gaps or short count-ins are analyzed cleanly.
 */
function mixBuffersToMonoSlice(buffers, maxSeconds = 60) {
  const valid = buffers.filter((b) => b && b.length > 0 && b.sampleRate > 0);
  if (!valid.length) return null;

  const sampleRate = valid[0].sampleRate;
  const maxTotalLen = valid.reduce((m, b) => Math.max(m, b.length), 0);

  // Scan quickly for first audible sample across buffers
  let firstActive = maxTotalLen;
  const scanStep = Math.max(1, Math.floor(sampleRate * 0.002));
  for (const buf of valid) {
    const ch0 = buf.getChannelData(0);
    for (let i = 0; i < ch0.length && i < firstActive; i += scanStep) {
      if (Math.abs(ch0[i]) > 0.012) {
        firstActive = Math.max(0, i - Math.floor(sampleRate * 0.05));
        break;
      }
    }
  }

  if (firstActive >= maxTotalLen) return null;

  const sliceLen = Math.min(maxTotalLen - firstActive, Math.floor(sampleRate * maxSeconds));
  if (sliceLen < sampleRate * 1.2) return null;

  const mono = new Float32Array(sliceLen);
  for (const buf of valid) {
    const chCount = buf.numberOfChannels || 1;
    for (let ch = 0; ch < chCount; ch += 1) {
      const data = buf.getChannelData(ch);
      const limit = Math.min(sliceLen, data.length - firstActive);
      const scale = 1 / chCount;
      for (let i = 0; i < limit; i += 1) {
        mono[i] += data[firstActive + i] * scale;
      }
    }
  }

  return { mono, sampleRate };
}

/**
 * Stage 1: Precision transient & IOI clustering for click / count-in tracks.
 * Handles both full-song click tracks and 4-8 beat count-in tracks.
 */
function analyzeClickBuffer(buffer) {
  const sliced = mixBuffersToMonoSlice([buffer], 90);
  if (!sliced) return null;

  const { mono, sampleRate } = sliced;
  const hop = Math.max(1, Math.round(sampleRate * 0.005)); // 5 ms
  const hopSec = hop / sampleRate;
  const numFrames = Math.floor(mono.length / hop);
  if (numFrames < 60) return null;

  const env = new Float32Array(numFrames);
  let maxEnv = 0;
  for (let f = 0; f < numFrames; f += 1) {
    const start = f * hop;
    let sumSq = 0;
    for (let i = 0; i < hop; i += 1) {
      const s = mono[start + i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / hop);
    env[f] = rms;
    if (rms > maxEnv) maxEnv = rms;
  }

  if (maxEnv < 0.005) return null;

  const flux = new Float32Array(numFrames);
  let maxFlux = 0;
  for (let f = 1; f < numFrames; f += 1) {
    const diff = Math.max(0, env[f] - env[f - 1]);
    flux[f] = diff;
    if (diff > maxFlux) maxFlux = diff;
  }

  if (maxFlux <= 0) return null;

  const refractoryFrames = Math.round(0.18 / hopSec);
  const localWin = Math.round(0.12 / hopSec);
  const onsets = [];
  let lastOnsetFrame = -refractoryFrames;

  for (let f = 2; f < numFrames - 1; f += 1) {
    if (f - lastOnsetFrame < refractoryFrames) continue;
    const val = flux[f];
    if (val < maxFlux * 0.14 || val < flux[f - 1] || val <= flux[f + 1]) continue;

    let sum = 0;
    let count = 0;
    const wStart = Math.max(0, f - localWin);
    const wEnd = Math.min(numFrames - 1, f + localWin);
    for (let k = wStart; k <= wEnd; k += 1) {
      sum += flux[k];
      count += 1;
    }
    const mean = sum / Math.max(1, count);
    if (val > mean * 2.2) {
      // Refine onset to exact peak sample inside [f*hop - hop, f*hop + hop] for sub-ms precision
      const winStart = Math.max(0, (f - 1) * hop);
      const winEnd = Math.min(mono.length - 1, (f + 1) * hop);
      let peakIdx = f * hop;
      let peakAbs = 0;
      for (let i = winStart; i <= winEnd; i += 1) {
        const a = Math.abs(mono[i]);
        if (a > peakAbs) {
          peakAbs = a;
          peakIdx = i;
        }
      }
      onsets.push(peakIdx / sampleRate);
      lastOnsetFrame = f;
    }
  }

  if (onsets.length < 4) return null;

  const intervals = [];
  for (let i = 1; i < onsets.length; i += 1) {
    const dt = onsets[i] - onsets[i - 1];
    if (dt >= 0.25 && dt <= 1.5) {
      intervals.push(dt);
    }
  }

  if (intervals.length < 3) return null;

  // Cluster intervals within ±4% relative tolerance
  let bestCluster = [];
  for (const anchor of intervals) {
    const members = intervals.filter((dt) => Math.abs(dt - anchor) <= anchor * 0.04);
    if (members.length > bestCluster.length) {
      bestCluster = members;
    }
  }

  const ratio = bestCluster.length / intervals.length;
  if (bestCluster.length < 3 || ratio < 0.5) return null;

  bestCluster.sort((a, b) => a - b);
  const mid = Math.floor(bestCluster.length / 2);
  const medianDt =
    bestCluster.length % 2 === 0
      ? (bestCluster[mid - 1] + bestCluster[mid]) / 2
      : bestCluster[mid];

  let bpm = 60 / medianDt;
  while (bpm < 50) bpm *= 2;
  while (bpm > 210) bpm *= 0.5;

  const rounded = roundBpm(bpm);
  if (!rounded) return null;

  return {
    bpm: rounded,
    source: 'Click',
    confidence: Math.min(1, ratio * (bestCluster.length >= 6 ? 1 : 0.85))
  };
}

/**
 * Stage 2 / 3: Multi-band onset envelope + comb-filtered autocorrelation for Drums or Full Mix.
 */
function analyzeOnsetAutocorr(buffers, sourceName) {
  const sliced = mixBuffersToMonoSlice(buffers, 55);
  if (!sliced) return null;

  const { mono, sampleRate } = sliced;
  const hop = Math.max(1, Math.round(sampleRate * 0.01)); // 10 ms = 100 Hz
  const hopSec = hop / sampleRate;
  const numFrames = Math.floor(mono.length / hop);
  if (numFrames < 300) return null; // Need >= 3 seconds for reliable autocorrelation

  // Single-pole ~200 Hz lowpass filter for kick emphasis
  const dtSample = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * 200);
  const alpha = dtSample / (rc + dtSample);

  const lpEnv = new Float32Array(numFrames);
  const fullEnv = new Float32Array(numFrames);
  let lpState = 0;

  for (let f = 0; f < numFrames; f += 1) {
    const start = f * hop;
    let sumLp = 0;
    let sumFull = 0;
    for (let i = 0; i < hop; i += 1) {
      const s = mono[start + i];
      lpState += alpha * (s - lpState);
      sumLp += lpState * lpState;
      sumFull += s * s;
    }
    lpEnv[f] = Math.sqrt(sumLp / hop);
    fullEnv[f] = Math.sqrt(sumFull / hop);
  }

  const lpFlux = new Float32Array(numFrames);
  const fullFlux = new Float32Array(numFrames);
  let maxLp = 0;
  let maxFull = 0;
  for (let f = 1; f < numFrames; f += 1) {
    const dlp = Math.max(0, lpEnv[f] - lpEnv[f - 1]);
    const dfull = Math.max(0, fullEnv[f] - fullEnv[f - 1]);
    lpFlux[f] = dlp;
    fullFlux[f] = dfull;
    if (dlp > maxLp) maxLp = dlp;
    if (dfull > maxFull) maxFull = dfull;
  }

  if (maxLp <= 0 && maxFull <= 0) return null;
  const lpNorm = maxLp > 0 ? 1 / maxLp : 0;
  const fullNorm = maxFull > 0 ? 1 / maxFull : 0;

  const combined = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f += 1) {
    combined[f] = Math.max(lpFlux[f] * lpNorm, fullFlux[f] * fullNorm);
  }

  // Subtract local moving mean (±150 ms) and half-wave rectify
  const onset = new Float32Array(numFrames);
  const meanWin = 15;
  for (let f = 0; f < numFrames; f += 1) {
    let sum = 0;
    let count = 0;
    const s = Math.max(0, f - meanWin);
    const e = Math.min(numFrames - 1, f + meanWin);
    for (let k = s; k <= e; k += 1) {
      sum += combined[k];
      count += 1;
    }
    onset[f] = Math.max(0, combined[f] - sum / Math.max(1, count));
  }

  let energy = 0;
  for (let f = 0; f < numFrames; f += 1) {
    energy += onset[f] * onset[f];
  }
  if (energy <= 1e-8) return null;

  // Compute normalized autocorrelation for lags 25..340 (needed up to 3*lag for comb)
  const minLag = 28; // ~214 BPM
  const maxCandLag = 112; // ~53.5 BPM
  const maxNeededLag = Math.min(numFrames - 10, maxCandLag * 3);
  const acf = new Float32Array(maxNeededLag + 1);

  for (let lag = minLag; lag <= maxNeededLag; lag += 1) {
    let sum = 0;
    let normA = 0;
    let normB = 0;
    const limit = numFrames - lag;
    for (let f = 0; f < limit; f += 1) {
      const a = onset[f];
      const b = onset[f + lag];
      sum += a * b;
      normA += a * a;
      normB += b * b;
    }
    const denom = Math.sqrt(normA * normB);
    acf[lag] = denom > 1e-8 ? sum / denom : 0;
  }

  // Comb-filter harmonic scoring + musical tempo prior centered around 116 BPM
  const scores = new Float32Array(maxCandLag + 2);
  let bestLag = -1;
  let bestScore = -1;

  for (let lag = 30; lag <= maxCandLag; lag += 1) {
    const bpm = 60 / (lag * hopSec);
    if (bpm < 54 || bpm > 200) continue;
    const r1 = acf[lag] || 0;
    const r2 = lag * 2 <= maxNeededLag ? acf[lag * 2] : 0;
    const r3 = lag * 3 <= maxNeededLag ? acf[lag * 3] : 0;
    const comb = r1 + 0.5 * r2 + 0.25 * r3;
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 116) / 0.55, 2));
    const score = comb * prior;
    scores[lag] = score;

    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // Halftime guard: if bestLag is slow (< 82 BPM) and half-lag has clear beat energy, prefer beat rate
  if (bestLag > 0 && 60 / (bestLag * hopSec) < 82) {
    const halfLag = Math.round(bestLag / 2);
    if (halfLag >= 30 && acf[halfLag] >= 0.3 * (acf[bestLag] || 1)) {
      let localBest = halfLag;
      for (let l = Math.max(30, halfLag - 2); l <= Math.min(maxCandLag, halfLag + 2); l += 1) {
        if ((scores[l] || 0) > (scores[localBest] || 0)) localBest = l;
      }
      bestLag = localBest;
    }
  }

  if (bestLag < 30 || bestScore <= 0) return null;

  // Parabolic interpolation around bestLag
  const y0 = scores[bestLag - 1] || scores[bestLag];
  const y1 = scores[bestLag];
  const y2 = scores[bestLag + 1] || scores[bestLag];
  const denom = 2 * (y0 - 2 * y1 + y2);
  let refinedLag = bestLag;
  if (Math.abs(denom) > 1e-9) {
    const delta = (y0 - y2) / denom;
    if (Math.abs(delta) < 1) {
      refinedLag = bestLag + delta;
    }
  }

  const bpm = roundBpm(60 / (refinedLag * hopSec));
  if (!bpm) return null;

  return {
    bpm,
    source: sourceName,
    confidence: Math.min(1, acf[bestLag] || 0)
  };
}

/**
 * Estimates song BPM directly from loaded multitrack AudioBuffers
 * using prioritized stem cascade: Click -> Drums -> Full Mix.
 *
 * @param {Array<{name: string, buffer: AudioBuffer, isClick?: boolean}>} tracks
 * @returns {{ bpm: number|null, source: 'Click'|'Drums'|'Mix'|null, confidence: number }}
 */
export function detectBpmFromTracks(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) {
    return { bpm: null, source: null, confidence: 0 };
  }

  // 1. Click tracks
  const clickTracks = tracks.filter((t) => t.isClick && t.buffer);
  for (const ct of clickTracks) {
    const clickRes = analyzeClickBuffer(ct.buffer);
    if (clickRes && clickRes.bpm) {
      return clickRes;
    }
  }

  // 2. Drum tracks
  const drumBuffers = tracks
    .filter((t) => !t.isClick && t.buffer && DRUM_NAME_REGEX.test(t.name || ''))
    .map((t) => t.buffer);
  if (drumBuffers.length) {
    const drumRes = analyzeOnsetAutocorr(drumBuffers, 'Drums');
    if (drumRes && drumRes.confidence >= 0.16) {
      return drumRes;
    }
  }

  // 3. Full mix (excluding click tracks if possible)
  const mixBuffers = tracks.filter((t) => !t.isClick && t.buffer).map((t) => t.buffer);
  const fallbackBuffers = mixBuffers.length
    ? mixBuffers
    : tracks.filter((t) => t.buffer).map((t) => t.buffer);

  const mixRes = analyzeOnsetAutocorr(fallbackBuffers, 'Mix');
  if (mixRes && mixRes.bpm) {
    return mixRes;
  }

  return { bpm: null, source: null, confidence: 0 };
}
