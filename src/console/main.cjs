// Electron shell for the console. Everything that is not window, tray, dialog or
// notification work lives in console-core.cjs, which the Tauri sidecar (host.cjs) shares.
const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeTheme, Notification, systemPreferences } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createHash } = require("node:crypto");
if (app.isPackaged) process.env.DESKTOP_BRIDGE_ROOT = require("./package.json").bridgeRoot;
// The console is often started without a usable stdout/stderr (from a shell
// that has exited, or a packaged build with no console). A failed write to them
// must never surface as an uncaught "write EPIPE" dialog.
for (const stream of [process.stdout, process.stderr]) stream?.on?.("error", () => {});
const core = require("./console-core.cjs");
const { root } = core;
const page = pathToFileURL(path.join(__dirname, "index.html")).href;
let window, trayControl;
app.setName("Desktop Agent Bridge");
nativeTheme.themeSource="system";
app.setPath(
  "userData",
  path.join(
    app.getPath("appData"),
    "Desktop Agent Bridge",
    "console-" + createHash("sha256").update(root).digest("hex").slice(0, 12),
  ),
);
core.attach({
  async confirm(title, detail, { ok, cancel }) {
    const result = await dialog.showMessageBox(window, {
      type: "question", title, message: title, detail,
      buttons: [cancel, ok], defaultId: 0, cancelId: 0,
    });
    return result.response === 1;
  },
  async pickFolder(title) {
    const choice = await dialog.showOpenDialog(window, { title, properties: ["openDirectory"] });
    return choice.canceled ? null : choice.filePaths[0];
  },
  notify(title, body) {
    if (!Notification.isSupported()) return;
    const toast = new Notification({ title, body });
    toast.on("click", () => trayControl?.show());
    toast.show();
  },
});

// What the renderer needs to look like part of the system: the user's accent colour and
// whether the window sits on a backdrop material (Mica needs Windows 11, build 22000+).
const material = process.platform === "win32" && Number(require("node:os").release().split(".")[2]) >= 22000 ? "mica" : "";
function systemLook() {
  let accent = "";
  try { accent = "#" + systemPreferences.getAccentColor().slice(0, 6); } catch {}
  return { accent, material, dark: nativeTheme.shouldUseDarkColors };
}

function bind(name, fn) {
  ipcMain.handle("bridge:" + name, (event, ...args) => {
    if (
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame.url !== page
    )
      throw Error("Invalid console sender");
    return fn(...args);
  });
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if(trayControl)return trayControl.show();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  });
  app.whenReady().then(async () => {
    bind("login-startup", enabled => {
      if (process.platform !== "win32") throw Error("Windows login startup requires Windows");
      const options = {path:process.execPath, args:app.isPackaged ? [] : [__filename]};
      const name = "DesktopAgentBridgeConsole";
      if (enabled !== undefined) {
        if (typeof enabled !== "boolean") throw Error("Invalid startup setting");
        app.setLoginItemSettings({...options, name, openAtLogin:enabled, enabled});
      }
      return app.getLoginItemSettings(options).launchItems.some(item =>
        item.scope === "user" && item.name === name && item.enabled &&
        path.resolve(item.path).toLowerCase() === process.execPath.toLowerCase() &&
        item.args.length === options.args.length && options.args.every((arg, i) =>
          path.resolve(item.args[i]).toLowerCase() === arg.toLowerCase()));
    });
    for (const [name, handler] of Object.entries(core.handlers)) bind(name, handler);
    bind("theme", value => {
      if (value !== undefined) {
        if (!["system", "light", "dark"].includes(value)) throw Error("Invalid theme");
        nativeTheme.themeSource = value;
      }
      return {source: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors};
    });
    bind("system", systemLook);
    core.startWatch();
    bind("copy", (value) => {
      if (typeof value === "string" && value.length <= 1024)
        clipboard.writeText(value);
    });
    bind("window", (action) => {
      switch (action) {
        case "state": return window.isMaximized();
        case "minimize": return window.minimize();
        case "toggleMaximize":
          return window.isMaximized() ? window.unmaximize() : window.maximize();
        case "close": return window.close();
        default: throw Error("Invalid window action");
      }
    });
    window = new BrowserWindow({
      frame: false,
      width: 1320,
      height: 860,
      icon: path.join(__dirname, "bridge.ico"),
      minWidth: 820,
      minHeight: 600,
      backgroundColor: material ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#101316" : "#eef0ee",
      ...(material ? { backgroundMaterial: material } : {}),
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const notifySize = () => window.webContents.send("bridge:maximized", window.isMaximized());
    trayControl=require("./tray.cjs").installTray(window,material?"acrylic":"",core.trayStatus);
    const notifyLook = () => { if (!window.isDestroyed()) window.webContents.send("bridge:system", systemLook()); };
    systemPreferences.on("accent-color-changed", notifyLook);
    nativeTheme.on("updated", notifyLook);
    window.on("maximize", notifySize);
    window.on("unmaximize", notifySize);
    window.removeMenu();
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (e) => e.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_w, _p, done) =>
      done(false),
    );
    window.once("ready-to-show", () => window.show());
    await window.loadFile(path.join(__dirname, "index.html"));
  });
  app.on("window-all-closed", () => app.quit());
}
