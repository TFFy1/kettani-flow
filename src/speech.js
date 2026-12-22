// Keeps only the parts of a meeting where someone is talking. Groq's free tier counts
// seconds of audio and number of requests, so silence is cut out before anything is sent,
// and speech is collected until there is enough for one request.
const SR = 16000;
const FRAME = 320; // 20 ms
const PAD_BEFORE = 12; // frames kept before speech (240 ms)
const PAD_AFTER = 20; // and after it (400 ms)
const MIN_VOICED = 5; // fewer loud frames than this is a click, not speech

/** Stretches of sound worth transcribing: [{ from, to }] in samples. */
function speechParts(pcm) {
  const n = Math.floor(pcm.length / FRAME);
  const level = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * FRAME; i < (f + 1) * FRAME; i++) sum += pcm[i] * pcm[i];
    level[f] = Math.sqrt(sum / FRAME);
  }
  // Just above the background noise, and never so high that quiet speech is lost.
  const floor = Float32Array.from(level).sort()[Math.floor(n * 0.1)] || 0;
  const gate = Math.min(0.008, Math.max(0.0025, floor * 2.5));
  const parts = [];
  for (let f = 0; f < n; f++) {
    if (level[f] < gate) continue;
    const from = Math.max(0, f - PAD_BEFORE);
    const to = Math.min(n, f + 1 + PAD_AFTER);
    const last = parts[parts.length - 1];
    if (last && from <= last.to) {
      last.to = to;
      last.voiced++;
    } else parts.push({ from, to, voiced: 1 });
  }
  return parts.filter((p) => p.voiced >= MIN_VOICED).map((p) => ({ from: p.from * FRAME, to: p.to * FRAME }));
}

class SpeechBuffer {
  constructor() {
    this.parts = []; // { pcm, ms: position in the meeting, at: position in this buffer (samples) }
    this.length = 0;
  }

  get seconds() {
    return this.length / SR;
  }

  add(pcm, startMs) {
    for (const { from, to } of speechParts(pcm)) {
      const ms = startMs + (from / SR) * 1000;
      const prev = this.parts[this.parts.length - 1];
      // A short silence between separate stretches, so Whisper does not run them together.
      if (prev) this.length += Math.round(SR * (ms - (prev.ms + (prev.pcm.length / SR) * 1000) > 1500 ? 1 : 0.1));
      const part = pcm.slice(from, to);
      this.parts.push({ pcm: part, ms, at: this.length });
      this.length += part.length;
    }
  }

  /** Empties the buffer: { pcm, timeOf(seconds) } where timeOf gives the position in the meeting in ms. */
  take() {
    const { parts, length } = this;
    this.parts = [];
    this.length = 0;
    const pcm = new Float32Array(length);
    for (const p of parts) pcm.set(p.pcm, p.at);
    const timeOf = (seconds) => {
      const at = seconds * SR;
      // Inside a part, or in the silence before one: that part. Past the end: the last one.
      const p = parts.find((x) => at < x.at + x.pcm.length - SR * 0.05) || parts[parts.length - 1];
      const offset = Math.min(p.pcm.length, Math.max(0, at - p.at));
      return p.ms + (offset / SR) * 1000;
    };
    return { pcm, timeOf };
  }
}

/** 16 kHz mono 16-bit WAV file. */
function toWav(pcm) {
  const buf = Buffer.alloc(44 + pcm.length * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + pcm.length * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767), 44 + i * 2);
  return buf;
}

module.exports = { SpeechBuffer, speechParts, toWav, SR };
