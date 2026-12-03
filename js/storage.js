const STORAGE_PREFIX = 'multitracker:mix:v1:';
const PRESETS_PREFIX = 'multitracker:private-presets:v1:';

/**
 * Generates a deterministic FNV-1a 32-bit hex fingerprint for a song.
 * Uses the manifest URL when present, otherwise track names and rounded durations.
 * @param {Array<{name: string, duration: number}>} tracks
 * @param {string|null} [manifestUrl]
 * @returns {string}
 */
export function computeSongId(tracks, manifestUrl = null) {
  const raw = manifestUrl
    ? `manifest:${manifestUrl}`
    : tracks
        .map((t) => `${t.name}:${Math.round((t.duration || 0) * 10)}`)
        .sort()
        .join('|');

  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Loads persisted mix settings for a song from localStorage.
 * @param {string} songId
 * @returns {object|null}
 */
export function loadMix(songId) {
  if (!songId) return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${songId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Saves mix settings for a song to localStorage.
 * @param {string} songId
 * @param {object} mixState
 */
export function saveMix(songId, mixState) {
  if (!songId || !mixState) return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${songId}`, JSON.stringify(mixState));
  } catch {
    // Ignore storage quota or private-browsing errors cleanly.
  }
}

/**
 * Clears saved mix settings for a song.
 * @param {string} songId
 */
export function clearMix(songId) {
  if (!songId) return;
  try {
    window.localStorage.removeItem(`${STORAGE_PREFIX}${songId}`);
  } catch {
    // Ignore storage access errors.
  }
}

export function loadLocalPrivatePresets(songKey) {
  if (!songKey) return [];
  try {
    const raw = window.localStorage.getItem(`${PRESETS_PREFIX}${songKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLocalPrivatePresets(songKey, presets) {
  if (!songKey) return;
  try {
    window.localStorage.setItem(`${PRESETS_PREFIX}${songKey}`, JSON.stringify(presets || []));
  } catch {
    // Ignore storage quota errors.
  }
}
