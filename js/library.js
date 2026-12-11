import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import {
  deleteObject,
  getBlob,
  ref,
  uploadBytesResumable
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js';
import {
  buildSongCacheKey,
  decodedSongCache,
  evictSongCache,
  fetchStemArrayBuffer,
  getCachedStorageBuffer,
  getRecommendedConcurrency,
  putCachedStorageBuffer,
  recordSongCached,
  runWithConcurrency,
  storagePathToCacheUrl
} from './audio-cache.js?v=20261204c';
import { stemNameFromUrl } from './audio-engine.js?v=20261211f';
import { serializeChordsForFirestore } from './chords.js?v=20261211f';
import {
  COLLECTIONS,
  STORAGE_ROOT,
  auth,
  db,
  extractR2StemLocation,
  getR2UploadWorkerUrl,
  resolveProtectedStemUrl,
  storage
} from './firebase-config.js?v=20261211f';
import { serializePlaylistItemsForFirestore } from './playlist.js?v=20261211f';

const CLICK_NAME_REGEX = /click|klick|metronom|cue|count/i;
const ACTIVITY_TYPES = new Set(['app_open', 'song_open', 'song_play', 'preset_save']);

/**
 * Generates a sanitized filename that never collides case-insensitively with `existingFilenames`
 * so newly uploaded stems get distinct immutable cache URLs.
 * @param {string} rawFilename
 * @param {Array<string>} [existingFilenames]
 * @returns {string}
 */
export function makeCollisionSafeFilename(rawFilename, existingFilenames = []) {
  const cleanRaw = String(rawFilename || '').trim() || 'stem.mp3';
  const sanitized = cleanRaw
    .replace(/[/\\]+/g, '_')
    .replace(/[^\w.\-() ]+/g, '_')
    .trim() || 'stem.mp3';

  const used = new Set(
    (Array.isArray(existingFilenames) ? existingFilenames : [])
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (!used.has(sanitized.toLowerCase())) {
    return sanitized;
  }

  const dotIdx = sanitized.lastIndexOf('.');
  const base = dotIdx > 0 ? sanitized.slice(0, dotIdx) : sanitized;
  const ext = dotIdx > 0 ? sanitized.slice(dotIdx) : '';

  let counter = 2;
  while (counter < 1000) {
    const candidate = `${base}_${counter}${ext}`;
    if (!used.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
  return `${base}_${Date.now()}${ext}`;
}

/**
 * Validates and serializes staged song stems (`1..32`) into compact Firestore stem entries.
 * @param {Array<object>} stems
 * @returns {Array<object>}
 */
export function serializeStemsForFirestore(stems) {
  if (!Array.isArray(stems) || !stems.length) {
    throw new Error('Mindestens ein Stem muss im Song verbleiben.');
  }
  if (stems.length > 32) {
    throw new Error('Maximal 32 Stems pro Song erlaubt.');
  }

  return stems.map((s, idx) => {
    const name = String(s?.name || '').trim().slice(0, 80) || `Spur ${idx + 1}`;
    const out = {
      name,
      click: Boolean(s?.click)
    };
    if (s?.url) {
      out.url = String(s.url);
    } else if (s?.storagePath) {
      out.storagePath = String(s.storagePath);
    } else {
      throw new Error(`Stem „${name}“ hat keine gültige Datei-Quelle.`);
    }
    if (s?.defaultMute) {
      out.defaultMute = true;
    }
    const offsetMs = Number.isFinite(Number(s?.offsetMs))
      ? Math.max(-250, Math.min(250, Math.round(Number(s.offsetMs))))
      : 0;
    if (offsetMs !== 0) {
      out.offsetMs = offsetMs;
    }
    return out;
  });
}

function serializeCombinedMarkers(markers, clickCues = []) {
  const structureList = (Array.isArray(markers) ? markers : []).map((m) => ({
    id: String(m.id || ''),
    label: String(m.label || 'Marker').trim().slice(0, 32),
    time: Number(m.time) || 0,
    color: String(m.color || '#38bdf8')
  }));

  const clickList = (Array.isArray(clickCues) ? clickCues : [])
    .filter((c) => c && (c.state === 'on' || c.state === 'off') && Number.isFinite(Number(c.time)))
    .map((c) => ({
      id: String(c.id || ''),
      label: c.state === 'on' ? 'ClickOn' : 'ClickOff',
      time: Number(c.time) || 0,
      color: c.state === 'on' ? '#22c55e' : '#ef4444',
      kind: 'click',
      clickState: c.state
    }));

  return [...structureList, ...clickList].slice(0, 64);
}

function splitLoadedMarkers(rawMarkers) {
  const defaultMarkers = [];
  const defaultClickCues = [];
  if (!Array.isArray(rawMarkers)) {
    return { defaultMarkers, defaultClickCues };
  }
  for (const m of rawMarkers) {
    if (!m || typeof m !== 'object') continue;
    if (m.kind === 'click' || m.clickState === 'on' || m.clickState === 'off') {
      const state = m.clickState === 'on' || m.clickState === 'off'
        ? m.clickState
        : /^click\s*on$/i.test(String(m.label || '').trim())
          ? 'on'
          : 'off';
      defaultClickCues.push({
        id: m.id,
        state,
        time: m.time
      });
    } else {
      defaultMarkers.push(m);
    }
  }
  return { defaultMarkers, defaultClickCues };
}

/**
 * Manages protected Band Song Library (`mt_songs`), private stem storage (`mt_songs/`),
 * and admin member approvals (`mt_users`).
 */
export class LibraryService {
  _songCollection(visibilityOrCollection) {
    return visibilityOrCollection === 'private' ||
      visibilityOrCollection === COLLECTIONS.PRIVATE_SONGS
      ? COLLECTIONS.PRIVATE_SONGS
      : COLLECTIONS.SONGS;
  }

  /**
   * Subscribes to all protected band songs in Firestore.
   * @param {(songs: Array<object>) => void} onUpdate
   * @param {(err: Error) => void} [onError]
   * @returns {() => void}
   */
  subscribeSongs(onUpdate, onError = () => {}) {
    const q = query(collection(db, COLLECTIONS.SONGS), orderBy('createdAt', 'desc'));
    return onSnapshot(
      q,
      (snap) => {
        const songs = snap.docs.map((d) => ({
          id: d.id,
          visibility: 'band',
          collectionName: COLLECTIONS.SONGS,
          ...d.data()
        }));
        onUpdate(songs);
      },
      (err) => onError(err)
    );
  }

  /**
   * Subscribes to admin-only private backing tracks in `mt_private_songs`.
   * @param {(songs: Array<object>) => void} onUpdate
   * @param {(err: Error) => void} [onError]
   * @returns {() => void}
   */
  subscribePrivateSongs(onUpdate, onError = () => {}) {
    const q = query(collection(db, COLLECTIONS.PRIVATE_SONGS), orderBy('createdAt', 'desc'));
    return onSnapshot(
      q,
      (snap) => {
        const songs = snap.docs.map((d) => ({
          id: d.id,
          visibility: 'private',
          collectionName: COLLECTIONS.PRIVATE_SONGS,
          ...d.data()
        }));
        onUpdate(songs);
      },
      (err) => onError(err)
    );
  }

  /**
   * Subscribes to all registered member profiles (admin-only per security rules).
   * @param {(users: Array<object>) => void} onUpdate
   * @param {(err: Error) => void} [onError]
   * @returns {() => void}
   */
  subscribeUsers(onUpdate, onError = () => {}) {
    const q = query(collection(db, COLLECTIONS.USERS), orderBy('createdAt', 'desc'));
    return onSnapshot(
      q,
      (snap) => {
        const users = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
        onUpdate(users);
      },
      (err) => onError(err)
    );
  }

  async updateUserAccess(uid, { status, role, displayName }) {
    const userRef = doc(db, COLLECTIONS.USERS, uid);
    const payload = { updatedAt: serverTimestamp() };
    if (status) payload.status = status;
    if (role) payload.role = role;
    if (typeof displayName === 'string') payload.displayName = displayName.slice(0, 80);
    await updateDoc(userRef, payload);
  }

  async deleteUserProfile(uid) {
    await deleteDoc(doc(db, COLLECTIONS.USERS, uid));
  }

  /**
   * Logs an approved band member action into `mt_activity`.
   * Fails silently so logging never interrupts playback or UI flows.
   */
  async logActivity({ uid, displayName, email, type, songTitle = '', detail = '' }) {
    if (!uid || !ACTIVITY_TYPES.has(type)) return;
    const cleanUid = String(uid).slice(0, 128);
    const cleanEmail = String(email || '').trim().slice(0, 254);
    const cleanName = (String(displayName || '').trim() || cleanEmail || 'Bandmitglied').slice(0, 80);
    const payload = {
      uid: cleanUid,
      displayName: cleanName,
      email: cleanEmail,
      type,
      songTitle: String(songTitle || '').trim().slice(0, 120),
      detail: String(detail || '').trim().slice(0, 120),
      createdAt: serverTimestamp()
    };

    try {
      await setDoc(doc(collection(db, COLLECTIONS.ACTIVITY)), payload);
    } catch {
      // Ignore logging errors (e.g. rules not updated yet or offline).
    }
  }

  /**
   * Subscribes to the newest band activity events (admin-only per security rules).
   * @param {(items: Array<object>) => void} onUpdate
   * @param {(err: Error) => void} [onError]
   * @param {number} [maxItems]
   * @returns {() => void}
   */
  subscribeActivity(onUpdate, onError = () => {}, maxItems = 60) {
    const q = query(
      collection(db, COLLECTIONS.ACTIVITY),
      orderBy('createdAt', 'desc'),
      limit(maxItems)
    );
    return onSnapshot(
      q,
      (snap) => {
        const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        onUpdate(items);
      },
      (err) => onError(err)
    );
  }

  /**
   * Saves a song backed by external CORS-enabled stem URLs into Firestore `mt_songs`.
   */
  async createExternalSong({ title, bpm, notes, stems, visibility = 'band' }, adminUid) {
    const cleanTitle = (title || '').trim().slice(0, 120);
    if (!cleanTitle) {
      throw new Error('Bitte einen Song-Titel eingeben.');
    }
    if (!Array.isArray(stems) || !stems.length) {
      throw new Error('Bitte mindestens eine gültige Stem-URL angeben.');
    }

    const targetCol = this._songCollection(visibility);
    const songRef = doc(collection(db, targetCol));
    const parsedBpm = bpm ? Number(bpm) : null;
    const preparedStems = stems.slice(0, 32).map((s, idx) => {
      const resolvedName = ((s.name || '').trim() || stemNameFromUrl(s.url, idx)).slice(0, 80);
      return {
        name: resolvedName,
        url: s.url,
        click: typeof s.click === 'boolean' ? s.click : CLICK_NAME_REGEX.test(resolvedName)
      };
    });
    const hasExplicitOrRegexClick = preparedStems.some((s) => s.click);
    if (!hasExplicitOrRegexClick && preparedStems.length) {
      preparedStems[0].click = true;
    }

    await setDoc(songRef, {
      title: cleanTitle,
      bpm: Number.isFinite(parsedBpm) && parsedBpm >= 20 && parsedBpm <= 350 ? parsedBpm : null,
      notes: (notes || '').trim().slice(0, 500),
      storageType: 'external',
      stems: preparedStems,
      createdBy: adminUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    return songRef.id;
  }

  /**
   * Uploads local audio files directly to Cloudflare R2 via the authenticated Admin Worker,
   * creating a `<6-char-random>-<first7chars>` folder (e.g. `b5j432-BlackCh`),
   * and writes the resulting song entry into Firestore `mt_songs`.
   */
  async uploadR2Song({ title, bpm, notes, files, visibility = 'band', onProgress = () => {} }, adminUid) {
    const cleanTitle = (title || '').trim().slice(0, 120);
    if (!cleanTitle) {
      throw new Error('Bitte einen Song-Titel eingeben.');
    }

    const workerUrl = getR2UploadWorkerUrl();
    if (!workerUrl) {
      throw new Error(
        'Keine Cloudflare-R2-Worker-URL hinterlegt. Bitte Worker im Ordner „cloudflare-worker“ deployen und die URL oben eintragen.'
      );
    }

    const sortedFiles = Array.from(files || [])
      .filter((f) => f && f.size > 0)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    if (!sortedFiles.length) {
      throw new Error('Bitte mindestens eine Audio-Datei auswählen.');
    }
    if (sortedFiles.length > 32) {
      throw new Error('Maximal 32 Stems pro Song erlaubt.');
    }

    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error('Nicht angemeldet.');
    }
    const idToken = await currentUser.getIdToken();

    onProgress({ current: 0, total: sortedFiles.length, label: 'Erstelle R2-Song-Ordner…' });
    let folderRes;
    try {
      folderRes = await fetch(`${workerUrl}/folder`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({ title: cleanTitle })
      });
    } catch {
      throw new Error(
        `Cloudflare-Worker (${workerUrl}) nicht erreichbar. Prüfe die Worker-URL und Internetverbindung.`
      );
    }

    if (!folderRes.ok) {
      const errBody = await folderRes.json().catch(() => ({}));
      throw new Error(errBody.error || `Worker-Fehler (${folderRes.status}) beim Erstellen des Ordners.`);
    }

    const { folder } = await folderRes.json();
    const uploadedStems = [];

    for (let i = 0; i < sortedFiles.length; i += 1) {
      const file = sortedFiles[i];
      const uploadUrl = `${workerUrl}/upload?folder=${encodeURIComponent(folder)}&filename=${encodeURIComponent(file.name)}`;

      const result = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', uploadUrl);
        xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

        xhr.upload.onprogress = (evt) => {
          const ratio = evt.lengthComputable && evt.total > 0 ? evt.loaded / evt.total : 0;
          onProgress({
            current: i + ratio,
            total: sortedFiles.length,
            label: `R2 Upload (${folder}): ${file.name}`
          });
        };

        xhr.onload = () => {
          let parsed = {};
          try {
            parsed = JSON.parse(xhr.responseText || '{}');
          } catch {
            // Ignore non-JSON body.
          }
          if (xhr.status >= 200 && xhr.status < 300 && parsed.url) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `R2-Upload fehlgeschlagen (HTTP ${xhr.status}) für „${file.name}“.`));
          }
        };

        xhr.onerror = () => {
          reject(new Error(`Netzwerk- oder CORS-Fehler beim Upload von „${file.name}“ nach Cloudflare R2.`));
        };

        xhr.send(file);
      });

      const resolvedName = stemNameFromUrl(result.url, i);
      uploadedStems.push({
        name: resolvedName,
        url: result.url,
        click: CLICK_NAME_REGEX.test(resolvedName)
      });
    }

    if (!uploadedStems.some((s) => s.click) && uploadedStems.length) {
      uploadedStems[0].click = true;
    }

    const targetCol = this._songCollection(visibility);
    const songRef = doc(collection(db, targetCol));
    const parsedBpm = bpm ? Number(bpm) : null;
    await setDoc(songRef, {
      title: cleanTitle,
      bpm: Number.isFinite(parsedBpm) && parsedBpm >= 20 && parsedBpm <= 350 ? parsedBpm : null,
      notes: (notes || '').trim().slice(0, 500),
      storageType: 'external',
      stems: uploadedStems,
      createdBy: adminUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    return { songId: songRef.id, folder };
  }

  /**
   * Uploads local stem files to private Firebase Storage (`/mt_songs/{songId}/{filename}`)
   * and writes the song metadata document into Firestore `mt_songs`.
   */
  async uploadStorageSong({ title, bpm, notes, files, visibility = 'band', onProgress = () => {} }, adminUid) {
    const cleanTitle = (title || '').trim().slice(0, 120);
    if (!cleanTitle) {
      throw new Error('Bitte einen Song-Titel eingeben.');
    }

    const sortedFiles = Array.from(files || [])
      .filter((f) => f && f.size > 0)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    if (!sortedFiles.length) {
      throw new Error('Bitte mindestens eine Audio-Datei auswählen.');
    }
    if (sortedFiles.length > 32) {
      throw new Error('Maximal 32 Stems pro Song erlaubt.');
    }

    const targetCol = this._songCollection(visibility);
    const songRef = doc(collection(db, targetCol));
    const songId = songRef.id;
    const stems = [];
    const anyRegexClick = sortedFiles.some((f) => CLICK_NAME_REGEX.test(f.name));

    for (let i = 0; i < sortedFiles.length; i += 1) {
      const file = sortedFiles[i];
      const safeName = file.name.replace(/[^\w.\-() ]+/g, '_');
      const storagePath = `${STORAGE_ROOT}/${songId}/${String(i + 1).padStart(2, '0')}_${safeName}`;
      const fileRef = ref(storage, storagePath);

      try {
        await new Promise((resolve, reject) => {
          const task = uploadBytesResumable(fileRef, file, {
            contentType: file.type || 'application/octet-stream'
          });
          task.on(
            'state_changed',
            (snap) => {
              const fileRatio = snap.totalBytes ? snap.bytesTransferred / snap.totalBytes : 0;
              onProgress({
                current: i + fileRatio,
                total: sortedFiles.length,
                label: `Upload: ${file.name}`
              });
            },
            (err) => reject(err),
            () => resolve()
          );
        });
      } catch (err) {
        const code = err?.code || '';
        const msg =
          code === 'storage/unauthorized'
            ? 'Firebase Storage Upload verweigert. Bitte ergänze die Storage Rules für /mt_songs aus storage.rules in der Firebase Console (oder nutze „Externe Stem-URLs“).'
            : 'Firebase Storage ist für unserrezeptbuch-ce759 noch nicht aktiviert oder blockiert den Request (CORS). Aktiviere Storage in der Firebase Console (inkl. cors.json + storage.rules) oder nutze „Externe Stem-URLs“.';
        throw new Error(msg);
      }

      const stemName = file.name.replace(/\.[^.]+$/, '');
      const isClick = anyRegexClick ? CLICK_NAME_REGEX.test(stemName) : i === 0;
      stems.push({
        name: stemName.slice(0, 80),
        storagePath,
        click: isClick
      });
    }

    const parsedBpm = bpm ? Number(bpm) : null;
    await setDoc(songRef, {
      title: cleanTitle,
      bpm: Number.isFinite(parsedBpm) && parsedBpm >= 20 && parsedBpm <= 350 ? parsedBpm : null,
      notes: (notes || '').trim().slice(0, 500),
      storageType: 'storage',
      stems,
      createdBy: adminUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    return songId;
  }

  /**
   * Moves a song between the Band library (`mt_songs`) and admin-only private library (`mt_private_songs`),
   * preserving its exact document ID, stems, markers, BPM, and band presets via an atomic batch write.
   * @param {object} song
   * @param {'band'|'private'} targetVisibility
   */
  async setSongVisibility(song, targetVisibility) {
    if (!song?.id) return;
    if (targetVisibility !== 'band' && targetVisibility !== 'private') return;

    const sourceCol = this._songCollection(song.collectionName || song.visibility || 'band');
    const targetCol = this._songCollection(targetVisibility);
    if (sourceCol === targetCol) return;

    const payload = {
      title: String(song.title || 'Unbenannter Song').trim().slice(0, 120) || 'Unbenannter Song',
      bpm:
        typeof song.bpm === 'number' && Number.isFinite(song.bpm) && song.bpm >= 20 && song.bpm <= 350
          ? song.bpm
          : null,
      notes: typeof song.notes === 'string' ? song.notes.slice(0, 500) : '',
      storageType: song.storageType === 'storage' ? 'storage' : 'external',
      stems: Array.isArray(song.stems) ? song.stems.slice(0, 32) : [],
      createdBy: String(song.createdBy || auth.currentUser?.uid || '').slice(0, 128),
      createdAt: song.createdAt || serverTimestamp(),
      updatedAt: serverTimestamp()
    };
    if (Array.isArray(song.markers)) {
      payload.markers = song.markers.slice(0, 64);
    }
    if (Array.isArray(song.bandPresets)) {
      payload.bandPresets = song.bandPresets.slice(0, 20);
    }
    if (Array.isArray(song.chords)) {
      payload.chords = song.chords.slice(0, 300);
    }

    const batch = writeBatch(db);
    batch.set(doc(db, targetCol, song.id), payload);
    batch.delete(doc(db, sourceCol, song.id));
    await batch.commit();
  }

  async deleteSong(song) {
    if (!song?.id) return;
    const sourceCol = this._songCollection(song.collectionName || song.visibility || 'band');
    if (song.storageType === 'storage' && Array.isArray(song.stems)) {
      await Promise.allSettled(
        song.stems
          .filter((s) => s.storagePath)
          .map((s) => deleteObject(ref(storage, s.storagePath)))
      );
    } else if (song.storageType === 'external' && Array.isArray(song.stems) && song.stems[0]?.url) {
      const workerUrl = getR2UploadWorkerUrl();
      const loc = extractR2StemLocation(song.stems[0].url);
      if (workerUrl && loc?.folder && auth.currentUser) {
        try {
          const idToken = await auth.currentUser.getIdToken();
          await fetch(`${workerUrl}/folder?folder=${encodeURIComponent(loc.folder)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${idToken}` }
          });
        } catch {
          // Best-effort R2 cleanup; Firestore song document still gets deleted below.
        }
      }
    }
    await deleteDoc(doc(db, sourceCol, song.id));
    void evictSongCache(song.id);
  }

  /**
   * Updates the ordered stems of an existing song (Admin only):
   * uploads staged new audio files into the song's R2 folder (or Firebase Storage),
   * updates Firestore `stems`, deletes removed audio files best-effort, and clears RAM cache.
   */
  async saveUpdatedSongStems(song, { stagedStems, removedStems = [], onProgress = () => {} }) {
    if (!song?.id) {
      throw new Error('Song-ID fehlt.');
    }
    if (!Array.isArray(stagedStems) || !stagedStems.length) {
      throw new Error('Mindestens ein Stem muss im Song verbleiben.');
    }
    if (stagedStems.length > 32) {
      throw new Error('Maximal 32 Stems pro Song erlaubt.');
    }

    const sourceCol = this._songCollection(song.collectionName || song.visibility || 'band');
    const newItems = stagedStems.filter((s) => s?.file instanceof File);
    const workerUrl = getR2UploadWorkerUrl();
    const isStorageSong = song.storageType === 'storage';

    let idToken = null;
    const needsWorkerAuth =
      (!isStorageSong && newItems.length > 0) ||
      removedStems.some((r) => Boolean(extractR2StemLocation(r?.url)?.key));

    if (needsWorkerAuth) {
      if (!workerUrl) {
        throw new Error('Keine Cloudflare-R2-Worker-URL konfiguriert.');
      }
      if (!auth.currentUser) {
        throw new Error('Nicht angemeldet.');
      }
      idToken = await auth.currentUser.getIdToken();
    }

    const uploadedByItem = new Map();

    if (newItems.length > 0) {
      if (isStorageSong) {
        for (let i = 0; i < newItems.length; i += 1) {
          const item = newItems[i];
          const safeName = makeCollisionSafeFilename(
            item.file.name,
            stagedStems.map((s) => (s.storagePath ? s.storagePath.split('/').pop() : s.name))
          );
          const storagePath = `${STORAGE_ROOT}/${song.id}/${Date.now()}_${safeName}`;
          const fileRef = ref(storage, storagePath);
          await new Promise((resolve, reject) => {
            const task = uploadBytesResumable(fileRef, item.file, {
              contentType: item.file.type || 'application/octet-stream'
            });
            task.on(
              'state_changed',
              (snap) => {
                const ratio = snap.totalBytes ? snap.bytesTransferred / snap.totalBytes : 0;
                onProgress({
                  current: i + ratio,
                  total: newItems.length,
                  label: `Upload: ${item.file.name}`
                });
              },
              (err) => reject(err),
              () => resolve()
            );
          });
          uploadedByItem.set(item, { storagePath });
        }
      } else {
        let folder = null;
        const existingFilenames = [];
        for (const s of [...stagedStems, ...(Array.isArray(removedStems) ? removedStems : [])]) {
          const loc = extractR2StemLocation(s?.url);
          if (loc?.folder && !folder) folder = loc.folder;
          if (loc?.filename) existingFilenames.push(loc.filename);
        }

        if (!folder) {
          onProgress({ current: 0, total: newItems.length, label: 'Erstelle R2-Song-Ordner…' });
          const folderRes = await fetch(`${workerUrl}/folder`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`
            },
            body: JSON.stringify({ title: song.title || 'Song' })
          });
          if (!folderRes.ok) {
            const errBody = await folderRes.json().catch(() => ({}));
            throw new Error(errBody.error || `Worker-Fehler (${folderRes.status}) beim Erstellen des Ordners.`);
          }
          const folderData = await folderRes.json();
          folder = folderData.folder;
        }

        for (let i = 0; i < newItems.length; i += 1) {
          const item = newItems[i];
          const uniqueFilename = makeCollisionSafeFilename(item.file.name, existingFilenames);
          existingFilenames.push(uniqueFilename);
          const uploadUrl = `${workerUrl}/upload?folder=${encodeURIComponent(folder)}&filename=${encodeURIComponent(uniqueFilename)}`;

          const res = await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', uploadUrl);
            xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
            xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');

            xhr.upload.onprogress = (evt) => {
              const ratio = evt.lengthComputable && evt.total > 0 ? evt.loaded / evt.total : 0;
              onProgress({
                current: i + ratio,
                total: newItems.length,
                label: `R2 Upload (${folder}): ${item.file.name}`
              });
            };

            xhr.onload = () => {
              let parsed = {};
              try {
                parsed = JSON.parse(xhr.responseText || '{}');
              } catch {
                // Ignore non-JSON body.
              }
              if (xhr.status >= 200 && xhr.status < 300 && parsed.url) {
                resolve(parsed);
              } else {
                reject(new Error(parsed.error || `R2-Upload fehlgeschlagen (HTTP ${xhr.status}) für „${item.file.name}“.`));
              }
            };

            xhr.onerror = () => {
              reject(new Error(`Netzwerk- oder CORS-Fehler beim Upload von „${item.file.name}“ nach Cloudflare R2.`));
            };

            xhr.send(item.file);
          });

          uploadedByItem.set(item, { url: res.url });
        }
      }
    }

    const resolvedStems = stagedStems.map((item) => {
      const uploaded = uploadedByItem.get(item);
      if (uploaded?.url) {
        return { ...item, url: uploaded.url };
      }
      if (uploaded?.storagePath) {
        return { ...item, storagePath: uploaded.storagePath };
      }
      return item;
    });

    const finalStems = serializeStemsForFirestore(resolvedStems);
    await updateDoc(doc(db, sourceCol, song.id), {
      stems: finalStems,
      updatedAt: serverTimestamp()
    });

    // Best-effort cleanup of removed stem files after Firestore succeeded
    if (Array.isArray(removedStems) && removedStems.length) {
      await Promise.allSettled(
        removedStems.map(async (rem) => {
          if (rem?.storagePath) {
            await deleteObject(ref(storage, rem.storagePath));
            return;
          }
          const loc = extractR2StemLocation(rem?.url);
          if (loc?.key && workerUrl && idToken) {
            await fetch(`${workerUrl}/stem/${loc.key}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${idToken}` }
            });
          }
        })
      );
    }

    decodedSongCache.deleteBySongId(song.id);
    return { ...song, stems: finalStems };
  }

  /**
   * Saves song structure markers and Click-On/Off cues onto a protected Firestore song document (Admin only).
   * @param {string} songId
   * @param {Array<{id: string, label: string, time: number, color: string}>} markers
   * @param {Array<{id: string, state: 'on'|'off', time: number}>} [clickCues]
   * @param {string} [collectionName]
   */
  async saveSongMarkers(songId, markers, clickCues = [], collectionName = COLLECTIONS.SONGS) {
    if (!songId) return;
    await updateDoc(doc(db, this._songCollection(collectionName), songId), {
      markers: serializeCombinedMarkers(markers, clickCues),
      updatedAt: serverTimestamp()
    });
  }

  /**
   * Saves timed chord events onto a protected Firestore song document (Admin only).
   * @param {string} songId
   * @param {Array<{time: number, chord: string}>} chords
   * @param {string} [collectionName]
   */
  async saveSongChords(songId, chords = [], collectionName = COLLECTIONS.SONGS) {
    if (!songId) return;
    await updateDoc(doc(db, this._songCollection(collectionName), songId), {
      chords: serializeChordsForFirestore(chords),
      updatedAt: serverTimestamp()
    });
  }

  /**
   * Saves detected/edited BPM onto a protected Firestore song document (Admin only).
   * @param {string} songId
   * @param {number} bpm
   * @param {string} [collectionName]
   */
  async saveSongBpm(songId, bpm, collectionName = COLLECTIONS.SONGS) {
    if (!songId) return;
    const parsed = Number(bpm);
    if (!Number.isFinite(parsed) || parsed < 20 || parsed > 350) {
      throw new Error('BPM muss zwischen 20 und 350 liegen.');
    }
    await updateDoc(doc(db, this._songCollection(collectionName), songId), {
      bpm: parsed,
      updatedAt: serverTimestamp()
    });
  }

  /**
   * Saves Band-wide mix presets (and optionally syncs default markers, click cues & BPM) on a Firestore song document.
   */
  async saveBandPresets(
    songId,
    bandPresets,
    { markers = null, clickCues = null, bpm = null } = {},
    collectionName = COLLECTIONS.SONGS
  ) {
    if (!songId) return;
    const payload = {
      bandPresets: (Array.isArray(bandPresets) ? bandPresets : []).slice(0, 20),
      updatedAt: serverTimestamp()
    };
    if (Array.isArray(markers) || Array.isArray(clickCues)) {
      payload.markers = serializeCombinedMarkers(markers || [], clickCues || []);
    }
    if (typeof bpm === 'number' && Number.isFinite(bpm) && bpm >= 20 && bpm <= 350) {
      payload.bpm = bpm;
    }
    await updateDoc(doc(db, this._songCollection(collectionName), songId), payload);
  }

  /**
   * Subscribes to the signed-in user's private practice presets for a given songKey.
   * Uses a single `where` filter and sorts client-side so no composite index is required.
   */
  subscribePrivatePresets(uid, songKey, onUpdate, onError = () => {}) {
    if (!uid || !songKey) return () => {};
    const q = query(
      collection(db, COLLECTIONS.USERS, uid, 'mt_presets'),
      where('songKey', '==', songKey)
    );
    return onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => (b.updatedAt?.toMillis?.() || 0) - (a.updatedAt?.toMillis?.() || 0));
        onUpdate(list);
      },
      (err) => onError(err)
    );
  }

  async savePrivatePreset(uid, { id = null, songKey, songTitle, name, snapshot }) {
    if (!uid || !songKey) throw new Error('Nicht angemeldet.');
    const cleanName = String(name || '').trim().slice(0, 60);
    if (!cleanName) throw new Error('Bitte einen Versions-Namen eingeben.');

    const colRef = collection(db, COLLECTIONS.USERS, uid, 'mt_presets');
    const docRef = id ? doc(colRef, id) : doc(colRef);
    const payload = {
      songKey: String(songKey).slice(0, 128),
      songTitle: String(songTitle || '').slice(0, 120),
      name: cleanName,
      snapshot,
      updatedAt: serverTimestamp()
    };

    if (id) {
      await updateDoc(docRef, payload);
    } else {
      await setDoc(docRef, {
        ...payload,
        createdAt: serverTimestamp()
      });
    }
    return docRef.id;
  }

  async deletePrivatePreset(uid, presetId) {
    if (!uid || !presetId) return;
    await deleteDoc(doc(db, COLLECTIONS.USERS, uid, 'mt_presets', presetId));
  }

  /**
   * Loads an approved Firestore song into the Web Audio engine.
   * @param {object} song
   * @param {import('./audio-engine.js').AudioEngine} engine
   * @param {(info: {current: number, total: number, label: string}) => void} [onProgress]
   */
  async loadSongIntoEngine(song, engine, onProgress = () => {}) {
    if (!song || !Array.isArray(song.stems) || !song.stems.length) {
      throw new Error('Dieser Song enthält keine Stems.');
    }

    const { defaultMarkers, defaultClickCues } = splitLoadedMarkers(song.markers);
    const defaultBpm = typeof song.bpm === 'number' ? song.bpm : null;
    const bandPresets = Array.isArray(song.bandPresets) ? song.bandPresets : [];
    const defaultChords = Array.isArray(song.chords) ? song.chords : [];

    if (song.storageType === 'external') {
      return engine.fetchAndDecodeUrls(song.stems, {
        title: song.title,
        manifestUrl: null,
        bandSongId: song.id,
        defaultMarkers,
        defaultClickCues,
        defaultBpm,
        bandPresets,
        defaultChords,
        onProgress
      });
    }

    const ctx = await engine.ensureContext();
    const cacheKey = buildSongCacheKey(
      song.id,
      song.stems.map((s) => s.storagePath || s.name)
    );
    const ramHit = decodedSongCache.get(cacheKey);
    if (ramHit) {
      onProgress({
        current: song.stems.length,
        total: song.stems.length,
        label: 'Sofort aus Zwischenspeicher'
      });
      return engine.loadTracks(ramHit.tracks, {
        title: song.title,
        manifestUrl: null,
        bandSongId: song.id,
        defaultMarkers,
        defaultClickCues,
        defaultBpm,
        bandPresets,
        defaultChords,
        cacheSource: 'memory'
      });
    }

    let completed = 0;
    let diskHits = 0;
    let totalBytes = 0;
    onProgress({ current: 0, total: song.stems.length, label: 'Starte paralleles Laden…' });

    const decoded = await runWithConcurrency(
      song.stems,
      getRecommendedConcurrency(),
      async (stem, i) => {
        const label = stem.name || `Spur ${i + 1}`;
        let arrayBuffer;
        let fromCache = false;
        let bytes = 0;

        const diskHit = await getCachedStorageBuffer(stem.storagePath);
        if (diskHit) {
          arrayBuffer = diskHit.arrayBuffer;
          bytes = diskHit.bytes;
          fromCache = true;
        } else {
          let blob;
          try {
            blob = await getBlob(ref(storage, stem.storagePath));
          } catch (err) {
            if (err?.code === 'storage/unauthorized') {
              throw new Error('Zugriff verweigert: Dein Konto ist nicht für diese Stems freigegeben.');
            }
            throw new Error(
              `Stem „${label}“ konnte nicht aus Firebase Storage geladen werden (CORS oder Netzwerk prüfen).`
            );
          }
          arrayBuffer = await blob.arrayBuffer();
          bytes = arrayBuffer.byteLength;
          await putCachedStorageBuffer(stem.storagePath, arrayBuffer, blob.type || 'application/octet-stream');
        }

        let buffer;
        try {
          buffer = await ctx.decodeAudioData(arrayBuffer);
        } catch {
          throw new Error(`Stem „${label}“ konnte nicht dekodiert werden.`);
        }

        completed += 1;
        totalBytes += bytes;
        if (fromCache) diskHits += 1;
        onProgress({
          current: completed,
          total: song.stems.length,
          label: fromCache ? `Lokal: ${label}` : label
        });

        return {
          name: label,
          buffer,
          click: typeof stem.click === 'boolean' ? stem.click : undefined,
          defaultMute: Boolean(stem.defaultMute),
          offsetMs: Number.isFinite(Number(stem.offsetMs))
            ? Math.max(-250, Math.min(250, Math.round(Number(stem.offsetMs))))
            : 0
        };
      }
    );

    decodedSongCache.set(cacheKey, { songId: song.id, tracks: decoded });
    if (song.id) {
      await recordSongCached(
        song.id,
        song.stems.map((s) => storagePathToCacheUrl(s.storagePath)),
        totalBytes
      );
    }

    const cacheSource =
      diskHits === song.stems.length ? 'disk' : diskHits > 0 ? 'partial' : 'network';

    return engine.loadTracks(decoded, {
      title: song.title,
      manifestUrl: null,
      bandSongId: song.id,
      defaultMarkers,
      defaultClickCues,
      defaultBpm,
      bandPresets,
      defaultChords,
      cacheSource
    });
  }

  /**
   * Subscribes to Band Playlists / Setlists ordered alphabetically (German natural collation).
   */
  subscribePlaylists(onUpdate, onError = () => {}) {
    return onSnapshot(
      collection(db, COLLECTIONS.PLAYLISTS),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) =>
            String(a?.name || '')
              .trim()
              .localeCompare(String(b?.name || '').trim(), 'de', {
                sensitivity: 'base',
                numeric: true
              })
          );
        onUpdate(list);
      },
      (err) => onError(err)
    );
  }

  async createPlaylist({ name, autoPlay = false, items = [], uid }) {
    if (!uid) throw new Error('Nicht angemeldet.');
    const cleanName = String(name || '').trim().slice(0, 100);
    if (!cleanName) throw new Error('Bitte einen Playlist-Namen eingeben.');
    const docRef = doc(collection(db, COLLECTIONS.PLAYLISTS));
    await setDoc(docRef, {
      name: cleanName,
      autoPlay: Boolean(autoPlay),
      items: serializePlaylistItemsForFirestore(items),
      createdBy: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    return docRef.id;
  }

  async updatePlaylist(playlistId, { name, autoPlay, items } = {}) {
    if (!playlistId) throw new Error('Playlist-ID fehlt.');
    const payload = { updatedAt: serverTimestamp() };
    if (name !== undefined) {
      const cleanName = String(name || '').trim().slice(0, 100);
      if (!cleanName) throw new Error('Bitte einen Playlist-Namen eingeben.');
      payload.name = cleanName;
    }
    if (autoPlay !== undefined) {
      payload.autoPlay = Boolean(autoPlay);
    }
    if (items !== undefined) {
      payload.items = serializePlaylistItemsForFirestore(items);
    }
    await updateDoc(doc(db, COLLECTIONS.PLAYLISTS, playlistId), payload);
  }

  async deletePlaylist(playlistId) {
    if (!playlistId) return;
    await deleteDoc(doc(db, COLLECTIONS.PLAYLISTS, playlistId));
  }

  /**
   * Subscribes to ALL private presets of the signed-in user across all songs so
   * Playlist dropdowns can offer user-private versions before a song is loaded.
   */
  subscribeAllPrivatePresets(uid, onUpdate, onError = () => {}) {
    if (!uid) return () => {};
    return onSnapshot(
      collection(db, COLLECTIONS.USERS, uid, 'mt_presets'),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => (b.updatedAt?.toMillis?.() || 0) - (a.updatedAt?.toMillis?.() || 0));
        onUpdate(list);
      },
      (err) => onError(err)
    );
  }

  /**
   * Downloads a song's audio stems into the browser Disk Cache without decoding into RAM,
   * making subsequent playlist transitions near-instant on stage.
   */
  async preloadSongToCache(song, { onProgress = () => {} } = {}) {
    if (!song || !Array.isArray(song.stems) || !song.stems.length) {
      return { songId: song?.id || null, totalBytes: 0, fromCacheAll: true };
    }

    let completed = 0;
    let diskHits = 0;
    let totalBytes = 0;

    if (song.storageType === 'external') {
      const resolvedUrls = [];
      await runWithConcurrency(
        song.stems,
        getRecommendedConcurrency(),
        async (stem, i) => {
          const displayName = stem.name || stemNameFromUrl(stem.url, `Spur ${i + 1}`);
          const target = resolveProtectedStemUrl(stem.url);
          resolvedUrls[i] = target.cacheUrl;
          const { fromCache, bytes } = await fetchStemArrayBuffer(target.fetchUrl, {
            songId: song.id || null,
            displayName,
            cacheUrl: target.cacheUrl,
            getAuthToken: target.requiresAuth
              ? (forceRefresh) => auth.currentUser?.getIdToken(Boolean(forceRefresh))
              : null
          });
          completed += 1;
          totalBytes += bytes || 0;
          if (fromCache) diskHits += 1;
          onProgress({ current: completed, total: song.stems.length, label: displayName });
        }
      );
      if (song.id) {
        await recordSongCached(song.id, resolvedUrls.filter(Boolean), totalBytes);
      }
      return {
        songId: song.id,
        totalBytes,
        fromCacheAll: diskHits === song.stems.length
      };
    }

    await runWithConcurrency(
      song.stems,
      getRecommendedConcurrency(),
      async (stem, i) => {
        const label = stem.name || `Spur ${i + 1}`;
        const diskHit = await getCachedStorageBuffer(stem.storagePath);
        let bytes = 0;
        if (diskHit) {
          bytes = diskHit.bytes || diskHit.arrayBuffer?.byteLength || 0;
          diskHits += 1;
        } else {
          const blob = await getBlob(ref(storage, stem.storagePath));
          const arrayBuffer = await blob.arrayBuffer();
          bytes = arrayBuffer.byteLength;
          await putCachedStorageBuffer(stem.storagePath, arrayBuffer);
        }
        completed += 1;
        totalBytes += bytes;
        onProgress({ current: completed, total: song.stems.length, label });
      }
    );

    if (song.id) {
      await recordSongCached(
        song.id,
        song.stems.map((s) => storagePathToCacheUrl(s.storagePath)),
        totalBytes
      );
    }

    return {
      songId: song.id,
      totalBytes,
      fromCacheAll: diskHits === song.stems.length
    };
  }
}
