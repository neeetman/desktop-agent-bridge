const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("trayBridge", {
  action: (name) => ipcRenderer.send("tray:action", name),
  onStatus: (update) => ipcRenderer.on("tray:status", (_event, status) => update(status)),
});
