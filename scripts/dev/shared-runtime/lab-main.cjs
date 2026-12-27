"use strict";
// Developer-only experiment. Run explicitly with Electron, never via Bridge startup.
const {app, BaseWindow, WebContentsView, Menu, dialog} = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {mode, workspace, memory} = require("./lab-workspace.cjs");
const pages = mode(process.argv.slice(2));
const temp = fs.realpathSync(os.tmpdir());
const scratch = fs.mkdtempSync(path.join(temp, "dab-lab-"));
for (const name of ["userData","sessionData"]) {
  const folder = path.join(scratch, name);
  fs.mkdirSync(folder);
  app.setPath(name, folder);
}
app.commandLine.appendSwitch("disable-background-networking");
app.once("quit", () => {
  try {
    if (path.dirname(scratch) === temp && fs.realpathSync(scratch) === scratch &&
        /^dab-lab-[a-zA-Z0-9]{6}$/.test(path.basename(scratch)))
      fs.rmSync(scratch, {recursive:true, force:true, maxRetries:2});
  } catch { console.warn("The temporary lab profile could not be removed."); }
});

function sample(win, loaded) {
  const report = memory(app.getAppMetrics());
  const format = n => n === null ? "unavailable" : n.toLocaleString("en-US") + " KiB";
  console.log(JSON.stringify({pages:pages.join(""), loaded, ...report}));
  void dialog.showMessageBox(win, {
    title:"Synthetic memory sample", message:report.processes + " processes in this instance",
    detail:"Private bytes: " + format(report.privateBytesKiB) + "\nSummed working sets: " +
      format(report.workingSetKiB) + "\nWorking sets include shared memory and can count it more than once.",
  });
}
let windowRef;
app.whenReady().then(() => {
  const win = windowRef = new BaseWindow({width:960,height:640,minWidth:640,minHeight:420,show:false});
  const lab = workspace({win, WebContentsView, pages, onFailure:() => {
    console.error("A synthetic page failed to load. Discard this run.");
    app.quit();
  }});
  win.setMenu(Menu.buildFromTemplate([
    ...pages.map((label,i) => ({label:"Page " + label, accelerator:"Ctrl+" + (i+1), click:() => lab.select(label)})),
    {label:"Lab", submenu:[
      {label:"Sample memory", accelerator:"Ctrl+M", click:() => sample(win, lab.loaded())},
      {label:"Release hidden pages", click:lab.releaseIdle},
      {label:"Load all pages", click:lab.warm},
      {role:"quit"},
    ]},
  ]));
  win.on("resize", lab.resize);
  win.once("closed", () => { lab.close(); windowRef = null; });
  win.show();
}).catch(() => { console.error("Offline lab startup failed."); app.quit(); });
app.on("window-all-closed", () => app.quit());
