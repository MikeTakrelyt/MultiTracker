const STORAGE_PREFIX = 'multitracker:mix:v1:';
const PRESETS_PREFIX = 'multitracker:private-presets:v1:';
const NORMALIZE_STORAGE_KEY = 'multitracker:normalize:v1';
const RECORDER_STORAGE_KEY = 'multitracker:recorder:v1';

export const DEFAULT_NORMALIZE_SETTINGS = {
  enabled: false,
  mode: 'lufs',
  targetLufs: -14.0,
  targetPeak: -1.0,
  limiterEnabled: true,
  clickBoostDb: 0
};

export const DEFAULT_RECORDER_SETTINGS = {
  deviceId: '',
  channels: 1,
  preRollSec: 4,
  autoPunchOut: true,
  latencyOffsetMs: 0,
  monitorVolume: 1.0,
  exportFormat: 'mp3',
  normalizeExport: true,
  defaultMute: true
};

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

function clampNormalizeNumber(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  return Math.round(clamped * 2) / 2;
}

export function loadNormalizeSettings() {
  try {
    const raw = window.localStorage.getItem(NORMALIZE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NORMALIZE_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_NORMALIZE_SETTINGS };
    const validBoost = [0, 3, 6, 9, 12];
    const boostRaw = Number(parsed.clickBoostDb);
    return {
      enabled: Boolean(parsed.enabled),
      mode: parsed.mode === 'peak' ? 'peak' : 'lufs',
      targetLufs: clampNormalizeNumber(parsed.targetLufs, -24.0, -6.0, DEFAULT_NORMALIZE_SETTINGS.targetLufs),
      targetPeak: clampNormalizeNumber(parsed.targetPeak, -12.0, -0.5, DEFAULT_NORMALIZE_SETTINGS.targetPeak),
      limiterEnabled: typeof parsed.limiterEnabled === 'boolean' ? parsed.limiterEnabled : true,
      clickBoostDb: validBoost.includes(boostRaw) ? boostRaw : 0
    };
  } catch {
    return { ...DEFAULT_NORMALIZE_SETTINGS };
  }
}

export function saveNormalizeSettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  try {
    window.localStorage.setItem(NORMALIZE_STORAGE_KEY, JSON.stringify({
      enabled: Boolean(settings.enabled),
      mode: settings.mode === 'peak' ? 'peak' : 'lufs',
      targetLufs: clampNormalizeNumber(settings.targetLufs, -24.0, -6.0, DEFAULT_NORMALIZE_SETTINGS.targetLufs),
      targetPeak: clampNormalizeNumber(settings.targetPeak, -12.0, -0.5, DEFAULT_NORMALIZE_SETTINGS.targetPeak),
      limiterEnabled: typeof settings.limiterEnabled === 'boolean' ? settings.limiterEnabled : true,
      clickBoostDb: [0, 3, 6, 9, 12].includes(Number(settings.clickBoostDb)) ? Number(settings.clickBoostDb) : 0
    }));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

function normalizeRecorderSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validPreRolls = [0, 2, 4, 6, 8];
  const preRollNum = Number(src.preRollSec);
  const latNum = Number(src.latencyOffsetMs);
  const monNum = Number(src.monitorVolume);
  return {
    deviceId: typeof src.deviceId === 'string' ? src.deviceId.slice(0, 256) : '',
    channels: Number(src.channels) === 2 ? 2 : 1,
    preRollSec: validPreRolls.includes(preRollNum) ? preRollNum : DEFAULT_RECORDER_SETTINGS.preRollSec,
    autoPunchOut: typeof src.autoPunchOut === 'boolean' ? src.autoPunchOut : true,
    latencyOffsetMs: Number.isFinite(latNum) ? Math.max(-100, Math.min(100, Math.round(latNum))) : 0,
    monitorVolume: Number.isFinite(monNum) ? Math.max(0, Math.min(3.0, Math.round(monNum * 100) / 100)) : 1.0,
    exportFormat: src.exportFormat === 'wav' ? 'wav' : 'mp3',
    normalizeExport: typeof src.normalizeExport === 'boolean' ? src.normalizeExport : true,
    defaultMute: typeof src.defaultMute === 'boolean' ? src.defaultMute : true
  };
}

export function loadRecorderSettings() {
  try {
    const raw = window.localStorage.getItem(RECORDER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_RECORDER_SETTINGS };
    return normalizeRecorderSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_RECORDER_SETTINGS };
  }
}

export function saveRecorderSettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  try {
    window.localStorage.setItem(RECORDER_STORAGE_KEY, JSON.stringify(normalizeRecorderSettings(settings)));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}
