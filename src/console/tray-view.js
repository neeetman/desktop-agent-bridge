// Tray panel view. The shell supplies window.trayBridge: { action(name), onStatus(update) }.
const NAMES = { codex: "Codex", claude: "Claude", deepseek: "DeepSeek", antigravity: "Antigravity" };
// Short per-app line for the tray: the full diagnosis lives in the console overview.
// Health samples older than 15 minutes are history (probes run only on bridge_health).
const fresh = (at) => !!at && Date.now() - new Date(at).getTime() < 15 * 60 * 1000;
const RELAY = { not_enrolled: ["idle", tr("等待入网")], link_stopped: ["bad", tr("链路未运行")], link_starting: ["warn", tr("链路启动中")], offline: ["warn", tr("中继离线")], connected: ["remote", tr("已连接")] };
function summary(row) {
  if (row.service !== undefined) return !row.service ? ["bad", tr("服务离线")] : row.desktop ? ["ok", tr("服务在线")] : ["idle", tr("服务在线 · 桌面未打开")];
  if (row.running === false) return ["idle", tr("未运行")];
  if (row.phase === "blocked") return ["bad", tr("未知构建")];
  if (row.phase === "not_installed") return ["idle", tr("未安装")];
  if (row.phase === "contract_mismatch") return ["bad", tr("接口契约不符")];
  if (row.phase === "app_not_running") return ["idle", tr("未运行")];
  if (row.bridgeService === false) return ["warn", tr("桥接服务未就绪")];
  if (row.bridgeService === true && row.phase === "ready") return ["ok", tr("已连接")];
  if (["incompatible", "attachment_error"].includes(row.monitor)) return ["warn", tr("已匹配 · 未附着")];
  if (["waiting_for_native_callback", "awaiting_native_callback"].includes(row.monitor)) return ["warn", tr("等待附着重试")];
  if (row.monitor === "attaching") return ["info", tr("正在附着")];
  if (fresh(row.healthAt) && row.health === "unhealthy") return ["bad", tr("探测失败")];
  if (fresh(row.healthAt) && row.health === "degraded") return ["warn", tr("健康降级")];
  if (["attached", "ready"].includes(row.phase) || row.monitor === "installed") return ["ok", tr("已附着")];
  if (row.phase === "selected") return ["warn", tr("已匹配 · 未附着")];
  return ["idle", tr("未附着")];
}
window.addEventListener("DOMContentLoaded", () => {
  const material = new URLSearchParams(location.search).get("material");
  if (material) document.documentElement.dataset.material = material;
  window.addEventListener("storage", (event) => { if (event.key === "language") location.reload(); });
  const shell = window.trayBridge;
  if (!shell) return;
  for (const id of ["open", "quit"])
    document.getElementById(id).onclick = () => shell.action(id);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") shell.action("hide");
  });
  shell.onStatus((status) => {
    for (const id of ["pending", "read", "issues", "label"])
      document.getElementById(id).textContent = status[id] ?? "—";
    document.getElementById("label").classList.toggle("off", !status.apps && status.pending === undefined);
    document.getElementById("issues").classList.toggle("hot", status.issues > 0);
    const list = document.getElementById("apps");
    list.replaceChildren(...(status.apps ?? []).map((row) => {
      const [tone, text] = summary(row), item = document.createElement("li");
      item.className = tone;
      item.append(document.createElement("i"));
      const name = document.createElement("span"), note = document.createElement("small");
      name.textContent = NAMES[row.app] ?? row.app;
      note.textContent = text;
      item.append(name, note);
      return item;
    }));
    // Multi-machine line, shown once this machine has a relay identity.
    const relay = document.getElementById("relay"), r = status.relay;
    relay.hidden = !r;
    if (r) {
      const [tone, text] = RELAY[r.phase] ?? ["idle", r.phase];
      const item = document.createElement("li"), name = document.createElement("span"), note = document.createElement("small");
      item.className = tone;
      name.textContent = tr("多机中继");
      note.textContent = r.phase === "connected" ? tr("{0} / {1} 台在线", r.online, r.total) : text;
      item.append(document.createElement("i"), name, note);
      relay.replaceChildren(item);
    }
  });
});
