export const MAX_PLAYLIST_ITEMS = 100;

export function normalizePlaylistPresetKey(rawKey) {
  const key = typeof rawKey === 'string' ? rawKey.trim().slice(0, 140) : '';
  if (!key) return '';
  if (key.startsWith('band:') || key.startsWith('private:')) {
    return key;
  }
  return '';
}

/**
 * Validates and compacts playlist items (0..100 entries) for Firestore storage.
 * Allows duplicate songIds (e.g. Encore / different versions).
 * @param {Array<object>} items
 * @returns {Array<object>}
 */
export function serializePlaylistItemsForFirestore(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (let i = 0; i < items.length && out.length < MAX_PLAYLIST_ITEMS; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') continue;
    const songId = typeof raw.songId === 'string' ? raw.songId.trim().slice(0, 128) : '';
    if (!songId) continue;

    const cleanId =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 64)
        : `pl-${out.length}-${Math.random().toString(36).slice(2, 7)}`;
    const songTitle = typeof raw.songTitle === 'string' ? raw.songTitle.trim().slice(0, 120) : '';
    const presetKey = normalizePlaylistPresetKey(raw.presetKey);
    const presetName = typeof raw.presetName === 'string' ? raw.presetName.trim().slice(0, 60) : '';

    const entry = {
      id: cleanId,
      songId,
      songTitle,
      presetKey
    };
    if (presetKey && presetName) {
      entry.presetName = presetName;
    }
    out.push(entry);
  }
  return out;
}

/**
 * Builds structured `<select>` version options for a Band song, combining
 * Band-Standard, Band presets, and matching user private presets (by title).
 */
export function getVersionOptionsForSong(song, userPrivatePresets = []) {
  const options = [
    { key: '', label: 'Band-Standard / Aktueller Mix', group: 'default', presetName: '' }
  ];
  if (!song) return options;

  const bandPresets = Array.isArray(song.bandPresets) ? song.bandPresets : [];
  for (const p of bandPresets) {
    if (!p || !p.id || !p.snapshot) continue;
    const cleanName = String(p.name || 'Band-Version').trim() || 'Band-Version';
    options.push({
      key: `band:${p.id}`,
      label: p.isDefault ? `Band: ${cleanName} (Standard)` : `Band: ${cleanName}`,
      group: 'band',
      presetName: cleanName
    });
  }

  const normSongTitle = String(song.title || '').trim().toLowerCase();
  if (normSongTitle && Array.isArray(userPrivatePresets)) {
    const seenPrivate = new Set();
    for (const p of userPrivatePresets) {
      if (!p || !p.id || !p.snapshot) continue;
      const pTitle = String(p.songTitle || '').trim().toLowerCase();
      if (pTitle !== normSongTitle) continue;
      if (seenPrivate.has(p.id)) continue;
      seenPrivate.add(p.id);
      const cleanName = String(p.name || 'Privat-Version').trim() || 'Privat-Version';
      options.push({
        key: `private:${p.id}`,
        label: `Privat: ${cleanName}`,
        group: 'private',
        presetName: cleanName
      });
    }
  }

  return options;
}

/**
 * Resolves a stored `presetKey` against the loaded song's `bandPresets` and
 * the signed-in user's `privatePresets`. Returns `null` cleanly if missing.
 */
export function resolvePresetSnapshotForLoadedSong(
  presetKey,
  { bandPresets = [], privatePresets = [] } = {}
) {
  const cleanKey = normalizePlaylistPresetKey(presetKey);
  if (!cleanKey) return null;

  if (cleanKey.startsWith('band:')) {
    const targetId = cleanKey.slice('band:'.length);
    const match = (Array.isArray(bandPresets) ? bandPresets : []).find((p) => p?.id === targetId);
    if (!match?.snapshot) return null;
    return {
      snapshot: match.snapshot,
      name: String(match.name || 'Band-Version'),
      kind: 'band',
      presetKey: cleanKey
    };
  }

  if (cleanKey.startsWith('private:')) {
    const targetId = cleanKey.slice('private:'.length);
    const match = (Array.isArray(privatePresets) ? privatePresets : []).find((p) => p?.id === targetId);
    if (!match?.snapshot) return null;
    return {
      snapshot: match.snapshot,
      name: String(match.name || 'Privat-Version'),
      kind: 'private',
      presetKey: cleanKey
    };
  }

  return null;
}

/**
 * Manages active playlist playback session state, safe song-to-song transitions,
 * deletion-resilient next/prev lookup, and race protection.
 */
export class PlaylistSessionController {
  constructor() {
    this.active = false;
    this.playlistId = null;
    this.playlistName = '';
    this.items = [];
    this.currentIndex = -1;
    this.autoPlay = false;
    this.isLoading = false;
    this._runToken = 0;
  }

  startAt(playlist, index, { autoPlay } = {}) {
    const items = serializePlaylistItemsForFirestore(playlist?.items || []);
    if (!items.length || index < 0 || index >= items.length) {
      return null;
    }
    this._runToken += 1;
    this.active = true;
    this.playlistId = playlist?.id || null;
    this.playlistName = String(playlist?.name || 'Playlist').trim() || 'Playlist';
    this.items = items;
    this.currentIndex = index;
    this.autoPlay = typeof autoPlay === 'boolean' ? autoPlay : Boolean(playlist?.autoPlay);
    this.isLoading = false;
    return {
      token: this._runToken,
      item: this.items[index],
      index
    };
  }

  syncPlaylistData(playlist) {
    if (!this.active || !playlist || playlist.id !== this.playlistId) return false;
    const currentItemId = this.items[this.currentIndex]?.id || null;
    const nextItems = serializePlaylistItemsForFirestore(playlist.items || []);
    this.playlistName = String(playlist.name || 'Playlist').trim() || 'Playlist';
    this.items = nextItems;
    if (!nextItems.length) {
      this.currentIndex = -1;
      return true;
    }
    if (currentItemId) {
      const relocated = nextItems.findIndex((it) => it.id === currentItemId);
      if (relocated !== -1) {
        this.currentIndex = relocated;
        return true;
      }
    }
    this.currentIndex = Math.max(0, Math.min(nextItems.length - 1, this.currentIndex));
    return true;
  }

  setAutoPlay(val) {
    this.autoPlay = Boolean(val);
  }

  getCurrentItem() {
    if (!this.active || this.currentIndex < 0 || this.currentIndex >= this.items.length) {
      return null;
    }
    return this.items[this.currentIndex] || null;
  }

  getNextPlayableIndex(fromIndex, songsById) {
    if (!this.active || !this.items.length) return -1;
    for (let i = Math.max(0, fromIndex + 1); i < this.items.length; i += 1) {
      if (!songsById || songsById.has(this.items[i].songId)) {
        return i;
      }
    }
    return -1;
  }

  getPrevPlayableIndex(fromIndex, songsById) {
    if (!this.active || !this.items.length) return -1;
    for (let i = Math.min(this.items.length - 1, fromIndex - 1); i >= 0; i -= 1) {
      if (!songsById || songsById.has(this.items[i].songId)) {
        return i;
      }
    }
    return -1;
  }

  beginTransition(nextIndex) {
    this._runToken += 1;
    this.isLoading = true;
    this.currentIndex = nextIndex;
    return this._runToken;
  }

  finishTransition(token) {
    if (token !== this._runToken) return false;
    this.isLoading = false;
    return true;
  }

  stop() {
    this._runToken += 1;
    this.active = false;
    this.playlistId = null;
    this.playlistName = '';
    this.items = [];
    this.currentIndex = -1;
    this.isLoading = false;
  }
}
