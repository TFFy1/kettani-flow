const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("flow", {
  on: (channel, cb) => ipcRenderer.on(channel, (_e, payload) => cb(payload)),
  send: (channel, payload) => ipcRenderer.send(channel, payload),
  // { lang, dir, strings } for the language the app is shown in (i18n.js)
  i18n: () => ipcRenderer.sendSync("i18n:get"),
});
