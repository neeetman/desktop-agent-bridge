const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("bridge", {
  windowAction: (action) => ipcRenderer.invoke("bridge:window", action),
  onMaximized: (update) => ipcRenderer.on("bridge:maximized", (_, flag) => update(flag)),
  loginStartup: enabled => ipcRenderer.invoke("bridge:login-startup", enabled),
  queue: () => ipcRenderer.invoke("bridge:queue"),
  messageDetail: (id) => ipcRenderer.invoke("bridge:message-detail", id),
  relay: () => ipcRenderer.invoke("bridge:relay"),
  relayExposure: (action, draft, revision) => ipcRenderer.invoke("bridge:relay-exposure", action, draft, revision),
  desktops: () => ipcRenderer.invoke("bridge:desktops"),
  maintenance: () => ipcRenderer.invoke("bridge:maintenance"),
  certify: (app) => ipcRenderer.invoke("bridge:certify",app),
  canaryWatch: (enabled) => ipcRenderer.invoke("bridge:canary-watch",enabled),
  update: (action, app, profile) =>
    ipcRenderer.invoke("bridge:update", action, app, profile),
  setup: (action, planId) => ipcRenderer.invoke("bridge:setup", action, planId),
  theme: (value) => ipcRenderer.invoke("bridge:theme", value),
  system: () => ipcRenderer.invoke("bridge:system"),
  onSystem: (update) => ipcRenderer.on("bridge:system", (_, info) => update(info)),
  copy: (value) => ipcRenderer.invoke("bridge:copy", value),
  reviewMessage: (id, action, outcome, note) => ipcRenderer.invoke("bridge:review-message", id, action, outcome, note),
  deleteMessage: (id) => ipcRenderer.invoke("bridge:delete-message", id),
});
