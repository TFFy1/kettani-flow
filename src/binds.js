// Button and key binds. config.json keeps them as readable strings ("XButton1", "Middle",
// "F9", "Ctrl+Alt+K", "none"); the native helper wants { mouse } or { vk, mods }.
const CTRL = 1, ALT = 2, SHIFT = 4, WIN = 8;
const MOD_NAMES = [["Ctrl", CTRL], ["Alt", ALT], ["Shift", SHIFT], ["Win", WIN]];
const MOD_ALIASES = { ctrl: CTRL, control: CTRL, alt: ALT, shift: SHIFT, win: WIN, windows: WIN, meta: WIN };
const MOUSE_NAMES = { 1: "XButton1", 2: "XButton2", 3: "Middle" };
const MOUSE_ALIASES = { xbutton1: 1, back: 1, xbutton2: 2, forward: 2, middle: 3, mbutton: 3, wheel: 3 };

// Windows virtual-key codes and the names used in config.json.
const KEYS = {};
[
  [0x08, "Backspace"], [0x09, "Tab"], [0x0d, "Enter"], [0x13, "Pause"], [0x14, "CapsLock"], [0x1b, "Esc"],
  [0x20, "Space"], [0x21, "PageUp"], [0x22, "PageDown"], [0x23, "End"], [0x24, "Home"], [0x25, "Left"],
  [0x26, "Up"], [0x27, "Right"], [0x28, "Down"], [0x2c, "PrintScreen"], [0x2d, "Insert"], [0x2e, "Delete"],
  [0x5d, "Menu"], [0x6a, "NumMultiply"], [0x6b, "NumPlus"], [0x6d, "NumMinus"], [0x6e, "NumDecimal"],
  [0x6f, "NumDivide"], [0x90, "NumLock"], [0x91, "ScrollLock"], [0xad, "VolumeMute"], [0xae, "VolumeDown"],
  [0xaf, "VolumeUp"], [0xb0, "MediaNext"], [0xb1, "MediaPrevious"], [0xb2, "MediaStop"], [0xb3, "MediaPlayPause"],
  [0xba, ";"], [0xbb, "="], [0xbc, ","], [0xbd, "-"], [0xbe, "."], [0xbf, "/"], [0xc0, "`"], [0xdb, "["],
  [0xdc, "\\"], [0xdd, "]"], [0xde, "'"],
].forEach(([vk, name]) => (KEYS[vk] = name));
for (let i = 0; i < 10; i++) {
  KEYS[0x30 + i] = String(i);
  KEYS[0x60 + i] = `Num${i}`;
}
for (let i = 0; i < 26; i++) KEYS[0x41 + i] = String.fromCharCode(65 + i);
for (let i = 1; i <= 24; i++) KEYS[0x6f + i] = `F${i}`;
const VK = Object.fromEntries(Object.entries(KEYS).map(([vk, name]) => [name.toLowerCase(), Number(vk)]));
VK.escape = 0x1b;
VK.return = 0x0d;

// Keys you type with. On their own (or with only Shift) they would stop working in every app.
const TYPING = new Set([0x08, 0x09, 0x0d, 0x14, 0x1b, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2e]);
for (let vk = 0x30; vk <= 0x39; vk++) TYPING.add(vk);
for (let vk = 0x41; vk <= 0x5a; vk++) TYPING.add(vk);
for (let vk = 0x60; vk <= 0x6f; vk++) TYPING.add(vk);
for (const vk of [0xba, 0xbb, 0xbc, 0xbd, 0xbe, 0xbf, 0xc0, 0xdb, 0xdc, 0xdd, 0xde]) TYPING.add(vk);
// Ctrl+A, C, V, X, Y, Z: select all, copy, paste, cut, redo, undo.
const COMMON = new Set([0x41, 0x43, 0x56, 0x58, 0x59, 0x5a]);

const keyName = (vk) => KEYS[vk] || `Key0x${vk.toString(16).toUpperCase().padStart(2, "0")}`;

/** Config string -> { kind: "none" } | { kind: "mouse", button } | { kind: "key", vk, mods }, or null if not understood. */
function parse(value) {
  const s = String(value ?? "").trim();
  if (!s || /^(none|off)$/i.test(s)) return { kind: "none" };
  const button = MOUSE_ALIASES[s.toLowerCase()];
  if (button) return { kind: "mouse", button };
  const parts = s.split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let mods = 0;
  for (const p of parts.slice(0, -1)) {
    const bit = MOD_ALIASES[p.toLowerCase()];
    if (!bit) return null;
    mods |= bit;
  }
  const last = parts[parts.length - 1].toLowerCase();
  const raw = last.match(/^key0x([0-9a-f]{1,2})$/);
  const vk = raw ? parseInt(raw[1], 16) : VK[last];
  return vk ? { kind: "key", vk, mods } : null;
}

/** The string saved in config.json. */
function format(b) {
  if (!b || b.kind === "none") return "none";
  if (b.kind === "mouse") return MOUSE_NAMES[b.button];
  return [...MOD_NAMES.filter(([, bit]) => b.mods & bit).map(([n]) => n), keyName(b.vk)].join("+");
}

/** What the helper's "buttons" command takes. */
function toHelper(b) {
  if (!b || b.kind === "none") return null;
  return b.kind === "mouse" ? { mouse: b.button } : { vk: b.vk, mods: b.mods };
}

/** A "captured" message from the helper. */
function fromHelper(m) {
  if (m.mouse) return { kind: "mouse", button: m.mouse };
  return { kind: "key", vk: m.vk, mods: m.mods || 0 };
}

/** How a bind reads on screen. t: the translation function. */
function label(b, t) {
  if (!b || b.kind === "none") return t("bind.off");
  if (b.kind === "mouse") return t(`bind.mouse${b.button}`);
  return format(b).replace(/\+/g, " + ");
}

/** Why a bind cannot be used (a translation key), or null. other: the other action's bind. */
function check(b, other) {
  if (b.kind === "key") {
    if (TYPING.has(b.vk) && !(b.mods & (CTRL | ALT | WIN))) return "bind.err.typing";
    if (COMMON.has(b.vk) && b.mods === CTRL) return "bind.err.common";
  }
  if (other && other.kind !== "none" && format(other) === format(b)) return "bind.err.taken";
  return null;
}

// Keys that need Ctrl, Alt or Win: the on-screen keyboard greys them out until one is picked.
const TYPING_KEYS = [...TYPING];

module.exports = { parse, format, toHelper, fromHelper, label, check, TYPING_KEYS };
