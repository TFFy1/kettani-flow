// Speech to text through Groq's hosted Whisper (OpenAI-compatible endpoint).
const URL = "https://api.groq.com/openai/v1/audio/transcriptions";

// Whisper continues the style of its prompt. A short mixed Levantine/Gulf + English
// sample nudges it to keep both languages in their own scripts instead of
// translating or transliterating. Kept well under Whisper's 224-token prompt limit.
const STYLE_SEED = "Hi, كيفك؟ شو الأخبار؟ تمام الحمد لله. وش رأيك we meet بكرا الصبح؟ OK, sounds good.";

// Phrases Whisper is known to invent on silence or noise.
const HALLUCINATIONS = [
  /^\s*(thank you|thanks)( so much)?( for watching)?[.!]?\s*$/i,
  /^\s*(please )?subscribe.*$/i,
  /amara\.org/i,
  /^\s*(شكرا|شكراً) (لكم )?(على|ل)\s?(المشاهدة|المتابعة).*$/,
  /اشتركوا في القناة/,
  /ترجمة نانسي قنقر/,
  /^\s*[.…\s]*$/,
];

// seed=false leaves out the style sample: on long meeting chunks that open with silence,
// Whisper can follow the sample and collapse 30 seconds of speech into "Thank you."
function buildPrompt(dictionary = [], seed = true) {
  const words = dictionary.filter(Boolean).slice(0, 40).join(", ");
  if (!seed) return words ? `${words}.` : "";
  return words ? `${words}. ${STYLE_SEED}` : STYLE_SEED;
}

/**
 * @param {Buffer} audio      encoded audio (webm/opus from MediaRecorder)
 * @param {object} cfg        loaded config
 * @param {object} [opts]     segments: also return timestamped segments; seed: false to skip the
 *                            style sample (meetings); filename; timeoutMs
 */
async function transcribe(audio, cfg, opts = {}) {
  const model = opts.model || cfg.transcribeModel;
  const wait = limitedFor(model);
  if (wait) throw limitError(model, wait);
  if (!cfg.groqApiKey) throw new Error("No Groq API key. Add groqApiKey to config.json.");

  const form = new FormData();
  const filename = opts.filename || "audio.webm"; // extension tells Groq the format
  form.append("file", new Blob([audio]), filename);
  form.append("model", model);
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  const prompt = buildPrompt(cfg.dictionary, opts.seed !== false);
  if (prompt) form.append("prompt", prompt);

  const res = await fetch(URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.groqApiKey}` },
    body: form,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after")) || 60;
      limitedUntil.set(model, Date.now() + seconds * 1000);
      throw limitError(model, seconds);
    }
    throw Object.assign(new Error(`Groq ${res.status}: ${body.slice(0, 300)}`), { status: res.status });
  }
  const data = await res.json();

  // Drop segments Whisper itself flags as probably-not-speech, and stock phrases stretched
  // over seconds of audio (a real "thank you" takes about one second).
  const segments = (data.segments || []).filter(
    (s) =>
      !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.8) &&
      !(s.end - s.start > 3 && HALLUCINATIONS.some((re) => re.test(s.text)))
  );
  let text = (data.segments ? segments.map((s) => s.text).join("") : data.text || "").trim();
  // "Thank you" is also something people really say: keep it when it is short and Whisper is sure.
  const sure = segments.length > 0 && segments.every((s) => s.end - s.start <= 3 && s.no_speech_prob < 0.2 && s.avg_logprob > -0.6);
  if (!/[\p{L}\p{N}]/u.test(text) || (!sure && HALLUCINATIONS.some((re) => re.test(text)))) text = "";

  return {
    text,
    language: data.language || null,
    segments: opts.segments ? segments.map((s) => ({ start: s.start, end: s.end, text: s.text.trim() })) : undefined,
  };
}

// ---------------------------------------------------------------- free-tier limits

// Groq's free tier allows a fixed number of requests a day *per model*. Once a model says
// "no more until ...", remember it, so the next dictation goes straight to the other one.
const limitedUntil = new Map(); // model -> time it accepts requests again

function limitedFor(model) {
  return Math.max(0, Math.ceil(((limitedUntil.get(model) || 0) - Date.now()) / 1000));
}

function limitError(model, seconds) {
  return Object.assign(new Error(`Groq limit reached for ${model}; free again in ${seconds}s`), { status: 429, limit: true, retryAfter: seconds });
}

/**
 * Dictation: try the main model, then the backup, which has its own separate daily limit.
 * A dropped connection or server error gets one more try. If speech was recorded but Whisper
 * returned nothing, ask once more without the style sample, which can swallow real speech.
 */
async function transcribeDictation(audio, cfg, opts = {}) {
  const run = opts.transcribe || transcribe;
  const models = [...new Set([cfg.transcribeModel, cfg.transcribeFallbackModel].filter(Boolean))];
  // Long enough to upload a long recording, short enough that a dead connection is noticed.
  const timeoutMs = 12000 + Math.round((opts.durationMs || 60000) / 10);
  const giveUpAt = Date.now() + timeoutMs * 2;
  let limit = null;
  let error = null;
  for (const model of models) {
    for (let attempt = 0; attempt < 2 && Date.now() < giveUpAt; attempt++) {
      try {
        const r = await run(audio, cfg, { model, timeoutMs });
        if (r.text) return { ...r, model };
        const again = await run(audio, cfg, { model, timeoutMs, seed: false }).catch(() => null);
        return { ...(again?.text ? again : r), model };
      } catch (e) {
        console.error(`[transcribe] ${model} failed: ${e.message}`);
        if (e.limit) {
          if (!limit || e.retryAfter < limit.retryAfter) limit = e;
          break;
        }
        error = e;
        if (e.status && e.status < 500) break; // a bad key or blocked network will not fix itself
        if (e.name === "TimeoutError") break;
      }
    }
  }
  throw error || limit || new Error("no speech model configured");
}

module.exports = { transcribe, transcribeDictation };
