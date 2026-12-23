// Draws the README pictures in a headless browser: the real console page with invented data, and
// an illustration of chats in the apps (readme-chats.mjs).
// One set per language: console-hero-light.webp is English, console-hero-light.zh-CN.webp Chinese.
// It contacts no service and shows nothing of this machine. Needs Edge or Chrome, and Python with Pillow.
//   node scripts/dev/readme-shots.mjs [output folder]      (default docs/assets)
//   node scripts/dev/readme-shots.mjs --serve              (open the printed addresses yourself)
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chatsPage } from "./readme-chats.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url)), page = path.join(root, "src", "console");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
// name: scene, window size.
const SHOTS = { hero: { scene: "board", w: 1440, h: 900 }, answer: { scene: "answer", w: 760, h: 720 }, chats: { page: "chats.html", w: 1590, h: 660 } };

// Runs in the page before its own scripts: the same window.bridge a shell provides, with invented answers.
function demo() {
  const query = new URLSearchParams(location.search), scene = query.get("scene"), theme = query.get("theme"), zh = query.get("language") === "zh";
  try { localStorage.setItem("theme", theme); localStorage.setItem("language", zh ? "zh" : "en"); } catch {}
  const say = (en, cn) => (zh ? cn : en);
  const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const SELF = "n_" + "a".repeat(26), LAPTOP = "n_" + "b".repeat(26), STUDIO = "n_" + "c".repeat(26);
  const at = (app, threadId, node) => ({ app, threadId, ...(node ? { node } : {}) });
  const T = { release: at("claude", "local_1f0c2a77"), review: at("codex", "01a2b3c4-5d6e"), docs: at("antigravity", "7be1d2f0-93aa"), data: at("deepseek", "c81f22d9-0b14"),
    farClaude: at("claude", "local_9d3e4b10", LAPTOP), farCodex: at("codex", "01a2ffee-7711", LAPTOP), farDeep: at("deepseek", "e0aa19c3-55d2", STUDIO), farCodex2: at("codex", "01a2aa01-3c9e", STUDIO) };
  const titles = { "claude|local_1f0c2a77": say("Release check", "发布前检查"), "codex|01a2b3c4-5d6e": say("Code review", "代码审查"), "antigravity|7be1d2f0-93aa": say("Docs cleanup", "文档整理"), "deepseek|c81f22d9-0b14": say("Data cleaning", "数据清洗"),
    [LAPTOP + "|claude|local_9d3e4b10"]: say("Login page fix", "登录页修复"), [LAPTOP + "|codex|01a2ffee-7711"]: say("Install script", "安装脚本"), [STUDIO + "|deepseek|e0aa19c3-55d2"]: say("Sample generation", "样本生成"), [STUDIO + "|codex|01a2aa01-3c9e"]: say("Build installer", "构建安装包") };
  const text = {}, rows = [];
  const add = (from, to, stage, minutes, line) => {
    const id = "demo-" + String(rows.length + 1).padStart(3, "0");
    text[id] = line;
    rows.push({ id, callerId: id, kind: "message", from, to, stage, jobStatus: stage, createdAt: ago(minutes), crossNode: !!(from.node || to.node) });
  };
  add(T.release, T.review, "awaiting_ack", 0.6, say("Please review the 2.4 changes, the retry logic above all", "请审查 2.4 的改动，重点看重试逻辑"));
  add(T.release, T.farCodex, "relayed", 1.2, say("Run the Windows tests on the laptop", "在笔记本上跑一遍 Windows 测试"));
  add(T.review, T.docs, "acknowledged", 4, say("The API was renamed, update the examples in the docs", "接口改名了，文档里的示例要同步"));
  add(T.farDeep, T.data, "delivered", 7, say("The new samples are in place, you can start", "新一批样本已放好，可以开始"));
  add(T.docs, T.release, "replied", 12, say("The release notes are ready for you to check", "更新说明已写好，等你确认"));
  add(T.data, T.review, "replied", 18, say("The script now reads as a stream and needs half the memory", "脚本已改成流式读取，内存降了一半"));
  add(T.farClaude, T.review, "acknowledged", 26, say("Here is how to reproduce the login page bug", "登录页的复现步骤在这里"));
  add(T.farCodex2, T.release, "replied", 41, say("The installer is built, checksums attached", "安装包已构建，校验值一并附上"));
  add(T.release, T.docs, "acknowledged", 55, say("The screenshots of this version can be renewed", "这版的截图可以换新的了"));
  const icon = (label, color) => ({ src: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect x="10" y="10" width="76" height="76" rx="22" fill="' + color + '"/><text x="48" y="60" text-anchor="middle" font-family="Segoe UI,Arial" font-weight="700" font-size="34" fill="#fff">' + label + "</text></svg>") });
  const attached = (version, pid) => ({ phase: "attached", profileId: "demo", capabilities: ["read", "send", "create", "permissions", "fullAccess", "mcp", "archive", "answer"], runningBuild: { pid, packageVersion: version }, installedBuild: { version }, circuits: {} });
  const service = { pid: 4242, state: "healthy", restarts: 0 };
  const names = ["claude-relay", "claude-attach", "codex-mcp", "codex", "claude", "deepseek", "antigravity", "router", "relay-link"];
  const health = Object.fromEntries(["codex", "claude", "deepseek", "antigravity"].map((app, i) => [app, { status: "healthy", ok: true, checkedAt: ago(1), elapsedMs: 40 + i * 31,
    steps: [{ step: "service_http", ok: true, elapsedMs: 3 + i, timeoutMs: 10000 }, { step: "native_threads", ok: true, elapsedMs: 37 + i * 30, timeoutMs: 75000 }] }]));
  const probe = { installed: true, hub: { lsVersion: "2.x" }, phase: "ready", service: { ok: true, state: "ready" }, contract: { ok: true, checks: ["agentapi", "index", "hub"].map((check) => ({ check, ok: true })) } };
  const waiting = [
    { app: "codex", threadId: "01a2ffee-7711", title: say("Install script", "安装脚本"), node: { id: LAPTOP, name: "laptop" }, updatedAt: ago(2), awaiting: { kind: "approval", tool: "shell", detail: "npm ci && npm test" } },
    { app: "claude", threadId: "local_1f0c2a77", title: say("Release check", "发布前检查"), updatedAt: ago(5), awaiting: { kind: "input", question: say("The 2.4 changes passed review. How should they be merged?", "2.4 的改动已通过审查，怎么合并？"), options: [say("Merge commit", "合并提交"), say("Squash into one commit", "压缩成一个提交"), say("Do not merge yet", "先不合并")] } },
  ];
  const answers = {
    codex: { requestId: "r1", digest: "d1", kind: "approval", answerable: true, title: say("Run install and tests", "运行安装和测试"), detail: "npm ci && npm test" },
    claude: { requestId: "r2", digest: "d2", kind: "input", answerable: true, questions: [{ id: "q", header: null, question: say("The 2.4 changes passed review. How should they be merged?", "2.4 的改动已通过审查，怎么合并？"), multiSelect: false, allowText: true,
      options: [{ label: say("Merge commit", "合并提交"), description: say("Keeps every commit, which helps to trace problems later", "保留每个提交，方便以后定位问题") }, { label: say("Squash into one commit", "压缩成一个提交"), description: say("A shorter history on the main branch", "主分支历史更短") }, { label: say("Do not merge yet", "先不合并"), description: say("Decide after the Windows tests are done", "等 Windows 测试跑完再决定") }] }] },
  };
  const open = (...apps) => Object.fromEntries(apps.map((app) => [app, { ok: true, running: true }]));
  const relay = { phase: "connected", self: { nodeId: SELF, name: "desk" }, relayHost: "relay.example.com", online: 2, exposure: { revision: "absent", rules: [], error: null, protectedCount: 0 },
    nodes: [{ nodeId: LAPTOP, name: "laptop", online: true, apps: open("claude", "codex") }, { nodeId: STUDIO, name: "studio", online: true, apps: open("codex", "deepseek", "antigravity") }] };
  const later = async (value) => value;
  window.bridge = {
    queue: () => later({ messages: rows }), previews: (ids) => later(Object.fromEntries(ids.map((id) => [id, text[id] ?? ""]))), relay: () => later(relay),
    threads: (what) => later(what === "waiting" ? waiting : titles), answers: (action, input) => later({ requests: [answers[input.app]] }),
    icons: () => later({ codex: icon("Cx", "#3b6ea8"), claude: icon("Cl", "#c4693f"), deepseek: icon("Ds", "#5566d6"), antigravity: icon("Ag", "#2f8f7a") }),
    desktops: () => later({ apps: { codex: attached("26.x", 11), claude: attached("4.x", 12), antigravity: probe }, deepseek: true, health, profiles: [], workers: [], monitors: { codex: { state: "installed" }, claude: { state: "installed" } },
      supervisor: { startedAt: ago(600), lastTickAt: Date.now(), recoveries: 0, apps: { codex: { pid: 11 }, claude: { pid: 12 }, deepseek: { pid: 13 } }, services: Object.fromEntries(names.map((name) => [name, service])) }, checkedAt: ago(0) }),
    setup: () => later({ changes: [], errors: [], apps: {} }), maintenance: () => later(null), canaryWatch: () => later({ enabled: false, attempts: {} }), system: () => later({}), theme: () => later({}),
    loginStartup: () => later(false), windowAction: () => later(false), onMaximized() {}, onSystem() {}, copy: () => later(true), messageDetail: () => later({}),
  };
  addEventListener("load", () => setTimeout(() => {
    if (scene === "answer") {
      document.documentElement.dataset.shot = "answer";
      for (const card of [...document.querySelectorAll("#asks [data-ask]")].map((item) => item.dataset.ask)) document.querySelector('#asks [data-ask="' + card + '"] [data-ask-toggle]')?.click();
      setTimeout(() => document.querySelector('#asks [data-ask-pick]')?.click(), 300);
    }
  }, 700));
}
// Only the answer card, filling the picture.
const FRAME = 'html[data-shot=answer] .titlebar,html[data-shot=answer] .stage>:not(.a-aside),html[data-shot=answer] .a-detail{display:none!important}' +
  'html[data-shot=answer] .stage,html[data-shot=answer] .a-aside{display:block!important;position:static!important}html[data-shot=answer] .a-asks{height:calc(100vh - 32px)!important;max-height:none!important;margin:0!important}';

const server = http.createServer((request, response) => {
  const name = path.basename(new URL(request.url, "http://x").pathname) || "index.html";
  if (name === "demo.js" || name === "demo.css") { response.setHeader("Content-Type", TYPES[path.extname(name)]); return response.end(name === "demo.js" ? "(" + demo + ")();" : FRAME); }
  if (name === "chats.html") {
    const query = new URL(request.url, "http://x").searchParams;
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    return response.end(chatsPage(query.get("theme") === "dark" ? "dark" : "light", query.get("language") === "zh"));
  }
  const file = path.join(page, name);
  if (!TYPES[path.extname(name)] || !fs.existsSync(file)) { response.statusCode = 404; return response.end(); }
  response.setHeader("Content-Type", TYPES[path.extname(name)] + "; charset=utf-8");
  let body = fs.readFileSync(file, "utf8");
  if (name === "index.html") body = body.replace('<script src="bridge-tauri.js"></script>', '<script src="demo.js"></script>').replace("</head>", '<link rel="stylesheet" href="demo.css" /></head>');
  response.end(body);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = (shot, theme, language) => "http://127.0.0.1:" + server.address().port + "/" + (SHOTS[shot].page ?? "index.html") + "?scene=" + SHOTS[shot].scene + "&theme=" + theme + "&language=" + language;

if (process.argv[2] === "--serve") {
  for (const shot of Object.keys(SHOTS)) for (const language of ["en", "zh"]) console.log(shot, address(shot, "light", language));
} else {
  const output = path.resolve(process.argv[2] ?? path.join(root, "docs", "assets"));
  const browser = [process.env.BROWSER_EXE, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((file) => file && fs.existsSync(file));
  if (!browser) throw Error("Edge or Chrome is required (or set BROWSER_EXE)");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "readme-shots-"));
  fs.mkdirSync(output, { recursive: true });
  try {
    await Promise.all(Object.keys(SHOTS).flatMap((shot) => ["light", "dark"].flatMap((theme) => ["en", "zh"].map(async (language) => {
      const name = (shot === "chats" ? "" : "console-") + shot + "-" + theme + (language === "zh" ? ".zh-CN" : ""), png = path.join(work, name + ".png"), { w, h } = SHOTS[shot];
      await run(browser, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--user-data-dir=" + path.join(work, name), "--force-device-scale-factor=2",
        "--window-size=" + w + "," + h, "--virtual-time-budget=4000", "--screenshot=" + png, address(shot, theme, language)], { timeout: 60000, windowsHide: true });
      const file = path.join(output, name + ".webp");
      await run("python", ["-c", "import sys;from PIL import Image;Image.open(sys.argv[1]).convert('RGB').save(sys.argv[2],quality=88,method=6)", png, file], { windowsHide: true });
      console.log(file, fs.statSync(file).size);
    }))));
  } finally { server.close(); server.closeAllConnections(); fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
}
