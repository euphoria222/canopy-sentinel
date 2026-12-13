/* Canopy Sentinel — in-browser detector.
 * Runs the SAME ONNX models as the Python edge node, entirely client-side via
 * onnxruntime-web. Captures the mic, builds the exact log-mel the models expect
 * (reflect-pad → periodic Hann → rfft → mel filterbank → dB), normalizes per
 * model, runs inference, applies the F1 thresholds + cross-domain gate + mute,
 * and POSTs detections to the shared dashboard's /ingest. No install needed.
 *
 * The signal chain mirrors edge/inference.py byte-for-byte (same constants, same
 * mel_fb.npy shipped as mel_fb.bin, same ONNX files) and is validated against the
 * Python output via window.__validate().
 */
const CFG_URL = "/static/models/models.json";
let CFG = null, MEL_FB = null, SESSIONS = [];

// ---------- DSP (matches edge/inference.py) ----------
function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len >> 1; k++) {
        const a = i + k, b = i + k + (len >> 1);
        const vr = re[b] * cr - im[b] * ci, vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr; im[b] = im[a] - vi;
        re[a] = re[a] + vr; im[a] = im[a] + vi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

let _hann = null;
function hann(n) {
  if (_hann && _hann.length === n) return _hann;
  _hann = new Float32Array(n);
  for (let i = 0; i < n; i++) _hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
  return _hann;
}

// reflect-pad like np.pad(mode="reflect"): mirror about the edge sample (no repeat)
function reflectPad(x, pad) {
  const n = x.length, out = new Float32Array(n + 2 * pad);
  for (let i = 0; i < pad; i++) out[i] = x[pad - i];            // left
  out.set(x, pad);                                              // middle
  for (let i = 0; i < pad; i++) out[pad + n + i] = x[n - 2 - i]; // right
  return out;
}

// window (win_samples,) -> Float32 (n_mels*t_frames), dB log-mel, row-major [mel, t]
function logmel(win) {
  const { n_fft, hop_length, t_frames, n_mels, log_offset } = CFG;
  const pad = n_fft >> 1;
  const x = reflectPad(win, pad);
  const w = hann(n_fft);
  const re = new Float32Array(n_fft), im = new Float32Array(n_fft);
  const nFreq = (n_fft >> 1) + 1;                 // 513
  const power = new Float32Array(nFreq * t_frames); // [freq, t]
  for (let t = 0; t < t_frames; t++) {
    const off = t * hop_length;
    for (let k = 0; k < n_fft; k++) { re[k] = x[off + k] * w[k]; im[k] = 0; }
    fftInPlace(re, im);
    for (let f = 0; f < nFreq; f++) power[f * t_frames + t] = re[f] * re[f] + im[f] * im[f];
  }
  // mel = mel_fb.T @ power  -> [n_mels, t]; mel_fb is [nFreq, n_mels] row-major
  const mel = new Float32Array(n_mels * t_frames);
  for (let m = 0; m < n_mels; m++) {
    for (let f = 0; f < nFreq; f++) {
      const fbv = MEL_FB[f * n_mels + m];
      if (fbv === 0) continue;
      const prow = f * t_frames;
      const mrow = m * t_frames;
      for (let t = 0; t < t_frames; t++) mel[mrow + t] += fbv * power[prow + t];
    }
  }
  for (let i = 0; i < mel.length; i++) mel[i] = 10 * Math.log10(mel[i] + log_offset);
  return mel; // [n_mels, t] dB
}

async function runModels(melDb) {
  const { n_mels, t_frames } = CFG;
  const out = [];
  for (let mi = 0; mi < SESSIONS.length; mi++) {
    const m = CFG.models[mi];
    const norm = new Float32Array(melDb.length);
    for (let i = 0; i < melDb.length; i++) norm[i] = (melDb[i] - m.mean) / m.std;
    const tensor = new ort.Tensor("float32", norm, [1, 1, n_mels, t_frames]);
    const res = await SESSIONS[mi].sess.run({ [m.input_name]: tensor });
    const probs = res[Object.keys(res)[0]].data; // probabilities
    out.push({ model: m, probs });
  }
  return out;
}

// ---------- detection logic (matches detections + arbitrate_cross_domain) ----------
function collectDetections(modelOuts) {
  const muted = new Set(CFG.mute || []);
  const scale = CFG.thr_scale;
  const win = [];
  modelOuts.forEach((mo, mi) => {
    mo.model.classes.forEach((c, ci) => {
      if (muted.has(c)) return;
      const eff = mo.model.f1[c] * scale;
      const p = mo.probs[ci];
      if (p >= eff) win.push({ mi, species: c, conf: p, thr: eff });
    });
  });
  // cross-domain dominance gate (only arbitrates BETWEEN models)
  if (modelOuts.length > 1 && win.length > 1) {
    const kept = [];
    for (const d of win) {
      let otherMax = 0;
      for (const o of win) if (o.mi !== d.mi && o.conf > otherMax) otherMax = o.conf;
      if (otherMax >= CFG.cross_domain_min && (otherMax - d.conf) >= CFG.cross_domain_margin) continue;
      kept.push(d);
    }
    return kept;
  }
  return win;
}

// ---------- audio capture ----------
let audioCtx = null, ring = null, ringFill = 0, ctxRate = 48000, capturing = false, lastProc = 0;
let heartTimer = null, node = "node-02", appBase = "";

function resampleTo(src, srcRate, dstLen) {
  const out = new Float32Array(dstLen);
  const ratio = (src.length - 1) / (dstLen - 1);
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio, i0 = pos | 0, frac = pos - i0;
    const i1 = i0 + 1 < src.length ? i0 + 1 : i0;
    const a = src[i0], b = src[i1];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

async function post(path, body) {
  try {
    const r = await fetch(appBase + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return r.ok;
  } catch (e) { return false; }
}

async function processNow() {
  const seg = new Float32Array(ring.length);
  // ring is a simple fill-forward buffer of the last N seconds at ctxRate
  seg.set(ring);
  let sum = 0; for (let i = 0; i < seg.length; i++) sum += seg[i] * seg[i];
  const rms = Math.sqrt(sum / seg.length);
  setLevel(rms);
  if (rms < CFG.gate_rms) return;
  const win = resampleTo(seg, ctxRate, CFG.win_samples);
  let peak = 0; for (let i = 0; i < win.length; i++) { const a = Math.abs(win[i]); if (a > peak) peak = a; }
  if (peak > 0) for (let i = 0; i < win.length; i++) win[i] /= peak;
  const melDb = logmel(win);
  const outs = await runModels(melDb);
  const dets = collectDetections(outs);
  for (const d of dets) {
    const rec = {
      event: "detection", species: d.species, confidence: Math.round(d.conf * 1e4) / 1e4,
      threshold: Math.round(d.thr * 1e4) / 1e4, device_id: node,
      window_start: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      model_version: d.mi === 0 ? CFG.models[0].model_version : CFG.models[1].model_version,
    };
    post("/ingest", rec);
    logDet(d);
  }
}

function onAudio(e) {
  const inp = e.inputBuffer.getChannelData(0);
  const n = inp.length;
  if (n >= ring.length) { ring.set(inp.subarray(n - ring.length)); }
  else { ring.copyWithin(0, n); ring.set(inp, ring.length - n); }
  const now = performance.now();
  if (now - lastProc >= 750) { lastProc = now; processNow(); }
}

async function start() {
  node = document.getElementById("node").value;
  appBase = ""; // same origin as this page (the dashboard)
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  ctxRate = audioCtx.sampleRate;
  ring = new Float32Array(Math.round(ctxRate * (CFG.win_samples / CFG.sr)));
  const src = audioCtx.createMediaStreamSource(stream);
  const proc = audioCtx.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = onAudio;
  src.connect(proc); proc.connect(audioCtx.destination);
  capturing = true;
  setStatus(`● listening as ${node} — play a sound`);
  post("/api/heartbeat", { device_id: node });
  heartTimer = setInterval(() => post("/api/heartbeat", { device_id: node }), 10000);
  document.getElementById("startBtn").disabled = true;
  document.getElementById("node").disabled = true;
}

// ---------- UI ----------
function setStatus(t) { document.getElementById("status").textContent = t; }
function setLevel(rms) {
  const bars = Math.min(Math.round(rms / 0.01), 40);
  document.getElementById("level").textContent =
    "│".repeat(bars).padEnd(40, "·") + "  " + (rms >= CFG.gate_rms ? "HEARING" : "quiet");
}
function logDet(d) {
  const disp = (CFG.models[d.mi].display || {})[d.species] || d.species;
  const el = document.getElementById("log");
  const row = document.createElement("div");
  row.className = "det";
  row.textContent = `${new Date().toLocaleTimeString()}  ${disp}  ${Math.round(d.conf * 100)}%`;
  el.prepend(row);
  while (el.children.length > 40) el.removeChild(el.lastChild);
}

async function init() {
  setStatus("loading models…");
  CFG = await (await fetch(CFG_URL)).json();
  const [sh, w, h] = CFG.mel_shape;  // [513,128]
  const buf = await (await fetch(CFG.mel_fb)).arrayBuffer();
  MEL_FB = new Float32Array(buf); // [freq*128 + mel]
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/";
  for (const m of CFG.models) {
    const sess = await ort.InferenceSession.create(m.onnx, { executionProviders: ["wasm"] });
    SESSIONS.push({ sess });
  }
  setStatus("ready — pick your node and press Start");
  document.getElementById("startBtn").disabled = false;
}

// ---------- validation hook (compares JS pipeline to Python) ----------
window.__validate = async (binUrl) => {
  const buf = await (await fetch(binUrl)).arrayBuffer();
  const win = new Float32Array(buf); // exactly win_samples at 32k — fed AS-IS (no resample, no renorm)
  const melDb = logmel(win);
  const outs = await runModels(melDb);
  return outs.map(o => ({ model: o.model.model_version, probs: Array.from(o.probs).map(x => Math.round(x * 1e6) / 1e6) }));
};

window.addEventListener("DOMContentLoaded", () => {
  document.getElementById("startBtn").addEventListener("click", () => start().catch(e => setStatus("error: " + e.message)));
  const u = new URL(location.href); const n = u.searchParams.get("node"); if (n) {
    const sel = document.getElementById("node"); if ([...sel.options].some(o => o.value === n)) sel.value = n;
  }
  init().catch(e => setStatus("load error: " + e.message));
});
