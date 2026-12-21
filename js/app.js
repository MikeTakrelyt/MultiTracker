import {
  clearAllAudioCaches,
  decodedSongCache,
  getDiskCacheStats,
  isSongCached,
  syncDiskCacheIndex
} from './audio-cache.js?v=20261204c';
import { AudioEngine } from './audio-engine.js?v=20261215f';
import { AuthService } from './auth.js?v=20261211f';
import {
  aiLyricsToChordEntries,
  attachSheetLyricsToChords,
  buildChordAlignmentPlan,
  buildUgSearchUrl,
  cleanChordSheet,
  computeRapidChordThresholdSec,
  extractLyricLinesFromSheet,
  getSongPrompterFlags,
  isNoChord,
  parseChordSheet,
  transposeChordSheet
} from './chords.js?v=20261221a';
import { ADMIN_EMAIL, COLLECTIONS, R2_UPLOAD_WORKER_URL, auth, getR2UploadWorkerUrl, setR2UploadWorkerUrl } from './firebase-config.js?v=20261211f';
import { LibraryService } from './library.js?v=20261215f';
import {
  PlaylistSessionController,
  getVersionOptionsForSong,
  resolvePresetSnapshotForLoadedSong
} from './playlist.js?v=20261211f';
import {
  RecorderEngine,
  measureMp3RoundtripDelayMs,
  renderBackingDownmixMp3Blob
} from './recorder-engine.js?v=20261221a';
import { loadLocalPrivatePresets, loadMix, saveLocalPrivatePresets, saveMix } from './storage.js?v=20261211f';
import { UIController, formatTime } from './ui.js?v=20261215f';
import { WaveformView } from './waveform.js?v=20261205a';

const engine = new AudioEngine();
const authService = new AuthService();
const libraryService = new LibraryService();
const recorder = new RecorderEngine(engine);

const waveformCanvas = document.getElementById('waveform-canvas');
const trackWaveformsStack = document.getElementById('track-waveforms-stack');
let ui = null;
const waveform = new WaveformView(waveformCanvas, {
  lanesContainer: trackWaveformsStack,
  onSeek: (seconds) => engine.seek(seconds),
  onLaneClose: (trackId) => ui?.closeTrackWaveform(trackId)
});
ui = new UIController(engine, waveform);

let currentAuth = authService.state;
let unsubSongs = null;
let unsubPrivateSongs = null;
let unsubPlaylists = null;
let unsubAllPrivatePresets = null;
let unsubUsers = null;
let unsubActivity = null;
let unsubPrivatePresets = null;
let privatePresetsLocalOnly = false;
let handledInitialManifest = false;
let loggedSessionOpenUid = null;
let currentLoadedSongCollection = COLLECTIONS.SONGS;
const lastPlayLogBySong = new Map();
const PLAY_LOG_COOLDOWN_MS = 180_000;

const isApproved = () => currentAuth.status === 'approved';

// --- Gate Views & Topbar ---
const authLoadingView = document.getElementById('auth-loading-view');
const authView = document.getElementById('auth-view');
const pendingView = document.getElementById('pending-view');
const loadView = document.getElementById('load-view');
const playerView = document.getElementById('player-view');
const setupWarningBanner = document.getElementById('setup-warning-banner');

const playerTopbarActions = document.getElementById('player-topbar-actions');
const userTopbarActions = document.getElementById('user-topbar-actions');
const userDisplayLabel = document.getElementById('user-display-label');
const userAdminPill = document.getElementById('user-admin-pill');
const btnOpenAdmin = document.getElementById('btn-open-admin');
const btnLibraryAddSong = document.getElementById('btn-library-add-song');
const btnClearAudioCache = document.getElementById('btn-clear-audio-cache');
const privateLibraryCard = document.getElementById('private-library-card');
const btnPrivateAddSong = document.getElementById('btn-private-add-song');

// Pending view elements
const pendingBadge = document.getElementById('pending-badge');
const pendingTitle = document.getElementById('pending-title');
const pendingText = document.getElementById('pending-text');
const pendingVerifyBox = document.getElementById('pending-verify-box');
const pendingError = document.getElementById('pending-error');
const btnResendVerify = document.getElementById('btn-resend-verify');

// Dialogs & Docked Panels
const adminDialog = document.getElementById('admin-dialog');
const presetDialog = document.getElementById('preset-dialog');
const songStemsDialog = document.getElementById('song-stems-dialog');
const playlistNameDialog = document.getElementById('playlist-name-dialog');
const chordStageDialog = document.getElementById('chord-stage-dialog');
const chordEditorPanel = document.getElementById('chord-editor-panel');

// Playlist DOM & State (declared early to avoid TDZ when auth/library listeners fire)
const btnPlaylistNew = document.getElementById('btn-playlist-new');
const playlistsNotice = document.getElementById('playlists-notice');
const playlistsListEl = document.getElementById('playlists-list');
const playlistDetailEl = document.getElementById('playlist-detail');
const playlistDetailTitleEl = document.getElementById('playlist-detail-title');
const playlistDetailCountEl = document.getElementById('playlist-detail-count');
const btnPlaylistRename = document.getElementById('btn-playlist-rename');
const btnPlaylistDelete = document.getElementById('btn-playlist-delete');
const btnPlaylistClose = document.getElementById('btn-playlist-close');
const chkPlaylistAutoplay = document.getElementById('chk-playlist-autoplay');
const btnPlaylistPreload = document.getElementById('btn-playlist-preload');
const playlistPreloadProgress = document.getElementById('playlist-preload-progress');
const playlistPreloadLabel = document.getElementById('playlist-preload-label');
const playlistPreloadPercent = document.getElementById('playlist-preload-percent');
const playlistPreloadBar = document.getElementById('playlist-preload-bar');
const playlistItemsListEl = document.getElementById('playlist-items-list');
const playlistAddRowEl = document.getElementById('playlist-add-row');
const playlistAddSongSelect = document.getElementById('playlist-add-song-select');
const btnPlaylistAddSong = document.getElementById('btn-playlist-add-song');

const playlistPlayerBar = document.getElementById('playlist-player-bar');
const playlistBarName = document.getElementById('playlist-bar-name');
const playlistBarPos = document.getElementById('playlist-bar-pos');
const playlistBarNext = document.getElementById('playlist-bar-next');
const btnPlaylistPrev = document.getElementById('btn-playlist-prev');
const btnPlaylistNext = document.getElementById('btn-playlist-next');
const chkPlaylistBarAutoplay = document.getElementById('chk-playlist-bar-autoplay');
const btnPlaylistExit = document.getElementById('btn-playlist-exit');

const playlistNameForm = document.getElementById('playlist-name-form');
const playlistNameDialogTitle = document.getElementById('playlist-name-dialog-title');
const playlistNameInput = document.getElementById('playlist-name-input');
const playlistNameError = document.getElementById('playlist-name-error');
const btnClosePlaylistDialog = document.getElementById('btn-close-playlist-dialog');
const btnCancelPlaylistDialog = document.getElementById('btn-cancel-playlist-dialog');
const btnSubmitPlaylistDialog = document.getElementById('btn-submit-playlist-dialog');

const playlistSession = new PlaylistSessionController();
let lastPlaylists = [];
let allUserPrivatePresets = [];
let selectedPlaylistId = null;
let playlistsErrorText = '';
let playlistPreloading = false;
let playlistDialogEditId = null;
const playlistLocalAutoPlayById = new Map();
const playlistLocalVersionOverrides = new Map();

function clearFirestoreListeners() {
  if (unsubSongs) {
    unsubSongs();
    unsubSongs = null;
  }
  if (unsubPrivateSongs) {
    unsubPrivateSongs();
    unsubPrivateSongs = null;
  }
  if (unsubPlaylists) {
    unsubPlaylists();
    unsubPlaylists = null;
  }
  if (unsubAllPrivatePresets) {
    unsubAllPrivatePresets();
    unsubAllPrivatePresets = null;
  }
  if (unsubUsers) {
    unsubUsers();
    unsubUsers = null;
  }
  if (unsubActivity) {
    unsubActivity();
    unsubActivity = null;
  }
  if (unsubPrivatePresets) {
    unsubPrivatePresets();
    unsubPrivatePresets = null;
  }
  lastPlaylists = [];
  allUserPrivatePresets = [];
  selectedPlaylistId = null;
  playlistsErrorText = '';
  playlistLocalAutoPlayById.clear();
  playlistLocalVersionOverrides.clear();
  playlistSession.stop();
  syncPlaylistPlayerBar();
  renderPlaylistsUi();
}

function recordMemberActivity(type, { songTitle = '', detail = '' } = {}) {
  if (!isApproved() || !currentAuth.user || currentAuth.rulesSetupNeeded) return;
  const displayName =
    currentAuth.profile?.displayName ||
    currentAuth.user.displayName ||
    currentAuth.user.email ||
    'Bandmitglied';
  const email = currentAuth.profile?.email || currentAuth.user.email || '';
  void libraryService.logActivity({
    uid: currentAuth.user.uid,
    displayName,
    email,
    type,
    songTitle,
    detail
  });
}

function recordSongPlayIfDue() {
  if (!engine.tracks.length) return;
  const songKey = engine.bandSongId || engine.songId || engine.songTitle || '__unknown__';
  const now = Date.now();
  const prev = lastPlayLogBySong.get(songKey) || 0;
  if (now - prev < PLAY_LOG_COOLDOWN_MS) return;
  lastPlayLogBySong.set(songKey, now);
  recordMemberActivity('song_play', { songTitle: engine.songTitle || '' });
}

function formatActivityTimestamp(ts) {
  const date = ts?.toDate?.() || (ts instanceof Date ? ts : null);
  if (!date || Number.isNaN(date.getTime())) return 'Gerade eben';
  const diffMs = Date.now() - date.getTime();
  if (diffMs >= 0 && diffMs < 60_000) return 'Gerade eben';
  if (diffMs >= 0 && diffMs < 3_600_000) {
    return `vor ${Math.max(1, Math.floor(diffMs / 60_000))} Min.`;
  }
  const timeStr = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (dateStart === todayStart) return `Heute, ${timeStr}`;
  if (dateStart === todayStart - 86_400_000) return `Gestern, ${timeStr}`;
  const dateStr = date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
  return `${dateStr}, ${timeStr}`;
}

async function teardownSessionAudio() {
  if (unsubPrivatePresets) {
    unsubPrivatePresets();
    unsubPrivatePresets = null;
  }
  playlistSession.stop();
  syncPlaylistPlayerBar();
  currentLoadedSongCollection = COLLECTIONS.SONGS;
  if (engine.tracks.length || engine.isPlaying) {
    await engine.reset();
    ui.clearToDropzone();
  }
  if (adminDialog.open) adminDialog.close();
  if (presetDialog.open) presetDialog.close();
  if (playlistNameDialog?.open) playlistNameDialog.close();
  if (chordStageDialog.open) chordStageDialog.close();
  if (chordEditorOpen) closeChordEditor();
  closeRecorderPanel();
}

function parseManualUrlLines(raw) {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return lines.map((line, idx) => {
    const pipeIdx = line.indexOf('|');
    if (pipeIdx !== -1) {
      const name = line.slice(0, pipeIdx).trim();
      const url = line.slice(pipeIdx + 1).trim();
      return { name: name || `Spur ${idx + 1}`, url };
    }
    return { url: line };
  });
}

// --- Auth State Subscription ---
authService.subscribe(async (state) => {
  currentAuth = state;
  ui.isAdmin = Boolean(state.isAdmin);
  setupWarningBanner.hidden = !state.rulesSetupNeeded;

  if (state.status === 'loading') {
    authLoadingView.hidden = false;
    authView.hidden = true;
    pendingView.hidden = true;
    loadView.hidden = true;
    playerView.hidden = true;
    playerTopbarActions.hidden = true;
    userTopbarActions.hidden = true;
    return;
  }

  authLoadingView.hidden = true;

  if (state.status === 'signed_out') {
    clearFirestoreListeners();
    handledInitialManifest = false;
    loggedSessionOpenUid = null;
    lastPlayLogBySong.clear();
    privateLibraryCard.hidden = true;
    await teardownSessionAudio();

    authView.hidden = false;
    pendingView.hidden = true;
    loadView.hidden = true;
    playerView.hidden = true;
    playerTopbarActions.hidden = true;
    userTopbarActions.hidden = true;
    return;
  }

  // Signed in (pending, rejected, or approved)
  const label = state.profile?.displayName || state.user?.displayName || state.user?.email || 'Mitglied';
  userDisplayLabel.textContent = label;
  userAdminPill.hidden = !state.isAdmin;
  btnOpenAdmin.hidden = !state.isAdmin;
  btnLibraryAddSong.hidden = !state.isAdmin;
  if (btnPlaylistNew) btnPlaylistNew.hidden = !state.isAdmin;
  privateLibraryCard.hidden = !state.isAdmin;
  userTopbarActions.hidden = false;

  if (state.status === 'pending' || state.status === 'rejected') {
    clearFirestoreListeners();
    privateLibraryCard.hidden = true;
    await teardownSessionAudio();

    authView.hidden = true;
    pendingView.hidden = false;
    loadView.hidden = true;
    playerView.hidden = true;
    playerTopbarActions.hidden = true;

    const isRejected = state.status === 'rejected';
    pendingBadge.textContent = isRejected ? 'Zugang abgelehnt' : 'Wartet auf Freigabe';
    pendingBadge.classList.toggle('is-pending', !isRejected);
    pendingBadge.classList.toggle('is-rejected', isRejected);
    pendingTitle.textContent = isRejected
      ? 'Zugriff nicht freigegeben'
      : 'Konto noch nicht freigeschaltet';

    const emailText = state.user?.email || '';
    if (isRejected) {
      pendingText.textContent = `Dein Konto (${emailText}) wurde vom Band-Admin nicht freigeschaltet.`;
      void clearAllAudioCaches().then(() => {
        updateCacheControlUi();
        rerenderSongLists();
      });
    } else if (emailText.toLowerCase() === ADMIN_EMAIL && !state.user?.emailVerified) {
      pendingText.innerHTML =
        `Dein Admin-Konto (<strong>${escapeHtml(emailText)}</strong>) ist angemeldet. ` +
        'Bitte bestätige zuerst deine E-Mail-Adresse (oder melde dich mit Google an), damit die Admin-Rechte aktiv werden.';
    } else {
      pendingText.innerHTML =
        `Dein Konto (<strong>${escapeHtml(emailText)}</strong>) wurde registriert, wartet aber noch auf die Freischaltung durch den Band-Admin. ` +
        'Sobald du freigeschaltet wirst, öffnet sich der Player automatisch.';
    }

    const needsVerify = Boolean(state.user && !state.user.emailVerified);
    pendingVerifyBox.hidden = !needsVerify;
    btnResendVerify.hidden = !needsVerify;
    pendingError.hidden = !state.error;
    pendingError.textContent = state.error || '';
    return;
  }

  // Approved member
  authView.hidden = true;
  pendingView.hidden = true;
  const hasTracksLoaded = engine.tracks.length > 0;
  playerTopbarActions.hidden = !hasTracksLoaded;
  if (hasTracksLoaded) {
    loadView.hidden = true;
    playerView.hidden = false;
  } else {
    loadView.hidden = false;
    playerView.hidden = true;
  }

  if (!unsubSongs && !state.rulesSetupNeeded) {
    unsubSongs = libraryService.subscribeSongs(
      (songs) => renderBandSongs(songs),
      (err) => {
        if (err?.code === 'permission-denied') {
          setupWarningBanner.hidden = false;
        }
        renderBandSongs([], 'Songbibliothek konnte noch nicht geladen werden.');
      }
    );
  } else if (state.rulesSetupNeeded) {
    renderBandSongs([], 'Bitte zuerst die Firestore-Regeln für mt_users und mt_songs in Firebase hinterlegen.');
  }

  if (!unsubPlaylists && !state.rulesSetupNeeded) {
    unsubPlaylists = libraryService.subscribePlaylists(
      (playlists) => {
        playlistsErrorText = '';
        lastPlaylists = Array.isArray(playlists) ? playlists : [];
        if (selectedPlaylistId && !lastPlaylists.some((p) => p.id === selectedPlaylistId)) {
          selectedPlaylistId = null;
        }
        if (playlistSession.active && playlistSession.playlistId) {
          const activePl = lastPlaylists.find((p) => p.id === playlistSession.playlistId);
          if (activePl) {
            playlistSession.syncPlaylistData(activePl);
            syncPlaylistPlayerBar();
          }
        }
        renderPlaylistsUi();
      },
      (err) => {
        const isPerm = err?.code === 'permission-denied' || /permission/i.test(err?.message || '');
        playlistsErrorText = isPerm
          ? 'Playlists sind in Firestore noch nicht freigeschaltet: Bitte die mt_playlists-Regel aus firestore.rules in der Firebase Console (unserrezeptbuch-ce759) ergänzen und veröffentlichen.'
          : 'Playlists konnten nicht geladen werden.';
        renderPlaylistsUi();
      }
    );
  } else if (state.rulesSetupNeeded) {
    playlistsErrorText = 'Bitte zuerst die Firestore-Regeln in Firebase hinterlegen.';
    renderPlaylistsUi();
  }

  if (!unsubAllPrivatePresets && state.user?.uid && !state.rulesSetupNeeded) {
    unsubAllPrivatePresets = libraryService.subscribeAllPrivatePresets(
      state.user.uid,
      (list) => {
        allUserPrivatePresets = Array.isArray(list) ? list : [];
        renderPlaylistsUi();
      },
      () => {
        allUserPrivatePresets = [];
      }
    );
  }

  if (state.isAdmin && !unsubUsers && !state.rulesSetupNeeded) {
    unsubUsers = libraryService.subscribeUsers(
      (users) => renderAdminUsers(users),
      () => renderAdminUsers([], 'Nutzerliste konnte nicht geladen werden.')
    );
  }

  if (state.isAdmin && !unsubPrivateSongs && !state.rulesSetupNeeded) {
    unsubPrivateSongs = libraryService.subscribePrivateSongs(
      (songs) => renderPrivateSongs(songs),
      (err) => {
        const isPerm = err?.code === 'permission-denied';
        renderPrivateSongs(
          [],
          isPerm
            ? 'Private Songs sind in Firestore noch nicht freigeschaltet: Bitte mt_private_songs aus firestore.rules in Firebase ergänzen.'
            : 'Private Songs konnten nicht geladen werden.'
        );
      }
    );
  }

  if (state.isAdmin && !unsubActivity && !state.rulesSetupNeeded) {
    unsubActivity = libraryService.subscribeActivity(
      (items) => renderAdminActivity(items),
      (err) => {
        const isPerm = err?.code === 'permission-denied';
        renderAdminActivity(
          [],
          isPerm
            ? 'Aktivitätslog ist in Firestore noch nicht freigeschaltet: Bitte die mt_activity-Regel aus firestore.rules in der Firebase Console (unserrezeptbuch-ce759) ergänzen und veröffentlichen.'
            : 'Aktivitäten konnten nicht geladen werden.'
        );
      }
    );
  }

  if (!state.rulesSetupNeeded && state.user && loggedSessionOpenUid !== state.user.uid) {
    loggedSessionOpenUid = state.user.uid;
    recordMemberActivity('app_open');
  }

  if (!handledInitialManifest) {
    handledInitialManifest = true;
    void maybeAutoLoadManifestFromUrl();
  }
});

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- Auth Form Handlers ---
const tabAuthLogin = document.getElementById('tab-auth-login');
const tabAuthRegister = document.getElementById('tab-auth-register');
const authNameGroup = document.getElementById('auth-name-group');
const authNameInput = document.getElementById('auth-name');
const authEmailInput = document.getElementById('auth-email');
const authPasswordInput = document.getElementById('auth-password');
const btnAuthSubmit = document.getElementById('btn-auth-submit');
const authError = document.getElementById('auth-error');
const authInfo = document.getElementById('auth-info');
let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode;
  const isRegister = mode === 'register';
  tabAuthLogin.classList.toggle('is-active', !isRegister);
  tabAuthRegister.classList.toggle('is-active', isRegister);
  tabAuthLogin.setAttribute('aria-selected', String(!isRegister));
  tabAuthRegister.setAttribute('aria-selected', String(isRegister));
  authNameGroup.hidden = !isRegister;
  authPasswordInput.autocomplete = isRegister ? 'new-password' : 'current-password';
  btnAuthSubmit.textContent = isRegister ? 'Konto registrieren' : 'Anmelden';
  authError.hidden = true;
  authInfo.hidden = true;
}

tabAuthLogin.addEventListener('click', () => setAuthMode('login'));
tabAuthRegister.addEventListener('click', () => setAuthMode('register'));

document.getElementById('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.hidden = true;
  authInfo.hidden = true;
  btnAuthSubmit.disabled = true;

  try {
    const email = authEmailInput.value;
    const password = authPasswordInput.value;
    if (authMode === 'register') {
      await authService.registerEmail(email, password, authNameInput.value);
    } else {
      await authService.signInEmail(email, password);
    }
    authPasswordInput.value = '';
  } catch (err) {
    authError.textContent = err.message || 'Anmeldung fehlgeschlagen.';
    authError.hidden = false;
  } finally {
    btnAuthSubmit.disabled = false;
  }
});

document.getElementById('btn-google-signin').addEventListener('click', async () => {
  authError.hidden = true;
  authInfo.hidden = true;
  try {
    await authService.signInGoogle();
  } catch (err) {
    authError.textContent = err.message || 'Google-Anmeldung fehlgeschlagen.';
    authError.hidden = false;
  }
});

document.getElementById('btn-forgot-password').addEventListener('click', async () => {
  authError.hidden = true;
  authInfo.hidden = true;
  const email = authEmailInput.value.trim();
  if (!email) {
    authError.textContent = 'Bitte gib oben zuerst deine E-Mail-Adresse ein.';
    authError.hidden = false;
    return;
  }
  try {
    await authService.resetPassword(email);
    authInfo.textContent = `Passwort-Reset-Link wurde an ${email} gesendet.`;
    authInfo.hidden = false;
  } catch (err) {
    authError.textContent = err.message || 'Passwort-Reset fehlgeschlagen.';
    authError.hidden = false;
  }
});

// Pending view & Logout actions
document.getElementById('btn-recheck-status').addEventListener('click', async () => {
  pendingError.hidden = true;
  try {
    await authService.reloadCurrentUser();
    window.location.reload();
  } catch (err) {
    pendingError.textContent = err.message || 'Status konnte nicht aktualisiert werden.';
    pendingError.hidden = false;
  }
});

btnResendVerify.addEventListener('click', async () => {
  pendingError.hidden = true;
  try {
    await authService.resendVerification();
    ui.showToast('Bestätigungs-E-Mail wurde erneut gesendet');
  } catch (err) {
    pendingError.textContent = err.message || 'E-Mail konnte nicht gesendet werden.';
    pendingError.hidden = false;
  }
});

async function performLogout() {
  clearFirestoreListeners();
  decodedSongCache.clear();
  updateCacheControlUi();
  await teardownSessionAudio();
  clearManifestQueryParam();
  await authService.logout();
}

document.getElementById('btn-logout').addEventListener('click', performLogout);
document.getElementById('btn-pending-logout').addEventListener('click', performLogout);

// --- Band & Private Song Library Rendering ---
const bandSongsList = document.getElementById('band-songs-list');
const privateSongsList = document.getElementById('private-songs-list');
let lastBandSongs = [];
let lastPrivateSongs = [];

function updateCacheControlUi() {
  if (!btnClearAudioCache) return;
  const { songCount, totalBytes } = getDiskCacheStats();
  const hasAny = songCount > 0 || decodedSongCache.size > 0;
  btnClearAudioCache.hidden = !hasAny;
  if (!hasAny) return;
  const mb = totalBytes > 0 ? Math.max(1, Math.round(totalBytes / (1024 * 1024))) : 0;
  btnClearAudioCache.textContent = mb > 0 ? `Cache leeren (${mb} MB)` : 'Cache leeren';
}

function rerenderSongLists() {
  if (lastBandSongs.length) renderBandSongs(lastBandSongs);
  if (lastPrivateSongs.length && currentAuth.isAdmin) renderPrivateSongs(lastPrivateSongs);
  renderPlaylistsUi();
}

btnClearAudioCache.addEventListener('click', async () => {
  btnClearAudioCache.disabled = true;
  try {
    await clearAllAudioCaches();
    updateCacheControlUi();
    rerenderSongLists();
    ui.showToast('Lokaler Audio-Cache geleert');
  } finally {
    btnClearAudioCache.disabled = false;
  }
});

void syncDiskCacheIndex().then(() => {
  updateCacheControlUi();
  rerenderSongLists();
});

function renderSongList(containerEl, songs, { errorText = '', emptyText, isPrivateList = false }) {
  containerEl.innerHTML = '';

  if (errorText) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = errorText;
    containerEl.appendChild(p);
    return;
  }

  if (!songs.length) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = emptyText;
    containerEl.appendChild(p);
    return;
  }

  const sortedSongs = [...songs].sort((a, b) =>
    String(a?.title || '')
      .trim()
      .localeCompare(String(b?.title || '').trim(), 'de', { sensitivity: 'base', numeric: true })
  );

  for (const song of sortedSongs) {
    const row = document.createElement('div');
    row.className = 'song-item';

    const meta = document.createElement('div');
    meta.className = 'song-item-meta';

    const titleRow = document.createElement('div');
    titleRow.className = 'song-item-title-row';

    const titleEl = document.createElement('span');
    titleEl.className = 'song-item-title';
    titleEl.textContent = song.title || 'Unbenannter Song';
    titleRow.appendChild(titleEl);

    const flags = getSongPrompterFlags(song);
    const hasChords = flags.hasChords;
    const hasLyrics =
      flags.hasLyrics || (currentAuth.isAdmin && hasLocalAiLyricsForBandSong(song.id));
    const iconsWrap = document.createElement('span');
    iconsWrap.className = 'song-prompter-icons';

    const chordIcon = document.createElement('span');
    chordIcon.className = `song-meta-icon is-chords ${hasChords ? 'is-active' : 'is-inactive'}`;
    chordIcon.title = hasChords
      ? 'Akkorde vorhanden (Teleprompter)'
      : 'Noch keine Akkorde hinterlegt';
    chordIcon.setAttribute('aria-label', chordIcon.title);
    chordIcon.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M6 12.5V3.5L13 2v9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="4" cy="12.5" r="2" fill="currentColor"/>' +
      '<circle cx="11" cy="11" r="2" fill="currentColor"/>' +
      '</svg>';

    const lyricsIcon = document.createElement('span');
    lyricsIcon.className = `song-meta-icon is-lyrics ${hasLyrics ? 'is-active' : 'is-inactive'}`;
    lyricsIcon.title = hasLyrics
      ? 'Lyrics vorhanden (Teleprompter)'
      : 'Noch keine Lyrics hinterlegt';
    lyricsIcon.setAttribute('aria-label', lyricsIcon.title);
    lyricsIcon.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M2.5 4h11M2.5 8h8M2.5 12h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
      '</svg>';

    iconsWrap.append(chordIcon, lyricsIcon);
    titleRow.appendChild(iconsWrap);

    if (isSongCached(song.id)) {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'song-cached-badge';
      badgeEl.title = 'Lokal im Browser gespeichert – startet besonders schnell';
      badgeEl.textContent = '⚡ Lokal';
      titleRow.appendChild(badgeEl);
    }

    const subEl = document.createElement('div');
    subEl.className = 'song-item-sub';
    const stemCount = Array.isArray(song.stems) ? song.stems.length : 0;
    const parts = [`${stemCount} Stems`];
    if (song.bpm) parts.push(`${song.bpm} BPM`);
    parts.push(song.storageType === 'storage' ? 'Firebase Storage' : 'Online-URLs');
    if (song.notes) parts.push(song.notes);
    subEl.textContent = parts.join(' • ');

    meta.append(titleRow, subEl);

    const actions = document.createElement('div');
    actions.className = 'song-item-actions';

    const btnLoad = document.createElement('button');
    btnLoad.type = 'button';
    btnLoad.className = 'btn btn-primary btn-sm';
    btnLoad.textContent = 'Laden';
    btnLoad.addEventListener('click', () => loadBandSong(song));
    actions.appendChild(btnLoad);

    if (currentAuth.isAdmin) {
      const btnStems = document.createElement('button');
      btnStems.type = 'button';
      btnStems.className = 'btn btn-secondary btn-sm';
      btnStems.textContent = 'Stems';
      btnStems.title = 'Stems hinzufügen, entfernen oder sortieren';
      btnStems.addEventListener('click', () => openSongStemsDialog(song));
      actions.appendChild(btnStems);

      const btnVis = document.createElement('button');
      btnVis.type = 'button';
      btnVis.className = isPrivateList ? 'btn btn-accent btn-sm' : 'btn btn-ghost btn-sm';
      btnVis.textContent = isPrivateList ? 'Für Band aktivieren' : 'Für Band aus';
      btnVis.title = isPrivateList
        ? 'Diesen Song für alle Bandmitglieder sichtbar machen'
        : 'Für die Band deaktivieren – nur noch unter „Meine Songs“ sichtbar';
      btnVis.addEventListener('click', async () => {
        const target = isPrivateList ? 'band' : 'private';
        btnVis.disabled = true;
        try {
          await libraryService.setSongVisibility(song, target);
          ui.showToast(
            isPrivateList
              ? `„${song.title}“ für die Band aktiviert`
              : `„${song.title}“ für die Band deaktiviert (nur für dich sichtbar)`
          );
        } catch (err) {
          const isPerm = err?.code === 'permission-denied' || /permission/i.test(err?.message || '');
          ui.showError(
            isPerm
              ? 'Keine Berechtigung in Firestore: Bitte die mt_private_songs-Regel aus firestore.rules in Firebase ergänzen und veröffentlichen.'
              : err.message || 'Sichtbarkeit konnte nicht geändert werden.'
          );
        } finally {
          btnVis.disabled = false;
        }
      });
      actions.appendChild(btnVis);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn-danger btn-sm';
      btnDel.textContent = 'Löschen';
      btnDel.addEventListener('click', async () => {
        if (!window.confirm(`Song „${song.title}“ wirklich löschen?`)) return;
        try {
          await libraryService.deleteSong(song);
          ui.showToast('Song gelöscht');
        } catch (err) {
          ui.showError(err.message || 'Song konnte nicht gelöscht werden.');
        }
      });
      actions.appendChild(btnDel);
    }

    row.append(meta, actions);
    containerEl.appendChild(row);
  }
}

function renderBandSongs(songs, errorText = '') {
  if (!errorText) {
    lastBandSongs = Array.isArray(songs) ? songs : [];
  }
  renderSongList(bandSongsList, songs, {
    errorText,
    emptyText: currentAuth.isAdmin
      ? 'Noch keine Band-Songs gespeichert. Klicke oben rechts auf „+ Song hinzufügen“.'
      : 'Noch keine Band-Songs vom Admin bereitgestellt.',
    isPrivateList: false
  });
  updateCacheControlUi();
  renderPlaylistsUi();
}

function renderPrivateSongs(songs, errorText = '') {
  if (!errorText) {
    lastPrivateSongs = Array.isArray(songs) ? songs : [];
  }
  renderSongList(privateSongsList, songs, {
    errorText,
    emptyText: 'Noch keine privaten Backing Tracks gespeichert.',
    isPrivateList: true
  });
  updateCacheControlUi();
}

async function loadBandSong(song, { presetKey = '', autoPlay = false, fromPlaylist = false } = {}) {
  if (!isApproved()) return false;
  if (!fromPlaylist && playlistSession.active) {
    playlistSession.stop();
    syncPlaylistPlayerBar();
  }
  ui.hideError();
  currentLoadedSongCollection =
    song?.collectionName ||
    (song?.visibility === 'private' ? COLLECTIONS.PRIVATE_SONGS : COLLECTIONS.SONGS);
  try {
    const total = song.stems?.length || 1;
    ui.showLoading(`Lade „${song.title}“…`, 0, total);
    await libraryService.loadSongIntoEngine(song, engine, ({ current, total: tot, label }) => {
      ui.showLoading(`Lade: ${label}`, current, tot);
    });

    if (presetKey) {
      const mergedPrivate = [];
      const seenPrivIds = new Set();
      for (const p of [
        ...ui.privatePresets,
        ...allUserPrivatePresets,
        ...loadLocalPrivatePresets(engine.songId)
      ]) {
        if (p?.id && !seenPrivIds.has(p.id)) {
          seenPrivIds.add(p.id);
          mergedPrivate.push(p);
        }
      }
      const resolved = resolvePresetSnapshotForLoadedSong(presetKey, {
        bandPresets: engine.bandPresets,
        privatePresets: mergedPrivate
      });
      if (resolved?.snapshot) {
        engine.applySnapshot(resolved.snapshot, { presetKey: resolved.presetKey });
      }
    }

    if (autoPlay) {
      await engine.play(0);
      recordSongPlayIfDue();
    } else if (fromPlaylist) {
      engine.seek(0);
      ui.showToast(`Bereit: „${song.title}“ – Leertaste zum Starten`);
    }
    return true;
  } catch (err) {
    currentLoadedSongCollection = COLLECTIONS.SONGS;
    ui.showError(err.message || 'Song konnte nicht geladen werden.');
    return false;
  } finally {
    ui.hideLoading();
  }
}

// --- Admin Dialog & Member Management ---
const tabAdminUsers = document.getElementById('tab-admin-users');
const tabAdminSongs = document.getElementById('tab-admin-songs');
const tabAdminActivity = document.getElementById('tab-admin-activity');
const panelAdminUsers = document.getElementById('panel-admin-users');
const panelAdminSongs = document.getElementById('panel-admin-songs');
const panelAdminActivity = document.getElementById('panel-admin-activity');
const adminUsersList = document.getElementById('admin-users-list');
const adminActivitySummary = document.getElementById('admin-activity-summary');
const adminActivityList = document.getElementById('admin-activity-list');
const adminSongForm = document.getElementById('admin-song-form');
const adminSongTitle = document.getElementById('admin-song-title');
const adminSongBpm = document.getElementById('admin-song-bpm');
const adminSongNotes = document.getElementById('admin-song-notes');
const adminSongUrls = document.getElementById('admin-song-urls');
const adminSongFiles = document.getElementById('admin-song-files');
const adminSongExternalBox = document.getElementById('admin-song-external-box');
const adminSongStorageBox = document.getElementById('admin-song-storage-box');
const btnSongModeExternal = document.getElementById('btn-song-mode-external');
const btnSongModeStorage = document.getElementById('btn-song-mode-storage');
const btnSongScopeBand = document.getElementById('btn-song-scope-band');
const btnSongScopePrivate = document.getElementById('btn-song-scope-private');
const adminSongScopeHelp = document.getElementById('admin-song-scope-help');
const adminDialogError = document.getElementById('admin-dialog-error');
const btnSubmitAdminSong = document.getElementById('btn-submit-admin-song');
const adminFilesPreview = document.getElementById('admin-files-preview');
const adminUploadProgress = document.getElementById('admin-upload-progress');
const adminUploadLabel = document.getElementById('admin-upload-label');
const adminUploadPercent = document.getElementById('admin-upload-percent');
const adminUploadBar = document.getElementById('admin-upload-bar');
const adminR2WorkerWrap = document.getElementById('admin-r2-worker-wrap');
const adminR2WorkerUrlInput = document.getElementById('admin-r2-worker-url');

let adminSongMode = 'storage';
let adminSongVisibility = 'band';

function setAdminSongVisibility(scope) {
  const isPrivate = scope === 'private';
  adminSongVisibility = isPrivate ? 'private' : 'band';
  btnSongScopeBand.classList.toggle('is-active', !isPrivate);
  btnSongScopePrivate.classList.toggle('is-active', isPrivate);
  btnSongScopeBand.setAttribute('aria-pressed', String(!isPrivate));
  btnSongScopePrivate.setAttribute('aria-pressed', String(isPrivate));
  adminSongScopeHelp.textContent = isPrivate
    ? 'Nur für dich unter „Meine Songs“ sichtbar – du kannst ihn später jederzeit für die Band aktivieren.'
    : 'Für alle freigeschalteten Bandmitglieder in der Band-Songbibliothek sichtbar.';
}

function switchAdminTab(tab) {
  const activeTab = tab === 'songs' || tab === 'activity' ? tab : 'users';
  const tabs = [
    ['users', tabAdminUsers, panelAdminUsers],
    ['songs', tabAdminSongs, panelAdminSongs],
    ['activity', tabAdminActivity, panelAdminActivity]
  ];
  for (const [key, btn, panel] of tabs) {
    const active = key === activeTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
    panel.hidden = !active;
  }
  adminDialogError.hidden = true;
}

function setAdminSongMode(mode) {
  adminSongMode = mode;
  const isExternal = mode === 'external';
  btnSongModeExternal.classList.toggle('is-active', isExternal);
  btnSongModeStorage.classList.toggle('is-active', !isExternal);
  adminSongExternalBox.hidden = !isExternal;
  adminSongStorageBox.hidden = isExternal;
  adminDialogError.hidden = true;
}

function openAdminDialog(defaultTab = 'users', { songVisibility = 'band' } = {}) {
  if (!isApproved() || !currentAuth.isAdmin) return;
  switchAdminTab(defaultTab);
  setAdminSongVisibility(songVisibility);
  adminUploadProgress.hidden = true;
  adminR2WorkerWrap.hidden = Boolean(R2_UPLOAD_WORKER_URL);
  if (!R2_UPLOAD_WORKER_URL) {
    adminR2WorkerUrlInput.value = getR2UploadWorkerUrl();
  }
  adminDialog.showModal();
}

function renderAdminFilesPreview() {
  const files = Array.from(adminSongFiles.files || [])
    .filter((f) => f && f.size > 0)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  adminFilesPreview.innerHTML = '';
  if (!files.length) {
    adminFilesPreview.hidden = true;
    return;
  }
  const clickRegex = /click|klick|metronom|cue|count/i;
  const anyClick = files.some((f) => clickRegex.test(f.name));
  files.forEach((f, idx) => {
    const item = document.createElement('div');
    item.className = 'admin-file-item';
    const nameEl = document.createElement('span');
    nameEl.textContent = f.name;
    const metaEl = document.createElement('span');
    metaEl.className = 'admin-file-meta mono';
    const mb = (f.size / (1024 * 1024)).toFixed(1);
    const isClick = anyClick ? clickRegex.test(f.name) : idx === 0;
    metaEl.textContent = isClick ? `${mb} MB · CLK` : `${mb} MB`;
    item.append(nameEl, metaEl);
    adminFilesPreview.appendChild(item);
  });
  adminFilesPreview.hidden = false;
}

adminSongFiles.addEventListener('change', renderAdminFilesPreview);

tabAdminUsers.addEventListener('click', () => switchAdminTab('users'));
tabAdminSongs.addEventListener('click', () => switchAdminTab('songs'));
tabAdminActivity.addEventListener('click', () => switchAdminTab('activity'));
btnSongModeExternal.addEventListener('click', () => setAdminSongMode('external'));
btnSongModeStorage.addEventListener('click', () => setAdminSongMode('storage'));
btnSongScopeBand.addEventListener('click', () => setAdminSongVisibility('band'));
btnSongScopePrivate.addEventListener('click', () => setAdminSongVisibility('private'));
btnOpenAdmin.addEventListener('click', () => openAdminDialog('users'));
btnLibraryAddSong.addEventListener('click', () => openAdminDialog('songs', { songVisibility: 'band' }));
btnPrivateAddSong.addEventListener('click', () => openAdminDialog('songs', { songVisibility: 'private' }));
document.getElementById('btn-close-admin-dialog').addEventListener('click', () => adminDialog.close());
document.getElementById('btn-cancel-admin-dialog').addEventListener('click', () => adminDialog.close());

function renderAdminUsers(users, errorText = '') {
  adminUsersList.innerHTML = '';

  if (errorText) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = errorText;
    adminUsersList.appendChild(p);
    return;
  }

  if (!users.length) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = 'Noch keine registrierten Mitglieder vorhanden.';
    adminUsersList.appendChild(p);
    return;
  }

  for (const member of users) {
    const row = document.createElement('div');
    row.className = 'admin-user-row';

    const info = document.createElement('div');
    info.className = 'admin-user-info';

    const nameEl = document.createElement('span');
    nameEl.className = 'admin-user-name';
    nameEl.textContent = member.displayName || 'Bandmitglied';

    const emailEl = document.createElement('span');
    emailEl.className = 'admin-user-email';
    emailEl.textContent = member.email || member.uid;

    const badges = document.createElement('div');
    badges.className = 'admin-user-badges';

    const statusPill = document.createElement('span');
    const st = member.status || 'pending';
    statusPill.className = `status-pill is-${st}`;
    statusPill.textContent =
      st === 'approved' ? 'Freigeschaltet' : st === 'rejected' ? 'Gesperrt' : 'Wartet';
    badges.appendChild(statusPill);

    if (member.role === 'admin') {
      const rolePill = document.createElement('span');
      rolePill.className = 'role-pill';
      rolePill.textContent = 'Admin';
      badges.appendChild(rolePill);
    }

    info.append(nameEl, emailEl, badges);

    const actions = document.createElement('div');
    actions.className = 'admin-user-actions';
    const isSelf = member.uid === currentAuth.user?.uid;

    if (!isSelf) {
      if (st !== 'approved') {
        const btnApprove = document.createElement('button');
        btnApprove.type = 'button';
        btnApprove.className = 'btn btn-accent btn-sm';
        btnApprove.textContent = 'Freischalten';
        btnApprove.addEventListener('click', () =>
          libraryService.updateUserAccess(member.uid, { status: 'approved' })
        );
        actions.appendChild(btnApprove);
      }

      if (st === 'approved') {
        const btnReject = document.createElement('button');
        btnReject.type = 'button';
        btnReject.className = 'btn btn-danger btn-sm';
        btnReject.textContent = 'Sperren';
        btnReject.addEventListener('click', () =>
          libraryService.updateUserAccess(member.uid, { status: 'rejected', role: 'member' })
        );
        actions.appendChild(btnReject);

        const btnRole = document.createElement('button');
        btnRole.type = 'button';
        btnRole.className = 'btn btn-secondary btn-sm';
        btnRole.textContent = member.role === 'admin' ? 'Admin entziehen' : 'Zum Admin';
        btnRole.addEventListener('click', () =>
          libraryService.updateUserAccess(member.uid, {
            role: member.role === 'admin' ? 'member' : 'admin'
          })
        );
        actions.appendChild(btnRole);
      }

      const btnDelete = document.createElement('button');
      btnDelete.type = 'button';
      btnDelete.className = 'btn btn-ghost btn-sm';
      btnDelete.textContent = 'Entfernen';
      btnDelete.addEventListener('click', async () => {
        if (!window.confirm(`Profil von ${member.email} wirklich entfernen?`)) return;
        await libraryService.deleteUserProfile(member.uid);
      });
      actions.appendChild(btnDelete);
    }

    row.append(info, actions);
    adminUsersList.appendChild(row);
  }
}

const ACTIVITY_META = {
  app_open: { label: 'App geöffnet', badgeClass: 'is-open' },
  song_open: { label: 'Song geladen', badgeClass: 'is-song' },
  song_play: { label: 'Wiedergabe', badgeClass: 'is-play' },
  preset_save: { label: 'Version', badgeClass: 'is-preset' }
};

function renderAdminActivity(items, errorText = '') {
  adminActivitySummary.innerHTML = '';
  adminActivityList.innerHTML = '';

  if (errorText) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = errorText;
    adminActivityList.appendChild(p);
    return;
  }

  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = 'Noch keine Aktivitäten aufgezeichnet.';
    adminActivityList.appendChild(p);
    return;
  }

  const latestByMember = new Map();
  for (const item of items) {
    const key = item.uid || item.email || item.displayName || item.id;
    if (!latestByMember.has(key)) {
      latestByMember.set(key, item);
    }
  }

  for (const latest of latestByMember.values()) {
    const chip = document.createElement('div');
    chip.className = 'activity-member-chip';

    const nameEl = document.createElement('span');
    nameEl.className = 'activity-member-name';
    nameEl.textContent = latest.displayName || latest.email || 'Bandmitglied';

    const timeEl = document.createElement('span');
    timeEl.className = 'activity-member-meta';
    timeEl.textContent = `Zuletzt: ${formatActivityTimestamp(latest.createdAt)}`;

    const meta = ACTIVITY_META[latest.type] || { label: latest.type || 'Aktion', badgeClass: 'is-open' };
    const actionEl = document.createElement('span');
    actionEl.className = 'activity-member-meta';
    actionEl.textContent = latest.songTitle ? `${meta.label}: ${latest.songTitle}` : meta.label;

    chip.append(nameEl, timeEl, actionEl);
    adminActivitySummary.appendChild(chip);
  }

  for (const item of items) {
    const meta = ACTIVITY_META[item.type] || { label: item.type || 'Aktion', badgeClass: 'is-open' };
    const row = document.createElement('div');
    row.className = 'activity-row';

    const main = document.createElement('div');
    main.className = 'activity-main';

    const badge = document.createElement('span');
    badge.className = `activity-badge ${meta.badgeClass}`;
    badge.textContent = meta.label;

    const actor = document.createElement('span');
    actor.className = 'activity-actor';
    actor.textContent = item.displayName || item.email || 'Bandmitglied';

    main.append(badge, actor);

    const targetParts = [];
    if (item.songTitle) targetParts.push(`„${item.songTitle}“`);
    if (item.detail) targetParts.push(item.detail);
    if (targetParts.length) {
      const target = document.createElement('span');
      target.className = 'activity-target';
      target.textContent = `· ${targetParts.join(' · ')}`;
      main.appendChild(target);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'activity-time mono';
    timeEl.textContent = formatActivityTimestamp(item.createdAt);

    row.append(main, timeEl);
    adminActivityList.appendChild(row);
  }
}

adminSongForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!isApproved() || !currentAuth.isAdmin) return;
  adminDialogError.hidden = true;
  btnSubmitAdminSong.disabled = true;
  btnSubmitAdminSong.textContent = 'Wird gespeichert…';

  try {
    const title = adminSongTitle.value;
    const bpm = adminSongBpm.value;
    const notes = adminSongNotes.value;
    const visibility = adminSongVisibility;
    const adminUid = currentAuth.user.uid;

    if (adminSongMode === 'external') {
      const stems = parseManualUrlLines(adminSongUrls.value);
      if (!stems.length) {
        throw new Error('Bitte mindestens eine Stem-URL eingeben.');
      }
      for (const s of stems) {
        s.url = new URL(s.url).href;
      }
      await libraryService.createExternalSong({ title, bpm, notes, stems, visibility }, adminUid);
    } else {
      const files = adminSongFiles.files;
      if (!files || !files.length) {
        throw new Error('Bitte mindestens eine Audio-Datei auswählen.');
      }
      if (!R2_UPLOAD_WORKER_URL) {
        const rawWorker = adminR2WorkerUrlInput.value.trim();
        if (rawWorker) {
          setR2UploadWorkerUrl(new URL(rawWorker).href);
        }
      }
      btnSubmitAdminSong.textContent = 'Wird hochgeladen…';
      adminUploadProgress.hidden = false;
      adminUploadLabel.textContent = 'Starte Cloudflare R2 Upload…';
      adminUploadPercent.textContent = '0 %';
      adminUploadBar.style.width = '0%';

      const res = await libraryService.uploadR2Song(
        {
          title,
          bpm,
          notes,
          files,
          visibility,
          onProgress: ({ current, total, label }) => {
            const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
            adminUploadLabel.textContent = label;
            adminUploadPercent.textContent = `${pct} %`;
            adminUploadBar.style.width = `${pct}%`;
          }
        },
        adminUid
      );
      ui.showToast(
        visibility === 'private'
          ? `Privater Song in R2-Ordner „${res.folder}“ hochgeladen`
          : `Band-Song in R2-Ordner „${res.folder}“ hochgeladen`
      );
    }

    adminSongForm.reset();
    setAdminSongVisibility('band');
    adminFilesPreview.innerHTML = '';
    adminFilesPreview.hidden = true;
    adminDialog.close();
    if (adminSongMode === 'external') {
      ui.showToast(
        visibility === 'private'
          ? 'Privater Song unter „Meine Songs“ gespeichert'
          : 'Band-Song zur geschützten Bibliothek hinzugefügt'
      );
    }
  } catch (err) {
    const isPerm = err?.code === 'permission-denied' || /permission/i.test(err?.message || '');
    adminDialogError.textContent = isPerm && adminSongVisibility === 'private'
      ? 'Keine Berechtigung für private Songs: Bitte mt_private_songs aus firestore.rules in Firebase ergänzen und veröffentlichen.'
      : err.message || 'Song konnte nicht gespeichert werden.';
    adminDialogError.hidden = false;
  } finally {
    adminUploadProgress.hidden = true;
    btnSubmitAdminSong.disabled = false;
    btnSubmitAdminSong.textContent = 'Song speichern';
  }
});

// --- Engine Event Wiring ---
engine.addEventListener('tracksloaded', (e) => {
  closeChordEditor();
  closeRecorderPanel({ keepClips: false });
  if (currentAuth.isAdmin && engine.songId) {
    aiChordsLastSummary = '';
    const savedAi = loadSavedAiLyrics(engine.songId);
    if (savedAi?.lines?.length) {
      engine.setAiLyrics(savedAi.lines, savedAi.offset);
      setLocalAiLyricsBandFlag(engine.bandSongId, true);
    }
  }
  ui.renderLoadedSong();
  subscribePrivatePresetsForSong();
  updateCacheControlUi();
  rerenderSongLists();
  recordMemberActivity('song_open', { songTitle: engine.songTitle || '' });

  const cacheSource = e.detail?.cacheSource;
  const restored = Boolean(e.detail?.restoredMix);
  if (cacheSource === 'memory') {
    ui.showToast(
      restored
        ? '⚡ Sofort aus Zwischenspeicher geladen (Mix wiederhergestellt)'
        : '⚡ Sofort aus dem Zwischenspeicher geladen'
    );
  } else if (cacheSource === 'disk') {
    ui.showToast(
      restored
        ? '⚡ Lokal aus Browser-Cache geladen (Mix wiederhergestellt)'
        : '⚡ Lokal aus Browser-Cache geladen'
    );
  } else if (restored) {
    ui.showToast('Gespeicherter Mix wiederhergestellt');
  }
});

engine.addEventListener('statechange', () => {
  if (engine.tracks.length) {
    ui.syncAllState();
    if (chordEditorOpen) {
      syncTapSyncUi();
    }
  }
});

engine.addEventListener('ended', () => {
  ui.syncAllState();
  if (!playlistSession.active || playlistSession.isLoading || engine.isLoopActive()) return;
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));
  const nextIdx = playlistSession.getNextPlayableIndex(playlistSession.currentIndex, songsById);
  if (nextIdx === -1) {
    ui.showToast(`Playlist „${playlistSession.playlistName}“ abgeschlossen`);
    syncPlaylistPlayerBar();
    return;
  }
  void loadPlaylistIndex(nextIdx, { autoPlay: playlistSession.autoPlay });
});

// --- Transport & Header Controls ---
document.getElementById('btn-play-pause').addEventListener('click', () => {
  if (!isApproved()) return;
  if (engine.isPlaying) {
    engine.pause();
  } else {
    engine.play();
    recordSongPlayIfDue();
  }
});

document.getElementById('btn-stop').addEventListener('click', () => {
  if (!isApproved()) return;
  engine.stop();
});

document.getElementById('btn-loop-a').addEventListener('click', () => {
  if (isApproved()) engine.setLoopA();
});

document.getElementById('btn-loop-b').addEventListener('click', () => {
  if (!isApproved()) return;
  const ok = engine.setLoopB();
  if (!ok) {
    ui.showToast('Punkt B muss mindestens 0,1 s hinter Punkt A liegen');
  }
});

document.getElementById('btn-loop-toggle').addEventListener('click', () => {
  if (!isApproved()) return;
  const ok = engine.toggleLoop();
  if (!ok) {
    ui.showToast('Bitte zuerst Punkt A und Punkt B setzen');
  }
});

document.getElementById('btn-loop-clear').addEventListener('click', () => {
  if (isApproved()) engine.clearLoop();
});

// --- Song Structure Markers & Section Looping ---
const markerPresetSelect = document.getElementById('marker-preset-select');
const markerCustomInput = document.getElementById('marker-custom-input');

markerPresetSelect.addEventListener('change', () => {
  const isCustom = markerPresetSelect.value === '__custom__';
  markerCustomInput.hidden = !isCustom;
  if (isCustom) markerCustomInput.focus();
});

function addCurrentMarkerFromControls() {
  if (!isApproved() || !engine.tracks.length) return;
  const label =
    markerPresetSelect.value === '__custom__'
      ? markerCustomInput.value.trim() || 'Marker'
      : markerPresetSelect.value;
  const marker = engine.addMarker(label, engine.getCurrentTime());
  if (marker) {
    ui.showToast(`Marker „${marker.label}“ gesetzt`);
  }
}

document.getElementById('btn-add-marker').addEventListener('click', addCurrentMarkerFromControls);

document.getElementById('btn-loop-section').addEventListener('click', () => {
  if (!isApproved()) return;
  const res = engine.loopSelectedSection();
  if (!res.ok) {
    ui.showToast(
      res.reason === 'too_short'
        ? 'Dieser Abschnitt ist zu kurz zum Loopen'
        : 'Bitte zuerst einen Marker auswählen'
    );
    return;
  }
  ui.showToast(res.active ? `Loop aktiv: ${res.section.label}` : 'Teil-Loop ausgeschaltet');
});

document.getElementById('btn-move-marker-here').addEventListener('click', () => {
  if (!isApproved() || !engine.selectedMarkerId) return;
  const moved = engine.moveMarker(engine.selectedMarkerId, engine.getCurrentTime());
  if (moved) {
    ui.showToast(`Marker „${moved.label}“ verschoben`);
  }
});

document.getElementById('btn-delete-marker').addEventListener('click', () => {
  if (!isApproved() || !engine.selectedMarkerId) return;
  if (engine.removeMarker(engine.selectedMarkerId)) {
    ui.showToast('Marker gelöscht');
  }
});

document.getElementById('btn-save-band-markers').addEventListener('click', async () => {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId) return;
  try {
    await libraryService.saveSongMarkers(
      engine.bandSongId,
      engine.markers,
      engine.clickCues,
      currentLoadedSongCollection
    );
    ui.showToast('Marker & Click-Automation gespeichert');
  } catch (err) {
    ui.showError(err.message || 'Marker konnten nicht in Firestore gespeichert werden.');
  }
});

// --- Automatic Click-On / Click-Off Controls ---
document.getElementById('btn-click-auto-toggle').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const next = !engine.clickAutoEnabled;
  engine.setClickAutoEnabled(next);
  if (next && !engine.tracks.some((t) => t.isClick)) {
    ui.showToast('Auto-Click AN – Hinweis: Bitte Click-Spur mit „CLK“ markieren');
  } else if (next && !engine.clickCues.length) {
    ui.showToast('Auto-Click AN – setze jetzt + ClickOff / + ClickOn');
  } else {
    ui.showToast(
      next
        ? 'Auto-Click AN: Click folgt den ClickOn/ClickOff-Markierungen'
        : 'Auto-Click AUS: Click läuft durchgehend'
    );
  }
});

document.getElementById('btn-add-click-off').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const cue = engine.addClickCue('off', engine.getCurrentTime());
  if (cue) {
    ui.showToast('ClickOff gesetzt (ab hier wird Click stummgeschaltet)');
  }
});

document.getElementById('btn-add-click-on').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const cue = engine.addClickCue('on', engine.getCurrentTime());
  if (cue) {
    ui.showToast('ClickOn gesetzt (ab hier läuft der Click)');
  }
});

document.getElementById('btn-move-click-cue-here').addEventListener('click', () => {
  if (!isApproved() || !engine.selectedClickCueId) return;
  const moved = engine.moveClickCue(engine.selectedClickCueId, engine.getCurrentTime());
  if (moved) {
    ui.showToast(`${moved.state === 'on' ? 'ClickOn' : 'ClickOff'} verschoben`);
  }
});

document.getElementById('btn-delete-click-cue').addEventListener('click', () => {
  if (!isApproved() || !engine.selectedClickCueId) return;
  if (engine.removeClickCue(engine.selectedClickCueId)) {
    ui.showToast('Click-Markierung gelöscht');
  }
});

// --- Live Chord Prompter, Stage View & Docked Admin Tap-Sync Editor ---
const CHORD_SHEET_STORAGE_PREFIX = 'multitracker:chord-sheet:';
const AI_LYRICS_STORAGE_PREFIX = 'multitracker:ai-lyrics:';
const AI_LYRICS_BAND_PREFIX = 'multitracker:ai-lyrics-band:';
const VOCAL_STEM_HINT_REGEX = /hauptstimme|lead\s*voc|vocals?|gesang|stimme|voice|sing/i;
const btnChordEdit = document.getElementById('btn-chord-edit');
const btnChordEditorToolbar = document.getElementById('btn-chord-editor-toolbar');
const aiLyricsSection = document.getElementById('ai-lyrics-section');
const aiVocalStemSelect = document.getElementById('ai-vocal-stem-select');
const btnAiAlignLyrics = document.getElementById('btn-ai-align-lyrics');
const aiLyricsStatusBadge = document.getElementById('ai-lyrics-status-badge');
const aiLyricsControls = document.getElementById('ai-lyrics-controls');
const aiOffsetReadout = document.getElementById('ai-offset-readout');
const aiChordsSection = document.getElementById('ai-chords-section');
const aiChordsSourceSelect = document.getElementById('ai-chords-source-select');
const aiChordsEffortSelect = document.getElementById('ai-chords-effort-select');
const aiChordsAnchorInfo = document.getElementById('ai-chords-anchor-info');
const btnAiAlignChords = document.getElementById('btn-ai-align-chords');
const aiChordsStatusBadge = document.getElementById('ai-chords-status-badge');
const aiChordsShiftControls = document.getElementById('ai-chords-shift-controls');
const btnAiChordsShiftMinus = document.getElementById('btn-ai-chords-shift-minus');
const btnAiChordsShiftPlus = document.getElementById('btn-ai-chords-shift-plus');
const aiChordsCostNote = document.getElementById('ai-chords-cost-note');
let aiChordsLastSummary = '';
const chordSeqInput = document.getElementById('chord-seq-input');
const chordSheetSummary = document.getElementById('chord-sheet-summary');
const chkTapSyncOverwrite = document.getElementById('chk-tap-sync-overwrite');
const tapSyncLiveBox = document.getElementById('tap-sync-live-box');
const tapSyncSectionBadge = document.getElementById('tap-sync-section-badge');
const btnTapSyncStamp = document.getElementById('btn-tap-sync-stamp');
const tapSyncNextChordEl = document.getElementById('tap-sync-next-chord');
const tapSyncUpcomingEl = document.getElementById('tap-sync-upcoming');
const tapSyncLyricLineEl = document.getElementById('tap-sync-lyric-line');
const tapSyncCounterEl = document.getElementById('tap-sync-counter');
const tapSyncQueueWrap = document.getElementById('tap-sync-queue-wrap');
const tapSyncQueueView = document.getElementById('tap-sync-queue-view');
const btnTapSyncUndo = document.getElementById('btn-tap-sync-undo');
const btnTapSyncPlay = document.getElementById('btn-tap-sync-play');
const btnChordApplyLyrics = document.getElementById('btn-chord-apply-lyrics');
const chordSingleInput = document.getElementById('chord-single-input');
const chordEditorList = document.getElementById('chord-editor-list');
const chordEditorError = document.getElementById('chord-editor-error');
const btnSaveBandChords = document.getElementById('btn-save-band-chords');

let chordEditorOpen = false;
let parsedSheet = { items: [], hasLyrics: false, sectionCount: 0 };
let tapSyncActive = false;
let tapSyncCursor = 0;
let tapSyncStampedIds = [];
let tapSyncPendingOverwrite = false;

function loadSavedChordSheet(songId) {
  if (!songId) return '';
  try {
    return window.localStorage.getItem(`${CHORD_SHEET_STORAGE_PREFIX}${songId}`) || '';
  } catch {
    return '';
  }
}

function saveChordSheetLocally(songId, text) {
  if (!songId) return;
  try {
    const clean = String(text || '');
    if (clean.trim()) {
      window.localStorage.setItem(`${CHORD_SHEET_STORAGE_PREFIX}${songId}`, clean);
    } else {
      window.localStorage.removeItem(`${CHORD_SHEET_STORAGE_PREFIX}${songId}`);
    }
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

function loadSavedAiLyrics(songId) {
  if (!songId) return null;
  try {
    const raw = window.localStorage.getItem(`${AI_LYRICS_STORAGE_PREFIX}${songId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.lines) || !parsed.lines.length) return null;
    return {
      lines: parsed.lines,
      offset: Number.isFinite(Number(parsed.offset)) ? Number(parsed.offset) : 0
    };
  } catch {
    return null;
  }
}

function hasLocalAiLyricsForBandSong(bandSongId) {
  if (!bandSongId) return false;
  try {
    return window.localStorage.getItem(`${AI_LYRICS_BAND_PREFIX}${bandSongId}`) === '1';
  } catch {
    return false;
  }
}

function setLocalAiLyricsBandFlag(bandSongId, present) {
  if (!bandSongId) return;
  try {
    if (present) {
      window.localStorage.setItem(`${AI_LYRICS_BAND_PREFIX}${bandSongId}`, '1');
    } else {
      window.localStorage.removeItem(`${AI_LYRICS_BAND_PREFIX}${bandSongId}`);
    }
  } catch {
    // Ignore storage errors.
  }
}

function saveAiLyricsLocally(songId, { lines, offset = 0 }, bandSongId = null) {
  if (!songId) return;
  try {
    window.localStorage.setItem(
      `${AI_LYRICS_STORAGE_PREFIX}${songId}`,
      JSON.stringify({ lines, offset })
    );
    setLocalAiLyricsBandFlag(bandSongId, Array.isArray(lines) && lines.length > 0);
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

function clearSavedAiLyrics(songId, bandSongId = null) {
  if (!songId) return;
  try {
    window.localStorage.removeItem(`${AI_LYRICS_STORAGE_PREFIX}${songId}`);
    setLocalAiLyricsBandFlag(bandSongId, false);
  } catch {
    // Ignore storage errors.
  }
}

function syncAiLyricsUi() {
  if (!aiLyricsSection) return;
  const workerBase = getR2UploadWorkerUrl();
  const r2Tracks = (engine.tracks || []).filter((t) => Boolean(t.r2Key));
  const visible = Boolean(currentAuth.isAdmin && workerBase && r2Tracks.length > 0);
  aiLyricsSection.hidden = !visible;
  if (!visible) return;

  const prevVal = aiVocalStemSelect.value;
  aiVocalStemSelect.innerHTML = '';
  let preferredKey = '';
  for (const track of r2Tracks) {
    const opt = document.createElement('option');
    opt.value = track.r2Key;
    opt.textContent = track.name;
    aiVocalStemSelect.appendChild(opt);
    if (!preferredKey && VOCAL_STEM_HINT_REGEX.test(track.name || '')) {
      preferredKey = track.r2Key;
    }
  }
  if (prevVal && r2Tracks.some((t) => t.r2Key === prevVal)) {
    aiVocalStemSelect.value = prevVal;
  } else if (preferredKey) {
    aiVocalStemSelect.value = preferredKey;
  }

  const hasAi = Array.isArray(engine.aiLyrics) && engine.aiLyrics.length > 0;
  aiLyricsStatusBadge.hidden = !hasAi;
  if (hasAi) {
    aiLyricsStatusBadge.textContent = `Aktiv (${engine.aiLyrics.length} Zeilen)`;
  }
  aiLyricsControls.hidden = !hasAi;
  const off = Number(engine.aiLyricsOffset) || 0;
  aiOffsetReadout.textContent = `${off > 0 ? '+' : off < 0 ? '−' : ''}${Math.abs(off).toFixed(1)}s`;
  syncAiChordsUi();
}

function syncAiChordsUi() {
  if (!aiChordsSection) return;
  const workerBase = getR2UploadWorkerUrl();
  const visible = Boolean(currentAuth.isAdmin && workerBase && engine.tracks.length > 0);
  aiChordsSection.hidden = !visible;
  if (!visible) return;

  if (aiChordsSourceSelect) {
    const prevVal = aiChordsSourceSelect.value;
    aiChordsSourceSelect.innerHTML = '';

    const harmonicOpt = document.createElement('option');
    harmonicOpt.value = '__harmonic_mix__';
    harmonicOpt.textContent = 'Harmonie-Mix (Drums leiser, 44 kHz – Empfohlen)';
    aiChordsSourceSelect.appendChild(harmonicOpt);

    const mixOpt = document.createElement('option');
    mixOpt.value = '__mix__';
    mixOpt.textContent = 'Backing-Mix (alle Spuren gleich, ohne Click)';
    aiChordsSourceSelect.appendChild(mixOpt);

    const validValues = new Set(['__harmonic_mix__', '__mix__']);
    for (const track of engine.tracks || []) {
      const val = track.buffer ? `track:${track.id}` : track.r2Key || '';
      if (!val || validValues.has(val)) continue;
      validValues.add(val);
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = `Nur Spur: ${track.name}`;
      aiChordsSourceSelect.appendChild(opt);
    }

    if (prevVal && validValues.has(prevVal)) {
      aiChordsSourceSelect.value = prevVal;
    } else {
      aiChordsSourceSelect.value = '__harmonic_mix__';
    }
  }

  if (aiChordsAnchorInfo) {
    const plan = buildChordAlignmentPlan(parsedSheet.items, {
      duration: engine.duration,
      bpm: engine.bpm,
      aiLyrics: engine.aiLyrics,
      markers: engine.markers
    });
    const parts = [];
    const { matchedLyricLines, totalLyricLines, matchedMarkers, totalMarkers, hasBpm, bpm, segmentCount } = plan.stats;
    if (matchedLyricLines > 0) {
      parts.push(`✓ AI-Lyrics (${matchedLyricLines}/${totalLyricLines} Zeilen)`);
    }
    if (hasBpm && bpm) {
      parts.push(`✓ ${Math.round(bpm * 10) / 10} BPM`);
    }
    if (matchedMarkers > 0) {
      parts.push(`✓ ${matchedMarkers}/${totalMarkers} Marker`);
    }

    aiChordsAnchorInfo.classList.remove('is-segmented', 'is-warning');
    if (!parsedSheet.items.length) {
      aiChordsAnchorInfo.textContent =
        parts.length
          ? `Bereite Anker: ${parts.join(' · ')} – füge oben ein Sheet ein.`
          : 'Tipp: Erst „AI Lyrics timen“ oder Marker/BPM setzen aktiviert das präzisere Segment-Alignment.';
      aiChordsAnchorInfo.hidden = false;
    } else if (plan.mode === 'segmented') {
      aiChordsAnchorInfo.textContent = `Anker: ${parts.join(' · ')} → Segment-Modus (${segmentCount} Abschnitte)`;
      aiChordsAnchorInfo.classList.add('is-segmented');
      aiChordsAnchorInfo.hidden = false;
    } else {
      const prefix = parts.length ? `Anker: ${parts.join(' · ')} · ` : 'Anker: ';
      aiChordsAnchorInfo.textContent =
        matchedLyricLines === 0 && matchedMarkers === 0
          ? `${prefix}⚠ Keine AI-Lyrics/Marker → Gesamt-Mix (Tipp: erst „AI Lyrics timen“ für Segment-Präzision)`
          : `${prefix}Gesamt-Mix (${plan.stats.totalItems} Akkorde)`;
      if (matchedLyricLines === 0 && matchedMarkers === 0) {
        aiChordsAnchorInfo.classList.add('is-warning');
      }
      aiChordsAnchorInfo.hidden = false;
    }
  }

  const hasChords = Array.isArray(engine.chords) && engine.chords.length > 0;
  if (aiChordsStatusBadge) {
    aiChordsStatusBadge.hidden = !aiChordsLastSummary;
  }
  if (aiChordsShiftControls) {
    aiChordsShiftControls.hidden = !hasChords;
  }
  if (aiChordsCostNote) {
    aiChordsCostNote.textContent = aiChordsLastSummary;
  }
}

function renderTapSyncLyric(item) {
  tapSyncLyricLineEl.textContent = '';
  const line = item?.lyric;
  if (!line) {
    tapSyncLyricLineEl.hidden = true;
    return;
  }

  tapSyncLyricLineEl.hidden = false;
  tapSyncLyricLineEl.textContent = line;
}

function renderTapSyncQueue() {
  tapSyncQueueView.innerHTML = '';
  const items = parsedSheet.items;
  if (!items.length) {
    tapSyncQueueWrap.hidden = true;
    return;
  }
  tapSyncQueueWrap.hidden = false;

  const groups = [];
  for (const item of items) {
    const lastGroup = groups[groups.length - 1];
    if (!lastGroup || lastGroup.section !== item.section) {
      groups.push({ section: item.section, items: [item] });
    } else {
      lastGroup.items.push(item);
    }
  }

  let activeChip = null;
  for (const group of groups) {
    const groupEl = document.createElement('div');
    groupEl.className = 'tap-sync-section-group';

    if (group.section) {
      const label = document.createElement('div');
      label.className = 'tap-sync-section-label';
      label.textContent = group.section;
      groupEl.appendChild(label);
    }

    const chipsEl = document.createElement('div');
    chipsEl.className = 'tap-sync-chips';

    for (const item of group.items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tap-sync-chip';
      if (item.index < tapSyncCursor) btn.classList.add('is-done');
      if (item.index === tapSyncCursor) {
        btn.classList.add('is-current');
        activeChip = btn;
      }
      btn.textContent = item.chord;
      btn.title = item.lyric
        ? `${item.section ? `[${item.section}] ` : ''}Ab „${item.chord}“ weitertippen — ${item.lyric.trim()}`
        : `Ab #${item.index + 1} (${item.chord}) weitertippen`;

      btn.addEventListener('click', () => {
        tapSyncCursor = item.index;
        tapSyncStampedIds = [];
        tapSyncPendingOverwrite = Boolean(chkTapSyncOverwrite?.checked);
        syncTapSyncUi();
        if (tapSyncActive) {
          btnTapSyncStamp.focus({ preventScroll: true });
        }
      });

      chipsEl.appendChild(btn);
    }

    groupEl.appendChild(chipsEl);
    tapSyncQueueView.appendChild(groupEl);
  }

  if (activeChip && tapSyncActive) {
    activeChip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

function refreshParsedSheet({ keepCursor = false } = {}) {
  parsedSheet = parseChordSheet(chordSeqInput.value);
  const count = parsedSheet.items.length;
  if (!count) {
    chordSheetSummary.textContent = 'Noch keine Akkorde erkannt';
  } else {
    const parts = [`${count} Akkord${count === 1 ? '' : 'e'}`];
    if (parsedSheet.sectionCount > 0) {
      parts.push(`${parsedSheet.sectionCount} Abschnitt${parsedSheet.sectionCount === 1 ? '' : 'e'}`);
    }
    if (parsedSheet.hasLyrics) {
      parts.push('Lyrics als Hilfe');
    }
    chordSheetSummary.textContent = parts.join(' • ');
  }

  if (keepCursor && count > 0) {
    tapSyncCursor = Math.max(0, Math.min(tapSyncCursor, count));
  } else {
    tapSyncCursor = 0;
  }
  syncTapSyncUi();
  syncAiChordsUi();
}

function syncTapSyncUi() {
  tapSyncLiveBox.hidden = !tapSyncActive;
  btnTapSyncUndo.hidden = !tapSyncActive || tapSyncStampedIds.length === 0;
  btnTapSyncPlay.textContent = engine.isPlaying ? '⏸ Pause' : '▶ Play';
  btnChordApplyLyrics.hidden = !(parsedSheet.hasLyrics && engine.chords.length > 0);

  renderTapSyncQueue();

  if (!tapSyncActive) return;
  const total = parsedSheet.items.length;
  const nextItem = parsedSheet.items[tapSyncCursor] || null;
  tapSyncCounterEl.textContent = `${Math.min(tapSyncCursor, total)} / ${total}`;

  if (nextItem?.section) {
    tapSyncSectionBadge.textContent = nextItem.section;
    tapSyncSectionBadge.hidden = false;
  } else {
    tapSyncSectionBadge.hidden = true;
  }

  if (nextItem) {
    tapSyncNextChordEl.textContent = nextItem.chord;
    const after = parsedSheet.items.slice(tapSyncCursor + 1, tapSyncCursor + 4).map((x) => x.chord);
    tapSyncUpcomingEl.textContent = after.length ? `Danach: ${after.join(' → ')}` : 'Letzter Akkord!';
    renderTapSyncLyric(nextItem);
  } else {
    tapSyncNextChordEl.textContent = 'Fertig!';
    tapSyncUpcomingEl.textContent = '';
    tapSyncLyricLineEl.hidden = true;
  }
}

function stopTapSync() {
  tapSyncActive = false;
  tapSyncPendingOverwrite = false;
  syncTapSyncUi();
  syncAiChordsUi();
}

function renderChordEditorList() {
  btnChordApplyLyrics.hidden = !(parsedSheet.hasLyrics && engine.chords.length > 0);
  chordEditorList.innerHTML = '';
  if (!engine.chords.length) {
    const p = document.createElement('p');
    p.className = 'library-empty';
    p.textContent = 'Noch keine getimten Akkorde. Füge oben ein Sheet oder Akkorde ein und starte Tap-Sync.';
    chordEditorList.appendChild(p);
    return;
  }

  const minGapSec = computeRapidChordThresholdSec(engine.bpm);
  for (let i = 0; i < engine.chords.length; i += 1) {
    const item = engine.chords[i];
    const gapSec = i > 0 ? Number(item.time) - Number(engine.chords[i - 1].time) : Infinity;
    const isRapid = i > 0 && gapSec < minGapSec;

    const row = document.createElement('div');
    row.className = 'chord-editor-item';
    if (isRapid) row.classList.add('is-rapid');

    const left = document.createElement('div');
    left.className = 'chord-editor-item-left';

    const btnTime = document.createElement('button');
    btnTime.type = 'button';
    btnTime.className = 'btn btn-sm btn-ghost mono chord-time-btn';
    btnTime.textContent = formatTime(item.time, true);
    btnTime.title = 'An diese Stelle springen';
    btnTime.addEventListener('click', () => engine.seek(item.time));

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text-input mono chord-inline-input';
    input.value = item.chord;
    input.maxLength = 24;
    input.ariaLabel = `Akkord bei ${formatTime(item.time, true)}`;
    input.addEventListener('change', () => {
      const clean = input.value.trim();
      if (!clean) {
        engine.removeChord(item.id);
      } else {
        engine.updateChord(item.id, { chord: clean });
      }
      renderChordEditorList();
    });

    left.append(btnTime, input);
    if (isRapid) {
      const warnBadge = document.createElement('span');
      warnBadge.className = 'chord-rapid-badge';
      warnBadge.textContent = '⚠ schnell';
      warnBadge.title = `Wechsel nach nur ${gapSec.toFixed(2)} s (Schwelle: ${minGapSec.toFixed(2)} s) – bitte prüfen`;
      left.appendChild(warnBadge);
    }

    const actions = document.createElement('div');
    actions.className = 'chord-editor-row';

    const btnMinus = document.createElement('button');
    btnMinus.type = 'button';
    btnMinus.className = 'btn btn-sm btn-ghost';
    btnMinus.textContent = '−0.1s';
    btnMinus.title = '0,1 Sekunden früher';
    btnMinus.addEventListener('click', () => {
      engine.updateChord(item.id, { time: item.time - 0.1 });
      renderChordEditorList();
    });

    const btnPlus = document.createElement('button');
    btnPlus.type = 'button';
    btnPlus.className = 'btn btn-sm btn-ghost';
    btnPlus.textContent = '+0.1s';
    btnPlus.title = '0,1 Sekunden später';
    btnPlus.addEventListener('click', () => {
      engine.updateChord(item.id, { time: item.time + 0.1 });
      renderChordEditorList();
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-sm btn-ghost';
    btnDel.textContent = '✕';
    btnDel.title = 'Akkord löschen';
    btnDel.addEventListener('click', () => {
      engine.removeChord(item.id);
      renderChordEditorList();
    });

    actions.append(btnMinus, btnPlus, btnDel);
    row.append(left, actions);
    chordEditorList.appendChild(row);
  }
}

function closeChordEditor() {
  stopTapSync();
  chordEditorOpen = false;
  chordEditorPanel.hidden = true;
  playerView.classList.remove('has-chord-editor');
  btnChordEdit.setAttribute('aria-expanded', 'false');
  btnChordEditorToolbar?.setAttribute('aria-expanded', 'false');
}

function openChordEditor() {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId) return;
  chordEditorError.hidden = true;
  stopTapSync();
  const savedSheet = loadSavedChordSheet(engine.songId);
  if (savedSheet.trim()) {
    chordSeqInput.value = savedSheet;
  } else if (engine.chords.length) {
    const hasRealChords = engine.chords.some((c) => c?.chord && !isNoChord(c.chord));
    if (hasRealChords) {
      chordSeqInput.value = engine.chords.map((c) => c.chord).join(' | ');
    } else {
      const rebuilt = [];
      let lastSec = '';
      for (const c of engine.chords) {
        const line = String(c.lyric || '').trim();
        if (!line) continue;
        if (c.section && c.section !== lastSec) {
          rebuilt.push(`[${c.section}]`);
          lastSec = c.section;
        }
        rebuilt.push(line);
      }
      chordSeqInput.value = rebuilt.join('\n');
    }
  } else {
    chordSeqInput.value = '';
  }
  chordEditorOpen = true;
  chordEditorPanel.hidden = false;
  playerView.classList.add('has-chord-editor');
  btnChordEdit.setAttribute('aria-expanded', 'true');
  btnChordEditorToolbar?.setAttribute('aria-expanded', 'true');
  ui.setChordsVisible(true);
  refreshParsedSheet({ keepCursor: false });
  renderChordEditorList();
  syncAiLyricsUi();
}

function stampNextTapSyncChord() {
  if (!tapSyncActive || tapSyncCursor >= parsedSheet.items.length) return;
  const item = parsedSheet.items[tapSyncCursor];
  const now = engine.getCurrentTime();
  if (tapSyncPendingOverwrite) {
    engine.removeChordsFrom(Math.max(0, now - 0.05));
    tapSyncPendingOverwrite = false;
  }
  const added = engine.addChord(item.chord, now, {
    lyric: item.lyric,
    section: item.section,
    col: item.col,
    nextCol: item.nextCol
  });
  if (added) {
    tapSyncStampedIds.push(added.id);
  }
  tapSyncCursor += 1;
  ui.setChordsVisible(true);
  renderChordEditorList();

  if (tapSyncCursor >= parsedSheet.items.length) {
    stopTapSync();
    ui.showToast('Alle Akkorde getimt – jetzt „Für Band speichern“ klicken');
  } else {
    syncTapSyncUi();
  }
}

function undoLastTapSyncChord() {
  if (!tapSyncActive || !tapSyncStampedIds.length) return;
  const lastId = tapSyncStampedIds.pop();
  engine.removeChord(lastId);
  tapSyncCursor = Math.max(0, tapSyncCursor - 1);
  if (engine.tracks.length) {
    engine.seek(Math.max(0, engine.getCurrentTime() - 2));
  }
  renderChordEditorList();
  syncTapSyncUi();
  syncAiChordsUi();
}

chordSeqInput.addEventListener('input', () => {
  saveChordSheetLocally(engine.songId, chordSeqInput.value);
  refreshParsedSheet({ keepCursor: true });
});

document.getElementById('btn-toggle-chords').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  if (!engine.chords.length && !engine.aiLyrics.length && currentAuth.isAdmin && engine.bandSongId) {
    openChordEditor();
    return;
  }
  ui.setChordsVisible(!ui.chordsVisible);
});

document.getElementById('btn-chord-hide').addEventListener('click', () => {
  ui.setChordsVisible(false);
});

btnChordEdit.addEventListener('click', () => {
  if (chordEditorOpen) closeChordEditor();
  else openChordEditor();
});
btnChordEditorToolbar?.addEventListener('click', () => {
  if (chordEditorOpen) closeChordEditor();
  else openChordEditor();
});
document.getElementById('btn-close-chord-editor').addEventListener('click', closeChordEditor);
document.getElementById('btn-cancel-chord-editor').addEventListener('click', closeChordEditor);

const adjustTranspose = (delta) => {
  if (!isApproved()) return;
  engine.setChordTranspose(delta === 0 ? 0 : (engine.chordTranspose || 0) + delta);
};
document.getElementById('btn-chord-trans-down').addEventListener('click', () => adjustTranspose(-1));
document.getElementById('btn-chord-trans-up').addEventListener('click', () => adjustTranspose(1));
document.getElementById('btn-chord-trans-reset').addEventListener('click', () => adjustTranspose(0));
document.getElementById('btn-stage-trans-down').addEventListener('click', () => adjustTranspose(-1));
document.getElementById('btn-stage-trans-up').addEventListener('click', () => adjustTranspose(1));
document.getElementById('btn-stage-trans-reset').addEventListener('click', () => adjustTranspose(0));

const btnStageFullscreen = document.getElementById('btn-stage-fullscreen');
let stageWakeLock = null;
let stageCssFullscreenFallback = false;

function isStageFullscreenActive() {
  return document.fullscreenElement === chordStageDialog || stageCssFullscreenFallback;
}

function syncStageFullscreenUi() {
  const active = isStageFullscreenActive();
  chordStageDialog?.classList.toggle('is-stage-fullscreen', active);
  if (btnStageFullscreen) {
    btnStageFullscreen.textContent = active ? '⤢ Vollbild aus' : '⛶ Vollbild';
    btnStageFullscreen.setAttribute('aria-pressed', String(active));
  }
  ui.invalidateStageLyricLayout();
  if (chordStageDialog?.open) {
    ui.syncAllState();
    window.requestAnimationFrame(() => {
      ui.invalidateStageLyricLayout();
      if (chordStageDialog?.open) ui.syncAllState();
    });
  }
}

async function acquireStageWakeLock() {
  if (stageWakeLock || !navigator.wakeLock?.request) return;
  try {
    stageWakeLock = await navigator.wakeLock.request('screen');
    stageWakeLock?.addEventListener?.('release', () => {
      stageWakeLock = null;
    });
  } catch {
    // Ignore Wake Lock unsupported or battery-saver denial.
  }
}

async function releaseStageWakeLock() {
  if (!stageWakeLock) return;
  try {
    await stageWakeLock.release();
  } catch {
    // Ignore release errors.
  }
  stageWakeLock = null;
}

async function toggleStageFullscreen() {
  if (!chordStageDialog?.open) return;
  if (isStageFullscreenActive()) {
    stageCssFullscreenFallback = false;
    if (document.fullscreenElement === chordStageDialog) {
      await document.exitFullscreen().catch(() => {});
    }
    await releaseStageWakeLock();
    syncStageFullscreenUi();
    return;
  }

  if (typeof chordStageDialog.requestFullscreen === 'function') {
    try {
      await chordStageDialog.requestFullscreen();
      stageCssFullscreenFallback = false;
    } catch {
      stageCssFullscreenFallback = true;
    }
  } else {
    stageCssFullscreenFallback = true;
  }
  await acquireStageWakeLock();
  syncStageFullscreenUi();
}

document.getElementById('btn-chord-stage').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  chordStageDialog.showModal();
  ui.invalidateStageLyricLayout();
  ui.syncAllState();
});
btnStageFullscreen?.addEventListener('click', () => void toggleStageFullscreen());
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement !== chordStageDialog && !stageCssFullscreenFallback) {
    void releaseStageWakeLock();
  }
  syncStageFullscreenUi();
});
window.addEventListener('resize', () => {
  if (chordStageDialog?.open) {
    ui.invalidateStageLyricLayout();
    ui.syncAllState();
  }
});
chordStageDialog?.addEventListener('close', () => {
  stageCssFullscreenFallback = false;
  if (document.fullscreenElement === chordStageDialog) {
    void document.exitFullscreen().catch(() => {});
  }
  void releaseStageWakeLock();
  syncStageFullscreenUi();
});
document.getElementById('btn-close-stage-dialog').addEventListener('click', () => chordStageDialog.close());
document.getElementById('btn-stage-play').addEventListener('click', () => {
  if (!isApproved()) return;
  if (engine.isPlaying) engine.pause();
  else {
    engine.play();
    recordSongPlayIfDue();
  }
});

document.getElementById('btn-chord-load-seq').addEventListener('click', () => {
  chordEditorError.hidden = true;
  if (!engine.chords.length) {
    ui.showToast('Noch keine gespeicherten Akkorde in diesem Song');
    return;
  }
  chordSeqInput.value = engine.chords.map((c) => c.chord).join(' | ');
  saveChordSheetLocally(engine.songId, chordSeqInput.value);
  refreshParsedSheet({ keepCursor: false });
});

btnChordApplyLyrics.addEventListener('click', () => {
  chordEditorError.hidden = true;
  if (!parsedSheet.hasLyrics || !engine.chords.length) return;
  const { chords: enriched, matchedCount } = attachSheetLyricsToChords(engine.chords, parsedSheet.items);
  engine.setChords(enriched);
  ui.setChordsVisible(true);
  renderChordEditorList();
  ui.showToast(
    matchedCount
      ? `Lyrics für ${matchedCount} Akkorde zugeordnet – jetzt „Für Band speichern“ klicken`
      : 'Konnte keine passenden Akkorde im Sheet zuordnen'
  );
});

document.getElementById('btn-chord-search-ug').addEventListener('click', () => {
  const url = buildUgSearchUrl(engine.songTitle || '');
  window.open(url, '_blank', 'noopener,noreferrer');
});

document.getElementById('btn-chord-clean-sheet').addEventListener('click', () => {
  chordEditorError.hidden = true;
  if (!chordSeqInput.value.trim()) {
    ui.showToast('Bitte zuerst ein Chord-Sheet einfügen');
    chordSeqInput.focus();
    return;
  }
  const { text, stats } = cleanChordSheet(chordSeqInput.value);
  chordSeqInput.value = text;
  saveChordSheetLocally(engine.songId, text);
  refreshParsedSheet({ keepCursor: false });

  const notes = [];
  if (stats.capo) {
    notes.push(`Capo ${stats.capo} erkannt (Tipp: ${stats.capo}× „Sheet +“)`);
  }
  if (stats.convertedGermanH) {
    notes.push('H→B / B→Bb konvertiert');
  }
  if (stats.normalizedChords > 0 && !stats.convertedGermanH) {
    notes.push(`${stats.normalizedChords} Akkorde normiert`);
  }
  if (stats.removedNoiseLines > 0) {
    notes.push(`${stats.removedNoiseLines} Störzeilen entfernt`);
  }
  ui.showToast(notes.length ? notes.join(' • ') : 'Sheet für Monospace bereinigt');
});

function transposeSheetInput(delta) {
  chordEditorError.hidden = true;
  if (!chordSeqInput.value.trim()) {
    chordSeqInput.focus();
    return;
  }
  const nextText = transposeChordSheet(chordSeqInput.value, delta);
  chordSeqInput.value = nextText;
  saveChordSheetLocally(engine.songId, nextText);
  refreshParsedSheet({ keepCursor: true });
  ui.showToast(`Sheet um ${delta > 0 ? '+1' : '−1'} Halbton transponiert`);
}

document.getElementById('btn-sheet-trans-down').addEventListener('click', () => transposeSheetInput(-1));
document.getElementById('btn-sheet-trans-up').addEventListener('click', () => transposeSheetInput(1));

btnAiAlignLyrics.addEventListener('click', async () => {
  if (!isApproved() || !currentAuth.isAdmin || !engine.tracks.length) return;
  chordEditorError.hidden = true;

  const lines = extractLyricLinesFromSheet(chordSeqInput.value);
  if (!lines.length) {
    chordEditorError.textContent = 'Bitte zuerst ein Sheet mit Textzeilen oben einfügen.';
    chordEditorError.hidden = false;
    chordSeqInput.focus();
    return;
  }

  const stemKey = aiVocalStemSelect.value;
  const workerBase = getR2UploadWorkerUrl();
  if (!stemKey || !workerBase) return;

  btnAiAlignLyrics.disabled = true;
  btnAiAlignLyrics.textContent = 'Gemini analysiert…';

  try {
    const idToken = await auth.currentUser?.getIdToken();
    if (!idToken) throw new Error('Nicht bei Firebase angemeldet.');

    const res = await fetch(`${workerBase}/ai/align-lyrics`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        stemKey,
        lines,
        duration: engine.duration
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Worker-Fehler (HTTP ${res.status}).`);
    }

    const alignedLines = Array.isArray(data?.lines) ? data.lines : [];
    if (!alignedLines.length) {
      throw new Error('Gemini konnte keine Textzeilen in dieser Spur zuordnen.');
    }

    engine.setAiLyrics(alignedLines, engine.aiLyricsOffset);
    saveAiLyricsLocally(
      engine.songId,
      {
        lines: engine.aiLyrics,
        offset: engine.aiLyricsOffset
      },
      engine.bandSongId
    );
    rerenderSongLists();
    ui.setChordsVisible(true);
    syncAiLyricsUi();
    ui.showToast(`AI-Sync fertig: ${data.matchedCount} / ${data.totalInput} Zeilen getimt (${data.model})`);
  } catch (err) {
    chordEditorError.textContent = err.message || 'AI Vocal-Sync fehlgeschlagen.';
    chordEditorError.hidden = false;
  } finally {
    btnAiAlignLyrics.disabled = false;
    btnAiAlignLyrics.textContent = '✨ AI Lyrics timen';
  }
});

function adjustAiOffset(delta) {
  if (!currentAuth.isAdmin || !engine.aiLyrics.length) return;
  const next = engine.setAiLyricsOffset((engine.aiLyricsOffset || 0) + delta);
  saveAiLyricsLocally(
    engine.songId,
    { lines: engine.aiLyrics, offset: next },
    engine.bandSongId
  );
  syncAiLyricsUi();
}

document.getElementById('btn-ai-offset-minus').addEventListener('click', () => adjustAiOffset(-0.2));
document.getElementById('btn-ai-offset-plus').addEventListener('click', () => adjustAiOffset(0.2));

document.getElementById('btn-ai-lyrics-clear').addEventListener('click', () => {
  if (!currentAuth.isAdmin) return;
  engine.setAiLyrics([], 0);
  clearSavedAiLyrics(engine.songId, engine.bandSongId);
  rerenderSongLists();
  syncAiLyricsUi();
  ui.showToast('AI-Timing entfernt – wieder Akkord-Timing aktiv');
});

btnAiAlignChords?.addEventListener('click', async () => {
  if (!currentAuth.isAdmin || !engine.tracks.length) return;
  chordEditorError.hidden = true;
  refreshParsedSheet({ keepCursor: true });
  if (!parsedSheet.items.length) {
    chordEditorError.textContent =
      'Bitte zuerst oben ein Chord-/Lyrics-Sheet oder eine Akkordfolge einfügen (z. B. Am | F | C | G).';
    chordEditorError.hidden = false;
    chordSeqInput.focus();
    return;
  }

  const workerBase = getR2UploadWorkerUrl();
  if (!workerBase) {
    chordEditorError.textContent = 'Kein Cloudflare Worker konfiguriert.';
    chordEditorError.hidden = false;
    return;
  }

  const sourceVal = aiChordsSourceSelect?.value || '__harmonic_mix__';
  const effort = aiChordsEffortSelect?.value === 'low' ? 'low' : 'medium';
  const plan = buildChordAlignmentPlan(parsedSheet.items, {
    duration: engine.duration,
    bpm: engine.bpm,
    aiLyrics: engine.aiLyrics,
    markers: engine.markers
  });
  const markersPayload = (Array.isArray(engine.markers) ? engine.markers : [])
    .filter((m) => m && Number.isFinite(Number(m.time)) && String(m.label || '').trim())
    .slice(0, 40)
    .map((m) => ({ time: Number(m.time), label: String(m.label).trim().slice(0, 48) }));

  // Resolve source tracks for browser-side slicing / harmonic downmix.
  let sourceTracks = null;
  let harmonicFocus = false;
  let fallbackR2Key = '';
  if (sourceVal === '__harmonic_mix__') {
    sourceTracks = engine.tracks;
    harmonicFocus = true;
  } else if (sourceVal === '__mix__') {
    sourceTracks = engine.tracks;
    harmonicFocus = false;
  } else if (sourceVal.startsWith('track:')) {
    const id = sourceVal.slice('track:'.length);
    const track = engine.tracks.find((t) => String(t.id) === id);
    if (track?.buffer) {
      sourceTracks = [track];
      harmonicFocus = false;
    } else if (track?.r2Key) {
      fallbackR2Key = track.r2Key;
    }
  } else {
    const track = engine.tracks.find((t) => t.r2Key === sourceVal);
    if (track?.buffer) {
      sourceTracks = [track];
      harmonicFocus = false;
    } else {
      fallbackR2Key = sourceVal;
    }
  }

  const totalSegments = sourceTracks ? plan.segments.length : 1;
  const maxDur = Number.isFinite(engine.duration) && engine.duration > 0 ? engine.duration : Infinity;

  btnAiAlignChords.disabled = true;
  try {
    const idToken = await auth.currentUser?.getIdToken();
    if (!idToken) {
      throw new Error('Bitte erneut anmelden.');
    }

    const totalUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      estimatedCostUsd: 0
    };
    const allAligned = [];
    let lastDetectedTime = null;

    const segmentsToRun = sourceTracks
      ? plan.segments
      : [
          {
            segmentIndex: 0,
            segmentCount: 1,
            clipStart: 0,
            clipEnd: Number.isFinite(maxDur) ? maxDur : 0,
            items: plan.segments.flatMap((s) => s.items),
            prevChord: '',
            nextChord: ''
          }
        ];

    for (let s = 0; s < segmentsToRun.length; s += 1) {
      const seg = segmentsToRun[s];
      const segItemsPayload = seg.items.map((it, localIdx) => ({
        index: localIdx,
        chord: it.chord,
        lyric: it.lyric || '',
        section: it.section || '',
        col: Number(it.col) || 0,
        nextCol: Number(it.nextCol) || 0,
        inlineCue: it.inlineCue || '',
        targetPhrase: it.targetPhrase || '',
        windowStart: Number.isFinite(it.windowStart) ? it.windowStart : null,
        windowEnd: Number.isFinite(it.windowEnd) ? it.windowEnd : null
      }));

      let res;
      if (sourceTracks) {
        const clipStart = seg.clipStart;
        const clipEnd = seg.clipEnd > clipStart ? seg.clipEnd : engine.duration;
        const clipDuration = Math.max(0.5, clipEnd - clipStart);
        btnAiAlignChords.textContent =
          totalSegments > 1 ? `Mix Abschnitt ${s + 1}/${totalSegments}…` : 'Erzeuge Mix…';
        await new Promise((r) => window.setTimeout(r, 20));

        // Use 44.1 kHz / 96 kbps for segments; fall back to 22.05 kHz / 64 kbps if a full-song clip would exceed ~10 MB.
        const estBytes44 = (clipDuration * 96_000) / 8;
        const useCompactFallback = totalSegments === 1 && estBytes44 > 10_000_000;
        const mixBlob = renderBackingDownmixMp3Blob(sourceTracks, engine.duration, {
          targetSampleRate: useCompactFallback ? 22050 : 44100,
          kbps: useCompactFallback ? 64 : 96,
          startSec: clipStart,
          endSec: clipEnd,
          harmonicFocus
        });

        const payload = {
          items: segItemsPayload,
          duration: engine.duration,
          clipStart,
          clipDuration,
          bpm: Number.isFinite(Number(engine.bpm)) && Number(engine.bpm) > 20 ? Number(engine.bpm) : null,
          markers: markersPayload,
          segmentIndex: seg.segmentIndex,
          segmentCount: totalSegments,
          prevChord: seg.prevChord || '',
          nextChord: seg.nextChord || '',
          prevChordTime: lastDetectedTime !== null && lastDetectedTime >= clipStart ? lastDetectedTime : null,
          effort
        };

        const form = new FormData();
        form.append('audio', mixBlob, totalSegments > 1 ? `segment_${s + 1}.mp3` : 'backing_mix.mp3');
        form.append('payload', JSON.stringify(payload));

        btnAiAlignChords.textContent =
          totalSegments > 1 ? `Astra: Abschnitt ${s + 1}/${totalSegments}…` : 'Astra analysiert…';
        res = await fetch(`${workerBase}/ai/align-chords-openai`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
          body: form
        });
      } else {
        btnAiAlignChords.textContent = 'Astra analysiert…';
        res = await fetch(`${workerBase}/ai/align-chords-openai`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
          },
          body: JSON.stringify({
            stemKey: fallbackR2Key,
            items: segItemsPayload,
            duration: engine.duration,
            bpm: Number.isFinite(Number(engine.bpm)) && Number(engine.bpm) > 20 ? Number(engine.bpm) : null,
            markers: markersPayload,
            effort
          })
        });
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const prefix = totalSegments > 1 ? `Abschnitt ${s + 1}/${totalSegments}: ` : '';
        throw new Error(`${prefix}${data?.error || `Worker-Fehler (HTTP ${res.status}).`}`);
      }

      const segAligned = Array.isArray(data?.chords) ? data.chords : [];
      for (const row of segAligned) {
        const orig = seg.items[row.index];
        if (!orig) continue;
        allAligned.push({
          ...row,
          index: orig.index,
          chord: orig.chord,
          lyric: orig.lyric || '',
          section: orig.section || '',
          col: Number(orig.col) || 0,
          nextCol: Number(orig.nextCol) || 0
        });
      }
      if (segAligned.length) {
        const segMax = segAligned[segAligned.length - 1].time;
        if (Number.isFinite(segMax)) lastDetectedTime = segMax;
      }

      const u = data?.usage || {};
      totalUsage.inputTokens += Number(u.inputTokens) || 0;
      totalUsage.cachedInputTokens += Number(u.cachedInputTokens) || 0;
      totalUsage.outputTokens += Number(u.outputTokens) || 0;
      totalUsage.reasoningTokens += Number(u.reasoningTokens) || 0;
      totalUsage.estimatedCostUsd += Number(u.estimatedCostUsd) || 0;
    }

    if (!allAligned.length) {
      throw new Error('GPT-6.3 Astra konnte keine Akkord-Einsätze zuordnen.');
    }

    allAligned.sort((a, b) => a.index - b.index);
    for (let i = 1; i < allAligned.length; i += 1) {
      if (allAligned[i].time < allAligned[i - 1].time + 0.05) {
        allAligned[i].time = Math.min(maxDur, Math.round((allAligned[i - 1].time + 0.05) * 100) / 100);
      }
    }

    engine.setChords(allAligned);
    ui.setChordsVisible(true);
    renderChordEditorList();

    const minGapSec = computeRapidChordThresholdSec(engine.bpm);
    let rapidCount = 0;
    for (let i = 1; i < allAligned.length; i += 1) {
      if (allAligned[i].time - allAligned[i - 1].time < minGapSec) rapidCount += 1;
    }

    const totalInput = parsedSheet.items.length;
    const costUsd = totalUsage.estimatedCostUsd;
    const costText = costUsd > 0 ? `~$${costUsd.toFixed(3)}` : '';
    const segText = totalSegments > 1 ? ` · ${totalSegments} Abschnitte` : '';
    const inK = totalUsage.inputTokens ? `${(totalUsage.inputTokens / 1000).toFixed(1)}k` : '';
    const outK = totalUsage.outputTokens ? `${(totalUsage.outputTokens / 1000).toFixed(1)}k` : '';
    const tokDetail = inK || outK ? ` (${inK}→${outK})` : '';
    const warnText = rapidCount > 0 ? ` · ⚠ ${rapidCount} schnell` : '';
    aiChordsLastSummary = `${allAligned.length}/${totalInput}${segText}${costText ? ` · ${costText}` : ''}${tokDetail}${warnText}`;
    syncAiChordsUi();

    const toastWarn =
      rapidCount > 0
        ? ` – ⚠ ${rapidCount} schnelle Wechsel markiert`
        : ' – keine auffällig schnellen Wechsel';
    ui.showToast(
      `Astra fertig: ${allAligned.length}/${totalInput} Akkorde${totalSegments > 1 ? ` (${totalSegments} Abschnitte` : ''}${costText ? (totalSegments > 1 ? `, ${costText})` : ` (${costText})`) : totalSegments > 1 ? ')' : ''}${toastWarn}`
    );
  } catch (err) {
    chordEditorError.textContent = err.message || 'AI Akkord-Sync fehlgeschlagen.';
    chordEditorError.hidden = false;
  } finally {
    btnAiAlignChords.disabled = false;
    btnAiAlignChords.textContent = '✨ Sheet-Akkorde mit Astra timen';
  }
});

function shiftAllChords(deltaSec) {
  if (!currentAuth.isAdmin || !engine.chords.length) return;
  const maxDur = Number.isFinite(engine.duration) && engine.duration > 0 ? engine.duration : Infinity;
  const shifted = engine.chords.map((c) => ({
    ...c,
    time: Math.round(Math.max(0, Math.min(maxDur, (Number(c.time) || 0) + deltaSec)) * 100) / 100
  }));
  engine.setChords(shifted);
  renderChordEditorList();
  ui.showToast(`Alle Akkorde um ${deltaSec > 0 ? '+' : '−'}${Math.abs(deltaSec).toFixed(1)} s verschoben`);
}

btnAiChordsShiftMinus?.addEventListener('click', () => shiftAllChords(-0.2));
btnAiChordsShiftPlus?.addEventListener('click', () => shiftAllChords(0.2));

document.getElementById('btn-tap-sync-start').addEventListener('click', () => {
  chordEditorError.hidden = true;
  refreshParsedSheet({ keepCursor: true });
  if (!parsedSheet.items.length) {
    chordEditorError.textContent = 'Bitte zuerst ein Chord-/Lyrics-Sheet oder eine Akkordfolge einfügen (z. B. Am | F | C | G).';
    chordEditorError.hidden = false;
    chordSeqInput.focus();
    return;
  }
  if (tapSyncCursor >= parsedSheet.items.length) {
    tapSyncCursor = 0;
  }
  tapSyncStampedIds = [];
  tapSyncPendingOverwrite = Boolean(chkTapSyncOverwrite?.checked);
  tapSyncActive = true;
  syncTapSyncUi();
  if (!engine.isPlaying) {
    engine.play();
    recordSongPlayIfDue();
  }
  btnTapSyncStamp.focus({ preventScroll: true });
});

btnTapSyncStamp.addEventListener('click', stampNextTapSyncChord);
btnTapSyncUndo.addEventListener('click', undoLastTapSyncChord);
document.getElementById('btn-tap-sync-stop').addEventListener('click', stopTapSync);
btnTapSyncPlay.addEventListener('click', () => {
  if (engine.isPlaying) engine.pause();
  else {
    engine.play();
    recordSongPlayIfDue();
  }
  syncTapSyncUi();
  syncAiChordsUi();
});

document.getElementById('btn-chord-add-here').addEventListener('click', () => {
  chordEditorError.hidden = true;
  const raw = chordSingleInput.value.trim();
  if (!raw) {
    chordSingleInput.focus();
    return;
  }
  const added = engine.addChord(raw, engine.getCurrentTime());
  if (added) {
    ui.setChordsVisible(true);
    chordSingleInput.value = '';
    renderChordEditorList();
  }
});

document.getElementById('btn-chord-add-nc').addEventListener('click', () => {
  chordEditorError.hidden = true;
  const added = engine.addChord('N.C.', engine.getCurrentTime());
  if (added) {
    ui.setChordsVisible(true);
    renderChordEditorList();
  }
});

document.getElementById('btn-chord-clear-all').addEventListener('click', () => {
  if (!engine.chords.length) return;
  if (!window.confirm('Wirklich alle getimten Akkorde in diesem Song entfernen?')) return;
  stopTapSync();
  engine.setChords([]);
  renderChordEditorList();
});

btnSaveBandChords.addEventListener('click', async () => {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId) return;
  chordEditorError.hidden = true;
  btnSaveBandChords.disabled = true;
  btnSaveBandChords.textContent = 'Speichert…';
  try {
    let hasRealChords = engine.chords.some((c) => c?.chord && !isNoChord(c.chord));
    if (!hasRealChords && engine.aiLyrics.length > 0) {
      const lyricOnlyChords = aiLyricsToChordEntries(
        engine.aiLyrics,
        engine.duration,
        engine.aiLyricsOffset
      );
      if (lyricOnlyChords.length > 0) {
        engine.setChords(lyricOnlyChords);
      }
    } else if (engine.chords.length > 0 && !engine.chords.some((c) => Boolean(c.lyric)) && parsedSheet.hasLyrics) {
      const { chords: enriched, matchedCount } = attachSheetLyricsToChords(engine.chords, parsedSheet.items);
      if (matchedCount > 0) {
        engine.setChords(enriched);
      }
    }
    hasRealChords = engine.chords.some((c) => c?.chord && !isNoChord(c.chord));
    await libraryService.saveSongChords(engine.bandSongId, engine.chords, currentLoadedSongCollection);
    ui.setChordsVisible(engine.chords.length > 0 || engine.aiLyrics.length > 0);
    closeChordEditor();
    ui.showToast(
      !hasRealChords && engine.chords.some((c) => Boolean(c.lyric))
        ? 'Lyrics für die Band in Firestore gespeichert'
        : 'Akkorde in Firestore gespeichert'
    );
  } catch (err) {
    const isPerm = err?.code === 'permission-denied' || /permission/i.test(err?.message || '');
    chordEditorError.textContent = isPerm
      ? 'Keine Berechtigung in Firestore: Bitte das Feld „chords“ in mtIsValidSong aus firestore.rules in Firebase ergänzen und veröffentlichen.'
      : err.message || 'Akkorde konnten nicht gespeichert werden.';
    chordEditorError.hidden = false;
  } finally {
    btnSaveBandChords.disabled = false;
    btnSaveBandChords.textContent = 'Für Band speichern';
  }
});

// --- BPM Controls & Tap Tempo ---
const tapTimes = [];
let tapResetTimer = null;

document.getElementById('btn-bpm-half').addEventListener('click', () => {
  if (!isApproved()) return;
  const res = engine.scaleBpm(0.5);
  if (res) ui.showToast(`Tempo: ${res.bpm} BPM`);
});

document.getElementById('btn-bpm-double').addEventListener('click', () => {
  if (!isApproved()) return;
  const res = engine.scaleBpm(2);
  if (res) ui.showToast(`Tempo: ${res.bpm} BPM`);
});

document.getElementById('btn-bpm-detect').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const res = engine.detectBpm({ persist: true });
  if (res?.bpm) {
    ui.showToast(`BPM erkannt: ${res.bpm} (${res.source})`);
  } else {
    ui.showToast('Konnte kein eindeutiges Tempo erkennen – nutze Tap');
  }
});

document.getElementById('btn-bpm-tap').addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const now = performance.now();
  if (tapTimes.length && now - tapTimes[tapTimes.length - 1] > 2500) {
    tapTimes.length = 0;
  }
  tapTimes.push(now);
  if (tapTimes.length > 9) tapTimes.shift();

  if (tapResetTimer) window.clearTimeout(tapResetTimer);
  tapResetTimer = window.setTimeout(() => {
    tapTimes.length = 0;
  }, 2600);

  if (tapTimes.length >= 2) {
    let totalDt = 0;
    for (let i = 1; i < tapTimes.length; i += 1) {
      totalDt += tapTimes[i] - tapTimes[i - 1];
    }
    const avgMs = totalDt / (tapTimes.length - 1);
    const bpm = 60000 / avgMs;
    engine.setBpm(bpm, 'Tap');
  }
});

document.getElementById('btn-save-band-bpm').addEventListener('click', async () => {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId || !engine.bpm) return;
  try {
    await libraryService.saveSongBpm(engine.bandSongId, engine.bpm, currentLoadedSongCollection);
    engine.bandSongBpm = engine.bpm;
    ui.syncAllState();
    ui.showToast(`BPM (${engine.bpm}) gespeichert`);
  } catch (err) {
    ui.showError(err.message || 'BPM konnten nicht gespeichert werden.');
  }
});

// --- Band & Private Mix Versions ---
const presetSelect = document.getElementById('preset-select');
const presetDialogTitle = document.getElementById('preset-dialog-title');
const presetDialogDesc = document.getElementById('preset-dialog-desc');
const presetNameInput = document.getElementById('preset-name-input');
const presetDefaultWrap = document.getElementById('preset-default-wrap');
const presetIsDefaultCheckbox = document.getElementById('preset-is-default-checkbox');
const presetDialogError = document.getElementById('preset-dialog-error');
const btnSubmitPresetDialog = document.getElementById('btn-submit-preset-dialog');

let presetSaveScope = 'private'; // 'private' | 'band'

function subscribePrivatePresetsForSong() {
  if (unsubPrivatePresets) {
    unsubPrivatePresets();
    unsubPrivatePresets = null;
  }
  privatePresetsLocalOnly = false;
  const uid = currentAuth.user?.uid;
  const songKey = engine.songId;
  if (!uid || !songKey) return;

  unsubPrivatePresets = libraryService.subscribePrivatePresets(
    uid,
    songKey,
    (list) => {
      privatePresetsLocalOnly = false;
      ui.setPrivatePresets(list);
    },
    () => {
      privatePresetsLocalOnly = true;
      ui.setPrivatePresets(loadLocalPrivatePresets(songKey));
    }
  );
}

function openSavePresetDialog(scope) {
  if (!isApproved() || !engine.tracks.length) return;
  presetSaveScope = scope;
  presetDialogError.hidden = true;

  if (scope === 'band') {
    if (!currentAuth.isAdmin || !engine.bandSongId) return;
    presetDialogTitle.textContent = 'Band-Version für alle speichern';
    presetDialogDesc.textContent =
      'Speichert Lautstärken, Mute/Solo, Panning, Click-Routing, Click-Automation, Marker und BPM für alle Bandmitglieder. Neuer Name = neue Version • Gleicher Name = bestehende aktualisieren.';
    presetDefaultWrap.hidden = false;

    presetNameInput.value = engine.bandPresets.length ? '' : 'Band-Standard (Backing)';
    presetIsDefaultCheckbox.checked = engine.bandPresets.length === 0;
  } else {
    presetDialogTitle.textContent = 'Private Übungs-Version speichern';
    presetDialogDesc.textContent =
      'Speichert deinen aktuellen Mix (Fader, Mute/Solo, Click-Automation, Marker & BPM) nur für dein Konto. Neuer Name = weitere Version in deiner Liste • Gleicher Name = bestehende aktualisieren.';
    presetDefaultWrap.hidden = true;
    presetNameInput.value = '';
  }

  presetDialog.showModal();
  presetNameInput.focus();
  presetNameInput.select();
}

document.getElementById('btn-save-private-preset').addEventListener('click', () => openSavePresetDialog('private'));
document.getElementById('btn-save-band-preset').addEventListener('click', () => openSavePresetDialog('band'));
document.getElementById('btn-fit-mixer').addEventListener('click', () => {
  const next = ui.setFitMixer(!ui.fitMixerToScreen);
  ui.showToast(next ? 'Fit to Screen: AN' : 'Fit to Screen: AUS (Scroll-Modus)');
});
document.getElementById('btn-close-preset-dialog').addEventListener('click', () => presetDialog.close());
document.getElementById('btn-cancel-preset-dialog').addEventListener('click', () => presetDialog.close());

presetSelect.addEventListener('change', () => {
  const val = presetSelect.value;
  if (!val) {
    engine.activePresetKey = '';
    ui.syncAllState();
    return;
  }
  if (val.startsWith('band:')) {
    const id = val.slice(5);
    const preset = engine.bandPresets.find((p) => p.id === id);
    if (preset?.snapshot) {
      engine.applySnapshot(preset.snapshot, { presetKey: val });
      ui.showToast(`Band-Version „${preset.name}“ geladen`);
    }
  } else if (val.startsWith('private:')) {
    const id = val.slice(8);
    const preset = ui.privatePresets.find((p) => p.id === id);
    if (preset?.snapshot) {
      engine.applySnapshot(preset.snapshot, { presetKey: val });
      ui.showToast(`Private Version „${preset.name}“ geladen`);
    }
  }
});

document.getElementById('preset-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!isApproved() || !engine.tracks.length) return;
  presetDialogError.hidden = true;
  btnSubmitPresetDialog.disabled = true;

  try {
    const name = presetNameInput.value.trim().slice(0, 60);
    if (!name) throw new Error('Bitte einen Namen für die Version eingeben.');

    const snapshot = engine.exportSnapshot();

    if (presetSaveScope === 'band') {
      if (!currentAuth.isAdmin || !engine.bandSongId) {
        throw new Error('Nur Admins können Band-Versionen speichern.');
      }
      const makeDefault = presetIsDefaultCheckbox.checked;
      const matched = engine.bandPresets.find(
        (p) => (p.name || '').trim().toLowerCase() === name.toLowerCase()
      );
      const presetId =
        matched?.id || `bp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const nextList = engine.bandPresets
        .filter((p) => p.id !== presetId)
        .map((p) => (makeDefault ? { ...p, isDefault: false } : p));

      nextList.unshift({
        id: presetId,
        name,
        isDefault: makeDefault,
        snapshot,
        updatedAtMs: Date.now()
      });

      await libraryService.saveBandPresets(
        engine.bandSongId,
        nextList,
        {
          markers: makeDefault ? engine.markers : null,
          clickCues: makeDefault ? engine.clickCues : null,
          bpm: makeDefault ? engine.bpm : null
        },
        currentLoadedSongCollection
      );
      engine.bandPresets = nextList;
      if (makeDefault && engine.bpm) engine.bandSongBpm = engine.bpm;
      engine.activePresetKey = `band:${presetId}`;
      engine._persistMix();
      ui.syncAllState();
      presetDialog.close();
      recordMemberActivity('preset_save', {
        songTitle: engine.songTitle || '',
        detail: `Band: ${name}`
      });
      ui.showToast(`Band-Version „${name}“ für alle gespeichert`);
    } else {
      const songKey = engine.songId;
      const uid = currentAuth.user.uid;
      if (privatePresetsLocalOnly) {
        const currentList = loadLocalPrivatePresets(songKey);
        const matched = currentList.find(
          (p) => (p.name || '').trim().toLowerCase() === name.toLowerCase()
        );
        const newId =
          matched?.id || `lp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const list = currentList.filter((p) => p.id !== newId);
        list.unshift({ id: newId, songKey, songTitle: engine.songTitle, name, snapshot });
        saveLocalPrivatePresets(songKey, list);
        ui.setPrivatePresets(list);
        engine.activePresetKey = `private:${newId}`;
        engine._persistMix();
        ui.syncAllState();
        presetDialog.close();
        recordMemberActivity('preset_save', {
          songTitle: engine.songTitle || '',
          detail: name
        });
        ui.showToast(`Lokal gespeichert („${name}“) – für Geräte-Sync mt_presets Rules ergänzen`);
      } else {
        const matched = ui.privatePresets.find(
          (p) => (p.name || '').trim().toLowerCase() === name.toLowerCase()
        );
        const savedId = await libraryService.savePrivatePreset(uid, {
          id: matched?.id || null,
          songKey,
          songTitle: engine.songTitle,
          name,
          snapshot
        });
        engine.activePresetKey = `private:${savedId}`;
        engine._persistMix();
        ui.syncAllState();
        presetDialog.close();
        recordMemberActivity('preset_save', {
          songTitle: engine.songTitle || '',
          detail: name
        });
        ui.showToast(`Private Version „${name}“ gespeichert`);
      }
    }
  } catch (err) {
    const isPerm = err?.code === 'permission-denied' || /permission/i.test(err?.message || '');
    presetDialogError.textContent = isPerm
      ? 'Keine Berechtigung in Firestore: Bitte ergänze in unserrezeptbuch-ce759 das Feld „bandPresets“ in mtIsValidSong (und die Subcollection mt_presets) aus firestore.rules und klicke auf „Veröffentlichen“.'
      : err.message || 'Version konnte nicht gespeichert werden.';
    presetDialogError.hidden = false;
  } finally {
    btnSubmitPresetDialog.disabled = false;
  }
});

document.getElementById('btn-delete-preset').addEventListener('click', async () => {
  if (!isApproved()) return;
  const val = presetSelect.value;
  if (!val) return;

  try {
    if (val.startsWith('private:')) {
      const id = val.slice(8);
      if (!window.confirm('Diese private Übungs-Version wirklich löschen?')) return;
      if (privatePresetsLocalOnly) {
        const next = loadLocalPrivatePresets(engine.songId).filter((p) => p.id !== id);
        saveLocalPrivatePresets(engine.songId, next);
        ui.setPrivatePresets(next);
      } else {
        await libraryService.deletePrivatePreset(currentAuth.user.uid, id);
      }
      engine.activePresetKey = '';
      engine._persistMix();
      ui.syncAllState();
      ui.showToast('Private Version gelöscht');
    } else if (val.startsWith('band:') && currentAuth.isAdmin && engine.bandSongId) {
      const id = val.slice(5);
      if (!window.confirm('Diese Band-Version für alle Mitglieder wirklich löschen?')) return;
      const next = engine.bandPresets.filter((p) => p.id !== id);
      await libraryService.saveBandPresets(engine.bandSongId, next, {}, currentLoadedSongCollection);
      engine.bandPresets = next;
      engine.activePresetKey = '';
      engine._persistMix();
      ui.syncAllState();
      ui.showToast('Band-Version gelöscht');
    }
  } catch (err) {
    ui.showError(err.message || 'Version konnte nicht gelöscht werden.');
  }
});

document.getElementById('btn-click-l-band-r').addEventListener('click', () => {
  if (isApproved()) engine.setClickLBandR(!engine.clickLBandR);
});

document.getElementById('btn-normalize')?.addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const active = engine.setNormalizeEnabled(!engine.normalizeConfig.enabled);
  const g = Number(engine.normalizeStats.appliedGainDb) || 0;
  const sign = g >= 0 ? '+' : '−';
  ui.showToast(
    active
      ? `Backing-Normalize aktiv (${sign}${Math.abs(g).toFixed(1)} dB)`
      : 'Backing-Normalize deaktiviert'
  );
});

document.getElementById('btn-click-boost')?.addEventListener('click', () => {
  if (!isApproved() || !engine.tracks.length) return;
  const nextDb = engine.cycleClickBoost();
  ui.showToast(nextDb > 0 ? `Click-Boost: +${nextDb} dB` : 'Click-Boost: Aus');
});

document.getElementById('btn-norm-mode-lufs')?.addEventListener('click', () => {
  if (!isApproved()) return;
  engine.setNormalizeMode('lufs');
});

document.getElementById('btn-norm-mode-peak')?.addEventListener('click', () => {
  if (!isApproved()) return;
  engine.setNormalizeMode('peak');
});

document.getElementById('btn-norm-target-down')?.addEventListener('click', () => {
  if (!isApproved()) return;
  engine.adjustNormalizeTarget(-0.5);
});

document.getElementById('btn-norm-target-up')?.addEventListener('click', () => {
  if (!isApproved()) return;
  engine.adjustNormalizeTarget(0.5);
});

document.getElementById('norm-target-value')?.addEventListener('dblclick', () => {
  if (!isApproved()) return;
  const val = engine.resetNormalizeTarget();
  if (val !== null) {
    const unit = engine.normalizeConfig.mode === 'peak' ? 'dBFS' : 'LUFS';
    ui.showToast(`Normalize-Zielwert auf ${val.toFixed(1)} ${unit} zurückgesetzt`);
  }
});

document.getElementById('btn-reset-mix').addEventListener('click', () => {
  if (!isApproved()) return;
  engine.resetMix();
  ui.showToast('Mix zurückgesetzt');
});

document.getElementById('btn-dismiss-error').addEventListener('click', () => {
  ui.hideError();
});

async function returnToSongList(toastMessage) {
  closeChordEditor();
  if (unsubPrivatePresets) {
    unsubPrivatePresets();
    unsubPrivatePresets = null;
  }
  currentLoadedSongCollection = COLLECTIONS.SONGS;
  await engine.reset();
  ui.clearToDropzone();
  ui.hideError();
  clearManifestQueryParam();
  ui.showToast(toastMessage);
}

document.getElementById('btn-back-to-library').addEventListener('click', () => {
  void returnToSongList('Zurück zur Songliste');
});

document.getElementById('btn-reset').addEventListener('click', () => {
  void returnToSongList('Player zurückgesetzt');
});

document.getElementById('btn-share-link').addEventListener('click', async () => {
  if (!isApproved() || !engine.manifestUrl) return;
  const shareUrl = new URL(window.location.href);
  shareUrl.search = '';
  shareUrl.searchParams.set('manifest', engine.manifestUrl);
  const text = shareUrl.toString();

  try {
    await navigator.clipboard.writeText(text);
    ui.showToast('Share-Link in die Zwischenablage kopiert');
  } catch {
    window.prompt('Share-Link kopieren:', text);
  }
});

// --- JSON Manifest Auto-Loading (Share Link Support) ---
async function loadFromManifestUrl(manifestUrl) {
  ui.hideError();
  let response;
  try {
    response = await fetch(manifestUrl, { mode: 'cors' });
  } catch {
    throw new Error(
      `Manifest konnte nicht geladen werden (${manifestUrl}). Prüfe die URL und die CORS-Header des Servers.`
    );
  }

  if (!response.ok) {
    throw new Error(`Manifest-HTTP-Fehler ${response.status} (${response.statusText || 'Fehler'}).`);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('Die Manifest-Datei ist kein gültiges JSON.');
  }

  if (!data || !Array.isArray(data.stems) || !data.stems.length) {
    throw new Error('Manifest ungültig: Erwartet wird ein JSON-Objekt mit dem Array „stems“.');
  }

  const resolvedEntries = data.stems.map((stem, idx) => {
    if (!stem || typeof stem.url !== 'string' || !stem.url.trim()) {
      throw new Error(`Stem-Eintrag #${idx + 1} im Manifest hat keine gültige „url“.`);
    }
    return {
      name: typeof stem.name === 'string' ? stem.name.trim() : undefined,
      url: new URL(stem.url.trim(), manifestUrl).href,
      click: typeof stem.click === 'boolean' ? stem.click : undefined
    };
  });

  ui.showLoading('Lade Online-Stems…', 0, resolvedEntries.length);
  await engine.fetchAndDecodeUrls(resolvedEntries, {
    title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : undefined,
    manifestUrl,
    onProgress: ({ current, total, label }) => {
      ui.showLoading(`Lade: ${label}`, current, total);
    }
  });

  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('manifest', manifestUrl);
  window.history.replaceState(null, '', nextUrl.toString());
}

function clearManifestQueryParam() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('manifest')) return;
  url.searchParams.delete('manifest');
  window.history.replaceState(null, '', url.toString());
}

// --- Keyboard Shortcuts (Approved & Active Player Only) ---
document.addEventListener('keydown', (e) => {
  if (!isApproved() || adminDialog.open || presetDialog.open || !engine.tracks.length) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (tag === 'INPUT' && document.activeElement.type === 'range' && e.code !== 'Space') {
      return;
    }
    if (tag !== 'INPUT' || document.activeElement.type !== 'range') {
      return;
    }
  }

  if (chordEditorOpen && e.code === 'Escape') {
    e.preventDefault();
    if (tapSyncActive) stopTapSync();
    else closeChordEditor();
    return;
  }

  if (chordEditorOpen && tapSyncActive) {
    if (e.code === 'KeyT') {
      e.preventDefault();
      stampNextTapSyncChord();
      return;
    }
    if (e.code === 'Backspace') {
      e.preventDefault();
      undoLastTapSyncChord();
      return;
    }
  }

  if (chordStageDialog?.open && e.code === 'KeyF' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    void toggleStageFullscreen();
    return;
  }

  switch (e.code) {
    case 'Space':
      e.preventDefault();
      if (engine.isPlaying) {
        engine.pause();
      } else {
        engine.play();
        recordSongPlayIfDue();
      }
      break;
    case 'Home':
      e.preventDefault();
      engine.stop();
      break;
    case 'ArrowLeft':
      e.preventDefault();
      engine.seek(engine.getCurrentTime() - 5);
      break;
    case 'ArrowRight':
      e.preventDefault();
      engine.seek(engine.getCurrentTime() + 5);
      break;
    case 'KeyL':
      e.preventDefault();
      if (!engine.toggleLoop()) {
        ui.showToast('Bitte zuerst Punkt A und Punkt B setzen');
      }
      break;
    case 'KeyM':
      e.preventDefault();
      addCurrentMarkerFromControls();
      break;
    case 'BracketLeft':
      e.preventDefault();
      engine.jumpToRelativeMarker(-1);
      break;
    case 'BracketRight':
      e.preventDefault();
      engine.jumpToRelativeMarker(1);
      break;
    case 'KeyC':
      e.preventDefault();
      engine.setClickLBandR(!engine.clickLBandR);
      break;
    default:
      break;
  }
});

async function maybeAutoLoadManifestFromUrl() {
  if (!isApproved()) return;
  const params = new URLSearchParams(window.location.search);
  const manifestParam = params.get('manifest');
  if (!manifestParam) return;
  try {
    const validated = new URL(manifestParam).href;
    await loadFromManifestUrl(validated);
  } catch (err) {
    ui.showError(err.message || 'Share-Manifest konnte nicht geladen werden.');
  } finally {
    ui.hideLoading();
  }
}

// --- Admin Stem Management Dialog (Song List + Active Player) ---
const songStemsForm = document.getElementById('song-stems-form');
const stemsDialogSongTitle = document.getElementById('stems-dialog-song-title');
const stemsDialogCount = document.getElementById('stems-dialog-count');
const stemsDialogList = document.getElementById('stems-dialog-list');
const stemsDialogFileInput = document.getElementById('stems-dialog-file-input');
const btnStemsAddFiles = document.getElementById('btn-stems-add-files');
const stemsUploadProgress = document.getElementById('stems-upload-progress');
const stemsUploadLabel = document.getElementById('stems-upload-label');
const stemsUploadPercent = document.getElementById('stems-upload-percent');
const stemsUploadBar = document.getElementById('stems-upload-bar');
const stemsDialogError = document.getElementById('stems-dialog-error');
const btnSaveStemsDialog = document.getElementById('btn-save-stems-dialog');
const btnCancelStemsDialog = document.getElementById('btn-cancel-stems-dialog');
const btnCloseStemsDialog = document.getElementById('btn-close-stems-dialog');

const STEMS_CLICK_HINT_REGEX = /click|klick|metronom|cue|count/i;
let stemsDialogSong = null;
let stemsDialogItems = [];
let stemsDialogRemoved = [];
let stemsDialogSaving = false;

function renderStemsDialogList() {
  if (!stemsDialogList) return;
  stemsDialogList.innerHTML = '';
  if (stemsDialogCount) {
    stemsDialogCount.textContent = `${stemsDialogItems.length} / 32 Stems`;
  }
  if (btnStemsAddFiles) {
    btnStemsAddFiles.disabled = stemsDialogSaving || stemsDialogItems.length >= 32;
  }

  stemsDialogItems.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'stems-editor-row';
    row.setAttribute('role', 'listitem');

    const moveWrap = document.createElement('div');
    moveWrap.className = 'stems-editor-move';

    const btnUp = document.createElement('button');
    btnUp.type = 'button';
    btnUp.className = 'btn btn-ghost btn-sm';
    btnUp.textContent = '↑';
    btnUp.title = 'Nach oben verschieben';
    btnUp.disabled = stemsDialogSaving || idx === 0;
    btnUp.addEventListener('click', () => {
      if (idx <= 0 || stemsDialogSaving) return;
      [stemsDialogItems[idx - 1], stemsDialogItems[idx]] = [stemsDialogItems[idx], stemsDialogItems[idx - 1]];
      renderStemsDialogList();
    });

    const btnDown = document.createElement('button');
    btnDown.type = 'button';
    btnDown.className = 'btn btn-ghost btn-sm';
    btnDown.textContent = '↓';
    btnDown.title = 'Nach unten verschieben';
    btnDown.disabled = stemsDialogSaving || idx === stemsDialogItems.length - 1;
    btnDown.addEventListener('click', () => {
      if (idx >= stemsDialogItems.length - 1 || stemsDialogSaving) return;
      [stemsDialogItems[idx], stemsDialogItems[idx + 1]] = [stemsDialogItems[idx + 1], stemsDialogItems[idx]];
      renderStemsDialogList();
    });

    moveWrap.append(btnUp, btnDown);

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'text-input stems-editor-name';
    nameInput.value = item.name;
    nameInput.maxLength = 80;
    nameInput.required = true;
    nameInput.disabled = stemsDialogSaving;
    nameInput.ariaLabel = `Spurname für Stem ${idx + 1}`;
    nameInput.addEventListener('input', () => {
      item.name = nameInput.value;
    });

    row.append(moveWrap, nameInput);

    if (item.isNew) {
      const newBadge = document.createElement('span');
      newBadge.className = 'stems-new-badge';
      newBadge.textContent = 'Neu';
      row.appendChild(newBadge);
    }

    const offsetBox = document.createElement('div');
    offsetBox.className = 'stems-offset-box';
    offsetBox.title = 'Timing-Versatz (− ms = früher, + ms = später; Shift = 1 ms, Doppelklick = 0 ms)';
    item.offsetMs = Number.isFinite(Number(item.offsetMs))
      ? Math.max(-250, Math.min(250, Math.round(Number(item.offsetMs))))
      : 0;

    const btnOffMinus = document.createElement('button');
    btnOffMinus.type = 'button';
    btnOffMinus.className = 'btn-offset-step';
    btnOffMinus.textContent = '−';
    btnOffMinus.disabled = stemsDialogSaving;

    const offsetVal = document.createElement('span');
    offsetVal.className = 'stems-offset-val mono';

    const btnOffPlus = document.createElement('button');
    btnOffPlus.type = 'button';
    btnOffPlus.className = 'btn-offset-step';
    btnOffPlus.textContent = '+';
    btnOffPlus.disabled = stemsDialogSaving;

    const syncOffsetBadge = () => {
      const ms = item.offsetMs || 0;
      offsetVal.textContent = ms > 0 ? `+${ms}ms` : `${ms}ms`;
      offsetBox.classList.toggle('is-shifted', ms !== 0);
    };
    syncOffsetBadge();

    btnOffMinus.addEventListener('click', (e) => {
      if (stemsDialogSaving) return;
      const step = e.shiftKey ? 1 : 5;
      item.offsetMs = Math.max(-250, Math.min(250, (item.offsetMs || 0) - step));
      syncOffsetBadge();
    });
    btnOffPlus.addEventListener('click', (e) => {
      if (stemsDialogSaving) return;
      const step = e.shiftKey ? 1 : 5;
      item.offsetMs = Math.max(-250, Math.min(250, (item.offsetMs || 0) + step));
      syncOffsetBadge();
    });
    offsetVal.addEventListener('dblclick', () => {
      if (stemsDialogSaving) return;
      item.offsetMs = 0;
      syncOffsetBadge();
    });
    offsetBox.append(btnOffMinus, offsetVal, btnOffPlus);

    const btnClk = document.createElement('button');
    btnClk.type = 'button';
    btnClk.className = 'stems-pill-btn is-click';
    btnClk.textContent = 'CLK';
    btnClk.title = 'Als Click-/Metronom-Spur markieren';
    btnClk.disabled = stemsDialogSaving;
    btnClk.setAttribute('aria-pressed', String(Boolean(item.click)));
    btnClk.addEventListener('click', () => {
      item.click = !item.click;
      btnClk.setAttribute('aria-pressed', String(Boolean(item.click)));
    });

    const btnMute = document.createElement('button');
    btnMute.type = 'button';
    btnMute.className = 'stems-pill-btn is-mute';
    btnMute.textContent = 'Stumm';
    btnMute.title = 'Beim Laden standardmäßig stummschalten (für Alternativ-Spuren)';
    btnMute.disabled = stemsDialogSaving;
    btnMute.setAttribute('aria-pressed', String(Boolean(item.defaultMute)));
    btnMute.addEventListener('click', () => {
      item.defaultMute = !item.defaultMute;
      btnMute.setAttribute('aria-pressed', String(Boolean(item.defaultMute)));
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-ghost btn-sm';
    btnDel.textContent = '✕';
    btnDel.title = stemsDialogItems.length <= 1 ? 'Mindestens 1 Stem erforderlich' : 'Stem entfernen';
    btnDel.disabled = stemsDialogSaving || stemsDialogItems.length <= 1;
    btnDel.addEventListener('click', () => {
      if (stemsDialogSaving || stemsDialogItems.length <= 1) return;
      const [removed] = stemsDialogItems.splice(idx, 1);
      if (removed && !removed.isNew) {
        stemsDialogRemoved.push(removed);
      }
      renderStemsDialogList();
    });

    row.append(offsetBox, btnClk, btnMute, btnDel);
    stemsDialogList.appendChild(row);
  });
}

function closeSongStemsDialog() {
  if (stemsDialogSaving) return;
  stemsDialogSong = null;
  stemsDialogItems = [];
  stemsDialogRemoved = [];
  if (stemsDialogFileInput) stemsDialogFileInput.value = '';
  if (songStemsDialog?.open) songStemsDialog.close();
}

function openSongStemsDialog(song) {
  if (!isApproved() || !currentAuth.isAdmin || !song?.id || !songStemsDialog) return;
  stemsDialogSong = song;
  const liveTracks = engine.bandSongId === song.id ? engine.tracks : [];
  stemsDialogItems = (Array.isArray(song.stems) ? song.stems : []).map((s, idx) => {
    const sName = String(s?.name || `Spur ${idx + 1}`);
    const liveMatch =
      liveTracks[idx]?.name === sName
        ? liveTracks[idx]
        : liveTracks.find((t) => t.name === sName);
    const rawOffset = liveMatch ? liveMatch.offsetMs : s?.offsetMs;
    return {
      isNew: false,
      name: sName,
      url: s?.url || null,
      storagePath: s?.storagePath || null,
      click: Boolean(s?.click),
      defaultMute: Boolean(s?.defaultMute),
      offsetMs: Number.isFinite(Number(rawOffset))
        ? Math.max(-250, Math.min(250, Math.round(Number(rawOffset))))
        : 0
    };
  });
  stemsDialogRemoved = [];
  stemsDialogSaving = false;

  if (stemsDialogSongTitle) stemsDialogSongTitle.textContent = song.title || 'Song';
  if (stemsDialogError) stemsDialogError.hidden = true;
  if (stemsUploadProgress) stemsUploadProgress.hidden = true;
  if (btnSaveStemsDialog) {
    btnSaveStemsDialog.disabled = false;
    btnSaveStemsDialog.textContent = 'Speichern';
  }
  if (btnCancelStemsDialog) btnCancelStemsDialog.disabled = false;
  if (btnCloseStemsDialog) btnCloseStemsDialog.disabled = false;
  if (stemsDialogFileInput) stemsDialogFileInput.value = '';

  renderStemsDialogList();
  songStemsDialog.showModal();
}

document.getElementById('btn-song-stems-toolbar')?.addEventListener('click', () => {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId) return;
  const currentSong =
    lastBandSongs.find((s) => s.id === engine.bandSongId) ||
    lastPrivateSongs.find((s) => s.id === engine.bandSongId);
  if (!currentSong) {
    ui.showToast('Song-Metadaten nicht in der Bibliothek gefunden');
    return;
  }
  openSongStemsDialog(currentSong);
});

btnStemsAddFiles?.addEventListener('click', () => {
  if (!stemsDialogSaving) stemsDialogFileInput?.click();
});

stemsDialogFileInput?.addEventListener('change', () => {
  if (!stemsDialogFileInput.files?.length) return;
  if (stemsDialogError) stemsDialogError.hidden = true;

  const incoming = Array.from(stemsDialogFileInput.files)
    .filter((f) => f && f.size > 0)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

  const remainingSlots = Math.max(0, 32 - stemsDialogItems.length);
  if (incoming.length > remainingSlots && stemsDialogError) {
    stemsDialogError.textContent = `Maximal 32 Stems pro Song möglich (${remainingSlots} Plätze frei).`;
    stemsDialogError.hidden = false;
  }

  for (const file of incoming.slice(0, remainingSlots)) {
    const cleanName = file.name.replace(/\.[^.]+$/, '').slice(0, 80) || 'Neue Spur';
    stemsDialogItems.push({
      isNew: true,
      file,
      name: cleanName,
      click: STEMS_CLICK_HINT_REGEX.test(cleanName),
      defaultMute: false,
      offsetMs: 0
    });
  }

  stemsDialogFileInput.value = '';
  renderStemsDialogList();
});

btnCancelStemsDialog?.addEventListener('click', closeSongStemsDialog);
btnCloseStemsDialog?.addEventListener('click', closeSongStemsDialog);

songStemsForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!isApproved() || !currentAuth.isAdmin || !stemsDialogSong || stemsDialogSaving) return;
  if (stemsDialogError) stemsDialogError.hidden = true;

  if (!stemsDialogItems.length) {
    if (stemsDialogError) {
      stemsDialogError.textContent = 'Mindestens ein Stem muss vorhanden sein.';
      stemsDialogError.hidden = false;
    }
    return;
  }

  const targetSong = stemsDialogSong;
  const hasNewUploads = stemsDialogItems.some((s) => s.isNew && s.file instanceof File);

  stemsDialogSaving = true;
  if (btnSaveStemsDialog) {
    btnSaveStemsDialog.disabled = true;
    btnSaveStemsDialog.textContent = hasNewUploads ? 'Lädt hoch…' : 'Speichert…';
  }
  if (btnCancelStemsDialog) btnCancelStemsDialog.disabled = true;
  if (btnCloseStemsDialog) btnCloseStemsDialog.disabled = true;
  if (hasNewUploads && stemsUploadProgress) {
    stemsUploadProgress.hidden = false;
    stemsUploadLabel.textContent = 'Starte Upload…';
    stemsUploadPercent.textContent = '0 %';
    stemsUploadBar.style.width = '0%';
  }
  renderStemsDialogList();

  try {
    const updatedSong = await libraryService.saveUpdatedSongStems(targetSong, {
      stagedStems: stemsDialogItems,
      removedStems: stemsDialogRemoved,
      onProgress: ({ current, total, label }) => {
        if (!stemsUploadProgress) return;
        const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
        stemsUploadLabel.textContent = label;
        stemsUploadPercent.textContent = `${pct} %`;
        stemsUploadBar.style.width = `${pct}%`;
      }
    });

    stemsDialogSaving = false;
    closeSongStemsDialog();
    ui.showToast('Stems gespeichert');

    if (engine.bandSongId === updatedSong.id) {
      if (engine.songId) {
        const savedMix = loadMix(engine.songId);
        if (savedMix && Array.isArray(savedMix.tracks)) {
          const stemOffsets = new Map(
            (Array.isArray(updatedSong.stems) ? updatedSong.stems : []).map((s) => [
              s.name,
              Number.isFinite(Number(s.offsetMs))
                ? Math.max(-250, Math.min(250, Math.round(Number(s.offsetMs))))
                : 0
            ])
          );
          for (const tr of savedMix.tracks) {
            if (stemOffsets.has(tr.name)) {
              tr.offsetMs = stemOffsets.get(tr.name);
            }
          }
          saveMix(engine.songId, savedMix);
        }
      }
      await loadBandSong(updatedSong);
    }
  } catch (err) {
    stemsDialogSaving = false;
    if (btnSaveStemsDialog) {
      btnSaveStemsDialog.disabled = false;
      btnSaveStemsDialog.textContent = 'Speichern';
    }
    if (btnCancelStemsDialog) btnCancelStemsDialog.disabled = false;
    if (btnCloseStemsDialog) btnCloseStemsDialog.disabled = false;
    if (stemsUploadProgress) stemsUploadProgress.hidden = true;
    if (stemsDialogError) {
      stemsDialogError.textContent = err?.message || 'Stems konnten nicht gespeichert werden.';
      stemsDialogError.hidden = false;
    }
    renderStemsDialogList();
  }
});

// --- Overdub Recorder Panel (Admin-only, Pre-Roll, Crossfade Clips, MP3/WAV Export) ---
const recorderPanel = document.getElementById('recorder-panel');
const btnRecorderToggle = document.getElementById('btn-recorder-toggle');
const btnCloseRecorder = document.getElementById('btn-close-recorder');
const recStatusBadge = document.getElementById('rec-status-badge');
const recInputMeterFill = document.getElementById('rec-input-meter-fill');
const recInputClipLed = document.getElementById('rec-input-clip-led');
const recDeviceSelect = document.getElementById('rec-device-select');
const recChMono = document.getElementById('rec-ch-mono');
const recChStereo = document.getElementById('rec-ch-stereo');
const recPrerollSelect = document.getElementById('rec-preroll-select');
const chkRecAutoPunch = document.getElementById('chk-rec-auto-punch');
const btnRecLatMinus = document.getElementById('btn-rec-lat-minus');
const recLatencyValue = document.getElementById('rec-latency-value');
const btnRecLatPlus = document.getElementById('btn-rec-lat-plus');
const btnRecStart = document.getElementById('btn-rec-start');
const btnRecStop = document.getElementById('btn-rec-stop');
const btnRecUndo = document.getElementById('btn-rec-undo');
const btnRecNormalize = document.getElementById('btn-rec-normalize');
const btnRecClear = document.getElementById('btn-rec-clear');
const recMonitorVol = document.getElementById('rec-monitor-vol');
const recMonitorPct = document.getElementById('rec-monitor-pct');
const recWaveformCanvas = document.getElementById('rec-waveform-canvas');
const recClipsList = document.getElementById('rec-clips-list');
const recTrackNameInput = document.getElementById('rec-track-name');
const recExportFormatSelect = document.getElementById('rec-export-format');
const chkRecDefaultMute = document.getElementById('chk-rec-default-mute');
const chkRecNormalize = document.getElementById('chk-rec-normalize');
const btnRecSaveStem = document.getElementById('btn-rec-save-stem');
const recSaveProgress = document.getElementById('rec-save-progress');
const recSaveLabel = document.getElementById('rec-save-label');
const recSavePercent = document.getElementById('rec-save-percent');
const recSaveBar = document.getElementById('rec-save-bar');
const recError = document.getElementById('rec-error');

let recDrawRaf = null;
let recSaving = false;

function drawRecorderWaveform() {
  if (!recWaveformCanvas || !recorder.isOpen) return;
  const rect = recWaveformCanvas.getBoundingClientRect();
  const w = Math.max(100, Math.round(rect.width || recWaveformCanvas.clientWidth || 600));
  const h = Math.max(40, Math.round(rect.height || recWaveformCanvas.clientHeight || 58));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (recWaveformCanvas.width !== w * dpr || recWaveformCanvas.height !== h * dpr) {
    recWaveformCanvas.width = w * dpr;
    recWaveformCanvas.height = h * dpr;
  }

  const ctx2d = recWaveformCanvas.getContext('2d');
  ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2d.clearRect(0, 0, w, h);

  const dur = Math.max(0.1, engine.duration || 1);
  const midY = h / 2;

  // Center baseline
  ctx2d.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  ctx2d.lineWidth = 1;
  ctx2d.beginPath();
  ctx2d.moveTo(0, midY);
  ctx2d.lineTo(w, midY);
  ctx2d.stroke();

  // Draw recorded clips
  for (const clip of recorder.clips) {
    const x0 = Math.max(0, (clip.startTime / dur) * w);
    const x1 = Math.min(w, (clip.endTime / dur) * w);
    const cw = Math.max(2, x1 - x0);
    ctx2d.fillStyle = clip.muted ? 'rgba(148, 163, 184, 0.12)' : 'rgba(56, 189, 248, 0.2)';
    ctx2d.fillRect(x0, 2, cw, h - 4);
    ctx2d.strokeStyle = clip.muted ? 'rgba(148, 163, 184, 0.45)' : 'rgba(56, 189, 248, 0.65)';
    ctx2d.strokeRect(x0 + 0.5, 2.5, Math.max(1, cw - 1), h - 5);

    const peaks = clip.peaks;
    if (peaks?.length) {
      ctx2d.fillStyle = clip.muted ? 'rgba(148, 163, 184, 0.45)' : '#38bdf8';
      const maxAmp = h * 0.44;
      for (let px = Math.floor(x0); px < Math.ceil(x0 + cw); px += 2) {
        const frac = (px - x0) / Math.max(1, cw);
        const pIdx = Math.min(peaks.length - 1, Math.max(0, Math.floor(frac * peaks.length)));
        const barH = Math.max(1, peaks[pIdx] * maxAmp);
        ctx2d.fillRect(px, midY - barH, 1.5, barH * 2);
      }
    }
  }

  // Highlight active recording span or upcoming punch-in point
  if (recorder.state === 'preroll') {
    const pxIn = Math.max(0, Math.min(w, (recorder.punchInSec / dur) * w));
    ctx2d.save();
    ctx2d.strokeStyle = '#f59e0b';
    ctx2d.lineWidth = 1.5;
    ctx2d.setLineDash([4, 3]);
    ctx2d.beginPath();
    ctx2d.moveTo(pxIn, 0);
    ctx2d.lineTo(pxIn, h);
    ctx2d.stroke();
    ctx2d.restore();
  } else if (recorder.state === 'recording') {
    const rx0 = Math.max(0, (recorder.punchInSec / dur) * w);
    const rx1 = Math.min(w, Math.max(rx0 + 2, (recorder.liveRecEndSec / dur) * w));
    ctx2d.fillStyle = 'rgba(239, 68, 68, 0.35)';
    ctx2d.fillRect(rx0, 2, rx1 - rx0, h - 4);
    ctx2d.strokeStyle = '#ef4444';
    ctx2d.strokeRect(rx0 + 0.5, 2.5, Math.max(1, rx1 - rx0 - 1), h - 5);
  }

  // Playhead cursor
  const pos = engine.getCurrentTime();
  const px = Math.max(0, Math.min(w, (pos / dur) * w));
  ctx2d.strokeStyle = recorder.state === 'recording' ? '#ef4444' : '#f8fafc';
  ctx2d.lineWidth = 1.5;
  ctx2d.beginPath();
  ctx2d.moveTo(px, 0);
  ctx2d.lineTo(px, h);
  ctx2d.stroke();
}

function ensureRecDrawLoop() {
  if (recDrawRaf) return;
  const tick = () => {
    if (!recorder.isOpen) {
      recDrawRaf = null;
      return;
    }
    drawRecorderWaveform();
    recDrawRaf = window.requestAnimationFrame(tick);
  };
  recDrawRaf = window.requestAnimationFrame(tick);
}

function renderRecClipsList() {
  if (!recClipsList) return;
  recClipsList.innerHTML = '';
  if (!recorder.clips.length) {
    const empty = document.createElement('span');
    empty.className = 'markers-empty';
    empty.textContent = 'Noch keine Parts aufgenommen. Stelle den Playhead an den Startpunkt und klicke „● Aufnahme starten“.';
    recClipsList.appendChild(empty);
    return;
  }

  recorder.clips.forEach((clip, idx) => {
    const chip = document.createElement('div');
    chip.className = 'rec-clip-chip';
    chip.classList.toggle('is-muted', Boolean(clip.muted));

    const label = document.createElement('span');
    label.className = 'mono';
    label.textContent = `#${idx + 1} ${formatTime(clip.startTime, true)}–${formatTime(clip.endTime, true)}`;

    const btnPlay = document.createElement('button');
    btnPlay.type = 'button';
    btnPlay.className = 'btn btn-ghost btn-sm';
    btnPlay.textContent = '▶';
    btnPlay.title = 'Diesen Part anhören';
    btnPlay.disabled = recorder.state !== 'idle' || recSaving;
    btnPlay.addEventListener('click', () => recorder.previewClip(clip.id));

    const btnMute = document.createElement('button');
    btnMute.type = 'button';
    btnMute.className = 'stems-pill-btn is-mute';
    btnMute.textContent = 'Stumm';
    btnMute.disabled = recorder.state !== 'idle' || recSaving;
    btnMute.setAttribute('aria-pressed', String(Boolean(clip.muted)));
    btnMute.addEventListener('click', () => recorder.toggleClipMute(clip.id));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-ghost btn-sm';
    btnDel.textContent = '✕';
    btnDel.title = 'Part löschen';
    btnDel.disabled = recorder.state !== 'idle' || recSaving;
    btnDel.addEventListener('click', () => recorder.deleteClip(clip.id));

    chip.append(label, btnPlay, btnMute, btnDel);
    recClipsList.appendChild(chip);
  });
}

function syncRecorderStatusBadge() {
  if (!recorderPanel) return;
  recorderPanel.classList.toggle('is-preroll', recorder.state === 'preroll');
  recorderPanel.classList.toggle('is-recording', recorder.state === 'recording');

  if (recStatusBadge) {
    recStatusBadge.classList.remove('is-preroll', 'is-recording');
    if (recorder.state === 'preroll') {
      recStatusBadge.classList.add('is-preroll');
      recStatusBadge.textContent = `Vorlauf ${Math.max(1, Math.ceil(recorder.prerollRemainingSec))}…`;
    } else if (recorder.state === 'recording') {
      recStatusBadge.classList.add('is-recording');
      recStatusBadge.textContent = `● AUFNAHME (${formatTime(recorder.liveRecEndSec, true)})`;
    } else if (recorder.inputReady) {
      recStatusBadge.textContent = 'Eingang bereit';
    } else {
      recStatusBadge.textContent = 'Bereit';
    }
  }
}

function syncRecorderUi() {
  if (!recorderPanel) return;
  const cfg = recorder.config;
  const busy = recorder.state !== 'idle' || recSaving;

  syncRecorderStatusBadge();

  if (recDeviceSelect) {
    const prev = cfg.deviceId || '';
    recDeviceSelect.innerHTML = '';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'Standard-Eingang';
    recDeviceSelect.appendChild(defOpt);
    for (const dev of recorder.devices) {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Audio-Eingang ${recDeviceSelect.length}`;
      recDeviceSelect.appendChild(opt);
    }
    recDeviceSelect.value = recorder.devices.some((d) => d.deviceId === prev) ? prev : '';
    recDeviceSelect.disabled = busy;
  }

  if (recChMono) {
    recChMono.setAttribute('aria-pressed', String(cfg.channels !== 2));
    recChMono.disabled = busy;
  }
  if (recChStereo) {
    recChStereo.setAttribute('aria-pressed', String(cfg.channels === 2));
    recChStereo.disabled = busy;
  }
  if (recPrerollSelect) {
    recPrerollSelect.value = String(cfg.preRollSec ?? 4);
    recPrerollSelect.disabled = busy;
  }
  if (chkRecAutoPunch) {
    chkRecAutoPunch.checked = Boolean(cfg.autoPunchOut);
    chkRecAutoPunch.disabled = busy;
  }
  if (recLatencyValue) {
    const ms = Number(cfg.latencyOffsetMs) || 0;
    recLatencyValue.textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
  }
  if (btnRecLatMinus) btnRecLatMinus.disabled = busy;
  if (btnRecLatPlus) btnRecLatPlus.disabled = busy;

  const isActive = recorder.state !== 'idle';
  if (btnRecStart) {
    btnRecStart.hidden = isActive;
    btnRecStart.disabled = recSaving || !engine.tracks.length;
  }
  if (btnRecStop) {
    btnRecStop.hidden = !isActive;
    btnRecStop.disabled = recSaving;
  }
  const hasActiveClips = recorder.clips.some((c) => !c.muted);
  if (btnRecUndo) btnRecUndo.disabled = busy || !recorder.undoStack.length;
  if (btnRecNormalize) btnRecNormalize.disabled = busy || !hasActiveClips;
  if (btnRecClear) btnRecClear.disabled = busy || !recorder.clips.length;

  const monPct = Math.round((Number(cfg.monitorVolume) ?? 1) * 100);
  if (recMonitorVol) recMonitorVol.value = String(monPct);
  if (recMonitorPct) recMonitorPct.textContent = `${monPct} %`;

  if (recExportFormatSelect) {
    recExportFormatSelect.value = cfg.exportFormat === 'wav' ? 'wav' : 'mp3';
    recExportFormatSelect.disabled = recSaving;
  }
  if (chkRecDefaultMute) {
    chkRecDefaultMute.checked = Boolean(cfg.defaultMute);
    chkRecDefaultMute.disabled = recSaving;
  }
  if (chkRecNormalize) {
    chkRecNormalize.checked = Boolean(cfg.normalizeExport);
    chkRecNormalize.disabled = recSaving;
  }

  if (btnRecSaveStem) {
    btnRecSaveStem.disabled = busy || !hasActiveClips || !engine.bandSongId;
  }

  if (recError) {
    if (recorder.inputError) {
      recError.textContent = recorder.inputError;
      recError.hidden = false;
    } else if (!recSaving) {
      recError.hidden = true;
    }
  }

  renderRecClipsList();
  drawRecorderWaveform();
}

async function openRecorderPanel() {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId || !recorderPanel) return;
  recorder.isOpen = true;
  recorderPanel.hidden = false;
  btnRecorderToggle?.setAttribute('aria-expanded', 'true');
  if (recSaveProgress) recSaveProgress.hidden = true;
  if (recError) recError.hidden = true;
  syncRecorderUi();
  ensureRecDrawLoop();
  await recorder.armInput();
  syncRecorderUi();
}

function closeRecorderPanel({ keepClips = true } = {}) {
  recorder.isOpen = false;
  if (recDrawRaf) {
    window.cancelAnimationFrame(recDrawRaf);
    recDrawRaf = null;
  }
  if (recorderPanel) recorderPanel.hidden = true;
  btnRecorderToggle?.setAttribute('aria-expanded', 'false');
  recorder.disarmInput();
  if (!keepClips) {
    recorder.clearAllClips({ recordUndo: false });
  }
}

recorder.addEventListener('change', syncRecorderUi);
recorder.addEventListener('progress', syncRecorderStatusBadge);
recorder.addEventListener('meter', (e) => {
  const { peak = 0, clipped = false } = e.detail || {};
  if (recInputMeterFill) {
    const db = peak > 0.0001 ? Math.max(-60, Math.min(0, 20 * Math.log10(peak))) : -60;
    const pct = Math.round(((db + 60) / 60) * 100);
    recInputMeterFill.style.setProperty('--rec-level', `${pct}%`);
  }
  if (recInputClipLed) {
    recInputClipLed.classList.toggle('is-clipped', Boolean(clipped));
  }
});

btnRecorderToggle?.addEventListener('click', () => {
  if (recorder.isOpen) closeRecorderPanel();
  else void openRecorderPanel();
});
btnCloseRecorder?.addEventListener('click', () => closeRecorderPanel());
recInputClipLed?.addEventListener('click', () => recorder.clearInputClip());

recDeviceSelect?.addEventListener('change', () => {
  void recorder.setInputDeviceAndChannels({ deviceId: recDeviceSelect.value });
});
recChMono?.addEventListener('click', () => {
  void recorder.setInputDeviceAndChannels({ channels: 1 });
});
recChStereo?.addEventListener('click', () => {
  void recorder.setInputDeviceAndChannels({ channels: 2 });
});
recPrerollSelect?.addEventListener('change', () => {
  recorder.setConfig({ preRollSec: Number(recPrerollSelect.value) });
});
chkRecAutoPunch?.addEventListener('change', () => {
  recorder.setConfig({ autoPunchOut: chkRecAutoPunch.checked });
});
btnRecLatMinus?.addEventListener('click', () => {
  const next = Math.max(-100, Math.min(100, (recorder.config.latencyOffsetMs || 0) - 5));
  recorder.setConfig({ latencyOffsetMs: next });
});
btnRecLatPlus?.addEventListener('click', () => {
  const next = Math.max(-100, Math.min(100, (recorder.config.latencyOffsetMs || 0) + 5));
  recorder.setConfig({ latencyOffsetMs: next });
});
btnRecStart?.addEventListener('click', () => {
  if (!isApproved() || !currentAuth.isAdmin) return;
  if (recError) recError.hidden = true;
  void recorder.startRecording();
});
btnRecStop?.addEventListener('click', () => {
  void recorder.stopRecording();
});
btnRecUndo?.addEventListener('click', () => recorder.undo());
btnRecNormalize?.addEventListener('click', () => {
  const res = recorder.normalizeClips();
  if (!res) return;
  if (res.applied) {
    const sign = res.gainDb >= 0 ? '+' : '';
    ui.showToast(`Aufnahme normalisiert (${sign}${res.gainDb.toFixed(1)} dB)`);
  } else if (res.reason === 'already-normalized') {
    ui.showToast('Aufnahme ist bereits optimal normalisiert');
  } else if (res.reason === 'too-quiet') {
    ui.showToast('Kein ausreichendes Audiosignal zum Normalisieren gefunden');
  }
});
btnRecClear?.addEventListener('click', () => {
  if (!recorder.clips.length) return;
  if (window.confirm('Alle aufgenommenen Parts verwerfen?')) {
    recorder.clearAllClips({ recordUndo: true });
  }
});
recMonitorVol?.addEventListener('input', () => {
  recorder.setMonitorVolume(Number(recMonitorVol.value) / 100);
});
recWaveformCanvas?.addEventListener('click', (e) => {
  if (recorder.state !== 'idle' || !engine.duration) return;
  const rect = recWaveformCanvas.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
  engine.seek(ratio * engine.duration);
});

recExportFormatSelect?.addEventListener('change', () => {
  recorder.setConfig({ exportFormat: recExportFormatSelect.value === 'wav' ? 'wav' : 'mp3' });
});
chkRecDefaultMute?.addEventListener('change', () => {
  recorder.setConfig({ defaultMute: chkRecDefaultMute.checked });
});
chkRecNormalize?.addEventListener('change', () => {
  recorder.setConfig({ normalizeExport: chkRecNormalize.checked });
});

btnRecSaveStem?.addEventListener('click', async () => {
  if (!isApproved() || !currentAuth.isAdmin || !engine.bandSongId || recSaving) return;
  if (recorder.state !== 'idle') return;
  if (recError) recError.hidden = true;

  const currentSong =
    lastBandSongs.find((s) => s.id === engine.bandSongId) ||
    lastPrivateSongs.find((s) => s.id === engine.bandSongId);
  if (!currentSong) {
    if (recError) {
      recError.textContent = 'Song-Metadaten nicht gefunden.';
      recError.hidden = false;
    }
    return;
  }

  const trackName = (recTrackNameInput?.value || '').trim().slice(0, 80) || 'Aufnahme';
  const format = recorder.config.exportFormat === 'wav' ? 'wav' : 'mp3';
  const defaultMute = Boolean(recorder.config.defaultMute);
  const normalizeExport = Boolean(recorder.config.normalizeExport);

  recSaving = true;
  btnRecSaveStem.disabled = true;
  btnRecSaveStem.textContent = format === 'mp3' ? 'Codiere MP3…' : 'Erzeuge WAV…';
  if (recSaveProgress) {
    recSaveProgress.hidden = false;
    recSaveLabel.textContent = format === 'mp3' ? 'Codiere MP3 (192 kbps)…' : 'Erzeuge 16-Bit WAV…';
    recSavePercent.textContent = '10 %';
    recSaveBar.style.width = '10%';
  }
  syncRecorderUi();

  try {
    // Allow browser to paint encoding state before synchronous MP3 encoding
    await new Promise((r) => window.setTimeout(r, 20));
    const file = recorder.renderFinalFile({ trackName, format, normalizeExport });
    const mp3DelayMs =
      format === 'mp3'
        ? await measureMp3RoundtripDelayMs(engine.ctx, engine.ctx?.sampleRate || 48000)
        : 0;
    const autoOffsetMs = mp3DelayMs > 0 ? -mp3DelayMs : 0;

    const stagedStems = [
      ...(Array.isArray(currentSong.stems) ? currentSong.stems : []),
      {
        isNew: true,
        file,
        name: trackName,
        click: false,
        defaultMute,
        offsetMs: autoOffsetMs
      }
    ];

    btnRecSaveStem.textContent = 'Lädt hoch…';
    const updatedSong = await libraryService.saveUpdatedSongStems(currentSong, {
      stagedStems,
      removedStems: [],
      onProgress: ({ current, total, label }) => {
        if (!recSaveProgress) return;
        const pct = total > 0 ? Math.min(100, Math.max(10, Math.round((current / total) * 100))) : 50;
        recSaveLabel.textContent = label;
        recSavePercent.textContent = `${pct} %`;
        recSaveBar.style.width = `${pct}%`;
      }
    });

    recSaving = false;
    if (recSaveProgress) recSaveProgress.hidden = true;
    btnRecSaveStem.textContent = '💾 Als neue Spur speichern';
    closeRecorderPanel({ keepClips: false });
    if (recTrackNameInput) recTrackNameInput.value = '';
    const timingNote = autoOffsetMs !== 0 ? `, Auto-Timing ${autoOffsetMs} ms` : '';
    ui.showToast(`Neue Spur „${trackName}“ (${format.toUpperCase()}${timingNote}) gespeichert`);
    await loadBandSong(updatedSong);
  } catch (err) {
    recSaving = false;
    btnRecSaveStem.textContent = '💾 Als neue Spur speichern';
    if (recSaveProgress) recSaveProgress.hidden = true;
    if (recError) {
      recError.textContent = err?.message || 'Aufnahme konnte nicht gespeichert werden.';
      recError.hidden = false;
    }
    syncRecorderUi();
  }
});

// --- Band Playlists / Setlists (Rehearsal & Gig Mode) ---
function getEffectivePlaylistAutoPlay(playlist) {
  if (!playlist?.id) return false;
  if (playlistLocalAutoPlayById.has(playlist.id)) {
    return playlistLocalAutoPlayById.get(playlist.id);
  }
  return Boolean(playlist.autoPlay);
}

function getEffectiveItemPresetKey(playlistId, item) {
  const overrideKey = `${playlistId}:${item.id}`;
  if (playlistLocalVersionOverrides.has(overrideKey)) {
    return playlistLocalVersionOverrides.get(overrideKey);
  }
  return item?.presetKey || '';
}

function syncPlaylistPlayerBar() {
  if (!playlistPlayerBar) return;
  if (!playlistSession.active) {
    playlistPlayerBar.hidden = true;
    return;
  }

  playlistPlayerBar.hidden = false;
  const items = playlistSession.items;
  const idx = playlistSession.currentIndex;
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));

  if (playlistBarName) {
    playlistBarName.textContent = playlistSession.playlistName;
  }
  if (playlistBarPos) {
    playlistBarPos.textContent = items.length ? `${idx + 1} / ${items.length}` : '0 / 0';
  }

  const prevIdx = playlistSession.getPrevPlayableIndex(idx, songsById);
  const nextIdx = playlistSession.getNextPlayableIndex(idx, songsById);
  if (btnPlaylistPrev) btnPlaylistPrev.disabled = playlistSession.isLoading || prevIdx === -1;
  if (btnPlaylistNext) btnPlaylistNext.disabled = playlistSession.isLoading || nextIdx === -1;

  if (chkPlaylistBarAutoplay) {
    chkPlaylistBarAutoplay.checked = Boolean(playlistSession.autoPlay);
  }

  if (playlistBarNext) {
    if (playlistSession.isLoading) {
      playlistBarNext.textContent = 'Lädt nächsten Song…';
    } else if (nextIdx !== -1) {
      const nextItem = items[nextIdx];
      const nextSong = songsById.get(nextItem.songId);
      const nextTitle = nextSong?.title || nextItem.songTitle || 'Song';
      const effKey = getEffectiveItemPresetKey(playlistSession.playlistId, nextItem);
      const opts = nextSong ? getVersionOptionsForSong(nextSong, allUserPrivatePresets) : [];
      const optLabel = opts.find((o) => o.key === effKey)?.presetName || nextItem.presetName || '';
      const suffix = optLabel ? ` (${optLabel})` : '';
      playlistBarNext.textContent = `→ Als Nächstes: ${nextTitle}${suffix}`;
    } else {
      playlistBarNext.textContent = 'Letzter Song der Playlist';
    }
  }
}

async function startPlaylistAt(playlist, index) {
  if (!playlist || !isApproved()) return;
  const autoPlay = getEffectivePlaylistAutoPlay(playlist);
  const started = playlistSession.startAt(playlist, index, { autoPlay });
  if (!started) return;
  syncPlaylistPlayerBar();
  // „▶ Ab hier starten“ starts the first selected song immediately.
  await loadPlaylistIndex(index, { autoPlay: true });
}

async function loadPlaylistIndex(index, { autoPlay = false } = {}) {
  if (!playlistSession.active) return;
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));
  const items = playlistSession.items;
  let targetIdx = index;
  if (targetIdx < 0 || targetIdx >= items.length || !songsById.has(items[targetIdx].songId)) {
    targetIdx = playlistSession.getNextPlayableIndex(targetIdx - 1, songsById);
  }
  if (targetIdx === -1) {
    ui.showToast('Kein abspielbarer Song mehr in dieser Playlist');
    playlistSession.finishTransition(playlistSession._runToken);
    syncPlaylistPlayerBar();
    return;
  }

  const targetItem = items[targetIdx];
  const song = songsById.get(targetItem.songId);
  const presetKey = getEffectiveItemPresetKey(playlistSession.playlistId, targetItem);
  const token = playlistSession.beginTransition(targetIdx);
  syncPlaylistPlayerBar();

  const ok = await loadBandSong(song, { presetKey, autoPlay, fromPlaylist: true });
  const stillCurrent = playlistSession.finishTransition(token);
  if (!stillCurrent) {
    if (ok && engine.isPlaying) engine.pause();
    return;
  }
  syncPlaylistPlayerBar();
}

function renderPlaylistsUi() {
  if (!playlistsListEl) return;

  if (playlistsNotice) {
    if (playlistsErrorText) {
      playlistsNotice.textContent = playlistsErrorText;
      playlistsNotice.hidden = false;
    } else {
      playlistsNotice.hidden = true;
    }
  }

  playlistsListEl.innerHTML = '';
  if (!lastPlaylists.length) {
    if (!playlistsErrorText) {
      const p = document.createElement('p');
      p.className = 'library-empty';
      p.textContent = currentAuth.isAdmin
        ? 'Noch keine Playlists erstellt. Klicke oben rechts auf „+ Neue Playlist“.'
        : 'Noch keine Band-Playlists vom Admin erstellt.';
      playlistsListEl.appendChild(p);
    }
    if (playlistDetailEl) playlistDetailEl.hidden = true;
    return;
  }

  for (const pl of lastPlaylists) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'playlist-select-chip';
    chip.classList.toggle('is-selected', pl.id === selectedPlaylistId);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'playlist-chip-name';
    nameSpan.textContent = pl.name || 'Playlist';

    const count = Array.isArray(pl.items) ? pl.items.length : 0;
    const metaSpan = document.createElement('span');
    metaSpan.className = 'playlist-chip-meta mono';
    metaSpan.textContent = `${count} Songs`;

    chip.append(nameSpan, metaSpan);
    chip.addEventListener('click', () => {
      selectedPlaylistId = selectedPlaylistId === pl.id ? null : pl.id;
      renderPlaylistsUi();
    });
    playlistsListEl.appendChild(chip);
  }

  const selected = lastPlaylists.find((p) => p.id === selectedPlaylistId) || null;
  renderPlaylistDetail(selected);
}

function renderPlaylistDetail(playlist) {
  if (!playlistDetailEl) return;
  if (!playlist) {
    playlistDetailEl.hidden = true;
    return;
  }

  playlistDetailEl.hidden = false;
  const items = Array.isArray(playlist.items) ? playlist.items : [];
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));

  if (playlistDetailTitleEl) {
    playlistDetailTitleEl.textContent = playlist.name || 'Playlist';
  }
  if (playlistDetailCountEl) {
    playlistDetailCountEl.textContent = `${items.length} ${items.length === 1 ? 'Song' : 'Songs'}`;
  }
  if (btnPlaylistRename) btnPlaylistRename.hidden = !currentAuth.isAdmin;
  if (btnPlaylistDelete) btnPlaylistDelete.hidden = !currentAuth.isAdmin;
  if (playlistAddRowEl) playlistAddRowEl.hidden = !currentAuth.isAdmin;

  if (chkPlaylistAutoplay) {
    chkPlaylistAutoplay.checked = getEffectivePlaylistAutoPlay(playlist);
    chkPlaylistAutoplay.disabled = playlistPreloading;
  }
  if (btnPlaylistPreload) {
    const hasPlayable = items.some((it) => songsById.has(it.songId));
    btnPlaylistPreload.disabled = playlistPreloading || !hasPlayable;
  }

  if (playlistItemsListEl) {
    playlistItemsListEl.innerHTML = '';
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'library-empty';
      empty.textContent = currentAuth.isAdmin
        ? 'Noch keine Songs in dieser Playlist. Unten einen Band-Song hinzufügen.'
        : 'Diese Playlist enthält noch keine Songs.';
      playlistItemsListEl.appendChild(empty);
    } else {
      items.forEach((item, idx) => {
        const song = songsById.get(item.songId) || null;
        const row = document.createElement('div');
        row.className = 'playlist-item-row';
        row.classList.toggle('is-missing', !song);

        const posEl = document.createElement('span');
        posEl.className = 'playlist-item-pos mono';
        posEl.textContent = `${idx + 1}.`;
        row.appendChild(posEl);

        if (currentAuth.isAdmin) {
          const moveWrap = document.createElement('div');
          moveWrap.className = 'playlist-item-move';

          const btnUp = document.createElement('button');
          btnUp.type = 'button';
          btnUp.className = 'btn btn-ghost btn-sm';
          btnUp.textContent = '↑';
          btnUp.title = 'Nach oben';
          btnUp.disabled = idx === 0;
          btnUp.addEventListener('click', async () => {
            if (idx <= 0) return;
            const next = [...items];
            [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
            await persistPlaylistItems(playlist.id, next);
          });

          const btnDown = document.createElement('button');
          btnDown.type = 'button';
          btnDown.className = 'btn btn-ghost btn-sm';
          btnDown.textContent = '↓';
          btnDown.title = 'Nach unten';
          btnDown.disabled = idx === items.length - 1;
          btnDown.addEventListener('click', async () => {
            if (idx >= items.length - 1) return;
            const next = [...items];
            [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
            await persistPlaylistItems(playlist.id, next);
          });

          moveWrap.append(btnUp, btnDown);
          row.appendChild(moveWrap);
        }

        const mainWrap = document.createElement('div');
        mainWrap.className = 'playlist-item-main';
        const titleEl = document.createElement('span');
        titleEl.className = 'playlist-item-title';
        titleEl.textContent = song
          ? song.title || 'Unbenannter Song'
          : `${item.songTitle || 'Gelöschter Song'} (nicht verfügbar)`;
        mainWrap.appendChild(titleEl);

        if (song && isSongCached(song.id)) {
          const badge = document.createElement('span');
          badge.className = 'song-cached-badge';
          badge.textContent = '⚡ Lokal';
          badge.title = 'Lokal im Browser gespeichert';
          mainWrap.appendChild(badge);
        }
        row.appendChild(mainWrap);

        const versionSelect = document.createElement('select');
        versionSelect.className = 'select-input playlist-version-select';
        versionSelect.ariaLabel = `Version für ${song?.title || item.songTitle || 'Song'}`;
        versionSelect.disabled = !song;

        const options = getVersionOptionsForSong(song, allUserPrivatePresets);
        for (const optDef of options) {
          const opt = document.createElement('option');
          opt.value = optDef.key;
          opt.textContent = optDef.label;
          versionSelect.appendChild(opt);
        }

        const effectiveKey = getEffectiveItemPresetKey(playlist.id, item);
        if (effectiveKey && !options.some((o) => o.key === effectiveKey)) {
          const fallbackOpt = document.createElement('option');
          fallbackOpt.value = effectiveKey;
          fallbackOpt.textContent = item.presetName
            ? `${item.presetName} (Band-Standard aktiv)`
            : 'Gespeicherte Version (Band-Standard aktiv)';
          versionSelect.appendChild(fallbackOpt);
        }
        versionSelect.value = effectiveKey;

        versionSelect.addEventListener('change', async () => {
          const nextKey = versionSelect.value;
          const nextName = options.find((o) => o.key === nextKey)?.presetName || '';
          if (currentAuth.isAdmin) {
            const next = items.map((it, i) =>
              i === idx ? { ...it, presetKey: nextKey, presetName: nextName } : it
            );
            await persistPlaylistItems(playlist.id, next);
          } else {
            playlistLocalVersionOverrides.set(`${playlist.id}:${item.id}`, nextKey);
            syncPlaylistPlayerBar();
          }
        });
        row.appendChild(versionSelect);

        const btnStart = document.createElement('button');
        btnStart.type = 'button';
        btnStart.className = 'btn btn-primary btn-sm';
        btnStart.textContent = '▶ Ab hier starten';
        btnStart.disabled = !song || playlistPreloading;
        btnStart.addEventListener('click', () => {
          void startPlaylistAt(playlist, idx);
        });
        row.appendChild(btnStart);

        if (currentAuth.isAdmin) {
          const btnRem = document.createElement('button');
          btnRem.type = 'button';
          btnRem.className = 'btn btn-ghost btn-sm';
          btnRem.textContent = '✕';
          btnRem.title = 'Aus Playlist entfernen';
          btnRem.addEventListener('click', async () => {
            const next = items.filter((_, i) => i !== idx);
            await persistPlaylistItems(playlist.id, next);
          });
          row.appendChild(btnRem);
        }

        playlistItemsListEl.appendChild(row);
      });
    }
  }

  if (currentAuth.isAdmin && playlistAddSongSelect) {
    const prevVal = playlistAddSongSelect.value;
    playlistAddSongSelect.innerHTML = '';
    const sortedBand = [...lastBandSongs].sort((a, b) =>
      String(a?.title || '')
        .trim()
        .localeCompare(String(b?.title || '').trim(), 'de', { sensitivity: 'base', numeric: true })
    );
    if (!sortedBand.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Keine Band-Songs vorhanden';
      playlistAddSongSelect.appendChild(opt);
      if (btnPlaylistAddSong) btnPlaylistAddSong.disabled = true;
    } else {
      for (const s of sortedBand) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.title || 'Unbenannter Song';
        playlistAddSongSelect.appendChild(opt);
      }
      if (sortedBand.some((s) => s.id === prevVal)) {
        playlistAddSongSelect.value = prevVal;
      }
      if (btnPlaylistAddSong) btnPlaylistAddSong.disabled = false;
    }
  }
}

async function persistPlaylistItems(playlistId, nextItems) {
  try {
    await libraryService.updatePlaylist(playlistId, { items: nextItems });
  } catch (err) {
    ui.showError(err?.message || 'Playlist konnte nicht gespeichert werden.');
  }
}

function openPlaylistNameDialog({ editPlaylist = null } = {}) {
  if (!currentAuth.isAdmin || !playlistNameDialog) return;
  playlistDialogEditId = editPlaylist?.id || null;
  if (playlistNameDialogTitle) {
    playlistNameDialogTitle.textContent = editPlaylist
      ? 'Playlist umbenennen'
      : 'Neue Playlist erstellen';
  }
  if (playlistNameInput) {
    playlistNameInput.value = editPlaylist?.name || '';
  }
  if (playlistNameError) playlistNameError.hidden = true;
  playlistNameDialog.showModal();
  playlistNameInput?.focus();
}

btnPlaylistNew?.addEventListener('click', () => openPlaylistNameDialog());
btnPlaylistRename?.addEventListener('click', () => {
  const pl = lastPlaylists.find((p) => p.id === selectedPlaylistId);
  if (pl) openPlaylistNameDialog({ editPlaylist: pl });
});
btnClosePlaylistDialog?.addEventListener('click', () => playlistNameDialog?.close());
btnCancelPlaylistDialog?.addEventListener('click', () => playlistNameDialog?.close());

playlistNameForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!currentAuth.isAdmin) return;
  const name = (playlistNameInput?.value || '').trim();
  if (!name) return;
  if (playlistNameError) playlistNameError.hidden = true;
  if (btnSubmitPlaylistDialog) btnSubmitPlaylistDialog.disabled = true;

  try {
    if (playlistDialogEditId) {
      await libraryService.updatePlaylist(playlistDialogEditId, { name });
      ui.showToast(`Playlist umbenannt in „${name}“`);
    } else {
      const newId = await libraryService.createPlaylist({
        name,
        autoPlay: false,
        items: [],
        uid: currentAuth.user?.uid
      });
      selectedPlaylistId = newId;
      ui.showToast(`Playlist „${name}“ erstellt`);
    }
    playlistNameDialog?.close();
  } catch (err) {
    if (playlistNameError) {
      playlistNameError.textContent = err?.message || 'Playlist konnte nicht gespeichert werden.';
      playlistNameError.hidden = false;
    }
  } finally {
    if (btnSubmitPlaylistDialog) btnSubmitPlaylistDialog.disabled = false;
  }
});

btnPlaylistDelete?.addEventListener('click', async () => {
  if (!currentAuth.isAdmin || !selectedPlaylistId) return;
  const pl = lastPlaylists.find((p) => p.id === selectedPlaylistId);
  if (!pl) return;
  if (!window.confirm(`Playlist „${pl.name}“ wirklich löschen?`)) return;
  try {
    await libraryService.deletePlaylist(pl.id);
    if (playlistSession.active && playlistSession.playlistId === pl.id) {
      playlistSession.stop();
      syncPlaylistPlayerBar();
    }
    selectedPlaylistId = null;
    ui.showToast('Playlist gelöscht');
  } catch (err) {
    ui.showError(err?.message || 'Playlist konnte nicht gelöscht werden.');
  }
});

btnPlaylistClose?.addEventListener('click', () => {
  selectedPlaylistId = null;
  renderPlaylistsUi();
});

btnPlaylistAddSong?.addEventListener('click', async () => {
  if (!currentAuth.isAdmin || !selectedPlaylistId) return;
  const pl = lastPlaylists.find((p) => p.id === selectedPlaylistId);
  const songId = playlistAddSongSelect?.value;
  const song = lastBandSongs.find((s) => s.id === songId);
  if (!pl || !song) return;
  const currentItems = Array.isArray(pl.items) ? pl.items : [];
  if (currentItems.length >= 100) {
    ui.showToast('Maximal 100 Einträge pro Playlist erlaubt');
    return;
  }
  const next = [
    ...currentItems,
    {
      id: `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      songId: song.id,
      songTitle: song.title || 'Song',
      presetKey: '',
      presetName: ''
    }
  ];
  await persistPlaylistItems(pl.id, next);
});

chkPlaylistAutoplay?.addEventListener('change', async () => {
  const pl = lastPlaylists.find((p) => p.id === selectedPlaylistId);
  if (!pl) return;
  const nextVal = chkPlaylistAutoplay.checked;
  playlistLocalAutoPlayById.set(pl.id, nextVal);
  if (playlistSession.active && playlistSession.playlistId === pl.id) {
    playlistSession.setAutoPlay(nextVal);
    syncPlaylistPlayerBar();
  }
  if (currentAuth.isAdmin) {
    try {
      await libraryService.updatePlaylist(pl.id, { autoPlay: nextVal });
    } catch (err) {
      ui.showError(err?.message || 'Auto-Play-Einstellung konnte nicht gespeichert werden.');
    }
  }
});

btnPlaylistPreload?.addEventListener('click', async () => {
  const pl = lastPlaylists.find((p) => p.id === selectedPlaylistId);
  if (!pl || playlistPreloading) return;
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));
  const uniqueSongs = [];
  const seen = new Set();
  for (const item of Array.isArray(pl.items) ? pl.items : []) {
    const s = songsById.get(item.songId);
    if (s && !seen.has(s.id) && !isSongCached(s.id)) {
      seen.add(s.id);
      uniqueSongs.push(s);
    }
  }

  if (!uniqueSongs.length) {
    ui.showToast('Alle Songs dieser Playlist sind bereits lokal im Cache');
    return;
  }

  playlistPreloading = true;
  renderPlaylistDetail(pl);
  if (playlistPreloadProgress) {
    playlistPreloadProgress.hidden = false;
    playlistPreloadLabel.textContent = 'Starte Vorladen…';
    playlistPreloadPercent.textContent = '0 %';
    playlistPreloadBar.style.width = '0%';
  }

  try {
    for (let i = 0; i < uniqueSongs.length; i += 1) {
      const s = uniqueSongs[i];
      await libraryService.preloadSongToCache(s, {
        onProgress: ({ current, total }) => {
          if (!playlistPreloadProgress) return;
          const songFrac = total > 0 ? current / total : 1;
          const overallPct = Math.min(100, Math.round(((i + songFrac) / uniqueSongs.length) * 100));
          playlistPreloadLabel.textContent = `Song ${i + 1} / ${uniqueSongs.length}: ${s.title || 'Song'}`;
          playlistPreloadPercent.textContent = `${overallPct} %`;
          playlistPreloadBar.style.width = `${overallPct}%`;
        }
      });
    }
    updateCacheControlUi();
    rerenderSongLists();
    ui.showToast(`${uniqueSongs.length} ${uniqueSongs.length === 1 ? 'Song' : 'Songs'} für Offline/Gig vorgeladen`);
  } catch (err) {
    ui.showError(err?.message || 'Vorladen fehlgeschlagen.');
  } finally {
    playlistPreloading = false;
    if (playlistPreloadProgress) playlistPreloadProgress.hidden = true;
    const latest = lastPlaylists.find((p) => p.id === selectedPlaylistId);
    if (latest) renderPlaylistDetail(latest);
  }
});

btnPlaylistPrev?.addEventListener('click', () => {
  if (!playlistSession.active || playlistSession.isLoading) return;
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));
  const prevIdx = playlistSession.getPrevPlayableIndex(playlistSession.currentIndex, songsById);
  if (prevIdx !== -1) {
    void loadPlaylistIndex(prevIdx, { autoPlay: playlistSession.autoPlay });
  }
});

btnPlaylistNext?.addEventListener('click', () => {
  if (!playlistSession.active || playlistSession.isLoading) return;
  const songsById = new Map(lastBandSongs.map((s) => [s.id, s]));
  const nextIdx = playlistSession.getNextPlayableIndex(playlistSession.currentIndex, songsById);
  if (nextIdx !== -1) {
    void loadPlaylistIndex(nextIdx, { autoPlay: playlistSession.autoPlay });
  }
});

chkPlaylistBarAutoplay?.addEventListener('change', () => {
  if (!playlistSession.active) return;
  const nextVal = chkPlaylistBarAutoplay.checked;
  playlistSession.setAutoPlay(nextVal);
  if (playlistSession.playlistId) {
    playlistLocalAutoPlayById.set(playlistSession.playlistId, nextVal);
  }
  syncPlaylistPlayerBar();
  if (selectedPlaylistId === playlistSession.playlistId) {
    const latest = lastPlaylists.find((p) => p.id === selectedPlaylistId);
    if (latest) renderPlaylistDetail(latest);
  }
});

btnPlaylistExit?.addEventListener('click', () => {
  playlistSession.stop();
  syncPlaylistPlayerBar();
  ui.showToast('Playlist-Modus beendet');
});
