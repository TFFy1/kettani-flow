// The installed app has no console, so everything printed also goes to
// %APPDATA%\Kettani Flow\kettani-flow.log. Never print what was said: only sizes and timings.
const fs = require("fs");
const path = require("path");
const util = require("util");

const MAX = 512 * 1024;

function logToFile(dir) {
  const file = path.join(dir, "kettani-flow.log");
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX) fs.renameSync(file, file + ".old");
  } catch {}
  for (const level of ["log", "error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      const line = `${new Date().toISOString()} ${level === "log" ? "" : level.toUpperCase() + " "}${util.format(...args)}\n`;
      fs.appendFile(file, line, () => {});
    };
  }
  return file;
}

module.exports = { logToFile };
