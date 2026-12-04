const STEM_CACHE_NAME = 'multitracker-stems-v1';
const INDEX_KEY = 'multitracker:stem-cache-index:v1';
const DEFAULT_MAX_DISK_BYTES = 450 * 1024 * 1024;
const DEFAULT_MAX_DISK_SONGS = 15;

function isMobileEnvironment() {
  if (typeof window === 'undefined') return false;
  const smallScreen =
    typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 768px)').matches;
  const lowMem =
    typeof navigator !== 'undefined' &&
    typeof navigator.deviceMemory === 'number' &&
    navigator.deviceMemory <= 4;
  return smallScreen || lowMem;
}

/**
 * Returns a safe parallel fetch/decode concurrency based on device memory/form factor.
 * @returns {number}
 */
export function getRecommendedConcurrency() {
  return isMobileEnvironment() ? 4 : 6;
}

/**
 * Runs async workers over `items` with a bounded concurrency pool while preserving index order.
 * Stops launching new items as soon as any worker rejects and rethrows the first error.
 * @template T, R
 * @param {Array<T>} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<Array<R>>}
 */
export async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.from(items || []);
  if (!list.length) return [];

  const limit = Math.max(1, Math.min(list.length, Math.floor(Number(concurrency) || 1)));
  const results = new Array(list.length);
  let nextIndex = 0;
  let aborted = false;

  async function runWorker() {
    while (!aborted) {
      const idx = nextIndex;
      if (idx >= list.length) return;
      nextIndex += 1;

      try {
        results[idx] = await worker(list[idx], idx);
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  }

  const pool = Array.from({ length: limit }, () => runWorker());
  await Promise.all(pool);
  return results;
}

/**
 * Estimates total uncompressed float32 PCM footprint of decoded tracks in bytes.
 * @param {Array<{buffer?: {length?: number, numberOfChannels?: number}}>} tracks
 * @returns {number}
 */
export function estimateTracksBytes(tracks) {
  if (!Array.isArray(tracks)) return 0;
  let total = 0;
  for (const t of tracks) {
    const len = Number(t?.buffer?.length) || 0;
    const ch = Number(t?.buffer?.numberOfChannels) || 1;
    total += len * ch * 4;
  }
  return total;
}

/**
 * Builds a deterministic cache key scoped to both song identity and its stem URLs/paths.
 * @param {string|null|undefined} songId
 * @param {Array<string>} stemKeys
 * @returns {string}
 */
export function buildSongCacheKey(songId, stemKeys) {
  const idPart = String(songId || 'anon').trim() || 'anon';
  const keysPart = (Array.isArray(stemKeys) ? stemKeys : []).map((k) => String(k || '')).join('|');
  return `${idPart}::${keysPart}`;
}

/**
 * LRU in-memory cache of decoded AudioBuffers (`{ name, buffer, click }`),
 * bounded by both song count and estimated PCM memory footprint.
 */
export class DecodedSongCache {
  /**
   * @param {{ maxSongs?: number, maxBytes?: number }} [options]
   */
  constructor(options = {}) {
    const mobile = isMobileEnvironment();
    this.maxSongs = Math.max(1, Number(options.maxSongs) || (mobile ? 2 : 3));
    this.maxBytes = Math.max(1, Number(options.maxBytes) || (mobile ? 220 : 420) * 1024 * 1024);
    this._entries = new Map();
    this._totalBytes = 0;
  }

  get size() {
    return this._entries.size;
  }

  get totalBytes() {
    return this._totalBytes;
  }

  get(key) {
    if (!key || !this._entries.has(key)) return null;
    const entry = this._entries.get(key);
    this._entries.delete(key);
    this._entries.set(key, entry);
    return entry;
  }

  set(key, { songId = null, tracks = [] } = {}) {
    if (!key || !Array.isArray(tracks) || !tracks.length) return;
    if (this._entries.has(key)) {
      const prev = this._entries.get(key);
      this._totalBytes -= prev.bytes;
      this._entries.delete(key);
    }

    const bytes = estimateTracksBytes(tracks);
    const clonedTracks = tracks.map((t) => ({
      name: t.name,
      buffer: t.buffer,
      click: typeof t.click === 'boolean' ? t.click : undefined
    }));

    this._entries.set(key, { songId: songId || null, tracks: clonedTracks, bytes });
    this._totalBytes += bytes;

    while (
      this._entries.size > this.maxSongs ||
      (this._entries.size > 1 && this._totalBytes > this.maxBytes)
    ) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this._entries.get(oldestKey);
      this._entries.delete(oldestKey);
      this._totalBytes = Math.max(0, this._totalBytes - (oldest?.bytes || 0));
    }
  }

  hasSongId(songId) {
    if (!songId) return false;
    for (const entry of this._entries.values()) {
      if (entry.songId === songId) return true;
    }
    return false;
  }

  deleteBySongId(songId) {
    if (!songId) return;
    for (const [key, entry] of Array.from(this._entries.entries())) {
      if (entry.songId === songId) {
        this._entries.delete(key);
        this._totalBytes = Math.max(0, this._totalBytes - (entry.bytes || 0));
      }
    }
  }

  clear() {
    this._entries.clear();
    this._totalBytes = 0;
  }
}

export const decodedSongCache = new DecodedSongCache();

// --- Persistent Browser Cache API Helpers ---

function supportsCacheApi() {
  return typeof window !== 'undefined' && 'caches' in window && Boolean(window.caches);
}

function readDiskIndex() {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(INDEX_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeDiskIndex(index) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(INDEX_KEY, JSON.stringify(index || {}));
  } catch {
    // Ignore quota or private-browsing storage errors.
  }
}

function touchDiskIndexSong(songId) {
  if (!songId) return;
  const index = readDiskIndex();
  if (!index[songId]) return;
  index[songId].lastUsedMs = Date.now();
  writeDiskIndex(index);
}

/**
 * Generates a synthetic same-origin cache URL for Firebase Storage stem paths.
 * @param {string} storagePath
 * @returns {string}
 */
export function storagePathToCacheUrl(storagePath) {
  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'https://multitracker.local';
  return new URL(`/__mt_storage_cache__/${encodeURIComponent(String(storagePath || ''))}`, origin).href;
}

/**
 * Fetches an external (or protected Worker) stem URL via browser Cache API first, caching successful responses on miss.
 * @param {string} url
 * @param {{ songId?: string|null, displayName?: string, cacheUrl?: string, getAuthToken?: ((forceRefresh?: boolean) => Promise<string|null|undefined>)|null }} [options]
 * @returns {Promise<{ arrayBuffer: ArrayBuffer, fromCache: boolean, bytes: number }>}
 */
export async function fetchStemArrayBuffer(url, options = {}) {
  const displayName = options.displayName || url;
  const cacheKeyUrl = options.cacheUrl || url;
  const getAuthToken = typeof options.getAuthToken === 'function' ? options.getAuthToken : null;
  let cache = null;

  if (supportsCacheApi()) {
    try {
      cache = await window.caches.open(STEM_CACHE_NAME);
      const hit = await cache.match(cacheKeyUrl, { ignoreVary: true });
      if (hit && hit.ok) {
        const arrayBuffer = await hit.arrayBuffer();
        if (options.songId) {
          touchDiskIndexSong(options.songId);
        }
        return { arrayBuffer, fromCache: true, bytes: arrayBuffer.byteLength };
      }
    } catch {
      cache = null;
    }
  }

  const doFetch = async (forceRefreshToken = false) => {
    const headers = {};
    if (getAuthToken) {
      const token = await getAuthToken(forceRefreshToken);
      if (!token) {
        throw new Error(`Nicht angemeldet: Konnte „${displayName}“ nicht authentifiziert laden.`);
      }
      headers.Authorization = `Bearer ${token}`;
    }
    return fetch(url, { mode: 'cors', headers });
  };

  let response;
  try {
    response = await doFetch(false);
    if (response.status === 401 && getAuthToken) {
      response = await doFetch(true);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Nicht angemeldet:')) {
      throw err;
    }
    throw new Error(
      `Netzwerk- oder CORS-Fehler beim Laden von „${displayName}“ (${url}). ` +
        'Stelle sicher, dass der Server Access-Control-Allow-Origin sendet (siehe CORS-Hinweis).'
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      response.status === 403
        ? `Zugriff verweigert: Dein Konto ist nicht für Band-Stems freigeschaltet („${displayName}“).`
        : `Anmeldung abgelaufen oder ungültig beim Laden von „${displayName}“. Bitte neu anmelden.`
    );
  }

  if (!response.ok) {
    throw new Error(
      `HTTP-Fehler ${response.status} (${response.statusText || 'Fehler'}) beim Laden von „${displayName}“.`
    );
  }

  const contentType = response.headers.get('Content-Type') || 'application/octet-stream';
  const arrayBuffer = await response.arrayBuffer();

  if (cache) {
    try {
      const cachedResp = new Response(arrayBuffer, {
        status: 200,
        headers: { 'Content-Type': contentType }
      });
      await cache.put(cacheKeyUrl, cachedResp);
    } catch {
      // Ignore Cache API quota errors cleanly.
    }
  }

  return { arrayBuffer, fromCache: false, bytes: arrayBuffer.byteLength };
}

/**
 * Reads a Firebase Storage stem from the local Cache API if present.
 * @param {string} storagePath
 * @returns {Promise<{ arrayBuffer: ArrayBuffer, bytes: number }|null>}
 */
export async function getCachedStorageBuffer(storagePath) {
  if (!supportsCacheApi() || !storagePath) return null;
  try {
    const cache = await window.caches.open(STEM_CACHE_NAME);
    const cacheUrl = storagePathToCacheUrl(storagePath);
    const hit = await cache.match(cacheUrl);
    if (!hit || !hit.ok) return null;
    const arrayBuffer = await hit.arrayBuffer();
    return { arrayBuffer, bytes: arrayBuffer.byteLength };
  } catch {
    return null;
  }
}

/**
 * Writes a downloaded Firebase Storage stem ArrayBuffer into the local Cache API.
 * @param {string} storagePath
 * @param {ArrayBuffer} arrayBuffer
 * @param {string} [contentType]
 */
export async function putCachedStorageBuffer(
  storagePath,
  arrayBuffer,
  contentType = 'application/octet-stream'
) {
  if (!supportsCacheApi() || !storagePath || !arrayBuffer) return;
  try {
    const cache = await window.caches.open(STEM_CACHE_NAME);
    const cacheUrl = storagePathToCacheUrl(storagePath);
    const res = new Response(arrayBuffer, {
      status: 200,
      headers: { 'Content-Type': contentType }
    });
    await cache.put(cacheUrl, res);
  } catch {
    // Ignore Cache API quota errors cleanly.
  }
}

async function evictOverflowFromDiskCache(index) {
  const entries = Object.values(index);
  if (!entries.length) return index;

  let totalBytes = entries.reduce((sum, e) => sum + (Number(e.bytes) || 0), 0);
  if (entries.length <= DEFAULT_MAX_DISK_SONGS && totalBytes <= DEFAULT_MAX_DISK_BYTES) {
    return index;
  }

  const sortedOldestFirst = entries.sort((a, b) => (a.lastUsedMs || 0) - (b.lastUsedMs || 0));
  const referencedElsewhere = new Set();
  for (const item of sortedOldestFirst) {
    for (const u of item.urls || []) {
      referencedElsewhere.set(u, (referencedElsewhere.get(u) || 0) + 1);
    }
  }

  let cache = null;
  if (supportsCacheApi()) {
    try {
      cache = await window.caches.open(STEM_CACHE_NAME);
    } catch {
      cache = null;
    }
  }

  let remainingCount = sortedOldestFirst.length;
  for (const victim of sortedOldestFirst) {
    if (remainingCount <= DEFAULT_MAX_DISK_SONGS && totalBytes <= DEFAULT_MAX_DISK_BYTES) {
      break;
    }
    delete index[victim.songId];
    remainingCount -= 1;
    totalBytes = Math.max(0, totalBytes - (Number(victim.bytes) || 0));

    for (const u of victim.urls || []) {
      const count = (referencedElsewhere.get(u) || 1) - 1;
      if (count <= 0) {
        referencedElsewhere.delete(u);
        if (cache) {
          try {
            await cache.delete(u);
          } catch {
            // Ignore cache delete failure.
          }
        }
      } else {
        referencedElsewhere.set(u, count);
      }
    }
  }

  return index;
}

/**
 * Records a completed song download in the persistent LRU index and trims excess entries.
 * @param {string} songId
 * @param {Array<string>} cacheUrls
 * @param {number} totalBytes
 */
export async function recordSongCached(songId, cacheUrls, totalBytes) {
  if (!songId || !supportsCacheApi()) return;
  const cleanUrls = Array.from(new Set((Array.isArray(cacheUrls) ? cacheUrls : []).filter(Boolean)));
  if (!cleanUrls.length) return;

  try {
    const cache = await window.caches.open(STEM_CACHE_NAME);
    const keys = await cache.keys();
    const keySet = new Set(keys.map((req) => req.url));
    if (!cleanUrls.every((u) => keySet.has(u))) {
      return;
    }

    const index = readDiskIndex();
    index[songId] = {
      songId,
      urls: cleanUrls,
      bytes: Math.max(0, Number(totalBytes) || 0),
      lastUsedMs: Date.now()
    };
    const trimmed = await evictOverflowFromDiskCache(index);
    writeDiskIndex(trimmed);
  } catch {
    // Non-fatal: cache tracking only.
  }
}

/**
 * Reconciles the localStorage index against actual Cache API entries on startup.
 */
export async function syncDiskCacheIndex() {
  if (!supportsCacheApi()) return;
  try {
    const cache = await window.caches.open(STEM_CACHE_NAME);
    const keys = await cache.keys();
    const keySet = new Set(keys.map((req) => req.url));
    const index = readDiskIndex();
    let changed = false;

    for (const [songId, entry] of Object.entries(index)) {
      const urls = Array.isArray(entry?.urls) ? entry.urls : [];
      if (!urls.length || !urls.every((u) => keySet.has(u))) {
        delete index[songId];
        changed = true;
      }
    }
    if (changed) {
      writeDiskIndex(index);
    }
  } catch {
    // Ignore Cache API inspection failures.
  }
}

export function isSongCachedOnDisk(songId) {
  if (!songId || !supportsCacheApi()) return false;
  const index = readDiskIndex();
  return Boolean(index[songId] && Array.isArray(index[songId].urls) && index[songId].urls.length);
}

export function isSongCached(songId) {
  return Boolean(songId && (decodedSongCache.hasSongId(songId) || isSongCachedOnDisk(songId)));
}

export function getDiskCacheStats() {
  if (!supportsCacheApi()) {
    return { songCount: 0, totalBytes: 0 };
  }
  const entries = Object.values(readDiskIndex());
  let totalBytes = 0;
  for (const e of entries) {
    totalBytes += Number(e?.bytes) || 0;
  }
  return { songCount: entries.length, totalBytes };
}

/**
 * Evicts a deleted or invalidated song from both RAM and Cache API.
 * @param {string} songId
 */
export async function evictSongCache(songId) {
  if (!songId) return;
  decodedSongCache.deleteBySongId(songId);

  const index = readDiskIndex();
  const entry = index[songId];
  if (!entry) return;
  delete index[songId];

  const remainingUrls = new Set();
  for (const other of Object.values(index)) {
    for (const u of other?.urls || []) {
      remainingUrls.add(u);
    }
  }
  writeDiskIndex(index);

  if (!supportsCacheApi()) return;
  try {
    const cache = await window.caches.open(STEM_CACHE_NAME);
    for (const u of entry.urls || []) {
      if (!remainingUrls.has(u)) {
        await cache.delete(u);
      }
    }
  } catch {
    // Ignore cache delete failure.
  }
}

/**
 * Clears all RAM and persistent browser-cached stem audio data.
 */
export async function clearAllAudioCaches() {
  decodedSongCache.clear();
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(INDEX_KEY);
    } catch {
      // Ignore storage error.
    }
  }
  if (supportsCacheApi()) {
    try {
      await window.caches.delete(STEM_CACHE_NAME);
    } catch {
      // Ignore cache delete error.
    }
  }
}
