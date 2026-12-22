// Updates from the GitHub Releases of the public kettani-flow repo (build.publish in package.json).
// The installed app checks shortly after it starts and every few hours, downloads a new version in
// the background, and installs it when Kettani Flow next closes, or right away from the tray or
// the notification. Running from source (npm start) never updates.
const { app } = require("electron");

const FIRST_CHECK_MS = 30 * 1000;
const EVERY_MS = 3 * 60 * 60 * 1000;

let updater = null;
let state = "idle"; // idle | checking | downloading | ready | error
let readyVersion = null;
let manual = false; // the person asked from the tray: tell them the outcome
let hooks = { onChange() {}, notify() {}, t: (k) => k, isBusy: () => false };

function start(h) {
  hooks = { ...hooks, ...h };
  if (!app.isPackaged || process.env.KETTANI_FLOW_NO_UPDATES === "1") return;
  try {
    updater = require("electron-updater").autoUpdater;
  } catch (e) {
    return console.error("[update] updater missing:", e.message);
  }
  updater.logger = { info: () => {}, warn: (m) => console.warn("[update]", m), error: (m) => console.error("[update]", m), debug: () => {} };
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;

  updater.on("checking-for-update", () => set("checking"));
  updater.on("update-not-available", () => {
    set("idle");
    if (manual) hooks.notify(hooks.t("update.none", { version: app.getVersion() }), "");
    manual = false;
  });
  updater.on("update-available", (info) => {
    console.log(`[update] ${info.version} available, downloading`);
    set("downloading");
  });
  updater.on("update-downloaded", (info) => {
    readyVersion = info.version;
    console.log(`[update] ${info.version} downloaded; installs on restart`);
    set("ready");
    manual = false;
    hooks.notify(hooks.t("update.readyTitle"), hooks.t("update.readyBody", { version: info.version }), () => restartNow());
  });
  updater.on("error", (e) => {
    console.error("[update] failed:", (e && e.message) || e);
    set(readyVersion ? "ready" : "error");
    if (manual) hooks.notify(hooks.t("update.failed"), "");
    manual = false;
  });

  setTimeout(check, FIRST_CHECK_MS);
  setInterval(check, EVERY_MS);
}

function set(s) {
  state = s;
  hooks.onChange();
}

function check(fromTray = false) {
  if (!updater) return;
  if (state === "checking" || state === "downloading") return;
  if (state === "ready") {
    if (fromTray === true) restartNow();
    return;
  }
  manual = fromTray === true;
  updater.checkForUpdates().catch(() => {}); // reported through "error"
}

// Install now: quiet installer, then Kettani Flow opens again. Waits while dictating or taking notes.
function restartNow() {
  if (!updater || state !== "ready") return;
  if (hooks.isBusy()) {
    hooks.notify(hooks.t("update.busy"), "");
    return;
  }
  console.log(`[update] restarting into ${readyVersion}`);
  setImmediate(() => updater.quitAndInstall(true, true));
}

/** For the tray: what the update item should say and do. */
function status() {
  return { available: !!updater, state, version: readyVersion };
}

module.exports = { start, check, restartNow, status };
