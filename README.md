# Chorus-Code

**A 3-part vocal harmonizer that runs entirely in your browser.**

Record a dry solo vocal (or upload a clip), let Chorus-Code detect the key, and generate
**Root**, **3rd**, and **5th** harmony stems — plus a balanced 3-part mix. A built-in
metronome and 3-2-1 count-in help you record in time. No server, no uploads, no data
leaves your device.

**[Open Chorus-Code →](https://joshuaskyemusic.github.io/Chorus-Code/)**

---

## Features

- **Record or upload** a dry, solo a cappella vocal.
- **Automatic key detection** (major / minor) with a confidence readout and manual override.
- **Diatonic 3-part harmony** — a 3rd and 5th above the lead, always inside the detected key.
- **BPM metronome** (40–240) with an optional **3-2-1 count-in** before recording.
- **Instant preview + WAV download** for the combined mix and each stem.
- **100% local processing** using the Web Audio API. Nothing is uploaded.

## How to use

1. Open the app (link above) in a modern browser (Chrome, Edge, Firefox, or Safari).
2. Either **upload** a vocal file or press **Record Live Vocal**.
   - Set your **Tempo**, and leave **3-2-1 count-in** and **Click during recording** checked if you want a guide.
   - Wear headphones so the click does not bleed into the microphone.
3. Leave the key on **Auto-Detect** or choose one manually.
4. Press **Generate 3-Part Harmony**.
5. Preview each stem, then download the WAVs you want.

## Tips for the best results

- Use a **clean, dry, solo vocal** — no backing track or reverb-heavy take.
- The tool assumes **one singer, one note at a time** (monophonic).
- Relative major/minor ambiguity is common; if the harmony sounds off, set the key manually.
- Downloaded stems are **centered and time-aligned** — pan the 3rd/5th in your DAW and add
  any micro-delay, doubling, or chorus there for a wider, more human stack. The combined
  preview applies a light L/R spread for blend.
- Longer clips take a little longer to analyze; the progress readout keeps you posted.

## Tech notes

- Plain **HTML / CSS / JavaScript**, no build step or framework.
- Monophonic pitch tracking (YIN) → duration-weighted chroma → Krumhansl–Schmuckler key matching.
- Harmony is **diatonic parallel harmony**: the 3rd and 5th are taken from the detected scale.
- Pitch shifting uses a pitch-period-synchronous wrap, so timing is preserved while the
  original pitch does not bleed into the harmony stems.
- Metronome uses a Web Audio look-ahead scheduler for stable timing.

## Run locally

Because everything is static, you can serve the folder with any tiny web server:

```bash
python -m http.server 8000
# then open http://localhost:8000
```

Opening `index.html` directly also works in most browsers, but a local server is
recommended for microphone permissions.

## Deploying to GitHub Pages

1. Push the files to the `main` branch.
2. In the repository, open **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**.
4. Select **`main`** and **`/ (root)`**, then **Save**.
5. The app will be live at `https://joshuaskyemusic.github.io/Chorus-Code/`.

## License

MIT
