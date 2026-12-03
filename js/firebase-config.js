import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { getStorage } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js';

export const ADMIN_EMAIL = 'daniel.howahl@gmail.com';

export const COLLECTIONS = {
  USERS: 'mt_users',
  SONGS: 'mt_songs'
};

export const STORAGE_ROOT = 'mt_songs';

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
