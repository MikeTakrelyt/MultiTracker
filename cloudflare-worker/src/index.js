const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const FOLDER_REGEX = /^[a-z0-9]{6}-[A-Za-z0-9]{1,7}$/;
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
const PROFILE_CACHE_TTL_MS = 15_000;
const PROFILE_CACHE_MAX = 200;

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
