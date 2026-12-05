export const MAX_CHORDS = 300;
export const NO_CHORD_LABEL = 'N.C.';

const SHARP_NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NOTES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const FLAT_PREF_ROOTS = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb']);
const NOTE_TO_INDEX = {
  C: 0,
  'B#': 0,
  'C#': 1,
  DB: 1,
  D: 2,
  'D#': 3,
  EB: 3,
  E: 4,
  FB: 4,
  F: 5,
  'E#': 5,
  'F#': 6,
  GB: 6,
  G: 7,
  'G#': 8,
  AB: 8,
  A: 9,
  'A#': 10,
  BB: 10,
  B: 11,
  CB: 11
};

const NO_CHORD_REGEX = /^(n\.?\s*c\.?|pause|break|rest|-|—|x)$/i;

/**
 * Checks whether a chord token represents "No Chord" / pause.
 * @param {string} chord
 * @returns {boolean}
 */
export function isNoChord(chord) {
  return NO_CHORD_REGEX.test(String(chord || '').trim());
}

/**
 * Normalizes a single chord token (maps pause/dash tokens to "N.C." and caps length).
 * @param {string} raw
 * @returns {string}
 */
export function normalizeChordSymbol(raw) {
  const cleaned = String(raw || '')
    .replace(/\u266f/g, '#')
    .replace(/\u266d/g, 'b')
    .trim();
  if (!cleaned) return '';
  if (isNoChord(cleaned)) return NO_CHORD_LABEL;
  return cleaned.slice(0, 24);
}

/**
 * Parses a pasted or typed chord sequence (whitespace, bars `|`, commas, newlines) into normalized chord symbols.
 * Skips bracketed section headers such as `[Chorus]` and bare barlines.
 * @param {string} rawText
 * @returns {Array<string>}
 */
export function parseChordSequence(rawText) {
  if (!rawText) return [];
  // Strip bracketed section headers like [Intro], [Chorus] cleanly before tokenizing.
  const withoutSections = String(rawText).replace(/\[[^\]]*\]/g, ' ');
  const tokens = withoutSections.split(/[\s|,;]+/);
  const result = [];

  for (const token of tokens) {
    const clean = normalizeChordSymbol(token);
    if (!clean) continue;
    result.push(clean);
    if (result.length >= MAX_CHORDS) break;
  }
  return result;
}

/**
 * Normalizes and sorts a list of timed chord events (`{ id, time, chord }` or compact `{ t, c }`).
 * Deduplicates entries within 0.04 s (keeping the later entry) and clamps times to `[0, maxDuration]`.
 * @param {Array<object>} list
 * @param {number} [maxDuration]
 * @returns {Array<{ id: string, time: number, chord: string }>}
 */
export function normalizeChords(list, maxDuration = Infinity) {
  if (!Array.isArray(list) || !list.length) return [];
  const cap = Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : Infinity;
  const cleaned = [];

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const rawTime = Number(item.time ?? item.t);
    const chord = normalizeChordSymbol(item.chord ?? item.c);
    if (!Number.isFinite(rawTime) || !chord) continue;

    const clamped = Math.max(0, Math.min(cap, rawTime));
    cleaned.push({
      id:
        String(item.id || '').trim() ||
        `ch-${Math.round(clamped * 1000)}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      time: Math.round(clamped * 1000) / 1000,
      chord
    });
  }

  cleaned.sort((a, b) => a.time - b.time);

  const deduped = [];
  for (const item of cleaned) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.time - item.time) < 0.04) {
      deduped[deduped.length - 1] = item;
    } else {
      deduped.push(item);
    }
    if (deduped.length >= MAX_CHORDS) break;
  }

  return deduped;
}

/**
 * Converts normalized chord events into compact Firestore objects `{ t, c }`.
 * @param {Array<{ time: number, chord: string }>} chords
 * @returns {Array<{ t: number, c: string }>}
 */
export function serializeChordsForFirestore(chords) {
  return normalizeChords(chords).map((c) => ({
    t: Number(c.time) || 0,
    c: String(c.chord).slice(0, 24)
  }));
}

function transposeRootToken(rootLetter, accidental, semitones, preferFlatsHint) {
  const key = `${rootLetter.toUpperCase()}${accidental === 'b' ? 'B' : accidental}`;
  const idx = NOTE_TO_INDEX[key];
  if (idx === undefined) return `${rootLetter}${accidental}`;

  const nextIdx = ((idx + semitones) % 12 + 12) % 12;
  const useFlats =
    accidental === 'b' ||
    (accidental === '' && semitones < 0 && FLAT_PREF_ROOTS.has(rootLetter.toUpperCase())) ||
    preferFlatsHint;

  return (useFlats ? FLAT_NOTES : SHARP_NOTES)[nextIdx];
}

/**
 * Transposes a chord symbol (including minor/7/sus/maj extensions and slash bass notes)
 * by `-11 .. +11` semitones. Leaves `N.C.` and unrecognized tokens untouched.
 * @param {string} chord
 * @param {number} semitones
 * @returns {string}
 */
export function transposeChord(chord, semitones) {
  const clean = normalizeChordSymbol(chord);
  const shift = Math.trunc(Number(semitones) || 0);
  if (!clean || !shift || isNoChord(clean)) return clean;

  const match = clean.match(/^([A-Ga-g])([#b]?)(.*?)(?:\/([A-Ga-g])([#b]?))?$/);
  if (!match) return clean;

  const [, root, acc, suffix, bassRoot, bassAcc] = match;
  const preferFlats = acc === 'b' || (acc === '' && shift < 0);
  const newRoot = transposeRootToken(root, acc, shift, preferFlats && acc !== '#');

  if (!bassRoot) {
    return `${newRoot}${suffix}`;
  }
  const newBass = transposeRootToken(bassRoot, bassAcc || '', shift, preferFlats && acc !== '#');
  return `${newRoot}${suffix}/${newBass}`;
}

/**
 * Computes the live chord prompter state at playback time `currentTime` via binary search:
 * active chord (or null during intro lead-in), next 2 upcoming chords, countdown progress `0..1`,
 * and remaining seconds until the next chord change.
 * @param {Array<{ id: string, time: number, chord: string }>} chords
 * @param {number} currentTime
 * @param {number} [duration]
 * @returns {{ current: object|null, currentIndex: number, next: Array<object>, progress: number, timeToNext: number|null }}
 */
export function getChordPrompterState(chords, currentTime, duration = 0) {
  if (!Array.isArray(chords) || !chords.length) {
    return { current: null, currentIndex: -1, next: [], progress: 0, timeToNext: null };
  }

  const t = Math.max(0, Number.isFinite(currentTime) ? currentTime : 0);
  const eps = 0.02;

  let lo = 0;
  let hi = chords.length - 1;
  let idx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (chords[mid].time <= t + eps) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const current = idx >= 0 ? chords[idx] : null;
  const next = chords.slice(idx + 1, idx + 3);
  const nextStart = next.length ? next[0].time : duration > 0 ? duration : current?.time || 0;
  const segStart = current ? current.time : 0;
  const span = nextStart - segStart;

  let progress = 0;
  if (span > 0.001) {
    progress = Math.max(0, Math.min(1, (t - segStart) / span));
  } else if (current && !next.length) {
    progress = 1;
  }

  const timeToNext = next.length ? Math.max(0, next[0].time - t) : null;

  return {
    current,
    currentIndex: idx,
    next,
    progress,
    timeToNext
  };
}
