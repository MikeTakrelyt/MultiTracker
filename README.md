# MultiTracker – Browser-basierter Multitrack Stem Player

Ein leichter, build-freier Multitrack-Audio-Player für Bandproben, In-Ear-Monitoring und Backing Tracks (z. B. aus **REAPER**). Alle Spuren laufen über einen gemeinsamen `AudioContext` der Web Audio API **samplegenau synchron** ohne Drift.

**Live-Demo:** `https://miketakrelyt.github.io/MultiTracker/`

---

## Funktionen

- **Samplegenauer Multi-Stem-Sync:** Gemeinsamer `AudioContext` für MP3, WAV, OGG/Opus, FLAC, M4A – kein Auseinanderdriften bei Play, Pause, Stop, Seek oder Loop.
- **Kanalzüge pro Spur:**
  - Lautstärke-Fader von **0 % bis 200 %** (`+6.0 dB` Boost, Einrast-Markierung bei `100 % / 0.0 dB`, Doppelklick setzt auf `100 %` zurück).
  - **Mute (`M`)** und **Solo (`S`)** mit echter DAW-Solo/Mute-Logik.
  - **Stereo-Panning (`L/R`)** über `StereoPannerNode` (Doppelklick setzt auf Mitte).
  - **Echtzeit-Peak-Meter** (Post-Fader) mit Peak-Hold und Clip-LED.
  - **Click-Spur-Markierung (`CLK`)** mit automatischer Erkennung (`Click`, `Klick`, `Metronom`, `Cue`, `Count` oder Fallback auf Spur 1).
- **Master-Kanalzug:** Master-Fader (`0–200 %`), Stereo **L/R Peak-Meter** (getrennt über `ChannelSplitterNode` – ideal zur Kontrolle von *Click L / Band R*), Clip-Warnung und *Mix zurücksetzen*.
- **Proberaum-Modus „Click L / Band R“:** Routet alle markierten Click-Spuren hart nach **Links (`-1`)** (Drummer/In-Ear) und alle übrigen Band-Spuren hart nach **Rechts (`+1`)** (PA/Mischpult). Beim Ausschalten werden die ursprünglichen Pan-Regler wiederhergestellt.
- **Transport, Wellenform & A/B-Loop:** Summen-Wellenform mit Klick-/Drag-Scrubbing, **A/B-Loop** (Start `A`, Ende `B`, `Loop`, `×`) für nahtlose Übungs-Loops.
- **Mix-Speicher (`localStorage`):** Merkt sich Fader, Pan, Mute, Solo, Master-Volume und Routing pro Song automatisch im Browser.
- **Laden & Reset:** Lokale Dateien per Drag-and-Drop / Dateiauswahl, integrierter **Demo-Stems-Generator** (5 Spuren @ 120 BPM), **URL-/JSON-Manifest-Lader** mit `?manifest=<URL>` Share-Link und sauberer **Reset**-Button (stoppt Wiedergabe, trennt Audio-Nodes & Buffer und kehrt zur Dropzone zurück).

---

## Tastatur-Shortcuts

| Taste | Aktion |
| :--- | :--- |
| `Leertaste` | Play / Pause |
| `Pos1` (`Home`) | Stopp & zurück auf `00:00` |
| `←` / `→` | 5 Sekunden zurück / vor |
| `L` | A/B-Loop ein / aus |
| `C` | Click L / Band R umschalten |

*(Tastatur-Shortcuts sind deaktiviert, während du in einem Textfeld tippst.)*

---

## Stems aus REAPER exportieren

Damit alle Spuren exakt synchron starten:

1. Markiere im Projekt eine einheitliche **Time Selection** ab Takt 1 (`00:00.000`) bis nach dem Ausklang.
2. Öffne **File → Render…** (`Strg+Alt+R`):
   - **Source:** `Selected tracks (stems)`
   - **Bounds:** `Time selection`
   - **File name:** `$tracknumber_$track` (z. B. `01_Click`, `02_Drums`, `03_Bass` – das Wort `Click` im Dateinamen aktiviert die automatische Click-Erkennung).
   - **Format:** Für Online-Nutzung empfiehlt sich **OGG Vorbis** oder **MP3 (192–320 kbps)** wegen der kleinen Dateigröße; für lokale Nutzung funktioniert auch **WAV (16/24-bit, 44.1/48 kHz)**.

---

## Stems extern hosten & CORS (z. B. Cloudflare R2)

Damit der Browser Audio-Dateien von einer fremden Domain in die Web Audio API (`fetch` + `decodeAudioData`) laden darf, muss der Server gültige **CORS-Header** senden.

### Cloudflare R2 einrichten

1. Lade die Stems (und optional eine `manifest.json`, siehe [`manifest.example.json`](./manifest.example.json)) in einen öffentlichen R2-Bucket hoch.
2. Öffne im R2-Bucket **Settings → CORS Policy** und füge folgende Regel ein:

```json
[
  {
    "AllowedOrigins": [
      "https://miketakrelyt.github.io",
      "http://localhost:*"
    ],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["Content-Length", "Content-Type"],
    "MaxAgeSeconds": 86400
  }
]
```

*(Falls du eine eigene Domain oder Cloudflare Pages nutzt, ergänze deren Origin unter `AllowedOrigins`, oder verwende `"*"` für rein öffentliche Backing Tracks.)*

3. Öffne im Player **„URL laden“ → „JSON-Manifest“** und füge die URL deiner `manifest.json` ein. Danach kannst du über **„Link teilen“** eine URL im Format `https://miketakrelyt.github.io/MultiTracker/?manifest=https://...` an deine Bandmitglieder schicken.

---

## Hosting & Deployment

Das Projekt benötigt keinen Build-Step und läuft auf jedem statischen Webserver:

- **GitHub Pages:** Repository auf GitHub pushen und unter *Settings → Pages* den Branch `main` (Ordner `/`) aktivieren.
- **Cloudflare Pages:** Repository verbinden, Build command leer lassen und Output directory auf `/` setzen.
- **Lokal testen:** Da ES-Module (`type="module"`) über HTTP geladen werden müssen, starte im Projektordner z. B. `npx serve .` oder `python -m http.server 8080`.
