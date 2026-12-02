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
    this.trackRefs = new Map();
    this._rafId = null;

    this.els = {
      loadView: document.getElementById('load-view'),
      playerView: document.getElementById('player-view'),
      songBadge: document.getElementById('song-title-badge'),
      btnClickMode: document.getElementById('btn-click-l-band-r'),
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
      timeCurrent: document.getElementById('time-current'),
      timeDuration: document.getElementById('time-duration'),

      btnLoopA: document.getElementById('btn-loop-a'),
      btnLoopB: document.getElementById('btn-loop-b'),
      loopATime: document.getElementById('loop-a-time'),
      loopBTime: document.getElementById('loop-b-time'),
      btnLoopToggle: document.getElementById('btn-loop-toggle'),

      markersChips: document.getElementById('markers-chips'),
      btnLoopSection: document.getElementById('btn-loop-section'),
      btnMoveMarkerHere: document.getElementById('btn-move-marker-here'),
      btnDeleteMarker: document.getElementById('btn-delete-marker'),
      btnSaveBandMarkers: document.getElementById('btn-save-band-markers'),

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

      urlDialog: document.getElementById('url-dialog'),
      urlDialogError: document.getElementById('url-dialog-error'),
      toastRegion: document.getElementById('toast-region')
    };

    this._setupDialogLightDismissFallback();
    this._bindMasterControls();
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

    this.els.songBadge.textContent = this.engine.songTitle;
    this.els.songBadge.hidden = false;
    this.els.btnClickMode.disabled = false;
    this.els.btnReset.disabled = false;
    this.els.btnShareLink.hidden = !this.engine.manifestUrl;

    this.els.timeDuration.textContent = formatTime(this.engine.duration);
    this._buildChannelStrips();
    this.syncAllState();
    this.waveform.setBuffers(this.engine.tracks, this.engine.duration);
    this._startMeterLoop();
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
            <button type="button" class="btn-clk" aria-pressed="false" title="Diese Spur als Click/Cue markieren">CLK</button>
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
              <span>200%</span>
              <span class="scale-unity">100%</span>
              <span>0%</span>
            </div>
            <div class="fader-wrap">
              <input type="range" id="${faderId}" class="fader-input" min="0" max="200" step="1" value="100" aria-label="Lautstärke für ${this._escapeAttr(track.name)}">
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
      `;

      strip.querySelector('.track-name').textContent = track.name;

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

      btnClk.addEventListener('click', () => this.engine.toggleClickTrack(track.id));
      btnMute.addEventListener('click', () => this.engine.toggleMute(track.id));
      btnSolo.addEventListener('click', () => this.engine.toggleSolo(track.id));
      clipLed.addEventListener('click', () => this.engine.clearClipIndicators());

      const onVolInput = () => {
        const pct = Number(faderInput.value);
        const linear = pct / 100;
        this.engine.setTrackVolume(track.id, linear);
        const dbText = formatDb(linear);
        syncRangeInput(faderInput, `${pct} Prozent (${dbText})`, pct > 100);
        readoutPct.textContent = `${pct} %`;
        readoutPct.classList.toggle('is-boosted', pct > 100);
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
        readoutDb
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

    // Click L / Band R
    const splitOn = this.engine.clickLBandR;
    this.els.btnClickMode.setAttribute('aria-pressed', String(splitOn));
    this.els.masterRoutingBadge.textContent = splitOn ? 'Click L / Band R' : 'Stereo Normal';
    this.els.masterRoutingBadge.classList.toggle('is-split', splitOn);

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

    // Master fader
    this._updateMasterReadout(this.engine.masterVolume);

    // Tracks
    for (const track of this.engine.tracks) {
      const refs = this.trackRefs.get(track.id);
      if (!refs) continue;

      const audible = this.engine.isTrackAudible(track);
      refs.strip.classList.toggle('is-dimmed', !audible);
      refs.strip.classList.toggle('is-click-track', track.isClick);

      refs.btnClk.setAttribute('aria-pressed', String(track.isClick));
      refs.btnMute.setAttribute('aria-pressed', String(track.mute));
      refs.btnSolo.setAttribute('aria-pressed', String(track.solo));

      const volPct = Math.round(track.volume * 100);
      const dbText = formatDb(track.volume);
      refs.faderInput.value = String(volPct);
      syncRangeInput(refs.faderInput, `${volPct} Prozent (${dbText})`, volPct > 100);
      refs.readoutPct.textContent = `${volPct} %`;
      refs.readoutPct.classList.toggle('is-boosted', volPct > 100);
      refs.readoutDb.textContent = dbText;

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
    const levelPct = Math.min(100, Math.round(state.peak * 100));
    const holdPct = Math.min(99, Math.round(state.hold * 100));
    fillEl.style.setProperty('--level', `${levelPct}%`);
    holdEl.style.setProperty('--hold', `${holdPct}%`);
    holdEl.style.setProperty('--hold-opacity', state.hold > 0.01 ? '0.9' : '0');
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
    this.waveform.clear();
    this.els.mixerTracks.innerHTML = '';
    this.trackRefs.clear();

    this.els.playerView.hidden = true;
    this.els.loadView.hidden = false;
    this.els.songBadge.hidden = true;
    this.els.songBadge.textContent = '';
    this.els.btnClickMode.disabled = true;
    this.els.btnClickMode.setAttribute('aria-pressed', 'false');
    this.els.btnReset.disabled = true;
    this.els.btnShareLink.hidden = true;
    this.els.timeCurrent.textContent = '00:00.0';
    this.els.timeDuration.textContent = '00:00.0';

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
}
