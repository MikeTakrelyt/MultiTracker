const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const FOLDER_REGEX = /^[a-z0-9]{6}-[A-Za-z0-9]{1,7}$/;
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
const PROFILE_CACHE_TTL_MS = 15_000;
const PROFILE_CACHE_MAX = 200;
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';
const GEMINI_ALIGN_MODEL = 'gemini-4-hydrogen';
const OPENAI_FILES_URL = 'https://api.openai.com/v1/files';
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const OPENAI_CHORD_MODEL = 'gpt-6.3-astra';
const MAX_AI_AUDIO_BYTES = 14 * 1024 * 1024;
const MAX_AI_LYRIC_LINES = 200;
const MAX_AI_CHORD_ITEMS = 300;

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

export function extractOpenAiResponseText(responseJson) {
  if (typeof responseJson?.output_text === 'string' && responseJson.output_text.trim()) {
    return responseJson.output_text;
  }
  const output = Array.isArray(responseJson?.output) ? responseJson.output : [];
  for (let i = output.length - 1; i >= 0; i -= 1) {
    const item = output[i];
    if (item?.type === 'message' && Array.isArray(item.content)) {
      const texts = item.content
        .filter((part) => (part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string')
        .map((part) => part.text);
      if (texts.length) return texts.join('');
    }
  }
  return '';
}

export function estimateAstraCostUsd(usage) {
  const inputTokens = Math.max(0, Math.round(Number(usage?.input_tokens) || 0));
  const cachedInputTokens = Math.max(
    0,
    Math.min(inputTokens, Math.round(Number(usage?.input_tokens_details?.cached_tokens) || 0))
  );
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = Math.max(0, Math.round(Number(usage?.output_tokens) || 0));
  const reasoningTokens = Math.max(
    0,
    Math.round(Number(usage?.output_tokens_details?.reasoning_tokens) || 0)
  );

  const isLongContext = inputTokens > 272_000;
  const inRate = isLongContext ? 16.0 : 8.0;
  const cachedRate = isLongContext ? 0.8 : 0.4;
  const outRate = isLongContext ? 60.0 : 40.0;

  const cost =
    (uncachedInputTokens / 1_000_000) * inRate +
    (cachedInputTokens / 1_000_000) * cachedRate +
    (outputTokens / 1_000_000) * outRate;

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningTokens,
    estimatedCostUsd: Math.round(cost * 10000) / 10000
  };
}

function computeMinChordSpacingSec(bpm) {
  const n = Number(bpm);
  if (Number.isFinite(n) && n > 20 && n < 350) {
    return Math.round(Math.max(0.25, (60 / n) * 0.45) * 100) / 100;
  }
  return 0.35;
}

export function analyzeAlignedChordQuality(aligned, bpm = null) {
  const list = Array.isArray(aligned) ? aligned : [];
  const minSpacingSec = computeMinChordSpacingSec(bpm);
  const rapidIndices = [];
  for (let i = 1; i < list.length; i += 1) {
    const gap = Number(list[i].time) - Number(list[i - 1].time);
    if (gap < minSpacingSec) {
      rapidIndices.push(list[i].index);
    }
  }
  return {
    rapidCount: rapidIndices.length,
    rapidIndices,
    minSpacingSec
  };
}

export function buildAstraChordPrompt(normalizedItems, meta = {}) {
  const duration = Number(meta.duration);
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const clipStart = Number.isFinite(Number(meta.clipStart)) && Number(meta.clipStart) > 0
    ? Number(meta.clipStart)
    : 0;
  const rawClipDur = Number(meta.clipDuration);
  const clipDuration = Number.isFinite(rawClipDur) && rawClipDur > 0
    ? rawClipDur
    : (hasDuration ? Math.max(0.5, duration - clipStart) : 0);
  const segmentIndex = Number.isInteger(Number(meta.segmentIndex)) ? Math.max(0, Number(meta.segmentIndex)) : 0;
  const segmentCount = Number.isInteger(Number(meta.segmentCount)) ? Math.max(1, Number(meta.segmentCount)) : 1;
  const isSegmented = clipStart > 0 || segmentCount > 1;

  const bpm = Number.isFinite(Number(meta.bpm)) && Number(meta.bpm) > 20 && Number(meta.bpm) < 350
    ? Number(meta.bpm)
    : null;
  const prevChord = String(meta.prevChord || '').trim().slice(0, 24);
  const nextChord = String(meta.nextChord || '').trim().slice(0, 24);
  const prevChordTime = Number.isFinite(Number(meta.prevChordTime)) && Number(meta.prevChordTime) >= 0
    ? Number(meta.prevChordTime)
    : null;

  const lines = [
    'You are a precision sheet-guided chord alignment assistant for a live band rehearsal player.'
  ];

  if (isSegmented) {
    const fullEnd = clipDuration > 0 ? clipStart + clipDuration : null;
    lines.push(
      `This audio clip is Segment ${segmentIndex + 1} of ${segmentCount}` +
      `${clipDuration > 0 ? ` (clip length: ${clipDuration.toFixed(1)}s` : ''}` +
      `${fullEnd !== null ? `, covering full-song time ${clipStart.toFixed(1)}s–${fullEnd.toFixed(1)}s)` : clipDuration > 0 ? ')' : ''}.`
    );
    lines.push(
      `CRITICAL: Output every timeSeconds RELATIVE to the START OF THIS AUDIO CLIP (0.0${clipDuration > 0 ? ` to ${clipDuration.toFixed(1)}` : ''}), NOT full-song time!`
    );
    if (prevChord) {
      const prevHint = prevChordTime !== null && prevChordTime >= clipStart
        ? ` (landed around ${(prevChordTime - clipStart).toFixed(1)}s in this clip — start the new chords AFTER it)`
        : '';
      lines.push(`Boundary context: Previous chord right before this segment was ${prevChord}${prevHint}.`);
    }
    if (nextChord) {
      lines.push(`Boundary context: Next chord after this segment ends will be ${nextChord}.`);
    }
  } else {
    lines.push(
      `Listen carefully to this music recording${hasDuration ? ` (total duration ~${duration.toFixed(1)}s)` : ''}.`
    );
  }

  if (bpm) {
    const beatSec = 60 / bpm;
    const barSec = 240 / bpm;
    const minSpacing = computeMinChordSpacingSec(bpm);
    lines.push(
      `Song tempo: ${bpm.toFixed(1)} BPM (1 beat = ${beatSec.toFixed(2)}s, 1 4/4 bar = ${barSec.toFixed(2)}s). Chord changes normally fall on beats or bars; NEVER bunch consecutive chords faster than ~${minSpacing.toFixed(2)}s unless the audio genuinely plays a rapid passing chord.`
    );
  }

  const rawMarkers = Array.isArray(meta.markers) ? meta.markers : [];
  const relevantMarkers = rawMarkers
    .filter((m) => m && Number.isFinite(Number(m.time)) && String(m.label || '').trim())
    .filter((m) => {
      if (!isSegmented || clipDuration <= 0) return true;
      return m.time >= clipStart - 2 && m.time <= clipStart + clipDuration + 2;
    })
    .slice(0, 20);
  if (relevantMarkers.length) {
    const markerText = relevantMarkers
      .map((m) => {
        const rel = Math.max(0, Number(m.time) - clipStart);
        return `${String(m.label).trim()} @ ${rel.toFixed(1)}s`;
      })
      .join(', ');
    lines.push(`Known section markers (clip-relative): ${markerText}`);
  }

  const numberedChords = normalizedItems
    .map((item) => {
      const sec = item.section ? `[${item.section}] ` : '';
      let winHint = '';
      if (Number.isFinite(item.windowStart) && Number.isFinite(item.windowEnd)) {
        const relStart = Math.max(0, item.windowStart - clipStart);
        const relEndRaw = Math.max(relStart + 0.5, item.windowEnd - clipStart);
        const relEnd = clipDuration > 0 ? Math.min(clipDuration, relEndRaw) : relEndRaw;
        winHint = ` [~${relStart.toFixed(1)}s–${relEnd.toFixed(1)}s]`;
      }
      const cueText = item.inlineCue || item.lyric || '';
      const cuePart = cueText ? ` | cue: "${cueText.slice(0, 120)}"` : '';
      const phrasePart = item.targetPhrase ? ` | sung: "${item.targetPhrase.slice(0, 60)}"` : '';
      return `${item.index}: ${sec}${item.chord}${winHint}${cuePart}${phrasePart}`;
    })
    .join('\n');

  lines.push(
    '',
    'For each numbered index below, find the exact timestamp in decimal seconds (timeSeconds, e.g. 14.3) when that chord change is played in this audio clip.',
    'Rules:',
    '1. Listen to BOTH the harmonic accompaniment (bass/guitar/keys) AND the vocal lyric words marked [Chord]. Align to the exact musical onset of the chord change.',
    `2. Return timeSeconds strictly in chronological order${clipDuration > 0 ? ` within [0.0, ${clipDuration.toFixed(1)}]` : ''}, relative to the start of the uploaded audio clip.`,
    '3. Never rush or compress consecutive chords together; respect the tempo, lyric phrasing, and approximate time windows.',
    '4. Return one entry for every numbered index; do NOT skip repeats and do NOT invent extra chords. Only use -1 if a chord genuinely never occurs in this audio clip.',
    '',
    'Chord sheet entries:',
    numberedChords
  );

  return lines.join('\n');
}

export function normalizeAlignedChordTimestamps(
  rawPairs,
  sourceItems,
  maxDuration = Infinity,
  { clipStart = 0 } = {}
) {
  const cap = Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : Infinity;
  const offsetSec = Number.isFinite(Number(clipStart)) && Number(clipStart) > 0 ? Number(clipStart) : 0;
  const srcList = Array.isArray(sourceItems) ? sourceItems : [];
  const aligned = [];
  const seenIdx = new Set();

  for (const row of Array.isArray(rawPairs) ? rawPairs : []) {
    const idx = Number(row?.index);
    const timeSec = Number(row?.timeSeconds);
    if (!Number.isInteger(idx) || idx < 0 || idx >= srcList.length) continue;
    if (seenIdx.has(idx)) continue;
    if (!Number.isFinite(timeSec) || timeSec < 0) continue;

    seenIdx.add(idx);
    const src = srcList[idx];
    const globalTime = offsetSec + timeSec;
    const clamped = Math.round(Math.max(0, Math.min(cap, globalTime)) * 100) / 100;
    aligned.push({
      index: idx,
      time: clamped,
      chord: src.chord,
      lyric: src.lyric || '',
      section: src.section || '',
      col: Number(src.col) || 0,
      nextCol: Number(src.nextCol) || 0
    });
  }

  aligned.sort((a, b) => a.index - b.index);
  for (let i = 1; i < aligned.length; i += 1) {
    if (aligned[i].time < aligned[i - 1].time + 0.05) {
      aligned[i].time = Math.min(cap, Math.round((aligned[i - 1].time + 0.05) * 100) / 100);
    }
  }

  return aligned;
}

async function handleAlignChordsWithOpenAi(request, env) {
  if (!String(env.OPENAI_API_KEY || '').trim()) {
    return jsonResponse(
      { error: 'OPENAI_API_KEY Secret ist im Cloudflare Worker noch nicht gesetzt (npx wrangler secret put OPENAI_API_KEY).' },
      503,
      request,
      env
    );
  }

  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  let audioBytes = null;
  let uploadFilename = 'backing_mix.mp3';
  let mimeType = 'audio/mpeg';
  let rawPayload = null;
  let stemKey = null;

  if (contentType.includes('multipart/form-data')) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return jsonResponse({ error: 'Ungültiges Multipart-Formular.' }, 400, request, env);
    }
    const audioField = form.get('audio');
    const payloadField = form.get('payload');
    if (!audioField || typeof audioField.arrayBuffer !== 'function') {
      return jsonResponse({ error: 'Keine Audio-Datei im Feld „audio“ übergeben.' }, 400, request, env);
    }
    if (typeof audioField.size === 'number' && audioField.size > MAX_AI_AUDIO_BYTES) {
      return jsonResponse({ error: 'Audio-Datei ist größer als 14 MB.' }, 413, request, env);
    }
    try {
      rawPayload = JSON.parse(String(payloadField || '{}'));
    } catch {
      return jsonResponse({ error: 'Ungültige JSON-Metadaten im Feld „payload“.' }, 400, request, env);
    }
    audioBytes = await audioField.arrayBuffer();
    if (audioBytes.byteLength > MAX_AI_AUDIO_BYTES) {
      return jsonResponse({ error: 'Audio-Datei ist größer als 14 MB.' }, 413, request, env);
    }
    uploadFilename = sanitizeFilename(audioField.name || 'backing_mix.mp3');
    const detected = inferAudioMimeType(uploadFilename, audioField.type);
    mimeType = detected === 'audio/mp3' ? 'audio/mpeg' : detected;
  } else {
    try {
      rawPayload = await request.json();
    } catch {
      return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
    }
    stemKey = validateStemKey(rawPayload?.stemKey);
    if (!stemKey) {
      return jsonResponse({ error: 'Ungültiger R2-Stem-Pfad für Audio-Analyse.' }, 400, request, env);
    }
    const obj = await env.STEMS_BUCKET.get(stemKey);
    if (!obj) {
      return jsonResponse({ error: 'Audio-Spur nicht im R2-Bucket gefunden.' }, 404, request, env);
    }
    if (typeof obj.size === 'number' && obj.size > MAX_AI_AUDIO_BYTES) {
      return jsonResponse({ error: 'Die ausgewählte Spur ist größer als 14 MB (bitte Backing-Mix oder MP3 wählen).' }, 413, request, env);
    }
    audioBytes = await obj.arrayBuffer();
    if (audioBytes.byteLength > MAX_AI_AUDIO_BYTES) {
      return jsonResponse({ error: 'Die ausgewählte Spur ist größer als 14 MB (bitte Backing-Mix oder MP3 wählen).' }, 413, request, env);
    }
    uploadFilename = sanitizeFilename(stemKey.split('/').pop() || 'stem.mp3');
    const detected = inferAudioMimeType(stemKey, obj.httpMetadata?.contentType);
    mimeType = detected === 'audio/mp3' ? 'audio/mpeg' : detected;
  }

  const rawItems = Array.isArray(rawPayload?.items) ? rawPayload.items : [];
  const normalizedItems = [];
  for (let i = 0; i < rawItems.length && normalizedItems.length < MAX_AI_CHORD_ITEMS; i += 1) {
    const it = rawItems[i];
    const chord = String(it?.chord ?? '').trim().slice(0, 24);
    if (!chord) continue;
    const rawWinStart = Number(it?.windowStart);
    const rawWinEnd = Number(it?.windowEnd);
    normalizedItems.push({
      index: normalizedItems.length,
      chord,
      lyric: String(it?.lyric ?? '').trim().slice(0, 160),
      section: String(it?.section ?? '').trim().slice(0, 48),
      col: Number.isFinite(Number(it?.col)) ? Math.max(0, Math.trunc(Number(it.col))) : 0,
      nextCol: Number.isFinite(Number(it?.nextCol)) ? Math.max(0, Math.trunc(Number(it.nextCol))) : 0,
      inlineCue: String(it?.inlineCue ?? '').trim().slice(0, 180),
      targetPhrase: String(it?.targetPhrase ?? '').trim().slice(0, 80),
      windowStart: it?.windowStart !== null && it?.windowStart !== undefined && Number.isFinite(rawWinStart) && rawWinStart >= 0
        ? rawWinStart
        : null,
      windowEnd: it?.windowEnd !== null && it?.windowEnd !== undefined && Number.isFinite(rawWinEnd) && rawWinEnd >= 0
        ? rawWinEnd
        : null
    });
  }
  if (!normalizedItems.length) {
    return jsonResponse({ error: 'Keine Akkorde aus dem Sheet zum Synchronisieren übergeben.' }, 400, request, env);
  }

  const effort = rawPayload?.effort === 'medium' ? 'medium' : 'low';
  const duration = Number(rawPayload?.duration);
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const clipStart = Number.isFinite(Number(rawPayload?.clipStart)) && Number(rawPayload?.clipStart) > 0
    ? Number(rawPayload.clipStart)
    : 0;
  const rawClipDur = Number(rawPayload?.clipDuration);
  const clipDuration = Number.isFinite(rawClipDur) && rawClipDur > 0
    ? rawClipDur
    : (hasDuration ? Math.max(0.5, duration - clipStart) : 0);
  const bpm = Number.isFinite(Number(rawPayload?.bpm)) && Number(rawPayload?.bpm) > 20 && Number(rawPayload?.bpm) < 350
    ? Number(rawPayload.bpm)
    : null;
  const markers = (Array.isArray(rawPayload?.markers) ? rawPayload.markers : [])
    .filter((m) => m && Number.isFinite(Number(m.time)) && Number(m.time) >= 0 && String(m.label || '').trim())
    .slice(0, 40)
    .map((m) => ({
      time: Number(m.time),
      label: String(m.label).trim().slice(0, 48)
    }));
  const segmentIndex = Number.isInteger(Number(rawPayload?.segmentIndex)) ? Math.max(0, Number(rawPayload.segmentIndex)) : 0;
  const segmentCount = Number.isInteger(Number(rawPayload?.segmentCount)) ? Math.max(1, Number(rawPayload.segmentCount)) : 1;
  const prevChord = String(rawPayload?.prevChord ?? '').trim().slice(0, 24);
  const nextChord = String(rawPayload?.nextChord ?? '').trim().slice(0, 24);
  const prevChordTime = rawPayload?.prevChordTime !== null && rawPayload?.prevChordTime !== undefined && Number.isFinite(Number(rawPayload?.prevChordTime)) && Number(rawPayload?.prevChordTime) >= 0
    ? Number(rawPayload.prevChordTime)
    : null;

  let uploadedFileId = null;
  try {
    const uploadForm = new FormData();
    uploadForm.append('purpose', 'user_data');
    uploadForm.append('file', new Blob([audioBytes], { type: mimeType }), uploadFilename);

    const fileRes = await fetch(OPENAI_FILES_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: uploadForm
    });
    const fileJson = await fileRes.json().catch(() => null);
    if (!fileRes.ok || !fileJson?.id) {
      const msg = fileJson?.error?.message || `OpenAI File-Upload fehlgeschlagen (HTTP ${fileRes.status})`;
      console.log(JSON.stringify({ event: 'openai_file_upload_error', status: fileRes.status, msg }));
      return jsonResponse({ error: msg }, fileRes.status >= 400 && fileRes.status < 500 ? fileRes.status : 502, request, env);
    }
    uploadedFileId = fileJson.id;

    const prompt = buildAstraChordPrompt(normalizedItems, {
      duration: hasDuration ? duration : 0,
      clipStart,
      clipDuration,
      bpm,
      markers,
      segmentIndex,
      segmentCount,
      prevChord,
      nextChord,
      prevChordTime
    });

    const respBody = {
      model: OPENAI_CHORD_MODEL,
      reasoning: { effort },
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_audio', file_id: uploadedFileId },
            { type: 'input_text', text: prompt }
          ]
        }
      ],
      text: {
        format: {
          type: 'json_schema',
          name: 'sheet_chord_alignment',
          strict: true,
          schema: {
            type: 'object',
            properties: {
              chords: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    index: { type: 'integer' },
                    timeSeconds: { type: 'number' }
                  },
                  required: ['index', 'timeSeconds'],
                  additionalProperties: false
                }
              }
            },
            required: ['chords'],
            additionalProperties: false
          }
        }
      }
    };

    const aiRes = await fetch(OPENAI_RESPONSES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.OPENAI_API_KEY}`
      },
      body: JSON.stringify(respBody)
    });

    const aiJson = await aiRes.json().catch(() => null);
    if (!aiRes.ok) {
      const msg = aiJson?.error?.message || `OpenAI API Fehler (HTTP ${aiRes.status})`;
      console.log(JSON.stringify({ event: 'openai_align_chords_error', status: aiRes.status, stemKey, segmentIndex, msg }));
      return jsonResponse({ error: msg }, aiRes.status >= 400 && aiRes.status < 500 ? aiRes.status : 502, request, env);
    }

    const outputText = extractOpenAiResponseText(aiJson);
    let parsed;
    try {
      parsed = JSON.parse(outputText);
    } catch {
      console.log(JSON.stringify({ event: 'openai_align_chords_parse_error', stemKey, segmentIndex }));
      return jsonResponse({ error: 'OpenAI-Antwort konnte nicht als JSON geparst werden.' }, 502, request, env);
    }

    const aligned = normalizeAlignedChordTimestamps(
      parsed?.chords,
      normalizedItems,
      hasDuration ? duration : Infinity,
      { clipStart }
    );
    const quality = analyzeAlignedChordQuality(aligned, bpm);
    const usage = estimateAstraCostUsd(aiJson?.usage);

    console.log(JSON.stringify({
      event: 'openai_align_chords_ok',
      model: OPENAI_CHORD_MODEL,
      effort,
      source: stemKey || 'backing-mix',
      segment: `${segmentIndex + 1}/${segmentCount}`,
      clipStart,
      bpm,
      inputChords: normalizedItems.length,
      matchedChords: aligned.length,
      rapidCount: quality.rapidCount,
      estimatedCostUsd: usage.estimatedCostUsd
    }));

    return jsonResponse(
      {
        model: OPENAI_CHORD_MODEL,
        effort,
        chords: aligned,
        matchedCount: aligned.length,
        totalInput: normalizedItems.length,
        usage,
        quality,
        clipStart,
        segmentIndex,
        segmentCount
      },
      200,
      request,
      env
    );
  } catch (err) {
    console.log(JSON.stringify({ event: 'openai_align_chords_fetch_error', message: err?.message || 'network' }));
    return jsonResponse({ error: 'Verbindung zur OpenAI API fehlgeschlagen.' }, 502, request, env);
  } finally {
    if (uploadedFileId) {
      await fetch(`${OPENAI_FILES_URL}/${uploadedFileId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` }
      }).catch(() => {});
    }
  }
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

    if (request.method === 'POST' && path === '/ai/align-chords-openai') {
      return handleAlignChordsWithOpenAi(request, env);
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

    if (request.method === 'DELETE' && path.startsWith('/stem/')) {
      const key = validateStemKey(path.slice('/stem/'.length));
      if (!key) {
        return jsonResponse({ error: 'Ungültiger Stem-Pfad.' }, 400, request, env);
      }
      await env.STEMS_BUCKET.delete(key);
      return jsonResponse({ ok: true, key }, 200, request, env);
    }

    return jsonResponse({ error: 'Route nicht gefunden.' }, 404, request, env);
  }
};
