"use strict";
// Only for the isolated renderer experiment. Never run a vendor main, preload or native extension.
const { app, BaseWindow, BrowserWindow, WebContentsView, protocol } = require("electron");
const { writeFileSync, renameSync, existsSync } = require("node:fs");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const dir = process.cwd(), mode = process.env.DAB_TEST_MODE;
const local = mode?.startsWith("package");
const visual = process.env.DAB_TEST_VISUAL==="1";
const pages = {
  package: ["shell","settings","ion","mini","signin"],
  packageClaude: ["shell","ion"],
  packageGemini: ["settings","mini","signin"],
  pair: ["claude","gemini"],
  claude: ["claude"],
  gemini: ["gemini"],
};
if (!/^dab-views-[0-9a-f]{32}$/.test(path.basename(dir)) || Number(process.env.DAB_TEST_PARENT) !== process.ppid ||
    !Object.hasOwn(pages, mode)) throw Error("Use client-check.py");
app.setPath("userData", path.join(dir,"user"));
app.setPath("sessionData", path.join(dir,"session"));
app.enableSandbox();
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("auth-server-allowlist", "unreachable.invalid");
app.on("login", (event, _wc, _details, _auth, reply) => {event.preventDefault(); reply();});
app.on("select-client-certificate", (event, _wc, _url, _list, reply) => {event.preventDefault(); reply();});
if (local) protocol.registerSchemesAsPrivileged([{scheme:"lab-asset",privileges:{standard:true, supportFetchAPI:true, corsEnabled:true}}]);
const {urls,allowRequest,asset} = require("./client-policy.cjs");
const allowed = allowRequest.bind(null,local);
const entries = {
  shell:["CLAUDE","app.asar",".vite/renderer/main_window/index.html"],
  ion:["CLAUDE","ion-dist.asar","index.html"],
  settings:["GEMINI","app.asar","src/settings/settings.html"],
  mini:["GEMINI","app.asar","src/minichat/minichat.html"],
  signin:["GEMINI","app.asar","src/sign_in/sign_in.html"],
};
const wait = ms=>new Promise(r=>setTimeout(r,ms));
const bound = (p,ms)=>Promise.race([p,new Promise((_,reject)=>setTimeout(()=>reject(Error("timeout")),ms).unref())]);
const stats = {electron:process.versions.electron,chrome:process.versions.chrome, mode, visual, pid:process.pid,pages:{}};
function save(name) {
  writeFileSync(name+".tmp", JSON.stringify(stats));
  renameSync(name+".tmp",name+".json");
}
function serve(ses,id,metrics) {
  const [vendor,archive,entry] = entries[id];
  const folder = path.join(process.env["DAB_TEST_"+vendor],archive);
  ses.protocol.handle("lab-asset", async request=>{
    const fail = () => {
      metrics.missing++;
      const ext = path.extname(new URL(request.url).pathname);
      if (ext===".js" || ext===".mjs") metrics.missingScripts++;
      return new Response(null,{status:404});
    };
    try {
      // Claude's desktop route is an SPA document, not an index.html navigation.
      const route = new URL(request.url);
      if(id==="ion" && route.pathname==="/epitaxy") route.pathname="/index.html";
      const item = asset(route.href,id);
      if (!item || request.method!=="GET") return fail();
      const {file,ext,mime} = item;
      const body = await readFile(path.join(folder, file));
      metrics.assets++;
      if (ext===".js" || ext===".mjs") metrics.scripts++;
      return new Response(body,{headers:{"Content-Type":mime,"X-Content-Type-Options":"nosniff"}});
    } catch {return fail();}
  });
  const pathname=id==="ion"?"epitaxy":entry;
  metrics.desktopRoute=id==="ion";
  return "lab-asset://"+id+"/"+pathname;
}
// Only booleans and counts are taken from an isolated page. No text, input values,
// navigation URLs, exceptions, cookies or account identifiers go to the report.
async function inspect(id) {
  const visible = selector=>Array.from(document.querySelectorAll(selector)).filter(e=>
    e.getClientRects().length>0 && getComputedStyle(e).visibility==="visible");
  const buttons=visible("button,[role=button],a");
  const text=document.body?.innerText || "";
  const info = {
    ready:document.readyState==="complete", visibleText:!!text.trim(),
    controls:buttons.length, editable:visible('textarea,[contenteditable=true],input:not([type=hidden])').length,
    composer:visible("rich-textarea,div[contenteditable=true],textarea").length>0,
    signIn:/sign in|log in|continue with|登录|登入/i.test(text),
    verification:/verify you are human|just a moment|checking your browser|验证您|验证你|人机验证/i.test(text+" "+document.title),
    errorPage:/page not found|error|went wrong|try again|could not|failed|出错|重试|无法|错误|失败/i.test(text),
    hasMenu:visible('button[aria-haspopup],button[aria-expanded]').length>0,
    localSessions:!!window["claude.web"]?.LocalSessions, geminiNative:!!window.geminiNative,
    nodeExposed:typeof require==="function" || !!window.process?.versions?.node,
  };
  // Focus only. No text input, submission, settings changes or authentication.
  if (info.verification || info.nodeExposed || !info.ready) return info;
  const target = id==="gemini" ? visible('rich-textarea [contenteditable=true],div[contenteditable=true],textarea')[0] :
    buttons.find(e=>e.tagName==="BUTTON" && !e.disabled);
  if (target) {
    const previous=document.activeElement;
    target.focus({preventScroll:true});
    info.focused=document.activeElement===target;
    if (target!==previous) {
      target.blur();
      if (previous && previous!==document.body) previous.focus({preventScroll:true});
    }
    info.focusRestored=document.activeElement===previous;
  }
  // Only reversible menu toggles on the signed-out Gemini page are eligible.
  if(id==="gemini" && info.signIn && info.composer && location.origin==="https://gemini.google.com"){
    const toggle=buttons.find(e=>e.tagName==="BUTTON" && !e.form &&
      /^(?:main menu|主菜单|(?:expand|collapse|toggle|show|hide) (?:menu|sidebar|side navigation)|(?:展开|收起|折叠|切换|打开|关闭|隐藏|显示)(?:侧边)?(?:导航栏|菜单|栏))$/i.test(
        (e.getAttribute("aria-label")||e.getAttribute("title")||"").trim()));
    if(toggle){
      const state=()=>JSON.stringify([toggle.getAttribute("aria-label"),toggle.getAttribute("aria-expanded"),
        ...visible("nav,mat-sidenav,bard-sidenav,side-navigation-v2,rich-textarea").map(e=>Math.round(e.getBoundingClientRect().left)),
        Math.round(toggle.getBoundingClientRect().left)]);
      const initial=state();
      toggle.click();
      await new Promise(resolve=>setTimeout(resolve,500));
      info.menuChanged=toggle.isConnected && state()!==initial;
      if(toggle.isConnected){
        toggle.click();
        await new Promise(resolve=>setTimeout(resolve,500));
        info.menuRestored=toggle.isConnected && state()===initial;
      }
    } else {
      const picker=buttons.find(e=>e.tagName==="BUTTON" && !e.form &&
        e.getAttribute("aria-haspopup")==="menu" &&
        /^(?:设置|设置和帮助|自动|Settings|Settings and help|Auto)$/i.test(e.innerText.trim()));
      if(picker && picker.getAttribute("aria-expanded")==="false"){
        picker.click();
        await new Promise(resolve=>setTimeout(resolve,450));
        info.popupOpened=picker.getAttribute("aria-expanded")==="true" && visible('[role=menu]').length>0;
        if(picker.isConnected && picker.getAttribute("aria-expanded")==="true"){
          picker.click();
          await new Promise(resolve=>setTimeout(resolve,450));
          info.popupClosed=picker.getAttribute("aria-expanded")==="false" && !visible('[role=menu]').length;
        }
      }
    }
  }
  return info;
}
let win;
const views = new Map();
const frames = new Map();
function select(id) {
  if (!visual) for(const [key,v] of views) v.setVisible(key===id);
}
function stop(code) {
  for (const view of views.values()) if (!view.webContents.isDestroyed()) view.webContents.close();
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(code);
}
setTimeout(()=>stop(2),83000).unref();
setInterval(()=>{ if (existsSync("quit")) return stop(0);
  try{process.kill(process.ppid,0);}catch{stop(2);}
},250).unref();
async function open(id) {
  const m=stats.pages[id]={assets:0,scripts:0,missing:0,missingScripts:0,blocked:0,failed:0,errors:0};
  const webPreferences={partition:"test-"+id, sandbox:true, nodeIntegration:false,
    webSecurity:true, contextIsolation:true,webviewTag:false,devTools:false,disableDialogs:true,backgroundThrottling:false};
  const view=visual ? new BrowserWindow({show:false,focusable:false,skipTaskbar:true,width:1040,height:740,
    useContentSize:true,webPreferences:{...webPreferences,offscreen:true}}) : new WebContentsView({webPreferences});
  views.set(id,view);
  if (!visual) {
    win.contentView.addChildView(view);
    view.setBounds({x:0,y:0,width:1040,height:740});
  }
  const wc=view.webContents, ses=wc.session;
  if (visual) {
    wc.setFrameRate(5);
    wc.on("paint",(_event,_dirty,image)=>{if (!image.isEmpty()) frames.set(id,image);});
  }
  if (ses.isPersistent()) throw Error("partition");
  ses.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
  ses.setPermissionCheckHandler(()=>false);
  ses.on("will-download",event=>event.preventDefault());
  wc.setWindowOpenHandler(()=>({action:"deny"}));
  wc.on("will-attach-webview",event=>event.preventDefault());
  wc.on("will-navigate",(event,url)=>{if(!allowed(url,id,true)) event.preventDefault();});
  wc.on("will-redirect",(event,url,_inPlace,main)=>{if(main&&!allowed(url,id,true)) event.preventDefault();});
  wc.on("render-process-gone",()=>{m.gone=true;});
  wc.on("console-message",(details)=>{
    if(details?.level==="error"){
      m.errors++;
      if (/TypeError|ReferenceError/.test(details.message)) m.scriptException=true;
      if (/geminiNative|claude\.web|LocalSessions/.test(details.message)) m.nativeError=true;
    }
  });
  ses.webRequest.onBeforeRequest((req,done)=>{
    const cancel=!allowed(req.url,id,req.resourceType==="mainFrame");
    if(cancel) m.blocked++;
    done({cancel});
  });
  ses.webRequest.onCompleted(req=>{
    if(req.resourceType==="mainFrame")m.httpStatus=req.statusCode;
    if(req.resourceType==="script" && req.statusCode===200 && !local)m.scripts++;
  });
  ses.webRequest.onErrorOccurred(req=>{
    m.failed++;
    if(req.resourceType==="mainFrame" && /^net::ERR_[A-Z_]+$/.test(req.error))m.networkError=req.error;
  });
  try {await bound(wc.loadURL(local ? serve(ses,id,m) : urls[id]),27000);m.loaded=true;}
  catch {m.loaded=false;}
}
async function check(id,view) {
  const wc=view.webContents,m=stats.pages[id];
  m.pid=wc.getOSProcessId();
  m.originValid=allowed(wc.getURL(),id,true);
  if(!m.originValid||wc.isCrashed())return;
  try {
    const info=await bound(wc.executeJavaScript("("+inspect.toString()+")("+JSON.stringify(id)+")"),3500);
    for(const [key,value] of Object.entries(info)) {
      if (/^(ready|visibleText|controls|editable|composer|signIn|verification|hasMenu|localSessions|geminiNative|nodeExposed|errorPage|focused|focusRestored|menuChanged|menuRestored|popupOpened|popupClosed)$/.test(key)
          && (typeof value==="boolean" || Number.isSafeInteger(value)))m[key]=value;
    }
    if(m.nodeExposed)throw Error("sandbox");
  } catch {m.inspectFailed=true;}
  if (visual && m.ready && !m.nodeExposed && !m.verification && allowed(wc.getURL(),id,true) &&
      (local || (id==="gemini" && m.signIn && m.composer))) {
    const image=frames.get(id);
    if(image) {
      writeFileSync(id+".png",image.toPNG(),{flag:"wx"});
      m.frame=image.getSize();
    } else m.captureFailed=true;
  }
}
app.whenReady().then(async()=>{
  if (!visual) win=new BaseWindow({show:false,focusable:false,skipTaskbar:true,width:1040,height:740});
  const pending=pages[mode].map(open);
  select(pages[mode][0]);
  await Promise.all(pending);
  await wait(local?8000:10500);
  for(const [id,view] of views){
    select(id);
    await wait(300);
    await check(id,view);
  }
  select(pages[mode][0]);
  stats.isolated=new Set([...views.values()].map(v=>v.webContents.session)).size===views.size;
  stats.hidden=(visual?[...views.values()]:[win]).every(w=>!w.isVisible()&&!w.isFocused());
  stats.gpu=app.getGPUFeatureStatus().gpu_compositing;
  save("ready");
}).catch(()=>stop(3));
