'use strict';

/* ============================================================
   Chorus-Code — 3-Part Vocal Harmonizer
   Solo a cappella input: monophonic pitch tracking, global key
   detection, diatonic 3rd/5th harmony, local WAV export.
   ============================================================ */

/* ---------- musical constants ---------- */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// Krumhansl-Schmuckler key profiles
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const MAJOR_INTERVALS = [0, 2, 4, 5, 7, 9, 11];
const MINOR_INTERVALS = [0, 2, 3, 5, 7, 8, 10];

const ANALYSIS_SR = 11025;
const ANALYSIS_FRAME = 1024;
const ANALYSIS_HOP = 512;

/* ---------- DOM ---------- */

const $ = (id) => document.getElementById(id);

const fileInput = $('audioFile');
const fileNameEl = $('fileName');
const recordBtn = $('recordBtn');
const recordBtnText = $('recordBtnText');
const recTimer = $('recTimer');
const previewBox = $('previewBox');
const rawPreview = $('rawPreview');
const keySelect = $('keySelect');
const modeSelect = $('modeSelect');
const vol1 = $('vol1');
const vol2 = $('vol2');
const vol3 = $('vol3');
const v1Label = $('v1Label');
const v2Label = $('v2Label');
const v3Label = $('v3Label');
const generateBtn = $('generateBtn');
const statusBox = $('statusBox');
const resultsArea = $('resultsArea');
const stemsContainer = $('stemsContainer');
const detectedBadge = $('detectedBadge');
const bpmInput = $('bpmInput');
const countInToggle = $('countInToggle');
const metronomeToggle = $('metronomeToggle');
const beatDots = $('beatDots');
const countdownEl = $('countdown');
const countdownNum = $('countdownNum');

/* ---------- state ---------- */

let activeAudioBlob = null;
let previewUrl = null;
let isBusy = false;

// Per-blob analysis cache so changing the key does not re-decode or re-track.
const cache = {
  blob: null,
  sr: 0,
  duration: 0,
  mono: null,
  chroma: null,
  autoKey: null,
  midiTrack: null,
  f0Track: null,
  frameHop: 0,
  voicedFrames: 0,
  totalFrames: 0,
};

// Recording state machine
let recordState = 'idle'; // idle | requesting | countin | recording | stopping
let recStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let timerInterval = null;
let recordingSeconds = 0;

// Metronome / count-in
let guideCtx = null;
let guideMaster = null;
let guideTimer = null;
let guideNextTime = 0;
let guideBeat = 0;
let guideActive = false;
let guideVisualTimeouts = [];
let countInCanceller = null;

let stemUrls = [];

/* ---------- small helpers ---------- */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setStatus(message, kind) {
  statusBox.hidden = false;
  statusBox.textContent = message;
  statusBox.className = 'status' + (kind ? ' ' + kind : '');
}

function clearStatus() {
  statusBox.hidden = true;
  statusBox.textContent = '';
  statusBox.className = 'status';
}

function setProgress(message, fraction) {
  setStatus(`${message} ${Math.round(fraction * 100)}%`);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function pickMimeType() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

/* ---------- sliders ---------- */

function updateSliderFill(el) {
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const value = parseFloat(el.value) || 0;
  const pct = max === min ? 0 : ((value - min) / (max - min)) * 100;
  el.style.setProperty('--fill', pct + '%');
}

function bindSlider(el, labelEl) {
  const sync = () => {
    labelEl.textContent = el.value + '%';
    updateSliderFill(el);
  };
  el.addEventListener('input', sync);
  sync();
}

bindSlider(vol1, v1Label);
bindSlider(vol2, v2Label);
bindSlider(vol3, v3Label);

/* ============================================================
   Recording guide: Web Audio metronome + 3-2-1 count-in
   ============================================================ */

function getGuideCtx() {
  if (!guideCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    guideCtx = new Ctx();
    guideMaster = guideCtx.createGain();
    guideMaster.gain.value = 1;
    guideMaster.connect(guideCtx.destination);
  }
  if (guideCtx.state === 'suspended' && guideCtx.resume) {
    guideCtx.resume().catch(() => {});
  }
  return guideCtx;
}

function unmuteGuide() {
  const ctx = getGuideCtx();
  if (guideMaster) {
    guideMaster.gain.cancelScheduledValues(ctx.currentTime);
    guideMaster.gain.setValueAtTime(1, ctx.currentTime);
  }
}

function clickAt(time, accent) {
  const ctx = getGuideCtx();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(accent ? 1760 : 1174, time);
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.3, time + 0.003);
  gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.07);
  osc.connect(gain);
  gain.connect(guideMaster);
  osc.start(time);
  osc.stop(time + 0.09);
}

function flashDot(index) {
  if (!beatDots) return;
  const dot = beatDots.children[index % beatDots.children.length];
  if (!dot) return;
  dot.classList.add('on');
  setTimeout(() => dot.classList.remove('on'), 140);
}

function clearDots() {
  if (!beatDots) return;
  for (const dot of beatDots.children) dot.classList.remove('on');
}

function scheduleDot(time, index) {
  if (!guideCtx) return;
  const ms = Math.max(0, (time - guideCtx.currentTime) * 1000);
  guideVisualTimeouts.push(setTimeout(() => flashDot(index), ms));
}

function pulseCountdown(text) {
  countdownEl.hidden = false;
  countdownNum.textContent = text;
  countdownNum.classList.toggle('word', text.length > 1);
  countdownEl.classList.remove('pop');
  void countdownEl.offsetWidth; // restart the CSS animation
  countdownEl.classList.add('pop');
}

function hideCountdown() {
  countdownEl.hidden = true;
  countdownEl.classList.remove('pop');
}

/**
 * Plays a 3-2-1 count-in, then resolves with the "Go" downbeat.
 * Resolves 'cancelled' if the user cancels.
 */
function runCountIn(bpm) {
  return new Promise((resolve) => {
    const ctx = getGuideCtx();
    unmuteGuide();

    const beatDur = 60 / bpm;
    const start = ctx.currentTime + 0.2;
    const labels = ['3', '2', '1', 'Go!'];
    const timeouts = [];

    for (let i = 0; i < 4; i++) {
      const t = start + i * beatDur;
      clickAt(t, i === 3); // the 4th click is the accented downbeat
      const ms = Math.max(0, (t - ctx.currentTime) * 1000);
      timeouts.push(setTimeout(() => {
        pulseCountdown(labels[i]);
        flashDot(i % 4);
      }, ms));
    }

    const recordMs = Math.max(0, (start + 3 * beatDur - ctx.currentTime) * 1000);
    timeouts.push(setTimeout(() => {
      timeouts.push(setTimeout(hideCountdown, 550));
      resolve('done');
    }, recordMs));

    countInCanceller = () => {
      timeouts.forEach(clearTimeout);
      countInCanceller = null;
      hideCountdown();
      clearDots();
      resolve('cancelled');
    };
  });
}

/**
 * Keeps a click going at the given BPM. `startBeat` controls accents:
 * beats divisible by 4 are accented (4/4 feel).
 */
function startMetronome(bpm, nextTime, startBeat) {
  const ctx = getGuideCtx();
  unmuteGuide();
  const beatDur = 60 / bpm;

  guideActive = true;
  guideBeat = startBeat || 0;
  guideNextTime = nextTime || (ctx.currentTime + 0.08);

  const tickMetronome = () => {
    if (!guideActive) return;
    while (guideNextTime < ctx.currentTime + 0.2) {
      const beat = guideBeat;
      clickAt(guideNextTime, beat % 4 === 0);
      scheduleDot(guideNextTime, beat % 4);
      guideNextTime += beatDur;
      guideBeat += 1;
    }
  };

  tickMetronome();
  guideTimer = setInterval(tickMetronome, 25);
}

function stopGuide() {
  guideActive = false;
  if (guideTimer) {
    clearInterval(guideTimer);
    guideTimer = null;
  }
  for (const t of guideVisualTimeouts) clearTimeout(t);
  guideVisualTimeouts = [];
  hideCountdown();
  clearDots();
  if (guideCtx && guideMaster) {
    guideMaster.gain.cancelScheduledValues(guideCtx.currentTime);
    guideMaster.gain.setValueAtTime(0, guideCtx.currentTime);
  }
}

function readBpm() {
  let value = parseInt(bpmInput.value, 10);
  if (!Number.isFinite(value)) value = 90;
  value = clamp(value, 40, 240);
  bpmInput.value = value;
  return value;
}

function setGuideEnabled(enabled) {
  bpmInput.disabled = !enabled;
  countInToggle.disabled = !enabled;
  metronomeToggle.disabled = !enabled;
  fileInput.disabled = !enabled;
}

/* ============================================================
   Capture
   ============================================================ */

function setCapturedAudio(blob, label) {
  activeAudioBlob = blob;
  fileNameEl.textContent = label;

  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(blob);
  rawPreview.src = previewUrl;
  previewBox.hidden = false;

  generateBtn.disabled = false;
  resultsArea.hidden = true;
  stemsContainer.innerHTML = '';
  revokeStemUrls();
  detectedBadge.textContent = 'Key: —';
  clearStatus();
}

fileInput.addEventListener('change', () => {
  if (!fileInput.files || fileInput.files.length === 0) return;
  const file = fileInput.files[0];
  setCapturedAudio(file, file.name);
  fileInput.value = ''; // allow re-selecting the same file
});

function stopStream() {
  if (recStream) {
    recStream.getTracks().forEach((track) => track.stop());
    recStream = null;
  }
}

/** Turns the many getUserMedia/MediaRecorder failures into an actionable message. */
function describeRecordingError(err) {
  if (!window.isSecureContext) {
    return 'Microphone recording needs a secure page (HTTPS or localhost). Open the hosted site or run a local server, then try again.';
  }

  const name = err && err.name ? err.name : '';
  const detail = err && err.message ? err.message : String(err);
  const inPreview = window.self !== window.top;
  const previewHint = inPreview
    ? ' If you are inside a preview pane, open the app in a full browser tab — previews often block the mic.'
    : '';

  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone permission was blocked. Allow the mic from the browser address bar, then try again.' + previewHint;
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found. Plug in or enable an input device, then try again.' + previewHint;
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The microphone is busy or blocked by the system. Close other apps using it, check your OS privacy settings, then try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'This microphone does not support the requested settings. Try another input device.';
  }
  if (name === 'AbortError') {
    return 'The microphone was interrupted. Try again.';
  }
  return 'Could not start recording: ' + detail;
}

function checkRecordingSupport() {
  const hint = document.querySelector('.record-hint');
  if (!hint) return;

  if (!window.isSecureContext) {
    hint.textContent = 'Recording needs HTTPS or localhost. Open the hosted site or run a local server to enable the mic.';
  } else if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    hint.textContent = 'The microphone is not available here. Open the app in a full browser tab (not a preview pane).';
  } else if (typeof MediaRecorder === 'undefined') {
    hint.textContent = 'This browser cannot record audio. Try Chrome, Edge, Firefox or Safari, or upload a file instead.';
  } else if (window.self !== window.top) {
    hint.textContent = 'If the mic is blocked in this preview pane, open the app in a full browser tab to record.';
  }
}

function setRecordingUiIdle() {
  recordBtn.classList.remove('recording', 'counting');
  recordBtnText.textContent = 'Record Live Vocal';
  recordState = 'idle';
  setGuideEnabled(true);
  generateBtn.disabled = !activeAudioBlob || isBusy;
  document.body.classList.remove('is-recording', 'is-counting');
}

function cancelCountIn() {
  if (recordState !== 'countin') return;
  recordState = 'cancelling';
  if (countInCanceller) countInCanceller();
}

function finalizeRecording() {
  if (recordState === 'idle') return;

  clearInterval(timerInterval);
  timerInterval = null;
  stopGuide();
  stopStream();

  const type = (mediaRecorder && mediaRecorder.mimeType) || 'audio/webm';
  mediaRecorder = null;

  const blob = new Blob(recordedChunks, { type });
  recordedChunks = [];

  recordBtn.classList.remove('recording', 'counting');
  recordBtnText.textContent = 'Record Live Vocal';
  recordState = 'idle';
  setGuideEnabled(true);
  document.body.classList.remove('is-recording', 'is-counting');

  if (!blob.size) {
    setStatus('No audio was captured. Try recording again.', 'error');
    generateBtn.disabled = !activeAudioBlob || isBusy;
    return;
  }

  setCapturedAudio(blob, `Live Recording (${recTimer.textContent})`);
  setStatus('Recording captured. Choose a key or leave it on auto, then generate.');
}

function stopRecording() {
  if (recordState !== 'recording') return;
  recordState = 'stopping';
  stopGuide();
  document.body.classList.remove('is-recording');

  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try {
      mediaRecorder.stop();
    } catch (err) {
      finalizeRecording();
    }
  } else {
    finalizeRecording();
  }
}

async function startRecording() {
  if (recordState !== 'idle') return;

  const bpm = readBpm();
  const useCountIn = countInToggle.checked;
  const useMetronome = metronomeToggle.checked;

  recordState = 'requesting';
  setGuideEnabled(false);
  generateBtn.disabled = true;

  try {
    // Create/resume the click context inside the user gesture.
    if (useCountIn || useMetronome) getGuideCtx();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone access is not available in this browser or context.');
    }

    setStatus('Requesting microphone…');
    recStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    if (recordState !== 'requesting') {
      stopStream();
      setRecordingUiIdle();
      return;
    }

    if (typeof MediaRecorder === 'undefined') {
      throw new Error('This browser does not support in-browser recording. Try a current Chrome, Edge, Firefox or Safari, or upload a file instead.');
    }

    const mimeType = pickMimeType();
    mediaRecorder = mimeType
      ? new MediaRecorder(recStream, { mimeType })
      : new MediaRecorder(recStream);

    recordedChunks = [];
    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) recordedChunks.push(event.data);
    };
    mediaRecorder.onerror = (event) => {
      clearInterval(timerInterval);
      timerInterval = null;
      stopGuide();
      stopStream();
      setRecordingUiIdle();
      const message = event.error && event.error.message ? event.error.message : 'Unknown recording error.';
      setStatus('Recording error: ' + message, 'error');
    };
    mediaRecorder.onstop = finalizeRecording;

    if (useCountIn) {
      recordState = 'countin';
      recordBtnText.textContent = 'Cancel Count-in';
      recordBtn.classList.add('counting');
      document.body.classList.add('is-counting');
      setStatus(`Count-in · ${bpm} BPM · 3-2-1`);
      const result = await runCountIn(bpm);
      countInCanceller = null;
      recordBtn.classList.remove('counting');
      document.body.classList.remove('is-counting');

      if (result === 'cancelled' || recordState !== 'countin') {
        stopGuide();
        stopStream();
        setRecordingUiIdle();
        setStatus('Count-in cancelled.');
        return;
      }
    }

    mediaRecorder.start();
    recordState = 'recording';
    recordBtn.classList.add('recording');
    recordBtnText.textContent = 'Stop Recording';
    document.body.classList.add('is-recording');

    recordingSeconds = 0;
    recTimer.textContent = '00:00';
    timerInterval = setInterval(() => {
      recordingSeconds += 1;
      const m = String(Math.floor(recordingSeconds / 60)).padStart(2, '0');
      const s = String(recordingSeconds % 60).padStart(2, '0');
      recTimer.textContent = `${m}:${s}`;
    }, 1000);

    if (useMetronome) {
      const ctx = getGuideCtx();
      const beatDur = 60 / bpm;
      if (useCountIn) {
        // "Go" was the downbeat; continue the grid on the next beat.
        startMetronome(bpm, ctx.currentTime + beatDur, 1);
      } else {
        startMetronome(bpm, ctx.currentTime + 0.08, 0);
      }
    }

    setStatus('Recording… click Stop when you are done.');
  } catch (err) {
    stopGuide();
    stopStream();
    setRecordingUiIdle();
    setStatus(describeRecordingError(err), 'error');
  }
}

recordBtn.addEventListener('click', () => {
  if (recordState === 'recording') stopRecording();
  else if (recordState === 'countin') cancelCountIn();
  else if (recordState === 'idle') startRecording();
});

/* ============================================================
   Pitch + key analysis
   ============================================================ */

/** Box-filter downsample, which also acts as a crude anti-alias filter. */
function downsampleForAnalysis(mono, sampleRate, targetRate) {
  if (sampleRate <= targetRate) return mono;
  const ratio = sampleRate / targetRate;
  const outLength = Math.floor(mono.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(mono.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += mono[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

/**
 * YIN-style pitch detector for a monophonic frame.
 * Returns Hz, or -1 for silence/unvoiced.
 */
function detectPitchYIN(frame, sampleRate) {
  const n = frame.length;
  let rms = 0;
  for (let i = 0; i < n; i++) rms += frame[i] * frame[i];
  rms = Math.sqrt(rms / n);
  if (rms < 0.008) return -1;

  const minTau = Math.max(2, Math.floor(sampleRate / 1100));
  const maxTau = Math.min(n - 2, Math.floor(sampleRate / 75));
  if (maxTau <= minTau) return -1;

  const diff = new Float32Array(maxTau + 2);
  for (let tau = minTau; tau <= maxTau; tau++) {
    let sum = 0;
    const limit = n - tau;
    for (let i = 0; i < limit; i++) {
      const d = frame[i] - frame[i + tau];
      sum += d * d;
    }
    diff[tau] = sum;
  }

  // cumulative mean normalized difference (YIN)
  let running = 0;
  for (let tau = minTau; tau <= maxTau; tau++) {
    running += diff[tau];
    const count = tau - minTau + 1;
    diff[tau] = (diff[tau] * count) / (running || 1);
  }

  const threshold = 0.15;
  let tauEstimate = -1;
  for (let tau = minTau; tau <= maxTau; tau++) {
    if (diff[tau] < threshold) {
      while (tau + 1 <= maxTau && diff[tau + 1] < diff[tau]) tau += 1;
      tauEstimate = tau;
      break;
    }
  }

  if (tauEstimate === -1) {
    let best = Infinity;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (diff[tau] < best) {
        best = diff[tau];
        tauEstimate = tau;
      }
    }
    if (tauEstimate === -1 || best > 0.6) return -1;
  }

  // parabolic interpolation around the chosen period
  if (tauEstimate > minTau && tauEstimate < maxTau) {
    const s0 = diff[tauEstimate - 1];
    const s1 = diff[tauEstimate];
    const s2 = diff[tauEstimate + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (denom !== 0) tauEstimate += (s2 - s0) / denom;
  }

  if (tauEstimate <= 0) return -1;
  const hz = sampleRate / tauEstimate;
  return hz >= 70 && hz <= 1200 ? hz : -1;
}

function rotateProfile(profile, root) {
  const out = new Array(12);
  for (let i = 0; i < 12; i++) out[i] = profile[(i - root + 12) % 12];
  return out;
}

function pearson(x, y) {
  let mx = 0;
  let my = 0;
  for (let i = 0; i < 12; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= 12;
  my /= 12;

  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < 12; i++) {
    const a = x[i] - mx;
    const b = y[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  return num / Math.sqrt(dx * dy || 1);
}

/** Best key for a chroma vector, with a margin for confidence. */
function detectKey(chroma) {
  let bestRoot = 0;
  let bestMode = 'major';
  let bestScore = -Infinity;
  let secondScore = -Infinity;

  for (let root = 0; root < 12; root++) {
    const majorScore = pearson(chroma, rotateProfile(MAJOR_PROFILE, root));
    const minorScore = pearson(chroma, rotateProfile(MINOR_PROFILE, root));

    for (const entry of [{ mode: 'major', score: majorScore }, { mode: 'minor', score: minorScore }]) {
      if (entry.score > bestScore) {
        secondScore = bestScore;
        bestScore = entry.score;
        bestRoot = root;
        bestMode = entry.mode;
      } else if (entry.score > secondScore) {
        secondScore = entry.score;
      }
    }
  }

  return { root: bestRoot, mode: bestMode, score: bestScore, margin: bestScore - secondScore };
}

function detectModeForRoot(chroma, root) {
  const major = pearson(chroma, rotateProfile(MAJOR_PROFILE, root));
  const minor = pearson(chroma, rotateProfile(MINOR_PROFILE, root));
  return major >= minor
    ? { mode: 'major', score: major, margin: Math.abs(major - minor) }
    : { mode: 'minor', score: minor, margin: Math.abs(major - minor) };
}

function detectRootForMode(chroma, mode) {
  const profile = mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
  let bestRoot = 0;
  let bestScore = -Infinity;
  let secondScore = -Infinity;
  for (let root = 0; root < 12; root++) {
    const score = pearson(chroma, rotateProfile(profile, root));
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestRoot = root;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  return { root: bestRoot, score: bestScore, margin: bestScore - secondScore };
}

function medianOfThree(values) {
  const out = new Int16Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const a = values[Math.max(0, i - 1)];
    const b = values[i];
    const c = values[Math.min(values.length - 1, i + 1)];
    out[i] = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
  }
  return out;
}

/**
 * Tracks the monophonic vocal and estimates a global key.
 * Returns a midi track at ANALYSIS_HOP resolution plus the chroma vector.
 */
async function analyzeAudio(mono, sampleRate, onProgress) {
  const targetRate = Math.min(ANALYSIS_SR, sampleRate);
  const ds = targetRate === sampleRate ? mono : downsampleForAnalysis(mono, sampleRate, targetRate);

  const frameSize = ANALYSIS_FRAME;
  const hop = ANALYSIS_HOP;
  const frameCount = ds.length > frameSize
    ? Math.floor((ds.length - frameSize) / hop) + 1
    : 0;

  const midi = new Int16Array(Math.max(0, frameCount));
  midi.fill(-1);
  const f0s = new Float32Array(Math.max(0, frameCount));
  f0s.fill(-1);

  const chroma = new Float64Array(12);
  let voiced = 0;

  for (let f = 0; f < frameCount; f++) {
    const offset = f * hop;
    const slice = ds.subarray(offset, offset + frameSize);
    const hz = detectPitchYIN(slice, targetRate);

    if (hz > 0) {
      const note = Math.round(69 + 12 * Math.log2(hz / 440));
      if (note >= 36 && note <= 96) {
        midi[f] = note;
        f0s[f] = hz;
        chroma[(((note % 12) + 12) % 12)] += 1;
        voiced += 1;
      }
    }

    if ((f & 127) === 0) {
      if (onProgress) onProgress(frameCount ? f / frameCount : 1);
      await tick();
    }
  }

  let totalChroma = 0;
  for (let i = 0; i < 12; i++) totalChroma += chroma[i];

  let autoKey = null;
  if (voiced >= 10 && totalChroma > 0) {
    autoKey = detectKey(chroma);
  }

  // Fill gaps for the pitch-ratio track, then remove single-frame flickers.
  const filled = new Int16Array(Math.max(0, frameCount));
  filled.fill(-1);

  let last = -1;
  for (let i = 0; i < frameCount; i++) {
    if (midi[i] >= 0) last = midi[i];
    filled[i] = last;
  }

  let next = -1;
  for (let i = frameCount - 1; i >= 0; i--) {
    if (midi[i] >= 0) next = midi[i];
    if (filled[i] < 0) filled[i] = next;
  }

  for (let i = 0; i < frameCount; i++) {
    if (filled[i] < 0) filled[i] = 60;
  }

  const smoothed = frameCount > 0 ? medianOfThree(filled) : filled;
  const frameHopInSource = Math.max(1, Math.round(sampleRate * hop / targetRate));

  return {
    chroma,
    autoKey,
    midi: smoothed,
    f0: f0s,
    frameHop: frameHopInSource,
    voiced,
    totalFrames: frameCount,
  };
}

/* ============================================================
   Diatonic harmony
   ============================================================ */

/**
 * Builds semitone-shift lookup tables for the 3rd and 5th above
 * each pitch class, inside the given key.
 */
function buildShiftLookup(root, mode) {
  const intervals = mode === 'major' ? MAJOR_INTERVALS : MINOR_INTERVALS;
  const scale = intervals.map((iv) => (root + iv) % 12);

  const shift3 = new Array(12).fill(0);
  const shift5 = new Array(12).fill(0);

  for (let note = 0; note < 12; note++) {
    let degree = scale.indexOf(note);
    if (degree === -1) {
      // Chromatic note: borrow the degree of the note a semitone below.
      degree = scale.indexOf((note + 11) % 12);
    }
    if (degree === -1) degree = 0;

    const third = scale[(degree + 2) % 7];
    const fifth = scale[(degree + 4) % 7];
    shift3[note] = (third - note + 12) % 12;
    shift5[note] = (fifth - note + 12) % 12;
  }

  return { shift3, shift5 };
}

/**
 * Pitch-period-synchronous shifter.
 *
 * The read pointer advances at `ratio` samples per output sample, which
 * multiplies the sung pitch by `ratio`. To keep the clip's length intact the
 * pointer is wrapped back by whole source periods: because the vocal is
 * quasi-periodic, wrapping by exactly one period lands on the same point of
 * the waveform, so there is no click and no residual original pitch.
 *
 * `ratioTrack` and `periodTrack` hold one value per analysis frame (period in
 * source samples), interpolated here; `frameHop` is the frame hop in samples.
 */
function pitchShiftTrack(input, sampleRate, ratioTrack, periodTrack, frameHop) {
  const len = input.length;
  const output = new Float32Array(len);
  const trackLen = ratioTrack.length;
  if (!trackLen || !len) return output;

  const fallbackPeriod = sampleRate / 220;
  const last = len - 1;
  let read = 0;

  for (let o = 0; o < len; o++) {
    const idxF = o / frameHop;
    const i0 = Math.min(trackLen - 1, Math.floor(idxF));
    const i1 = Math.min(trackLen - 1, i0 + 1);
    const frac = idxF - i0;

    const ratio = ratioTrack[i0] + (ratioTrack[i1] - ratioTrack[i0]) * frac;
    let period = periodTrack[i0] + (periodTrack[i1] - periodTrack[i0]) * frac;
    if (!(period > 2) || !Number.isFinite(period)) period = fallbackPeriod;

    read += ratio;

    const drift = read - o;
    if (drift >= period) {
      read -= Math.floor(drift / period) * period;
    }

    const r0 = Math.floor(read);
    const f = read - r0;
    if (r0 >= 0 && r0 < last) {
      output[o] = input[r0] + (input[r0 + 1] - input[r0]) * f;
    } else if (r0 >= 0 && r0 <= last) {
      output[o] = input[r0];
    }
  }

  return output;
}

/* ============================================================
   Rendering / export
   ============================================================ */

/**
 * Adds warmth EQ and a gentle low-pass to a mono vocal and returns stereo.
 * Deliberately centered and time-aligned: the exported stems are meant to be
 * panned, doubled and widened by the user inside their DAW.
 */
async function shapeVocalWarmth(monoData, sampleRate) {
  const tail = Math.floor(sampleRate * 0.06);
  const ctx = new OfflineAudioContext(2, monoData.length + tail, sampleRate);
  const buffer = ctx.createBuffer(1, monoData.length, sampleRate);
  buffer.copyToChannel(monoData, 0);

  const source = ctx.createBufferSource();
  source.buffer = buffer;

  const warmth = ctx.createBiquadFilter();
  warmth.type = 'peaking';
  warmth.frequency.value = 250;
  warmth.Q.value = 1.1;
  warmth.gain.value = 3.5;

  const deHarsh = ctx.createBiquadFilter();
  deHarsh.type = 'lowpass';
  deHarsh.frequency.value = 4800;

  source.connect(warmth);
  warmth.connect(deHarsh);
  deHarsh.connect(ctx.destination);

  source.start(0);
  return ctx.startRendering();
}

/**
 * Sums the three centered stems into a stereo blend. Panning is applied here
 * only for the combined preview; the individual stems stay in the middle.
 * `pans` is [root, third, fifth] in the range -1..1 (constant-power).
 */
function mixStems(rootBuffer, thirdBuffer, fifthBuffer, gains, sampleRate, pans) {
  const length = Math.min(rootBuffer.length, thirdBuffer.length, fifthBuffer.length);
  const ctx = new OfflineAudioContext(2, length, sampleRate);
  const output = ctx.createBuffer(2, length, sampleRate);

  const sources = [
    { data: rootBuffer.getChannelData(0), gain: gains[0], pan: (pans && pans[0]) || 0 },
    { data: thirdBuffer.getChannelData(0), gain: gains[1], pan: (pans && pans[1]) || 0 },
    { data: fifthBuffer.getChannelData(0), gain: gains[2], pan: (pans && pans[2]) || 0 },
  ].map((s) => {
    const angle = (clamp(s.pan, -1, 1) + 1) * (Math.PI / 4);
    return { data: s.data, left: Math.cos(angle) * s.gain, right: Math.sin(angle) * s.gain };
  });

  const left = output.getChannelData(0);
  const right = output.getChannelData(1);
  let peak = 0;

  for (let i = 0; i < length; i++) {
    let l = 0;
    let r = 0;
    for (const s of sources) {
      const v = s.data[i];
      l += v * s.left;
      r += v * s.right;
    }
    left[i] = l;
    right[i] = r;
    const abs = Math.max(l < 0 ? -l : l, r < 0 ? -r : r);
    if (abs > peak) peak = abs;
  }

  if (peak > 0.95) {
    const norm = 0.95 / peak;
    for (let i = 0; i < length; i++) {
      left[i] *= norm;
      right[i] *= norm;
    }
  }

  return output;
}

function audioBufferToWavBlob(buffer) {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const dataLength = buffer.length * numChannels * 2;
  const arrayBuffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(arrayBuffer);

  const writeString = (offset, string) => {
    for (let i = 0; i < string.length; i++) view.setUint8(offset + i, string.charCodeAt(i));
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataLength, true);

  const channels = [];
  for (let c = 0; c < numChannels; c++) channels.push(buffer.getChannelData(c));

  let offset = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function revokeStemUrls() {
  for (const url of stemUrls) URL.revokeObjectURL(url);
  stemUrls = [];
}

function renderStems(items) {
  revokeStemUrls();
  stemsContainer.innerHTML = '';

  for (const item of items) {
    const blob = audioBufferToWavBlob(item.buffer);
    const url = URL.createObjectURL(blob);
    stemUrls.push(url);

    const card = document.createElement('div');
    card.className = 'stem-card';

    const header = document.createElement('div');
    header.className = 'stem-header';

    const meta = document.createElement('div');
    meta.className = 'stem-meta';

    const title = document.createElement('span');
    title.className = 'stem-title';
    title.textContent = item.title;

    const sub = document.createElement('span');
    sub.className = 'stem-sub';
    sub.textContent = `${item.note} · ${formatBytes(blob.size)}`;

    meta.appendChild(title);
    meta.appendChild(sub);

    const download = document.createElement('a');
    download.className = 'dl-btn';
    download.href = url;
    download.download = item.file;
    download.textContent = 'Download WAV';

    header.appendChild(meta);
    header.appendChild(download);

    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = url;
    audio.setAttribute('aria-label', item.title + ' preview');

    card.appendChild(header);
    card.appendChild(audio);
    stemsContainer.appendChild(card);
  }
}

function confidenceLabel(margin) {
  if (margin >= 0.08) return 'strong';
  if (margin >= 0.035) return 'fair';
  return 'low';
}

/* ============================================================
   Generate
   ============================================================ */

async function decodeAndCache(blob) {
  setStatus('Decoding audio…');
  await tick();

  const arrayBuffer = await blob.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();

  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } finally {
    if (ctx.close) {
      const closing = ctx.close();
      if (closing && closing.catch) closing.catch(() => {});
    }
  }

  if (decoded.duration < 0.4) {
    throw new Error('That clip is too short — use at least one second of audio.');
  }
  if (decoded.duration > 600) {
    throw new Error('That clip is longer than 10 minutes. Please use a clip under 10 minutes.');
  }

  const channels = decoded.numberOfChannels;
  const mono = new Float32Array(decoded.length);
  for (let c = 0; c < channels; c++) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < decoded.length; i++) mono[i] += data[i] / channels;
  }

  cache.blob = blob;
  cache.sr = decoded.sampleRate;
  cache.duration = decoded.duration;
  cache.mono = mono;
  cache.chroma = null;
  cache.autoKey = null;
  cache.midiTrack = null;
  cache.f0Track = null;
  cache.frameHop = 0;
}

generateBtn.addEventListener('click', async () => {
  if (!activeAudioBlob || isBusy) return;

  isBusy = true;
  generateBtn.disabled = true;
  recordBtn.disabled = true;
  resultsArea.hidden = true;
  stemsContainer.innerHTML = '';
  revokeStemUrls();
  clearStatus();
  document.body.classList.add('is-processing');

  try {
    if (cache.blob !== activeAudioBlob) {
      await decodeAndCache(activeAudioBlob);
    }

    if (!cache.chroma) {
      setStatus('Listening to the melody… 0%');
      const analysis = await analyzeAudio(cache.mono, cache.sr, (fraction) => {
        setProgress('Listening to the melody…', fraction);
      });
      cache.chroma = analysis.chroma;
      cache.autoKey = analysis.autoKey;
      cache.midiTrack = analysis.midi;
      cache.f0Track = analysis.f0;
      cache.frameHop = analysis.frameHop;
      cache.voicedFrames = analysis.voiced;
      cache.totalFrames = analysis.totalFrames;
    }

    const keyValue = keySelect.value;
    const modeValue = modeSelect.value;
    const wantsAutoKey = keyValue === 'Auto';
    const wantsAutoMode = modeValue === 'Auto';

    let root;
    let mode;
    let confidence = null;

    if (wantsAutoKey || wantsAutoMode) {
      if (wantsAutoKey && wantsAutoMode) {
        if (!cache.autoKey) {
          throw new Error('Could not detect a stable pitch. Try a cleaner take, or choose the key manually.');
        }
        root = cache.autoKey.root;
        mode = cache.autoKey.mode;
        confidence = cache.autoKey.margin;
      } else if (wantsAutoKey) {
        if (!cache.autoKey) {
          throw new Error('Could not detect a stable pitch. Choose the key manually, or try a cleaner take.');
        }
        mode = modeValue;
        const detected = detectRootForMode(cache.chroma, mode);
        root = detected.root;
        confidence = detected.margin;
      } else {
        root = parseInt(keyValue, 10);
        if (!Number.isFinite(root)) root = 0;
        const detected = detectModeForRoot(cache.chroma, root);
        mode = detected.mode;
        confidence = detected.margin;
      }
    } else {
      root = parseInt(keyValue, 10);
      if (!Number.isFinite(root)) root = 0;
      mode = modeValue;
    }

    const shift = buildShiftLookup(root, mode);
    const trackLength = cache.midiTrack.length;
    const ratios3 = new Float32Array(trackLength);
    const ratios5 = new Float32Array(trackLength);
    const periodTrack = new Float32Array(trackLength);

    // The wrap point uses the *true* tracked f0 where available (so the
    // period is accurate), falling back to the quantized note otherwise.
    let lastPeriod = cache.sr / 220;
    for (let i = 0; i < trackLength; i++) {
      const pitchClass = ((cache.midiTrack[i] % 12) + 12) % 12;
      ratios3[i] = Math.pow(2, shift.shift3[pitchClass] / 12);
      ratios5[i] = Math.pow(2, shift.shift5[pitchClass] / 12);

      let hz = cache.f0Track ? cache.f0Track[i] : 0;
      if (!(hz > 0)) {
        const note = cache.midiTrack[i];
        hz = note >= 0 ? 440 * Math.pow(2, (note - 69) / 12) : 0;
      }
      if (hz > 40 && hz < 1500) lastPeriod = cache.sr / hz;
      periodTrack[i] = lastPeriod;
    }

    setStatus('Synthesizing the 3rd harmony…');
    await tick();
    let raw = pitchShiftTrack(cache.mono, cache.sr, ratios3, periodTrack, cache.frameHop);

    setStatus('Shaping the 3rd…');
    await tick();
    const stem3 = await shapeVocalWarmth(raw, cache.sr);
    raw = null;

    setStatus('Synthesizing the 5th harmony…');
    await tick();
    raw = pitchShiftTrack(cache.mono, cache.sr, ratios5, periodTrack, cache.frameHop);

    setStatus('Shaping the 5th…');
    await tick();
    const stem5 = await shapeVocalWarmth(raw, cache.sr);
    raw = null;

    setStatus('Preparing the lead vocal…');
    await tick();
    const stemRoot = await shapeVocalWarmth(cache.mono, cache.sr);

    setStatus('Mixing the 3-part harmony…');
    await tick();
    const gains = [
      parseInt(vol1.value, 10) / 100,
      parseInt(vol2.value, 10) / 100,
      parseInt(vol3.value, 10) / 100,
    ];
    // Width only in the preview blend; the downloaded stems stay centered.
    const mix = mixStems(stemRoot, stem3, stem5, gains, cache.sr, [0, -0.3, 0.3]);

    renderStems([
      { title: 'Combined 3-Part Harmony', file: 'combined_3part_harmony.wav', note: 'Preview blend · 3rd left / 5th right', buffer: mix },
      { title: 'Stem 1 — Root (Lead)', file: 'stem_1_root.wav', note: 'Centered · your dry lead vocal', buffer: stemRoot },
      { title: 'Stem 2 — 3rd Harmony', file: 'stem_2_third.wav', note: 'Centered · pan left in your DAW', buffer: stem3 },
      { title: 'Stem 3 — 5th Harmony', file: 'stem_3_fifth.wav', note: 'Centered · pan right in your DAW', buffer: stem5 },
    ]);

    const keyText = `${NOTE_NAMES[root]} ${mode === 'major' ? 'Major' : 'Minor'}`;
    const source = (!wantsAutoKey && !wantsAutoMode)
      ? 'manual'
      : `auto · ${confidenceLabel(confidence == null ? 0 : confidence)}`;
    detectedBadge.textContent = `Key used: ${keyText} · ${source}`;

    resultsArea.hidden = false;

    if (confidence != null && confidence < 0.035) {
      setStatus(
        `Done — stems are ready, but the key was ambiguous. Detected ${keyText}; double-check it or pick the key manually for a cleaner harmony.`,
        'warn'
      );
    } else {
      setStatus('Done — preview or download your harmony stems below.', 'done');
    }
  } catch (err) {
    const message = err && err.message ? err.message : 'Something went wrong while processing the audio.';
    setStatus(message, 'error');
  } finally {
    document.body.classList.remove('is-processing');
    isBusy = false;
    generateBtn.disabled = !activeAudioBlob;
    recordBtn.disabled = false;
  }
});

/* ---------- init ---------- */

setGuideEnabled(true);
readBpm();
checkRecordingSupport();
