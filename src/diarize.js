// Who said what: turns stretches of speech into voice fingerprints with the open
// WeSpeaker ResNet34 model (the same model file Wispr Flow downloads), then groups
// fingerprints that sound like the same person. Runs locally; nothing leaves the machine.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MODEL_URL = "https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/resolve/main/voxceleb_resnet34_LM.onnx";
const MODEL_SHA256 = "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068";
const SR = 16000;

// ---------------------------------------------------------------- model

let sessionPromise = null;

async function ensureModel(dir) {
  const file = path.join(dir, "voxceleb_resnet34_LM.onnx");
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(dir, { recursive: true });
  console.log("[diarize] downloading speaker model (26 MB, once)");
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error(`model download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  if (sha !== MODEL_SHA256) throw new Error("speaker model checksum mismatch");
  fs.writeFileSync(file + ".part", buf);
  fs.renameSync(file + ".part", file);
  return file;
}

function getSession(modelDir) {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = require("onnxruntime-node");
      const file = await ensureModel(modelDir);
      return { ort, session: await ort.InferenceSession.create(file, { executionProviders: ["cpu"] }) };
    })().catch((e) => {
      sessionPromise = null;
      throw e;
    });
  }
  return sessionPromise;
}

// ---------------------------------------------------------------- Kaldi-style fbank
// Matches the features WeSpeaker was trained on: 80 mel bins, 25 ms frames every 10 ms,
// Hamming window, pre-emphasis 0.97, DC removal, power spectrum, log, mean normalisation.

const FRAME = 400;
const SHIFT = 160;
const NFFT = 512;
const MELS = 80;

const hamming = Float32Array.from({ length: FRAME }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));
const melOf = (f) => 1127 * Math.log(1 + f / 700);
const melBanks = (() => {
  const lo = melOf(20);
  const hi = melOf(SR / 2);
  const delta = (hi - lo) / (MELS + 1);
  const binHz = SR / NFFT;
  const banks = [];
  for (let b = 0; b < MELS; b++) {
    const left = lo + b * delta;
    const center = left + delta;
    const right = center + delta;
    const w = new Float32Array(NFFT / 2 + 1);
    for (let i = 0; i < NFFT / 2; i++) {
      const m = melOf(binHz * i);
      const up = (m - left) / (center - left);
      const down = (right - m) / (right - center);
      w[i] = Math.max(0, Math.min(up, down));
    }
    banks.push(w);
  }
  return banks;
})();

// In-place radix-2 FFT on (re, im).
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

function fbank(pcm) {
  const frames = pcm.length < FRAME ? 0 : 1 + Math.floor((pcm.length - FRAME) / SHIFT);
  const out = new Float32Array(frames * MELS);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const eps = 1.1920929e-7;
  for (let f = 0; f < frames; f++) {
    const off = f * SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME; i++) mean += pcm[off + i] * 32768;
    mean /= FRAME;
    re.fill(0);
    im.fill(0);
    let prev = pcm[off] * 32768 - mean;
    for (let i = 0; i < FRAME; i++) {
      const x = pcm[off + i] * 32768 - mean;
      const emph = i === 0 ? x - 0.97 * x : x - 0.97 * prev;
      prev = x;
      re[i] = emph * hamming[i];
    }
    fft(re, im);
    const power = new Float64Array(NFFT / 2 + 1);
    for (let i = 0; i <= NFFT / 2; i++) power[i] = re[i] * re[i] + im[i] * im[i];
    for (let b = 0; b < MELS; b++) {
      const w = melBanks[b];
      let e = 0;
      for (let i = 0; i <= NFFT / 2; i++) if (w[i]) e += w[i] * power[i];
      out[f * MELS + b] = Math.log(Math.max(e, eps));
    }
  }
  // Cepstral mean normalisation over the segment.
  for (let b = 0; b < MELS; b++) {
    let m = 0;
    for (let f = 0; f < frames; f++) m += out[f * MELS + b];
    m /= frames || 1;
    for (let f = 0; f < frames; f++) out[f * MELS + b] -= m;
  }
  return { feats: out, frames };
}

// ---------------------------------------------------------------- embeddings

/**
 * Keeps only the parts of a stretch of audio where someone is talking. Whisper's segment
 * times are loose (a "Hello?" can span seven seconds of silence), and silence makes
 * fingerprints of different people look alike. Frames of 20 ms count as speech when they
 * are within 30 dB of the loudest frame and above -55 dBFS, plus 60 ms either side.
 */
function voiced(pcm) {
  const F = 320;
  const n = Math.floor(pcm.length / F);
  const db = new Float32Array(n);
  let peak = -Infinity;
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * F; i < (f + 1) * F; i++) s += pcm[i] * pcm[i];
    db[f] = 10 * Math.log10(s / F + 1e-12);
    if (db[f] > peak) peak = db[f];
  }
  const floor = Math.max(-55, peak - 30);
  const keep = new Uint8Array(n);
  for (let f = 0; f < n; f++) if (db[f] >= floor) for (let k = Math.max(0, f - 3); k <= Math.min(n - 1, f + 3); k++) keep[k] = 1;
  let count = 0;
  for (const k of keep) count += k;
  const out = new Float32Array(count * F);
  let o = 0;
  for (let f = 0; f < n; f++) if (keep[f]) out.set(pcm.subarray(f * F, (f + 1) * F), (o++) * F);
  return out;
}

/**
 * Voice fingerprint for one stretch of 16 kHz mono audio.
 * @returns {{emb: Float32Array, seconds: number} | null} unit-length vector and the seconds
 *          of actual speech it came from; null under half a second of speech.
 */
async function embed(pcm, modelDir) {
  const speech = voiced(pcm);
  const seconds = speech.length / SR;
  if (seconds < 0.5) return null;
  const { ort, session } = await getSession(modelDir);
  const { feats, frames } = fbank(speech);
  const input = new ort.Tensor("float32", feats, [1, frames, MELS]);
  const result = await session.run({ [session.inputNames[0]]: input });
  const v = Float32Array.from(result[session.outputNames[0]].data);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return { emb: v.map((x) => x / n), seconds };
}

const cosine = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/**
 * Groups fingerprints by voice. Average-linkage clustering: keep merging the two most
 * similar groups while they are more alike than `threshold` (similarity matrix with
 * Lance-Williams updates, so an hour of speech clusters in about a second).
 * Then any group with under `minSeconds` of speech in total is folded into the closest
 * real group, so a cough or a two-word reply does not become a new person.
 *
 * @param items  [{ emb: Float32Array|null, dur: seconds }]
 * @returns      label per item (0, 1, ... in order of first appearance), null where emb is null
 */
function cluster(items, { threshold = 0.4, minSeconds = 4 } = {}) {
  const ids = [];
  items.forEach((it, i) => it && it.emb && ids.push(i));
  const n = ids.length;
  const labels = new Array(items.length).fill(null);
  if (!n) return labels;

  const S = new Float32Array(n * n);
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) S[a * n + b] = S[b * n + a] = cosine(items[ids[a]].emb, items[ids[b]].emb);
  const members = ids.map((_, a) => [a]);
  const alive = new Uint8Array(n).fill(1);
  for (;;) {
    let best = -Infinity, bi = -1, bj = -1;
    for (let a = 0; a < n; a++) {
      if (!alive[a]) continue;
      for (let b = a + 1; b < n; b++) if (alive[b] && S[a * n + b] > best) [best, bi, bj] = [S[a * n + b], a, b];
    }
    if (bi < 0 || best < threshold) break;
    const ni = members[bi].length, nj = members[bj].length;
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === bi || k === bj) continue;
      const v = (ni * S[bi * n + k] + nj * S[bj * n + k]) / (ni + nj);
      S[bi * n + k] = S[k * n + bi] = v;
    }
    members[bi] = members[bi].concat(members[bj]);
    alive[bj] = 0;
  }

  let groups = members.filter((_, a) => alive[a]).map((m) => {
    const idx = m.map((a) => ids[a]);
    const dur = idx.reduce((t, i) => t + (items[i].dur || 0), 0);
    return { idx, dur, centroid: centroidOf(idx.map((i) => items[i].emb)) };
  });
  const big = groups.filter((g) => g.dur >= minSeconds);
  if (big.length && big.length < groups.length) {
    for (const g of groups) {
      if (g.dur >= minSeconds) continue;
      let target = big[0], bestSim = -Infinity;
      for (const b of big) {
        const sim = cosine(g.centroid, b.centroid);
        if (sim > bestSim) [bestSim, target] = [sim, b];
      }
      target.idx.push(...g.idx);
    }
    groups = big;
  }
  groups
    .map((g) => g.idx.sort((a, b) => a - b))
    .sort((a, b) => a[0] - b[0])
    .forEach((g, label) => g.forEach((i) => (labels[i] = label)));
  return labels;
}

function centroidOf(embs) {
  const c = new Float32Array(embs[0].length);
  for (const e of embs) for (let i = 0; i < c.length; i++) c[i] += e[i];
  let n = 0;
  for (const x of c) n += x * x;
  n = Math.sqrt(n) || 1;
  return c.map((x) => x / n);
}

/** Average voice of each label: centroids[label] = unit vector. */
function centroids(items, labels) {
  const byLabel = new Map();
  items.forEach((it, i) => {
    if (labels[i] === null || !it || !it.emb) return;
    if (!byLabel.has(labels[i])) byLabel.set(labels[i], []);
    byLabel.get(labels[i]).push(it.emb);
  });
  const out = [];
  for (const [label, embs] of byLabel) out[label] = centroidOf(embs);
  return out;
}

/** Closest average voice to a fingerprint: { label, sim }. */
function closest(emb, cents) {
  let label = null, sim = -Infinity;
  cents.forEach((c, l) => {
    if (!c) return;
    const s = cosine(emb, c);
    if (s > sim) [sim, label] = [s, l];
  });
  return { label, sim };
}

module.exports = { embed, cluster, centroids, closest, voiced, fbank, cosine, ensureModel, SR };
