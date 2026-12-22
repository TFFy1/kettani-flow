// Kettani Flow main process.
//
// Side button (dictate) toggles listening. When you stop, the audio goes to Groq
// Whisper, then through a short clean-up pass that sees the app and the text around
// your cursor, and the result is pasted where you were typing (dictation.js).
// The other side button presses Enter, or, while listening, stops + pastes + sends.
// Both are rebindable (binds.js, settings.html), and everything shown is in English or Arabic (i18n.js).
const {
  app, BrowserWindow, Tray, Menu, nativeImage, screen, clipboard, ipcMain,
  session, desktopCapturer, Notification, shell,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const config = require("./config");
const { Helper } = require("./helper");
const { transcribeDictation } = require("./transcribe");
const { Dictation } = require("./dictation");
const { logToFile } = require("./log");
const { formatTranscript } = require("./format");
const { applyBidi } = require("./bidi");
const { MeetingManager } = require("./meeting");
const diarize = require("./diarize");
const binds = require("./binds");
const i18n = require("./i18n");
const keys = require("./keys");
const updater = require("./updater");
const Anthropic = require("@anthropic-ai/sdk").default;

// One copy at a time. Opening the app again while it runs plays the "already running" animation.
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();
else app.on("second-instance", () => app.isReady() && openedAgain());
// Windows starts the installed app with --startup at sign-in: no animation then.
const QUIET_START = process.argv.includes("--startup");
const APP_ID = "com.kettani.flow"; // must match build.appId in package.json

let cfg;
let helper;
let notch;
let splashWin;
let meetingWin;
let tray;
let meetings;
let summaryWin;
let summaryRecord = null; // the meeting the panel is showing
let settingsWin;

// ---------------------------------------------------------------- language

function uiLang() {
  return i18n.resolve(cfg?.uiLanguage, app.getPreferredSystemLanguages?.()[0] || app.getLocale());
}
const t = (key, vars) => i18n.t(uiLang(), key, vars);

// Pages ask for their words when they load, and hear about a change of language.
ipcMain.on("i18n:get", (e) => (e.returnValue = i18n.pack(uiLang())));
let shownLang = null;
function broadcastLanguage() {
  const lang = uiLang();
  if (lang === shownLang) return;
  shownLang = lang;
  const pack = i18n.pack(lang);
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("i18n:changed", pack);
  settingsWin?.setTitle(`${t("set.title")} · Kettani Flow`);
}

// A bind from config.json; one that cannot be read falls back to the default.
function bindFor(key) {
  const b = binds.parse(cfg[key]);
  if (!b) console.error(`[binds] ${key} "${cfg[key]}" not understood; using ${config.DEFAULTS[key]}`);
  return b || binds.parse(config.DEFAULTS[key]);
}

function sendBinds() {
  helper.send({ cmd: "buttons", dictate: binds.toHelper(bindFor("dictateButton")), enter: binds.toHelper(bindFor("enterButton")) });
}

const NOTCH_W = 420;
const NOTCH_H = 140;

// ---------------------------------------------------------------- dictation

let dictation; // see dictation.js

ipcMain.on("dictation:started", (_e, m) => dictation.started(m));
ipcMain.on("dictation:failed", (_e, m) => dictation.failed(m));
ipcMain.on("dictation:audio", (_e, m) => dictation.audio(m));

// A recording Groq could not take is kept, so nothing you said is lost.
const failedFile = () => path.join(app.getPath("userData"), "failed-dictation.webm");

function createDictation() {
  return new Dictation({
    getCfg: () => cfg,
    helper,
    notch: (channel, payload) => notch && !notch.isDestroyed() && notch.webContents.send(channel, payload),
    onStart: placeNotch,
    transcribe: transcribeDictation,
    format: formatTranscript,
    finalize: (text, ctx) => withSmartSpacing(applyBidi(text), ctx),
    paste: pasteText,
    copy: (text) => clipboard.writeText(text),
    t,
    saveHistory,
    saveFailed(audio, why) {
      fs.writeFile(failedFile(), audio, (e) => {
        if (e) return console.error("[dictation] could not keep the recording:", e.message);
        buildTrayMenu();
        notify(t("notify.notTranscribed"), t("notify.notTranscribedBody", { why }), () => dictation.retry());
      });
    },
    loadFailed: () => (fs.existsSync(failedFile()) ? fs.readFileSync(failedFile()) : null),
    clearFailed: () => (fs.rmSync(failedFile(), { force: true }), buildTrayMenu()),
  });
}

function withSmartSpacing(text, ctx) {
  const before = ctx && ctx.before;
  if (!before || ctx.selected) return text;
  // Continue the sentence with one space unless we're at a line start or after whitespace.
  if (/\s$/.test(before) || /^[\s.,!?؟،:;)\]}]/.test(text)) return text;
  return " " + text;
}

// Puts text in the focused box through the clipboard, then gives the old clipboard back.
// Returns false when the paste did not go through; the text then stays on the clipboard.
let restore = null; // { text, timer } while the old clipboard is waiting to be put back
async function pasteText(text) {
  // Electron 45's clipboard calls return promises, so each one is awaited; images are not restored.
  let old = restore?.text;
  clearTimeout(restore?.timer);
  restore = null;
  if (old === undefined) old = await clipboard.readText().catch(() => "");
  await clipboard.writeText(text);
  if (!(await helper.paste())) return false;
  // Slow apps read the clipboard late: putting the old text back too early would paste that instead.
  const timer = setTimeout(async () => {
    restore = null;
    // Leave it alone if you copied something new meanwhile.
    if (old && (await clipboard.readText().catch(() => "")) === text) await clipboard.writeText(old).catch(() => {});
  }, 1200);
  restore = { text: old || "", timer };
  return true;
}

function saveHistory(raw, text, ctx, language) {
  const line = JSON.stringify({ at: new Date().toISOString(), app: ctx?.process, language, raw, text });
  fs.appendFile(path.join(app.getPath("userData"), "history.jsonl"), line + "\n", () => {});
  buildTrayMenu(); // "Paste last transcript" is available now
}

// ---------------------------------------------------------------- windows

function placeNotch() {
  if (!notch || notch.isDestroyed()) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = display.workArea;
  notch.setBounds({
    x: Math.round(wa.x + (wa.width - NOTCH_W) / 2),
    y: Math.round(wa.y + wa.height - NOTCH_H),
    width: NOTCH_W,
    height: NOTCH_H,
  });
}

function createNotch() {
  notch = new BrowserWindow({
    width: NOTCH_W,
    height: NOTCH_H,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    title: "Kettani Flow",
    webPreferences: { preload: path.join(__dirname, "preload.js"), backgroundThrottling: false },
  });
  notch.webContents.on("render-process-gone", (_e, d) => {
    console.error("[notch] page crashed:", d.reason);
    if (d.reason !== "clean-exit") setTimeout(() => !notch.isDestroyed() && notch.reload(), 500);
  });
  notch.setAlwaysOnTop(true, "screen-saver");
  notch.setIgnoreMouseEvents(true, { forward: true }); // fully click-through
  notch.loadFile(path.join(__dirname, "notch.html"));
  notch.once("ready-to-show", () => {
    placeNotch();
    notch.showInactive();
  });
  screen.on("display-metrics-changed", placeNotch);
  screen.on("display-added", placeNotch);
  screen.on("display-removed", placeNotch);
}

function createMeetingWindow() {
  meetingWin = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), backgroundThrottling: false },
  });
  meetingWin.loadFile(path.join(__dirname, "meeting.html"));
}

// Meeting summary panel: slides in at the bottom right when notes are ready.
function showSummary(record) {
  if (!record) return;
  summaryRecord = record;
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = 460;
  const height = Math.min(720, wa.height - 24);
  const bounds = { x: wa.x + wa.width - width - 8, y: wa.y + wa.height - height - 8, width, height };
  const send = () => summaryWin.webContents.send("summary:data", record);
  if (summaryWin && !summaryWin.isDestroyed()) {
    summaryWin.setBounds(bounds);
    send();
    summaryWin.showInactive();
    return;
  }
  summaryWin = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    title: `Kettani Flow · ${t("sum.window")}`,
    icon: ICON(64),
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  summaryWin.loadFile(path.join(__dirname, "summary.html"));
  summaryWin.webContents.once("did-finish-load", () => {
    send();
    summaryWin.showInactive(); // don't take the keyboard away from whatever you're typing in
  });
  summaryWin.on("closed", () => (summaryWin = null));
}

function lastMeetingRecord() {
  const dir = path.join(app.getPath("userData"), "meetings");
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    return files.length ? JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8")) : null;
  } catch {
    return null;
  }
}

ipcMain.on("summary:copy", (_e, text) => {
  Promise.resolve(clipboard.writeText(String(text || ""))).catch((e) => console.error("[summary] copy failed:", e.message));
});
ipcMain.on("summary:open", () => summaryRecord?.file && shell.openPath(summaryRecord.file));
ipcMain.on("summary:close", () => summaryWin?.close());

// "Take notes?" question above the pill. It never takes the keyboard from what you are doing.
function askForNotes({ app: appName, seconds }) {
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const W = 460;
  const H = 96;
  const win = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - W) / 2),
    y: wa.y + wa.height - H - 44,
    width: W,
    height: H,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    title: "Kettani Flow",
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.loadFile(path.join(__dirname, "prompt.html"), { query: { app: appName } });
  win.once("ready-to-show", () => !win.isDestroyed() && win.showInactive());
  const close = () => !win.isDestroyed() && win.destroy();
  const answer = new Promise((resolve) => {
    const timer = setTimeout(close, seconds * 1000);
    const onAnswer = (e, yes) => {
      if (win.isDestroyed() || e.sender !== win.webContents) return;
      resolve(yes === true);
      close();
    };
    ipcMain.on("prompt:answer", onAnswer);
    win.on("closed", () => {
      clearTimeout(timer);
      ipcMain.removeListener("prompt:answer", onAnswer);
      resolve(false); // no answer means no
    });
  });
  return { answer, close };
}

// ---------------------------------------------------------------- meetings

const recorder = {
  async start(meetingId) {
    // userGesture=true lets the hidden page call getDisplayMedia without a click.
    const result = await meetingWin.webContents.executeJavaScript(
      `window.startMeeting(${JSON.stringify(meetingId)}, 60)`,
      true
    );
    if (result && result.warning) notify(t("notify.meeting"), t(`notify.${result.warning}`));
  },
  async stop() {
    await meetingWin.webContents.executeJavaScript("window.stopMeeting()", true);
    await sleep(400); // let the final chunk messages arrive
  },
};

ipcMain.on("meeting:chunk", (_e, chunk) => meetings.onChunk(chunk));

// ---------------------------------------------------------------- tray

// The Kettani Flow mark (src/assets/logo-mark.svg, exported to PNG at a few sizes).
const ICON = (size) => path.join(__dirname, "assets", `icon-${size}.png`);

function trayIcon() {
  const img = nativeImage.createFromPath(ICON(16));
  img.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(ICON(32)) }); // sharp on high-DPI screens
  return img;
}

function buildTrayMenu() {
  const active = meetings?.isActive();
  const notesDir = cfg.notesFolder || path.join(os.homedir(), "Documents", "Kettani Flow Notes");
  const shown = (key) => binds.label(bindFor(key), t);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t("tray.controls", { dictate: shown("dictateButton"), enter: shown("enterButton") }), enabled: false },
      { label: t("tray.buttons"), click: openSettings },
      {
        label: t("tray.language"),
        submenu: i18n.LANGS.map((lang) => ({
          label: i18n.t(lang, `lang.${lang}`),
          type: "radio",
          checked: uiLang() === lang,
          click: () => saveSetting("uiLanguage", lang),
        })),
      },
      { type: "separator" },
      { label: t("tray.pasteLast"), enabled: !!dictation.lastText, click: () => pasteText(dictation.lastText) },
      { label: t("tray.retry"), enabled: fs.existsSync(failedFile()), click: () => dictation.retry() },
      { type: "separator" },
      active
        ? { label: t("tray.stopNotes"), click: () => meetings.stop({ manual: true }).then(buildTrayMenu) }
        : { label: t("tray.startNotes"), click: () => meetings.start({ app: "Meeting", title: "Manual" }).then(buildTrayMenu) },
      {
        label: t("tray.askMeetings"),
        type: "checkbox",
        checked: cfg.meetingAutoDetect,
        click: (item) => saveSetting("meetingAutoDetect", item.checked),
      },
      { label: t("tray.lastSummary"), enabled: !!lastMeetingRecord(), click: () => showSummary(lastMeetingRecord()) },
      { label: t("tray.notesFolder"), click: () => (fs.mkdirSync(notesDir, { recursive: true }), shell.openPath(notesDir)) },
      { type: "separator" },
      {
        label: app.isPackaged ? t("tray.startWithWindows") : t("tray.startWithWindowsDev"),
        enabled: app.isPackaged,
        type: "checkbox",
        checked: app.getLoginItemSettings(loginArgs()).openAtLogin,
        click: (item) => saveSetting("startWithWindows", item.checked),
      },
      { label: t("tray.editSettings"), click: () => shell.openPath(config.FILE) },
      { label: t("tray.reload"), click: reloadConfig },
      { label: t("tray.log"), click: () => shell.openPath(path.join(app.getPath("userData"), "kettani-flow.log")) },
      { type: "separator" },
      updateItem(),
      { label: t("tray.quit"), click: () => app.quit() },
    ])
  );
}

// The tray's update line: check, show progress, or restart into a downloaded version.
function updateItem() {
  const u = updater.status();
  if (!u.available) return { label: t("update.dev", { version: app.getVersion() }), enabled: false };
  if (u.state === "ready") return { label: t("update.restart", { version: u.version }), click: () => updater.restartNow() };
  if (u.state === "checking") return { label: t("update.checking"), enabled: false };
  if (u.state === "downloading") return { label: t("update.downloading"), enabled: false };
  return { label: t("update.check", { version: app.getVersion() }), click: () => updater.check(true) };
}

// Keep the Windows sign-in entry in step with the startWithWindows setting.
// Only the installed app manages the sign-in entry, so running from source never takes it over.
function applyStartup() {
  if (!app.isPackaged) return;
  const want = cfg.startWithWindows !== false;
  if (app.getLoginItemSettings(loginArgs()).openAtLogin !== want) app.setLoginItemSettings({ ...loginArgs(), openAtLogin: want });
  // The entry made under the old name (FlowLite) would start a second copy: remove it.
  const legacy = { ...loginArgs(), name: "FlowLite" };
  if (app.getLoginItemSettings(legacy).openAtLogin) app.setLoginItemSettings({ ...legacy, openAtLogin: false });
}

// Kettani Flow used to be called FlowLite. Bring its history, speaker model, saved
// meetings and notes folder over once, so nothing is lost with the new name.
function migrateFromFlowLite() {
  const oldDir = path.join(app.getPath("appData"), "FlowLite");
  const newDir = app.getPath("userData");
  if (!fs.existsSync(oldDir) || path.resolve(oldDir) === path.resolve(newDir)) return;
  for (const item of ["history.jsonl", "models", "meetings"]) {
    const from = path.join(oldDir, item);
    const to = path.join(newDir, item);
    if (fs.existsSync(from) && !fs.existsSync(to)) fs.cpSync(from, to, { recursive: true });
  }
  if (cfg.notesFolder) return; // a folder you chose yourself stays where it is
  const oldNotes = path.join(os.homedir(), "Documents", "FlowLite Notes");
  const newNotes = path.join(os.homedir(), "Documents", "Kettani Flow Notes");
  if (!fs.existsSync(oldNotes) || fs.existsSync(newNotes)) return;
  fs.renameSync(oldNotes, newNotes);
  const meetingsDir = path.join(newDir, "meetings");
  for (const f of fs.existsSync(meetingsDir) ? fs.readdirSync(meetingsDir) : []) {
    const file = path.join(meetingsDir, f);
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    if (rec.file && rec.file.startsWith(oldNotes)) {
      rec.file = newNotes + rec.file.slice(oldNotes.length);
      fs.writeFileSync(file, JSON.stringify(rec));
    }
  }
}

function loginArgs() {
  // In development Electron runs this folder as an argument.
  return app.isPackaged
    ? { name: "Kettani Flow", args: ["--startup"] }
    : { name: "Kettani Flow", path: process.execPath, args: [path.resolve(__dirname, "..")] };
}

// ---------------------------------------------------------------- launch animation

// Opening the app (Start menu, or again while it runs) plays the animation, then shows
// Settings, so the binds and keys can be changed right away.
let controlsAfterSplash = false;

function showSplash({ again = false } = {}) {
  if (splashWin && !splashWin.isDestroyed()) return;
  // Without a Groq key nothing works, so the window comes up to ask for one either way.
  controlsAfterSplash = cfg.showControlsAtLaunch !== false || !cfg.groqApiKey;
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const W = 460;
  const H = 340;
  splashWin = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - W) / 2),
    y: Math.round(wa.y + (wa.height - H) / 2),
    width: W,
    height: H,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    title: "Kettani Flow",
    webPreferences: { preload: path.join(__dirname, "preload.js"), autoplayPolicy: "no-user-gesture-required" },
  });
  splashWin.setIgnoreMouseEvents(true);
  const query = { button: binds.label(bindFor("dictateButton"), t) };
  if (again) query.again = "1";
  if (cfg.sounds) query.sound = "1";
  splashWin.loadFile(path.join(__dirname, "splash.html"), { query });
  splashWin.once("ready-to-show", () => splashWin?.showInactive());
  const win = splashWin;
  setTimeout(() => finishSplash(win), 5000); // in case the page never reports back
}

function finishSplash(win = splashWin) {
  if (!win || win.isDestroyed()) return;
  win.destroy();
  if (controlsAfterSplash) {
    controlsAfterSplash = false;
    openSettings();
  }
}

ipcMain.on("splash:done", () => finishSplash());

function openedAgain() {
  if (settingsWin && !settingsWin.isDestroyed()) return openSettings();
  showSplash({ again: true });
}

// ---------------------------------------------------------------- buttons and language window

let capturing = null; // "dictate" | "enter" while waiting for the new button or key
let captureTimer = null;
let settingsNotice = null; // { kind: "ok" | "info" | "error", text }

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const W = 480;
  const H = 430; // replaced by the card's real height as soon as it is drawn
  settingsWin = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - W) / 2),
    y: Math.round(wa.y + (wa.height - H) / 2),
    width: W,
    height: H,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    title: `${t("set.title")} · Kettani Flow`,
    icon: ICON(64),
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  settingsWin.loadFile(path.join(__dirname, "settings.html"));
  settingsWin.once("ready-to-show", () => {
    settingsWin.show();
    settingsWin.focus();
  });
  settingsWin.on("closed", () => {
    stopCapture();
    settingsWin = null;
    settingsNotice = null;
    keyNotice = null;
  });
}

function settingsState() {
  const shown = (key) => {
    const b = bindFor(key);
    return { label: binds.label(b, t), off: b.kind === "none" };
  };
  // Only where each key came from and its last four characters: the key itself stays here.
  const keyState = {};
  for (const p of keys.PROVIDERS) keyState[p] = { source: cfg.keySources?.[p] || "", tail: keys.tail(cfg[`${p}ApiKey`]) };
  return {
    dictate: shown("dictateButton"),
    enter: shown("enterButton"),
    capturing,
    typingKeys: binds.TYPING_KEYS,
    notice: settingsNotice,
    lang: uiLang(),
    showAtLaunch: cfg.showControlsAtLaunch !== false,
    keys: keyState,
    keyBusy,
    keyNotice,
    needKey: !cfg.groqApiKey,
  };
}

// ---------------------------------------------------------------- the person's own API keys

let keyBusy = null; // provider being checked
let keyNotice = null; // { provider, kind: "ok" | "info" | "error", text }
const PROVIDER_NAMES = { groq: "Groq", anthropic: "Anthropic", gemini: "Gemini" };

// Ask the provider whether it accepts the key, with a call that costs nothing (list models).
// "ok", "rejected", or "unchecked" when the provider could not be reached.
async function checkKey(provider, key) {
  const verdict = (status) => (status === 401 || status === 403 ? "rejected" : status >= 200 && status < 300 ? "ok" : "unchecked");
  try {
    if (provider === "anthropic") {
      await new Anthropic({ apiKey: key, maxRetries: 0, timeout: 10000 }).models.list({ limit: 1 });
      return "ok";
    }
    const req =
      provider === "groq"
        ? ["https://api.groq.com/openai/v1/models", { Authorization: `Bearer ${key}` }]
        : ["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { "x-goog-api-key": key }];
    const res = await fetch(req[0], { headers: req[1], signal: AbortSignal.timeout(10000) });
    // Gemini answers a bad key with 400 API_KEY_INVALID.
    if (provider === "gemini" && res.status === 400 && /API_KEY_INVALID/.test(await res.text())) return "rejected";
    return verdict(res.status);
  } catch (e) {
    return e && e.status ? verdict(e.status) : "unchecked";
  }
}

async function addKey(provider, typed) {
  const name = PROVIDER_NAMES[provider];
  const key = keys.clean(typed);
  if (!key) {
    keyNotice = { provider, kind: "error", text: t("key.invalid") };
    return pushSettings();
  }
  keyBusy = provider;
  keyNotice = null;
  pushSettings();
  const result = await checkKey(provider, key);
  keyBusy = null;
  if (result === "rejected") {
    keyNotice = { provider, kind: "error", text: t("key.rejected", { name }) };
    return pushSettings();
  }
  try {
    keys.save(config.DIR, provider, key);
  } catch (e) {
    console.error("[keys] could not save:", e.message);
    keyNotice = { provider, kind: "error", text: t("key.storeFailed") };
    return pushSettings();
  }
  console.log(`[keys] ${provider} key added (${result})`);
  keyNotice = { provider, kind: result === "ok" ? "ok" : "info", text: t(result === "ok" ? "key.ok" : "key.unchecked", { name }) };
  reloadConfig();
}

function removeKey(provider) {
  try {
    keys.save(config.DIR, provider, "");
  } catch (e) {
    console.error("[keys] could not remove:", e.message);
  }
  console.log(`[keys] ${provider} key removed`);
  keyNotice = { provider, kind: "info", text: t("key.removed", { name: PROVIDER_NAMES[provider] }) };
  reloadConfig();
}

function pushSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("settings:state", settingsState());
}

// While capturing, the helper reports the next side/middle button or key instead of acting on it.
// The on-screen keyboard and mouse (settings.html) pick through chooseBind too.
function startCapture(which) {
  if (capturing !== which) console.log(`[binds] listening for ${which}`);
  capturing = which;
  helper.send({ cmd: "capture", on: true });
  clearTimeout(captureTimer);
  captureTimer = setTimeout(() => {
    console.log(`[binds] stopped listening for ${which}: nothing pressed`);
    settingsNotice = { kind: "info", text: t("set.timeout") };
    stopCapture();
  }, 45000);
  pushSettings();
}

function stopCapture() {
  clearTimeout(captureTimer);
  if (!capturing) return;
  capturing = null;
  helper?.send({ cmd: "capture", on: false });
  pushSettings();
}

function onCaptured(m) {
  if (!capturing) return;
  if (m.cancel) return stopCapture();
  chooseBind(binds.fromHelper(m), "pressed");
}

// A new button or key for the action being changed, pressed for real or picked on screen.
function chooseBind(bind, how) {
  const which = capturing;
  if (!which) return;
  const other = which === "dictate" ? "enter" : "dictate";
  const mine = bindFor(`${which}Button`);
  const theirs = bindFor(`${other}Button`);
  const problem = binds.check(bind, null);
  // The other action's button: swap the two, unless that would leave Dictate with nothing.
  const taken = theirs.kind !== "none" && binds.format(theirs) === binds.format(bind);
  const swap = taken && !(other === "dictate" && mine.kind === "none");
  if (problem || (taken && !swap)) {
    // Say why, and keep listening for another choice.
    console.log(`[binds] ${which}: refused ${binds.format(bind)} (${how}): ${problem || "taken"}`);
    settingsNotice = { kind: "error", text: t(problem || "bind.err.takenKeep", { action: t(`set.${other}`) }) };
    return startCapture(which);
  }
  clearTimeout(captureTimer);
  capturing = null;
  helper.send({ cmd: "capture", on: false }); // the helper already stopped if it was a real press
  const changes = { [`${which}Button`]: binds.format(bind) };
  if (swap) {
    changes[`${other}Button`] = binds.format(mine);
    settingsNotice = { kind: "ok", text: t("bind.swapped", { action: t(`set.${other}`), bind: binds.label(mine, t) }) };
  } else if (bind.kind === "mouse" && bind.button === 3) {
    settingsNotice = { kind: "info", text: t("bind.note.middle") };
  } else {
    settingsNotice = { kind: "ok", text: t("set.saved") };
  }
  console.log(`[binds] ${Object.entries(changes).map(([k, v]) => `${k.replace("Button", "")}: ${v}`).join(", ")} (${how})`);
  saveSettings(changes);
}

// A pick from the on-screen keyboard or mouse: { kind: "mouse", button } or { kind: "key", vk, mods }.
function pickedOnScreen(p) {
  if (!p || typeof p !== "object") return null;
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (p.kind === "mouse" && int(p.button, 1, 3)) return { kind: "mouse", button: p.button };
  if (p.kind === "key" && int(p.vk, 1, 254) && int(p.mods, 0, 15)) return { kind: "key", vk: p.vk, mods: p.mods };
  return null;
}

const fromSettings = (e) => settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
ipcMain.on("settings:ready", (e) => fromSettings(e) && pushSettings());
ipcMain.on("settings:capture", (e, which) => {
  if (!fromSettings(e) || (which !== "dictate" && which !== "enter")) return;
  settingsNotice = null;
  startCapture(which);
});
ipcMain.on("settings:cancel", (e) => fromSettings(e) && stopCapture());
ipcMain.on("settings:pick", (e, p) => {
  const bind = fromSettings(e) && capturing && pickedOnScreen(p);
  if (bind) chooseBind(bind, "on screen");
});
ipcMain.on("settings:off", (e, which) => {
  if (!fromSettings(e) || which !== "enter") return; // dictation always keeps a button
  stopCapture();
  settingsNotice = null;
  saveSetting("enterButton", "none");
});
ipcMain.on("settings:lang", (e, lang) => {
  if (!fromSettings(e) || !i18n.LANGS.includes(lang)) return;
  settingsNotice = keyNotice = null; // they were written in the other language
  saveSetting("uiLanguage", lang);
});
ipcMain.on("settings:showAtLaunch", (e, on) => fromSettings(e) && saveSetting("showControlsAtLaunch", !!on));
ipcMain.on("settings:key", (e, m) => {
  if (!fromSettings(e) || keyBusy || !m || !keys.PROVIDERS.includes(m.provider) || typeof m.key !== "string") return;
  addKey(m.provider, m.key);
});
ipcMain.on("settings:keyRemove", (e, provider) => {
  if (!fromSettings(e) || keyBusy || !keys.PROVIDERS.includes(provider) || cfg.keySources?.[provider] !== "app") return;
  removeKey(provider);
});
ipcMain.on("settings:keyPage", (e, provider) => fromSettings(e) && keys.KEY_PAGES[provider] && shell.openExternal(keys.KEY_PAGES[provider]));
ipcMain.on("settings:keyEdit", (e) => {
  if (!fromSettings(e) || !keyNotice) return;
  keyNotice = null; // an old message should not sit under a key being retyped
  pushSettings();
});
ipcMain.on("settings:close", (e) => fromSettings(e) && settingsWin.close());
// wide: the on-screen keyboard is open and needs more room.
// { height, wide }, or a bare height from an older page.
ipcMain.on("settings:size", (e, size) => {
  if (!fromSettings(e)) return;
  const { height, wide } = typeof size === "object" && size ? size : { height: size, wide: false };
  const b = settingsWin.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const h = Math.max(200, Math.min(wa.height, Math.round(Number(height) || 0)));
  const w = Math.min(wa.width, wide === true ? 620 : 480);
  if (h === b.height && w === b.width) return;
  // Grow downward and to both sides, but never past the edges of the screen.
  const y = Math.max(wa.y, Math.min(b.y, wa.y + wa.height - h));
  const x = Math.max(wa.x, Math.min(Math.round(b.x - (w - b.width) / 2), wa.x + wa.width - w));
  // Windows keeps the width of a window that can't be resized: allow it just for this change.
  settingsWin.setResizable(true);
  settingsWin.setBounds({ x, y, width: w, height: h });
  settingsWin.setResizable(false);
});

function saveSetting(key, value) {
  saveSettings({ [key]: value });
}

function saveSettings(changes) {
  const raw = fs.existsSync(config.FILE) ? JSON.parse(fs.readFileSync(config.FILE, "utf8")) : {};
  Object.assign(raw, changes);
  fs.writeFileSync(config.FILE, JSON.stringify(raw, null, 2));
  reloadConfig();
}

function reloadConfig() {
  try {
    cfg = config.load();
  } catch (e) {
    return notify(t("notify.settingsBad"), e.message);
  }
  sendBinds();
  applyStartup();
  buildTrayMenu();
  broadcastLanguage();
  pushSettings();
}

// ---------------------------------------------------------------- misc

// onClick: a function, or a file path to open.
function notify(title, body, onClick) {
  if (!Notification.isSupported()) return console.log(`[notify] ${title}: ${body}`);
  const n = new Notification({ title, body: body || "", silent: true, icon: ICON(256) });
  if (typeof onClick === "function") n.on("click", onClick);
  else if (onClick) n.on("click", () => shell.openPath(onClick));
  n.show();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- startup

app.whenReady().then(() => {
  if (!primary) return;
  logToFile(app.getPath("userData"));
  app.setAppUserModelId(app.isPackaged ? APP_ID : "Kettani Flow");
  try {
    cfg = config.load();
  } catch (e) {
    console.error(e.message);
    shell.openPath(config.FILE);
    return app.quit();
  }
  try {
    migrateFromFlowLite();
  } catch (e) {
    console.error("[migrate] could not bring over FlowLite data:", e.message);
  }

  // Allow microphone access for our own pages.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === "media" || perm === "display-capture"));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === "media" || perm === "display-capture");
  // System audio for meetings: answer getDisplayMedia with the screen plus loopback audio.
  session.defaultSession.setDisplayMediaRequestHandler((_req, callback) => {
    desktopCapturer
      .getSources({ types: ["screen"] })
      .then((sources) => callback({ video: sources[0], audio: "loopback" }))
      .catch(() => callback({}));
  });

  shownLang = uiLang();
  if (!QUIET_START) showSplash();
  createNotch();
  createMeetingWindow();

  helper = new Helper();
  dictation = createDictation();
  helper.on("ready", sendBinds);
  helper.on("captured", onCaptured);
  helper.on("button", ({ name }) => {
    // No key yet: say so and show where to add it, instead of recording something that cannot be sent.
    if (name === "dictate" && !cfg.groqApiKey && dictation.state === "idle") {
      placeNotch();
      dictation.say(t("err.noKey"), "error");
      return openSettings();
    }
    dictation.press(name);
  });
  helper.on("error", (m) => console.error("[helper]", m.message));
  try {
    helper.start();
  } catch (e) {
    notify(t("notify.helperMissing"), e.message);
    console.error(e.message);
    return app.quit();
  }

  meetings = new MeetingManager({
    helper,
    getCfg: () => cfg,
    recorder,
    ask: askForNotes,
    ui: { meeting: (s) => (notch?.webContents.send("ui:meeting", s), tray && buildTrayMenu()) },
    notify,
    t,
    onSummary: showSummary,
    dataDir: app.getPath("userData"),
  });
  meetings.startWatching();
  // Fetch the speaker model (26 MB, once) now, so the first meeting does not wait for it.
  diarize.ensureModel(path.join(app.getPath("userData"), "models")).catch((e) => console.error("[diarize] model:", e.message));

  applyStartup();
  tray = new Tray(trayIcon());
  tray.setToolTip("Kettani Flow");
  buildTrayMenu();
  updater.start({
    onChange: () => tray && buildTrayMenu(),
    notify,
    t,
    isBusy: () => (dictation && dictation.state !== "idle") || !!meetings?.isActive(),
  });

  // Started with Windows (no launch window): point to where the key goes.
  if (!cfg.groqApiKey && QUIET_START) {
    notify(t("notify.noKey"), t("notify.noKeyBody"), openSettings);
  }
  console.log(`[kettani-flow] ${app.getVersion()} ready (${uiLang()}). Dictate: ${binds.format(bindFor("dictateButton"))}, Enter: ${binds.format(bindFor("enterButton"))}. Config: ${config.FILE}`);
});

app.on("window-all-closed", (e) => e.preventDefault());
let finishingMeeting = false;
app.on("before-quit", (e) => {
  // Quitting mid-meeting: write the notes first, then quit for real.
  if (meetings?.isActive() && !finishingMeeting) {
    e.preventDefault();
    finishingMeeting = true;
    meetings.stop({ manual: true, quitting: true }).finally(() => app.quit());
    return;
  }
  meetings?.stopWatching();
  helper?.stop();
});
