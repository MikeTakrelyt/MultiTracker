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
const CHORD_SUFFIX_PATTERN =
  '(?:(?:maj|min|dim|aug|sus|add|m|M|\\+|°|ø)?(?:2|4|5|6|7|9|11|13|6\\/9|maj7|maj9|maj11|maj13|min7|min9|min11|m7|m9|m11|dim7|aug7|sus2|sus4|add2|add4|add9|add11|add13|b5|#5|b9|#9|#11|b13|no3|no5|omit3|omit5|\\((?:add|sus|no|omit|[#b])?\\d+(?:,(?:[#b])?\\d+)*\\))*)';
const CHORD_TOKEN_REGEX = new RegExp(
  `^[A-G](?:#|b)?${CHORD_SUFFIX_PATTERN}(?:\\/[A-G](?:#|b)?)?$`
);
const GERMAN_CHORD_TOKEN_REGEX = new RegExp(
  `^(Cis|Dis|Fis|Gis|Ais|Des|Es|Ges|As|[A-GH](?:#|b)?)(${CHORD_SUFFIX_PATTERN})(?:\\/(Cis|Dis|Fis|Gis|Ais|Des|Es|Ges|As|[A-GH](?:#|b)?))?$`
);
const GERMAN_ROOT_MAP = {
  Cis: 'C#',
  Dis: 'D#',
  Fis: 'F#',
  Gis: 'G#',
  Ais: 'A#',
  Des: 'Db',
  Es: 'Eb',
  Ges: 'Gb',
  As: 'Ab'
};
const BAR_OR_DECOR_REGEX = /^(\|+|:?\||\|:?|\/|%|\(\d+x\)|\(x\d+\)|x\d+|\d+x)$/i;
const COLON_SECTION_REGEX =
  /^\s*((?:intro|verse|pre-?chorus|chorus|refrain|bridge|solo|outro|interlude|coda|ending|breakdown|tag|instrumental|hook)\b[^:]{0,30}):\s*$/i;
const LOWERCASE_PROSE_REGEX = /^[a-zäöüß'’]{3,}$/;
const CAPO_LINE_REGEX =
  /^\s*capo\s*[:\-]?\s*(?:on\s+)?(?:fret\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+fret)?\s*$/i;
const TAB_LINE_REGEX = /^\s*[eBGDAEabgd]\|[-0-9hpb\/\\~x()^s*|\s]{4,}$/;
const UG_META_LINE_REGEX =
  /^\s*(?:tuning|difficulty|key|author|strumming(?:\s+pattern)?|chords\s+used|tempo|bpm|time\s+signature)\s*[:\-].*$/i;
const DIAGRAM_LINE_REGEX = /^\s*[A-GH][#b]?[^\s]{0,10}\s*[:=]?\s*[xXoO0-9]{6}(?:\s|$)/;
const TUNING_STRING_HEADER_REGEX = /^\s*(?:[eBGDAE]\s+){5}[eBGDAE]\s*$/;

/**
 * Checks whether a chord token represents "No Chord" / pause.
 * @param {string} chord
 * @returns {boolean}
 */
export function isNoChord(chord) {
  return NO_CHORD_REGEX.test(String(chord || '').trim());
}

/**
 * Checks whether a token is a valid chord symbol (case-sensitive root A-G) or N.C./pause.
 * Rejects prose/lyric words such as "You", "better", "a", "He's", "Santa", "good".
 * @param {string} raw
 * @returns {boolean}
 */
export function isValidChordToken(raw) {
  const cleaned = String(raw || '')
    .replace(/\u266f/g, '#')
    .replace(/\u266d/g, 'b')
    .trim();
  if (!cleaned) return false;
  if (isNoChord(cleaned)) return true;
  return CHORD_TOKEN_REGEX.test(cleaned);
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

function extractSectionHeader(line) {
  const bracketMatch = String(line || '').match(/^\s*\[([^\]]+)\]\s*$/);
  if (bracketMatch) return bracketMatch[1].trim();
  const colonMatch = String(line || '').match(COLON_SECTION_REGEX);
  if (colonMatch) return colonMatch[1].trim();
  return null;
}

function classifyChordLine(rawLine) {
  let scanText = String(rawLine || '');
  let baseCol = 0;
  let inlineSection = null;

  const inlineMatch = scanText.match(/^(\s*\[([^\]]+)\]\s+)(.+)$/);
  if (inlineMatch) {
    inlineSection = inlineMatch[2].trim();
    baseCol = inlineMatch[1].length;
    scanText = inlineMatch[3];
  }

  const chords = [];
  let others = 0;
  let hasLowercaseProseWord = false;
  const tokenRegex = /[^\s|,;]+/g;
  let match;

  while ((match = tokenRegex.exec(scanText)) !== null) {
    const rawToken = match[0];
    if (BAR_OR_DECOR_REGEX.test(rawToken)) continue;

    let candidate = rawToken;
    const parenMatch = candidate.match(/^\(([^()]+)\)$/);
    if (parenMatch && isValidChordToken(parenMatch[1])) {
      candidate = parenMatch[1];
    }

    if (isValidChordToken(candidate)) {
      chords.push({
        chord: normalizeChordSymbol(candidate),
        col: baseCol + match.index
      });
    } else {
      others += 1;
      if (LOWERCASE_PROSE_REGEX.test(rawToken)) {
        hasLowercaseProseWord = true;
      }
    }
  }

  const total = chords.length + others;
  const isChordLine =
    chords.length >= 1 &&
    (others === 0 || (chords.length >= 2 && chords.length / total >= 0.75 && !hasLowercaseProseWord));

  return { isChordLine, inlineSection, tokens: chords };
}

/**
 * Parses a pasted Chord & Lyrics sheet (or plain chord sequence) into ordered chord events
 * tagged with `[Section]` labels and optional aligned lyric lines for Tap-Sync guidance.
 * @param {string} rawText
 * @returns {{ items: Array<{ index: number, chord: string, section: string, lyric: string, col: number, nextCol: number }>, hasLyrics: boolean, sectionCount: number }}
 */
export function parseChordSheet(rawText) {
  if (!rawText) return { items: [], hasLyrics: false, sectionCount: 0 };

  const lines = String(rawText).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  let currentSection = '';
  const items = [];
  const sectionsSet = new Set();
  let hasLyrics = false;

  for (let i = 0; i < lines.length && items.length < MAX_CHORDS; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;

    const header = extractSectionHeader(line);
    if (header !== null) {
      currentSection = header;
      continue;
    }

    const classified = classifyChordLine(line);
    if (!classified.isChordLine) continue;

    if (classified.inlineSection) {
      currentSection = classified.inlineSection;
    }

    let lyricLine = '';
    if (i + 1 < lines.length) {
      const nextLine = lines[i + 1];
      if (
        nextLine.trim() &&
        extractSectionHeader(nextLine) === null &&
        !classifyChordLine(nextLine).isChordLine
      ) {
        lyricLine = nextLine.trimEnd();
        hasLyrics = true;
        i += 1;
      }
    }

    for (let k = 0; k < classified.tokens.length && items.length < MAX_CHORDS; k += 1) {
      const tok = classified.tokens[k];
      const nextCol = k + 1 < classified.tokens.length ? classified.tokens[k + 1].col : lyricLine.length;
      items.push({
        index: items.length,
        chord: tok.chord,
        section: currentSection,
        lyric: lyricLine,
        col: tok.col,
        nextCol
      });
      if (currentSection) {
        sectionsSet.add(currentSection);
      }
    }
  }

  return {
    items,
    hasLyrics,
    sectionCount: sectionsSet.size
  };
}

/**
 * Parses a pasted or typed chord sequence (or full sheet) into normalized chord symbols.
 * @param {string} rawText
 * @returns {Array<string>}
 */
export function parseChordSequence(rawText) {
  return parseChordSheet(rawText).items.map((item) => item.chord);
}

/**
 * Normalizes and sorts a list of timed chord events (`{ id, time, chord }` or compact `{ t, c }`).
 * Preserves optional lyric/section metadata (`lyric`/`l`, `section`/`s`, `col`/`cs`, `nextCol`/`ce`).
 * Deduplicates entries within 0.04 s (keeping the later entry) and clamps times to `[0, maxDuration]`.
 * @param {Array<object>} list
 * @param {number} [maxDuration]
 * @returns {Array<{ id: string, time: number, chord: string, lyric: string, section: string, col: number, nextCol: number }>}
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
    const lyric = String(item.lyric ?? item.l ?? '').trimEnd().slice(0, 160);
    const section = String(item.section ?? item.s ?? '').trim().slice(0, 48);
    const rawCol = Number(item.col ?? item.cs);
    const rawNextCol = Number(item.nextCol ?? item.ce);
    const col = Number.isFinite(rawCol) ? Math.max(0, Math.trunc(rawCol)) : 0;
    const nextCol = Number.isFinite(rawNextCol) ? Math.max(0, Math.trunc(rawNextCol)) : 0;

    cleaned.push({
      id:
        String(item.id || '').trim() ||
        `ch-${Math.round(clamped * 1000)}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      time: Math.round(clamped * 1000) / 1000,
      chord,
      lyric,
      section,
      col,
      nextCol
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
 * Converts normalized chord events into compact Firestore objects `{ t, c, l?, s?, cs?, ce? }`.
 * @param {Array<{ time: number, chord: string, lyric?: string, section?: string, col?: number, nextCol?: number }>} chords
 * @returns {Array<{ t: number, c: string, l?: string, s?: string, cs?: number, ce?: number }>}
 */
export function serializeChordsForFirestore(chords) {
  return normalizeChords(chords).map((c) => {
    const out = {
      t: Number(c.time) || 0,
      c: String(c.chord).slice(0, 24)
    };
    if (c.section) out.s = c.section.slice(0, 48);
    if (c.lyric) {
      out.l = c.lyric.slice(0, 160);
      if (c.col > 0) out.cs = c.col;
      if (c.nextCol > c.col) out.ce = c.nextCol;
    }
    return out;
  });
}

/**
 * Checks whether a song document has timed chords and/or teleprompter lyrics.
 * Accepts both compact Firestore keys (`c`/`l`) and normalized keys (`chord`/`lyric`).
 * @param {object} song
 * @returns {{ hasChords: boolean, hasLyrics: boolean }}
 */
export function getSongPrompterFlags(song) {
  const list = Array.isArray(song?.chords) ? song.chords : [];
  let hasChords = false;
  let hasLyrics = false;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const chord = String(item.chord ?? item.c ?? '').trim();
    if (chord && !isNoChord(chord)) {
      hasChords = true;
    }
    const lyric = String(item.lyric ?? item.l ?? '').trim();
    if (lyric) {
      hasLyrics = true;
    }
    if (hasChords && hasLyrics) break;
  }
  return { hasChords, hasLyrics };
}

/**
 * Computes word-boundary-snapped `{ before, highlight, after }` slices for a lyric line
 * aligned with a chord column range `[col, nextCol)`.
 * @param {string} line
 * @param {number} [col]
 * @param {number} [nextCol]
 * @returns {{ before: string, highlight: string, after: string }}
 */
export function computeLyricHighlightSlice(line, col = 0, nextCol = 0) {
  const text = String(line || '');
  if (!text) return { before: '', highlight: '', after: '' };

  let start = Math.max(0, Math.min(text.length, Number(col) || 0));
  let end = Math.max(start, Math.min(text.length, Number(nextCol) || text.length));

  if (start > 0 && start < text.length && !/\s/.test(text[start]) && !/\s/.test(text[start - 1])) {
    while (start > 0 && !/\s/.test(text[start - 1])) {
      start -= 1;
    }
  }
  if (end > start && end < text.length && !/\s/.test(text[end]) && !/\s/.test(text[end - 1])) {
    while (end < text.length && !/\s/.test(text[end])) {
      end += 1;
    }
  }
  if (!text.slice(start, end).trim()) {
    while (start < text.length && /\s/.test(text[start])) {
      start += 1;
    }
    end = start;
    while (end < text.length && !/\s/.test(text[end])) {
      end += 1;
    }
  }

  const snippet = text.slice(start, end);
  if (!snippet.trim()) {
    return { before: text, highlight: '', after: '' };
  }

  return {
    before: text.slice(0, start),
    highlight: snippet,
    after: text.slice(end)
  };
}

/**
 * Computes current + upcoming lyric teleprompter state for the active chord index.
 * @param {Array<{ chord: string, lyric?: string, section?: string, col?: number, nextCol?: number }>} chords
 * @param {number} currentIndex
 * @returns {{ hasLyrics: boolean, currentLine: string, nextLine: string, section: string, col: number, nextCol: number }}
 */
export function getLyricTeleprompterState(chords, currentIndex) {
  if (!Array.isArray(chords) || !chords.some((c) => Boolean(c?.lyric))) {
    return { hasLyrics: false, currentLine: '', nextLine: '', section: '', col: 0, nextCol: 0 };
  }

  if (currentIndex < 0) {
    const firstLyricEntry = chords.find((c) => Boolean(c?.lyric));
    return {
      hasLyrics: true,
      currentLine: '',
      nextLine: firstLyricEntry?.lyric || '',
      section: chords[0]?.section || '',
      col: 0,
      nextCol: 0
    };
  }

  const cur = chords[currentIndex] || null;
  const currentLine = cur?.lyric || '';
  const section = cur?.section || '';
  const col = cur?.col || 0;
  const nextCol = cur?.nextCol || currentLine.length;

  let nextLine = '';
  for (let j = currentIndex + 1; j < chords.length; j += 1) {
    const candidate = chords[j]?.lyric || '';
    if (candidate && candidate !== currentLine) {
      nextLine = candidate;
      break;
    }
  }

  return {
    hasLyrics: true,
    currentLine,
    nextLine,
    section,
    col,
    nextCol
  };
}

/**
 * Enriches existing timed chords with `{ lyric, section, col, nextCol }` from parsed sheet items
 * without changing any chord timing (`id`, `time`, `chord`).
 * @param {Array<object>} timedChords
 * @param {Array<object>} sheetItems
 * @returns {{ chords: Array<object>, matchedCount: number }}
 */
export function attachSheetLyricsToChords(timedChords, sheetItems) {
  if (!Array.isArray(timedChords) || !timedChords.length || !Array.isArray(sheetItems) || !sheetItems.length) {
    return { chords: Array.isArray(timedChords) ? timedChords : [], matchedCount: 0 };
  }

  const sameLength = timedChords.length === sheetItems.length;
  let sheetCursor = 0;
  let matchedCount = 0;

  const enriched = timedChords.map((tc, idx) => {
    const targetNorm = normalizeChordSymbol(tc.chord);
    let foundIdx = -1;
    const maxLook = Math.min(sheetItems.length, sheetCursor + 3);
    for (let k = sheetCursor; k < maxLook; k += 1) {
      if (normalizeChordSymbol(sheetItems[k].chord) === targetNorm) {
        foundIdx = k;
        break;
      }
    }

    if (foundIdx === -1 && sameLength && sheetCursor < sheetItems.length) {
      foundIdx = idx;
    }

    if (foundIdx !== -1) {
      const src = sheetItems[foundIdx];
      sheetCursor = foundIdx + 1;
      matchedCount += 1;
      return {
        ...tc,
        lyric: String(src.lyric || ''),
        section: String(src.section || ''),
        col: Number(src.col) || 0,
        nextCol: Number(src.nextCol) || 0
      };
    }

    return { ...tc };
  });

  return { chords: enriched, matchedCount };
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

/**
 * Builds an Ultimate Guitar chords search URL (`type=300`) from the loaded song title,
 * stripping leading track numbers, file extensions, and common backing/stem labels.
 * @param {string} songTitle
 * @returns {string}
 */
export function buildUgSearchUrl(songTitle) {
  const cleaned = String(songTitle || '')
    .replace(/_/g, ' ')
    .replace(/\.(mp3|wav|m4a|flac|ogg)$/i, '')
    .replace(/^\d{1,3}[\s.\-–—]+/, '')
    .replace(/\s*\((?:backing|click|stems?|multitrack|karaoke|instrumental|live|demo|version|v\d+)[^)]*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return 'https://www.ultimate-guitar.com/';
  }
  return `https://www.ultimate-guitar.com/search.php?search_type=title&type=300&value=${encodeURIComponent(cleaned)}`;
}

function mapGermanRootOrBass(token, convertHToB) {
  if (!token) return '';
  if (GERMAN_ROOT_MAP[token]) return GERMAN_ROOT_MAP[token];
  if (convertHToB) {
    if (token === 'B') return 'Bb';
    if (token === 'H') return 'B';
  }
  return token;
}

function normalizeGermanToken(raw, { convertHToB = false } = {}) {
  const cleaned = String(raw || '')
    .replace(/\u266f/g, '#')
    .replace(/\u266d/g, 'b')
    .replace(/\u0394/g, 'maj')
    .trim();
  if (!cleaned) return { valid: false, chord: '', hasGermanH: false };
  if (isNoChord(cleaned)) return { valid: true, chord: NO_CHORD_LABEL, hasGermanH: false };

  const match = cleaned.match(GERMAN_CHORD_TOKEN_REGEX);
  if (!match) return { valid: false, chord: '', hasGermanH: false };

  const [, root, suffix, bass] = match;
  const hasGermanH = root === 'H' || bass === 'H';
  const normRoot = mapGermanRootOrBass(root, convertHToB);
  const normBass = bass ? mapGermanRootOrBass(bass, convertHToB) : '';
  const chord = `${normRoot}${suffix}${normBass ? `/${normBass}` : ''}`.slice(0, 24);
  return { valid: true, chord, hasGermanH };
}

function classifyCleaningChordLine(rawLine, { convertHToB = false } = {}) {
  let scanText = String(rawLine || '');
  let baseCol = 0;

  const inlineMatch = scanText.match(/^(\s*\[([^\]]+)\]\s+)(.+)$/);
  if (inlineMatch) {
    baseCol = inlineMatch[1].length;
    scanText = inlineMatch[3];
  }

  const tokens = [];
  let others = 0;
  let hasLowercaseProseWord = false;
  const tokenRegex = /[^\s|,;]+/g;
  let match;

  while ((match = tokenRegex.exec(scanText)) !== null) {
    const rawToken = match[0];
    if (BAR_OR_DECOR_REGEX.test(rawToken)) continue;

    let candidate = rawToken;
    let wrappedParens = false;
    const parenMatch = candidate.match(/^\(([^()]+)\)$/);
    if (parenMatch && normalizeGermanToken(parenMatch[1], { convertHToB }).valid) {
      candidate = parenMatch[1];
      wrappedParens = true;
    }

    const res = normalizeGermanToken(candidate, { convertHToB });
    if (res.valid) {
      const start = baseCol + match.index + (wrappedParens ? 1 : 0);
      const end = baseCol + match.index + rawToken.length - (wrappedParens ? 1 : 0);
      tokens.push({
        start,
        end,
        raw: candidate,
        chord: res.chord,
        hasGermanH: res.hasGermanH
      });
    } else {
      others += 1;
      if (LOWERCASE_PROSE_REGEX.test(rawToken)) {
        hasLowercaseProseWord = true;
      }
    }
  }

  const total = tokens.length + others;
  const isChordLine =
    tokens.length >= 1 &&
    (others === 0 || (tokens.length >= 2 && tokens.length / total >= 0.75 && !hasLowercaseProseWord));

  return { isChordLine, tokens };
}

function rewriteChordLinePreservingColumns(line, replacements) {
  if (!replacements.length) return String(line || '').trimEnd();

  let out = line.slice(0, replacements[0].start) + replacements[0].text;
  for (let i = 1; i < replacements.length; i += 1) {
    const prev = replacements[i - 1];
    const curr = replacements[i];
    const gap = line.slice(prev.end, curr.start);
    if (/^[ \t]*$/.test(gap)) {
      const spacesNeeded = Math.max(1, curr.start - out.length);
      out += ' '.repeat(spacesNeeded) + curr.text;
    } else {
      out += gap + curr.text;
    }
  }
  out += line.slice(replacements[replacements.length - 1].end).trimEnd();
  return out;
}

/**
 * Cleans pasted UG/web/German chord sheets into clean monospace "Chords over Lyrics" format:
 * expands tabs/invisible whitespace, removes guitar tabs/diagrams/metadata, extracts Capo info,
 * normalizes `[Section]` headers, and converts German chord spellings (`Fis`, `Es`, `H`/`B`)
 * to international notation while preserving horizontal alignment over lyrics.
 * @param {string} rawText
 * @returns {{ text: string, stats: { capo: number|null, convertedGermanH: boolean, removedNoiseLines: number, normalizedChords: number } }}
 */
export function cleanChordSheet(rawText) {
  if (!rawText) {
    return {
      text: '',
      stats: { capo: null, convertedGermanH: false, removedNoiseLines: 0, normalizedChords: 0 }
    };
  }

  const normalizedSource = String(rawText)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00A0\u2002-\u200A\u202F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\t/g, '    ');

  const rawLines = normalizedSource.split('\n');
  const keptLines = [];
  let capo = null;
  let removedNoiseLines = 0;

  for (const rawLine of rawLines) {
    const capoMatch = rawLine.match(CAPO_LINE_REGEX);
    if (capoMatch) {
      capo = Number(capoMatch[1]);
      removedNoiseLines += 1;
      continue;
    }
    if (
      TAB_LINE_REGEX.test(rawLine) ||
      UG_META_LINE_REGEX.test(rawLine) ||
      DIAGRAM_LINE_REGEX.test(rawLine) ||
      TUNING_STRING_HEADER_REGEX.test(rawLine)
    ) {
      removedNoiseLines += 1;
      continue;
    }

    const header = extractSectionHeader(rawLine);
    if (header !== null && !/^\s*\[[^\]]+\]\s*$/.test(rawLine)) {
      keptLines.push(`[${header}]`);
      continue;
    }
    keptLines.push(rawLine.trimEnd());
  }

  let sheetHasGermanH = false;
  for (const line of keptLines) {
    if (!line.trim() || extractSectionHeader(line) !== null) continue;
    const cls = classifyCleaningChordLine(line, { convertHToB: false });
    if (cls.isChordLine && cls.tokens.some((t) => t.hasGermanH)) {
      sheetHasGermanH = true;
      break;
    }
  }

  let normalizedChords = 0;
  const rewrittenLines = keptLines.map((line) => {
    if (!line.trim() || extractSectionHeader(line) !== null) return line;
    const cls = classifyCleaningChordLine(line, { convertHToB: sheetHasGermanH });
    if (!cls.isChordLine || !cls.tokens.length) return line;

    const replacements = cls.tokens.map((tok) => {
      if (tok.chord !== tok.raw) {
        normalizedChords += 1;
      }
      return { start: tok.start, end: tok.end, text: tok.chord };
    });
    return rewriteChordLinePreservingColumns(line, replacements);
  });

  const collapsed = [];
  for (const line of rewrittenLines) {
    const isBlank = !line.trim();
    if (isBlank && (!collapsed.length || !collapsed[collapsed.length - 1].trim())) {
      continue;
    }
    collapsed.push(line);
  }
  while (collapsed.length && !collapsed[collapsed.length - 1].trim()) {
    collapsed.pop();
  }

  return {
    text: collapsed.join('\n'),
    stats: {
      capo,
      convertedGermanH: sheetHasGermanH,
      removedNoiseLines,
      normalizedChords
    }
  };
}

/**
 * Transposes all chord lines inside a pasted sheet by `semitones` while preserving column
 * alignment and leaving `[Section]` headers and lyric lines untouched.
 * @param {string} rawText
 * @param {number} semitones
 * @returns {string}
 */
export function transposeChordSheet(rawText, semitones) {
  const shift = Math.trunc(Number(semitones) || 0);
  if (!rawText || !shift) return String(rawText || '');

  const lines = String(rawText).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  return lines
    .map((line) => {
      if (!line.trim() || extractSectionHeader(line) !== null) return line;
      const cls = classifyCleaningChordLine(line, { convertHToB: false });
      if (!cls.isChordLine || !cls.tokens.length) return line;

      const replacements = cls.tokens.map((tok) => ({
        start: tok.start,
        end: tok.end,
        text: transposeChord(tok.chord, shift)
      }));
      return rewriteChordLinePreservingColumns(line, replacements);
    })
    .join('\n');
}

function computeSectionHeaderTime(prevCueTime, nextCueTime) {
  const next = Math.max(0, Number(nextCueTime) || 0);
  if (prevCueTime === null || !Number.isFinite(prevCueTime)) {
    return Math.max(0, Math.round((next - Math.min(1.2, next * 0.4)) * 100) / 100);
  }
  const prev = Math.max(0, Number(prevCueTime) || 0);
  const gap = Math.max(0, next - prev);
  if (gap <= 0.12) {
    return Math.round((prev + gap * 0.5) * 100) / 100;
  }
  const lead = Math.min(1.2, gap * 0.35);
  return Math.round(Math.max(prev + 0.06, next - lead) * 100) / 100;
}

/**
 * Groups timed chords with attached lyric/section metadata into an ordered list of
 * lyric timeline cues `{ time, endTime, text, section, isInstrumental, isSectionHeader }`.
 * Inserts a `[Section]` header cue whenever the section changes, and handles consecutive
 * identical lyric lines (e.g. repeated chorus lines) via column reset.
 * @param {Array<{ time: number, chord: string, lyric?: string, section?: string, col?: number }>} chords
 * @param {number} [duration]
 * @returns {Array<{ time: number, endTime: number, text: string, section: string, isInstrumental: boolean, isSectionHeader: boolean }>}
 */
export function buildLyricTimeline(chords, duration = 0) {
  if (!Array.isArray(chords) || !chords.some((c) => Boolean(c?.lyric))) {
    return [];
  }

  const cues = [];
  let prev = null;
  let lastSection = '';

  for (const c of chords) {
    const lyric = String(c.lyric || '').trim();
    const section = String(c.section || '').trim();
    const col = Number(c.col) || 0;
    const isInst = !lyric;

    const startsNewCue =
      !prev ||
      Boolean(lyric) !== Boolean(prev.lyric) ||
      (lyric && (lyric !== prev.lyric || section !== prev.section || col <= prev.col)) ||
      (isInst && section !== prev.section);

    if (startsNewCue) {
      const cueTime = Math.max(0, Number(c.time) || 0);
      if (!isInst && section && section !== lastSection) {
        const prevTime = cues.length ? cues[cues.length - 1].time : null;
        cues.push({
          time: computeSectionHeaderTime(prevTime, cueTime),
          endTime: cueTime,
          text: `[${section}]`,
          section,
          isInstrumental: false,
          isSectionHeader: true
        });
        lastSection = section;
      }

      cues.push({
        time: cueTime,
        endTime: cueTime,
        text: lyric || (section ? `♪ ${section}` : '♪ Instrumental'),
        section,
        isInstrumental: isInst,
        isSectionHeader: false
      });

      if (isInst && section) {
        lastSection = section;
      }
    }

    prev = { lyric, section, col };
  }

  for (let i = 0; i < cues.length; i += 1) {
    if (i < cues.length - 1) {
      cues[i].endTime = Math.max(cues[i].time + 0.05, cues[i + 1].time);
    } else {
      cues[i].endTime =
        Number.isFinite(duration) && duration > cues[i].time ? duration : cues[i].time + 4;
    }
  }

  return cues;
}

/**
 * Computes the continuous vertical scroll index (`floatIndex`) and active cue index
 * for a lyric timeline at playback time `currentTime`.
 * @param {Array<{ time: number, endTime: number }>} timeline
 * @param {number} currentTime
 * @param {number} [duration]
 * @returns {{ activeIndex: number, floatIndex: number }}
 */
export function getLyricScrollPosition(timeline, currentTime, duration = 0) {
  if (!Array.isArray(timeline) || !timeline.length) {
    return { activeIndex: -1, floatIndex: 0 };
  }

  const t = Math.max(0, Number.isFinite(currentTime) ? currentTime : 0);
  const eps = 0.02;

  let lo = 0;
  let hi = timeline.length - 1;
  let idx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].time <= t + eps) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (idx < 0) {
    if (timeline[0].time > 0.05) {
      const pre = Math.max(0, Math.min(1, t / timeline[0].time));
      return { activeIndex: -1, floatIndex: -0.35 * (1 - pre) };
    }
    return { activeIndex: -1, floatIndex: 0 };
  }

  if (idx >= timeline.length - 1) {
    return { activeIndex: idx, floatIndex: idx };
  }

  const cue = timeline[idx];
  const end = Number.isFinite(cue.endTime) && cue.endTime > cue.time ? cue.endTime : duration;
  const span = Math.max(0.1, end - cue.time);
  const p = Math.max(0, Math.min(1, (t - cue.time) / span));
  return { activeIndex: idx, floatIndex: idx + p };
}

/**
 * Computes the vertical translateY offset (in px) for a scrollable lyric roll with
 * variable-height wrapped rows, keeping `floatIdx` aligned at `anchorRatio` of viewportHeight.
 * @param {Array<number>} rowCenters
 * @param {number} floatIdx
 * @param {number} viewportHeight
 * @param {number} [anchorRatio]
 * @returns {number}
 */
export function computeVariableScrollTranslateY(rowCenters, floatIdx, viewportHeight, anchorRatio = 0.36) {
  if (!Array.isArray(rowCenters) || !rowCenters.length || !(viewportHeight > 0)) return 0;
  const maxIdx = rowCenters.length - 1;
  const clamped = Math.max(0, Math.min(maxIdx, Number(floatIdx) || 0));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(maxIdx, i0 + 1);
  const frac = clamped - i0;
  const targetY = rowCenters[i0] + (rowCenters[i1] - rowCenters[i0]) * frac;
  const anchorY = viewportHeight * anchorRatio;
  return Math.round((anchorY - targetY) * 10) / 10;
}

/**
 * Extracts every sung lyric line (including standalone lines without chords above them)
 * from a pasted Chord & Lyrics sheet, tagged with its `[Section]` label, while stripping
 * chord lines, section headers, and UG metadata/tab noise.
 * @param {string} rawText
 * @returns {Array<{ index: number, section: string, text: string }>}
 */
export function extractLyricLinesFromSheet(rawText) {
  if (!rawText) return [];
  const lines = String(rawText)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .split('\n');

  let currentSection = '';
  const result = [];

  for (const rawLine of lines) {
    if (result.length >= 200) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const header = extractSectionHeader(rawLine);
    if (header !== null) {
      currentSection = header;
      continue;
    }

    if (
      CAPO_LINE_REGEX.test(rawLine) ||
      TAB_LINE_REGEX.test(rawLine) ||
      UG_META_LINE_REGEX.test(rawLine) ||
      DIAGRAM_LINE_REGEX.test(rawLine) ||
      TUNING_STRING_HEADER_REGEX.test(rawLine)
    ) {
      continue;
    }

    const cls = classifyChordLine(rawLine);
    if (cls.isChordLine) {
      if (cls.inlineSection) {
        currentSection = cls.inlineSection;
      }
      continue;
    }

    const intlCls = classifyCleaningChordLine(rawLine, { convertHToB: false });
    if (intlCls.isChordLine) continue;

    result.push({
      index: result.length,
      section: currentSection,
      text: trimmed.slice(0, 180)
    });
  }

  return result;
}

/**
 * Converts AI vocal-aligned lyric timestamps into a smooth teleprompter timeline
 * compatible with `getLyricScrollPosition()`, applying `offsetSeconds` and inserting
 * subtle instrumental cues for long intro/solo gaps.
 * @param {Array<{ time: number, endTime?: number, text: string, section?: string }>} list
 * @param {number} [duration]
 * @param {number} [offsetSeconds]
 * @returns {Array<{ time: number, endTime: number, text: string, section: string, isInstrumental: boolean }>}
 */
export function normalizeAiLyricTimeline(list, duration = 0, offsetSeconds = 0) {
  if (!Array.isArray(list) || !list.length) return [];
  const cap = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  const shift = Number.isFinite(Number(offsetSeconds)) ? Number(offsetSeconds) : 0;

  const cleaned = [];
  for (const item of list) {
    const rawTime = Number(item?.time);
    const text = String(item?.text || '').trim().slice(0, 180);
    if (!Number.isFinite(rawTime) || !text) continue;

    const shifted = Math.max(0, Math.min(cap, rawTime + shift));
    const rawEnd = Number(item?.endTime);
    const shiftedEnd = Number.isFinite(rawEnd) && rawEnd > rawTime
      ? Math.min(cap, Math.max(shifted + 0.5, rawEnd + shift))
      : shifted + 2;

    cleaned.push({
      time: Math.round(shifted * 100) / 100,
      endTime: Math.round(shiftedEnd * 100) / 100,
      text,
      section: String(item?.section || '').trim().slice(0, 48),
      isInstrumental: false
    });
  }

  if (!cleaned.length) return [];
  cleaned.sort((a, b) => a.time - b.time);

  const timeline = [];
  let lastSection = '';

  if (cleaned[0].time >= 4) {
    timeline.push({
      time: 0,
      endTime: cleaned[0].time,
      text: '♪ Intro',
      section: 'Intro',
      isInstrumental: true,
      isSectionHeader: false
    });
  }

  for (let i = 0; i < cleaned.length; i += 1) {
    const cur = cleaned[i];
    if (i > 0) {
      const prev = cleaned[i - 1];
      const gap = cur.time - prev.endTime;
      if (gap >= 7) {
        const instTime = Math.round((prev.endTime + 0.4) * 100) / 100;
        if (instTime < cur.time - 1.2) {
          timeline.push({
            time: instTime,
            endTime: cur.time,
            text: '♪ Instrumental',
            section: '',
            isInstrumental: true,
            isSectionHeader: false
          });
        }
      }
    }

    if (cur.section && cur.section !== lastSection) {
      const prevTime = timeline.length ? timeline[timeline.length - 1].time : null;
      timeline.push({
        time: computeSectionHeaderTime(prevTime, cur.time),
        endTime: cur.time,
        text: `[${cur.section}]`,
        section: cur.section,
        isInstrumental: false,
        isSectionHeader: true
      });
      lastSection = cur.section;
    }

    timeline.push({ ...cur, isInstrumental: false, isSectionHeader: false });
  }

  for (let i = 0; i < timeline.length; i += 1) {
    if (i < timeline.length - 1) {
      timeline[i].endTime = Math.max(timeline[i].time + 0.05, timeline[i + 1].time);
    } else {
      timeline[i].endTime =
        Number.isFinite(duration) && duration > timeline[i].time
          ? duration
          : timeline[i].time + 4;
    }
  }

  return timeline;
}

/**
 * Converts AI vocal-aligned lyric lines into `N.C.` chord/lyric entries so
 * lyrics-only songs can be saved in `mt_songs.chords` for all band members
 * and recognized cleanly by `getSongPrompterFlags()` and `buildLyricTimeline()`.
 * @param {Array<{ time: number, endTime?: number, text: string, section?: string }>} aiLyrics
 * @param {number} [duration]
 * @param {number} [offsetSeconds]
 * @returns {Array<object>}
 */
export function aiLyricsToChordEntries(aiLyrics, duration = 0, offsetSeconds = 0) {
  const timeline = normalizeAiLyricTimeline(aiLyrics, duration, offsetSeconds);
  const raw = [];
  for (const cue of timeline) {
    if (cue.isInstrumental || cue.isSectionHeader) continue;
    const lyric = String(cue.text || '').trim().slice(0, 160);
    if (!lyric) continue;
    raw.push({
      time: cue.time,
      chord: 'N.C.',
      lyric,
      section: cue.section || '',
      col: 0,
      nextCol: 0
    });
  }
  return normalizeChords(raw, duration);
}
