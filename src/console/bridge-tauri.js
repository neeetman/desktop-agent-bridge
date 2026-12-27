// window.bridge for the Tauri shell. Under Electron the preload has already defined it and
// this file does nothing. Data calls go to the console sidecar through the host; the page
// never sees a token or a port.
(() => {
  const tauri = window.__TAURI__;
  if (window.bridge || window.trayBridge || !tauri) return;
  const invoke = (command, args) => tauri.core.invoke(command, args).catch((error) => {
    throw Error(window.I18n.text(typeof error === "string" ? error : error?.message || String(error)));
  });
  // Trailing undefined arguments mean "read, do not change": JSON would turn them into null.
  const call = (method, ...args) => {
    while (args.length && args[args.length - 1] === undefined) args.pop();
    return invoke("bridge_call", { method, args });
  };
  if (document.documentElement.dataset.view === "tray") {
    window.trayBridge = {
      action: (name) => invoke("tray_action", { action: name }),
      onStatus: (update) => tauri.event.listen("tray:status", (event) => update(event.payload)),
    };
    return;
  }
  window.bridge = {
    windowAction: (action) => invoke("window_action", { action }),
    onMaximized: (update) => tauri.event.listen("bridge:maximized", (event) => update(event.payload)),
    loginStartup: (enabled) => invoke("login_startup", { enabled: enabled ?? null }),
    queue: (revision) => call("queue", revision),
    resources: () => call("resources"),
    usage: () => call("usage"),
    sessions: (source) => call("sessions", source),
    messageDetail: (id) => call("message-detail", id),
    relay: () => call("relay"),
    relayExposure: (action, draft, revision) => call("relay-exposure", action, draft, revision),
    relayRename: (name) => call("relay-rename", name),
    desktops: () => call("desktops"),
    maintenance: () => call("maintenance"),
    certify: (app) => call("certify", app),
    canaryWatch: (enabled) => call("canary-watch", enabled),
    update: (action, app, profile) => call("update", action, app, profile),
    setup: (action, planId) => call("setup", action, planId),
    language: (value) => call("language", value),
    theme: (value) => invoke("theme", { value: value ?? null }),
    system: () => invoke("system_look"),
    onSystem: (update) => tauri.event.listen("bridge:system", (event) => update(event.payload)),
    copy: (value) => invoke("copy_text", { value }),
    reviewMessage: (id, action, outcome, note) => call("review-message", id, action, outcome, note),
    deleteMessage: (id) => call("delete-message", id),
    threads: (...args) => call("threads", ...args),
    previews: (ids) => call("previews", ids),
    icons: () => call("icons"),
    answers: (action, input) => call("answers", action, input),
  };
  // The frameless window has no native caption: the title bar drags and double-click zooms.
  window.addEventListener("DOMContentLoaded", () => {
    const bar = document.querySelector(".titlebar");
    if (!bar) return;
    bar.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.target.closest("button, a, input, select")) return;
      event.preventDefault();
      void invoke("window_action", { action: event.detail === 2 ? "toggleMaximize" : "drag" }).catch(() => {});
    });
  });
})();
