import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import vm from "node:vm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOOTSTRAP_PATH,
  PAGE_MEDIA_HELPER_PATH,
  connectionPath,
  evaluateInGemini,
  ping,
  publicHealth,
  rpc,
  stopBridge,
  waitForBridge,
} from "../../src/adapters/gemini/gemini-v8.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dab-gemini-v8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { ...process.env, LOCALAPPDATA: dir };
}

test("connection paths reject non-PID values", () => {
  for (const pid of [0, -1, 1.5, NaN]) assert.throws(() => connectionPath(pid), /invalid_pid/);
});

test("page media helper installs a read-only status facade", async () => {
  const context = vm.createContext({
    document: { title: "Demo", images: [], querySelector: () => null, querySelectorAll: () => [] },
    location: { pathname: "/app/example" },
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    setTimeout,
  });
  const startup = JSON.parse(vm.runInContext(readFileSync(PAGE_MEDIA_HELPER_PATH, "utf8"), context));
  assert.equal(startup.installed, true);
  assert.equal(context.__DAB_GEMINI_MEDIA_V1__.status().busy, false);
  await assert.rejects(
    context.__DAB_GEMINI_MEDIA_V1__.submit({ kind: "video", prompt: "test" }),
    (error) => error.code === "invalid_kind",
  );
});

test("bootstrap serves authenticated, Gemini-only page evaluation", async (t) => {
  const env = fixture(t);
  const fakePid = 42424;
  const pages = [
    {
      id: 1,
      type: "window",
      url: "https://gemini.google.com/app/conversation?auth=do-not-expose",
      executeJavaScript: async (expression, userGesture) => ({ expression, userGesture }),
    },
    { id: 2, type: "window", url: "app://bundle/src/top_bar/top_bar.html", executeJavaScript: async () => "no" },
    { id: 3, type: "window", url: "https://gemini.google.com/mini", executeJavaScript: async () => "mini" },
  ];
  const session = new EventEmitter();
  let throttle = true, expire;
  const lifecycle = new EventEmitter();
  const electron = {
    app: { getVersion: () => "1.29.3", getAppPath: () => "/verified/app.asar" },
    webContents: {
      getAllWebContents: () => pages.map((page) => ({
        session,
        getBackgroundThrottling: () => throttle,
        setBackgroundThrottling: value => { throttle=value; },
        once: lifecycle.once.bind(lifecycle),
        on: lifecycle.on.bind(lifecycle),
        removeListener: lifecycle.removeListener.bind(lifecycle),
        id: page.id,
        getType: () => page.type,
        getURL: () => page.url,
        isDestroyed: () => false,
        executeJavaScript: function (...args) { return page.executeJavaScript.apply(this,args); },
      })),
    },
  };
  const fakeProcess = {
    pid: fakePid,
    env,
    execPath: process.execPath,
    versions: { electron: "45.7.0", node: "24.23.0", v8: "test", chrome: "test" },
    getBuiltinModule: (name) => name === "module"
      ? { createRequire: () => (id) => id === "electron" ? electron : process.getBuiltinModule("module").createRequire(process.execPath)(id) }
      : process.getBuiltinModule(name),
    once: () => {},
  };
  const sandbox = {
    process: fakeProcess,
    Buffer,
    setTimeout(fn,ms) {
      if (ms === 240000) expire=fn;
      return setTimeout(fn,ms);
    },
    clearTimeout,
    setImmediate,
    console,
    electron,
  };
  const returned = vm.runInNewContext(readFileSync(BOOTSTRAP_PATH, "utf8"), sandbox, {
    filename: "gemini-main-bootstrap.cjs",
  });
  const startup = JSON.parse(returned);
  assert.equal(startup.installed, true, JSON.stringify(startup));
  assert.equal(startup.pid, fakePid);

  let ready;
  try {
    ready = await waitForBridge(fakePid, env, 3000);
    assert.equal(ready.health.ok, true);
    assert.equal(ready.health.electron, "45.7.0");
    assert.equal(ready.connection.token.length, 64);
    assert.deepEqual(await evaluateInGemini(ready.connection, "({answer: 42})"), {
      expression: "({answer: 42})",
      userGesture: true,
    });
    const selected = ready.health.contents.find((item) => item.id === 1);
    assert.equal(selected.url, "https://gemini.google.com/app/conversation");
    assert.equal(selected.eligible, true);
    assert.doesNotMatch(JSON.stringify(publicHealth(ready.health)), /do-not-expose/);

    assert.equal(ready.health.bridgeVersion,4);
    const jobId = "00000000-0000-0000-0000-000000000001";
    const render = patch => rpc(ready.connection,"/v1/render",{body:{jobId,webContentsId:1,...patch}});
    await assert.rejects(render({webContentsId:2}),e=>e.code==="target_not_gemini");
    await assert.rejects(render({webContentsId:3}),e=>e.code==="render_unavailable");
    await render();
    assert.equal(throttle,false);
    await render();
    assert.equal(lifecycle.listenerCount("destroyed"),1);
    await assert.rejects(render({jobId:jobId.replace(/1$/,"2"),release:true}),e=>e.code==="render_busy");
    assert.equal((await ping(ready.connection)).renderActive,true);
    expire();
    assert.equal(throttle,true);
    assert.equal(lifecycle.listenerCount("destroyed"),0);
    await render();
    lifecycle.emit("did-navigate",{},"https://example.invalid/");
    assert.equal(throttle,true);
    throttle=false;
    await render();
    await render({release:true});
    assert.equal(throttle,false);
    throttle=true;
    assert.equal((await ping(ready.connection)).renderActive,false);
    const unauthorized = await fetch(`http://127.0.0.1:${ready.connection.port}/health`);
    assert.equal(unauthorized.status, 401);
    const browserOrigin = await fetch(`http://127.0.0.1:${ready.connection.port}/health`, {
      headers: { authorization: `Bearer ${ready.connection.token}`, origin: "https://example.invalid" },
    });
    assert.equal(browserOrigin.status, 403);
    await assert.rejects(
      evaluateInGemini(ready.connection, "1 + 1", { webContentsId: 2 }),
      (error) => error.code === "target_not_gemini",
    );
    await assert.rejects(
      evaluateInGemini(ready.connection, ""),
      (error) => error.code === "invalid_expression",
    );
    const file = join(env.LOCALAPPDATA, "00000000-0000-0000-0000-000000000000.part");
    let finished = "interrupted";
    pages[0].executeJavaScript = function () {
      let saved;
      const item = Object.assign(new EventEmitter(), {
        getFilename: () => "synthetic.png", getReceivedBytes: () => 3, getTotalBytes: () => 3,
        setSavePath: value => { saved = value; }, cancel: () => {},
      });
      session.emit("will-download",{},item,{});
      assert.equal(saved,undefined);
      session.emit("will-download",{},item,this);
      assert.equal(saved,file);
      if (finished === "completed") writeFileSync(saved,"abc");
      item.emit("done",{},finished);
      return true;
    };
    const download = () => rpc(ready.connection,"/v1/download",{
      body:{webContentsId:1,file,input:{format:"original",remote:"conversation"}}
    });
    await assert.rejects(download(),e => e.code === "download_failed");
    assert.equal(session.listenerCount("will-download"),0);
    finished = "completed";
    assert.equal((await download()).ok,true);
    assert.equal(session.listenerCount("will-download"),0);
    await render();
    pages[0].executeJavaScript = async () => true;
    const contents = await rpc(ready.connection, "/v1/contents");
    assert.deepEqual(contents.contents.map((item) => item.id), [1, 2, 3]);
  } finally {
    if (ready) await stopBridge(ready.connection);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(throttle,true);
  assert.equal(await ping(ready.connection, 200).then(() => "up", (error) => error.code), "bridge_unreachable");
});

test("two DOM turns keep the same conversation and bind download only to the matching response", async () => {
  const queries = [], replies = [], clicks = [];
  const box = {innerText:"",focus(){}};
  const location = {pathname:"/app/previous"};
  const button = (name, click) => ({
    getBoundingClientRect:()=>({width:10,height:10}),
    getAttribute:k=>k==="aria-label"?name:null, click
  });
  const controls = [
    button("发起新对话",()=>{location.pathname="/app";clicks.push("new");}),
    button("发送",()=>{
      const n = queries.length + 1;
      const line = {innerText:box.innerText};
      queries.push({innerText:"你说 "+box.innerText+" "+box.innerText,
        querySelector:s=>s===".query-text .query-text-line"?line:null,compareDocumentPosition:()=>4});
      box.innerText = "";
      location.pathname = "/app/synthetic";
      replies.push({querySelector:()=>({innerText:"answer "+n}),querySelectorAll:()=>[
        button("复制",()=>{}),button("下载原图",()=>clicks.push(n))
      ]});
    })
  ];
  const document = {
    images:[],hasFocus:()=>false,createRange:()=>({selectNodeContents(){}}),
    execCommand:(_,__,value)=>{box.innerText=value;return true;},
    querySelector:()=>box,
    querySelectorAll:s=>s==="user-query"?queries:s==="model-response"?replies:s.startsWith("button")?controls:[]
  };
  const context = vm.createContext({document,location,setTimeout,getComputedStyle:()=>({}),
    window:{getSelection:()=>({removeAllRanges(){},addRange(){}})}});
  vm.runInContext(readFileSync(PAGE_MEDIA_HELPER_PATH,"utf8"),context);
  const ui = context.__DAB_GEMINI_MEDIA_V1__;
  const first = {kind:"text",turn:1,prompt:"one"};
  const second = {kind:"text",turn:2,prompt:"two",remote:"synthetic"};
  await ui.submit(first);
  await ui.submit(second);
  assert.equal(ui.inspectTurn(second).answer,"answer 2");
  assert.throws(()=>ui.inspectTurn({...second,prompt:"wrong"}),/conversation_mismatch/);
  await ui.download({...second,kind:"image",format:"original"});
  assert.deepEqual(clicks,["new",2]);
  // The zh-CN music menu presents descriptive titles instead of extensions.
  const lookup = document.querySelectorAll;
  let menu;
  const option = (textContent,format) => ({
    ...button(null,()=>{clicks.push(format);menu=null;}),textContent
  });
  document.querySelectorAll = s => s === "[role=menu]" ? (menu ? [menu] : []) : lookup(s);
  const show = entries => { menu = {...button(null),querySelectorAll:()=>entries}; };
  const overflow = button("更多选项",()=>show([option("下载","original")]));
  overflow.closest = s => s === "generated-image-overflow-menu" ? {querySelector:()=>overflow} : null;
  replies[1].querySelectorAll = ()=>[overflow];
  await ui.download({...second,kind:"image",format:"original"});
  replies[1].querySelectorAll = ()=>[button("下载音乐作品",()=>show([
    option("视频音频和封面图片","mp4"),option("纯音频MP3 音轨","mp3")
  ]))];
  for (const format of ["mp3","mp4"]) await ui.download({...second,kind:"music",format});
  assert.deepEqual(clicks,["new",2,"original","mp3","mp4"]);
  document.visibilityState = "hidden";
  await assert.rejects(ui.submit(first),/busy_or_draft/);
  document.visibilityState = "visible";
  box.innerText = "draft";
  await assert.rejects(ui.submit(first),/busy_or_draft/);
  assert.equal(box.innerText,"draft");
});
