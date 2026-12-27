"use strict";
// Synthetic pages only. Deliberately no preload, privileged renderer or browser controls.
const labels = ["A", "B", "C", "D", "E"];
const colors = ["#166654", "#23548f", "#87443e", "#685197", "#85601d"];
function mode(argv) {
  const options = argv.filter(arg => arg.startsWith("--single"));
  if (!options.length) return labels.slice();
  const selected = options[0].slice("--single=".length);
  if (options.length !== 1 || !labels.includes(selected) || options[0] !== "--single=" + selected)
    throw Error("Expected --single=A through --single=E");
  return [selected];
}

function createPage(WebContentsView, label) {
  const index = labels.indexOf(label);
  if (index < 0) throw Error("Unknown synthetic page");
  const html = '<!doctype html><meta charset="utf-8"><title>Sample ' + label + '</title><meta http-equiv="Content-Security-Policy" ' +
    'content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
    '<style>body{margin:9vh 9vw;background:#f7f7f4;color:#242621;font:17px/1.6 system-ui}' +
    'h1{font-size:clamp(38px,7vw,84px);letter-spacing:-.05em;line-height:1.1;color:' + colors[index] + '}' +
    'small{font:600 14px monospace;letter-spacing:.12em}p{max-width:44em}hr{border:0;border-top:1px solid #b8beba}</style>' +
    '<small>OFFLINE LAB &nbsp; / &nbsp; 0' + (index + 1) + '</small><h1>Sample ' + label + '</h1><hr>' +
    '<p>This page contains only static HTML and CSS. Its browser storage lives in a temporary partition.</p>' +
    '<p>Use the menu to switch pages, release hidden views or take a memory sample. Selecting a released page creates it again.</p>';
  const url = "data:text/html;charset=utf-8," + encodeURIComponent(html);
  const view = new WebContentsView({webPreferences:{
    partition:"lab-" + label, sandbox:true, contextIsolation:true, nodeIntegration:false,
    javascript:false, webSecurity:true, webviewTag:false, devTools:false,
  }});
  const wc = view.webContents;
  wc.session.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
  wc.session.setPermissionCheckHandler(() => false);
  wc.session.webRequest.onBeforeRequest((request, answer) => answer({cancel:request.url !== url}));
  wc.setWindowOpenHandler(() => ({action:"deny"}));
  wc.on("will-navigate", event => event.preventDefault());
  wc.on("will-attach-webview", event => event.preventDefault());
  return {view, url};
}

function workspace({win, WebContentsView, pages, onFailure, onLoaded}) {
  const views = new Map();
  let active = null;
  function resize() {
    const [width, height] = win.getContentSize();
    for (const view of views.values()) view.setBounds({x:0, y:0, width, height});
  }
  function select(label) {
    if (!pages.includes(label)) throw Error("Page outside this lab run");
    if (!views.has(label)) {
      const {view, url} = createPage(WebContentsView, label);
      views.set(label, view);
      win.contentView.addChildView(view);
      resize();
      view.webContents.loadURL(url).then(() => {
        if (views.get(label) === view) onLoaded?.(label, view.webContents, url);
      }).catch(() => {
        if (views.get(label) === view) onFailure();
      });
    }
    active = label;
    for (const [key, view] of views) view.setVisible(key === active);
    win.setTitle("Offline lab   /   " + active + "   /   " + views.size + " loaded");
  }
  function drop(label, closing) {
    const view = views.get(label);
    views.delete(label);
    if (!closing) win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }
  function releaseIdle() {
    for (const label of views.keys()) if (label !== active) drop(label, false);
    select(active);
  }
  function close() { for (const label of views.keys()) drop(label, true); }
  function warm() {
    const selected = active ?? pages[0];
    for (const label of pages) select(label);
    select(selected);
  }
  warm();
  return {select, warm, releaseIdle, close, resize, loaded:() => [...views.keys()].sort().join("")};
}

function memory(metrics) {
  const sum = field => metrics.length && metrics.every(item => Number.isFinite(item.memory?.[field]))
    ? metrics.reduce((n,item) => n + item.memory[field], 0) : null;
  return {processes:metrics.length, workingSetKiB:sum("workingSetSize"), privateBytesKiB:sum("privateBytes")};
}
module.exports = {mode, workspace, memory};
