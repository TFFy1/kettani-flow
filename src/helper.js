// Starts helper/out/FlowHelper.exe and speaks its JSON-lines protocol.
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { EventEmitter } = require("events");

// Installed app: packed beside app.asar in resources/helper. From source: helper/out.
const EXE = __dirname.includes("app.asar")
  ? path.join(process.resourcesPath, "helper", "FlowHelper.exe")
  : path.join(__dirname, "..", "helper", "out", "FlowHelper.exe");

class Helper extends EventEmitter {
  constructor() {
    super();
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.stopping = false;
    this.ready = false; // false while the helper is (re)starting
    this.on("ready", () => (this.ready = true));
  }

  start() {
    if (!fs.existsSync(EXE)) {
      throw new Error(`FlowHelper.exe not found. Build it with: npm run build:helper`);
    }
    this.proc = spawn(EXE, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.proc.on("error", (e) => console.error("[helper] could not start:", e.message));
    this.proc.stdin.on("error", () => {}); // writing to a helper that just exited
    let buf = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.onLine(line);
      }
    });
    this.proc.stderr.on("data", (d) => console.error("[helper]", String(d).trim()));
    this.proc.on("exit", (code) => {
      this.ready = false;
      for (const { reject } of this.pending.values()) reject(new Error("helper exited"));
      this.pending.clear();
      if (!this.stopping) {
        console.error(`[helper] exited with ${code}; restarting in 1s`);
        setTimeout(() => this.start(), 1000);
      }
    });
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return console.error("[helper] bad line", line);
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      return resolve(msg);
    }
    if (msg.type) this.emit(msg.type, msg);
  }

  send(obj) {
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  // Request/response with a timeout; resolves null on timeout instead of throwing.
  request(cmd, timeoutMs = 800) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      this.send({ id, cmd });
    });
  }

  // Paste (Ctrl+V). If the helper is restarting, waits for it instead of losing the text.
  async paste() {
    for (let i = 0; i < 40 && !this.ready; i++) await new Promise((r) => setTimeout(r, 100));
    const r = await this.request("paste", 1500).catch(() => null);
    return !!(r && r.ok);
  }

  stop() {
    this.stopping = true;
    if (this.proc) this.proc.stdin.end();
  }
}

module.exports = { Helper };
