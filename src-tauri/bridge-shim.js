// Stands in for src/console/preload.cjs: the same window.bridge API, answered by
// the Rust shell (window controls) and the Node host (everything else).
(() => {
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  // Trailing undefined arguments must stay absent: main.cjs tells "read the
  // setting" from "set it" by whether the argument was given.
  const call = (name, ...args) => {
    while (args.length && args[args.length - 1] === undefined) args.pop();
    return invoke("bridge_call", { name, args });
  };
  window.bridge = {
    windowAction: (action) => invoke("window_action", { action }),
    onMaximized: (update) => window.__TAURI__.event.listen("bridge:maximized", (e) => update(e.payload)),
    loginStartup: (enabled) => call("login-startup", enabled),
    queue: () => call("queue"),
    messageDetail: (id) => call("message-detail", id),
    relay: () => call("relay"),
    relayExposure: (action, draft, revision) => call("relay-exposure", action, draft, revision),
    desktops: () => call("desktops"),
    maintenance: () => call("maintenance"),
    certify: (app) => call("certify", app),
    canaryWatch: (enabled) => call("canary-watch", enabled),
    update: (action, app, profile) => call("update", action, app, profile),
    setup: (action, planId) => call("setup", action, planId),
    theme: (value) => call("theme", value),
    copy: (value) => call("copy", value),
    deleteMessage: (id) => call("delete-message", id),
  };
})();
