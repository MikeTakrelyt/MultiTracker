const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const FOLDER_REGEX = /^[a-z0-9]{6}-[A-Za-z0-9]{1,7}$/;
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
const PROFILE_CACHE_TTL_MS = 15_000;
const PROFILE_CACHE_MAX = 200;
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';
const GEMINI_ALIGN_MODEL = 'gemini-4-hydrogen';
const MAX_AI_AUDIO_BYTES = 14 * 1024 * 1024;
const MAX_AI_LYRIC_LINES = 200;
const KLANGIO_API_BASE = 'https://api.klang.io';
const MAX_KLANGIO_AUDIO_BYTES = 25 * 1024 * 1024;
const KLANGIO_VOCABS = new Set(['root', 'major-minor', 'full']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KLANGIO_SHARP_NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KLANGIO_FLAT_NOTES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const KLANGIO_FLAT_ROOTS = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb']);
const KLANGIO_NOTE_TO_SEMITONE = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4,
  'E#': 5, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11
};
const KLANGIO_HARTE_INTERVALS = {
  '1': 0, b2: 1, '2': 2, '#2': 3, b3: 3, '3': 4, '4': 5, '#4': 6,
  b5: 6, '5': 7, '#5': 8, b6: 8, '6': 9, bb7: 9, b7: 10, '7': 11,
  b9: 1, '9': 2, '#9': 3, '11': 5, '#11': 6, b13: 8, '13': 9
};

let cachedJwks = null;
let cachedJwksExpiry = 0;
const memberProfileCache = new Map();
const inFlightMemberLookups = new Map();

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Generates a folder name with a 6-char random prefix and the first 7 alphanumeric
 * characters of the song title (e.g., "Black Chandelier" -> "b5j432-BlackCh").
 * @param {string} title
 * @returns {string}
 */
export function createSongFolder(title) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let prefix = '';
  for (let i = 0; i < bytes.length; i += 1) {
    prefix += alphabet[bytes[i] % alphabet.length];
  }

  const normalized = String(title || '')
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/Ä/g, 'Ae')
    .replace(/Ö/g, 'Oe')
    .replace(/Ü/g, 'Ue')
    .replace(/ß/g, 'ss')
    .replace(/[^A-Za-z0-9]/g, '');

  const slug = normalized.slice(0, 7) || 'Song';
  return `${prefix}-${slug}`;
}

function sanitizeFilename(raw) {
  const base = String(raw || '').split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/\.\.+/g, '.')
    .replace(/[^\w.\-() äöüÄÖÜß]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `stem_${Date.now()}.mp3`;
  }
  return cleaned.slice(0, 140);
}

function base64UrlToUint8Array(b64url) {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const b64 = (b64url + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeJwtPart(b64url) {
  const bytes = base64UrlToUint8Array(b64url);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function getFirebaseJwks() {
  const now = Date.now();
  if (cachedJwks && now < cachedJwksExpiry) {
    return cachedJwks;
  }

  const res = await fetch(JWKS_URL);
  if (!res.ok) {
    throw new Error('Failed to fetch Firebase public keys.');
  }

  const data = await res.json();
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 300_000;

  cachedJwks = data.keys || [];
  cachedJwksExpiry = now + Math.max(60_000, ttlMs);
  return cachedJwks;
}

async function verifyFirebaseToken(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw httpError(401, 'Fehlendes Authorization-Bearer-Token.');
  }

  const token = match[1].trim();
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw httpError(401, 'Ungültiges JWT-Format.');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header = decodeJwtPart(headerB64);
    payload = decodeJwtPart(payloadB64);
  } catch {
    throw httpError(401, 'Token konnte nicht gelesen werden.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw httpError(401, 'Nicht unterstützter Token-Algorithmus.');
  }

  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) {
    throw httpError(401, 'Token-Audience stimmt nicht überein.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw httpError(401, 'Token-Issuer stimmt nicht überein.');
  }
  if (!payload.sub || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw httpError(401, 'Token ist abgelaufen.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw httpError(401, 'Ungültiger Token-Zeitstempel.');
  }

  const jwks = await getFirebaseJwks();
  const jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) {
    throw httpError(401, 'Signatur-Schlüssel nicht gefunden.');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToUint8Array(sigB64);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signingInput);
  if (!valid) {
    throw httpError(401, 'Ungültige Token-Signatur.');
  }

  return { token, payload };
}

function isBootstrapAdmin(payload, env) {
  const email = String(payload.email || '').toLowerCase();
  const allowedAdmins = String(env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return Boolean(payload.email_verified && allowedAdmins.includes(email));
}

async function fetchMemberProfileFromFirestore(token, uid, env) {
  const now = Date.now();
  const cached = memberProfileCache.get(uid);
  if (cached && cached.expiresAt > now) {
    return cached.profile;
  }
  if (cached) {
    memberProfileCache.delete(uid);
  }

  if (inFlightMemberLookups.has(uid)) {
    return inFlightMemberLookups.get(uid);
  }

  const lookupPromise = (async () => {
    const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
    const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/mt_users/${encodeURIComponent(uid)}`;
    const res = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 404 || res.status === 403) {
      return null;
    }
    if (!res.ok) {
      throw httpError(502, `Mitglieder-Prüfung fehlgeschlagen (HTTP ${res.status}).`);
    }
    const data = await res.json();
    const status = String(data?.fields?.status?.stringValue || '');
    const role = String(data?.fields?.role?.stringValue || 'member');
    const profile = { uid, status, role };

    if (status === 'approved') {
      if (memberProfileCache.size >= PROFILE_CACHE_MAX) {
        const oldestKey = memberProfileCache.keys().next().value;
        if (oldestKey !== undefined) memberProfileCache.delete(oldestKey);
      }
      memberProfileCache.set(uid, {
        profile,
        expiresAt: Date.now() + PROFILE_CACHE_TTL_MS
      });
    }
    return profile;
  })().finally(() => {
    inFlightMemberLookups.delete(uid);
  });

  inFlightMemberLookups.set(uid, lookupPromise);
  return lookupPromise;
}

async function verifyApprovedMember(token, payload, env) {
  if (isBootstrapAdmin(payload, env)) {
    return { uid: payload.sub, status: 'approved', role: 'admin' };
  }
  const profile = await fetchMemberProfileFromFirestore(token, payload.sub, env);
  if (profile?.status !== 'approved') {
    throw httpError(403, 'Dein Konto ist nicht für Band-Stems freigeschaltet.');
  }
  return profile;
}

async function verifyAdmin(token, payload, env) {
  if (isBootstrapAdmin(payload, env)) {
    return { uid: payload.sub, status: 'approved', role: 'admin' };
  }
  const profile = await fetchMemberProfileFromFirestore(token, payload.sub, env);
  if (profile?.status !== 'approved' || profile?.role !== 'admin') {
    throw httpError(403, 'Nur verifizierte Band-Admins dürfen Stems hochladen oder löschen.');
  }
  return profile;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const allowOrigin = allowed.includes('*')
    ? '*'
    : allowed.includes(origin)
      ? origin
      : allowed[0] || '*';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Type, ETag',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin, Authorization'
  };
}

function jsonResponse(body, status, request, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request, env)
    }
  });
}

function parseStemKeyFromPath(path) {
  const rawSubpath = path.slice('/stem/'.length);
  const slashIdx = rawSubpath.indexOf('/');
  if (slashIdx === -1) return null;

  const folder = rawSubpath.slice(0, slashIdx);
  const rawFile = rawSubpath.slice(slashIdx + 1);
  if (!FOLDER_REGEX.test(folder) || !rawFile || rawFile.includes('/')) {
    return null;
  }

  let filename;
  try {
    filename = decodeURIComponent(rawFile);
  } catch {
    return null;
  }

  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.length > 160) {
    return null;
  }
  return `${folder}/${filename}`;
}

function validateStemKey(rawKey) {
  const raw = String(rawKey || '').trim().replace(/^\/+/, '');
  const slashIdx = raw.indexOf('/');
  if (slashIdx === -1) return null;
  const folder = raw.slice(0, slashIdx);
  const filename = raw.slice(slashIdx + 1);
  if (!FOLDER_REGEX.test(folder)) return null;
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.length > 160) {
    return null;
  }
  return `${folder}/${filename}`;
}

function uint8ArrayToBase64(bytes) {
  const chunkSize = 0x8000;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode.apply(null, sub));
  }
  return btoa(chunks.join(''));
}

function inferAudioMimeType(key, httpContentType) {
  const ct = String(httpContentType || '').split(';')[0].trim().toLowerCase();
  if (ct && ct.startsWith('audio/') && ct !== 'audio/octet-stream') {
    return ct === 'audio/mpeg' ? 'audio/mp3' : ct;
  }
  const lower = String(key || '').toLowerCase();
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/m4a';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac')) return 'audio/aac';
  return 'audio/mp3';
}

function extractInteractionOutputText(interactionJson) {
  if (typeof interactionJson?.output_text === 'string') {
    return interactionJson.output_text;
  }
  const steps = Array.isArray(interactionJson?.steps) ? interactionJson.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.type === 'model_output' && Array.isArray(step.content)) {
      const texts = step.content
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text);
      if (texts.length) return texts.join('');
    }
  }
  return '';
}

async function handleAlignLyricsWithGemini(request, env) {
  if (!String(env.GEMINI_API_KEY || '').trim()) {
    return jsonResponse(
      { error: 'GEMINI_API_KEY Secret ist im Cloudflare Worker noch nicht gesetzt (npx wrangler secret put GEMINI_API_KEY).' },
      503,
      request,
      env
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
  }

  const stemKey = validateStemKey(body?.stemKey);
  if (!stemKey) {
    return jsonResponse({ error: 'Ungültiger R2-Stem-Pfad für Gesangsspur.' }, 400, request, env);
  }

  const rawLines = Array.isArray(body?.lines) ? body.lines : [];
  const normalizedLines = [];
  for (let i = 0; i < rawLines.length && normalizedLines.length < MAX_AI_LYRIC_LINES; i += 1) {
    const entry = rawLines[i];
    const text = String(entry?.text ?? '').trim().slice(0, 180);
    if (!text) continue;
    normalizedLines.push({
      index: normalizedLines.length,
      text,
      section: String(entry?.section ?? '').trim().slice(0, 48)
    });
  }
  if (!normalizedLines.length) {
    return jsonResponse({ error: 'Keine Textzeilen zum Synchronisieren übergeben.' }, 400, request, env);
  }

  const obj = await env.STEMS_BUCKET.get(stemKey);
  if (!obj) {
    return jsonResponse({ error: 'Gesangsspur nicht im R2-Bucket gefunden.' }, 404, request, env);
  }
  if (typeof obj.size === 'number' && obj.size > MAX_AI_AUDIO_BYTES) {
    return jsonResponse(
      { error: 'Die ausgewählte Spur ist größer als 14 MB (bitte MP3-Gesangsspur wählen).' },
      413,
      request,
      env
    );
  }

  const audioBuffer = await obj.arrayBuffer();
  if (audioBuffer.byteLength > MAX_AI_AUDIO_BYTES) {
    return jsonResponse(
      { error: 'Die ausgewählte Spur ist größer als 14 MB (bitte MP3-Gesangsspur wählen).' },
      413,
      request,
      env
    );
  }

  const base64Audio = uint8ArrayToBase64(new Uint8Array(audioBuffer));
  const mimeType = inferAudioMimeType(stemKey, obj.httpMetadata?.contentType);
  const duration = Number(body?.duration);
  const hasDuration = Number.isFinite(duration) && duration > 0;

  const numberedSheet = normalizedLines
    .map((l) => `${l.index}: ${l.section ? `[${l.section}] ` : ''}${l.text}`)
    .join('\n');

  const prompt = [
    'You are an audio-to-lyrics alignment assistant for live band rehearsal.',
    `Listen carefully to this isolated vocal track${hasDuration ? ` (total song duration ~${duration.toFixed(1)}s)` : ''}.`,
    'For each numbered lyric line below, find the exact timestamp in decimal seconds (e.g. 14.2) when the singer begins singing that line (startSeconds) and when that line finishes (endSeconds).',
    'Rules:',
    '1. Match the lines in chronological order from start to finish of the recording.',
    '2. Do NOT skip repeated chorus/verse lines: output an entry for every numbered index.',
    '3. Base timestamps strictly on when the voice actually sings the words (ignore silence/instrumental gaps).',
    '4. Only if a line is genuinely never sung anywhere in the audio, set startSeconds to -1.',
    '',
    'Lyric lines:',
    numberedSheet
  ].join('\n');

  const geminiPayload = {
    model: GEMINI_ALIGN_MODEL,
    store: false,
    input: [
      {
        type: 'user_input',
        content: [
          {
            type: 'audio',
            data: base64Audio,
            mime_type: mimeType
          },
          {
            type: 'text',
            text: prompt
          }
        ]
      }
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          lines: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                index: { type: 'integer' },
                startSeconds: { type: 'number' },
                endSeconds: { type: 'number' }
              },
              required: ['index', 'startSeconds']
            }
          }
        },
        required: ['lines']
      }
    }
  };

  let geminiRes;
  try {
    geminiRes = await fetch(GEMINI_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY
      },
      body: JSON.stringify(geminiPayload)
    });
  } catch (err) {
    console.log(JSON.stringify({ event: 'ai_align_lyrics_fetch_error', stemKey, message: err?.message || 'network' }));
    return jsonResponse({ error: 'Verbindung zur Gemini API fehlgeschlagen.' }, 502, request, env);
  }

  let interactionJson;
  try {
    interactionJson = await geminiRes.json();
  } catch {
    interactionJson = null;
  }

  if (!geminiRes.ok) {
    const apiErrMsg = interactionJson?.error?.message || `Gemini API Fehler (HTTP ${geminiRes.status})`;
    console.log(JSON.stringify({ event: 'ai_align_lyrics_error', status: geminiRes.status, stemKey, apiErrMsg }));
    return jsonResponse({ error: apiErrMsg }, geminiRes.status >= 400 && geminiRes.status < 500 ? geminiRes.status : 502, request, env);
  }

  const rawOutputText = extractInteractionOutputText(interactionJson);
  let parsedOutput;
  try {
    parsedOutput = JSON.parse(rawOutputText);
  } catch {
    console.log(JSON.stringify({ event: 'ai_align_lyrics_parse_error', stemKey }));
    return jsonResponse({ error: 'Gemini-Antwort konnte nicht als JSON geparst werden.' }, 502, request, env);
  }

  const maxCap = hasDuration ? duration : Infinity;
  const aligned = [];
  const seenIndices = new Set();
  const returnedRows = Array.isArray(parsedOutput?.lines) ? parsedOutput.lines : [];

  for (const row of returnedRows) {
    const idx = Math.trunc(Number(row?.index));
    const startSec = Number(row?.startSeconds);
    if (!Number.isFinite(idx) || idx < 0 || idx >= normalizedLines.length || seenIndices.has(idx)) continue;
    if (!Number.isFinite(startSec) || startSec < 0) continue;
    seenIndices.add(idx);

    const srcLine = normalizedLines[idx];
    const clampedStart = Math.max(0, Math.min(maxCap, Math.round(startSec * 100) / 100));
    const rawEnd = Number(row?.endSeconds);
    const clampedEnd = Number.isFinite(rawEnd) && rawEnd > clampedStart
      ? Math.min(maxCap, Math.round(rawEnd * 100) / 100)
      : clampedStart + 1.5;

    aligned.push({
      index: idx,
      time: clampedStart,
      endTime: clampedEnd,
      text: srcLine.text,
      section: srcLine.section
    });
  }

  aligned.sort((a, b) => a.index - b.index);
  for (let i = 1; i < aligned.length; i += 1) {
    if (aligned[i].time < aligned[i - 1].time) {
      aligned[i].time = aligned[i - 1].time;
    }
    if (aligned[i].endTime <= aligned[i].time) {
      aligned[i].endTime = aligned[i].time + 0.5;
    }
  }

  console.log(JSON.stringify({
    event: 'ai_align_lyrics_ok',
    model: GEMINI_ALIGN_MODEL,
    stemKey,
    inputLines: normalizedLines.length,
    matchedLines: aligned.length
  }));

  return jsonResponse(
    {
      model: GEMINI_ALIGN_MODEL,
      lines: aligned,
      matchedCount: aligned.length,
      totalInput: normalizedLines.length
    },
    200,
    request,
    env
  );
}

function normalizeRootNote(rawRoot) {
  const m = /^([A-Ga-g])([#b]?)$/.exec(String(rawRoot || '').trim());
  if (!m) return '';
  return m[1].toUpperCase() + m[2].toLowerCase();
}

function resolveHarteBass(rootNorm, rawBass) {
  const cleanBass = String(rawBass || '').trim();
  if (!cleanBass) return '';
  const directNote = normalizeRootNote(cleanBass);
  if (directNote) return directNote;

  const rootSemi = KLANGIO_NOTE_TO_SEMITONE[rootNorm];
  const degreeOffset = KLANGIO_HARTE_INTERVALS[cleanBass];
  if (rootSemi === undefined || degreeOffset === undefined) {
    return '';
  }
  const bassSemi = (rootSemi + degreeOffset) % 12;
  const preferFlat =
    cleanBass.startsWith('b') ||
    (!cleanBass.startsWith('#') && (rootNorm.includes('b') || KLANGIO_FLAT_ROOTS.has(rootNorm)));
  return (preferFlat ? KLANGIO_FLAT_NOTES : KLANGIO_SHARP_NOTES)[bassSemi];
}

function formatKlangioQuality(rawQuality) {
  let q = String(rawQuality || '').trim();
  if (!q) return '';
  q = q.replace(/\(([^)]+)\)/g, '$1');
  const exactMap = {
    maj: '',
    major: '',
    min: 'm',
    minor: 'm',
    m: 'm',
    maj7: 'maj7',
    major7: 'maj7',
    min7: 'm7',
    minor7: 'm7',
    m7: 'm7',
    '7': '7',
    dom7: '7',
    hdim7: 'm7b5',
    'hdim': 'm7b5',
    m7b5: 'm7b5',
    dim7: 'dim7',
    dim: 'dim',
    aug7: 'aug7',
    aug: 'aug',
    sus4: 'sus4',
    sus2: 'sus2',
    '7sus4': '7sus4',
    maj6: '6',
    '6': '6',
    min6: 'm6',
    m6: 'm6',
    maj9: 'maj9',
    min9: 'm9',
    m9: 'm9',
    '9': '9',
    min11: 'm11',
    maj11: 'maj11',
    '11': '11',
    min13: 'm13',
    maj13: 'maj13',
    '13': '13',
    minmaj7: 'mMaj7',
    'min/maj7': 'mMaj7',
    mMaj7: 'mMaj7',
    '5': '5',
    add9: 'add9',
    majadd9: 'add9',
    minadd9: 'madd9'
  };
  const lower = q.toLowerCase();
  if (lower in exactMap) return exactMap[lower];
  if (lower.startsWith('minor')) return `m${q.slice(5)}`;
  if (lower.startsWith('min')) return `m${q.slice(3)}`;
  if (lower.startsWith('major')) return q.slice(5);
  if (lower.startsWith('maj')) return `maj${q.slice(3)}`;
  return q;
}

export function formatKlangioChordLabel(rawInput) {
  if (rawInput && typeof rawInput === 'object') {
    const direct = rawInput.chord || rawInput.label || rawInput.symbol || rawInput.name;
    if (direct && !rawInput.root) {
      return formatKlangioChordLabel(String(direct));
    }
    const root = String(rawInput.root || '').trim();
    const quality = String(rawInput.quality || '').trim();
    const bass = String(rawInput.bass || rawInput.inversion || '').trim();
    if (root) {
      return formatKlangioChordLabel(`${root}${quality ? `:${quality}` : ''}${bass ? `/${bass}` : ''}`);
    }
    if (direct) return formatKlangioChordLabel(String(direct));
    return 'N.C.';
  }

  const raw = String(rawInput || '').trim();
  if (!raw || /^(N|NONE|N\.?C\.?|X|-)$/i.test(raw)) {
    return 'N.C.';
  }

  let body = raw;
  let bassRaw = '';
  const slashIdx = body.lastIndexOf('/');
  if (slashIdx > 0) {
    bassRaw = body.slice(slashIdx + 1).trim();
    body = body.slice(0, slashIdx).trim();
  }

  let rootPart = body;
  let qualPart = '';
  const colonIdx = body.indexOf(':');
  if (colonIdx !== -1) {
    rootPart = body.slice(0, colonIdx).trim();
    qualPart = body.slice(colonIdx + 1).trim();
  } else {
    const m = /^([A-Ga-g][#b]?)(.*)$/.exec(body);
    if (m) {
      rootPart = m[1];
      qualPart = m[2];
    }
  }

  const rootNorm = normalizeRootNote(rootPart);
  if (!rootNorm) return raw;

  const qual = formatKlangioQuality(qualPart);
  const bass = resolveHarteBass(rootNorm, bassRaw);
  return `${rootNorm}${qual}${bass ? `/${bass}` : ''}`;
}

export function extractKlangioChords(payload, duration = 0) {
  const maxCap = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  let rows = [];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.chords)) rows = payload.chords;
    else if (Array.isArray(payload.segments)) rows = payload.segments;
    else if (Array.isArray(payload.data)) rows = payload.data;
    else if (Array.isArray(payload.result)) rows = payload.result;
  }

  const rawEvents = [];
  for (const row of rows) {
    let startVal;
    let endVal;
    let labelVal;

    if (Array.isArray(row)) {
      [startVal, endVal, labelVal] = row;
    } else if (row && typeof row === 'object') {
      startVal = row.start_time ?? row.start ?? row.time ?? row.t ?? row.onset;
      endVal = row.end_time ?? row.end ?? row.offset;
      labelVal = row.chord ?? row.label ?? row.symbol ?? row.name ?? row;
    } else {
      continue;
    }

    const startNum = Number(startVal);
    if (!Number.isFinite(startNum) || startNum < 0) continue;
    const clampedStart = Math.max(0, Math.min(maxCap, Math.round(startNum * 100) / 100));
    const endNum = Number(endVal);
    const clampedEnd = Number.isFinite(endNum) && endNum > clampedStart
      ? Math.min(maxCap, Math.round(endNum * 100) / 100)
      : clampedStart;
    const chord = formatKlangioChordLabel(labelVal);

    rawEvents.push({ time: clampedStart, endTime: clampedEnd, chord });
  }

  rawEvents.sort((a, b) => a.time - b.time);

  // Collapse consecutive identical chord detections so beat/frame repetitions become clean changes.
  const chords = [];
  for (const ev of rawEvents) {
    const prev = chords[chords.length - 1];
    if (prev && prev.chord === ev.chord) {
      prev.endTime = Math.max(prev.endTime, ev.endTime);
      continue;
    }
    if (prev && Math.abs(prev.time - ev.time) < 0.02) {
      prev.chord = ev.chord;
      prev.endTime = Math.max(prev.endTime, ev.endTime);
      continue;
    }
    chords.push({ ...ev });
  }

  const detectedKey =
    (typeof payload?.key === 'string' && payload.key) ||
    (typeof payload?.detected_key === 'string' && payload.detected_key) ||
    (typeof payload?.metadata?.detected_key === 'string' && payload.metadata.detected_key) ||
    null;

  const firstTime = chords.length ? chords[0].time : 0;
  const lastTime = chords.length
    ? Math.max(...chords.map((c) => Math.max(c.time, c.endTime || c.time)))
    : 0;
  const isPartial = Boolean(
    Number.isFinite(duration) && duration > 30 && lastTime > 0 && lastTime < duration * 0.5
  );

  return {
    chords,
    detectedKey,
    rawCount: rawEvents.length,
    firstTime,
    lastTime,
    coverageSeconds: lastTime,
    isPartial
  };
}

function mapKlangioHttpError(status, detail) {
  if (status === 401 || status === 403) {
    return 'Klang.io API-Key ungültig oder nicht berechtigt.';
  }
  if (status === 402 || status === 429) {
    return detail || 'Klang.io Kontingent / Rate-Limit erreicht.';
  }
  return detail || `Klang.io API Fehler (HTTP ${status})`;
}

async function handleKlangioStartChords(request, env) {
  const apiKey = String(env.KLANGIO_API_KEY || '').trim();
  if (!apiKey) {
    return jsonResponse(
      { error: 'Klang.io API-Key (KLANGIO_API_KEY) ist im Worker nicht konfiguriert.' },
      503,
      request,
      env
    );
  }

  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  let vocabulary = 'full';
  let audioBlob;
  let uploadFilename = 'harmony-mix.wav';
  let sourceLabel = 'harmony-mix';

  if (contentType.includes('multipart/form-data')) {
    let incomingForm;
    try {
      incomingForm = await request.formData();
    } catch {
      return jsonResponse({ error: 'Ungültiger Multipart-Upload.' }, 400, request, env);
    }
    const file = incomingForm.get('file');
    if (!file || typeof file.arrayBuffer !== 'function' || file.size <= 0) {
      return jsonResponse({ error: 'Keine Audiodatei empfangen.' }, 400, request, env);
    }
    if (file.size > MAX_KLANGIO_AUDIO_BYTES) {
      return jsonResponse(
        { error: 'Audio überschreitet das 25-MB-Limit für die Akkord-Erkennung.' },
        413,
        request,
        env
      );
    }
    const reqVocab = String(incomingForm.get('vocabulary') || 'full').trim();
    if (KLANGIO_VOCABS.has(reqVocab)) vocabulary = reqVocab;
    const rawName = String(file.name || '').trim();
    if (rawName) uploadFilename = rawName;
    audioBlob = file;
  } else {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
    }

    const stemKey = validateStemKey(body?.stemKey);
    if (!stemKey) {
      return jsonResponse({ error: 'Ungültiger Stem-Pfad.' }, 400, request, env);
    }
    const reqVocab = String(body?.vocabulary || 'full').trim();
    if (KLANGIO_VOCABS.has(reqVocab)) vocabulary = reqVocab;

    const stemObj = await env.STEMS_BUCKET.get(stemKey);
    if (!stemObj) {
      return jsonResponse({ error: 'Stem nicht in R2 gefunden.' }, 404, request, env);
    }
    if (typeof stemObj.size === 'number' && stemObj.size > MAX_KLANGIO_AUDIO_BYTES) {
      return jsonResponse(
        {
          error: `Stem ist ${(stemObj.size / (1024 * 1024)).toFixed(1)} MB groß (Limit 25 MB). Tipp: „Harmonie-Mix“ wählen.`
        },
        413,
        request,
        env
      );
    }

    const audioBuffer = await stemObj.arrayBuffer();
    if (audioBuffer.byteLength > MAX_KLANGIO_AUDIO_BYTES) {
      return jsonResponse(
        { error: 'Stem überschreitet das 25-MB-Limit für die Akkord-Erkennung.' },
        413,
        request,
        env
      );
    }

    const mimeType = inferAudioMimeType(stemKey, stemObj.httpMetadata?.contentType);
    audioBlob = new Blob([audioBuffer], { type: mimeType });
    uploadFilename = stemKey.split('/').pop() || 'stem.mp3';
    sourceLabel = stemKey;
  }

  const outboundForm = new FormData();
  outboundForm.append('file', audioBlob, uploadFilename);

  const startUrl = `${KLANGIO_API_BASE}/chord-recognition-extended?vocabulary=${encodeURIComponent(vocabulary)}`;
  let klangRes;
  try {
    klangRes = await fetch(startUrl, {
      method: 'POST',
      headers: {
        'kl-api-key': apiKey
      },
      body: outboundForm
    });
  } catch (err) {
    console.log(JSON.stringify({ event: 'klangio_start_network_error', message: err?.message || 'network' }));
    return jsonResponse({ error: 'Verbindung zur Klang.io API fehlgeschlagen.' }, 502, request, env);
  }

  const startJson = await klangRes.json().catch(() => null);
  if (!klangRes.ok) {
    const detail = startJson?.detail || startJson?.error || startJson?.message;
    console.log(JSON.stringify({ event: 'klangio_start_error', status: klangRes.status, detail }));
    return jsonResponse(
      { error: mapKlangioHttpError(klangRes.status, typeof detail === 'string' ? detail : '') },
      klangRes.status >= 400 && klangRes.status < 500 ? klangRes.status : 502,
      request,
      env
    );
  }

  const jobId = String(startJson?.job_id || '').trim();
  if (!UUID_REGEX.test(jobId)) {
    console.log(JSON.stringify({ event: 'klangio_missing_job_id', startJson }));
    return jsonResponse({ error: 'Klang.io hat keine gültige Job-ID zurückgegeben.' }, 502, request, env);
  }

  console.log(JSON.stringify({ event: 'klangio_job_started', jobId, vocabulary, source: sourceLabel }));
  return jsonResponse({ jobId, status: 'IN_QUEUE', vocabulary, source: sourceLabel }, 200, request, env);
}

async function handleKlangioPollJob(request, env, jobId, url) {
  const apiKey = String(env.KLANGIO_API_KEY || '').trim();
  if (!apiKey) {
    return jsonResponse(
      { error: 'Klang.io API-Key (KLANGIO_API_KEY) ist im Worker nicht konfiguriert.' },
      503,
      request,
      env
    );
  }
  if (!UUID_REGEX.test(jobId)) {
    return jsonResponse({ error: 'Ungültige Job-ID.' }, 400, request, env);
  }

  let statusRes;
  try {
    statusRes = await fetch(`${KLANGIO_API_BASE}/job/${jobId}/status`, {
      method: 'GET',
      headers: {
        'kl-api-key': apiKey
      }
    });
  } catch (err) {
    console.log(JSON.stringify({ event: 'klangio_status_network_error', jobId, message: err?.message || 'network' }));
    return jsonResponse({ error: 'Status-Abfrage bei Klang.io fehlgeschlagen.' }, 502, request, env);
  }

  const statusJson = await statusRes.json().catch(() => null);
  if (!statusRes.ok) {
    const detail = statusJson?.detail || statusJson?.error || '';
    console.log(JSON.stringify({ event: 'klangio_status_error', jobId, status: statusRes.status, detail }));
    return jsonResponse(
      { error: mapKlangioHttpError(statusRes.status, typeof detail === 'string' ? detail : '') },
      statusRes.status >= 400 && statusRes.status < 500 ? statusRes.status : 502,
      request,
      env
    );
  }

  const jobStatus = String(statusJson?.status || 'IN_PROGRESS').toUpperCase();
  if (jobStatus === 'FAILED' || jobStatus === 'CANCELLED' || jobStatus === 'TIMED_OUT') {
    console.log(JSON.stringify({ event: 'klangio_job_failed', jobId, jobStatus, error: statusJson?.error || null }));
    return jsonResponse(
      {
        jobId,
        status: jobStatus,
        error: statusJson?.error || `Klang.io Job beendet mit Status ${jobStatus}.`
      },
      200,
      request,
      env
    );
  }

  if (jobStatus !== 'COMPLETED') {
    return jsonResponse({ jobId, status: jobStatus }, 200, request, env);
  }

  let resultRes;
  try {
    resultRes = await fetch(`${KLANGIO_API_BASE}/job/${jobId}/json`, {
      method: 'GET',
      headers: {
        'kl-api-key': apiKey
      }
    });
  } catch (err) {
    console.log(JSON.stringify({ event: 'klangio_result_network_error', jobId, message: err?.message || 'network' }));
    return jsonResponse({ error: 'Ergebnis-Download von Klang.io fehlgeschlagen.' }, 502, request, env);
  }

  if (!resultRes.ok) {
    return jsonResponse(
      { error: mapKlangioHttpError(resultRes.status, '') },
      resultRes.status >= 400 && resultRes.status < 500 ? resultRes.status : 502,
      request,
      env
    );
  }

  const rawText = await resultRes.text();
  let resultJson;
  try {
    resultJson = JSON.parse(rawText);
  } catch {
    console.log(JSON.stringify({ event: 'klangio_result_parse_error', jobId }));
    return jsonResponse({ error: 'Klang.io JSON-Ergebnis konnte nicht gelesen werden.' }, 502, request, env);
  }

  const durationParam = Number(url.searchParams.get('duration'));
  const extracted = extractKlangioChords(
    resultJson,
    Number.isFinite(durationParam) && durationParam > 0 ? durationParam : 0
  );

  console.log(JSON.stringify({
    event: 'klangio_job_completed',
    jobId,
    chordCount: extracted.chords.length,
    rawCount: extracted.rawCount,
    detectedKey: extracted.detectedKey,
    firstTime: extracted.firstTime,
    lastTime: extracted.lastTime,
    coverageSeconds: extracted.coverageSeconds,
    isPartial: extracted.isPartial
  }));

  return jsonResponse(
    {
      jobId,
      status: 'COMPLETED',
      chords: extracted.chords,
      detectedKey: extracted.detectedKey,
      rawCount: extracted.rawCount,
      firstTime: extracted.firstTime,
      lastTime: extracted.lastTime,
      coverageSeconds: extracted.coverageSeconds,
      isPartial: extracted.isPartial
    },
    200,
    request,
    env
  );
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if ((request.method === 'GET' || request.method === 'HEAD') && path === '/health') {
      return jsonResponse({ ok: true, service: 'multitracker-r2-uploader', privateStems: true }, 200, request, env);
    }

    let token;
    let payload;
    try {
      ({ token, payload } = await verifyFirebaseToken(request, env));
    } catch (err) {
      return jsonResponse({ error: err.message || 'Nicht autorisiert.' }, err.status || 401, request, env);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && path.startsWith('/stem/')) {
      try {
        await verifyApprovedMember(token, payload, env);
      } catch (err) {
        return jsonResponse({ error: err.message || 'Zugriff verweigert.' }, err.status || 403, request, env);
      }

      const key = parseStemKeyFromPath(path);
      if (!key) {
        return jsonResponse({ error: 'Ungültiger Stem-Pfad.' }, 400, request, env);
      }

      const obj = request.method === 'HEAD'
        ? await env.STEMS_BUCKET.head(key)
        : await env.STEMS_BUCKET.get(key);

      if (!obj) {
        return jsonResponse({ error: 'Stem nicht gefunden.' }, 404, request, env);
      }

      const headers = new Headers(corsHeaders(request, env));
      headers.set('Content-Type', obj.httpMetadata?.contentType || 'application/octet-stream');
      if (typeof obj.size === 'number') {
        headers.set('Content-Length', String(obj.size));
      }
      if (obj.httpEtag) {
        headers.set('ETag', obj.httpEtag);
      }
      headers.set('Cache-Control', 'private, max-age=31536000, immutable');

      return new Response(request.method === 'HEAD' ? null : obj.body, {
        status: 200,
        headers
      });
    }

    try {
      await verifyAdmin(token, payload, env);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Zugriff verweigert.' }, err.status || 403, request, env);
    }

    if (request.method === 'POST' && path === '/ai/align-lyrics') {
      return handleAlignLyricsWithGemini(request, env);
    }

    if (request.method === 'POST' && path === '/ai/klangio/chords') {
      return handleKlangioStartChords(request, env);
    }

    if (request.method === 'GET' && path.startsWith('/ai/klangio/job/')) {
      const jobId = path.slice('/ai/klangio/job/'.length).trim();
      return handleKlangioPollJob(request, env, jobId, url);
    }

    if (request.method === 'POST' && path === '/folder') {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
      }
      const folder = createSongFolder(body?.title || 'Song');
      return jsonResponse({ folder }, 200, request, env);
    }

    if (request.method === 'POST' && path === '/upload') {
      const folder = url.searchParams.get('folder') || '';
      const rawFilename = url.searchParams.get('filename') || '';

      if (!FOLDER_REGEX.test(folder)) {
        return jsonResponse({ error: 'Ungültiger Ordnername.' }, 400, request, env);
      }
      if (!request.body) {
        return jsonResponse({ error: 'Leerer Datei-Body.' }, 400, request, env);
      }

      const contentLength = Number(request.headers.get('Content-Length') || 0);
      if (contentLength > MAX_UPLOAD_BYTES) {
        return jsonResponse({ error: 'Datei überschreitet das Limit von 95 MB.' }, 413, request, env);
      }

      const filename = sanitizeFilename(rawFilename);
      const key = `${folder}/${filename}`;
      const contentType = request.headers.get('Content-Type') || 'application/octet-stream';

      await env.STEMS_BUCKET.put(key, request.body, {
        httpMetadata: {
          contentType,
          cacheControl: 'private, max-age=31536000, immutable'
        }
      });

      const stemUrl = `${url.origin}/stem/${folder}/${encodeURIComponent(filename)}`;

      return jsonResponse({ key, folder, filename, url: stemUrl }, 200, request, env);
    }

    if (request.method === 'DELETE' && path === '/folder') {
      const folder = url.searchParams.get('folder') || '';
      if (!FOLDER_REGEX.test(folder)) {
        return jsonResponse({ error: 'Ungültiger Ordnername.' }, 400, request, env);
      }

      let cursor;
      let deletedCount = 0;
      do {
        const listed = await env.STEMS_BUCKET.list({ prefix: `${folder}/`, cursor });
        if (listed.objects.length) {
          await env.STEMS_BUCKET.delete(listed.objects.map((o) => o.key));
          deletedCount += listed.objects.length;
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);

      return jsonResponse({ ok: true, deletedCount }, 200, request, env);
    }

    return jsonResponse({ error: 'Route nicht gefunden.' }, 404, request, env);
  }
};
