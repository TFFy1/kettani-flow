// Each person's own API keys, typed into the settings window, so every install runs on the
// account of whoever uses it. Stored in keys.json beside config.json, encrypted with Windows'
// per-user protection (Electron safeStorage, DPAPI): only the same Windows account can read
// them back, and the full key is never sent to a page.
const fs = require("fs");
const path = require("path");

const PROVIDERS = ["groq", "anthropic", "gemini"];

// Where each provider hands out keys (opened from the settings window).
const KEY_PAGES = {
  groq: "https://console.groq.com/keys",
  anthropic: "https://console.anthropic.com/settings/keys",
  gemini: "https://aistudio.google.com/apikey",
};

let safeStorage = null;
try {
  safeStorage = require("electron").safeStorage || null; // absent when run under plain Node
} catch {}

const fileIn = (dir) => path.join(dir, "keys.json");

function readRaw(dir) {
  try {
    return JSON.parse(fs.readFileSync(fileIn(dir), "utf8"));
  } catch {
    return {};
  }
}

/** { groq, anthropic, gemini }: the keys saved in the app, "" where none (or unreadable). */
function read(dir) {
  const raw = readRaw(dir);
  const out = {};
  for (const p of PROVIDERS) {
    out[p] = "";
    if (!raw[p] || !safeStorage) continue;
    try {
      out[p] = safeStorage.decryptString(Buffer.from(raw[p], "base64"));
    } catch {
      // Saved by another Windows account, or the protection key was lost: ask again.
    }
  }
  return out;
}

/** Save one provider's key; an empty key removes it. Throws when it cannot be stored safely. */
function save(dir, provider, key) {
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider ${provider}`);
  const raw = readRaw(dir);
  if (key) {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) throw new Error("secure storage is not available");
    raw[provider] = safeStorage.encryptString(key).toString("base64");
  } else {
    delete raw[provider];
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fileIn(dir), JSON.stringify(raw, null, 2));
}

/** Trimmed key, or null when it cannot be a key (spaces inside, far too short or long). */
function clean(key) {
  const k = String(key || "").trim();
  return /^[\x21-\x7e]{20,300}$/.test(k) ? k : null;
}

/** Last four characters, for "ends in …abcd" without showing the key. */
const tail = (key) => (key ? key.slice(-4) : "");

module.exports = { PROVIDERS, KEY_PAGES, read, save, clean, tail };
