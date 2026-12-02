import { AudioEngine } from './audio-engine.js';
import { generateDemoStems } from './demo-generator.js';
import { UIController } from './ui.js';
import { WaveformView } from './waveform.js';

const engine = new AudioEngine();
const waveformCanvas = document.getElementById('waveform-canvas');
const waveform = new WaveformView(waveformCanvas, {
  onSeek: (seconds) => engine.seek(seconds)
});
const ui = new UIController(engine, waveform);

// --- Engine Event Wiring ---
engine.addEventListener('tracksloaded', (e) => {
  ui.renderLoadedSong();
  if (e.detail?.restoredMix) {
    ui.showToast('Gespeicherter Mix wiederhergestellt');
  }
});

engine.addEventListener('statechange', () => {
  if (engine.tracks.length) {
    ui.syncAllState();
  }
});

engine.addEventListener('ended', () => {
  ui.syncAllState();
});

// --- File Loading & Drag-and-Drop ---
const fileInput = document.getElementById('file-input');
const dropzone = document.getElementById('dropzone');
const loadView = document.getElementById('load-view');

async function handleFileList(files) {
  if (!files || !files.length) return;
  ui.hideError();
  try {
    ui.showLoading('Dekodiere Audio-Stems…', 0, files.length);
    await engine.decodeFiles(files, ({ current, total, label }) => {
      ui.showLoading(`Dekodiere: ${label}`, current, total);
    });
  } catch (err) {
    ui.showError(err.message || 'Unbekannter Fehler beim Laden der Dateien.');
  } finally {
    ui.hideLoading();
    fileInput.value = '';
  }
}

document.getElementById('btn-pick-files').addEventListener('click', () => {
  fileInput.click();
});

fileInput.addEventListener('change', () => {
  handleFileList(fileInput.files);
});

dropzone.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dropzone.classList.add('is-dragover');
});

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('is-dragover');
});

dropzone.addEventListener('dragleave', (e) => {
  if (!dropzone.contains(e.relatedTarget)) {
    dropzone.classList.remove('is-dragover');
  }
});

dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('is-dragover');
  if (e.dataTransfer?.files?.length) {
    handleFileList(e.dataTransfer.files);
  }
});

// Prevent browser from opening dropped audio files outside the dropzone
window.addEventListener('dragover', (e) => {
  e.preventDefault();
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('is-dragover');
  if (!loadView.hidden && e.dataTransfer?.files?.length && e.target !== dropzone) {
    handleFileList(e.dataTransfer.files);
  }
});

// --- Demo Stems Generator ---
document.getElementById('btn-load-demo').addEventListener('click', async () => {
  ui.hideError();
  try {
    ui.showLoading('Erzeuge Demo-Stems (120 BPM)…', 1, 1);
    const ctx = await engine.ensureContext();
    const demo = generateDemoStems(ctx);
    engine.loadTracks(demo.tracks, { title: demo.title, manifestUrl: null });
    ui.showToast('Demo-Stems geladen');
  } catch (err) {
    ui.showError(err.message || 'Demo-Stems konnten nicht erzeugt werden.');
  } finally {
    ui.hideLoading();
  }
});

// --- Transport & Header Controls ---
document.getElementById('btn-play-pause').addEventListener('click', () => {
  if (engine.isPlaying) {
    engine.pause();
  } else {
    engine.play();
  }
});

document.getElementById('btn-stop').addEventListener('click', () => {
  engine.stop();
});

document.getElementById('btn-loop-a').addEventListener('click', () => {
  engine.setLoopA();
});

document.getElementById('btn-loop-b').addEventListener('click', () => {
  const ok = engine.setLoopB();
  if (!ok) {
    ui.showToast('Punkt B muss mindestens 0,1 s hinter Punkt A liegen');
  }
});

document.getElementById('btn-loop-toggle').addEventListener('click', () => {
  const ok = engine.toggleLoop();
  if (!ok) {
    ui.showToast('Bitte zuerst Punkt A und Punkt B setzen');
  }
});

document.getElementById('btn-loop-clear').addEventListener('click', () => {
  engine.clearLoop();
});

document.getElementById('btn-click-l-band-r').addEventListener('click', () => {
  engine.setClickLBandR(!engine.clickLBandR);
});

document.getElementById('btn-reset-mix').addEventListener('click', () => {
  engine.resetMix();
  ui.showToast('Mix zurückgesetzt');
});

document.getElementById('btn-dismiss-error').addEventListener('click', () => {
  ui.hideError();
});

document.getElementById('btn-reset').addEventListener('click', async () => {
  await engine.reset();
  ui.clearToDropzone();
  ui.hideError();
  clearManifestQueryParam();
  ui.showToast('Player zurückgesetzt');
});

document.getElementById('btn-share-link').addEventListener('click', async () => {
  if (!engine.manifestUrl) return;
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

// --- URL & JSON Manifest Dialog ---
const urlDialog = document.getElementById('url-dialog');
const tabManifest = document.getElementById('tab-manifest');
const tabUrls = document.getElementById('tab-urls');
const panelManifest = document.getElementById('panel-manifest');
const panelUrls = document.getElementById('panel-urls');
const manifestUrlInput = document.getElementById('manifest-url-input');
const urlsTitleInput = document.getElementById('urls-title-input');
const urlsTextarea = document.getElementById('urls-textarea');
const urlDialogError = document.getElementById('url-dialog-error');
let activeUrlTab = 'manifest';

function switchUrlTab(mode) {
  activeUrlTab = mode;
  const isManifest = mode === 'manifest';
  tabManifest.classList.toggle('is-active', isManifest);
  tabUrls.classList.toggle('is-active', !isManifest);
  tabManifest.setAttribute('aria-selected', String(isManifest));
  tabUrls.setAttribute('aria-selected', String(!isManifest));
  panelManifest.hidden = !isManifest;
  panelUrls.hidden = isManifest;
  urlDialogError.hidden = true;
}

function openUrlDialog() {
  urlDialogError.hidden = true;
  urlDialog.showModal();
}

tabManifest.addEventListener('click', () => switchUrlTab('manifest'));
tabUrls.addEventListener('click', () => switchUrlTab('urls'));
document.getElementById('btn-open-url-dialog').addEventListener('click', openUrlDialog);
document.getElementById('btn-load-url-start').addEventListener('click', openUrlDialog);
document.getElementById('btn-close-url-dialog').addEventListener('click', () => urlDialog.close());
document.getElementById('btn-cancel-url-dialog').addEventListener('click', () => urlDialog.close());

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

document.getElementById('url-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  urlDialogError.hidden = true;

  try {
    if (activeUrlTab === 'manifest') {
      const rawUrl = manifestUrlInput.value.trim();
      if (!rawUrl) {
        throw new Error('Bitte eine gültige Manifest-URL eingeben.');
      }
      const validated = new URL(rawUrl).href;
      urlDialog.close();
      await loadFromManifestUrl(validated);
    } else {
      const entries = parseManualUrlLines(urlsTextarea.value);
      if (!entries.length) {
        throw new Error('Bitte mindestens eine Stem-URL eingeben.');
      }
      for (const entry of entries) {
        entry.url = new URL(entry.url).href;
      }
      urlDialog.close();
      ui.showLoading('Lade Online-Stems…', 0, entries.length);
      await engine.fetchAndDecodeUrls(entries, {
        title: urlsTitleInput.value.trim() || undefined,
        manifestUrl: null,
        onProgress: ({ current, total, label }) => {
          ui.showLoading(`Lade: ${label}`, current, total);
        }
      });
      clearManifestQueryParam();
    }
  } catch (err) {
    if (urlDialog.open) {
      urlDialogError.textContent = err.message || 'Ungültige Eingabe.';
      urlDialogError.hidden = false;
    } else {
      ui.showError(err.message || 'Fehler beim Laden der URLs.');
    }
  } finally {
    ui.hideLoading();
  }
});

// --- Keyboard Shortcuts ---
document.addEventListener('keydown', (e) => {
  if (urlDialog.open || !engine.tracks.length) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    // Allow Space/Arrow keys on range sliders only when focused on slider, except Space should still work?
    // Keep ArrowLeft/ArrowRight working natively on range inputs when focused!
    if (tag === 'INPUT' && document.activeElement.type === 'range' && e.code !== 'Space') {
      return;
    }
    if (tag !== 'INPUT' || document.activeElement.type !== 'range') {
      return;
    }
  }

  switch (e.code) {
    case 'Space':
      e.preventDefault();
      if (engine.isPlaying) engine.pause();
      else engine.play();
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
    case 'KeyC':
      e.preventDefault();
      engine.setClickLBandR(!engine.clickLBandR);
      break;
    default:
      break;
  }
});

// --- Auto-Load Share Link (?manifest=...) ---
(async () => {
  const params = new URLSearchParams(window.location.search);
  const manifestParam = params.get('manifest');
  if (!manifestParam) return;
  try {
    const validated = new URL(manifestParam).href;
    manifestUrlInput.value = validated;
    await loadFromManifestUrl(validated);
  } catch (err) {
    ui.showError(err.message || 'Share-Manifest konnte nicht geladen werden.');
  } finally {
    ui.hideLoading();
  }
})();
