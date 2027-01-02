// Console logic that does not depend on a shell: reading the router and supervisor,
// running bridge commands, adapter packages, the exposure list and the background watch.
// The Electron shell (main.cjs) and the Tauri sidecar (host.cjs) both load it and supply
// the three things only a shell can do: ask the owner, pick a folder, show a notification.
const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const root = process.env.DESKTOP_BRIDGE_ROOT || path.resolve(__dirname, "../..");
const I18n = require("./i18n.js");
let ui = { confirm: async () => false, pickFolder: async () => null, notify() {} };
function attach(shell) { ui = { ...ui, ...shell }; }
const logFile = path.join(root, "runtime/console/console.log");
function logLine(...parts) {
  const line = new Date().toISOString() + " " + parts.map(String).join(" ") + "\n";
  fs.mkdir(path.dirname(logFile), { recursive: true })
    .then(() => fs.appendFile(logFile, line))
    .catch(() => {});
}
const compatModule = (file) => import(pathToFileURL(path.join(root, "src/compat", file)).href);
let updating = null;
function maintenanceMessage() {
  return `正在${updating.label}（开始于 ${new Date(updating.startedAt).toLocaleTimeString(I18n.locale, {hourCycle:"h23"})}），请等待完成后再操作。`;
}
function beginMaintenance(label) {
  if (updating) throw Error(maintenanceMessage());
  updating = {label, startedAt:new Date().toISOString()};
}

async function read(file) {
  return JSON.parse(await fs.readFile(path.join(root, file), "utf8"));
}
async function localResponse(file, route, timeoutMs, etag) {
  const c = await read(file);
  const base = new URL(c.baseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1")
    throw Error("Invalid local endpoint");
  return fetch(new URL(route, base), {
    headers: { Authorization: "Bearer " + c.token, ...(etag ? { "If-None-Match": etag } : {}) },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
}
async function local(file, route, timeoutMs = 5000) {
  const res = await localResponse(file, route, timeoutMs);
  if (!res.ok) throw Error("HTTP " + res.status);
  return res.json();
}
async function localPost(file, route, body, timeoutMs = 30000) {
  const c = await read(file);
  const base = new URL(c.baseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1")
    throw Error("Invalid local endpoint");
  const res = await fetch(new URL(route, base), {
    method: "POST",
    headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(Error(data.error || "HTTP " + res.status), { code: data.code, dispatchNotStarted: data.dispatchNotStarted });
  return data;
}
function run(executable, args, input, timeout = 180000) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      { cwd: root, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(Error(stderr.trim() || err.message));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(Error("Invalid response from bridge command"));
        }
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
async function config() {
  return read("runtime/supervisor/config.json").catch(() => ({}));
}
async function cli(...args) {
  return run(
    process.env.DESKTOP_BRIDGE_NODE || (await config()).node || "node",
    [path.join(root, "bin/desktop-agent-bridge.mjs"), ...args],
  );
}
const REVIEW_LABELS = { confirmed_delivered: "已确认送达或已执行", confirmed_not_delivered: "已确认没有送达", ignored: "忽略" };
async function queueWithReviews(previous) {
  const reviews = await read("runtime/console-reviews.json").catch(error => {
    if (error.code === "ENOENT") return {};
    throw error;
  });
  // A node rename or a legacy review changes the view even when the router
  // receipts are identical. Ignore unrelated relay heartbeat timestamps.
  const nodes = await relayNodes();
  const names = nodes?.configured ? [nodes.self, ...(nodes.nodes ?? [])].map(n => [n?.nodeId, n?.name]) : [];
  const view = createHash("sha256").update(JSON.stringify([reviews, names])).digest("hex");
  const tag = previous?.view === view && typeof previous.etag === "string" &&
    /^"[a-f0-9]{64}"$/.test(previous.etag) ? previous.etag : null;
  const res = await localResponse("runtime/router/connection.json", "/v1/queue", 20000, tag);
  if (tag && res.status === 304) return { unchanged: true };
  if (!res.ok) throw Error("HTTP " + res.status);
  const queue = await res.json();
  const etag = res.headers.get("etag");
  if (etag) queue.revision = { etag, view };
  for (const row of queue.messages) {
    // The router's record wins; console-reviews.json holds notes written before it had one.
    if (row.review) { row.reviewOutcome = row.review.outcome; row.reviewNote = row.review.note; row.reviewedAt = row.review.reviewedAt;
      row.review = REVIEW_LABELS[row.review.outcome] + (row.review.note ? "：" + row.review.note : ""); continue; }
    const review = reviews[row.id];
    if (review && review.stage === row.stage && review.jobStatus === row.jobStatus && review.reason === row.reason)
      row.review = review.note;
  }
  relayView.annotateQueue(queue.messages, nodes);
  return queue;
}

// Multi-machine view. Sources: runtime/relay/{config,identity,heartbeat,exposure}.json
// and the router's /v1/relay/nodes. Only relay-view.cjs output reaches the renderer.
const relayView = require(path.join(__dirname, "relay-view.cjs"));
const relayDir = "runtime/relay";
const relayFile = (name) => path.join(root, relayDir, name);
let relayNodesCache = { at: 0, value: null };
async function relayNodes(maxAgeMs = 10000) {
  if (Date.now() - relayNodesCache.at < maxAgeMs) return relayNodesCache.value;
  const value = await local("runtime/router/connection.json", "/v1/relay/nodes").catch(() => null);
  relayNodesCache = { at: Date.now(), value };
  return value;
}
async function readRaw(file) {
  return fs.readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
// This machine's controller (each machine may hold one): none, created but not yet in the roster
// (another controller adds it with add-controller), or in the roster it holds. Public fields only.
function controllerState() {
  try {
    const dir = path.join(root, relayDir, "controller");
    const id = JSON.parse(require("node:fs").readFileSync(path.join(dir, "controller.json"), "utf8")).public?.controllerId;
    if (!id) return { state: "none" };
    const files = require("node:fs").readdirSync(path.join(dir, "roster")).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
    const latest = files.length ? JSON.parse(require("node:fs").readFileSync(path.join(dir, "roster", files.at(-1)), "utf8")).roster : null;
    return { state: latest?.controllers?.some((c) => c.controllerId === id) ? "ready" : "pending", controllerId: id };
  } catch (error) {
    return { state: error.code === "ENOENT" && !existsSync(path.join(root, relayDir, "controller", "controller.json")) ? "none" : "pending" };
  }
}
async function relayStatus() {
  const { validateExposure } = await import(pathToFileURL(path.join(root, "src/relay/exposure.mjs")).href);
  const [config, identity, heartbeat, exposureRaw, protectedThreads, supervisor] = await Promise.all([
    optionalJson(path.join(relayDir, "config.json")),
    // identity.json also holds the DPAPI-protected secret keys: keep only the public name and id.
    optionalJson(path.join(relayDir, "identity.json")).then((value) => value?.public ? { nodeId: value.public.nodeId, name: value.public.name } : null),
    optionalJson(path.join(relayDir, "heartbeat.json")),
    readRaw(relayFile("exposure.json")),
    optionalJson("runtime/router/protected-threads.json"),
    supervisorStatus(),
  ]);
  let nodes = null, nodesError = null;
  try { nodes = await local("runtime/router/connection.json", "/v1/relay/nodes"); relayNodesCache = { at: Date.now(), value: nodes }; }
  catch (error) { nodesError = error; }
  let exposure = null, exposureError = null;
  try { exposure = validateExposure(exposureRaw == null ? null : JSON.parse(exposureRaw)); }
  catch (error) { exposureError = error; }
  lastRelay = relayView.summarizeRelay({
    config: config && { relayUrl: config.relayUrl, relayOrigin: config.relayOrigin, meshId: config.meshId },
    identity, heartbeat, nodes, nodesError, exposure, exposureRaw, exposureError,
    protectedCount: (protectedThreads?.threadIds ?? []).length,
    service: supervisor?.services?.["relay-link"] ?? null,
  });
  // A machine's name is signed into the roster, so only a machine holding a controller can rename it.
  lastRelay.controller = controllerState().state;
  lastRelay.canRename = !!(identity && lastRelay.self && lastRelay.controller !== "none");
  return lastRelay;
}
// Renames this machine: a new roster version signed by this machine's software controller.
async function relayRename(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
    return { ok: false, error: "名称只能用字母、数字、点、下划线和连字符，以字母或数字开头，最多 64 个字符" };
  const identity = await optionalJson(path.join(relayDir, "identity.json"));
  if (!identity?.public?.nodeId) return { ok: false, error: "本机还没有加入多机线路" };
  const own = controllerState().state;
  if (own === "none") return { ok: false, error: "本机还没有主控：运行 relay controller join --name <名字> 建一个，再在已有主控的机器上把它加入名册" };
  // The CLI signs in as the same controller the board's watcher uses; the relay keeps only the newest.
  watch?.pause();
  try {
    const result = await cli("relay", "controller", "rename", "--node", identity.public.nodeId, "--name", name);
    relayNodesCache = { at: 0, value: null };
    return { ok: true, version: result.version, relay: await relayStatus() };
  } catch (error) { return { ok: false, error: String(error.message ?? error).split("\n").pop() }; }
  finally { watch?.resume(); }
}
let lastRelay = null;
async function relayExposure(action, draft, baseRevision) {
  const { validateExposure } = await import(pathToFileURL(path.join(root, "src/relay/exposure.mjs")).href);
  let config;
  try { config = relayView.normalizeExposureDraft(draft, validateExposure); }
  catch (error) { return { ok: false, error: error.message }; }
  if (action === "validate") return { ok: true, config, rules: config.rules.map(relayView.describeRule) };
  if (action !== "save") throw Error("Unknown exposure action");
  if (typeof baseRevision !== "string" || !/^(absent|[0-9a-f]{16})$/.test(baseRevision)) throw Error("Invalid exposure revision");
  beginMaintenance("保存共享设置");
  try {
    const file = relayFile("exposure.json"), raw = await readRaw(file);
    if (relayView.exposureRevision(raw) !== baseRevision)
      return { ok: false, conflict: true, error: "共享设置在编辑期间被改动过。已重新读取，请核对后再保存。" };
    let before = null;
    try { before = raw == null ? null : validateExposure(JSON.parse(raw)); } catch {}
    const change = relayView.exposureChangeSummary(before, config);
    if (!(await confirm("保存共享设置？", change.lines.join("\n") + "\n\n保存后立即生效：" + (config.restrictNodes ? "其他机器和控制端都只能列出、读取和投递清单里允许的会话" : "其他机器可以列出、读取和投递全部会话，清单只限制控制端") + "，受保护会话始终不共享。")))
      return { ok: false, cancelled: true };
    const { writeJson } = await import(pathToFileURL(path.join(root, "src/lib/json-storage.mjs")).href);
    writeJson(file, config);
    await fs.appendFile(relayFile("audit.jsonl"), JSON.stringify({ at: new Date().toISOString(), event: "exposure.update", source: "console", rules: config.rules.length, restrictNodes: config.restrictNodes === true, added: change.added, removed: change.removed }) + "\n").catch(() => {});
    return { ok: true, saved: true, relay: await relayStatus() };
  } finally { updating = null; }
}
async function messageDetail(id) {
  if (typeof id !== "string" || !/^[\w:.-]{1,160}$/.test(id)) throw Error("Invalid message ID");
  const record = await localPost("runtime/router/connection.json", "/v1/message", { id }, 10000);
  return relayView.messageDetail(record, await relayNodes());
}

// Read-only operator context for the console: native monitor files, supervisor
// service state, the latest health sample per app and the certification report
// behind each selected profile. Every source is optional.
async function optionalJson(file) {
  return read(file).catch(() => null);
}
function monitorRow(value) {
  if (!value) return null;
  const rows = Array.isArray(value.processes) && value.processes.length ? value.processes : [value];
  const row = rows.find(item => item?.state && item.state !== "installed") ?? rows[0];
  return row ? {state: row.state ?? null, code: row.code ?? null, error: row.error ?? row.detail ?? null,
    time: typeof row.time === "number" ? new Date(row.time * 1000).toISOString() : null} : null;
}
const latestHealth = require("./health.cjs")({ root, local, read });
async function certification(profileId) {
  const run = /-caps-([0-9a-f]{8})$/.exec(profileId ?? "")?.[1];
  if (!run) return null;
  const directory = path.join(root, "runtime/router/canary");
  const folder = (await fs.readdir(directory).catch(() => [])).find(name => name.startsWith(run));
  const report = folder && await optionalJson(path.join("runtime/router/canary", folder, "report.json"));
  if (!report) return null;
  const app = profileId.split("-")[0];
  const checks = Object.fromEntries(Object.entries(report[app]?.checks ?? {}).map(([name, check]) =>
    [name, {status: check.status, reason: check.reason ?? null}]));
  const cleanup = report.cleanup?.[app] ?? null;
  return {runId: report.runId, stage: report.stage, checks, ...(cleanup ? {cleanup} : {})};
}
async function supervisorStatus() {
  const status = await local("runtime/supervisor/connection.json", "/status").catch(() => null);
  if (!status) return null;
  return {
    startedAt: status.startedAt, lastTickAt: status.lastTickAt, paused: status.paused, recoveries: status.recoveries,
    services: Object.fromEntries(Object.entries(status.services ?? {}).map(([name, row]) =>
      [name, {pid: row.pid, state: row.state, restarts: row.restarts, failures: row.failures, lastError: row.lastError}])),
    apps: Object.fromEntries(Object.entries(status.apps ?? {}).map(([name, row]) =>
      [name, {pid: row.pid, state: row.state, updatePending: row.updatePending, closedByUser: row.closedByUser}])),
  };
}
let lastSnapshot = null;

function checkedApp(v) {
  if (!["codex", "claude"].includes(v)) throw Error("Invalid desktop");
  return v;
}
function runCertification(app,config) {
  return run(config.node||"node",[path.join(root,"bin/desktop-agent-bridge.mjs"),"compat","certify","--app",app],undefined,1020000);
}
const watchFile=path.join(root,"runtime/candidates/console-watch.json");
async function watchSettings() {
  const {readJson}=await compatModule("compatibility.mjs");
  return readJson(watchFile,{enabled:false,attempts:{}});
}
async function checkUnknown() {
  if(updating)return;
  beginMaintenance("检查未知桌面构建");
  try {
    const prefs=await watchSettings();
    const {watchUnknownBuilds,watchMcpGap,fetchUnknownBuilds,retrySwitches,pruneDue}=await compatModule("update-watch.mjs");
    const {atomicJson,readJson}=await compatModule("compatibility.mjs");
    const save=value=>atomicJson(watchFile,value);
    // Switches a busy desktop put off, whether they came from a check or from a button.
    const retried=await retrySwitches(prefs,await switchDeps());
    if(retried.some(r=>r.status==="attached"))return;
    // A build with a package on GitHub is fetched whether or not automatic
    // certification is on. Certification runs only for the rest.
    const fetched=await fetchUnknownBuilds(prefs,{
      // The page's own refresh already ran doctor; reuse it rather than a second inventory.
      doctor:async()=>lastSnapshot?{apps:lastSnapshot.apps}:cli("doctor"),
      fetchShared:app=>cli("compat","fetch","--app",app),
      // Nothing on GitHub: check the running build's interfaces against the closest validated adapter.
      fallback:app=>{updating.label="检查新版本的原生接口 "+app;return cli("compat","fallback","--app",app);},
      activate:activateIfIdle,
      notify,save,now:Date.now,certifying:prefs.enabled,
    });
    if(fetched.some(r=>r.status==="found"))return;
    if(pruneDue(prefs,Date.now())){
      await cli("compat","prune").catch(e=>logLine("Package cleanup:",e.message));
      prefs.prunedAt=new Date().toISOString();save(prefs);
    }
    if(!prefs.enabled)return;
    const {idleProtectedMaintenance}=await import(pathToFileURL(path.join(root,"src/core/maintenance-settings.mjs")).href);
    const cfg=await config();
    const deps={
      doctor:()=>cli("doctor"),
      certify:app=>{updating.label="自动验收未知构建（最长约 17 分钟）";return runCertification(app,cfg);},
      importPackage:folder=>cli("compat","import",folder),
      activate:activateIfIdle,
      notify,save:value=>atomicJson(watchFile,value),now:Date.now,
    };
    const result=await watchUnknownBuilds(prefs,deps);
    if(result.action!=="none")return;
    // A known Codex build selected without "mcp" is re-certified once a global reload is allowed.
    await watchMcpGap(prefs,{...deps,
      certify:app=>{updating.label="补验 Codex MCP 能力（最长约 17 分钟）";return runCertification(app,cfg);},
      canReload:()=>idleProtectedMaintenance()||!(readJson(path.join(root,"runtime/router/protected-threads.json"),{threadIds:[]}).threadIds??[]).length,
    });
  } finally {updating=null;}
}
function notify(title,body){
  logLine("Notification:",title,body);
  try{ui.notify(I18n.text("桌面桥接："+title),I18n.text(body));}catch(e){logLine("Notification failed:",e.message);}
}
const stalledFile=path.join(root,"runtime/candidates/stalled-alerts.json");
async function checkStalled() {
  const {stalledDeliveries}=await compatModule("update-watch.mjs");
  const {readJson,atomicJson}=await compatModule("compatibility.mjs");
  const queue=await local("runtime/router/connection.json","/v1/queue",20000);
  const alerts=readJson(stalledFile,{});
  const {changed}=stalledDeliveries(queue.messages??[],alerts,{notify,now:Date.now});
  if(changed)atomicJson(stalledFile,alerts);
}
const deepseekFile=path.join(root,"runtime/candidates/deepseek-selftest.json");
async function checkDeepseek() {
  const {deepseekSelfTest}=await compatModule("update-watch.mjs");
  const {readJson,atomicJson}=await compatModule("compatibility.mjs");
  const native=path.join(root,"runtime/deepseek-native");
  const state=readJson(deepseekFile,{});
  const result=await deepseekSelfTest(state,{
    imported:()=>readJson(path.join(native,"imported.json"),null),
    rpc:async(method,args)=>{
      const c=readJson(path.join(native,"connection.json"));
      const response=await fetch(c.baseUrl+"/rpc",{method:"POST",headers:{Authorization:"Bearer "+c.token,"Content-Type":"application/json"},body:JSON.stringify({method,args}),signal:AbortSignal.timeout(20000)});
      const value=await response.json();if(!response.ok)throw Error(value.error??("HTTP "+response.status));return value.result;
    },
    notify,now:Date.now,
  });
  if(["passed","failed"].includes(result.action))atomicJson(deepseekFile,state);
}
function confirm(title, detail) {
  return ui.confirm(I18n.text(title), I18n.text(detail), { ok: I18n.tr("确认"), cancel: I18n.tr("取消") });
}
async function update(action, value) {
  const desktop = checkedApp(value);
  beginMaintenance(({
    probe: "检查 " + desktop + " 连接", fetch: "从 GitHub 获取 " + desktop + " 适配包",
  })[action] || "处理适配包");
  try {
    if (action === "probe") {
      const result = await cli("doctor", "--app", desktop, "--probe");
      return result.probe.ready ? "原生接口已就绪。" : "原生接口正在等待连接。";
    }
    if (action === "fetch") {
      const result = await cli("compat", "fetch", "--app", desktop);
      if (result.status === "supported") return "当前版本已有适配包。";
      if (result.status === "missing") return "GitHub 上还没有这个版本的适配包，需要验收。";
      if (result.status === "needs-update") return "GitHub 上有这个版本的适配包，但对应的适配代码比本机新。先 git pull 更新本机代码。";
      await switchNowOrLater(desktop, result.profileId);
      return "已从 GitHub 获取 " + result.profileId + "，空闲时生效。";
    }
    throw Error("Unknown operation");
  } finally { updating = null; }
}
// A switch that finds the desktop busy is withdrawn at once: left waiting, it would hold
// back every read and send of that desktop until all its chats were idle. Old packages
// nothing needs any more are removed after a switch.
async function activateIfIdle(app, profileId) {
  await cli("compat", "activate", "--app", app, "--profile", profileId, "--only-if-idle");
  await cli("compat", "prune").catch((e) => logLine("Package cleanup:", e.message));
}
async function switchDeps() {
  const {atomicJson}=await compatModule("compatibility.mjs");
  return {doctor:()=>cli("doctor"),activate:activateIfIdle,notify,save:value=>atomicJson(watchFile,value),now:Date.now};
}
// For a switch asked with a button: what cannot be made now is kept for the watch to retry.
async function switchNowOrLater(app, profileId) {
  const {switchWhenIdle}=await compatModule("update-watch.mjs");
  await switchWhenIdle(await watchSettings(),await switchDeps(),app,profileId);
}
const handlers = {};
const sessionIndex = require("./session-index.cjs")({ local, localPost, relayNodes, read });
const resources = require("./resources.cjs");
const usage = require("./usage.cjs");
handlers["resources"] = () => resources();
handlers["usage"] = () => usage();
handlers["sessions"] = source => sessionIndex(source);
handlers["queue"] = queueWithReviews;
// Owner deletion of one finished message (and its linked reply): preview, confirm, then
// the router archives the records under archive/ before deleting them.
handlers["delete-message"] = async (id) => {
  if (typeof id !== "string" || !/^[\w:-]{1,128}$/.test(id)) throw Error("Invalid message ID");
  const route = "/v1/admin/delete-messages", file = "runtime/router/connection.json";
  const preview = await localPost(file, route, { messageIds: [id] });
  if (!preview.deletable.length) return { deleted: 0, reason: preview.skipped[0]?.reason ?? "不可删除" };
  const linked = preview.deletable.length > 1 ? "\n将一并删除关联的回复（共 " + preview.deletable.length + " 条）。" : "";
  if (!await confirm("删除这条消息？", "消息 " + id + linked + "\n删除前会把原文归档到 archive/ 目录；删除后无法用同一 messageId 重新发送。")) return { deleted: 0, cancelled: true };
  const result = await localPost(file, route, { messageIds: [id], apply: true, reason: "console delete" });
  return { deleted: result.deleted, archive: result.archive };
};
// The owner's conclusion about a message that needs a check. It is stored by the router,
// so every controller sees it. Recording one never resends or replays anything.
handlers["review-message"] = async (id, action, outcome, note) => {
  if (typeof id !== "string" || !/^[\w:-]{1,128}$/.test(id)) throw Error("Invalid message ID");
  const route = "/v1/admin/review-message", file = "runtime/router/connection.json";
  if (action === "record") {
    if (!Object.hasOwn(REVIEW_LABELS, outcome)) throw Error("Invalid review outcome");
    if (note !== undefined && (typeof note !== "string" || note.length > 512)) throw Error("Invalid review note");
    await localPost(file, route, { id, outcome, note: note ?? "" });
  } else if (action === "clear") await localPost(file, route, { id, clear: true });
  else if (action === "archive") {
    if (!await confirm("归档这条消息？", "消息 " + id + "\n归档后目标会话的收件箱不再列出它，记录和处理结论仍然保留。归档不会重发消息。")) return { cancelled: true };
    await localPost(file, route, { id, archive: true });
  } else throw Error("Unknown review action");
  return { ok: true };
};
handlers["maintenance"] = () => updating && {...updating};
// Gemini Desktop is a tool chats call through the router, not an app they talk to: it has no
// adapter, health probe or chats. null: switched off, or a router that does not know it.
const GEMINI_STATES = ["queued", "preparing", "submitting", "submitted", "downloading", "verifying", "completed", "failed", "unknown", "cancelled"];
let lastGemini = null;
async function geminiStatus() {
  const call = (name) => localPost("runtime/router/connection.json", "/v1/gemini", { name, args: {} }, 10000);
  try {
    const status = await call("gemini_status");
    if (status.enabled !== true) return (lastGemini = null);
    const { conversations = [] } = await call("gemini_conversations");
    const count = (value) => (Number.isSafeInteger(value) ? value : 0);
    return (lastGemini = {
      // The router looks for the process only after it knows the build: null is "not known".
      running: status.buildVerified === true ? status.runningDesktop === true : null, supported: status.buildVerified === true, version: String(status.supportedVersion ?? "").slice(0, 40),
      queued: count(status.queued), active: count(status.running),
      // The latest job of each conversation; prompts, answers and file paths stay in the router.
      jobs: conversations.filter((job) => GEMINI_STATES.includes(job?.state)).sort((a, b) => count(b.createdAt) - count(a.createdAt)).slice(0, 8)
        .map((job) => ({ kind: String(job.kind).slice(0, 20), state: job.state, code: job.code ? String(job.code).slice(0, 60) : null, createdAt: count(job.createdAt) })),
    });
  } catch { return lastGemini; } // a slow answer does not take it off the board
}
handlers["desktops"] = async () => {
  const [result, deepseek, profiles, supervisor, health, codexMonitor, claudeMonitor, gemini] = await Promise.all([
    cli("doctor"),
    local("runtime/deepseek/connection.json", "/health").catch(() => null),
    cli("compat", "list"),
    supervisorStatus(),
    latestHealth(),
    optionalJson("runtime/codex-mcp/monitor-status.json"),
    optionalJson("runtime/claude-attach/status.json"),
    geminiStatus(),
  ]);
  const certifications = Object.fromEntries(await Promise.all(Object.entries(result.apps)
    .map(async ([name, row]) => [name, await certification(row.profileId)])));
  // What the interface check found for each running build, so the card can say so.
  const fetches = (await optionalJson("runtime/candidates/console-watch.json"))?.fetches ?? {};
  const interfaceChecks = Object.fromEntries(Object.entries(result.apps).map(([name, row]) => {
    const found = fetches[name + ":" + (row?.runningBuild?.hashes?.asarSha256 ?? "").slice(0, 16)]?.fallback;
    return [name, found?.interfaces ? { status: found.status ?? null, sends: found.sends === true, error: found.error ?? null } : null];
  }));
  lastSnapshot = {
    apps: result.apps,
    interfaceChecks,
    monitors: {codex: monitorRow(codexMonitor), claude: monitorRow(claudeMonitor)},
    certifications,
    supervisor,
    health,
    checkedAt: new Date().toISOString(),
    unverifiedWorkerApps: result.workers.filter(worker => worker.alive === null).map(worker => worker.app),
    workers: result.workers.filter(worker => worker.alive === true).map(worker => ({
      app:worker.app, pid:worker.pid, threadId:worker.threadId, revision:worker.clientRevision
    })),
    installedRevision: createHash('sha256').update(Buffer.concat(await Promise.all(
      ['peer-client.mjs','peer-catalog.mjs','peer-call.mjs','delegations.mjs'].map(file => fs.readFile(path.join(root,'src/mcp',file)))
    ))).digest('hex').slice(0,16),
    deepseek: !!deepseek?.ok,
    gemini,
    profiles: profiles.profiles
      .filter((p) => !p.revoked)
      .map((p) => ({ id: p.id, app: p.app, version: p.version, capabilities: p.capabilities })),
  };
  return lastSnapshot;
};
handlers["relay"] = relayStatus;
handlers["relay-exposure"] = relayExposure;
handlers["relay-rename"] = relayRename;
handlers["message-detail"] = messageDetail;
// Names, first lines and icons for the hive board. All read-only and cached: session titles
// come from each app's native thread list through the router (titles.cjs), a message's first line from
// the router's record, and icons from the installed applications on this machine.
const titles = require("./titles.cjs").chatTitles({ file: path.join(root, "runtime/console/titles.json"),
  post: (route, body, timeoutMs) => localPost("runtime/router/connection.json", route, body, timeoutMs),
  nodes: async () => (await local("runtime/router/connection.json", "/v1/relay/nodes", 10000)).nodes });
// Chats that wait for their person (a question or an approval), read from the same native
// thread lists. The owner answers them through handlers["answers"].
const WAITING_APPS = ["codex", "claude", "antigravity", "deepseek"];
let waiting = { at: 0, value: [], loading: null };
const waitingRow = (app, thread) => {
  const a = thread?.awaiting;
  if (typeof thread?.id !== "string" || !a || !["input", "approval"].includes(a.kind)) return null;
  const text = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
  const options = Array.isArray(a.options) ? a.options.map((item) => text(item, 80)).filter(Boolean).slice(0, 8) : [];
  return { app, threadId: thread.id, title: text(thread.title, 120) ?? null, updatedAt: thread.updatedAt ?? null,
    ...(typeof thread.linkId === "string" && SERVER_SESSION.test(thread.linkId) ? { linkId: thread.linkId } : {}),
    awaiting: { kind: a.kind, question: text(a.question, 300), options: options.length ? options : undefined, tool: text(a.tool, 80), detail: text(a.title, 300), prompt: text(a.prompt, 80) } };
};
async function loadWaiting() {
  const value = [];
  await Promise.all(WAITING_APPS.map(async (app) => {
    try {
      const list = await localPost("runtime/router/connection.json", "/v1/native", { app, route: "/v1/threads?limit=50&kind=all" }, 20000);
      const seen = new Set();
      for (const thread of [...(list.pinnedThreads ?? []), ...(list.threads ?? [])]) {
        const row = !seen.has(thread?.id) && waitingRow(app, thread);
        if (row) { seen.add(row.threadId); value.push(row); }
      }
    } catch {}
  }));
  waiting = { at: Date.now(), value, loading: null };
  return value;
}
// Other machines' chats that wait for their person, from the state slots they send this computer's
// software controller (src/relay/controller-watch.mjs). A machine lists them only for a controller
// it gives watch or owner (relay access set); at peer its state carries none.
let watch = null, watchStarting = null;
function remoteWatch() {
  if (watch) return Promise.resolve(watch);
  if (controllerState().state !== "ready") return Promise.resolve(null);
  watchStarting ??= import(pathToFileURL(path.join(root, "src/relay/controller-watch.mjs")).href)
    .then(({ ControllerWatch }) => new ControllerWatch({ directory: path.join(root, relayDir), log: (entry) => logLine("watch", JSON.stringify(entry)) }).start())
    .then((started) => (watch = started))
    .catch((error) => { logLine("watch start failed", error.message); watchStarting = null; return null; });
  return watchStarting;
}
// A remote state's addresses are that machine's own chats: only app and thread are kept.
const remoteText = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
const remoteAddress = (value) => (value && typeof value === "object" ? { app: remoteText(value.app, 40), threadId: remoteText(value.threadId, 160) } : null);
async function remoteWaiting() {
  const current = await remoteWatch();
  if (!current) return [];
  const self = (await optionalJson(path.join(relayDir, "identity.json")))?.public?.nodeId ?? null;
  return remoteRows(current.states(), self);
}
// Rows for the waiting list from other machines' states (ControllerWatch.states()).
// A decision between chats is for the chat it asks: a session that starts subtasks is often their
// decider and reviewer. It reaches the owner's list only once it has gone unanswered this long.
// One older than a week is dropped from the list: the chat that asked has long moved on.
const STALE_DECISION_MS = 30 * 60 * 1000, OLD_DECISION_MS = 7 * 86400000;
const staleDecision = (askedAt, now) => { const age = now - Date.parse(askedAt); return age >= STALE_DECISION_MS && age <= OLD_DECISION_MS; };
function decisionRow(d, where, stateAt) {
  return { item: "decision", node: where, stateAt, id: d.id.slice(0, 80), from: remoteAddress(d.from), to: remoteAddress(d.to), askedAt: remoteText(d.askedAt, 40),
    protected: d.protected === true, question: d.protected ? null : remoteText(d.question, 300),
    options: d.protected || !Array.isArray(d.options) ? [] : d.options.map((o) => remoteText(o, 80)).filter(Boolean).slice(0, 8) };
}
// This machine's own decisions between chats, by the same rule as other machines' (shown only).
async function localDecisions(now = Date.now()) {
  try {
    const [{ decisions = [] }, identity] = await Promise.all([localPost("runtime/router/connection.json", "/v1/decisions", { status: "pending" }, 10000),
      optionalJson(path.join(relayDir, "identity.json"))]);
    const self = identity?.public ?? {};
    const where = { id: typeof self.nodeId === "string" ? self.nodeId : null, name: lastRelay?.self?.name ?? (typeof self.name === "string" ? self.name.slice(0, 64) : null) ?? "本机" };
    return decisions.filter((d) => d && typeof d.id === "string" && staleDecision(d.createdAt, now)).slice(0, 20)
      .map((d) => decisionRow({ ...d, askedAt: d.createdAt }, where, null));
  } catch { return []; }
}
function remoteRows(states, self, now = Date.now()) {
  const rows = [];
  for (const node of states) {
    const state = node.state;
    if (node.nodeId === self || !state || !["watch", "owner"].includes(state.access)) continue;
    const where = { id: node.nodeId, name: typeof node.name === "string" ? node.name.slice(0, 64) : null };
    // Shown only: a decision is answered by the chat it asks, a message is checked on its machine.
    for (const d of Array.isArray(state.decisions) ? state.decisions.slice(0, 20) : []) {
      if (!d || typeof d.id !== "string" || !staleDecision(d.askedAt, now)) continue;
      rows.push(decisionRow(d, where, node.at));
    }
    for (const m of Array.isArray(state.queue?.attention) ? state.queue.attention.slice(0, 20) : []) {
      if (!m || typeof m.id !== "string") continue;
      rows.push({ item: "check", node: where, stateAt: node.at, id: m.id.slice(0, 80), stage: remoteText(m.stage, 40), from: remoteAddress(m.from), to: remoteAddress(m.to),
        at: remoteText(m.at, 40), error: remoteText(m.error, 200) });
    }
    for (const item of Array.isArray(state.waiting) ? state.waiting : []) {
      if (!item || typeof item !== "object" || typeof item.app !== "string") continue;
      const row = waitingRow(item.app, { id: item.threadId, title: item.protected ? null : item.title, updatedAt: item.at,
        awaiting: { kind: item.kind, question: item.question, options: item.options, tool: item.tool, title: item.detail, prompt: item.prompt } });
      if (row) rows.push({ ...row, node: { id: node.nodeId, name: typeof node.name === "string" ? node.name.slice(0, 64) : null }, stateAt: node.at });
    }
  }
  return rows;
}
const answers = require("./answers.cjs").createAnswers({
  router: (route, body, timeoutMs) => localPost("runtime/router/connection.json", route, body, timeoutMs),
  onAnswered: ({ app, threadId, node }) => { if (!node) waiting = { ...waiting, at: 0, value: waiting.value.filter((row) => row.app !== app || row.threadId !== threadId) }; } });
handlers["answers"] = (action, input) => answers.call(action, input);
// Opens the chat in its own app, which comes to the front. The address is built here from a checked
// ID, never taken from a page. Claude sends claude://code/<session> with no other parameter to its
// entry window when that is on, and otherwise only focuses. Its needs-input link looks the session up
// in Claude's own needs-input list and opens the first one there when it is missing (a turn ending on
// a question with buttons is not in that list). With source=url_external the plain session link
// resolves the session's own route and shows it in the main window.
// But Claude reads the id in that link as a server session id and looks up the local chat for it;
// a local id is not found there and lands on an empty viewer. A chat with a server id (linkId, from
// Claude's own session list) is opened by that id; one without keeps its local id.
const SERVER_SESSION = /^session_\w{6,120}$/;
const SESSION_LINKS = {
  codex: (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) && "codex://threads/" + id,
  claude: (id, linkId) => /^local_[A-Za-z0-9-]{1,64}$/.test(id) &&
    "claude://code/" + (typeof linkId === "string" && SERVER_SESSION.test(linkId) ? linkId : id) + "?source=url_external",
};
// explorer.exe does not hand an app protocol to its app: it opened a Documents window instead.
// url.dll's FileProtocolHandler is ShellExecute, which does.
function linkCommand(url, platform = process.platform) {
  return platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] : platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
}
async function openSession(app, threadId, indexed = false) {
  // Only the host can supply a server id. A remote row must never open a local chat.
  if (indexed && !await sessionIndex.authorizeOpen(app, threadId)) throw Error("Unsupported chat link");
  const linkId = indexed ? sessionIndex.linkId(threadId) :
    waiting.value?.find((row) => row.app === app && row.threadId === threadId)?.linkId;
  const url = typeof threadId === "string" && Object.hasOwn(SESSION_LINKS, app) && SESSION_LINKS[app](threadId, linkId);
  if (!url) throw Error("Unsupported chat link");
  const [command, args] = linkCommand(url);
  await new Promise((resolve, reject) => execFile(command, args, { windowsHide: true, timeout: 10000 },
    error => error ? reject(Error("Could not open chat link")) : resolve()));
  return { opened: true };
}
// "titles" (default): names for the board, keyed [node|]app|chat. "waiting": chats that wait for their person.
// "open": show one chat in its app. One method keeps the console shells' method lists unchanged.
handlers["threads"] = async (what, app, threadId) => {
  if (what === "open-indexed") return openSession(app, threadId, true);
  if (what === "open") return openSession(app, threadId);
  if (what === "waiting") {
    const remote = remoteWaiting().catch(() => []), decisions = localDecisions();
    if (Date.now() - waiting.at >= 15 * 1000) waiting.loading ??= loadWaiting();
    const local = waiting.loading ?? waiting.value;
    return [...await local, ...await decisions, ...await remote];
  }
  return titles(app); // "titles": the second argument lists chats on the board without one
};
const previewCache = new Map();
const firstLine = (text) => (String(text ?? "").split(/\r?\n/).map((line) => line.replace(/^[\s#>*\-]+/, "").trim()).find(Boolean) ?? "").slice(0, 100);
handlers["previews"] = async (ids) => {
  if (!Array.isArray(ids)) throw Error("Invalid message IDs");
  const wanted = [...new Set(ids.filter((id) => typeof id === "string" && /^[\w:.-]{1,160}$/.test(id)))].slice(0, 60);
  const missing = wanted.filter((id) => !previewCache.has(id));
  for (let i = 0; i < missing.length; i += 4) await Promise.all(missing.slice(i, i + 4).map(async (id) => {
    try { const record = await localPost("runtime/router/connection.json", "/v1/message", { id }, 10000); previewCache.set(id, firstLine(record.message?.text)); } catch {}
  }));
  while (previewCache.size > 3000) previewCache.delete(previewCache.keys().next().value);
  return Object.fromEntries(wanted.map((id) => [id, previewCache.get(id) ?? ""]));
};
// An .ico keeps its large sizes as embedded PNGs: take the largest one.
function pngFromIco(buffer) {
  if (buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) return null;
  let best = null;
  for (let i = 0, count = buffer.readUInt16LE(4); i < count && 6 + i * 16 + 16 <= buffer.length; i++) {
    const at = 6 + i * 16, width = buffer[at] || 256, size = buffer.readUInt32LE(at + 8), offset = buffer.readUInt32LE(at + 12);
    if (offset + size > buffer.length || buffer.readUInt32BE(offset) !== 0x89504e47) continue;
    if (!best || width > best.width) best = { width, offset, size };
  }
  return best ? buffer.subarray(best.offset, best.offset + best.size) : null;
}
async function iconData(file, ico = false) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
    const bytes = await fs.readFile(file), png = ico ? pngFromIco(bytes) : bytes;
    return png && png.readUInt32BE(0) === 0x89504e47 ? "data:image/png;base64," + png.toString("base64") : null;
  } catch { return null; }
}
async function packageRoot(executable) {
  for (let dir = path.dirname(executable), i = 0; i < 3; i++, dir = path.dirname(dir))
    if (await fs.stat(path.join(dir, "AppxManifest.xml")).then(() => true, () => false)) return dir;
  return null;
}
// Gemini keeps each version in its own folder: the newest one that has the picture.
async function geminiIcon(localAppData) {
  const base = path.join(localAppData, "Google", "Gemini");
  const versions = (await fs.readdir(base).catch(() => [])).filter((name) => /^app-\d/.test(name)).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const name of versions) {
    const src = await iconData(path.join(base, name, "resources", "app.asar.unpacked", "assets", "icon.png"));
    if (src) return { src };
  }
  return null;
}
let iconCache = { key: "", value: null };
handlers["icons"] = async () => {
  const apps = (await config()).apps ?? {}, localAppData = process.env.LOCALAPPDATA || path.join(require("node:os").homedir(), "AppData", "Local");
  const key = JSON.stringify([apps.claude?.executable, apps.codex?.executable, apps.deepseek?.executable, localAppData]);
  if (iconCache.key === key && iconCache.value) return iconCache.value;
  const logo = (variant) => "assets/Square44x44Logo.targetsize-256_altform-" + variant + ".png";
  const [claudeRoot, codexRoot] = await Promise.all([apps.claude?.executable, apps.codex?.executable].map((exe) => (typeof exe === "string" ? packageRoot(exe) : null)));
  const value = {
    // tile: the picture sits on its own square; the console keys the square out.
    claude: claudeRoot ? { src: await iconData(path.join(claudeRoot, logo("unplated"))), tile: true } : null,
    codex: codexRoot ? { dark: await iconData(path.join(codexRoot, logo("unplated"))), light: await iconData(path.join(codexRoot, logo("lightunplated"))) } : null,
    deepseek: typeof apps.deepseek?.executable === "string" ? { src: await iconData(path.join(path.dirname(apps.deepseek.executable), "resources", "icon.png")), tile: true } : null,
    antigravity: { src: await iconData(path.join(localAppData, "Programs", "antigravity", "resources", "app.asar.unpacked", "icon.ico"), true) },
    gemini: await geminiIcon(localAppData),
  };
  // Local overrides, machine state and never committed: runtime/console/icons/<app>.png, or
  // <app>-dark.png / <app>-light.png for the two themes. They win over the installed app's own.
  const overrides = path.join(root, "runtime", "console", "icons");
  for (const app of ["claude", "codex", "deepseek", "antigravity", "gemini"]) {
    const [src, dark, light] = await Promise.all(["", "-dark", "-light"].map((suffix) => iconData(path.join(overrides, app + suffix + ".png"))));
    if (src || dark || light) value[app] = { ...(src ? { src } : {}), ...(dark ? { dark } : {}), ...(light ? { light } : {}), override: true };
  }
  iconCache = { key, value };
  return value;
};
handlers["update"] = (action, desktop) => update(action, desktop);
handlers["certify"] = async (app)=>{
  checkedApp(app);
  beginMaintenance("验收桌面能力（最长约 17 分钟）");
  try {
    if(!await confirm("运行桌面能力验收？","会在隔离目录自动创建一次性 Codex 和 Claude 测试会话，检查消息回执、权限、MCP 重载与会话归档能力，并在结束后自动归档测试会话。"))return "";
    const result=await runCertification(app,await config());
    const summary=result.packages[app].capabilities.join(" · ");
    const manualApps=Object.entries(result.cleanup??{}).filter(([,c])=>c?.manualCleanupRequired).map(([name,c])=>name+"("+(c.threadIds?.length??0)+")");
    const cleanupNote=manualApps.length?"注意："+manualApps.join("、")+" 的测试会话未自动归档（未验证 archive 能力或归档跳过），请手动清理。":"本次创建的测试会话已自动归档。";
    await cli("compat","import",result.package);
    await switchNowOrLater(app,result.profileId);
    return "已验证并导入 "+result.profileId+"（"+summary+"），空闲时生效。"+cleanupNote+"报告 "+result.report;
  } finally {updating=null;}
};
// MCP + skill setup. Every config write happens in scripts/install/setup-apps.py, run
// here in the main process: "plan" previews exact diffs, "apply" writes them (with
// backups) only if the plan still matches the previewed planId.
handlers["setup"] = async (action, planId) => {
  const settings = await config();
  const setup = (...args) => run(settings.python || "python",
    [path.join(root, "scripts/install/setup-apps.py"), ...args, ...(settings.node ? ["--node", settings.node] : [])]);
  if (action === "plan") return setup("plan");
  if (action === "apply") {
    if (typeof planId !== "string" || !/^[0-9a-f]{16}$/.test(planId)) throw Error("Invalid plan ID");
    beginMaintenance("安装/更新 MCP 配置与 skill");
    try { return await setup("apply", "--plan-id", planId); }
    finally { updating = null; }
  }
  if (action === "reload-codex") {
    beginMaintenance("重新加载 Codex MCP");
    try { return await cli("compat", "refresh-mcp", "--app", "codex"); }
    finally { updating = null; }
  }
  throw Error("Unknown setup action");
};
handlers["canary-watch"] = async (enabled)=>{
  const prefs=await watchSettings();
  if(enabled!==undefined){
    if(typeof enabled!=="boolean")throw Error("Invalid automatic validation setting");
    beginMaintenance("设置自动验收");
    try {
      if(enabled){
        if(!await confirm("自动验收未知构建？","控制台运行期间，每组新构建会自动创建一对专用测试会话并检查回执。"))return prefs;
      }
      prefs.enabled=enabled;
      delete prefs.threads;
      const {atomicJson}=await compatModule("compatibility.mjs");
      atomicJson(watchFile,prefs);
    } finally {updating=null;}
  }
  return prefs;
};
async function trayStatus() {
  const {messages}=await queueWithReviews();
  const apps=Object.entries(lastSnapshot?.apps??{}).map(([app,row])=>({app,phase:row.phase,
    monitor:lastSnapshot.monitors?.[app]?.state??null,health:lastSnapshot.health?.[app]?.status??null,
    healthAt:lastSnapshot.health?.[app]?.checkedAt??null,bridgeService:row.contract?!!row.service?.ok:undefined,
    running:row.contract?undefined:!!(row.runningBuild?.pid||lastSnapshot.supervisor?.apps?.[app]?.pid)}));
  if(lastSnapshot)apps.push({app:"deepseek",service:lastSnapshot.deepseek===true,desktop:!!lastSnapshot.supervisor?.apps?.deepseek?.pid});
  const relay=lastRelay&&lastRelay.phase!=="not_initialized"?{phase:lastRelay.phase,online:lastRelay.online,total:lastRelay.nodes.length}:null;
  return {label:I18n.tr("路由在线"),apps,relay,pending:messages.filter(m=>relayView.PENDING_STAGES.includes(m.stage)).length,
    read:messages.filter(m=>["acknowledged","replied"].includes(m.stage)).length,
    issues:messages.filter(m=>["unknown","failed","interrupted"].includes(m.stage)&&!m.review).length};
}
// The page chooses the language; it is kept so that notifications before the next start speak it too.
const languageFile = path.join(root, "runtime/console/language.json");
try { I18n.set(JSON.parse(require("node:fs").readFileSync(languageFile, "utf8")).language); } catch {}
// These answers carry texts written here; the rest (queue, titles, previews, answers) is the owner's content.
for (const name of ["update", "certify", "setup", "canary-watch", "maintenance", "desktops", "relay", "relay-exposure", "relay-rename", "delete-message", "review-message"]) {
  const handler = handlers[name];
  handlers[name] = async (...args) => {
    try { return I18n.deep(await handler(...args)); } catch (error) { throw Object.assign(Error(I18n.text(error.message)), { code: error.code }); }
  };
}
handlers["language"] = async (value) => {
  if (value !== undefined && value !== I18n.language) {
    I18n.set(value);
    await fs.mkdir(path.dirname(languageFile), { recursive: true });
    await fs.writeFile(languageFile, JSON.stringify({ language: value }) + "\n");
  }
  return I18n.language;
};
function startWatch() {
  const watchTick=()=>{
    checkUnknown().catch(e=>logLine("Automatic compatibility check:",e.message));
    checkDeepseek().catch(e=>logLine("DeepSeek self-test:",e.message));
    checkStalled().catch(e=>logLine("Stalled delivery check:",e.message));
    relayStatus().catch(e=>logLine("Relay status:",e.message));
  };
  setInterval(watchTick,60000).unref();
  void watchTick();
}
module.exports = { root, attach, handlers, trayStatus, startWatch, logLine, SESSION_LINKS, linkCommand, remoteRows };
