"use strict";
// Node side of the Tauri console prototype (src-tauri/). It runs the existing
// Electron main-process code in main.cjs unchanged, with a stand-in "electron"
// module, so the Rust shell only has to draw the window and the tray.
//
// Protocol: one JSON object per line.
//   stdin  {id, call, args}            -> stdout {id, ok:true, value} | {id, ok:false, error}
//   stdout {rid, ask, ...}             <- stdin  {rid, value}   (dialogs and clipboard, done by Rust)
//   stdout {event, ...}                   one-way notices (theme, notification)
const Module = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function createHost({ send, mainPath = path.join(__dirname, "main.cjs") }) {
  const consoleDir = path.dirname(mainPath);
  const page = pathToFileURL(path.join(consoleDir, "index.html")).href;
  const handlers = new Map();
  const asks = new Map();
  let nextAsk = 1, ready = false;
  const whenReady = [];

  function ask(kind, payload) {
    const rid = nextAsk++;
    return new Promise((resolve) => {
      asks.set(rid, resolve);
      send({ rid, ask: kind, ...payload });
    });
  }

  // The renderer only reaches handlers through this host, so every call is
  // given the sender the bind() check in main.cjs expects.
  const mainFrame = { url: page };
  const webContents = {
    mainFrame,
    send() {},
    on() {},
    setWindowOpenHandler() {},
    session: { setPermissionRequestHandler() {} },
  };
  class BrowserWindow {
    constructor() { this.webContents = webContents; }
    on() { return this; }
    once() { return this; }
    removeMenu() {}
    loadFile() { return Promise.resolve(); }
    isMaximized() { return false; }
    isMinimized() { return false; }
    restore() {} show() {} focus() {} minimize() {} maximize() {} unmaximize() {} close() {}
  }

  let themeSource = "system";
  const electron = {
    app: {
      isPackaged: false,
      setName() {},
      setPath() {},
      getPath: (name) => name === "appData"
        ? process.env.APPDATA || path.join(require("node:os").homedir(), ".config")
        : require("node:os").tmpdir(),
      requestSingleInstanceLock: () => true,
      disableHardwareAcceleration() {},
      quit: () => process.exit(0),
      on() {},
      whenReady: () => new Promise((resolve) => (ready ? resolve() : whenReady.push(resolve))),
      setLoginItemSettings() { throw Error("Tauri 原型暂不支持开机启动"); },
      getLoginItemSettings: () => ({ launchItems: [] }),
    },
    BrowserWindow,
    ipcMain: {
      handle(channel, fn) { handlers.set(channel, fn); },
      on() {},
    },
    dialog: {
      async showMessageBox(_win, options) {
        const ok = await ask("confirm", { title: options.title, detail: options.detail || "" });
        return { response: ok ? 1 : 0 };
      },
      async showOpenDialog(_win, options) {
        const folder = await ask("pickFolder", { title: options.title || "" });
        return folder ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] };
      },
    },
    clipboard: { writeText: (text) => { send({ event: "clipboard", text: String(text) }); } },
    nativeTheme: {
      get themeSource() { return themeSource; },
      set themeSource(value) { themeSource = value; send({ event: "theme", value }); },
      shouldUseDarkColors: false,
      on() {},
    },
    Notification: class {
      static isSupported() { return true; }
      constructor(options) { this.options = options; }
      show() { send({ event: "notify", title: this.options.title, body: this.options.body }); }
    },
  };

  const trayPath = path.join(consoleDir, "tray.cjs");
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return electron;
    if (parent && request.endsWith("tray.cjs")) {
      let resolved = null;
      try { resolved = Module._resolveFilename(request, parent, isMain); } catch {}
      if (resolved === trayPath) return { installTray: () => ({ show() {} }) };
    }
    return originalLoad.apply(this, arguments);
  };

  async function handle(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.rid !== undefined) {
      const resolve = asks.get(msg.rid);
      asks.delete(msg.rid);
      if (resolve) resolve(msg.value);
      return;
    }
    const fn = handlers.get("bridge:" + msg.call);
    try {
      if (!fn) throw Error("Unknown console call: " + msg.call);
      const event = { sender: webContents, senderFrame: mainFrame };
      const value = await fn(event, ...(Array.isArray(msg.args) ? msg.args : []));
      send({ id: msg.id, ok: true, value: value === undefined ? null : value });
    } catch (error) {
      send({ id: msg.id, ok: false, error: error && error.message ? error.message : String(error) });
    }
  }

  function start() {
    require(mainPath);
    ready = true;
    whenReady.splice(0).forEach((resolve) => resolve());
  }
  return { handle, start, handlers };
}

module.exports = { createHost };

if (require.main === module) {
  // Only protocol lines go to stdout; anything main.cjs prints goes to stderr.
  const out = process.stdout;
  for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = (...a) => process.stderr.write(a.join(" ") + "\n");
  const host = createHost({ send: (msg) => out.write(JSON.stringify(msg) + "\n") });
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim()) void host.handle(line);
    }
  });
  // The shell closes stdin when it quits; the host must not outlive it.
  process.stdin.on("end", () => process.exit(0));
  host.start();
}
