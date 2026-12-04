import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { getStorage } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js';

export const ADMIN_EMAIL = 'daniel.howahl@gmail.com';

export const COLLECTIONS = {
  USERS: 'mt_users',
  SONGS: 'mt_songs',
  PRIVATE_SONGS: 'mt_private_songs',
  ACTIVITY: 'mt_activity'
};

export const STORAGE_ROOT = 'mt_songs';

export const R2_PUBLIC_BASE_URL = 'https://pub-8b4b77ed104e49d394115540eded45a9.r2.dev';
export const R2_UPLOAD_WORKER_URL = 'https://multitracker-r2-uploader.devmultitracker.workers.dev';
const R2_WORKER_STORAGE_KEY = 'multitracker:r2-worker-url';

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
