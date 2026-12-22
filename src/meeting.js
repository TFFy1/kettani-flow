// Meeting auto-detection, chunked transcription, and the notes write-up.
//
// Detection mirrors what Wispr Flow does on Windows: ask which apps hold the
// microphone (privacy ConsentStore in the registry) and match them against known
// meeting apps. Browsers count only when a meeting tab title is visible.
const fs = require("fs");
const path = require("path");
const os = require("os");
const { transcribe } = require("./transcribe");
const { complete, providerFor } = require("./format");
const diarize = require("./diarize");
const { SpeechBuffer, toWav } = require("./speech");

const RELEASE_MS = 120000; // after "Not now", the mic must be free this long before asking again
const PROMPT_SECONDS = 45; // an unanswered question counts as "no"
const LIMIT_PATIENCE_MS = 10 * 60000; // after the call, wait this long at most for Groq's limits
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NATIVE_APPS = [
  { re: /zoom\.exe$|\\zoom\\/i, name: "Zoom" },
  { re: /ms-teams\.exe$|\\teams\.exe$|^MSTeams_/i, name: "Microsoft Teams" },
  { re: /slack\.exe$/i, name: "Slack huddle" },
  { re: /discord\.exe$/i, name: "Discord" },
  { re: /webex|ciscocollabhost\.exe$|atmgr\.exe$/i, name: "Webex" },
  { re: /whatsapp/i, name: "WhatsApp call" },
  { re: /skype/i, name: "Skype" },
  { re: /telegram\.exe$/i, name: "Telegram call" },
];
const BROWSERS = /\\(chrome|msedge|firefox|brave|opera|vivaldi|arc|zen)\.exe$/i;
const BROWSER_PROCS = /^(chrome|msedge|firefox|brave|opera|vivaldi|arc|zen)$/i;
const MEETING_TITLES = [
  { re: /\bMeet\s*[-–]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}|Google Meet/i, name: "Google Meet" },
  { re: /Microsoft Teams|\| Teams\b/i, name: "Microsoft Teams (web)" },
  { re: /Zoom Meeting|Zoom Workplace|zoom\.us/i, name: "Zoom (web)" },
  { re: /Webex/i, name: "Webex (web)" },
  { re: /Huddle/i, name: "Slack huddle (web)" },
  { re: /Jitsi|Whereby/i, name: "Video call (web)" },
];

const NOTES_SYSTEM = `You write meeting notes from a transcript.

Speakers: "You" is the user, recorded from their microphone. Everyone else was recorded from the computer's audio and grouped by voice: each other label ("Sara", "Speaker 1", "Speaker 2", ...) is one person. Use these labels for owners in action items ("You" when the user owns it). Voice grouping can occasionally mix two people up, so prefer what the words say about who is speaking. If the user had no headphones, a "You" line can be an echo of someone else; treat near-duplicate lines a few seconds apart as one statement by the other person.

Write the notes in the main language of the meeting. Participants may speak Syrian or Saudi Arabic and English; quote dialect phrases as spoken, without converting them to Modern Standard Arabic.

Use this Markdown layout and leave out any section that would be empty:
# <short descriptive title>
## Summary
3 to 6 bullets.
## Decisions
## Action items
- [ ] Owner: task (deadline if one was said)
## Open questions
## Details worth keeping
Names, numbers, dates, links and anything the user would want to look up later.

Only write what the transcript supports. Write dates and deadlines the way they were said ("Thursday", "next week", "March 3rd"); never add a year, a calendar date or a time that nobody said. If the transcript is too short or empty to say anything useful, say so in one line.`;

class MeetingManager {
  /**
   * @param {object} deps
   *   helper        Helper instance
   *   getCfg()      returns current config
   *   recorder      { start(meetingId), stop(): Promise<void> } hidden-window audio recorder
   *   ui            { meeting(state) } updates the notch
   *   ask({ app, seconds }) -> { answer: Promise<boolean>, close() }   "Take notes?" question
   *   notify(title, body, onClick)
   *   t(key, vars)  words shown to the user, in the app's language
   *   onSummary(record)   a meeting finished; record is what the summary panel shows
   *   dataDir       folder for saved meeting records and the speaker model
   */
  constructor(deps) {
    this.transcribe = transcribe;
    this.t = (key) => key;
    Object.assign(this, deps);
    this.session = null;
    this.candidateSince = null;
    this.lastSeen = 0;
    this.declined = false; // said no, or stopped the notes: leave this call alone until it ends
    this.call = null; // the call going on now, as found by detect()
    this.prompt = null; // the open "Take notes?" question
    this.timer = null;
  }

  startWatching() {
    this.timer = setInterval(() => this.tick().catch((e) => console.error("[meeting] tick", e)), 4000);
  }

  stopWatching() {
    clearInterval(this.timer);
  }

  async detect() {
    const mic = await this.helper.request("micUsers");
    if (!mic || !mic.apps) return null;
    const self = process.execPath.toLowerCase();
    const holders = mic.apps.filter((a) => a.toLowerCase() !== self && !/electron\.exe$/i.test(a));
    for (const a of holders) {
      const hit = NATIVE_APPS.find((m) => m.re.test(a));
      if (hit) return { app: hit.name, title: hit.name, holder: a };
    }
    const browser = holders.find((a) => BROWSERS.test(a));
    if (browser) {
      // Already known: switching to another tab hides the meeting's title, but while that
      // browser still holds the microphone the call is still on.
      if (this.call && holders.includes(this.call.holder)) return this.call;
      const w = await this.helper.request("windows");
      for (const win of (w && w.windows) || []) {
        if (!BROWSER_PROCS.test(win.process)) continue;
        const hit = MEETING_TITLES.find((m) => m.re.test(win.title));
        if (hit) return { app: hit.name, title: win.title, holder: browser };
      }
    }
    return null;
  }

  async tick() {
    const cfg = this.getCfg();
    if (!cfg.meetingAutoDetect && !(this.session && this.session.auto)) return (this.call = this.candidateSince = null);
    const found = await this.detect();
    const now = Date.now();

    if (found) {
      this.lastSeen = now;
      this.call = found;
      if (!this.session && !this.declined && !this.prompt) {
        // Require about 8 s of microphone use, so a quick mic test does not raise the question.
        if (!this.candidateSince) this.candidateSince = now;
        else if (now - this.candidateSince >= 7000) this.offer(found);
      }
    } else {
      this.candidateSince = null;
      const gone = now - this.lastSeen;
      if (gone > cfg.meetingEndGraceSeconds * 1000) {
        this.call = null;
        this.prompt?.close();
        if (this.session && this.session.auto) await this.stop();
      }
      if (gone > RELEASE_MS) this.declined = false;
    }
  }

  // Ask first. Nothing is recorded unless the answer is yes.
  async offer(call) {
    const prompt = this.ask({ app: call.app, seconds: PROMPT_SECONDS });
    this.prompt = prompt;
    const yes = await prompt.answer;
    this.prompt = null;
    this.candidateSince = null;
    if (this.session) return; // started from the tray in the meantime
    console.log(`[meeting] ${call.app}: ${yes ? "notes accepted" : "no notes"}`);
    if (yes) await this.start({ ...call, auto: true });
    else this.declined = true;
  }

  isActive() {
    return !!this.session;
  }

  async start({ app = "Meeting", title = "Meeting", auto = false } = {}) {
    if (this.session) return;
    this.prompt?.close();
    const id = new Date().toISOString().replace(/[:.]/g, "-");
    this.session = {
      id, app, title, auto, startedAt: Date.now(), lines: [], queue: Promise.resolve(),
      speech: { me: new SpeechBuffer(), others: new SpeechBuffer() },
      giveUpAt: Infinity,
    };
    console.log(`[meeting] start: ${app} (${auto ? "auto" : "manual"})`);
    this.ui.meeting({ active: true, app, startedAt: this.session.startedAt });
    try {
      await this.recorder.start(id);
    } catch (e) {
      console.error("[meeting] recorder failed", e);
      this.session = null;
      this.ui.meeting({ active: false });
      this.notify(this.t("notify.notesFailed"), e.message);
    }
  }

  // Called by main for every finished audio chunk from the hidden recorder.
  onChunk({ meetingId, source, startMs, rms, data, pcm, filename }) {
    const s = this.session;
    if (!s || s.id !== meetingId) return;
    if (pcm) {
      // Speech is collected until there is enough for one request.
      s.speech[source].add(pcm, startMs);
      if (s.speech[source].seconds >= this.getCfg().meetingChunkSeconds) this.flush(s, source);
    } else if (data && rms >= 0.004) {
      this.enqueue(s, source, { audio: Buffer.from(data), filename, timeOf: (sec) => startMs + sec * 1000 });
    }
  }

  // Send the speech collected so far from one side of the call.
  flush(s, source) {
    if (s.speech[source].seconds < 0.5) return;
    const { pcm, timeOf } = s.speech[source].take();
    this.enqueue(s, source, { audio: toWav(pcm), filename: "audio.wav", pcm, timeOf });
  }

  enqueue(s, source, { audio, filename, pcm, timeOf }) {
    // One at a time keeps us inside Groq's per-minute limits.
    s.queue = s.queue.then(async () => {
      try {
        const r = await this.transcribePatiently(s, audio, filename);
        for (const seg of r.segments || []) {
          if (!seg.text) continue;
          const line = { t: timeOf(seg.start), who: source === "me" ? "You" : "Others", text: seg.text, emb: null, speech: 0 };
          const fp = pcm && source === "others" ? await this.fingerprint(pcm, seg) : null;
          if (fp) [line.emb, line.speech] = [fp.emb, fp.seconds];
          s.lines.push(line);
        }
      } catch (e) {
        console.error(`[meeting] ${source} @${Math.round(timeOf(0))} ms lost: ${e.message}`);
        s.lines.push({ t: timeOf(0), who: "System", text: `[some audio here could not be transcribed: ${e.limit ? "Groq's free limit was reached" : e.message}]` });
      }
    });
  }

  // Nobody is waiting for a meeting chunk, so on a limit or a network problem, wait and retry.
  async transcribePatiently(s, audio, filename) {
    const cfg = this.getCfg();
    const model = cfg.meetingTranscribeModel || cfg.transcribeModel;
    let failures = 0;
    for (;;) {
      try {
        return await this.transcribe(audio, cfg, { model, segments: true, seed: false, timeoutMs: 90000, filename });
      } catch (e) {
        if (!e.limit && (e.status === 400 || e.status === 401 || ++failures >= 5)) throw e;
        const until = Date.now() + (e.limit ? e.retryAfter + 1 : 10 * failures) * 1000;
        console.error(`[meeting] ${e.message}; trying again in ${Math.round((until - Date.now()) / 1000)}s`);
        while (Date.now() < until) {
          if (until > s.giveUpAt) throw e; // the call is over and this would take too long
          await sleep(500);
        }
      }
    }
  }

  // Voice fingerprint of one Whisper segment: { emb, seconds of speech } or null.
  async fingerprint(pcm, seg) {
    const from = Math.max(0, Math.floor(seg.start * diarize.SR));
    const to = Math.min(pcm.length, Math.ceil(seg.end * diarize.SR));
    if (to - from < diarize.SR / 2) return null;
    try {
      return await diarize.embed(pcm.subarray(from, to), path.join(this.dataDir, "models"));
    } catch (e) {
      if (!this.warnedDiarize) console.error("[meeting] speaker fingerprints unavailable:", e.message);
      this.warnedDiarize = true;
      return null;
    }
  }

  async stop({ manual = false, quitting = false } = {}) {
    const s = this.session;
    if (!s) return;
    if (s.stopping) {
      if (quitting) s.giveUpAt = 0;
      return s.stopping;
    }
    s.stopping = this.finishSession(s, { manual, quitting });
    return s.stopping;
  }

  async finishSession(s, { manual, quitting }) {
    if (manual) this.declined = true; // stopped by hand: do not offer again for the same call
    console.log("[meeting] stop");
    this.ui.meeting({ active: false, writing: true });
    try {
      await this.recorder.stop(); // flushes the last chunks through onChunk
    } catch (e) {
      console.error("[meeting] recorder stop", e);
    }
    s.giveUpAt = Math.min(s.giveUpAt, quitting ? 0 : Date.now() + LIMIT_PATIENCE_MS);
    this.flush(s, "me");
    this.flush(s, "others");
    await s.queue;
    this.session = null;
    const cfg = this.getCfg();

    let turns = toTurns(labelSpeakers(dropEchoes(s.lines), cfg));
    try {
      turns = await nameSpeakers(turns, cfg);
    } catch (e) {
      console.error("[meeting] naming speakers failed:", e.message);
    }
    const transcript = buildTranscript(turns);

    const folder = cfg.notesFolder || path.join(os.homedir(), "Documents", "Kettani Flow Notes");
    fs.mkdirSync(folder, { recursive: true });
    const stamp = new Date(s.startedAt);
    const base = `${stamp.toISOString().slice(0, 10)} ${pad(stamp.getHours())}${pad(stamp.getMinutes())} ${safe(s.app)}`;
    const file = path.join(folder, `${base}.md`);

    let notes;
    try {
      notes = transcript.trim() ? await writeNotes(transcript, s, cfg) : "_No speech was captured._";
    } catch (e) {
      console.error("[meeting] notes failed", e);
      notes = `_Notes could not be generated (${e.message}). The full transcript is below._`;
    }
    const minutes = Math.max(1, Math.round((Date.now() - s.startedAt) / 60000));
    const doc = `${notes}\n\n---\n\n**App:** ${s.app}  \n**Started:** ${stamp.toLocaleString()}  \n**Length:** ${minutes} min\n\n## Transcript\n\n${transcript || "_empty_"}\n`;
    fs.writeFileSync(file, doc, "utf8");

    const titleMatch = notes.match(/^#\s+(.+)$/m);
    const record = {
      id: s.id,
      title: titleMatch ? titleMatch[1].trim() : s.app,
      app: s.app,
      startedAt: s.startedAt,
      minutes,
      notes,
      transcript: turns.map(({ t, who, text }) => ({ t, speaker: who, text })),
      file,
    };
    try {
      const dir = path.join(this.dataDir, "meetings");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${s.id}.json`), JSON.stringify(record));
    } catch (e) {
      console.error("[meeting] could not save the meeting record:", e.message);
    }
    this.ui.meeting({ active: false, writing: false });
    this.onSummary?.(record);
    this.notify(this.t("notify.notesReady"), record.title, () => this.onSummary?.(record));
    return file;
  }
}

// ---------------------------------------------------------------- who said what

// Without headphones the microphone also picks up the other side. Drop "You" lines
// that repeat something another person said within a few seconds.
function dropEchoes(lines) {
  const others = lines.filter((l) => l.who === "Others");
  if (!others.length) return lines;
  return lines.filter((l) => {
    if (l.who !== "You") return true;
    const words = wordSet(l.text);
    if (words.size < 2) return true;
    return !others.some((o) => Math.abs(o.t - l.t) < 6000 && overlap(words, wordSet(o.text)) >= 0.6);
  });
}

const wordSet = (text) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
function overlap(a, b) {
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  return common / Math.min(a.size, b.size || 1);
}

// Turn "Others" into "Speaker 1", "Speaker 2", ... by grouping voice fingerprints.
// Only clips with at least a second of speech decide who the speakers are; shorter clips
// ("yes", "okay") join whichever voice they sound closest to, or, when they are not
// clearly anyone's, whoever spoke nearest in time.
function labelSpeakers(lines, cfg) {
  lines = lines.slice().sort((a, b) => a.t - b.t);
  const others = lines.filter((l) => l.who === "Others");
  const items = others.map((l) => ({ emb: l.emb && l.speech >= 1 ? l.emb : null, dur: l.speech }));
  const labels = diarize.cluster(items, { threshold: cfg.speakerThreshold ?? 0.4 });
  const cents = diarize.centroids(items, labels);
  others.forEach((l, i) => {
    if (labels[i] === null && l.emb && cents.length) {
      const near = diarize.closest(l.emb, cents);
      if (near.sim >= 0.3) labels[i] = near.label;
    }
  });
  const known = others.map((l, i) => ({ t: l.t, label: labels[i] })).filter((x) => x.label !== null);
  const order = new Map(); // number speakers by when they first talk
  others.forEach((l, i) => {
    let label = labels[i];
    if (label === null && known.length) label = known.reduce((best, k) => (Math.abs(k.t - l.t) < Math.abs(best.t - l.t) ? k : best)).label;
    if (!order.has(label)) order.set(label, order.size + 1);
    l.who = `Speaker ${order.get(label)}`;
  });
  return lines;
}

// Consecutive lines from the same person become one turn, like messages in a chat.
function toTurns(lines) {
  const turns = [];
  for (const l of lines) {
    const prev = turns[turns.length - 1];
    if (prev && prev.who === l.who && l.t - prev.lastT < 15000) {
      prev.text += " " + l.text.trim();
      prev.lastT = l.t;
    } else {
      turns.push({ t: l.t, lastT: l.t, who: l.who, text: l.text.trim() });
    }
  }
  return turns.map(({ t, who, text }) => ({ t, who, text }));
}

const NAMES_SYSTEM = `You read the start of a meeting transcript and find people's names.
"You" is the user. "Speaker 1", "Speaker 2", ... are the other participants, each grouped by voice.
Give a speaker a name only when the transcript makes it clear: they introduce themselves ("I'm Sara", "معكم سارة"), they are greeted or addressed by name and answer right after, or someone hands over to them by name. Never guess from the topic or from someone's role. A title with a name ("Dr. Ahmad") is fine.
Reply with JSON only, for example {"Speaker 1": "Sara"}. Leave out anyone you are not sure about. Reply {} if nobody can be named.`;

async function nameSpeakers(turns, cfg) {
  const speakers = [...new Set(turns.map((t) => t.who).filter((w) => w.startsWith("Speaker ")))];
  if (!speakers.length || !cfg.notesModel) return turns;
  const sample = buildTranscript(turns).slice(0, 6000);
  const reply = await complete({
    model: cfg.notesModel, system: NAMES_SYSTEM, user: `<transcript>\n${sample}\n</transcript>`,
    maxTokens: 400, effort: "low", timeoutMs: 60000, cfg, waitOnLimit: true,
  });
  const json = (reply.match(/\{[\s\S]*\}/) || ["{}"])[0];
  let names = {};
  try {
    names = JSON.parse(json);
  } catch {
    return turns;
  }
  const used = new Set();
  const map = {};
  for (const sp of speakers) {
    const name = typeof names[sp] === "string" ? names[sp].trim() : "";
    if (!name || name.length > 40 || /^(you|speaker\b)/i.test(name) || used.has(name.toLowerCase())) continue;
    used.add(name.toLowerCase());
    map[sp] = name;
  }
  if (Object.keys(map).length) console.log(`[meeting] named ${Object.keys(map).length} speaker(s)`);
  return turns.map((t) => ({ ...t, who: map[t.who] || t.who }));
}

function buildTranscript(lines) {
  return [...lines]
    .sort((a, b) => a.t - b.t)
    .map((l) => `[${clock(l.t)}] **${l.who}:** ${l.text}`)
    .join("\n");
}

const PART_SYSTEM = `You condense one part of a longer meeting transcript into dense notes that will later be merged with notes from the other parts.
"You" is the user; every other label is one other person, grouped by voice (a "You" line may echo someone else; treat near-duplicates as one statement by the other person).
Write bullets covering: topics discussed, decisions, action items with owners and deadlines, open questions, and every name, number, date and link. Keep the original language of what was said, and keep dialect as spoken. Write dates the way they were said, without adding years or calendar dates. Do not invent anything. Output only the bullets.`;

async function writeNotes(transcript, s, cfg) {
  const header = `Meeting app: ${s.app}\nWindow title: ${s.title}\nDate: ${new Date(s.startedAt).toString()}`;
  const model = cfg.notesModel;
  // Groq's free tier allows 8,000 tokens a minute, so one request must stay well under that.
  const freeTier = providerFor(model) === "groq";
  const maxChars = freeTier ? 7000 : 600000;
  const call = (system, user, maxTokens) =>
    complete({ model, system, user, maxTokens, effort: "medium", timeoutMs: 180000, cfg, waitOnLimit: true });

  if (transcript.length <= maxChars) {
    return call(NOTES_SYSTEM, `${header}\n\n<transcript>\n${transcript}\n</transcript>`, freeTier ? 3000 : 16000);
  }

  // Long meeting: notes per part, then one write-up from those notes.
  const parts = splitByLines(transcript, maxChars);
  const partNotes = [];
  for (let i = 0; i < parts.length; i++) {
    console.log(`[meeting] notes for part ${i + 1}/${parts.length}`);
    partNotes.push(await call(PART_SYSTEM, `${header}\nPart ${i + 1} of ${parts.length}\n\n<transcript>\n${parts[i]}\n</transcript>`, 1500));
  }
  const merged = partNotes.map((n, i) => `### Part ${i + 1}\n${n}`).join("\n\n");
  return call(NOTES_SYSTEM, `${header}\n\nThe transcript was long, so here are notes from its consecutive parts. Write the final meeting notes from them.\n\n<part_notes>\n${merged}\n</part_notes>`, freeTier ? 3000 : 16000);
}

function splitByLines(text, maxChars) {
  const parts = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if (cur && cur.length + line.length + 1 > maxChars) {
      parts.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + line;
  }
  if (cur) parts.push(cur);
  return parts;
}

const pad = (n) => String(n).padStart(2, "0");
const safe = (s) => s.replace(/[\\/:*?"<>|]+/g, " ").slice(0, 60).trim();
function clock(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`;
}

module.exports = { MeetingManager, writeNotes, dropEchoes, labelSpeakers, toTurns, nameSpeakers };
