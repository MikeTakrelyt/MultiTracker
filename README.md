# MultiTracker – Geschützter Multitrack Stem Player

Ein leichter, build-freier Multitrack-Audio-Player für Bandproben, In-Ear-Monitoring und Backing Tracks (z. B. aus **REAPER**) mit **Firebase-Registrierung, Admin-Freigabe und geschützter Band-Songbibliothek**. Alle Spuren laufen über einen gemeinsamen `AudioContext` der Web Audio API **samplegenau synchron** ohne Drift.

**Live-App:** `https://miketakrelyt.github.io/MultiTracker/`

---

## Sicherheit, Registrierung & Admin-Freigabe

Unangemeldete Besucher sehen ausschließlich die Anmelde-/Registrierungsseite. Player, Dropzone, Songbibliothek und Stems werden erst geladen, nachdem ein Konto durch den Band-Admin freigeschaltet wurde.

- **Anmelde-Methoden:** E-Mail & Passwort (mit Bestätigungs-E-Mail und Passwort-Reset) sowie **Google Sign-In**.
- **Warteschleife für neue Konten:** Jede neue Registrierung landet in Firestore (`mt_users/{uid}`) automatisch im Status `pending` („Wartet auf Freigabe“).
- **Admin-Verwaltung:** Als Admin (`daniel.howahl@gmail.com` mit verifizierter E-Mail) siehst du oben den Button **„Admin“**, über den du neue Mitglieder freischalten/sperren und neue Songs in die geschützte Band-Bibliothek (`mt_songs`) eintragen kannst.

---

## Firebase-Setup (Projekt `unserrezeptbuch-ce759` sicher mitbenutzen)

Die Web-App `MultiTracker Web` ist bereits im Firebase-Projekt `unserrezeptbuch-ce759` angelegt. Damit deine bestehende App **UnserRezeptbuch** nicht überschrieben wird, nutzt MultiTracker eigene, getrennte Collections (`mt_users`, `mt_songs`) und den Storage-Pfad `/mt_songs/`.

### 1. Authorized Domains für GitHub Pages prüfen
Öffne in der Firebase Console **Authentication → Settings → Authorized domains**:
- Prüfe, dass `miketakrelyt.github.io` (für GitHub Pages) und bei Bedarf `localhost` eingetragen sind.
- Stelle unter **Authentication → Sign-in method** sicher, dass **E-Mail/Passwort** und **Google** aktiviert sind.

### 2. Firestore Rules sicher ergänzen (NICHT überschreiben!)
Öffne **Firestore Database → Rules** für `unserrezeptbuch-ce759` und **füge** die Hilfsfunktionen und die zwei `match /mt_users/{uid}`- und `match /mt_songs/{songId}`-Blöcke aus [`firestore.rules`](./firestore.rules) zu deinen bestehenden UnserRezeptbuch-Regeln hinzu. *(Alle Hilfsfunktionen beginnen mit `mt...`, sodass es keine Namenskollisionen gibt.)*

### 3. Optional: Firebase Storage für direkten Stem-Upload nutzen
Falls du Stems direkt über den Admin-Dialog in Firebase Storage (`/mt_songs/`) hochladen willst:
1. Aktiviere **Firebase Storage** im Projekt `unserrezeptbuch-ce759` und ergänze den `/mt_songs/{songId}/{fileName}`-Block aus [`storage.rules`](./storage.rules).
2. Setze CORS auf dem Storage-Bucket mit der fertigen [`cors.json`](./cors.json) (z. B. über Google Cloud Shell: `gsutil cors set cors.json gs://unserrezeptbuch-ce759.firebasestorage.app`), damit der Browser Stems von `https://miketakrelyt.github.io` hoch- und herunterladen darf.

*(Ohne aktiviertes Firebase Storage funktioniert die Band-Songbibliothek bereits vollständig kostenlos im Spark-Tarif über den Modus „Externe Stem-URLs“ in Firestore, z. B. kombiniert mit Cloudflare R2.)*

---

## Audio-Funktionen des Players

- **Samplegenauer Multi-Stem-Sync:** Gemeinsamer `AudioContext` für MP3, WAV, OGG/Opus, FLAC, M4A – kein Auseinanderdriften bei Play, Pause, Stop, Seek oder Loop.
- **Kanalzüge pro Spur:** Lautstärke-Fader (**0 % bis 100 %**), **Mute (`M`)**, **Solo (`S`)** mit echter DAW-Solo/Mute-Logik, **Stereo-Panning (`L/R`)**, **Echtzeit-Peak-Meter** (Post-Fader) mit Peak-Hold & Clip-LED sowie **Click-Markierung (`CLK`)**.
- **Master-Kanalzug:** Master-Fader (`0–200 %` / `+6.0 dB` Boost), Stereo **L/R Peak-Meter** (über `ChannelSplitterNode`), Clip-Warnung und *Mix zurücksetzen*.
- **Proberaum-Modus „Click L / Band R“:** Routet alle markierten Click-Spuren hart nach **Links (`-1`)** (In-Ear/Drummer) und alle übrigen Band-Spuren hart nach **Rechts (`+1`)** (PA). Beim Ausschalten werden die vorherigen Pan-Werte wiederhergestellt.
- **Transport, Wellenform & A/B-Loop:** Summen-Wellenform mit Klick-/Drag-Scrubbing und nahtlosem A/B-Loop.
- **Automatische BPM-Erkennung & Tempo:** Erkennt BPM direkt im Browser anhand der Stems (**Click → Drums → Gesamt-Mix**), inklusive `½×`/`2×`-Korrektur, **Tap-Tempo** und Admin-Speichern in Firestore.
- **Song-Struktur-Marker & Teil-Loop:** Marker für `Intro`, `Verse`, `Pre-Chorus`, `Chorus`, `Bridge`, `Solo`, `Outro` (oder eigene Namen) setzen, direkt in der Wellenform sehen, per Klick (oder `Shift+Klick` für zusammenhängende Bereiche) markieren und mit **„Teil loopen“** nahtlos üben.
- **Band-Versionen & Private Übungs-Versionen:** Über **„← Songliste“** geht es jederzeit zurück in die Übersicht. Admins können komplette Mix-Versionen (**„Für alle speichern“** – Fader, Mute/Solo, Marker & BPM) für die ganze Band bereitstellen; jedes Mitglied kann eigene Übungs-Versionen (**„Privat speichern“**) geräteübergreifend im eigenen Konto sichern.
- **Mix-Speicher (`localStorage`):** Merkt sich Fader, Pan, Mute, Solo, Master-Volume und Routing je Song im Browser.
- **Reset:** Stoppt die Wiedergabe, trennt alle Audio-Nodes/Buffer, setzt die Zeit auf `00:00` und kehrt zur Übersicht zurück.

---

## Tastatur-Shortcuts

| Taste | Aktion |
| :--- | :--- |
| `Leertaste` | Play / Pause |
| `Pos1` (`Home`) | Stopp & zurück auf `00:00` |
| `←` / `→` | 5 Sekunden zurück / vor |
| `M` | Marker an aktueller Position setzen |
| `L` | A/B-Loop ein / aus |
| `C` | Click L / Band R umschalten |

---

## Stems aus REAPER exportieren & Cloudflare R2 CORS

1. Markiere im REAPER-Projekt eine einheitliche **Time Selection** ab Takt 1 (`00:00.000`).
2. **File → Render…** (`Strg+Alt+R`): Source `Selected tracks (stems)`, Bounds `Time selection`, File name `$tracknumber_$track` (z. B. `01_Click`, `02_Drums`).
3. Für Cloudflare R2 unter **Settings → CORS Policy**:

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
