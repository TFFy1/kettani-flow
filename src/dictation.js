// One dictation from button press to pasted text.
//
//   idle -> starting -> listening -> processing -> idle
//
// Two rules: it can never get stuck (every wait has a deadline), and it never fails
// silently (every ending without text puts a short reason on the pill).
const STOP_DEADLINE = 8000; // recorder must hand over the audio within this
const START_DEADLINE = 10000; // microphone must open within this
const BOUNCE = 150; // a worn mouse button can fire twice within a few ms
const MIN_MS = 350;
const SILENCE = 0.004; // loudest moment below this: the microphone sent silence
const i18n = require("./i18n");
const english = (key, vars) => i18n.t("en", key, vars);

class Dictation {
  /**
   * @param {object} d
   *   getCfg(), helper, notch(channel, payload)
   *   transcribe(audio, cfg), format(raw, ctx, cfg), finalize(text, ctx)
   *   paste(text) -> Promise<boolean>   false when the keystroke did not go through
   *   saveHistory(raw, text, ctx, language)
   *   saveFailed(buffer), loadFailed(), clearFailed()   the last recording that could not be transcribed
   *   copy(text)                        leave text on the clipboard
   *   t(key, vars)                      words on the pill, in the app's language
   *   onStart()
   */
  constructor(d) {
    this.t = english;
    Object.assign(this, d);
    this.state = "idle";
    this.id = 0; // current dictation; messages about older ones are ignored
    this.lastText = "";
    this.lastPress = 0;
  }

  setState(s) {
    this.state = s;
    this.notch("ui:state", s);
  }

  say(text, kind = "info") {
    this.notch("ui:message", { text, kind });
  }

  press(name) {
    const now = Date.now();
    if (name === "dictate") {
      if (now - this.lastPress < BOUNCE) return console.log("[dictation] ignored a double press");
      this.lastPress = now;
      if (this.state === "idle") this.start();
      else if (this.state === "processing") this.notch("ui:busy", {}); // a visible "still working", not silence
      else this.stop(false);
    } else if (name === "enter") {
      if (this.state === "idle") this.helper.send({ cmd: "enter" });
      else if (this.state === "processing") this.enterAfter = true;
      else this.stop(true);
    }
  }

  start() {
    const id = ++this.id;
    this.enterAfter = false;
    this.onStart?.();
    this.setState("starting");
    // Read the target text box now: focus is where the text will go.
    this.ctx = this.helper.request("context", 900).catch(() => null);
    this.notch("dictation:start", { id, sounds: this.getCfg().sounds });
    this.deadline(START_DEADLINE, () => this.fail(id, "microphone did not open", this.t("msg.micNoResponse")));
  }

  // Recorder: the microphone is open and recording.
  started({ id }) {
    if (id !== this.id || this.state !== "starting") return;
    this.setState("listening");
    this.deadline(this.getCfg().maxDictationSeconds * 1000, () => this.stop(false));
  }

  stop(enterAfter) {
    const id = this.id;
    this.enterAfter = enterAfter;
    this.setState("processing");
    this.notch("dictation:stop", { id, sounds: this.getCfg().sounds });
    this.deadline(STOP_DEADLINE, () => this.fail(id, "no audio from the recorder", this.t("msg.recordingLost")));
  }

  failed({ id, message }) {
    this.fail(id, `recorder: ${message}`, /permission|denied|allowed/i.test(message) ? this.t("msg.micBlocked") : this.t("msg.micUnavailable"));
  }

  fail(id, reason, text) {
    if (id !== this.id || this.state === "idle") return;
    clearTimeout(this.timer);
    console.error(`[dictation] #${id} failed: ${reason}`);
    this.id++; // anything that still arrives for this one is stale
    this.notch("dictation:cancel", {});
    this.setState("idle");
    this.say(text, "error");
  }

  // Recorder: the finished recording.
  async audio({ id, data, peak, durationMs }) {
    if (id !== this.id || this.state === "idle") return console.log(`[dictation] ignored a late recording (#${id})`);
    clearTimeout(this.timer);
    if (this.state !== "processing") this.setState("processing"); // the mic was unplugged mid-sentence: use what we have
    const tag = `[dictation] #${id}`;
    const end = (text, kind) => {
      this.setState("idle");
      if (text) this.say(text, kind);
    };
    const recording = Buffer.from(data);
    let pasting = false;
    try {
      if (durationMs < MIN_MS || peak < SILENCE) {
        console.log(`${tag} nothing heard (${durationMs} ms, peak ${peak.toFixed(4)})`);
        end(durationMs < MIN_MS ? this.t("msg.tooShort") : this.t("msg.silence"));
        return;
      }
      const cfg = this.getCfg();
      const t0 = Date.now();
      const [heard, ctx] = await Promise.all([this.transcribe(recording, cfg, { durationMs }), this.ctx]);
      const t1 = Date.now();
      if (!heard.text) {
        console.log(`${tag} no words (${durationMs} ms, peak ${peak.toFixed(4)}, ${heard.model})`);
        end(this.t("msg.noWords"));
        return;
      }
      const text = this.finalize(await this.format(heard.text, ctx, cfg), ctx);
      this.lastText = text;
      this.saveHistory(heard.text, text, ctx, heard.language);
      pasting = true;
      const pasted = await this.paste(text);
      console.log(`${tag} ${pasted ? "pasted" : "NOT pasted"} into ${ctx?.process || "?"} | ${Math.round(durationMs / 1000)}s audio, peak ${peak.toFixed(3)} | ${heard.model} ${t1 - t0} ms, rest ${Date.now() - t1} ms | ${text.length} chars`);
      if (!pasted) return end(this.t("msg.pasteFailed"), "error");
      await sleep(this.enterAfter ? 150 : 0);
      if (this.enterAfter) this.helper.send({ cmd: "enter" }); // read now: Enter may have been pressed while we worked
      end();
    } catch (e) {
      console.error(`${tag} failed: ${e.message}`);
      if (pasting) return end(this.t("msg.pasteFailedTray"), "error");
      const why = explain(e, this.t);
      this.saveFailed(recording, why);
      end(why, "error");
    }
  }

  // Tray > "Retry last failed dictation". Clicking the tray moved the focus away from the
  // text box, so the text goes to the clipboard instead of being pasted somewhere wrong.
  async retry() {
    const audio = this.loadFailed();
    if (!audio || this.state !== "idle") return;
    this.id++;
    this.enterAfter = false;
    this.setState("processing");
    try {
      const cfg = this.getCfg();
      const heard = await this.transcribe(audio, cfg, {});
      if (heard.text) {
        const text = this.finalize(await this.format(heard.text, null, cfg), null);
        this.lastText = text;
        this.saveHistory(heard.text, text, null, heard.language);
        await this.copy(text);
      }
      this.clearFailed();
      console.log(`[dictation] retry worked (${heard.model}, ${heard.text.length} chars)`);
      this.setState("idle");
      this.say(heard.text ? this.t("msg.copied") : this.t("msg.noWords"));
    } catch (e) {
      console.error(`[dictation] retry failed: ${e.message}`);
      this.setState("idle");
      this.say(explain(e, this.t), "error");
    }
  }

  deadline(ms, fn) {
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, ms);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Why a transcription failed, in a few words that fit on the pill. */
function explain(e, t = english) {
  if (e.limit) return t("err.limit", { min: Math.max(1, Math.ceil(e.retryAfter / 60)) });
  if (e.status === 401) return t("err.key");
  if (e.status === 403) return t("err.blocked");
  if (e.status) return t("err.server");
  if (/No Groq API key/.test(e.message)) return t("err.noKey");
  return t("err.offline");
}

module.exports = { Dictation, explain };
