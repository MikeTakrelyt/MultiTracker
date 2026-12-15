import {
  buildLyricTimeline,
  computeVariableScrollTranslateY,
  getChordPrompterState,
  getLyricScrollPosition,
  isNoChord,
  normalizeAiLyricTimeline,
  transposeChord
} from './chords.js?v=20261215f';

const FIT_MIXER_STORAGE_KEY = 'multitracker:fit-mixer';

export function formatTime(seconds, withTenths = true) {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const base = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  if (!withTenths) return base;
  const tenths = Math.floor((safe % 1) * 10);
  return `${base}.${tenths}`;
}

export function formatDb(linear) {
  if (!Number.isFinite(linear) || linear <= 0.001) return '-∞ dB';
  const db = 20 * Math.log10(linear);
  const sign = db >= 0 ? '+' : '';
  return `${sign}${db.toFixed(1)} dB`;
}

/**
 * Maps linear peak amplitude (0..1+) onto a logarithmic dBFS meter percentage (0..100).
 * @param {number} linear
 * @param {number} [minDb]
 * @returns {number}
 */
export function linearToMeterPercent(linear, minDb = -48) {
  if (!Number.isFinite(linear) || linear <= 0) return 0;
  const db = 20 * Math.log10(linear);
  if (db <= minDb) return 0;
  if (db >= 0) return 100;
  return Math.round(((db - minDb) / -minDb) * 100);
}

export function formatPan(pan) {
  if (Math.abs(pan) < 0.02) return 'C';
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `L${pct}` : `R${pct}`;
}

/**
 * Syncs CSS slider progress custom properties and accessibility valuetext.
 * @param {HTMLInputElement} input
 * @param {string} valueText
 * @param {boolean} [isBoosted]
 */
export function syncRangeInput(input, valueText, isBoosted = false) {
  input.style.setProperty('--attr-min', input.min || '0');
  input.style.setProperty('--attr-max', input.max || '100');
  input.style.setProperty('--control-value', input.value);
  input.setAttribute('aria-valuetext', valueText);
  input.classList.toggle('is-boosted', Boolean(isBoosted));
}

/**
 * Manages DOM rendering, channel strip bindings, dialog behavior, and 60fps meter updates.
 */
export class UIController {
  /**
   * @param {import('./audio-engine.js').AudioEngine} engine
   * @param {import('./waveform.js').WaveformView} waveform
   */
  constructor(engine, waveform) {
    this.engine = engine;
    this.waveform = waveform;
    this.isAdmin = false;
    this.privatePresets = [];
    this.chordsVisible = true;
    this.openWaveformTrackIds = new Set();
    this.trackRefs = new Map();
    this._rafId = null;
    this._lastAutoClickVisual = null;
    this._lyricTimelineSig = '';
    this._lyricTimeline = [];
    this._stageLyricCenters = [];
    this._stageLyricViewportSize = '';
    this._lastActiveLyricIdx = -1;

    this.els = {
      loadView: document.getElementById('load-view'),
      playerView: document.getElementById('player-view'),
      playerTopbarActions: document.getElementById('player-topbar-actions'),
      songBadge: document.getElementById('song-title-badge'),
      btnBackToLibrary: document.getElementById('btn-back-to-library'),
      btnClickMode: document.getElementById('btn-click-l-band-r'),
      btnNormalize: document.getElementById('btn-normalize'),
      btnNormalizeLabel: document.getElementById('btn-normalize-label'),
      btnClickBoost: document.getElementById('btn-click-boost'),
      btnClickBoostLabel: document.getElementById('btn-click-boost-label'),
      btnShareLink: document.getElementById('btn-share-link'),
      btnReset: document.getElementById('btn-reset'),

      loadingBanner: document.getElementById('loading-banner'),
      loadingLabel: document.getElementById('loading-label'),
      loadingPercent: document.getElementById('loading-percent'),
      loadingBar: document.getElementById('loading-bar'),
      errorBanner: document.getElementById('error-banner'),
      errorMessage: document.getElementById('error-message'),

      btnPlayPause: document.getElementById('btn-play-pause'),
      playIcon: document.getElementById('play-icon'),
      playLabel: document.getElementById('play-label'),
      transportLyrics: document.getElementById('transport-lyrics'),
      transportLyricsRoll: document.getElementById('transport-lyrics-roll'),
      timeCurrent: document.getElementById('time-current'),
      timeDuration: document.getElementById('time-duration'),

      btnLoopA: document.getElementById('btn-loop-a'),
      btnLoopB: document.getElementById('btn-loop-b'),
      loopATime: document.getElementById('loop-a-time'),
      loopBTime: document.getElementById('loop-b-time'),
      btnLoopToggle: document.getElementById('btn-loop-toggle'),

      bpmValue: document.getElementById('bpm-value'),
      bpmSource: document.getElementById('bpm-source'),
      btnBpmHalf: document.getElementById('btn-bpm-half'),
      btnBpmDouble: document.getElementById('btn-bpm-double'),
      btnSaveBandBpm: document.getElementById('btn-save-band-bpm'),

      presetSelect: document.getElementById('preset-select'),
      btnSaveBandPreset: document.getElementById('btn-save-band-preset'),
      btnDeletePreset: document.getElementById('btn-delete-preset'),
      btnFitMixer: document.getElementById('btn-fit-mixer'),

      markersChips: document.getElementById('markers-chips'),
      btnLoopSection: document.getElementById('btn-loop-section'),
      btnMoveMarkerHere: document.getElementById('btn-move-marker-here'),
      btnDeleteMarker: document.getElementById('btn-delete-marker'),
      btnSaveBandMarkers: document.getElementById('btn-save-band-markers'),

      btnClickAutoToggle: document.getElementById('btn-click-auto-toggle'),
      clickAutoToggleLabel: document.getElementById('click-auto-toggle-label'),
      clickAutoLiveStatus: document.getElementById('click-auto-live-status'),
      btnMoveClickCueHere: document.getElementById('btn-move-click-cue-here'),
      btnDeleteClickCue: document.getElementById('btn-delete-click-cue'),
      clickCuesChips: document.getElementById('click-cues-chips'),

      chordPrompter: document.getElementById('chord-prompter'),
      chordCurrentSymbol: document.getElementById('chord-current-symbol'),
      chordProgressFill: document.getElementById('chord-progress-fill'),
      chordNext1: document.getElementById('chord-next-1'),
      chordNext2: document.getElementById('chord-next-2'),
      btnChordTransReset: document.getElementById('btn-chord-trans-reset'),
      btnChordEdit: document.getElementById('btn-chord-edit'),
      btnChordEditorToolbar: document.getElementById('btn-chord-editor-toolbar'),
      btnSongStemsToolbar: document.getElementById('btn-song-stems-toolbar'),
      btnRecorderToggle: document.getElementById('btn-recorder-toggle'),
      btnToggleChords: document.getElementById('btn-toggle-chords'),

      chordStageDialog: document.getElementById('chord-stage-dialog'),
      stageSongTitle: document.getElementById('stage-song-title'),
      stageSectionBadge: document.getElementById('stage-section-badge'),
      stageChordCurrent: document.getElementById('stage-chord-current'),
      stageChordProgressFill: document.getElementById('stage-chord-progress-fill'),
      stageLyrics: document.getElementById('stage-lyrics'),
      stageLyricsRoll: document.getElementById('stage-lyrics-roll'),
      stageChordNext1: document.getElementById('stage-chord-next-1'),
      stageChordNext2: document.getElementById('stage-chord-next-2'),
      btnStagePlay: document.getElementById('btn-stage-play'),
      btnStageTransReset: document.getElementById('btn-stage-trans-reset'),

      mixerTracks: document.getElementById('mixer-tracks'),
      masterFader: document.getElementById('master-fader'),
      masterVolPct: document.getElementById('master-vol-pct'),
      masterVolDb: document.getElementById('master-vol-db'),
      masterMeterL: document.getElementById('master-meter-l'),
      masterHoldL: document.getElementById('master-hold-l'),
      masterClipL: document.getElementById('master-clip-l'),
      masterMeterR: document.getElementById('master-meter-r'),
      masterHoldR: document.getElementById('master-hold-r'),
      masterClipR: document.getElementById('master-clip-r'),
      masterRoutingBadge: document.getElementById('master-routing-badge'),
      masterNormalizeBox: document.getElementById('master-normalize-box'),
      btnNormModeLufs: document.getElementById('btn-norm-mode-lufs'),
      btnNormModePeak: document.getElementById('btn-norm-mode-peak'),
      btnNormTargetDown: document.getElementById('btn-norm-target-down'),
      btnNormTargetUp: document.getElementById('btn-norm-target-up'),
      normTargetValue: document.getElementById('norm-target-value'),
      normStatusReadout: document.getElementById('norm-status-readout'),

      toastRegion: document.getElementById('toast-region')
    };

    let initialFit = true;
    try {
      const stored = window.localStorage.getItem(FIT_MIXER_STORAGE_KEY);
      if (stored === '0' || stored === 'false') {
        initialFit = false;
      }
    } catch {
      // Ignore storage read errors.
    }
    this.setFitMixer(initialFit, { persist: false });

    this._setupDialogLightDismissFallback();
    this._bindMasterControls();
  }

  setFitMixer(enabled, { persist = true } = {}) {
    this.fitMixerToScreen = Boolean(enabled);
    if (this.els.mixerTracks) {
      this.els.mixerTracks.classList.toggle('is-fit-screen', this.fitMixerToScreen);
    }
    if (this.els.btnFitMixer) {
      this.els.btnFitMixer.setAttribute('aria-pressed', String(this.fitMixerToScreen));
    }
    if (persist) {
      try {
        window.localStorage.setItem(FIT_MIXER_STORAGE_KEY, this.fitMixerToScreen ? '1' : '0');
      } catch {
        // Ignore storage write errors.
      }
    }
    return this.fitMixerToScreen;
  }

  _setupDialogLightDismissFallback() {
    if ('closedBy' in HTMLDialogElement.prototype) return;

    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    for (const dialog of document.querySelectorAll('dialog.modal-dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) {
          dialog.close();
        }
        pressedOutside = false;
      });
    }
  }

  _bindMasterControls() {
    const { masterFader, masterClipL, masterClipR } = this.els;

    const onMasterInput = () => {
      const pct = Number(masterFader.value);
      const linear = pct / 100;
      this.engine.setMasterVolume(linear);
      this._updateMasterReadout(linear);
    };

    masterFader.addEventListener('input', onMasterInput);
    masterFader.addEventListener('dblclick', () => {
      masterFader.value = '100';
      onMasterInput();
    });

    const clearClip = () => this.engine.clearClipIndicators();
    masterClipL.addEventListener('click', clearClip);
    masterClipR.addEventListener('click', clearClip);
  }

  _updateMasterReadout(linear) {
    const pct = Math.round(linear * 100);
    const dbText = formatDb(linear);
    this.els.masterFader.value = String(pct);
    syncRangeInput(this.els.masterFader, `${pct} Prozent (${dbText})`, pct > 100);
    this.els.masterVolPct.textContent = `${pct} %`;
    this.els.masterVolPct.classList.toggle('is-boosted', pct > 100);
    this.els.masterVolDb.textContent = dbText;
  }

  showLoading(label, current = 0, total = 1) {
    const pct = total > 0 ? Math.round((current / total) * 100) : 0;
    this.els.loadingLabel.textContent = label;
    this.els.loadingPercent.textContent = `${pct} %`;
    this.els.loadingBar.style.width = `${pct}%`;
    this.els.loadingBanner.hidden = false;
  }

  hideLoading() {
    this.els.loadingBanner.hidden = true;
  }

  showError(message) {
    this.els.errorMessage.textContent = message;
    this.els.errorBanner.hidden = false;
  }

  hideError() {
    this.els.errorBanner.hidden = true;
    this.els.errorMessage.textContent = '';
  }

  showToast(message) {
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    this.els.toastRegion.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, 3000);
  }

  renderLoadedSong() {
    this.hideError();
    this.els.loadView.hidden = true;
    this.els.playerView.hidden = false;
    this.els.playerTopbarActions.hidden = false;

    this.els.songBadge.textContent = this.engine.songTitle;
    this.els.songBadge.hidden = false;
    this.els.btnBackToLibrary.hidden = false;
    this.els.btnClickMode.disabled = false;
    if (this.els.btnNormalize) this.els.btnNormalize.disabled = false;
    if (this.els.btnClickBoost) this.els.btnClickBoost.disabled = false;
    this.els.btnReset.disabled = false;
    this.els.btnShareLink.hidden = !this.engine.manifestUrl;

    this.els.timeDuration.textContent = formatTime(this.engine.duration);
    this.chordsVisible = true;
    this.openWaveformTrackIds.clear();
    this._buildChannelStrips();
    this.syncAllState();
    this.waveform.setBuffers(this.engine.tracks, this.engine.duration);
    this._startMeterLoop();
  }

  setChordsVisible(visible) {
    this.chordsVisible = Boolean(visible);
    this._syncChordPrompter(this.engine.getCurrentTime());
  }

  toggleTrackWaveform(trackId) {
    if (!trackId) return;
    if (this.openWaveformTrackIds.has(trackId)) {
      this.openWaveformTrackIds.delete(trackId);
    } else {
      this.openWaveformTrackIds.add(trackId);
    }
    this.waveform.setOpenTrackIds(this.openWaveformTrackIds);
    const refs = this.trackRefs.get(trackId);
    if (refs?.btnWf) {
      refs.btnWf.setAttribute('aria-pressed', String(this.openWaveformTrackIds.has(trackId)));
    }
  }

  closeTrackWaveform(trackId) {
    if (!trackId || !this.openWaveformTrackIds.has(trackId)) return;
    this.openWaveformTrackIds.delete(trackId);
    this.waveform.setOpenTrackIds(this.openWaveformTrackIds);
    const refs = this.trackRefs.get(trackId);
    if (refs?.btnWf) {
      refs.btnWf.setAttribute('aria-pressed', 'false');
    }
  }

  _buildChannelStrips() {
    this.els.mixerTracks.innerHTML = '';
    this.trackRefs.clear();

    for (const track of this.engine.tracks) {
      const strip = document.createElement('article');
      strip.className = 'channel-strip';
      strip.dataset.trackId = track.id;

      const faderId = `fader-${track.id}`;
      const panId = `pan-${track.id}`;

      strip.innerHTML = `
        <div class="strip-header">
          <div class="strip-top-row">
            <span class="track-badge mono">CH ${String(track.index + 1).padStart(2, '0')}</span>
            <div class="strip-top-actions">
              <button type="button" class="btn-wf" aria-pressed="false" title="Spur-Waveform unter der Haupt-Waveform ein-/ausblenden" aria-label="Waveform für ${this._escapeAttr(track.name)} anzeigen">
                <svg width="13" height="11" viewBox="0 0 13 11" fill="none" aria-hidden="true">
                  <rect x="0.5" y="4" width="1.6" height="3" rx="0.8" fill="currentColor"/>
                  <rect x="3.1" y="1.5" width="1.6" height="8" rx="0.8" fill="currentColor"/>
                  <rect x="5.7" y="0.5" width="1.6" height="10" rx="0.8" fill="currentColor"/>
                  <rect x="8.3" y="2.5" width="1.6" height="6" rx="0.8" fill="currentColor"/>
                  <rect x="10.9" y="4" width="1.6" height="3" rx="0.8" fill="currentColor"/>
                </svg>
              </button>
              <button type="button" class="btn-clk" aria-pressed="false" title="Diese Spur als Click/Cue markieren">CLK</button>
            </div>
          </div>
          <span class="track-name" title="${this._escapeAttr(track.name)}"></span>
        </div>

        <div class="strip-ms-row">
          <button type="button" class="btn-ms btn-mute" aria-pressed="false" title="Spur stummschalten (Mute)">M</button>
          <button type="button" class="btn-ms btn-solo" aria-pressed="false" title="Spur solo schalten (Solo)">S</button>
        </div>

        <div class="strip-pan">
          <div class="pan-header">
            <label for="${panId}">Pan</label>
            <span class="pan-value mono">C</span>
          </div>
          <input type="range" id="${panId}" class="pan-input" min="-100" max="100" step="1" value="0" aria-label="Stereo-Panning für ${this._escapeAttr(track.name)}">
        </div>

        <div class="strip-fader-meter">
          <div class="fader-column">
            <div class="fader-scale" aria-hidden="true">
              <span class="scale-unity">100%</span>
              <span>50%</span>
              <span>0%</span>
            </div>
            <div class="fader-wrap">
              <input type="range" id="${faderId}" class="fader-input" min="0" max="100" step="1" value="100" aria-label="Lautstärke für ${this._escapeAttr(track.name)}">
            </div>
          </div>

          <div class="meter-col" aria-label="Peak-Meter">
            <button type="button" class="clip-led" title="Clipping-Anzeige – klicken zum Zurücksetzen" aria-label="Clip-LED zurücksetzen">CLIP</button>
            <div class="meter-bar">
              <div class="meter-fill"></div>
              <div class="meter-hold"></div>
            </div>
          </div>
        </div>

        <div class="strip-readouts">
          <span class="readout-pct mono">100 %</span>
          <span class="readout-db mono">0.0 dB</span>
        </div>

        <div class="strip-offset" title="Timing-Versatz (− ms = Spur früher, + ms = später; Shift = 1 ms, Doppelklick = 0 ms)">
          <button type="button" class="btn-offset-step btn-offset-minus" aria-label="Spur früher">−</button>
          <span class="offset-value mono">0ms</span>
          <button type="button" class="btn-offset-step btn-offset-plus" aria-label="Spur später">+</button>
        </div>
      `;

      strip.querySelector('.track-name').textContent = track.name;

      const btnWf = strip.querySelector('.btn-wf');
      const btnClk = strip.querySelector('.btn-clk');
      const btnMute = strip.querySelector('.btn-mute');
      const btnSolo = strip.querySelector('.btn-solo');
      const panInput = strip.querySelector('.pan-input');
      const panValue = strip.querySelector('.pan-value');
      const faderInput = strip.querySelector('.fader-input');
      const clipLed = strip.querySelector('.clip-led');
      const meterFill = strip.querySelector('.meter-fill');
      const meterHold = strip.querySelector('.meter-hold');
      const readoutPct = strip.querySelector('.readout-pct');
      const readoutDb = strip.querySelector('.readout-db');
      const offsetWrap = strip.querySelector('.strip-offset');
      const offsetValue = strip.querySelector('.offset-value');
      const btnOffsetMinus = strip.querySelector('.btn-offset-minus');
      const btnOffsetPlus = strip.querySelector('.btn-offset-plus');

      btnWf.addEventListener('click', () => this.toggleTrackWaveform(track.id));
      btnClk.addEventListener('click', () => this.engine.toggleClickTrack(track.id));
      btnMute.addEventListener('click', () => this.engine.toggleMute(track.id));
      btnSolo.addEventListener('click', () => this.engine.toggleSolo(track.id));
      clipLed.addEventListener('click', () => this.engine.clearClipIndicators());
      btnOffsetMinus.addEventListener('click', (e) => {
        const step = e.shiftKey ? 1 : 5;
        this.engine.setTrackOffsetMs(track.id, (track.offsetMs || 0) - step);
      });
      btnOffsetPlus.addEventListener('click', (e) => {
        const step = e.shiftKey ? 1 : 5;
        this.engine.setTrackOffsetMs(track.id, (track.offsetMs || 0) + step);
      });
      offsetValue.addEventListener('dblclick', () => {
        this.engine.setTrackOffsetMs(track.id, 0);
      });

      const onVolInput = () => {
        const pct = Number(faderInput.value);
        const linear = pct / 100;
        this.engine.setTrackVolume(track.id, linear);
        const dbText = formatDb(linear);
        syncRangeInput(faderInput, `${pct} Prozent (${dbText})`, false);
        readoutPct.textContent = `${pct} %`;
        readoutPct.classList.remove('is-boosted');
        readoutDb.textContent = dbText;
      };

      faderInput.addEventListener('input', onVolInput);
      faderInput.addEventListener('dblclick', () => {
        faderInput.value = '100';
        onVolInput();
      });

      const onPanInput = () => {
        const val = Number(panInput.value) / 100;
        this.engine.setTrackPan(track.id, val);
        const panText = formatPan(val);
        syncRangeInput(panInput, panText);
        panValue.textContent = panText;
      };

      panInput.addEventListener('input', onPanInput);
      panInput.addEventListener('dblclick', () => {
        if (this.engine.clickLBandR) return;
        panInput.value = '0';
        onPanInput();
      });

      this.els.mixerTracks.appendChild(strip);
      this.trackRefs.set(track.id, {
        strip,
        btnWf,
        btnClk,
        btnMute,
        btnSolo,
        panInput,
        panValue,
        faderInput,
        clipLed,
        meterFill,
        meterHold,
        readoutPct,
        readoutDb,
        offsetWrap,
        offsetValue,
        btnOffsetMinus,
        btnOffsetPlus
      });
    }
  }

  _escapeAttr(str) {
    return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }

  /**
   * Synchronizes all transport, routing, and per-channel UI controls with engine state.
   */
  syncAllState() {
    // Transport
    this.els.btnPlayPause.classList.toggle('is-playing', this.engine.isPlaying);
    this.els.playIcon.textContent = this.engine.isPlaying ? '⏸' : '▶';
    this.els.playLabel.textContent = this.engine.isPlaying ? 'Pause' : 'Play';

    // Click L / Band R, Normalize & Click Boost
    const splitOn = this.engine.clickLBandR;
    this.els.btnClickMode.setAttribute('aria-pressed', String(splitOn));
    this.els.masterRoutingBadge.textContent = splitOn ? 'Click L / Band R' : 'Stereo Normal';
    this.els.masterRoutingBadge.classList.toggle('is-split', splitOn);
    this._syncNormalizeUi();

    // Loop controls
    this.els.loopATime.textContent =
      this.engine.loopA !== null ? formatTime(this.engine.loopA, false) : '--:--';
    this.els.loopBTime.textContent =
      this.engine.loopB !== null ? formatTime(this.engine.loopB, false) : '--:--';
    this.els.btnLoopA.classList.toggle('is-set', this.engine.loopA !== null);
    this.els.btnLoopB.classList.toggle('is-set', this.engine.loopB !== null);
    this.els.btnLoopToggle.setAttribute('aria-pressed', String(this.engine.loopEnabled));

    this.waveform.setLoop(this.engine.loopA, this.engine.loopB, this.engine.loopEnabled);

    // Song structure markers & section selection
    const selectedSection = this.engine.getSelectedSection();
    this.waveform.setMarkers(this.engine.markers, selectedSection);
    this._renderMarkerChips(selectedSection);

    const hasSelection = Boolean(selectedSection);
    const isSectionLooped = this.engine.isSectionLooped(selectedSection);
    this.els.btnLoopSection.disabled = !hasSelection;
    this.els.btnMoveMarkerHere.disabled = !this.engine.selectedMarkerId;
    this.els.btnDeleteMarker.disabled = !this.engine.selectedMarkerId;
    this.els.btnLoopSection.setAttribute('aria-pressed', String(isSectionLooped));
    this.els.btnLoopSection.textContent = hasSelection
      ? isSectionLooped
        ? `↻ Loop aktiv: ${selectedSection.label}`
        : `↻ „${selectedSection.label}“ loopen`
      : '↻ Teil loopen';
    this.els.btnSaveBandMarkers.hidden = !(this.isAdmin && Boolean(this.engine.bandSongId));

    // Automatic Click-On / Click-Off cues
    const clickAutoOn = Boolean(this.engine.clickAutoEnabled);
    this.els.btnClickAutoToggle.setAttribute('aria-pressed', String(clickAutoOn));
    this.els.clickAutoToggleLabel.textContent = clickAutoOn ? 'AN' : 'AUS';
    this.els.btnMoveClickCueHere.disabled = !this.engine.selectedClickCueId;
    this.els.btnDeleteClickCue.disabled = !this.engine.selectedClickCueId;
    this.waveform.setClickAutomation(
      this.engine.clickCues,
      this.engine.getClickOffIntervals(),
      clickAutoOn
    );
    this._renderClickCueChips();

    // BPM readout & controls
    const hasBpm = typeof this.engine.bpm === 'number' && this.engine.bpm > 0;
    this.els.bpmValue.textContent = hasBpm ? String(this.engine.bpm) : '--';
    this.els.bpmSource.textContent = this.engine.bpmSource || '';
    this.els.bpmSource.hidden = !hasBpm || !this.engine.bpmSource;
    this.els.btnBpmHalf.disabled = !hasBpm;
    this.els.btnBpmDouble.disabled = !hasBpm;
    const bpmDiffersFromBand =
      hasBpm &&
      (this.engine.bandSongBpm === null || Math.abs(this.engine.bpm - this.engine.bandSongBpm) > 0.05);
    this.els.btnSaveBandBpm.hidden = !(this.isAdmin && Boolean(this.engine.bandSongId) && bpmDiffersFromBand);

    // Band & Private Mix Presets
    this.els.btnSaveBandPreset.hidden = !(this.isAdmin && Boolean(this.engine.bandSongId));
    this._renderPresetSelect();

    // Master fader
    this._updateMasterReadout(this.engine.masterVolume);

    // Tracks
    for (const track of this.engine.tracks) {
      const refs = this.trackRefs.get(track.id);
      if (!refs) continue;

      const audible = this.engine.isTrackAudible(track);
      refs.strip.classList.toggle('is-dimmed', !audible);
      refs.strip.classList.toggle('is-click-track', track.isClick);

      refs.btnWf.setAttribute('aria-pressed', String(this.openWaveformTrackIds.has(track.id)));
      refs.btnClk.setAttribute('aria-pressed', String(track.isClick));
      refs.btnMute.setAttribute('aria-pressed', String(track.mute));
      refs.btnSolo.setAttribute('aria-pressed', String(track.solo));

      const volPct = Math.round(track.volume * 100);
      const dbText = formatDb(track.volume);
      refs.faderInput.value = String(volPct);
      syncRangeInput(refs.faderInput, `${volPct} Prozent (${dbText})`, false);
      refs.readoutPct.textContent = `${volPct} %`;
      refs.readoutPct.classList.remove('is-boosted');
      refs.readoutDb.textContent = dbText;

      const ms = Math.round(Number(track.offsetMs) || 0);
      if (refs.offsetValue && refs.offsetWrap) {
        refs.offsetValue.textContent = ms > 0 ? `+${ms}ms` : `${ms}ms`;
        refs.offsetWrap.classList.toggle('is-shifted', ms !== 0);
      }

      const effectivePan = this.engine.getEffectivePan(track);
      const panPct = Math.round(effectivePan * 100);
      refs.panInput.value = String(panPct);
      refs.panInput.disabled = splitOn;

      if (splitOn) {
        const routeLabel = track.isClick ? 'L (Click)' : 'R (Band)';
        refs.panValue.textContent = routeLabel;
        refs.panValue.classList.toggle('is-routed-l', track.isClick);
        refs.panValue.classList.toggle('is-routed-r', !track.isClick);
        syncRangeInput(refs.panInput, routeLabel);
      } else {
        const panText = formatPan(effectivePan);
        refs.panValue.textContent = panText;
        refs.panValue.classList.remove('is-routed-l', 'is-routed-r');
        syncRangeInput(refs.panInput, panText);
      }
    }

    const pos = this.engine.getCurrentTime();
    this.els.timeCurrent.textContent = formatTime(pos);
    this.waveform.setProgress(pos);
    this._syncLiveClickAutoIndicators(pos, true);
    this._syncChordPrompter(pos);
  }

  _ensureLyricTimelineBuilt() {
    const aiLyrics = Array.isArray(this.engine.aiLyrics) ? this.engine.aiLyrics : [];
    const chords = Array.isArray(this.engine.chords) ? this.engine.chords : [];
    const useAi = aiLyrics.length > 0;

    const sig = useAi
      ? `ai:${this.engine.duration}|${this.engine.aiLyricsOffset}|${aiLyrics.length}|` +
        aiLyrics.map((c) => `${c.time}:${c.endTime || 0}:${c.text}:${c.section || ''}`).join('|')
      : `ch:${this.engine.duration}|${chords.length}|` +
        chords.map((c) => `${c.time}:${c.lyric || ''}:${c.section || ''}:${c.col || 0}`).join('|');

    if (sig === this._lyricTimelineSig) {
      return this._lyricTimeline;
    }

    this._lyricTimelineSig = sig;
    this._lyricTimeline = useAi
      ? normalizeAiLyricTimeline(aiLyrics, this.engine.duration, this.engine.aiLyricsOffset)
      : buildLyricTimeline(chords, this.engine.duration);

    const buildRollRows = (rollEl, rowClass) => {
      if (!rollEl) return;
      rollEl.textContent = '';
      rollEl.style.transform = '';
      for (const cue of this._lyricTimeline) {
        const div = document.createElement('div');
        div.className = rowClass;
        if (cue.isInstrumental) div.classList.add('is-instrumental');
        if (cue.isSectionHeader) div.classList.add('is-section-header');
        div.textContent = cue.text;
        rollEl.appendChild(div);
      }
    };

    buildRollRows(this.els.transportLyricsRoll, 'transport-lyric-row');
    buildRollRows(this.els.stageLyricsRoll, 'stage-lyric-row');
    this._lastActiveLyricIdx = -1;
    this.invalidateStageLyricLayout();
    return this._lyricTimeline;
  }

  _syncActiveLyricRow(activeIndex) {
    const nextIdx = Number.isInteger(activeIndex) ? activeIndex : -1;
    if (nextIdx === this._lastActiveLyricIdx) return;
    const prevIdx = this._lastActiveLyricIdx;
    this._lastActiveLyricIdx = nextIdx;

    for (const rollEl of [this.els.transportLyricsRoll, this.els.stageLyricsRoll]) {
      if (!rollEl) continue;
      if (prevIdx >= 0 && rollEl.children[prevIdx]) {
        rollEl.children[prevIdx].classList.remove('is-active');
      }
      if (nextIdx >= 0 && rollEl.children[nextIdx]) {
        rollEl.children[nextIdx].classList.add('is-active');
      }
    }
  }

  invalidateStageLyricLayout() {
    this._stageLyricCenters = [];
    this._stageLyricViewportSize = '';
  }

  _applyLyricRollTransform(rollEl, floatIdx, rowHeight, centerOffset) {
    if (!rollEl) return;
    const y = Math.round((centerOffset - floatIdx * rowHeight) * 10) / 10;
    rollEl.style.transform = `translate3d(0, ${y}px, 0)`;
  }

  _applyVariableStageLyricTransform(floatIdx) {
    const viewport = this.els.stageLyrics;
    const roll = this.els.stageLyricsRoll;
    if (!viewport || !roll || !roll.children.length) return;
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (vw <= 0 || vh <= 0) return;

    const sizeKey = `${vw}x${vh}`;
    if (
      sizeKey !== this._stageLyricViewportSize ||
      this._stageLyricCenters.length !== roll.children.length
    ) {
      this._stageLyricCenters = Array.from(
        roll.children,
        (el) => el.offsetTop + el.offsetHeight * 0.5
      );
      this._stageLyricViewportSize = sizeKey;
    }

    const y = computeVariableScrollTranslateY(this._stageLyricCenters, floatIdx, vh, 0.36);
    roll.style.transform = `translate3d(0, ${y}px, 0)`;
  }

  _syncChordPrompter(pos) {
    const hasChords = Array.isArray(this.engine.chords) && this.engine.chords.length > 0;
    const hasAiLyrics = Array.isArray(this.engine.aiLyrics) && this.engine.aiLyrics.length > 0;
    const hasAnyTimedData = hasChords || hasAiLyrics;
    const canAdminEdit = this.isAdmin && Boolean(this.engine.bandSongId);

    if (this.els.btnChordEdit) {
      this.els.btnChordEdit.hidden = !canAdminEdit;
    }
    if (this.els.btnChordEditorToolbar) {
      this.els.btnChordEditorToolbar.hidden = !canAdminEdit;
    }
    if (this.els.btnSongStemsToolbar) {
      this.els.btnSongStemsToolbar.hidden = !canAdminEdit;
    }
    if (this.els.btnRecorderToggle) {
      this.els.btnRecorderToggle.hidden = !canAdminEdit;
    }
    if (this.els.btnToggleChords) {
      this.els.btnToggleChords.hidden = !(hasAnyTimedData || canAdminEdit);
      this.els.btnToggleChords.setAttribute(
        'aria-pressed',
        String(hasAnyTimedData && this.chordsVisible)
      );
    }
    if (this.els.chordPrompter) {
      this.els.chordPrompter.hidden = !(hasAnyTimedData && this.chordsVisible);
    }

    const transpose = this.engine.chordTranspose || 0;
    const transLabel = transpose > 0 ? `+${transpose}` : transpose < 0 ? `−${Math.abs(transpose)}` : '0';
    if (this.els.btnChordTransReset) this.els.btnChordTransReset.textContent = transLabel;
    if (this.els.btnStageTransReset) this.els.btnStageTransReset.textContent = transLabel;

    if (!hasAnyTimedData && !this.els.chordStageDialog?.open) {
      if (this.els.transportLyrics) this.els.transportLyrics.hidden = true;
      return;
    }

    const state = getChordPrompterState(this.engine.chords, pos, this.engine.duration);
    const timeline = hasAnyTimedData ? this._ensureLyricTimelineBuilt() : [];
    const hasLyrics = timeline.length > 0;
    const scrollState = hasLyrics
      ? getLyricScrollPosition(timeline, pos, this.engine.duration)
      : { activeIndex: -1, floatIndex: 0 };

    this._syncActiveLyricRow(hasLyrics ? scrollState.activeIndex : -1);

    const showTransportLyrics = Boolean(hasAnyTimedData && this.chordsVisible && hasLyrics);
    if (this.els.transportLyrics) {
      this.els.transportLyrics.hidden = !showTransportLyrics;
    }
    if (showTransportLyrics) {
      this._applyLyricRollTransform(this.els.transportLyricsRoll, scrollState.floatIndex, 20, 20);
    }

    const fmt = (entry) => {
      if (!entry) return { text: '—', empty: true, nc: false };
      const transposed = transposeChord(entry.chord, transpose);
      const nc = isNoChord(transposed);
      return { text: nc ? 'N.C. (Pause)' : transposed, empty: false, nc };
    };

    const cur = fmt(state.current);
    const n1 = fmt(state.next[0]);
    const n2 = fmt(state.next[1]);
    const pct = `${Math.round(state.progress * 100)}%`;
    const imminent = state.timeToNext !== null && state.timeToNext <= 0.75;

    if (this.els.chordCurrentSymbol) {
      this.els.chordCurrentSymbol.textContent = cur.text;
      this.els.chordCurrentSymbol.classList.toggle('is-no-chord', cur.nc || cur.empty);
    }
    if (this.els.chordProgressFill) {
      this.els.chordProgressFill.style.width = pct;
      this.els.chordProgressFill.classList.toggle('is-imminent', imminent);
    }
    if (this.els.chordNext1) {
      this.els.chordNext1.textContent = n1.text;
      this.els.chordNext1.classList.toggle('is-no-chord', n1.nc || n1.empty);
    }
    if (this.els.chordNext2) {
      this.els.chordNext2.textContent = n2.text;
      this.els.chordNext2.classList.toggle('is-no-chord', n2.nc || n2.empty);
    }

    if (this.els.chordStageDialog?.open) {
      if (this.els.stageSongTitle) {
        this.els.stageSongTitle.textContent = this.engine.songTitle || 'Song';
      }
      if (this.els.btnStagePlay) {
        this.els.btnStagePlay.textContent = this.engine.isPlaying ? '⏸ Pause' : '▶ Play';
        this.els.btnStagePlay.classList.toggle('is-playing', this.engine.isPlaying);
      }
      if (this.els.stageSectionBadge) {
        let activeMarker = null;
        for (const m of this.engine.markers || []) {
          if (m.time <= pos + 0.05) activeMarker = m;
          else break;
        }
        const cueSection =
          scrollState.activeIndex >= 0
            ? timeline[scrollState.activeIndex]?.section || ''
            : timeline[0]?.section || '';
        const badgeLabel = activeMarker?.label || cueSection || '';
        this.els.stageSectionBadge.hidden = !badgeLabel;
        this.els.stageSectionBadge.textContent = badgeLabel;
      }
      if (this.els.stageChordCurrent) {
        this.els.stageChordCurrent.textContent = cur.text;
        this.els.stageChordCurrent.classList.toggle('is-no-chord', cur.nc || cur.empty);
      }
      if (this.els.stageChordProgressFill) {
        this.els.stageChordProgressFill.style.width = pct;
        this.els.stageChordProgressFill.classList.toggle('is-imminent', imminent);
      }
      if (this.els.stageLyrics) {
        this.els.stageLyrics.hidden = !hasLyrics;
        if (hasLyrics) {
          this._applyVariableStageLyricTransform(scrollState.floatIndex);
        }
      }
      if (this.els.stageChordNext1) {
        this.els.stageChordNext1.textContent = n1.text;
        this.els.stageChordNext1.classList.toggle('is-no-chord', n1.nc || n1.empty);
      }
      if (this.els.stageChordNext2) {
        this.els.stageChordNext2.textContent = n2.text;
        this.els.stageChordNext2.classList.toggle('is-no-chord', n2.nc || n2.empty);
      }
    }
  }

  _startMeterLoop() {
    this._stopMeterLoop();
    const tick = () => {
      if (!this.engine.tracks.length) {
        this._rafId = null;
        return;
      }

      const pos = this.engine.getCurrentTime();
      this.els.timeCurrent.textContent = formatTime(pos);
      this.waveform.setProgress(pos);
      this._syncLiveClickAutoIndicators(pos);
      this._syncChordPrompter(pos);

      const meters = this.engine.getMeters();
      for (const m of meters.tracks) {
        const refs = this.trackRefs.get(m.id);
        if (!refs) continue;
        this._applyMeter(refs.meterFill, refs.meterHold, refs.clipLed, m);
      }
      this._applyMeter(this.els.masterMeterL, this.els.masterHoldL, this.els.masterClipL, meters.master.l);
      this._applyMeter(this.els.masterMeterR, this.els.masterHoldR, this.els.masterClipR, meters.master.r);

      this._rafId = window.requestAnimationFrame(tick);
    };
    this._rafId = window.requestAnimationFrame(tick);
  }

  _applyMeter(fillEl, holdEl, clipEl, state) {
    const levelPct = linearToMeterPercent(state.peak);
    const holdPct = Math.min(99, linearToMeterPercent(state.hold));
    fillEl.style.setProperty('--level', `${levelPct}%`);
    holdEl.style.setProperty('--hold', `${holdPct}%`);
    holdEl.style.setProperty('--hold-opacity', holdPct > 0 ? '0.9' : '0');
    clipEl.classList.toggle('is-clipped', Boolean(state.clipped));
  }

  _stopMeterLoop() {
    if (this._rafId !== null) {
      window.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  clearToDropzone() {
    this._stopMeterLoop();
    this.openWaveformTrackIds.clear();
    this.waveform.clear();
    this.els.mixerTracks.innerHTML = '';
    this.trackRefs.clear();

    this.els.playerView.hidden = true;
    this.els.loadView.hidden = false;
    this.els.playerTopbarActions.hidden = true;
    this.els.songBadge.hidden = true;
    this.els.songBadge.textContent = '';
    this.els.btnBackToLibrary.hidden = true;
    this.els.btnClickMode.disabled = true;
    this.els.btnClickMode.setAttribute('aria-pressed', 'false');
    if (this.els.btnNormalize) {
      this.els.btnNormalize.disabled = true;
      this.els.btnNormalize.setAttribute('aria-pressed', 'false');
    }
    if (this.els.btnClickBoost) {
      this.els.btnClickBoost.disabled = true;
      this.els.btnClickBoost.setAttribute('aria-pressed', 'false');
    }
    if (this.els.normStatusReadout) this.els.normStatusReadout.textContent = '—';
    this._syncNormalizeUi();
    this.els.btnReset.disabled = true;
    this.els.btnShareLink.hidden = true;
    this.els.timeCurrent.textContent = '00:00.0';
    this.els.timeDuration.textContent = '00:00.0';
    this.els.bpmValue.textContent = '--';
    this.els.bpmSource.textContent = '';
    this.els.bpmSource.hidden = true;
    this.els.btnBpmHalf.disabled = true;
    this.els.btnBpmDouble.disabled = true;
    this.els.btnSaveBandBpm.hidden = true;
    this.privatePresets = [];
    this.els.btnSaveBandPreset.hidden = true;
    this.els.btnDeletePreset.disabled = true;
    this.els.presetSelect.innerHTML = '<option value="">Aktueller Mix (Auto-Speicher)</option>';

    const zeroMeter = { peak: 0, hold: 0, clipped: false };
    this._applyMeter(this.els.masterMeterL, this.els.masterHoldL, this.els.masterClipL, zeroMeter);
    this._applyMeter(this.els.masterMeterR, this.els.masterHoldR, this.els.masterClipR, zeroMeter);

    this.els.markersChips.innerHTML = '';
    this.els.btnLoopSection.disabled = true;
    this.els.btnLoopSection.setAttribute('aria-pressed', 'false');
    this.els.btnLoopSection.textContent = '↻ Teil loopen';
    this.els.btnMoveMarkerHere.disabled = true;
    this.els.btnDeleteMarker.disabled = true;
    this.els.btnSaveBandMarkers.hidden = true;

    this._lastAutoClickVisual = null;
    this.els.clickCuesChips.innerHTML = '';
    this.els.btnClickAutoToggle.setAttribute('aria-pressed', 'false');
    this.els.clickAutoToggleLabel.textContent = 'AUS';
    this.els.clickAutoLiveStatus.textContent = 'Keine Markierungen (Click läuft immer)';
    this.els.clickAutoLiveStatus.classList.remove('is-on', 'is-off', 'is-bypass');
    this.els.btnMoveClickCueHere.disabled = true;
    this.els.btnDeleteClickCue.disabled = true;

    this.chordsVisible = true;
    this._lyricTimelineSig = '';
    this._lyricTimeline = [];
    this._lastActiveLyricIdx = -1;
    this.invalidateStageLyricLayout();
    if (this.els.transportLyrics) this.els.transportLyrics.hidden = true;
    if (this.els.transportLyricsRoll) {
      this.els.transportLyricsRoll.textContent = '';
      this.els.transportLyricsRoll.style.transform = '';
    }
    if (this.els.stageLyricsRoll) {
      this.els.stageLyricsRoll.textContent = '';
      this.els.stageLyricsRoll.style.transform = '';
    }
    if (this.els.chordPrompter) this.els.chordPrompter.hidden = true;
    if (this.els.btnToggleChords) {
      this.els.btnToggleChords.hidden = true;
      this.els.btnToggleChords.setAttribute('aria-pressed', 'false');
    }
    if (this.els.btnChordEdit) this.els.btnChordEdit.hidden = true;
    if (this.els.btnChordEditorToolbar) this.els.btnChordEditorToolbar.hidden = true;
    if (this.els.btnSongStemsToolbar) this.els.btnSongStemsToolbar.hidden = true;
    if (this.els.btnRecorderToggle) {
      this.els.btnRecorderToggle.hidden = true;
      this.els.btnRecorderToggle.setAttribute('aria-expanded', 'false');
    }
    if (this.els.chordStageDialog?.open) this.els.chordStageDialog.close();
  }

  _syncNormalizeUi() {
    const cfg = this.engine.normalizeConfig || {};
    const stats = this.engine.normalizeStats || {};
    const enabled = Boolean(cfg.enabled);
    const isPeak = cfg.mode === 'peak';
    const gainDb = Number(stats.appliedGainDb) || 0;
    const gainText = `${gainDb >= 0 ? '+' : '−'}${Math.abs(gainDb).toFixed(1)} dB`;

    if (this.els.btnNormalize) {
      this.els.btnNormalize.setAttribute('aria-pressed', String(enabled));
    }
    if (this.els.btnNormalizeLabel) {
      this.els.btnNormalizeLabel.textContent =
        enabled && stats.activeTrackCount > 0 ? `Normalize ${gainText}` : 'Normalize';
    }

    const boostDb = Number(cfg.clickBoostDb) || 0;
    if (this.els.btnClickBoost) {
      this.els.btnClickBoost.setAttribute('aria-pressed', String(boostDb > 0));
    }
    if (this.els.btnClickBoostLabel) {
      this.els.btnClickBoostLabel.textContent = boostDb > 0 ? `Click +${boostDb} dB` : 'Click Boost';
    }

    if (this.els.masterNormalizeBox) {
      this.els.masterNormalizeBox.classList.toggle('is-active', enabled);
    }
    if (this.els.btnNormModeLufs) {
      this.els.btnNormModeLufs.setAttribute('aria-pressed', String(!isPeak));
    }
    if (this.els.btnNormModePeak) {
      this.els.btnNormModePeak.setAttribute('aria-pressed', String(isPeak));
    }
    if (this.els.normTargetValue) {
      const target = isPeak ? Number(cfg.targetPeak ?? -1.0) : Number(cfg.targetLufs ?? -14.0);
      const sign = target > 0 ? '+' : target < 0 ? '−' : '';
      const unit = isPeak ? 'dBFS' : 'LUFS';
      this.els.normTargetValue.textContent = `${sign}${Math.abs(target).toFixed(1)} ${unit}`;
    }
    if (this.els.normStatusReadout) {
      if (!stats.activeTrackCount) {
        this.els.normStatusReadout.textContent = '—';
      } else {
        const measured = isPeak ? stats.peakDbfs : stats.lufs;
        const measuredStr = Number.isFinite(measured)
          ? `${measured >= 0 ? '+' : '−'}${Math.abs(measured).toFixed(1)}`
          : '-∞';
        this.els.normStatusReadout.textContent = enabled
          ? `Ist ${measuredStr} • ${gainText}`
          : `Ist ${measuredStr} ${isPeak ? 'dBFS' : 'LUFS'}`;
      }
    }
  }

  _renderMarkerChips(selectedSection) {
    const container = this.els.markersChips;
    container.innerHTML = '';

    if (!this.engine.markers.length) {
      const empty = document.createElement('span');
      empty.className = 'markers-empty';
      empty.textContent = 'Noch keine Marker gesetzt (z. B. Intro, Verse, Chorus).';
      container.appendChild(empty);
      return;
    }

    const sectionLooped = this.engine.isSectionLooped(selectedSection);

    this.engine.markers.forEach((marker, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'marker-chip';
      chip.setAttribute('role', 'listitem');
      chip.style.setProperty('--marker-color', marker.color || '#38bdf8');

      const inSelection =
        selectedSection && idx >= selectedSection.startIdx && idx <= selectedSection.endIdx;
      chip.classList.toggle('is-selected', Boolean(inSelection));
      chip.classList.toggle('is-looped', Boolean(inSelection && sectionLooped));

      const labelSpan = document.createElement('span');
      labelSpan.textContent = marker.label;

      const timeSpan = document.createElement('span');
      timeSpan.className = 'marker-chip-time mono';
      timeSpan.textContent = formatTime(marker.time, false);

      chip.append(labelSpan, timeSpan);
      chip.addEventListener('click', (e) => {
        this.engine.selectMarker(marker.id, {
          extendRange: e.shiftKey,
          seekToStart: true
        });
      });

      container.appendChild(chip);
    });
  }

  _renderClickCueChips() {
    const container = this.els.clickCuesChips;
    container.innerHTML = '';

    if (!this.engine.clickCues.length) {
      const empty = document.createElement('span');
      empty.className = 'markers-empty';
      empty.textContent = 'Noch keine ClickOff/ClickOn-Markierungen gesetzt.';
      container.appendChild(empty);
      return;
    }

    for (const cue of this.engine.clickCues) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `marker-chip click-cue-chip ${cue.state === 'on' ? 'is-on' : 'is-off'}`;
      chip.setAttribute('role', 'listitem');
      chip.classList.toggle('is-selected', cue.id === this.engine.selectedClickCueId);

      const labelSpan = document.createElement('span');
      labelSpan.textContent = cue.state === 'on' ? 'ClickOn' : 'ClickOff';

      const timeSpan = document.createElement('span');
      timeSpan.className = 'marker-chip-time mono';
      timeSpan.textContent = formatTime(cue.time, false);

      chip.append(labelSpan, timeSpan);
      chip.addEventListener('click', () => {
        this.engine.selectClickCue(cue.id, { seekToStart: true });
      });

      container.appendChild(chip);
    }
  }

  _syncLiveClickAutoIndicators(pos, force = false) {
    const cuesCount = this.engine.clickCues.length;
    let mode;
    if (!cuesCount) {
      mode = 'empty';
    } else if (!this.engine.clickAutoEnabled) {
      mode = 'bypass';
    } else {
      mode = this.engine.isClickAutoActiveAt(pos) ? 'on' : 'off';
    }

    const visualKey = mode;
    if (!force && this._lastAutoClickVisual === visualKey) return;
    this._lastAutoClickVisual = visualKey;

    const statusEl = this.els.clickAutoLiveStatus;
    statusEl.classList.remove('is-on', 'is-off', 'is-bypass');
    if (mode === 'empty') {
      statusEl.textContent = 'Keine Markierungen (Click läuft immer)';
    } else if (mode === 'bypass') {
      statusEl.textContent = 'Umgehung aktiv: Click läuft durchgehend';
      statusEl.classList.add('is-bypass');
    } else if (mode === 'on') {
      statusEl.textContent = 'Click AN (Automatik aktiv)';
      statusEl.classList.add('is-on');
    } else {
      statusEl.textContent = 'Click stummgeschaltet (Automatik)';
      statusEl.classList.add('is-off');
    }

    const autoMuted = mode === 'off';

    for (const track of this.engine.tracks) {
      const refs = this.trackRefs.get(track.id);
      if (!refs) continue;
      const isTrackAutoMuted = Boolean(track.isClick && autoMuted);
      refs.strip.classList.toggle('is-auto-muted', isTrackAutoMuted);
      refs.btnClk.textContent = isTrackAutoMuted ? 'CLK OFF' : 'CLK';
    }
  }

  setPrivatePresets(list) {
    this.privatePresets = Array.isArray(list) ? list : [];
    if (this.engine.tracks.length) {
      this._renderPresetSelect();
    }
  }

  _renderPresetSelect() {
    const select = this.els.presetSelect;
    const active = this.engine.activePresetKey || '';
    select.innerHTML = '';

    const baseOpt = document.createElement('option');
    baseOpt.value = '';
    baseOpt.textContent = 'Aktueller Mix (Auto-Speicher)';
    select.appendChild(baseOpt);

    const bandList = Array.isArray(this.engine.bandPresets) ? this.engine.bandPresets : [];
    if (bandList.length) {
      const grp = document.createElement('optgroup');
      grp.label = 'Band-Versionen (für alle)';
      for (const p of bandList) {
        const opt = document.createElement('option');
        opt.value = `band:${p.id}`;
        opt.textContent = p.isDefault ? `${p.name} ★ (Standard)` : p.name;
        grp.appendChild(opt);
      }
      select.appendChild(grp);
    }

    if (this.privatePresets.length) {
      const grp = document.createElement('optgroup');
      grp.label = 'Meine privaten Versionen';
      for (const p of this.privatePresets) {
        const opt = document.createElement('option');
        opt.value = `private:${p.id}`;
        opt.textContent = p.name;
        grp.appendChild(opt);
      }
      select.appendChild(grp);
    }

    const hasMatch = Array.from(select.options).some((o) => o.value === active);
    select.value = hasMatch ? active : '';

    const canDelete =
      select.value.startsWith('private:') ||
      (this.isAdmin && select.value.startsWith('band:'));
    this.els.btnDeletePreset.disabled = !canDelete;
    this.els.btnDeletePreset.textContent = select.value.startsWith('band:')
      ? 'Band-Version löschen'
      : 'Version löschen';
  }
}
