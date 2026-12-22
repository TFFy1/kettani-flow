// Settings live in config.json (gitignored). API keys are each person's own, typed into the
// settings window and kept encrypted in keys.json (keys.js); the older Groq.TOKEN /
// Anthropic.TOKEN / Gemini.TOKEN files beside it still work. Running from source: the project folder. Installed app:
// %APPDATA%Kettani Flow, because the app's own files are read-only.
// A missing file is created from DEFAULTS on first run.
const fs = require("fs");
const path = require("path");
const keys = require("./keys");

const ROOT = path.join(__dirname, "..");
const INSTALLED = __dirname.includes("app.asar");
// KETTANI_FLOW_DIR points a test run at a throwaway settings folder.
const DIR = process.env.KETTANI_FLOW_DIR ? process.env.KETTANI_FLOW_DIR : INSTALLED ? path.join(process.env.APPDATA || "", "Kettani Flow") : ROOT;
const FILE = path.join(DIR, "config.json");

const DEFAULTS = {
  // Keys. Easiest to add in the settings window (tray menu > Settings), which keeps them
  // encrypted. These fields, *.TOKEN files and GROQ_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY
  // environment variables are read when no key was added there.
  groqApiKey: "",
  anthropicApiKey: "",
  geminiApiKey: "", // optional; from aistudio.google.com, or a Gemini.TOKEN file

  // What starts dictation and what sends. Easiest to change in the Settings
  // window (tray menu). Mouse: "XButton1" (back side button), "XButton2" (forward), "Middle".
  // Keyboard: a key with Ctrl/Alt/Shift/Win, e.g. "F9", "Ctrl+Alt+K", "Ctrl+Space". "none" turns one off.
  dictateButton: "XButton1",
  enterButton: "XButton2",

  // "auto" follows Windows; "en" or "ar" to choose.
  uiLanguage: "auto",
  // The Settings window after the launch animation.
  showControlsAtLaunch: true,

  // Speech to text (Groq).
  transcribeModel: "whisper-large-v3",
  // Used for dictation when the main speech model's free daily limit is used up.
  transcribeFallbackModel: "whisper-large-v3-turbo",
  // Meetings use this one only, so a long call can never use up your main dictation limit.
  meetingTranscribeModel: "whisper-large-v3-turbo",
  // Clean-up pass after transcription. Set to "" to paste the raw transcript.
  // claude-* runs on Anthropic, gemini-* on Google, anything else on Groq (free tier).
  formatModel: "openai/gpt-oss-120b",
  // Used when the main model fails or its free daily limit is used up.
  formatFallbackModel: "qwen/qwen3.8-27b",
  // Meeting notes write-up.
  notesModel: "openai/gpt-oss-120b",

  // Words and names you use often; spelled exactly like this in the output.
  dictionary: [],

  // Stop listening automatically after this many seconds.
  maxDictationSeconds: 360,
  sounds: true,

  // Meetings
  meetingAutoDetect: true, // offer to take notes when a meeting starts (never starts by itself)
  meetingChunkSeconds: 120, // seconds of speech per request; longer = fewer against Groq's daily limit
  // Seconds the meeting app must release the mic before notes are written.
  meetingEndGraceSeconds: 20,
  startWithWindows: true, // launch Kettani Flow when you sign in to Windows
  speakerThreshold: 0.4, // how alike two voices must sound to be one person (lower = fewer speakers)
  notesFolder: "", // default: Documents\\Kettani Flow Notes
};

function load() {
  let user = {};
  if (fs.existsSync(FILE)) {
    try {
      user = JSON.parse(fs.readFileSync(FILE, "utf8"));
    } catch (e) {
      throw new Error(`config.json is not valid JSON: ${e.message}`);
    }
  } else {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(DEFAULTS, null, 2));
  }
  const cfg = { ...DEFAULTS, ...user };
  // 45 was the old default, saved into existing files. It used 160 requests an hour against
  // a free limit of 100 a day.
  if (cfg.meetingChunkSeconds === 45) cfg.meetingChunkSeconds = DEFAULTS.meetingChunkSeconds;
  // Key lookup order: the key typed into the settings window (keys.json, encrypted), then
  // config.json, then Groq.TOKEN / Anthropic.TOKEN / Gemini.TOKEN next to it, then env vars.
  // keySources says which one won, so the window can tell the person.
  const saved = keys.read(DIR);
  cfg.keySources = {};
  for (const [p, field, file, env] of [
    ["groq", "groqApiKey", "Groq.TOKEN", "GROQ_API_KEY"],
    ["anthropic", "anthropicApiKey", "Anthropic.TOKEN", "ANTHROPIC_API_KEY"],
    ["gemini", "geminiApiKey", "Gemini.TOKEN", "GEMINI_API_KEY"],
  ]) {
    const found = [
      ["app", saved[p]],
      ["config", cfg[field]],
      ["file", tokenFile(file)],
      ["env", process.env[env]],
    ].find(([, v]) => v);
    cfg[field] = found ? found[1] : "";
    cfg.keySources[p] = found ? found[0] : "";
  }
  return cfg;
}

function tokenFile(name) {
  const p = path.join(DIR, name);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : "";
}

module.exports = { load, FILE, ROOT, DIR, INSTALLED, DEFAULTS };
