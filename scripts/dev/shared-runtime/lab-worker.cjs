"use strict";
// Private, short-lived child of lab-benchmark.py. All windows stay hidden.
const {app, BaseWindow, WebContentsView} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {workspace} = require("./lab-workspace.cjs");
const profile = fs.realpathSync(process.cwd());
const pages = process.env.LAB_PAGES || "";
const parent = Number(process.env.LAB_PARENT);
if (!/^dab-sample-[a-f0-9]{32}$/.test(path.basename(profile)) || !/^(?:[A-E]|AB|ABCDE)$/.test(pages) ||
    parent !== process.ppid) throw Error("Use the lab benchmark launcher");
app.setPath("userData",path.join(profile,"user"));
app.setPath("sessionData",path.join(profile,"session"));
app.commandLine.appendSwitch("disable-background-networking");
let win, lab, phase = "warm", closing = false, reported = false, stable = 0;
const loaded = new Map();
const write = (name, data) => {
  const dest = path.join(profile,name+".json");
  fs.writeFileSync(dest+".tmp",JSON.stringify(data));
  fs.renameSync(dest+".tmp",dest);
};
function stop(reason) {
  if (closing) return;
  closing = true;
  if (reason) write("failure",{reason});
  lab?.close();
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(reason ? 1 : 0);
}
setTimeout(() => stop("timeout"),90000).unref();
function ready() {
  const labels = phase === "idle" ? pages[0] : pages;
  if ([...labels].some(label => !loaded.has(label))) return;
  const rows = [...labels].map(label => loaded.get(label));
  if (win.isVisible() || win.isFocused() || rows.some(row => !row.pid || row.invalid)) return stop("invalid");
  // Chromium may report a provisional software compositor while starting its GPU process.
  const gpu = app.getGPUFeatureStatus().gpu_compositing;
  if (gpu !== "enabled") {
    if (reported) return stop("compositor");
    stable = 0;
    return;
  }
  if (reported || ++stable < 3) return;
  reported = true;
  write(phase,{phase, hidden:true, electron:process.versions.electron, chromium:process.versions.chrome,
    pid:process.pid, pages:rows, gpu, gpuCheckedDuringSampling:true});
}
function tick() {
  try { process.kill(parent,0); } catch { return stop("parent"); }
  if (fs.existsSync("quit")) return stop();
  if (phase === "warm" && fs.existsSync("idle")) {
    phase = "idle";
    reported = false;
    stable = 0;
    lab.releaseIdle();
    for (const label of pages.slice(1)) loaded.delete(label);
  } else if (phase === "idle" && fs.existsSync("reload")) {
    phase = "reload";
    reported = false;
    stable = 0;
    lab.warm();
  }
  ready();
}
app.whenReady().then(() => {
  win = new BaseWindow({show:false, focusable:false, skipTaskbar:true, width:960, height:640});
  lab = workspace({win, WebContentsView, pages:[...pages], onFailure:() => stop("load"),
    onLoaded(label,wc,url) {
      const invalid = wc.getTitle() !== "Sample "+label || wc.getURL() !== url || wc.session.isPersistent() || wc.isCrashed();
      wc.on("render-process-gone", () => { if (!closing && loaded.get(label)?.id === wc.id) stop("renderer"); });
      loaded.set(label,{label,pid:wc.getOSProcessId(),id:wc.id,invalid,
        sha256:crypto.createHash("sha256").update(wc.getURL()).digest("hex")});
    },
  });
  setInterval(tick,100);
}).catch(() => stop("setup"));
