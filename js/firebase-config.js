import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { getStorage } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js';

export const ADMIN_EMAIL = 'daniel.howahl@gmail.com';

export const COLLECTIONS = {
  USERS: 'mt_users',
  SONGS: 'mt_songs',
  PRIVATE_SONGS: 'mt_private_songs',
  PLAYLISTS: 'mt_playlists',
  ACTIVITY: 'mt_activity'
};

export const STORAGE_ROOT = 'mt_songs';

export const R2_UPLOAD_WORKER_URL = 'https://multitracker-r2-uploader.devmultitracker.workers.dev';
const R2_WORKER_STORAGE_KEY = 'multitracker:r2-worker-url';
const R2_FOLDER_REGEX = /^[a-z0-9]{6}-[A-Za-z0-9]{1,7}$/;

export function getR2UploadWorkerUrl() {
  const hardcoded = String(R2_UPLOAD_WORKER_URL || '').trim().replace(/\/+$/, '');
  if (hardcoded) return hardcoded;
  try {
    return String(window.localStorage.getItem(R2_WORKER_STORAGE_KEY) || '')
      .trim()
      .replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function setR2UploadWorkerUrl(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  try {
    if (clean) {
      window.localStorage.setItem(R2_WORKER_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(R2_WORKER_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
  return clean;
}

/**
 * Extracts `{ folder, filename, key }` from either a protected Worker `/stem/<folder>/<file>` URL
 * or a legacy `*.r2.dev/<folder>/<file>` URL. Returns `null` for unrelated external URLs.
 * @param {string} rawUrl
 * @returns {{ folder: string, filename: string, key: string }|null}
 */
export function extractR2StemLocation(rawUrl) {
  if (!rawUrl) return null;
  let u;
  try {
    u = new URL(String(rawUrl).trim());
  } catch {
    return null;
  }

  const segments = u.pathname.split('/').filter(Boolean);
  let folder = '';
  let rawFile = '';

  const workerBase = getR2UploadWorkerUrl();
  if (workerBase) {
    try {
      const workerOrigin = new URL(workerBase).origin;
      if (u.origin === workerOrigin && segments[0] === 'stem' && segments.length === 3) {
        [, folder, rawFile] = segments;
      }
    } catch {
      // Ignore malformed worker URL.
    }
  }

  if (!folder && u.hostname.endsWith('.r2.dev') && segments.length === 2) {
    [folder, rawFile] = segments;
  }

  if (!R2_FOLDER_REGEX.test(folder) || !rawFile) return null;

  let filename;
  try {
    filename = decodeURIComponent(rawFile);
  } catch {
    return null;
  }

  if (
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.length > 160
  ) {
    return null;
  }

  return { folder, filename, key: `${folder}/${filename}` };
}

/**
 * Maps an R2 stem URL (legacy `*.r2.dev` or new Worker URL) to the authenticated Worker `/stem/...` endpoint.
 * Non-R2 external URLs pass through unchanged with `requiresAuth: false`.
 * @param {string} rawUrl
 */
export function resolveProtectedStemUrl(rawUrl) {
  const loc = extractR2StemLocation(rawUrl);
  const workerUrl = getR2UploadWorkerUrl();
  if (loc && workerUrl) {
    const protectedUrl = `${workerUrl}/stem/${loc.folder}/${encodeURIComponent(loc.filename)}`;
    return {
      fetchUrl: protectedUrl,
      cacheUrl: protectedUrl,
      requiresAuth: true,
      folder: loc.folder,
      key: loc.key
    };
  }
  return {
    fetchUrl: rawUrl,
    cacheUrl: rawUrl,
    requiresAuth: false,
    folder: null,
    key: null
  };
}

export const firebaseConfig = {
  projectId: 'unserrezeptbuch-ce759',
  appId: '1:121047869598:web:a43982626336e71893f38f',
  storageBucket: 'unserrezeptbuch-ce759.firebasestorage.app',
  apiKey: 'AIzaSyB010z1AbVO8djLyfcth-fd2n9lzCdgyH4',
  authDomain: 'unserrezeptbuch-ce759.firebaseapp.com',
  messagingSenderId: '121047869598',
  measurementId: 'G-0NQW0VXGM7'
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);
storage.maxUploadRetryTime = 15000;
storage.maxOperationRetryTime = 15000;
