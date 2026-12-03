const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const FOLDER_REGEX = /^[a-z0-9]{6}-[A-Za-z0-9]{1,7}$/;
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;

let cachedJwks = null;
let cachedJwksExpiry = 0;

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

async function verifyFirebaseAdmin(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new Error('Fehlendes Authorization-Bearer-Token.');
  }

  const parts = match[1].split('.');
  if (parts.length !== 3) {
    throw new Error('Ungültiges JWT-Format.');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Nicht unterstützter Token-Algorithmus.');
  }

  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) {
    throw new Error('Token-Audience stimmt nicht überein.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Token-Issuer stimmt nicht überein.');
  }
  if (!payload.sub || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Token ist abgelaufen.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Ungültiger Token-Zeitstempel.');
  }

  const jwks = await getFirebaseJwks();
  const jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) {
    throw new Error('Signatur-Schlüssel nicht gefunden.');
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
    throw new Error('Ungültige Token-Signatur.');
  }

  const email = String(payload.email || '').toLowerCase();
  const allowedAdmins = String(env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  if (!payload.email_verified || !allowedAdmins.includes(email)) {
    throw new Error('Nur verifizierte Band-Admins dürfen Stems hochladen oder löschen.');
  }

  return payload;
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
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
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

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'GET' && path === '/health') {
      return jsonResponse({ ok: true, service: 'multitracker-r2-uploader' }, 200, request, env);
    }

    try {
      await verifyFirebaseAdmin(request, env);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Nicht autorisiert.' }, 401, request, env);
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
        httpMetadata: { contentType }
      });

      const baseUrl = String(env.R2_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
      const publicUrl = `${baseUrl}/${folder}/${encodeURIComponent(filename)}`;

      return jsonResponse({ key, folder, filename, url: publicUrl }, 200, request, env);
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
