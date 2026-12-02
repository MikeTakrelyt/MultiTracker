/**
 * Generates 5 synchronized 16-second (8 bars at 120 BPM) stereo demo stems
 * directly into Web Audio AudioBuffers for instant rehearsal & mixer testing.
 *
 * Stems:
 *  1. 01_Click      (click: true) – accented quarter-note woodblock metronome
 *  2. 02_Drums      – kick, snare on 2 & 4, crisp 8th-note hi-hats
 *  3. 03_Bass       – Am - F - C - G driving bassline
 *  4. 04_Keys_Pad   – warm stereo chords (Am7 - Fmaj7 - Cmaj7 - G6)
 *  5. 05_Lead_Synth – melodic arpeggio / riff with subtle stereo spread
 *
 * @param {AudioContext} ctx
 * @returns {{ title: string, tracks: Array<{ name: string, buffer: AudioBuffer, click: boolean }> }}
 */
export function generateDemoStems(ctx) {
  const sampleRate = ctx.sampleRate || 44100;
  const bpm = 120;
  const beatSec = 60 / bpm; // 0.5 s
  const bars = 8;
  const totalBeats = bars * 4; // 32 beats = 16.0 s
  const duration = totalBeats * beatSec;
  const length = Math.round(duration * sampleRate);

  const createStereoBuffer = () => ctx.createBuffer(2, length, sampleRate);

  const clickBuf = createStereoBuffer();
  const drumsBuf = createStereoBuffer();
  const bassBuf = createStereoBuffer();
  const keysBuf = createStereoBuffer();
  const leadBuf = createStereoBuffer();

  // Deterministic pseudo-random generator for crisp repeatable hi-hats & snare
  let seed = 0x1234abcd;
  const nextNoise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  // --- 1. 01_Click ---
  {
    const l = clickBuf.getChannelData(0);
    const r = clickBuf.getChannelData(1);
    const clickSamples = Math.floor(0.055 * sampleRate);

    for (let beat = 0; beat < totalBeats; beat += 1) {
      const start = Math.floor(beat * beatSec * sampleRate);
      const isDownbeat = beat % 4 === 0;
      const freq = isDownbeat ? 1560 : 1040;
      const amp = isDownbeat ? 0.65 : 0.42;

      for (let i = 0; i < clickSamples && start + i < length; i += 1) {
        const t = i / sampleRate;
        const env = Math.exp(-t * 95) * Math.min(1, i / 16);
        const sig =
          (Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(2 * Math.PI * freq * 2.02 * t)) *
          env *
          amp;
        l[start + i] += sig;
        r[start + i] += sig;
      }
    }
  }

  // --- 2. 02_Drums ---
  {
    const l = drumsBuf.getChannelData(0);
    const r = drumsBuf.getChannelData(1);

    const addKick = (startSample) => {
      const len = Math.floor(0.28 * sampleRate);
      let phase = 0;
      for (let i = 0; i < len && startSample + i < length; i += 1) {
        const t = i / sampleRate;
        const freq = 48 + 110 * Math.exp(-t * 36);
        phase += (2 * Math.PI * freq) / sampleRate;
        const env = Math.exp(-t * 11) * Math.min(1, i / 24);
        const click = Math.sin(2 * Math.PI * 1900 * t) * Math.exp(-t * 180) * 0.18;
        const sig = (Math.sin(phase) * 0.72 + click) * env;
        l[startSample + i] += sig;
        r[startSample + i] += sig;
      }
    };

    const addSnare = (startSample) => {
      const len = Math.floor(0.22 * sampleRate);
      let lp = 0;
      for (let i = 0; i < len && startSample + i < length; i += 1) {
        const t = i / sampleRate;
        const n = nextNoise();
        lp = lp * 0.65 + n * 0.35;
        const noiseSig = (n - lp * 0.5) * Math.exp(-t * 22) * 0.42;
        const body = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t * 28) * 0.34;
        const sig = (noiseSig + body) * Math.min(1, i / 12);
        l[startSample + i] += sig;
        r[startSample + i] += sig;
      }
    };

    const addHat = (startSample, accent) => {
      const len = Math.floor(0.065 * sampleRate);
      let prev = 0;
      const amp = accent ? 0.2 : 0.12;
      for (let i = 0; i < len && startSample + i < length; i += 1) {
        const t = i / sampleRate;
        const n = nextNoise();
        const hp = n - prev;
        prev = n * 0.85;
        const sig = hp * Math.exp(-t * 68) * amp * Math.min(1, i / 8);
        l[startSample + i] += sig * 0.9;
        r[startSample + i] += sig * 1.05;
      }
    };

    for (let beat = 0; beat < totalBeats; beat += 1) {
      const beatInBar = beat % 4;
      const beatStart = Math.floor(beat * beatSec * sampleRate);
      if (beatInBar === 0 || beatInBar === 2) {
        addKick(beatStart);
      }
      if (beatInBar === 2 && beat % 8 === 6) {
        // Subtle syncopated kick pickup on bar 2/4/6/8
        addKick(beatStart + Math.floor(0.75 * beatSec * sampleRate));
      }
      if (beatInBar === 1 || beatInBar === 3) {
        addSnare(beatStart);
      }
      addHat(beatStart, true);
      addHat(beatStart + Math.floor(0.5 * beatSec * sampleRate), false);
    }
  }

  // Chord progression: Am - F - C - G (2 bars per chord = 8 bars)
  const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
  const progression = [
    { bass: 45, chord: [57, 60, 64, 67], arp: [69, 72, 76, 79] }, // Am7
    { bass: 41, chord: [53, 57, 60, 64], arp: [65, 69, 72, 76] }, // Fmaj7
    { bass: 48, chord: [55, 60, 64, 67], arp: [67, 72, 76, 79] }, // Cmaj7
    { bass: 43, chord: [55, 59, 62, 64], arp: [67, 71, 74, 79] }  // G6
  ];

  // --- 3. 03_Bass ---
  {
    const l = bassBuf.getChannelData(0);
    const r = bassBuf.getChannelData(1);
    const eighthSec = beatSec / 2;
    const eighthSamples = Math.floor(eighthSec * sampleRate);

    for (let step = 0; step < totalBeats * 2; step += 1) {
      const bar = Math.floor(step / 8);
      const chordIdx = Math.floor(bar / 2) % progression.length;
      const stepInBar = step % 8;
      // Play driving rhythmic pattern
      if (stepInBar === 3 || stepInBar === 6) continue;
      const noteMidi = stepInBar === 7 ? progression[chordIdx].bass + 7 : progression[chordIdx].bass;
      const freq = midiToHz(noteMidi);
      const start = Math.floor(step * eighthSec * sampleRate);
      const noteLen = Math.floor(eighthSamples * (stepInBar === 2 ? 1.4 : 0.85));

      for (let i = 0; i < noteLen && start + i < length; i += 1) {
        const t = i / sampleRate;
        const attack = Math.min(1, i / (0.008 * sampleRate));
        const release = i > noteLen - 220 ? Math.max(0, (noteLen - i) / 220) : 1;
        const env = attack * release * Math.exp(-t * 3.5);
        const sig =
          (Math.sin(2 * Math.PI * freq * t) * 0.65 +
            Math.sin(2 * Math.PI * freq * 2 * t) * 0.25 +
            Math.sin(2 * Math.PI * freq * 3 * t) * 0.1) *
          env *
          0.55;
        l[start + i] += sig;
        r[start + i] += sig;
      }
    }
  }

  // --- 4. 04_Keys_Pad ---
  {
    const l = keysBuf.getChannelData(0);
    const r = keysBuf.getChannelData(1);
    const chordSec = beatSec * 8; // 2 bars per chord
    const chordSamples = Math.floor(chordSec * sampleRate);

    progression.forEach((item, idx) => {
      const start = idx * chordSamples;
      const fadeSamples = Math.floor(0.18 * sampleRate);

      for (let i = 0; i < chordSamples && start + i < length; i += 1) {
        const t = i / sampleRate;
        const fadeIn = Math.min(1, i / fadeSamples);
        const fadeOut = Math.min(1, (chordSamples - i) / fadeSamples);
        const env = fadeIn * fadeOut;

        let sumL = 0;
        let sumR = 0;
        item.chord.forEach((midi, voiceIdx) => {
          const baseFreq = midiToHz(midi);
          const detune = (voiceIdx - 1.5) * 0.45;
          const vL = Math.sin(2 * Math.PI * (baseFreq + detune) * t);
          const vR = Math.sin(2 * Math.PI * (baseFreq - detune) * t);
          sumL += vL * 0.16;
          sumR += vR * 0.16;
        });

        l[start + i] += sumL * env;
        r[start + i] += sumR * env;
      }
    });
  }

  // --- 5. 05_Lead_Synth ---
  {
    const l = leadBuf.getChannelData(0);
    const r = leadBuf.getChannelData(1);
    const stepSec = beatSec / 2; // 8th-note riff
    const totalSteps = totalBeats * 2;

    for (let step = 0; step < totalSteps; step += 1) {
      const bar = Math.floor(step / 8);
      const chordIdx = Math.floor(bar / 2) % progression.length;
      const stepInBar = step % 8;
      // Leave breathing space on beats 7-8 of every second bar
      if (bar % 2 === 1 && stepInBar >= 6) continue;

      const arp = progression[chordIdx].arp;
      const noteMidi = arp[(stepInBar + bar) % arp.length];
      const freq = midiToHz(noteMidi);
      const start = Math.floor(step * stepSec * sampleRate);
      const noteLen = Math.floor(stepSec * 0.72 * sampleRate);
      const pan = (step % 2 === 0 ? -0.35 : 0.35);
      const gainL = Math.cos(((pan + 1) * Math.PI) / 4);
      const gainR = Math.sin(((pan + 1) * Math.PI) / 4);

      for (let i = 0; i < noteLen && start + i < length; i += 1) {
        const t = i / sampleRate;
        const attack = Math.min(1, i / (0.006 * sampleRate));
        const release = i > noteLen - 180 ? Math.max(0, (noteLen - i) / 180) : 1;
        const env = attack * release * Math.exp(-t * 5.2);
        const sig =
          (Math.sin(2 * Math.PI * freq * t) * 0.7 +
            Math.sin(2 * Math.PI * freq * 2 * t) * 0.2) *
          env *
          0.32;
        l[start + i] += sig * gainL;
        r[start + i] += sig * gainR;
      }
    }
  }

  // Gentle 10 ms edge fade on all demo buffers to guarantee click-free looping
  const edgeFade = Math.floor(0.01 * sampleRate);
  [clickBuf, drumsBuf, bassBuf, keysBuf, leadBuf].forEach((buf) => {
    for (let ch = 0; ch < buf.numberOfChannels; ch += 1) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < edgeFade && i < data.length; i += 1) {
        const w = i / edgeFade;
        data[i] *= w;
        data[data.length - 1 - i] *= w;
      }
    }
  });

  return {
    title: 'Demo Band Session (120 BPM)',
    markers: [
      { id: 'demo-intro', label: 'Intro', time: 0, color: '#38bdf8' },
      { id: 'demo-verse', label: 'Verse', time: 4, color: '#22c55e' },
      { id: 'demo-chorus', label: 'Chorus', time: 8, color: '#f59e0b' },
      { id: 'demo-bridge', label: 'Bridge', time: 12, color: '#a855f7' },
      { id: 'demo-outro', label: 'Outro', time: 14, color: '#94a3b8' }
    ],
    tracks: [
      { name: '01_Click', buffer: clickBuf, click: true },
      { name: '02_Drums', buffer: drumsBuf, click: false },
      { name: '03_Bass', buffer: bassBuf, click: false },
      { name: '04_Keys_Pad', buffer: keysBuf, click: false },
      { name: '05_Lead_Synth', buffer: leadBuf, click: false }
    ]
  };
}
