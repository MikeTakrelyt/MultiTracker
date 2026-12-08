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
  let sheetLineId = 0;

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

    sheetLineId += 1;
    for (let k = 0; k < classified.tokens.length && items.length < MAX_CHORDS; k += 1) {
      const tok = classified.tokens[k];
      const nextCol = k + 1 < classified.tokens.length ? classified.tokens[k + 1].col : lyricLine.length;
      items.push({
        index: items.length,
        chord: tok.chord,
        section: currentSection,
        lyric: lyricLine,
        col: tok.col,
        nextCol,
        sheetLineId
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

function parseChordFeatures(rawChord) {
  const clean = normalizeChordSymbol(rawChord);
  if (!clean || isNoChord(clean)) {
    return { isNc: true, norm: NO_CHORD_LABEL, rootSemi: -1, family: 'nc', bassSemi: -1 };
  }
  const match = clean.match(/^([A-Ga-g])([#b]?)(.*?)(?:\/([A-Ga-g])([#b]?))?$/);
  if (!match) {
    return { isNc: false, norm: clean, rootSemi: -1, family: 'other', bassSemi: -1 };
  }
  const [, rootL, rootAcc, suffixRaw, bassL, bassAcc] = match;
  const rootSemi = NOTE_TO_INDEX[`${rootL.toUpperCase()}${rootAcc === 'b' ? 'B' : rootAcc}`] ?? -1;
  const bassSemi = bassL
    ? (NOTE_TO_INDEX[`${bassL.toUpperCase()}${bassAcc === 'b' ? 'B' : bassAcc}`] ?? -1)
    : -1;
  const suffix = String(suffixRaw || '').toLowerCase();
  let family = 'maj';
  if (/^(?:dim|hdim|m7b5|o)/.test(suffix)) {
    family = 'dim';
  } else if (/^(?:aug|\+)/.test(suffix)) {
    family = 'aug';
  } else if (/^(?:sus|7sus)/.test(suffix)) {
    family = 'sus';
  } else if (/^m(?:$|[^a-z]|aj)/.test(suffix) && !suffix.startsWith('maj')) {
    family = 'min';
  }
  return { isNc: false, norm: clean, rootSemi, family, bassSemi };
}

function scoreChordPair(sheetFeat, detFeat) {
  if (sheetFeat.norm === detFeat.norm) return 4;
  if (sheetFeat.isNc || detFeat.isNc) return -2;
  if (sheetFeat.rootSemi < 0 || detFeat.rootSemi < 0) return -1.5;

  if (sheetFeat.rootSemi === detFeat.rootSemi) {
    return sheetFeat.family === detFeat.family ? 3 : 1.5;
  }
  if (sheetFeat.bassSemi >= 0 && sheetFeat.bassSemi === detFeat.rootSemi) {
    return 1.2;
  }
  const diff = (detFeat.rootSemi - sheetFeat.rootSemi + 12) % 12;
  if (
    (diff === 3 && sheetFeat.family === 'min' && detFeat.family === 'maj') ||
    (diff === 9 && sheetFeat.family === 'maj' && detFeat.family === 'min')
  ) {
    return 0.5;
  }
  return -1.5;
}

function normalizeLyricMatchText(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9äöüß]+/g, ' ')
    .trim();
}

function lyricMatchScore(targetNorm, candidateNorm) {
  if (!targetNorm || !candidateNorm) return 0;
  if (targetNorm === candidateNorm) return 1;
  const aWords = targetNorm.split(' ').filter(Boolean);
  const bWords = candidateNorm.split(' ').filter(Boolean);
  if (!aWords.length || !bWords.length) return 0;

  const bSet = new Set(bWords);
  let shared = 0;
  for (const w of aWords) {
    if (bSet.has(w)) shared += 1;
  }
  return shared / Math.max(aWords.length, bWords.length);
}

/**
 * Places parsed chord-sheet items onto AI-aligned vocal lyric timestamps using column positions
 * inside each sung line, and distributes unanchored `[Intro]`/`[Solo]`/`[Outro]` blocks evenly
 * across the surrounding musical gaps.
 * @param {Array<{ chord: string, lyric?: string, section?: string, col?: number, nextCol?: number, sheetLineId?: number }>} sheetItems
 * @param {Array<{ time: number, endTime?: number, text: string, isInstrumental?: boolean, isSectionHeader?: boolean }>} aiLyrics
 * @param {number} [duration]
 * @param {number} [offsetSeconds]
 * @returns {{ chords: Array<object>, matchedLineCount: number, totalLyricBlocks: number, totalChords: number }}
 */
export function buildChordsFromSheetAndAiLyrics(sheetItems, aiLyrics, duration = 0, offsetSeconds = 0) {
  const items = Array.isArray(sheetItems) ? sheetItems.slice(0, MAX_CHORDS) : [];
  if (!items.length) {
    return { chords: [], matchedLineCount: 0, totalLyricBlocks: 0, totalChords: 0 };
  }

  const maxDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const cap = maxDur > 0 ? maxDur : Infinity;
  const shift = Number.isFinite(Number(offsetSeconds)) ? Number(offsetSeconds) : 0;

  const aiLines = [];
  for (const row of Array.isArray(aiLyrics) ? aiLyrics : []) {
    if (row?.isInstrumental || row?.isSectionHeader) continue;
    const rawT = Number(row?.time);
    const text = String(row?.text || '').trim();
    if (!Number.isFinite(rawT) || !text) continue;
    const shiftedT = Math.max(0, Math.min(cap, Math.round((rawT + shift) * 100) / 100));
    const rawEnd = Number(row?.endTime);
    const shiftedEnd =
      Number.isFinite(rawEnd) && rawEnd > rawT
        ? Math.max(shiftedT + 0.5, Math.min(cap, Math.round((rawEnd + shift) * 100) / 100))
        : Math.min(cap, shiftedT + 2.5);
    aiLines.push({
      time: shiftedT,
      endTime: shiftedEnd,
      text,
      norm: normalizeLyricMatchText(text)
    });
  }
  aiLines.sort((a, b) => a.time - b.time);
  for (let i = 0; i < aiLines.length - 1; i += 1) {
    const nextStart = aiLines[i + 1].time;
    if (nextStart > aiLines[i].time + 0.25) {
      aiLines[i].endTime = Math.min(aiLines[i].endTime, nextStart - 0.05);
    }
    aiLines[i].endTime = Math.max(aiLines[i].time + 0.35, aiLines[i].endTime);
  }

  // Group sheet items into ordered blocks (one block per chord+lyric line, or consecutive instrumental chords).
  const blocks = [];
  for (const item of items) {
    const lyricText = String(item?.lyric || '').trimEnd();
    const prev = blocks[blocks.length - 1];
    if (!lyricText.trim()) {
      if (prev && prev.type === 'inst') {
        prev.items.push(item);
      } else {
        blocks.push({ type: 'inst', lyric: '', items: [item], matchedLine: null });
      }
      continue;
    }

    const sameLine =
      prev &&
      prev.type === 'lyric' &&
      (item.sheetLineId !== undefined && prev.sheetLineId !== undefined
        ? item.sheetLineId === prev.sheetLineId
        : lyricText === prev.lyric && (Number(item.col) || 0) > prev.lastCol);

    if (sameLine) {
      prev.items.push(item);
      prev.lastCol = Number(item.col) || 0;
    } else {
      blocks.push({
        type: 'lyric',
        lyric: lyricText,
        norm: normalizeLyricMatchText(lyricText),
        sheetLineId: item.sheetLineId,
        lastCol: Number(item.col) || 0,
        items: [item],
        matchedLine: null
      });
    }
  }

  const totalLyricBlocks = blocks.filter((b) => b.type === 'lyric').length;
  if (!aiLines.length) {
    return { chords: [], matchedLineCount: 0, totalLyricBlocks, totalChords: 0 };
  }

  // Monotonically match sheet lyric blocks against AI-timed lyric lines.
  let aiCursor = 0;
  let matchedLineCount = 0;
  for (const block of blocks) {
    if (block.type !== 'lyric' || !block.norm) continue;
    const winEnd = Math.min(aiLines.length, aiCursor + 12);
    let bestIdx = -1;
    let bestScore = 0;

    for (let k = aiCursor; k < winEnd; k += 1) {
      const score = lyricMatchScore(block.norm, aiLines[k].norm);
      if (score === 1) {
        bestIdx = k;
        bestScore = 1;
        break;
      }
      if (score >= 0.7 && score > bestScore) {
        bestScore = score;
        bestIdx = k;
      }
    }

    // Fallback global scan if earlier chorus/verse skip pushed aiCursor out of window.
    if (bestIdx === -1) {
      for (let k = aiCursor; k < aiLines.length; k += 1) {
        if (aiLines[k].norm === block.norm) {
          bestIdx = k;
          bestScore = 1;
          break;
        }
      }
    }

    if (bestIdx !== -1 && bestScore >= 0.7) {
      block.matchedLine = aiLines[bestIdx];
      aiCursor = bestIdx + 1;
      matchedLineCount += 1;
    }
  }

  const anchorIndices = [];
  for (let b = 0; b < blocks.length; b += 1) {
    if (blocks[b].matchedLine) anchorIndices.push(b);
  }
  if (!anchorIndices.length) {
    return { chords: [], matchedLineCount: 0, totalLyricBlocks, totalChords: 0 };
  }

  const blockTimes = blocks.map(() => []);

  // Place chords inside matched lyric blocks proportionally by character column.
  for (const bIdx of anchorIndices) {
    const block = blocks[bIdx];
    const startT = block.matchedLine.time;
    const endT = Math.max(startT + 0.5, block.matchedLine.endTime);
    const span = endT - startT;
    const lastCol = Math.max(...block.items.map((it) => Number(it.col) || 0));
    const lyricLen = Math.max(block.lyric.trimEnd().length, lastCol + 2, 1);

    const times = [];
    for (let k = 0; k < block.items.length; k += 1) {
      const col = Math.max(0, Number(block.items[k].col) || 0);
      let t =
        k === 0 && col <= 2
          ? startT
          : startT + Math.min(0.94, col / lyricLen) * span;
      if (k > 0 && t < times[k - 1] + 0.15) {
        t = times[k - 1] + 0.15;
      }
      times.push(Math.max(0, Math.min(cap, Math.round(t * 100) / 100)));
    }
    blockTimes[bIdx] = times;
  }

  const distributeAcrossGap = (startBlockIdx, endBlockIdx, gapStart, gapEnd) => {
    let totalGapChords = 0;
    for (let b = startBlockIdx; b < endBlockIdx; b += 1) {
      totalGapChords += blocks[b].items.length;
    }
    if (!totalGapChords) return;
    const safeStart = Math.max(0, gapStart);
    const safeEnd = Math.max(safeStart + totalGapChords * 0.25, gapEnd);
    const step = (safeEnd - safeStart) / Math.max(1, totalGapChords);

    let offsetIdx = 0;
    for (let b = startBlockIdx; b < endBlockIdx; b += 1) {
      const arr = [];
      for (let k = 0; k < blocks[b].items.length; k += 1) {
        const t = Math.min(cap, safeStart + offsetIdx * step);
        arr.push(Math.round(t * 100) / 100);
        offsetIdx += 1;
      }
      blockTimes[b] = arr;
    }
  };

  // Leading unanchored blocks ([Intro] or unmatched top lines).
  const firstAnchor = anchorIndices[0];
  if (firstAnchor > 0) {
    let leadCount = 0;
    for (let b = 0; b < firstAnchor; b += 1) leadCount += blocks[b].items.length;
    const tFirst = blocks[firstAnchor].matchedLine.time;
    const leadStart =
      tFirst <= 2
        ? 0
        : Math.max(0, tFirst - Math.min(tFirst - 0.2, Math.max(leadCount * 2.0, tFirst * 0.8)));
    const leadEnd = Math.max(leadStart + 0.2, tFirst - 0.25);
    distributeAcrossGap(0, firstAnchor, leadStart, leadEnd);
  }

  // Inter-anchor gaps ([Solo], [Instrumental], or unmatched lyric lines).
  for (let a = 0; a < anchorIndices.length - 1; a += 1) {
    const leftAnchor = anchorIndices[a];
    const rightAnchor = anchorIndices[a + 1];
    if (rightAnchor - leftAnchor <= 1) continue;
    const leftTimes = blockTimes[leftAnchor];
    const prevEnd = Math.max(
      blocks[leftAnchor].matchedLine.endTime,
      leftTimes.length ? leftTimes[leftTimes.length - 1] + 0.35 : 0
    );
    const nextStart = blocks[rightAnchor].matchedLine.time;
    distributeAcrossGap(leftAnchor + 1, rightAnchor, prevEnd + 0.15, Math.max(prevEnd + 0.3, nextStart - 0.2));
  }

  // Trailing unanchored blocks ([Outro] etc.).
  const lastAnchor = anchorIndices[anchorIndices.length - 1];
  if (lastAnchor < blocks.length - 1) {
    let tailCount = 0;
    for (let b = lastAnchor + 1; b < blocks.length; b += 1) tailCount += blocks[b].items.length;
    const lastTimes = blockTimes[lastAnchor];
    const prevEnd = Math.max(
      blocks[lastAnchor].matchedLine.endTime,
      lastTimes.length ? lastTimes[lastTimes.length - 1] + 0.35 : 0
    );
    const gapStart = prevEnd + 0.2;
    const gapEnd =
      maxDur > gapStart + 0.5
        ? Math.min(maxDur - 0.5, gapStart + Math.max(tailCount * 2.5, (maxDur - gapStart) * 0.8))
        : gapStart + tailCount * 2.5;
    distributeAcrossGap(lastAnchor + 1, blocks.length, gapStart, gapEnd);
  }

  const rawChords = [];
  let prevTime = -0.15;
  for (let b = 0; b < blocks.length; b += 1) {
    const block = blocks[b];
    const times = blockTimes[b];
    for (let k = 0; k < block.items.length; k += 1) {
      const src = block.items[k];
      let t = Math.max(0, Math.round((Number(times[k]) || 0) * 100) / 100);
      if (t < prevTime + 0.15) {
        t = Math.round((prevTime + 0.15) * 100) / 100;
      }
      if (maxDur > 0 && t > maxDur) {
        t = maxDur;
      }
      prevTime = t;
      rawChords.push({
        id: `ch-${Date.now()}-${rawChords.length}-${Math.random().toString(36).slice(2, 6)}`,
        time: t,
        chord: normalizeChordSymbol(src.chord) || NO_CHORD_LABEL,
        lyric: String(src.lyric || ''),
        section: String(src.section || ''),
        col: Number(src.col) || 0,
        nextCol: Number(src.nextCol) || 0
      });
    }
  }

  const normalized = normalizeChords(rawChords, maxDur);
  return {
    chords: normalized,
    matchedLineCount,
    totalLyricBlocks,
    totalChords: normalized.length
  };
}

/**
 * Aligns parsed chord-sheet items (keeping exact labels like `F/C`, `G6`, `C/Bb`, lyrics, and sections)
 * against audio-detected chords via position-aware Needleman-Wunsch alignment + monotonic interpolation.
 * Guards against partial audio detection coverage so a short snippet cannot compress an entire song sheet.
 * @param {Array<{ chord: string, lyric?: string, section?: string, col?: number, nextCol?: number }>} sheetItems
 * @param {Array<{ time: number, endTime?: number, chord: string }>} detectedChords
 * @param {number} [duration]
 * @returns {{ chords: Array<object>, matchedCount: number, totalSheet: number, isPartial: boolean, coverageSeconds: number }}
 */
export function alignSheetChordsToDetected(sheetItems, detectedChords, duration = 0) {
  const items = Array.isArray(sheetItems) ? sheetItems.slice(0, MAX_CHORDS) : [];
  if (!items.length) {
    return { chords: [], matchedCount: 0, totalSheet: 0, isPartial: false, coverageSeconds: 0 };
  }

  let detFiltered = (Array.isArray(detectedChords) ? detectedChords : [])
    .filter((d) => Number.isFinite(Number(d?.time)) && !isNoChord(d?.chord))
    .map((d) => ({
      time: Math.max(0, Number(d.time)),
      endTime: Number.isFinite(Number(d.endTime)) ? Math.max(Number(d.time), Number(d.endTime)) : Number(d.time),
      chord: normalizeChordSymbol(d.chord),
      feat: parseChordFeatures(d.chord)
    }))
    .sort((a, b) => a.time - b.time);

  // Drop sub-0.35s micro-blips when plenty of chords exist so noise frames don't fragment alignment.
  if (detFiltered.length > 10) {
    const filteredLong = detFiltered.filter(
      (d, idx) => idx === detFiltered.length - 1 || d.endTime <= d.time || d.endTime - d.time >= 0.35
    );
    if (filteredLong.length >= 4) {
      detFiltered = filteredLong;
    }
  }

  const maxDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const detFirst = detFiltered.length ? detFiltered[0].time : 0;
  const detLast = detFiltered.length
    ? Math.max(...detFiltered.map((d) => Math.max(d.time, d.endTime)))
    : maxDur || items.length * 2;
  const isPartial = Boolean(maxDur > 30 && detFiltered.length > 0 && detLast > 0 && detLast < maxDur * 0.5);

  const M = items.length;
  const alignM = isPartial
    ? Math.max(1, Math.min(M, Math.round(M * (detLast / maxDur) * 1.15)))
    : M;
  const N = detFiltered.length;
  const sheetFeats = items.map((item) => parseChordFeatures(item.chord));
  const matchedTimes = new Array(M).fill(null);
  let matchedCount = 0;

  if (N > 0) {
    const GAP_SHEET = -0.8;
    const GAP_DET = -0.4;
    const stride = N + 1;
    const dp = new Float32Array((alignM + 1) * stride);
    const dir = new Uint8Array((alignM + 1) * stride);
    const detSpan = Math.max(1, detLast - detFirst);

    const calcPairScore = (iIdx, jIdx) => {
      const base = scoreChordPair(sheetFeats[iIdx], detFiltered[jIdx].feat);
      const expectedFrac = alignM > 1 ? iIdx / (alignM - 1) : 0;
      const detFrac = (detFiltered[jIdx].time - detFirst) / detSpan;
      const posDiff = Math.abs(expectedFrac - detFrac);
      const posPenalty = posDiff > 0.2 ? (posDiff - 0.2) * 6 : 0;
      return base - posPenalty;
    };

    for (let i = 1; i <= alignM; i += 1) {
      dp[i * stride] = i * GAP_SHEET;
      dir[i * stride] = 2;
    }
    for (let j = 1; j <= N; j += 1) {
      dp[j] = j * GAP_DET;
      dir[j] = 3;
    }

    for (let i = 1; i <= alignM; i += 1) {
      const rowOff = i * stride;
      const prevOff = (i - 1) * stride;
      for (let j = 1; j <= N; j += 1) {
        const pairScore = calcPairScore(i - 1, j - 1);
        const diag = dp[prevOff + j - 1] + pairScore;
        const up = dp[prevOff + j] + GAP_SHEET;
        const left = dp[rowOff + j - 1] + GAP_DET;

        if (diag >= up && diag >= left) {
          dp[rowOff + j] = diag;
          dir[rowOff + j] = 1;
        } else if (up >= left) {
          dp[rowOff + j] = up;
          dir[rowOff + j] = 2;
        } else {
          dp[rowOff + j] = left;
          dir[rowOff + j] = 3;
        }
      }
    }

    let i = alignM;
    let j = N;
    while (i > 0 || j > 0) {
      const step = dir[i * stride + j];
      if (step === 1 && i > 0 && j > 0) {
        if (calcPairScore(i - 1, j - 1) > 0) {
          matchedTimes[i - 1] = detFiltered[j - 1].time;
          matchedCount += 1;
        }
        i -= 1;
        j -= 1;
      } else if (step === 2 && i > 0) {
        i -= 1;
      } else if (j > 0) {
        j -= 1;
      } else {
        i -= 1;
      }
    }
  }

  // Monotonically interpolate unmatched items across the covered range, and spread uncovered suffix across the rest of the song.
  const times = [...matchedTimes];
  const anchorIndices = [];
  for (let i = 0; i < alignM; i += 1) {
    if (times[i] !== null) anchorIndices.push(i);
  }

  const coveredEnd = isPartial ? detLast : maxDur > detFirst ? Math.min(maxDur - 0.5, detLast) : detLast;
  if (!anchorIndices.length) {
    const span = Math.max(alignM * 0.25, coveredEnd - detFirst);
    for (let i = 0; i < alignM; i += 1) {
      times[i] = detFirst + (alignM > 1 ? (i / alignM) * span : 0);
    }
  } else {
    const firstIdx = anchorIndices[0];
    if (firstIdx > 0) {
      const tFirst = times[firstIdx];
      const leadStart = detFirst < tFirst ? detFirst : Math.max(0, tFirst - firstIdx * 1.5);
      for (let i = 0; i < firstIdx; i += 1) {
        times[i] = leadStart + (i / firstIdx) * (tFirst - leadStart);
      }
    }

    for (let a = 0; a < anchorIndices.length - 1; a += 1) {
      const startIdx = anchorIndices[a];
      const endIdx = anchorIndices[a + 1];
      const gap = endIdx - startIdx;
      if (gap <= 1) continue;
      const tA = times[startIdx];
      const tB = times[endIdx];
      for (let i = startIdx + 1; i < endIdx; i += 1) {
        times[i] = tA + ((i - startIdx) / gap) * (tB - tA);
      }
    }

    const lastIdx = anchorIndices[anchorIndices.length - 1];
    if (lastIdx < alignM - 1) {
      const tLast = times[lastIdx];
      const tailMissing = alignM - 1 - lastIdx;
      const tailEnd = Math.max(tLast + tailMissing * 1.5, coveredEnd);
      const steps = tailMissing + 1;
      for (let i = lastIdx + 1; i < alignM; i += 1) {
        times[i] = tLast + ((i - lastIdx) / steps) * (tailEnd - tLast);
      }
    }
  }

  if (alignM < M) {
    const suffixCount = M - alignM;
    const suffixStart = Math.max(detLast, Number(times[alignM - 1]) || 0);
    const suffixEnd =
      maxDur > suffixStart + 1 ? maxDur - 0.5 : suffixStart + suffixCount * 2.5;
    const span = Math.max(suffixCount * 0.3, suffixEnd - suffixStart);
    for (let i = alignM; i < M; i += 1) {
      times[i] = suffixStart + ((i - alignM) / suffixCount) * span;
    }
  }

  const rawChords = [];
  let prevTime = -0.15;
  for (let i = 0; i < M; i += 1) {
    let t = Math.max(0, Math.round((Number(times[i]) || 0) * 100) / 100);
    if (t < prevTime + 0.15) {
      t = Math.round((prevTime + 0.15) * 100) / 100;
    }
    if (maxDur > 0 && t > maxDur) {
      t = maxDur;
    }
    prevTime = t;

    const src = items[i];
    rawChords.push({
      id: `ch-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      time: t,
      chord: normalizeChordSymbol(src.chord) || NO_CHORD_LABEL,
      lyric: String(src.lyric || ''),
      section: String(src.section || ''),
      col: Number(src.col) || 0,
      nextCol: Number(src.nextCol) || 0
    });
  }

  return {
    chords: normalizeChords(rawChords, maxDur),
    matchedCount,
    totalSheet: M,
    isPartial,
    coverageSeconds: detLast
  };
}
