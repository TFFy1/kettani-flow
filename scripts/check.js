// `npm run check`: confirms the helper is built and both API keys work,
// using free endpoints only (model listings), so it costs nothing.
const fs = require("fs");
const path = require("path");
const config = require("../src/config");

(async () => {
  let ok = true;
  const line = (good, msg) => {
    console.log(`${good ? "OK  " : "FAIL"}  ${msg}`);
    if (!good) ok = false;
  };

  const exe = path.join(__dirname, "..", "helper", "out", "FlowHelper.exe");
  line(fs.existsSync(exe), `helper built (${exe})`);

  const cfg = config.load();
  line(true, `config: ${config.FILE}`);

  const { providerFor, getClient } = require("../src/format");
  let groqIds = null;
  if (!cfg.groqApiKey) line(false, "Groq key missing here (Groq.TOKEN, groqApiKey in config.json, or GROQ_API_KEY). A key added in the Settings window is encrypted and only the app can read it.");
  else {
    const r = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${cfg.groqApiKey}` } });
    if (!r.ok) line(false, `Groq key rejected (${r.status})`);
    else groqIds = (await r.json()).data.map((m) => m.id);
  }

  const roles = { transcribeModel: "speech", transcribeFallbackModel: "speech backup", meetingTranscribeModel: "meeting speech", formatModel: "clean-up", formatFallbackModel: "clean-up fallback", notesModel: "meeting notes" };
  for (const [key, role] of Object.entries(roles)) {
    const id = cfg[key];
    if (!id) continue;
    const provider = /transcribe/i.test(key) ? "groq" : providerFor(id);
    try {
      if (provider === "groq") {
        if (!groqIds) throw new Error("no working Groq key");
        if (!groqIds.includes(id)) throw new Error("not offered on your Groq key");
      } else if (provider === "anthropic") {
        await getClient(cfg).models.retrieve(id);
      } else {
        if (!cfg.geminiApiKey) throw new Error("no Gemini key (Gemini.TOKEN or geminiApiKey)");
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${id.replace(/^models\//, "")}`, { headers: { "x-goog-api-key": cfg.geminiApiKey } });
        if (!r.ok) throw new Error(`Gemini ${r.status}`);
      }
      line(true, `${role}: ${id} (${provider})`);
    } catch (e) {
      line(false, `${role}: ${id} (${provider}): ${e.message}`);
    }
  }

  try {
    require("onnxruntime-node");
    line(true, "speaker separation runtime (onnxruntime-node)");
  } catch (e) {
    line(false, `speaker separation runtime: ${e.message.split("\n")[0]}`);
  }

  process.exit(ok ? 0 : 1);
})();
