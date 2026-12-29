"use strict";
const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/* ---------- Static vocabulary ---------- */
const icons = {
  overview: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>',
  messages: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8m-8 3h5"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 13 9 5 9-5"/>',
  pulse: '<path d="M3 12h4l2-6 4 12 2-6h6"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  alert: '<path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4m0 3v.5"/>',
  minus: '<circle cx="12" cy="12" r="8"/><path d="M8 12h8"/>',
  plug: '<path d="M9 3v5m6-5v5"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
  mesh: '<circle cx="5" cy="12" r="2.2"/><circle cx="19" cy="5.5" r="2.2"/><circle cx="19" cy="18.5" r="2.2"/><path d="M7.2 12h4.3M11.5 12c2.5 0 2.5-6.5 5.3-6.5M11.5 12c2.5 0 2.5 6.5 5.3 6.5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
};
const icon = (name) =>
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + "</svg>";
document.querySelectorAll("i[data-icon]").forEach((i) => (i.innerHTML = icon(i.dataset.icon)));

// Known apps. Anything else reported by the bridge is shown with a neutral style.
const APP_META = {
  codex: { name: "Codex", mono: "Cx", hue: "#3f6f63", kind: "desktop" },
  claude: { name: "Claude", mono: "Cl", hue: "#c2683f", kind: "desktop" },
  deepseek: { name: "DeepSeek", sub: "Harness", mono: "Ds", hue: "#4361c9", kind: "service" },
  antigravity: { name: "Antigravity", mono: "Ag", hue: "#7c4ad6", kind: "desktop" },
  gemini: { name: "Gemini", mono: "Ge", hue: "#3b78d8", kind: "tool" },
  bridge: { name: "Bridge", mono: "Br", hue: "#64748b", kind: "internal" },
};
const ORDER = ["codex", "claude", "deepseek", "antigravity"];
const meta = (id) => APP_META[id] ?? { name: id.charAt(0).toUpperCase() + id.slice(1), mono: id.slice(0, 2), hue: "#6b7280", kind: "desktop" };
const appName = (id) => meta(id).name;

const CAPS = [
  ["read", tr("读取")], ["send", tr("发送")], ["create", tr("创建会话")], ["permissions", tr("权限切换")], ["fullAccess", tr("完全访问")], ["mcp", "MCP"], ["archive", tr("归档")], ["answer", tr("作答")],
];
const CODEX_ONLY = ["permissions", "fullAccess"];
const capLabel = (name) => CAPS.find(([key]) => key === name)?.[1] ?? name;
const CHECK_STATUS = { passed: tr("已通过"), deferred: tr("已推迟"), unsupported: tr("不支持"), failed: tr("未通过") };
const CHECK_VERB = { deferred: tr("推迟了"), unsupported: tr("判定不支持"), failed: tr("未通过") };
// Probes run only when a session calls bridge_health; older samples are history, not current state.
const STALE_MS = 15 * 60 * 1000;
const fresh = (h) => !!h?.checkedAt && Date.now() - new Date(h.checkedAt).getTime() < STALE_MS;
const healthStep = (h) => (!h || !fresh(h) ? "off" : h.status === "healthy" ? "done" : h.status === "unhealthy" ? "fail" : "wait");
const REASONS = [
  [/protected desktop chat/i, tr("存在受保护会话，全局 MCP 重载测试被跳过")],
  [/requires Connect/i, tr("需要在 Claude 界面中手动连接 desktop-bridge 服务器")],
  [/busy|not idle/i, tr("有会话正在运行，重载测试被推迟")],
  [/managed Codex chat/i, tr("该能力只适用于桥接托管的 Codex 会话")],
];
const reasonZh = (reason) => {
  if (!reason) return "";
  const hit = REASONS.find(([pattern]) => pattern.test(reason));
  return hit ? hit[1] : reason.replace(/^DEFERRED:\s*/, "");
};
// The router words these itself; other errors come from an app and are shown as they are.
// The first form is what machines on an older bridge still send.
const deliveryReason = (reason) => {
  if (reason === "Native acceptance could not be confirmed after restart") return tr("目标应用没有确认收到这条消息");
  const [, kind, cause] = /^Delivery (not confirmed|failed): ([\s\S]+)$/.exec(reason ?? "") ?? [];
  if (!kind) return reason ?? "";
  const why = cause === "the router restarted during delivery" ? tr("投递途中路由重启") : cause;
  return kind === "failed" ? tr("投递失败：{0}", why) : tr("目标应用没有确认收到这条消息：{0}", why);
};
const CODES = {
  CAPABILITY_UNSUPPORTED: tr("当前适配包没有验证这项能力"),
  BUILD_UNSUPPORTED: tr("没有与正在运行的桌面字节匹配的已验证适配包"),
  CODEX_WINDOW_CLOSED: tr("Codex 窗口已关闭（只在托盘运行），读取会话暂停；投递消息时会自动打开窗口"),
  IDENTITY_MISMATCH: tr("运行中的桌面与适配包身份不一致，桌面可能刚刚更新"),
  CONTRACT_MISMATCH: tr("原生接口与适配包契约不符"),
  REFRESH_DEFERRED_BUSY: tr("桌面正忙，附着推迟到空闲时"),
  ADAPTER_STALE: tr("附着中的适配包已过期，需要重新获取适配包或重启桌面"),
  ATTACHMENT_ERROR: tr("附着过程出错"),
  ENOENT: tr("原生管道不存在，桌面可能未运行或尚未附着"),
  ECONNREFUSED: tr("后端服务拒绝连接"),
  TIMEOUT: tr("探测超时"),
  // Cross-machine delivery (docs/multi-node-relay.md §8–10)
  RECIPIENT_NOT_EXPOSED: tr("对方机器没有共享这个会话（受保护、那边限制了共享、版本较旧），或会话不存在，消息被拒收"),
  RELAY_NOT_CONFIGURED: tr("这台机器还没有加入多机线路"),
  UNKNOWN_NODE: tr("名册里没有这个节点"),
  NATIVE_CHANNEL_AVAILABLE: tr("同一应用可以直接用原生会话消息送达，不经过中继"),
  NODE_NO_ANSWER: tr("对方节点没有及时回应（离线，或没有向本机共享任何会话）"),
  BAD_ADDRESS: tr("对方节点认为收件地址无效"),
  BAD_MESSAGE: tr("对方节点认为消息内容无效"),
  REMOTE_KIND_UNSUPPORTED: tr("这种消息类型暂时不能跨机发送"),
  REMOTE_TASK_UNSUPPORTED: tr("暂不支持在另一台机器上创建会话"),
  THREAD_NOT_EXPOSED: tr("对方节点没有允许读取这个会话（或会话不存在）"),
};
const SERVICES = {
  router: tr("消息路由"), codex: tr("Codex 后端"), "codex-mcp": tr("Codex MCP 附着"), claude: tr("Claude 后端"),
  "claude-relay": tr("Claude 中继"), "claude-attach": tr("Claude 附着"), deepseek: tr("DeepSeek 后端"), antigravity: tr("Antigravity 后端"),
  "relay-link": tr("多机中继链路"),
};
const SERVICE_STATES = {
  healthy: [tr("运行正常"), "ok"], starting: [tr("启动中"), "info"], recovering: [tr("恢复中"), "info"], waiting: [tr("等待"), "idle"], waiting_for_native: [tr("等待桌面"), "idle"],
  incompatible: [tr("版本不兼容"), "warn"], attachment_error: [tr("附着失败"), "bad"], awaiting_native_callback: [tr("等待附着重试"), "warn"],
  waiting_for_native_callback: [tr("等待附着重试"), "warn"], closed_by_user: [tr("用户已关闭"), "idle"], running: [tr("运行中"), "ok"],
  stopping: [tr("停止中"), "info"], port_busy: [tr("端口被占用"), "warn"], not_joined: [tr("未入网"), "idle"], app_closed: [tr("应用未打开"), "idle"],
};
// The desktop app a service attaches to or serves. While that app is closed the service has nothing to do.
const SERVICE_APP = { codex: "codex", "codex-mcp": "codex", claude: "claude", "claude-attach": "claude", deepseek: "deepseek", antigravity: "antigravity" };
const WAITS_FOR_APP = ["waiting", "waiting_for_native", "incompatible", "attachment_error", "awaiting_native_callback", "waiting_for_native_callback"];
const STEP_NAMES = { service_http: tr("服务 HTTP"), native_threads: tr("原生会话查询") };
const stages = {
  queued: tr("已入队"), waiting_for_adapter: tr("等待版本适配"), waiting_for_contract: tr("接口验证待恢复"), waiting_for_connection: tr("等待连接恢复"),
  dispatching: tr("投递中"), delivered: tr("已投递"), acknowledged: tr("已读"), replied: tr("已回复"), unknown: tr("结果未知"), failed: tr("失败"),
  expired: tr("已过期"), interrupted: tr("已中断"), completed: tr("已完成"), awaiting_ack: tr("等待确认"),
  relayed: tr("已交给中继"), accepted: tr("对方已接收"),
};
const kinds = { message: tr("消息"), reply: tr("回复"), health: tr("健康通知"), decision_answer: tr("决策答复"), decision_request: tr("决策请求") };
const PENDING = ["queued", "waiting_for_adapter", "waiting_for_contract", "waiting_for_connection", "dispatching", "awaiting_ack", "relayed", "accepted"];
const FILTERS = [["", tr("全部")], ["pending", tr("待处理")], ["delivered", tr("已投递")], ["read", tr("已读 / 已回复")], ["issue", tr("需检查")], ["reviewed", tr("已复核")]];
const PAGES = {
  workbench: [tr("工作台"), tr("客户端内存、近期会话与本机用量")],
  messages: [tr("消息台账"), tr("全部投递记录：筛选、复核记录与删除")],
  relay: [tr("多机"), tr("经公网中继连接的其他机器与会话共享")],
  compat: [tr("适配"), tr("桌面构建与适配包：从 GitHub 获取或验收")],
  health: [tr("健康"), tr("应用诊断、健康探测与后台服务")],
  setup: [tr("接入"), tr("各应用的 MCP 配置与 desktop-bridge skill")],
  settings: [tr("设置"), tr("外观与启动偏好")],
};

const state = {
  page: "space", rows: [], waiting: [], index: 0, sel: null, detail: null, returnTo: null, scope: null, filter: "", busy: false,
  snapshot: null, queueError: "", adapterError: "", certifyApp: null, maintenance: null,
  setup: null, setupError: "", setupLoading: false,
  relay: null, relayError: "", crossOnly: false, exposureDraft: null, exposureRestrict: false, exposureBase: null,
  // The board: session names, first lines of messages, app icons, and the camera (null = fit all).
  askOpen: new Set(), askView: new Map(), askDraft: new Map(), askDone: new Map(),
  titles: {}, titlesRev: 0, previews: {}, icons: {}, glyphs: {}, cam: null, camView: null, level: "normal", scheme: null,
};
let watching = false;
// Console maintenance (manual or automatic validation, imports, activation) runs one at a time in
// the main process; while any runs, conflicting controls are disabled and the owner is shown.
const locked = () => state.busy || !!state.maintenance;
const NAV_ACTIONS = ["certify", "health"];

/* ---------- Formatting helpers ---------- */
const time = (value) => value
  ? new Date(value).toLocaleString(I18n.locale, { month: I18n.language === "zh" ? "2-digit" : "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  : "—";
function ago(value) {
  if (!value) return "—";
  const seconds = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return tr("刚刚");
  if (seconds < 3600) return tr("{0} 分钟前", Math.round(seconds / 60));
  if (seconds < 86400) return tr("{0} 小时前", Math.round(seconds / 3600));
  return time(value);
}
const badge = (tone, text) => '<span class="badge ' + esc(tone) + '">' + esc(text) + "</span>";
// The app's own mark where the console has it (read from the installed app), its letters otherwise.
const monogram = (id) => { const src = boardIcons()[id];
  return src ? '<span class="monogram mark"><img src="' + esc(src) + '" alt=""></span>' : '<span class="monogram" data-hue="' + esc(meta(id).hue) + '">' + esc(meta(id).mono) + "</span>"; };
const tag = (id) => '<span class="tag" data-hue="' + esc(meta(id).hue) + '">' + esc(appName(id)) + "</span>";
function group(stage) {
  if (["unknown", "failed", "interrupted"].includes(stage)) return "issue";
  if (["acknowledged", "replied"].includes(stage)) return "read";
  if (PENDING.includes(stage)) return "pending";
  return stage;
}
const queueGroup = (row) => (row.review ? "reviewed" : group(row.stage));
const STAGE_TONE = { issue: "bad", pending: "info", read: "ok", delivered: "ok", reviewed: "idle" };
const stageTone = (stage) => (["relayed", "accepted"].includes(stage) ? "remote" : STAGE_TONE[group(stage)] ?? "idle");
const stagePill = (row) => badge(row.review ? "idle" : stageTone(row.stage), row.review ? tr("已复核") : stages[row.stage] ?? row.stage);

/* ---------- Diagnosis: one clear state per app ---------- */
function appIds() {
  const snap = state.snapshot ?? {};
  const ids = new Set([...Object.keys(snap.apps ?? {}), "deepseek", ...Object.keys(snap.supervisor?.apps ?? {})]);
  return [...ids].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
}
// Gemini Desktop makes text, pictures and music for the chats that ask; it has no chats of its own here.
const GEMINI_KINDS = { text: tr("文字"), image: tr("图片"), music: tr("音乐") };
const GEMINI_JOBS = {
  queued: [tr("排队中"), "info"], preparing: [tr("准备中"), "info"], submitting: [tr("提交中"), "info"], submitted: [tr("生成中"), "info"], downloading: [tr("下载中"), "info"], verifying: [tr("校验中"), "info"],
  completed: [tr("已完成"), "ok"], failed: [tr("失败"), "bad"], unknown: [tr("结果未知"), "bad"], cancelled: [tr("已取消"), "idle"],
};
function geminiState() {
  const g = state.snapshot?.gemini;
  if (!g) return { tone: "idle", label: tr("未启用") };
  if (!g.supported) return { tone: "warn", label: tr("版本不支持") };
  if (!g.running) return { tone: "idle", label: tr("未运行") };
  return g.active || g.queued ? { tone: "info", label: tr("{0} 个任务在处理", g.active + g.queued) } : { tone: "ok", label: tr("空闲") };
}
// Whether the desktop app is open here: true, false, or null while nothing has looked yet.
function appRunning(id) {
  const snap = state.snapshot, row = snap?.apps?.[id], sup = snap?.supervisor?.apps?.[id];
  if (probeGated(id)) return !!row.hub;
  if (!row && !sup) return null;
  return !!(row?.runningBuild?.pid || sup?.pid);
}
// Background services as the owner should read them: one that only waits for a closed app is no fault
// and is counted apart. A service that is itself starting over still counts as not normal.
function serviceStates(sup) {
  const rows = Object.entries(sup?.services ?? {}).map(([name, s]) =>
    WAITS_FOR_APP.includes(s.state) && SERVICE_APP[name] && appRunning(SERVICE_APP[name]) === false ? [name, { ...s, state: "app_closed", lastError: null }] : [name, s]);
  const count = (test) => rows.filter(([, s]) => test(s.state)).length;
  const idle = count((x) => x === "app_closed"), healthy = count((x) => x === "healthy"), due = rows.length - idle;
  return { rows, idle, healthy, due, unhealthy: due - healthy, text: tr("{0} / {1} 正常", healthy, due) };
}
function capabilityStates(id) {
  const snap = state.snapshot ?? {}, row = snap.apps?.[id] ?? {}, cert = snap.certifications?.[id];
  const granted = new Set(row.capabilities ?? []), tripped = Object.keys(row.circuits ?? {});
  // Permission switching and full access manage Codex sandbox policy; other apps
  // have their own permission model, so the chips do not apply to them at all.
  const applies = (name) => id === "codex" || !CODEX_ONLY.includes(name) || granted.has(name);
  const names = [...new Set([...CAPS.map(([key]) => key), ...granted, ...Object.keys(cert?.checks ?? {})])].filter(applies);
  return names.map((name) => {
    const check = cert?.checks?.[name];
    if (tripped.includes(name)) return { name, status: "tripped", note: tr("契约不符，已熔断") };
    if (granted.has(name)) return { name, status: "ok", note: tr("已验证") };
    if (check) return { name, status: check.status === "passed" ? "none" : check.status, note: (CHECK_STATUS[check.status] ?? check.status) + (check.reason ? tr("：{0}", reasonZh(check.reason)) : "") };
    return { name, status: "none", note: tr("未验证") };
  });
}
// Apps gated by live contract probes (Antigravity) report `contract` instead of a compatibility profile.
const probeGated = (id) => !!state.snapshot?.apps?.[id]?.contract;
function diagnose(id) {
  const snap = state.snapshot;
  const m = meta(id);
  if (!snap) return { tone: "idle", label: tr("检查中"), steps: [], issue: null };
  if (m.kind === "service" || (!snap.apps?.[id] && id === "deepseek")) return diagnoseService(id, snap);
  if (probeGated(id)) return diagnoseProbe(id, snap);
  const row = snap.apps?.[id] ?? null, sup = snap.supervisor?.apps?.[id], mon = snap.monitors?.[id];
  const health = snap.health?.[id], cert = snap.certifications?.[id];
  const running = !!(row?.runningBuild?.pid || sup?.pid);
  const matched = !!(row && row.phase !== "blocked" && row.profileId);
  const attachedPhase = ["attached", "ready"].includes(row?.phase);
  const monitorBlocked = mon && ["incompatible", "attachment_error"].includes(mon.state);
  const monitorWaiting = mon && ["attaching", "waiting_for_native_callback", "awaiting_native_callback"].includes(mon.state);
  const attached = matched && !monitorBlocked && !monitorWaiting && (attachedPhase || mon?.state === "installed");
  const steps = [
    { label: tr("运行"), s: running ? "done" : sup?.state === "closed_by_user" ? "off" : "fail" },
    { label: tr("匹配适配包"), s: !running ? "off" : matched ? "done" : "fail" },
    { label: tr("附着"), s: !matched ? "off" : attached ? "done" : monitorBlocked ? "fail" : "wait" },
    { label: tr("健康探测"), s: healthStep(health) },
  ];
  const goCertify = { label: tr("重新验收"), kind: "certify", primary: true };
  const probe = { label: tr("检查连接"), kind: "probe" };

  if (!running) {
    const byUser = sup?.state === "closed_by_user" || sup?.closedByUser;
    return { tone: "idle", label: byUser ? tr("已关闭") : tr("未运行"), steps, issue: {
      tone: "idle", title: m.name + (byUser ? " " + tr("已由用户关闭") : " " + tr("没有在运行")),
      lines: [byUser ? tr("监督器不会自动重新打开它。需要投递消息时，请手动打开桌面应用。") : tr("启动桌面应用后，控制台会自动匹配适配包并附着。")] } };
  }
  if (!matched) {
    const code = row?.code ?? "BUILD_UNSUPPORTED";
    return { tone: "bad", label: tr("未知构建"), steps, issue: {
      tone: "bad", title: tr("未知构建：版本 {0} 没有可用的适配包", version(row)), raw: true,
      lines: [esc(CODES[code] ?? row?.error ?? code), "<code>" + esc(code) + "</code>" + (row?.error ? " " + esc(row.error) : "")],
      next: tr("控制台每 30 分钟会从 GitHub 查找这个版本的适配包；GitHub 上没有时，运行验收。"),
      actions: [{ label: tr("从 GitHub 获取"), kind: "fetch" }, { ...goCertify, label: tr("开始验收") }] } };
  }
  if (row?.transition) {
    return { tone: "info", label: tr("切换适配包中"), steps, issue: { tone: "info", title: tr("正在切换到 {0}", row.transition.to ?? tr("新适配包")),
      lines: [tr("阶段：{0}{1}", row.transition.phase === "waitingIdle" ? tr("等待所有会话空闲") : row.transition.phase, row.transition.error ? tr("（{0}）", row.transition.error) : "")] } };
  }
  if (monitorBlocked) {
    const code = mon.code ?? "ATTACHMENT_ERROR";
    if (code === "CAPABILITY_UNSUPPORTED" || /not validated/i.test(mon.error ?? "")) {
      const capName = /^(\w+) is not validated/.exec(mon.error ?? "")?.[1] ?? "mcp";
      const check = cert?.checks?.[capName];
      const granted = (row.capabilities ?? []).map(capLabel).join(" · ");
      const lines = [];
      if (check) lines.push(tr("验收") + " <code>" + esc((cert.runId ?? "").slice(0, 8)) + "</code> " + tr("{0} {1} 检查：{2}。", esc(CHECK_VERB[check.status] ?? check.status), esc(capLabel(capName)), esc(reasonZh(check.reason) || tr("未给出原因"))));
      else lines.push(tr("当前适配包没有包含 {0} 能力。", esc(capLabel(capName))));
      lines.push(tr("已验证的能力（{0}）照常可用；{1} 会话暂时不能调用 desktop-bridge MCP 工具。", esc(granted || tr("无")), esc(m.name)));
      lines.push("<code>" + esc(code) + "</code> " + esc(mon.error ?? ""));
      return { tone: "warn", label: tr("已匹配 · 未附着"), steps, issue: { tone: "warn", raw: true,
        title: tr("MCP 未附着：当前适配包未验证 {0} 能力", capLabel(capName)), lines,
        next: check?.reason && /protected/i.test(check.reason)
          ? tr("让所有 {0} 会话空闲、解除受保护会话后重新运行验收，通过后会在空闲时自动切换。", m.name)
          : tr("满足验收条件后重新运行验收，通过后会在空闲时自动切换。"),
        actions: [goCertify, probe] } };
    }
    return { tone: mon.state === "attachment_error" ? "bad" : "warn", label: mon.state === "attachment_error" ? tr("附着失败") : tr("已匹配 · 未附着"), steps, issue: {
      tone: mon.state === "attachment_error" ? "bad" : "warn", title: tr("附着被阻止：{0}", CODES[code] ?? code),
      lines: ["<code>" + esc(code) + "</code> " + esc(mon.error ?? "")], raw: true,
      next: code === "IDENTITY_MISMATCH" ? tr("桌面可能刚更新。从 GitHub 获取适配包或重新验收。") : tr("空闲时检查连接；仍失败时到「健康」页查看服务状态。"),
      actions: code === "IDENTITY_MISMATCH" ? [goCertify, probe] : [probe, { label: tr("查看健康"), kind: "health" }] } };
  }
  if (monitorWaiting) {
    const waiting = mon.state !== "attaching";
    return { tone: waiting ? "warn" : "info", label: waiting ? tr("等待附着重试") : tr("正在附着"), steps, issue: {
      tone: waiting ? "warn" : "info", title: waiting ? tr("上次 V8 附着未就绪，等待自动重试") : tr("正在通过原生 V8 附着到 {0}", m.name),
      lines: waiting ? [tr("{0}后台监视器会自动退避重试，也可立即检查连接。", mon.error ? mon.error + " " : "")] : [tr("原生 V8 引导附着通常在数秒内完成，无需手动切换会话。")],
      actions: waiting ? [probe] : [] } };
  }
  const circuits = Object.keys(row.circuits ?? {});
  if (circuits.length) {
    return { tone: "warn", label: tr("能力熔断"), steps, issue: { tone: "warn", title: tr("已暂停：{0}", circuits.map(capLabel).join(tr("、"))),
      lines: [tr("运行中发现原生契约与适配包不符，相关能力已自动停用。其他能力不受影响。")], next: tr("重新验收或导入新适配包后恢复。"), actions: [goCertify] } };
  }
  if (!attached) {
    return { tone: "warn", label: tr("已匹配 · 未附着"), steps, issue: { tone: "warn", title: tr("适配包已匹配，附着进程还没有报告就绪"),
      lines: [tr("适配包") + " <code>" + esc(row.profileId) + "</code>"], raw: true, next: tr("检查连接以确认原生接口是否就绪。"), actions: [probe] } };
  }
  if (fresh(health) && !["healthy", "stale"].includes(health.status)) return healthIssue(id, health, steps);
  // Attached through the closest validated adapter: only reads were checked.
  if ((row.capabilities ?? []).length === 1 && row.capabilities[0] === "read") {
    const check = snap.interfaceChecks?.[id];
    const [title, next] = !check?.status
      ? [tr("正在使用只读适配包，还没检查这个版本的接口"), tr("控制台会自动检查运行中的接口，全部可用就开放收发。")]
      : check.sends && check.status !== "failed"
      ? [tr("接口检查已通过，等待切换到可收发"), tr("受保护或正在忙的会话会推迟切换，控制台每 30 分钟重试；重启 {0} 后会直接使用新的适配包。", m.name)]
      : check.sends
      ? [tr("接口检查已通过，但切换失败"), check.error || tr("重启 {0} 后会重新选择适配包。", m.name)]
      : check.status === "failed"
      ? [tr("接口检查没有完成，只开了读取"), check.error || tr("可以现在验收。")]
      : [tr("这个版本缺少部分接口，只开了读取"), tr("控制台每 30 分钟从 GitHub 查找适配包。也可以现在验收。")];
    return { tone: "warn", label: tr("只读附着"), steps, issue: { tone: "warn", title,
      lines: [tr("目前只能读取。发送、创建会话和权限切换暂停。")],
      next, actions: [{ label: tr("从 GitHub 获取"), kind: "fetch" }, goCertify] } };
  }
  return { tone: "ok", label: tr("已附着"), steps, issue: null };
}
function healthIssue(id, health, steps) {
  if (health.status === "paused") return { tone: "idle", label: tr("窗口已关闭"), steps, issue: {
    tone: "idle", title: tr("{0} 窗口已关闭", meta(id).name),
    lines: [CODES[health.errorCode] ?? health.error ?? ""],
    next: tr("打开 {0} 窗口后即可读取会话；投递消息不受影响。", meta(id).name) } };
  const bad = health.status === "unhealthy";
  return { tone: bad ? "bad" : "warn", label: bad ? tr("探测失败") : tr("健康降级"), steps, issue: {
    tone: bad ? "bad" : "warn", title: (bad ? tr("健康探测已确认失败") : tr("最近一次健康探测失败")) + (health.failedStep ? tr("：{0}", STEP_NAMES[health.failedStep] ?? health.failedStep) : ""),
    lines: [(CODES[health.errorCode] ?? "") + (health.errorCode ? " <code>" + esc(health.errorCode) + "</code>" : ""), esc(health.error ?? "")].filter(Boolean), raw: true,
    next: bad ? tr("到「健康」页查看各步骤耗时。") : tr("单次失败不代表断开，等待下一次独立探测。"),
    actions: [{ label: tr("查看健康"), kind: "health" }] } };
}
function diagnoseService(id, snap) {
  const sup = snap.supervisor?.apps?.[id], health = snap.health?.[id];
  const online = id === "deepseek" ? snap.deepseek : health?.ok;
  const desktopClosed = sup && !sup.pid;
  const steps = [
    { label: tr("桥接服务"), s: online ? "done" : online === false ? "fail" : "off" },
    { label: tr("桌面"), s: sup ? (sup.pid ? "done" : "off") : "off" },
    { label: tr("健康探测"), s: healthStep(health) },
  ];
  if (!online) return { tone: "bad", label: tr("服务离线"), steps, issue: { tone: "bad", title: tr("{0} 桥接服务没有响应", meta(id).name),
    lines: [tr("监督器会自动重启后台服务。持续离线时到「健康」页查看服务状态。")], actions: [{ label: tr("查看健康"), kind: "health" }] } };
  if (desktopClosed) return { tone: "idle", label: tr("服务在线 · 桌面未打开"), steps, issue: { tone: "idle",
    title: tr("桥接服务在线，{0} 桌面未打开", (meta(id).name + " " + (meta(id).sub ?? "")).trim()),
    lines: [sup.closedByUser || sup.state === "closed_by_user" ? tr("桌面由用户关闭，监督器不会自动重新打开。需要投递消息时请打开它。") : tr("桌面没有运行。")] } };
  if (fresh(health) && !["healthy", "stale"].includes(health.status)) return healthIssue(id, health, steps);
  return { tone: "ok", label: tr("服务在线"), steps, issue: null };
}
function diagnoseProbe(id, snap) {
  const row = snap.apps[id], m = meta(id), health = snap.health?.[id];
  const failed = (row.contract?.checks ?? []).filter((check) => !check.ok);
  const steps = [
    { label: tr("已安装"), s: row.installed ? "done" : "off" },
    { label: tr("接口契约"), s: !row.installed ? "off" : row.contract?.ok ? "done" : "fail" },
    { label: tr("应用运行"), s: !row.contract?.ok ? "off" : row.hub ? "done" : "off" },
    { label: tr("桥接服务"), s: !row.hub ? "off" : row.service?.ok ? "done" : "wait" },
  ];
  if (!row.installed) return { tone: "idle", label: tr("未安装"), steps, issue: { tone: "idle", title: tr("没有检测到 {0}", m.name),
    lines: [tr("安装后控制台会自动检测。")] } };
  if (!row.contract?.ok) return { tone: "bad", label: tr("接口契约不符"), steps, issue: { tone: "bad", raw: true,
    title: tr("{0} 的原生接口与适配器不一致", m.name),
    lines: failed.map((check) => "<code>" + esc(check.check) + "</code> " + esc(check.error ?? tr("未通过"))),
    next: tr("{0} 可能已更新。适配器更新前，桥接会拒绝向它投递。", m.name) } };
  if (!row.hub) return { tone: "idle", label: tr("未运行"), steps, issue: { tone: "idle", title: tr("{0} 没有在运行", m.name),
    lines: [tr("打开 {0} 后，桥接会自动连接到它的 hub。", m.name)] } };
  if (!row.service?.ok) return { tone: "warn", label: tr("桥接服务未就绪"), steps, issue: { tone: "warn", raw: true,
    title: tr("{0} 桥接服务{1}", m.name, { initializing: tr("正在初始化"), not_started: tr("尚未启动"), unreachable: tr("无法连接") }[row.service?.state] ?? tr("未就绪")),
    lines: [row.service?.error ? "<code>" + esc(row.service.state ?? "") + "</code> " + esc(row.service.error) : tr("监督器会自动启动后台服务。")],
    actions: [{ label: tr("查看健康"), kind: "health" }] } };
  if (fresh(health) && !["healthy", "stale"].includes(health.status)) return healthIssue(id, health, steps);
  return { tone: "ok", label: tr("已连接"), steps, issue: null };
}
function version(row) {
  return row?.runningBuild?.packageVersion || row?.installedBuild?.version || "—";
}

/* ---------- Rendering ---------- */
function stepsHtml(steps) {
  return '<div class="steps" data-n="' + steps.length + '">' + steps.map((step) => '<span class="step ' + step.s + '">' + esc(step.label) + "</span>").join("") + "</div>";
}
function actionButtons(id, actions) {
  return (actions ?? []).map((action) => '<button class="' + (action.primary ? "primary" : "secondary") + '" data-kind="' + esc(action.kind) + '" data-app="' + esc(id) + '"' +
    (locked() && !NAV_ACTIONS.includes(action.kind) ? " disabled" : "") + ">" + esc(action.label) + "</button>").join("");
}
function issueHtml(id, issue) {
  if (!issue) return "";
  const lines = issue.lines.map((line) => "<p>" + (issue.raw ? line : esc(line)) + "</p>").join("");
  return '<div class="issue ' + esc(issue.tone) + '"><b>' + esc(issue.title) + "</b>" + lines +
    (issue.next ? '<p class="next">' + tr("下一步：{0}", esc(issue.next)) + "</p>" : "") +
    (issue.actions?.length ? '<div class="actions">' + actionButtons(id, issue.actions) + "</div>" : "") + "</div>";
}
function capsHtml(id) {
  if (meta(id).kind === "service" || !state.snapshot?.apps?.[id]) return "";
  if (probeGated(id)) return '<div class="caps">' + (state.snapshot.apps[id].contract.checks ?? []).map((check) =>
    '<span class="cap ' + (check.ok ? "ok" : "failed") + '" title="' + esc(check.error ?? tr("接口检查通过")) + '">' + esc(check.check) + "</span>").join("") + "</div>";
  return '<div class="caps">' + capabilityStates(id).map((cap) =>
    '<span class="cap ' + esc(cap.status) + '" title="' + esc(cap.note) + '">' + esc(capLabel(cap.name)) + "</span>").join("") + "</div>";
}
function subtitle(id) {
  const row = state.snapshot?.apps?.[id];
  if (row && probeGated(id)) return "LS " + (row.hub?.lsVersion ?? "—");
  if (row) return version(row);
  return meta(id).sub ?? "";
}
function appCard(id) {
  const d = diagnose(id);
  return '<article class="app-card ' + esc(d.tone) + '" data-card="' + esc(id) + '"><div class="app-head">' + monogram(id) +
    '<div class="names"><b>' + esc(appName(id)) + "</b><small>" + esc(subtitle(id)) + "</small></div>" + badge(d.tone, d.label) + "</div>" +
    stepsHtml(d.steps) + issueHtml(id, d.issue) + capsHtml(id) + "</article>";
}
function counts() {
  const by = (key) => state.rows.filter((row) => queueGroup(row) === key).length;
  return { all: state.rows.length, pending: by("pending"), issue: by("issue"), read: by("read"), delivered: by("delivered"), reviewed: by("reviewed"),
    cross: state.rows.filter((row) => row.crossNode).length };
}
const nodeLabel = (id, name) => name || (id ? id.slice(0, 10) + "…" : "");
const clip = (value, max) => { const text = String(value ?? ""); return text.length > max ? text.slice(0, max - 1) + "…" : text; };
const RELAY_PHASES = {
  not_initialized: { tone: "idle", label: tr("未入网"), sub: tr("这台机器还没有多机身份") },
  not_enrolled: { tone: "idle", label: tr("等待入网"), sub: tr("已生成身份，尚未加入 mesh") },
  link_stopped: { tone: "bad", label: tr("链路未运行"), sub: tr("relay-link 没有向路由报告状态") },
  link_starting: { tone: "warn", label: tr("链路启动中"), sub: tr("relay-link 正在连接路由") },
  offline: { tone: "warn", label: tr("中继离线"), sub: tr("无法连接公网中继，跨机消息停在本机队列") },
  connected: { tone: "remote", label: tr("已连接"), sub: tr("经端到端加密中继收发") },
};
const relayPhase = () => (state.relay ? RELAY_PHASES[state.relay.phase] ?? { tone: "idle", label: state.relay.phase, sub: "" } : null);
const joined = () => !!state.relay && !["not_initialized", "not_enrolled"].includes(state.relay.phase);
const shortId = (threadId) => String(threadId ?? "").replace(/^local_/, "").slice(0, 8);
const nodeName = (id) => state.relay?.nodes?.find((node) => node.nodeId === id)?.name ?? nodeLabel(id);
// A session is "node|app|threadId" (node empty on this machine), the same key the hive uses.
const sessionKey = (address) => (address?.app && address.app !== "bridge" && address.threadId ? (address.node || "") + "|" + address.app + "|" + address.threadId : "");
// Ledger scopes by stage, for links into the message ledger.
const SCOPES = { issue: { label: tr("需检查"), stages: ["unknown", "failed", "interrupted"] }, pending: { label: tr("在途"), stages: PENDING } };
const beltCell = (key) => SCOPES[key];
const inStage = (row, key) => { const cell = beltCell(key); return !!cell && cell.stages.includes(row.stage) && (key !== "issue" || !row.review); };

/* ---------- The hive board: machines as clusters of app cells on one lattice ---------- */
const Hive = typeof HiveModel === "undefined" ? null : HiveModel;
const Board = typeof HiveView === "undefined" ? null : HiveView;
const todayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };
const dayAgo = () => new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 13);
const sessionTitle = (address) => (address?.threadId ? state.titles[(address.node ? address.node + "|" : "") + address.app + "|" + address.threadId] ?? "" : "");
const cellName = (key) => { const [node, app] = String(key).split("|"); return (app ? appName(app) : tr("这台机器")) + (node ? tr("（{0}）", nodeName(node)) : ""); };
const rowTitle = (row) => state.previews[row.id] || row.callerId || kinds[row.kind] || row.kind;
let hiveModel = null, hiveKey = "";
function hiveSize() {
  const box = $("hive-wrap"), w = box.clientWidth || 900, h = box.clientHeight || 480;
  return { w: Math.max(240, w), h: Math.max(200, h) };
}
function buildHive() {
  if (!Hive) return null;
  const apps = appIds().map((id) => ({ id, running: appRunning(id) })), gemini = state.snapshot?.gemini;
  if (gemini) apps.push({ id: "gemini", running: gemini.running, pending: gemini.active + gemini.queued });
  const key = JSON.stringify([state.rows.length, state.rows[0]?.id, state.rows.map((r) => r.stage + (r.review ? 1 : 0)).join(""), apps, state.relay?.nodes, state.relay?.self, state.titlesRev, todayStart(), dayAgo()]);
  if (key !== hiveKey || !hiveModel) {
    hiveKey = key;
    hiveModel = Hive.build({ rows: state.rows, apps, nodes: state.relay?.nodes ?? [], self: state.relay?.self ?? null, since: todayStart(), recent: dayAgo(), titles: state.titles });
  }
  return hiveModel;
}
function camera(model, size) {
  const cam = state.cam ?? Hive.fit(model.bounds, size.w, size.h);
  return Hive.limit(cam, model.bounds, size.w, size.h);
}
function cellInfo(model) {
  const info = {};
  for (const cell of model.cells) {
    if (!cell.app) { info[cell.key] = { on: cell.node ? !!state.relay?.nodes?.find((n) => n.nodeId === cell.node)?.online : true, label: tr("{0}，没有打开的应用", cell.node ? nodeName(cell.node) : tr("本机")) }; continue; }
    if (cell.node) { info[cell.key] = { on: !!state.relay?.nodes?.find((n) => n.nodeId === cell.node)?.online, label: tr("{0}，{1} 条往来", cellName(cell.key), cell.today || cell.total) }; continue; }
    const d = cell.app === "gemini" ? geminiState() : diagnose(cell.app), off = d.tone === "idle" && d.label === tr("未运行");
    info[cell.key] = { on: !off, attention: ["warn", "bad"].includes(d.tone), label: tr("{0}，本机，{1}{2}", appName(cell.app), d.label, cell.issue ? tr("，{0} 条需检查", cell.issue) : "") };
  }
  return info;
}
const linkTitle = (item) => tr("{0}，今天 {1} 条", item.pairs ? item.pairs.map((id) => id.split("~").map(cellName).join(" ⇄ ")).join(tr("；")) : item.a ? cellName(item.a) + " ⇄ " + cellName(item.b) : "", item.today);
// The scheme chosen in the console wins over the system's; "system" follows the system.
const darkScheme = () => (state.scheme ? state.scheme === "dark" : typeof matchMedia !== "function" || matchMedia("(prefers-color-scheme: dark)").matches);
function boardIcons() {
  const dark = darkScheme();
  const out = {};
  for (const [app, icon] of Object.entries(state.icons ?? {})) {
    if (!icon) continue;
    const themed = icon.dark || icon.light ? (dark ? icon.dark ?? icon.light : icon.light ?? icon.dark) : null;
    const src = icon.tile ? state.glyphs[app] : themed ?? icon.src;
    if (src) out[app] = src;
  }
  return out;
}
function renderHive() {
  const model = buildHive(), svg = $("hive");
  if (!model || !Board) return;
  const size = hiveSize(), cam = camera(model, size);
  state.camView = cam;
  const sel = state.sel?.type === "session" ? { type: "session", place: Hive.placeOf(sessionAddress(state.sel.key)) } : state.sel?.type === "message" ? messageSel(state.sel.id) : state.sel;
  const out = Board.render(model, { cam, w: size.w, h: size.h, sel, icons: boardIcons(), apps: cellInfo(model), motion: !reducedMotion(), title: linkTitle });
  svg.setAttribute("viewBox", Hive.viewBox(cam, size.w, size.h));
  svg.innerHTML = out.markup;
  state.level = out.level;
  const waiting = asks().length, busy = model.sessions.filter((s) => s.pending + s.unread > 0).length;
  $("headline").textContent = state.queueError ? tr("路由离线，消息暂停流转") : [waiting && tr("{0} 件事等你", waiting), busy && tr("{0} 个会话在忙", busy)].filter(Boolean).join(tr("，")) || tr("没有在忙的会话");
  $("level-hint").textContent = out.level === "far" ? tr("机器概览 · 放大看应用") : out.level === "near" ? tr("细节 · 格子里的小六边形是会话") : tr("滚轮缩放，拖动平移");
}
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
function sessionAddress(key) { const [node, app, ...thread] = String(key).split("|"); return { node: node || undefined, app, threadId: thread.join("|") }; }
function messageSel(id) {
  const row = state.rows.find((r) => r.id === id), a = row && Hive.placeOf(row.from), b = row && Hive.placeOf(row.to);
  return a && b && a !== b ? { type: "pair", id: [a, b].sort().join("~") } : a || b ? { type: "cell", key: a || b } : null;
}
// Pan with the pointer, zoom with the wheel. Moving only changes the viewBox; labels are
// redrawn at the new scale once the wheel settles.
let drag = null, moved = false, redraw = 0;
function moveCamera(cam, full) {
  const model = buildHive(), size = hiveSize();
  state.cam = Hive.limit(cam, model.bounds, size.w, size.h);
  state.camView = state.cam;
  const level = Hive.level(state.cam.k);
  if (full || level !== state.level) { renderHive(); return; }
  $("hive").setAttribute("viewBox", Hive.viewBox(state.cam, size.w, size.h));
  clearTimeout(redraw);
  redraw = setTimeout(renderHive, 140);
}
// A mouse press must not focus the shape under it: the focus ring would flash around it,
// and the board redraws right after anyway. Tab still moves focus between shapes.
$("hive").addEventListener("mousedown", (e) => { if (e.button === 0) e.preventDefault(); });
$("hive").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !state.camView) return;
  moved = false;
  drag = { x: e.clientX, y: e.clientY, cam: { ...state.camView }, id: e.pointerId };
});
$("hive").addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
  if (!moved) { moved = true; $("hive").setPointerCapture?.(drag.id); $("hive").classList.add("grabbing"); }
  moveCamera({ x: drag.cam.x - dx / drag.cam.k, y: drag.cam.y - dy / drag.cam.k, k: drag.cam.k });
});
const endDrag = () => { if (drag) { drag = null; $("hive").classList.remove("grabbing"); } };
$("hive").addEventListener("pointerup", endDrag);
$("hive").addEventListener("pointercancel", endDrag);
$("hive").addEventListener("wheel", (e) => {
  if (!state.camView) return;
  e.preventDefault();
  const rect = $("hive").getBoundingClientRect(), size = hiveSize();
  moveCamera(Hive.zoomAt(state.camView, e.clientX - rect.left, e.clientY - rect.top, Math.exp(-e.deltaY * 0.0015), size.w, size.h));
}, { passive: false });
$("hive-fit").addEventListener("click", () => { state.cam = null; renderHive(); });
function focusMachine(id) {
  const m = buildHive()?.machines.find((x) => x.id === id);
  if (m) moveCamera({ x: m.x, y: m.y, k: Math.max(1, state.camView?.k ?? 1) }, true);
}

// Things that wait for the owner: messages whose outcome nobody knows, and apps in trouble.
// A chat just answered stays in the lists for a moment, until its app reports the next state.
const answered = (w) => { const done = state.askDone.get(AnswerCard.keyOf(w)); return !!done && done.until > Date.now() && done.signature === AnswerCard.signature(w); };
function asks() {
  const out = [];
  for (const row of state.rows) if (Hive?.ISSUE.includes(row.stage) && !row.review) out.push({ type: "check", row });
  for (const id of appIds()) { const d = diagnose(id); if (["warn", "bad"].includes(d.tone)) out.push({ type: "app", id, d }); }
  // Row kinds this page does not know (a newer console host) are skipped, never fatal.
  for (const w of state.waiting) {
    if (w?.item === "decision") out.push({ type: "remote-decision", r: w });
    else if (w?.item === "check") out.push({ type: "remote-check", r: w });
    else if (!w?.item && w?.awaiting && typeof w.awaiting === "object" && !answered(w)) out.push({ type: "waiting", w });
  }
  if (state.queueError) out.push({ type: "router" });
  return out;
}
function routeText(row) {
  const side = (address) => { const t = sessionTitle(address); return (address?.app === "bridge" ? tr("桥接") : appName(address?.app ?? "?")) + (address?.node ? tr("（{0}）", nodeName(address.node)) : "") + (t ? " · " + t : address?.threadId ? " · " + shortId(address.threadId) : ""); };
  return side(row.from) + " → " + side(row.to);
}
const ASKS_SHOWN = 40;
function renderAsks() {
  const list = asks();
  $("ask-count").textContent = list.length || "";
  drawAsks(!list.length ? '<p class="empty">' + tr("没有等你决定的事。") + "</p>" : list.slice(0, ASKS_SHOWN).map((item) => {
    if (item.type === "check") {
      const r = item.row;
      return '<article class="ask check"><header><span class="sev bad"></span><b>' + esc(rowTitle(r)) + "</b><time>" + esc(ago(r.createdAt)) + '</time></header><p class="muted small">' + tr("{0} · {1}。核对目标会话后记一个结论，不会重发。", esc(routeText(r)), esc(stages[r.stage] ?? r.stage)) + "</p>" + (r.reason ? '<p class="muted small">' + esc(deliveryReason(r.reason)) + "</p>" : "") + '<div class="ask-actions"><button class="secondary" data-quick-review="' + esc(r.id) + '" data-outcome="confirmed_delivered">' + tr("它已收到") + '</button><button class="secondary" data-quick-review="' + esc(r.id) + '" data-outcome="confirmed_not_delivered">' + tr("没收到") + '</button><button class="ghost" data-quick-review="' + esc(r.id) + '" data-outcome="ignored">' + tr("忽略") + '</button><button class="link" data-id="' + esc(r.id) + '">' + tr("详情") + "</button></div></article>";
    }
    if (item.type === "waiting") return waitingCard(item.w);
    if (item.type === "remote-decision" || item.type === "remote-check") return remoteCard(item);
    if (item.type === "app") return '<article class="ask"><header><span class="sev ' + item.d.tone + '"></span><b>' + esc(tr("{0}：{1}", appName(item.id), item.d.issue?.title ?? item.d.label)) + '</b></header><p class="muted small">' + esc(item.d.issue?.next ?? "") + '</p><div class="ask-actions">' + (item.d.issue?.actions?.[0] ? actionButtons(item.id, [{ ...item.d.issue.actions[0], primary: false }]) : "") + '<button class="link" data-cell="|' + esc(item.id) + '">' + tr("在蜂巢盘里看") + "</button></div></article>";
    return '<article class="ask"><header><span class="sev bad"></span><b>' + tr("消息路由不可用") + '</b></header><p class="muted small">' + esc(state.queueError) + "</p></article>";
  }).join("") + (list.length > ASKS_SHOWN ? '<p class="muted small">' + tr("还有 {0} 件，处理完上面的会接着显示。", list.length - ASKS_SHOWN) + "</p>" : ""));
}
// A chat that waits for its person: folded, the question; opened, every option and the answer.
const WAITING_TEXT = { input: tr("在等你回答"), approval: tr("在等你批准") };
// Another machine's long-unanswered decision or message to check, from the state it sends. Shown
// only: the decision is answered by the chat it asks, the message is checked on that machine's console.
function remoteCard(item) {
  const r = item.r, where = tr("{0} 上", r.node?.name || shortId(r.node?.id ?? ""));
  const side = (address) => (address?.app ? appName(address.app) : "?");
  const route = side(r.from) + " → " + side(r.to);
  const when = r.askedAt ?? r.at;
  const time = when ? "<time>" + esc(ago(when)) + "</time>" : "";
  if (item.type === "remote-decision") {
    const options = r.options?.length ? '<ol class="muted small">' + r.options.map((o) => "<li>" + esc(o) + "</li>").join("") + "</ol>" : "";
    return '<article class="ask"><header><span class="sev warn"></span><b>' + esc(tr("{0}：{1} 的决策久未回答", where, route)) + "</b>" + time + "</header>" + (r.protected ? '<p class="muted small">' + tr("受保护的会话，不显示问题。") + "</p>" : r.question ? '<p class="small">' + esc(r.question) + "</p>" : "") + options + '<p class="muted small">' + tr("这是会话之间的决策，由 {0} 那个会话回答；超过 30 分钟没有回答，看看它是不是卡住了。控制台只显示。", esc(side(r.to))) + "</p></article>";
  }
  return '<article class="ask check"><header><span class="sev bad"></span><b>' + esc(tr("{0}：{1} · {2}", where, route, stages[r.stage] ?? r.stage ?? tr("需检查"))) + "</b>" + time + "</header>" + (r.error ? '<p class="muted small">' + esc(deliveryReason(r.error)) + "</p>" : "") + '<p class="muted small">' + tr("请在 {0} 的控制台核对并记结论。", esc(r.node?.name || tr("那台机器"))) + "</p></article>";
}
function waitingCard(w) {
  const a = w.awaiting, name = w.title || shortId(w.threadId), key = AnswerCard.keyOf(w), open = state.askOpen.has(key);
  const what = a.question ?? (a.kind === "approval" ? [a.tool, a.detail].filter(Boolean).join(tr("：")) || (a.prompt ? tr("应用内确认（{0}）", a.prompt) : "") : "");
  // w.node: a chat on another machine, from the state that machine sends.
  const machine = w.node ? '<span class="ask-tag">' + esc(w.node.name || shortId(w.node.id)) + "</span>" : "";
  const time = w.updatedAt ? "<time>" + esc(ago(typeof w.updatedAt === "number" ? new Date(w.updatedAt < 1e12 ? w.updatedAt * 1000 : w.updatedAt).toISOString() : w.updatedAt)) + "</time>" : "";
  const src = boardIcons()[w.app];
  const links = (OPENS_CHAT.has(w.app) && !w.node ? '<button class="ask-chip" data-open-app="' + esc(w.app) + '" data-open-thread="' + esc(w.threadId) + '">' + tr("打开这个会话") + "</button>" : "") + '<button class="ask-chip" data-copy-text="' + esc(w.threadId) + '">' + tr("复制会话 ID") + "</button>";
  return '<article class="ask wait' + (open ? " open" : "") + '" data-ask="' + esc(key) + '"><button class="ask-toggle" data-ask-toggle aria-expanded="' + open + '">' +
    '<span class="ask-icon" aria-hidden="true">' + (src ? '<img src="' + esc(src) + '" alt="">' : esc(appName(w.app).slice(0, 1))) + "</span><b>" + esc(appName(w.app)) + "</b>" + machine +
    '<span class="ask-state">' + WAITING_TEXT[a.kind] + '</span><span class="ask-title">' + esc(name) + "</span>" + time + '<i class="chevron" aria-hidden="true"></i></button>' +
    (open ? '<div class="ask-body">' + AnswerCard.body(w, state.askView.get(key), state.askDraft, esc) + "</div>" : what ? '<p class="ask-summary' + (a.kind === "approval" ? " code" : "") + '">' + esc(what) + "</p>" : "") +
    '<div class="ask-actions ask-foot">' + links + (open ? "" : '<button class="primary soft" data-ask-toggle>' + (a.kind === "approval" ? tr("查看并批准") : tr("查看并回答")) + "</button>") + "</div></article>";
}

/* Answering a waiting chat (docs/multi-node-relay.md §11.7) */
const askRow = (key) => state.waiting.find((w) => w.awaiting && AnswerCard.keyOf(w) === key);
const bridgeAnswers = async (action, input) => {
  if (typeof window.bridge.answers !== "function") return { error: { code: "SHELL_TOO_OLD", message: tr("控制台程序需要更新") } };
  try { return (await window.bridge.answers(action, input)) ?? {}; } catch (error) { return { error: { code: "ERROR", message: error.message } }; }
};
const askTarget = (w) => ({ app: w.app, threadId: w.threadId, ...(w.node ? { node: w.node.id } : {}) });
function askView(key, change) { state.askView.set(key, { ...state.askView.get(key), ...change }); renderAsks(); }
async function readAsk(key, note = "") {
  const w = askRow(key);
  if (!w) return;
  const turn = Symbol("read");
  state.askView.set(key, { ...state.askView.get(key), turn, note, error: null, signature: AnswerCard.signature(w) });
  renderAsks();
  const result = await bridgeAnswers("read", askTarget(w));
  if (state.askView.get(key)?.turn !== turn) return;
  askView(key, result.error ? { error: result.error, requests: null } : { requests: result.requests ?? [] });
}
function toggleAsk(key) {
  if (state.askOpen.delete(key)) return renderAsks();
  state.askOpen.add(key);
  void readAsk(key);
}
async function submitAsk(key, request, answer) {
  const w = askRow(key), view = state.askView.get(key);
  if (!w || !request || !answer || view?.busy) return;
  askView(key, { busy: true, note: tr("正在提交…") });
  const result = await bridgeAnswers("answer", { ...askTarget(w), requestId: request.requestId, digest: request.digest, answer });
  if (!result.error) {
    state.askDraft.delete(AnswerCard.draftKey(w, request));
    state.askView.delete(key);
    // Several requests can wait in one chat: look again before the card goes.
    const left = request.requestId === "closing" ? {} : await bridgeAnswers("read", askTarget(w));
    if (left.requests?.length) return askView(key, { requests: left.requests, note: tr("已提交。这个会话还有下一个要回答的。") });
    state.askOpen.delete(key);
    state.askDone.set(key, { signature: AnswerCard.signature(w), until: Date.now() + 30 * 1000 });
    toast(tr("已提交，会话会继续。"));
    render();
    return void loadWaiting();
  }
  if (["WAITING_GONE", "WAITING_CHANGED"].includes(result.error.code)) { askView(key, { busy: false }); return void readAsk(key, AnswerCard.errorText(result.error)); }
  // After an unknown outcome the buttons stay locked until the owner reads the chat again.
  if (result.error.code === "ANSWER_UNKNOWN") return askView(key, { busy: false, requests: null, error: result.error });
  askView(key, { busy: false, note: AnswerCard.errorText(result.error) });
}
// Draft answers live in state: the list is drawn again whenever anything on the page changes.
// What is on screen can be older than the state (see drawAsks): an answer counts only for the
// request that was shown, by its digest.
function draftFrom(element) {
  const key = element.closest("[data-ask]")?.dataset.ask, shown = element.closest("[data-ask-request]")?.dataset;
  const w = askRow(key), request = shown && state.askView.get(key)?.requests?.find((item) => item.requestId === shown.askRequest && item.digest === shown.askDigest);
  if (!w || !request) return null;
  const at = AnswerCard.draftKey(w, request);
  if (!state.askDraft.has(at)) state.askDraft.set(at, {});
  return { key, request, draft: state.askDraft.get(at) };
}
$("asks").addEventListener("change", (e) => {
  const id = e.target.dataset?.askPick, found = id && draftFrom(e.target);
  if (!found) return;
  const q = found.request.questions.find((item) => item.id === id), label = q.options[Number(e.target.dataset.askOption)].label, mine = (found.draft[id] ??= {});
  if (q.multiSelect) mine.selected = e.target.checked ? [...(mine.selected ?? []), label] : (mine.selected ?? []).filter((item) => item !== label);
  else { mine.selected = [label]; mine.text = ""; }
  renderAsks();
});
$("asks").addEventListener("input", (e) => {
  const id = e.target.dataset?.askWrite, found = id && draftFrom(e.target);
  if (!found) return;
  const q = found.request.questions.find((item) => item.id === id), mine = (found.draft[id] ??= {});
  mine.text = e.target.value;
  drawAsks.last = null; // the page now differs from what was drawn
  // The page is not drawn again while someone types: change just what the text decides.
  if (!q.multiSelect && mine.text.trim()) { mine.selected = []; e.target.closest("fieldset").querySelectorAll("input").forEach((input) => { input.checked = false; }); }
  const submit = e.target.closest("[data-ask-request]").querySelector("[data-ask-submit]");
  if (submit) submit.disabled = !AnswerCard.collect(found.request, found.draft);
});
// Drawing the list again under a pressed mouse button would lose the click, and under a text
// field the text being composed: it waits for both.
let askPressed = false, asksDirty = false;
const askHeld = () => askPressed || (document.activeElement?.tagName === "TEXTAREA" && document.activeElement.closest("#asks"));
const flushAsks = () => setTimeout(() => { if (asksDirty && !askHeld()) renderAsks(); }, 0);
$("asks").addEventListener("pointerdown", () => { askPressed = true; });
$("asks").addEventListener("focusout", flushAsks);
for (const name of ["pointerup", "pointercancel"]) document.addEventListener(name, () => { setTimeout(() => { askPressed = false; flushAsks(); }, 0); });
function drawAsks(html) {
  if (html === drawAsks.last) { asksDirty = false; return; }
  if (askHeld()) { asksDirty = true; return; }
  const focus = document.activeElement?.closest?.("#asks") ? document.activeElement : null, card = focus?.closest("[data-ask]")?.dataset.ask;
  const same = focus && ["askPick", "askOption", "askToggle", "askDecide", "askSubmit"].filter((name) => focus.dataset[name] !== undefined).map((name) => [name, focus.dataset[name]]);
  asksDirty = false; drawAsks.last = html;
  $("asks").innerHTML = html;
  // Keyboard focus stays where it was.
  if (card && same.length) [...$("asks").querySelectorAll("[data-ask] button, [data-ask] input")].find((node) => node.closest("[data-ask]").dataset.ask === card && same.every(([name, value]) => node.dataset[name] === value))?.focus();
}
// Apps whose links open one chat (console-core SESSION_LINKS). Antigravity has none yet.
const OPENS_CHAT = new Set(["codex", "claude"]);
// Sessions with something happening, longest-waiting first is the wrong order for a glance:
// newest activity first, and anything stuck for ten minutes says so.
function renderDoing() {
  const model = buildHive(), list = (model?.sessions ?? []).filter(active).sort((p, q) => q.last.localeCompare(p.last));
  $("doing-count").textContent = list.length || "";
  const icons = boardIcons();
  $("doing").innerHTML = !list.length ? '<p class="empty">' + tr("现在没有在途、未读或需检查的会话。") + "</p>" : list.slice(0, 30).map((s) => {
    const what = [s.pending && tr("{0} 条在途", s.pending), s.unread && tr("{0} 条未读", s.unread), s.issue && tr("{0} 条需检查", s.issue)].filter(Boolean).join(" · ");
    const stale = s.pending && Date.now() - Date.parse(s.last) > 10 * 60 * 1000;
    return '<button class="doing' + (s.issue ? " wait" : "") + '" data-session="' + esc(s.key) + '">' + avatar(s.app, icons) +
      '<span class="doing-text"><b>' + esc(s.title || shortId(s.threadId)) + '</b><small>' + esc(appName(s.app) + (s.node ? tr("（{0}）", nodeName(s.node)) : "") + " · " + what) + "</small></span>" +
      '<time class="' + (stale ? "stale" : "") + '">' + esc(stale ? tr("{0} 分钟没动静", Math.round((Date.now() - Date.parse(s.last)) / 60000)) : ago(s.last)) + "</time></button>";
  }).join("");
}
const active = (s) => s.pending + s.unread + s.issue > 0;
const avatar = (app, icons) => '<span class="avatar">' + (icons[app] ? '<img src="' + esc(icons[app]) + '" alt="">' : esc(meta(app).mono)) + "</span>";
function feedRows() {
  const sel = state.sel;
  if (!sel) return state.rows;
  const at = (row, test) => test(Hive.placeOf(row.from)) || test(Hive.placeOf(row.to));
  if (sel.type === "cell") return state.rows.filter((row) => at(row, (p) => p === sel.key));
  if (sel.type === "machine") return state.rows.filter((row) => at(row, (p) => p && p.split("|")[0] === sel.id));
  if (sel.type === "session") return state.rows.filter((row) => Hive.sessionOf(row.from) === sel.key || Hive.sessionOf(row.to) === sel.key);
  if (sel.type === "pair") return state.rows.filter((row) => [Hive.placeOf(row.from), Hive.placeOf(row.to)].sort().join("~") === sel.id);
  if (sel.type === "link") { const ids = new Set(buildHive()?.links.find((l) => l.id === sel.id)?.pairs ?? []); return state.rows.filter((row) => ids.has([Hive.placeOf(row.from), Hive.placeOf(row.to)].sort().join("~"))); }
  return state.rows;
}
function renderFeed() {
  const rows = feedRows().slice(0, 40);
  $("feed-scope").textContent = !state.sel ? tr("全部") : state.sel.type === "cell" ? tr("只看 {0}", cellName(state.sel.key)) : state.sel.type === "machine" ? tr("只看 {0}", buildHive()?.machines.find((m) => m.id === state.sel.id)?.name ?? tr("这台机器"))
    : state.sel.type === "session" ? tr("只看这个会话") : state.sel.type === "message" ? tr("全部") : tr("只看这一对");
  $("feed").innerHTML = !rows.length ? '<p class="empty">' + (state.queueError ? tr("队列暂不可用") : tr("还没有消息")) + "</p>" : rows.map((r) => {
    const tone = r.review ? "idle" : stageTone(r.stage);
    return '<button class="feed-item ' + tone + (state.sel?.type === "message" && state.sel.id === r.id ? " sel" : "") + '" data-id="' + esc(r.id) + '"><i class="bar"></i><span class="feed-text"><b>' + esc(rowTitle(r)) + "</b><small>" + esc(routeText(r)) + "</small></span>" +
      '<span class="feed-side">' + stagePill(r) + "<time>" + esc(ago(r.createdAt)) + "</time></span></button>";
  }).join("");
  void loadPreviews(rows.map((r) => r.id));
}
let previewing = false;
async function loadPreviews(ids) {
  const missing = ids.filter((id) => !(id in state.previews));
  if (previewing || !missing.length || typeof window.bridge.previews !== "function") return;
  previewing = true;
  try { Object.assign(state.previews, await window.bridge.previews(missing)); renderFeed(); renderAsks(); if (state.sel) renderInspector(); }
  catch {} finally { previewing = false; }
}

function endpoint(address, name) {
  return tag(address?.app ?? "?") + (address?.node ? '<span class="at-node">@' + esc(nodeLabel(address.node, name)) + "</span>" : "");
}
function rowHtml(r) {
  const failed = group(r.stage) === "issue" && r.errorCode;
  return '<tr tabindex="0"' + (r.crossNode ? ' class="cross"' : "") + ' data-id="' + esc(r.id) + '"><td><span class="msg-title">' + esc(r.callerId || kinds[r.kind] || r.kind) + '</span><span class="uid">' + esc(r.id.slice(0, 18)) + "</span></td>" +
    '<td><span class="route">' + endpoint(r.from, r.fromNodeName) + '<span class="to' + (r.crossNode ? " remote" : "") + '">→</span>' + endpoint(r.to, r.toNodeName) + "</span></td><td>" + stagePill(r) +
    (failed ? '<div class="code-chip" title="' + esc(CODES[r.errorCode] ?? r.reason ?? "") + '">' + esc(r.errorCode) + "</div>" : "") + "</td><td><time>" + time(r.createdAt) + '</time></td><td class="chev">›</td></tr>';
}
function renderMessages() {
  const c = counts(), map = { "": c.all, pending: c.pending, delivered: c.delivered, read: c.read, issue: c.issue, reviewed: c.reviewed };
  $("filters").innerHTML = FILTERS.map(([key, label]) => '<button role="tab" data-filter="' + key + '" class="' + (state.filter === key ? "active" : "") + '">' + label + "<b>" + map[key] + "</b></button>").join("");
  $("cross-only").setAttribute("aria-pressed", String(state.crossOnly));
  $("cross-count").textContent = c.cross;
  const q = $("search").value.trim().toLowerCase();
  const scope = state.scope?.stage;
  $("scope-chips").innerHTML = scope ? '<button class="toggle-chip" data-unscope aria-pressed="true">' + tr("阶段：{0} ×", esc(beltCell(scope)?.label ?? scope)) + "</button>" : "";
  const filtered = state.rows.filter((r) => (!state.filter || queueGroup(r) === state.filter) && (!state.crossOnly || r.crossNode) && (!scope || inStage(r, scope)) && (!q || JSON.stringify(r).toLowerCase().includes(q)));
  const size = 20;
  state.index = Math.min(state.index, Math.max(0, Math.ceil(filtered.length / size) - 1));
  const start = state.index * size;
  $("rows").innerHTML = filtered.slice(start, start + size).map(rowHtml).join("") ||
    '<tr><td colspan="5" class="empty">' + (state.queueError ? tr("队列暂不可用") : state.crossOnly && !c.cross ? tr("还没有跨机消息") : tr("没有匹配的消息")) + "</td></tr>";
  $("range").textContent = filtered.length ? tr("{0}–{1} / {2} 条", start + 1, Math.min(start + size, filtered.length), filtered.length) : tr("0 条");
  $("prev").disabled = start === 0;
  $("next").disabled = start + size >= filtered.length;
}
// quiet: say nothing unless some MCP process runs older code and needs a reload.
function workerSummary(id, quiet = false) {
  const snap = state.snapshot ?? {}, workers = (snap.workers ?? []).filter((w) => w.app === id);
  if (snap.unverifiedWorkerApps?.includes(id)) return quiet ? "" : '<div class="workers">' + tr("暂时无法核验 MCP 进程，请刷新后再查看。") + "</div>";
  if (!workers.length) return quiet ? "" : '<div class="workers">' + tr("暂无已核实的 MCP 进程") + "</div>";
  const stale = workers.filter((w) => w.revision && w.revision !== snap.installedRevision).length;
  if (quiet && !stale) return "";
  const rows = workers.map((w) => "<li>" + esc(w.threadId || tr("进程 {0}", w.pid)) + " · " + (!w.revision ? tr("版本未知") : w.revision === snap.installedRevision ? tr("当前版本") : tr("建议重载")) + "</li>");
  const hint = id === "claude" ? tr("空闲时可重连指定会话。") : tr("在空闲且无受保护会话时全局重载。");
  return '<details class="workers"><summary>' + tr("MCP 进程 {0} 个，{1} 个建议重载", workers.length, stale) + "</summary><ul>" + rows.join("") + "</ul>" + hint + "</details>";
}
function renderCompat() {
  const snap = state.snapshot ?? {}, ids = Object.keys(snap.apps ?? {}).filter((id) => !probeGated(id));
  const gated = Object.keys(snap.apps ?? {}).filter(probeGated);
  const openWorkers = new Set([...$("packages").querySelectorAll("details.workers[open]")].map((e) => e.closest("[data-card]").dataset.card));
  $("packages").innerHTML = ids.map((id) => {
    const row = snap.apps[id] ?? {}, d = diagnose(id), cert = snap.certifications?.[id];
    const button = (action, title) => '<button data-kind="' + action + '" data-app="' + esc(id) + '" class="secondary"' + (locked() ? " disabled" : "") + ">" + title + "</button>";
    // One line for the package in use; the rest only when something needs doing.
    const line = row.profileId ? '<p class="package-line"><span>' + tr("适配包") + '</span><code title="' + esc(row.profileId) + '">' + esc(row.profileId) + "</code></p>" : "";
    return '<article class="app-card compat-card ' + d.tone + '" data-card="' + esc(id) + '"><div class="app-head">' + monogram(id) + '<div class="names"><b>' + esc(appName(id)) + "</b><small>" + esc(version(row)) + "</small></div>" + badge(d.tone, d.label) + "</div>" +
      line + issueHtml(id, d.issue) + workerSummary(id, true) + capsHtml(id) +
      (cert?.cleanup?.manualCleanupRequired ? '<p class="workers">' + tr("最近验收的测试会话未自动归档（{0}），请手动归档清理：", esc(cert.cleanup.hint || tr("当前构建未验证归档能力或归档跳过"))) + "<code>" + esc((cert.cleanup.threadIds ?? []).join(", ")) + "</code></p>" : "") +
      "</article>";
  }).join("") + gated.map((id) => appCard(id).replace("</article>", '<p class="workers">' + tr("{0} 不使用适配包：每次连接前实时探测原生接口契约，上方列出各项检查。", esc(appName(id))) + "</p></article>")).join("") ||
    '<p class="empty">' + tr("没有检测到桌面应用") + "</p>";
  for (const id of openWorkers) $("packages").querySelector('[data-card="' + id + '"] details.workers')?.setAttribute("open", "");
}
function renderHealth() {
  const snap = state.snapshot ?? {}, sup = snap.supervisor;
  $("app-grid").innerHTML = appIds().map(appCard).join("");
  const services = serviceStates(sup), unhealthy = services.unhealthy;
  $("supervisor").innerHTML =
    '<div class="headline ' + (!sup ? "bad" : unhealthy ? "warn" : "ok") + '"><span class="glyph">' + icon(!sup || unhealthy ? "alert" : "check") + "</span><div><b>" + (!sup ? tr("监督器不可用") : unhealthy ? tr("{0} 个后台服务不在正常状态", unhealthy) : tr("后台服务运行正常")) + "</b><small>" + (sup ? tr("监督器启动于 {0}，最近巡检 {1}{2}{3}", time(sup.startedAt), ago(sup.lastTickAt), sup.paused ? " " + tr("· 已暂停") : "", services.idle ? " " + tr("· {0} 个服务在等应用打开", services.idle) : "") : tr("无法读取监督器状态")) + '</small></div></div><div class="kpi"><span>' + tr("后台服务") + "</span><b>" + services.healthy + "<small> " + tr("/ {0} 正常", services.due) + '</small></b></div><div class="kpi"><span>' + tr("累计自动恢复") + "</span><b>" + (sup?.recoveries ?? "—") + '</b></div><div class="kpi"><span>' + tr("消息路由") + "</span><b>" + (state.queueError ? tr("离线") : tr("在线")) + "</b></div>";
  $("services").innerHTML = services.rows.map(([name, s]) => {
    const [label, tone] = SERVICE_STATES[s.state] ?? [s.state ?? tr("未知"), "idle"];
    return "<tr><td><b>" + esc(SERVICES[name] ?? name) + '</b> <span class="uid">' + esc(name) + "</span></td><td>" + badge(tone, label) + '</td><td class="mono">' + esc(s.pid ?? "—") + "</td><td>" + esc(s.restarts ?? 0) + '</td><td class="err">' + esc(s.lastError ?? "") + "</td></tr>";
  }).join("") || '<tr><td colspan="5" class="empty">' + tr("没有服务数据") + "</td></tr>";
  const ids = appIds().filter((id) => snap.health?.[id] || ORDER.includes(id));
  $("probes").innerHTML = ids.map((id) => {
    const h = snap.health?.[id];
    if (!h) return '<article class="app-card idle"><div class="app-head">' + monogram(id) + '<div class="names"><b>' + esc(appName(id)) + "</b><small>" + tr("尚无探测记录") + "</small></div>" + badge("idle", tr("无数据")) + "</div></article>";
    const stale = !fresh(h) || h.status === "stale";
    const tone = stale ? "idle" : { healthy: "ok", degraded: "warn", unhealthy: "bad", paused: "idle" }[h.status] ?? "info";
    const statusText = { healthy: tr("正常"), degraded: tr("降级"), unhealthy: tr("故障"), checking: tr("检查中"), stale: tr("待刷新"), paused: tr("窗口已关闭") }[h.status] ?? h.status;
    const label = stale && h.status !== "stale" ? tr("过期 · {0}", statusText) : statusText;
    const stepRows = (h.steps ?? []).map((step) => {
      const pct = step.timeoutMs ? Math.min(100, (step.elapsedMs / step.timeoutMs) * 100) : 0;
      return '<div class="probe-step"><span>' + esc(STEP_NAMES[step.step] ?? step.step) + '</span><span class="bar' + (step.ok ? "" : " bad") + '"><i data-w="' + pct.toFixed(1) + '"></i></span><span>' + esc(step.elapsedMs) + " ms" + (step.ok ? "" : " ✕") + "</span></div>";
    }).join("");
    const issue = h.status === "healthy" ? null
      : h.status === "stale" && !h.failedStep ? { tone: "idle", title: tr("探测样本已超过 15 分钟"),
          lines: [esc(h.repair || tr("探测只在会话调用 bridge_health 时按需运行，旧样本不代表当前故障。"))] }
      : { tone: stale ? "idle" : tone, title: tr("{0} 失败{1}", (stale ? tr("上次结果：") : "") + (STEP_NAMES[h.failedStep] ?? h.failedStep ?? tr("探测")), h.consecutiveFailures ? tr("（连续 {0} 次）", h.consecutiveFailures) : ""),
          lines: [(h.errorCode ? "<code>" + esc(h.errorCode) + "</code> " : "") + esc(h.error ?? ""), h.repair ? esc(h.repair) : "",
            stale ? tr("这是 {0}的结果，不代表当前状态。探测只在会话调用 bridge_health 时运行。", esc(ago(h.checkedAt))) : ""].filter(Boolean), raw: true };
    return '<article class="app-card ' + tone + '"><div class="app-head">' + monogram(id) + '<div class="names"><b>' + esc(appName(id)) + "</b><small>" + tr("{0} · 共 {1} ms", esc(ago(h.checkedAt)), esc(h.elapsedMs ?? "—")) + "</small></div>" + badge(tone, label) + '</div><div class="probe-steps">' + stepRows + "</div>" + issueHtml(id, issue) + "</article>";
  }).join("");
}
/* ---------- MCP + skill setup ---------- */
const short = (rev) => (rev ? String(rev).slice(0, 8) : "—");
// Paths under the user's home are shown as ~\...; the full path stays in the tooltip.
const tilde = (file) => {
  const home = state.setup?.home;
  return home && file && String(file).toLowerCase().startsWith(home.toLowerCase()) ? "~" + String(file).slice(home.length) : String(file ?? "");
};
const pathCode = (file) => '<code title="' + esc(file) + '">' + esc(tilde(file)) + "</code>";
const MCP_STATES = {
  current: [tr("已是当前版本"), "ok"], outdated: [tr("需要更新"), "warn"], missing: [tr("未配置"), "warn"], unreadable: [tr("无法读取"), "bad"],
  "not-installed": [tr("插件未安装"), "idle"], "not-applicable": [tr("不适用"), "idle"],
};
const SKILL_STATES = {
  current: [tr("已是当前版本"), "ok"], outdated: [tr("需要更新"), "warn"], missing: [tr("未安装"), "warn"], modified: [tr("被改动"), "warn"], unmanaged: [tr("同名 skill 非本项目"), "bad"],
};
const SKILL_TARGETS = { claude: "~/.claude/skills", agents: tr("~/.agents/skills（Codex 与 DeepSeek 共用）"), antigravity: tr("Antigravity 插件 skills/") };
const CHANGE_TITLES = {
  "mcp-config": (c) => tr("{0} MCP 配置", appName(c.app)),
  "cc-switch": () => tr("cc-switch 登记"),
  "antigravity-plugin": () => tr("Antigravity 插件（MCP 与 skill）"),
  "deepseek-plugin": () => tr("DeepSeek Harness 插件（桥接工具）"),
  skill: (c) => "desktop-bridge skill · " + (SKILL_TARGETS[c.target] ?? c.target),
};
function setupPending(plan) {
  return (plan?.changes ?? []).length;
}
function versionCell(states, row, configured, current) {
  const [label, tone] = states[row?.state] ?? [row?.state ?? tr("未知"), "idle"];
  const pending = row?.pending && row.state === "current" ? badge("warn", tr("路径待更新")) : "";
  const versions = configured || row?.state === "outdated" || row?.state === "current"
    ? '<div class="setup-versions"><code>' + esc(short(configured)) + "</code> → <code>" + esc(short(current)) + "</code></div>" : "";
  return badge(tone, label) + pending + (row?.ccSwitchPending ? badge("warn", tr("cc-switch 待同步")) : "") + versions +
    (row?.error ? '<div class="err">' + esc(row.error) + "</div>" : "") + (row?.note ? '<div class="muted small">' + esc(row.note) + "</div>" : "");
}
function diffHtml(diff) {
  const lines = String(diff ?? "").replace(/\n$/, "").split(/\r?\n/).map((line) => {
    const cls = line.startsWith("+++") || line.startsWith("---") ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    return '<span class="' + cls + '">' + esc(cls === "meta" ? line.slice(0, 4) + tilde(line.slice(4)) : line) + "</span>";
  });
  return '<pre class="diff">' + lines.join("\n") + "</pre>";
}
function changeHtml(change) {
  const title = (CHANGE_TITLES[change.kind] ?? (() => change.kind))(change);
  let body = "";
  if (change.kind === "skill") {
    body = '<p class="muted small">' + esc({ create: tr("新建"), "backup-and-replace": tr("备份后替换") }[change.action] ?? change.action) + " · " +
      esc(SKILL_STATES[change.state]?.[0] ?? change.state) + " · <code>" + esc(short(change.installedRevision)) + "</code> → <code>" + esc(short(change.revision)) + "</code><br>" + pathCode(change.path) + "</p>";
  } else {
    body = (change.summary ? '<p class="muted small">' + esc(change.summary) + "</p>" : "") + diffHtml(change.diff);
  }
  return '<details class="setup-change"' + (change.kind === "skill" ? "" : " open") + "><summary><b>" + esc(title) + '</b> <span class="muted small">' + esc(tilde(change.path)) + "</span></summary>" + body + "</details>";
}
function renderSetup() {
  const plan = state.setup;
  const pending = setupPending(plan), errorsList = plan?.errors ?? [];
  const tone = state.setupError || errorsList.length ? "bad" : !plan ? "idle" : pending ? "warn" : "ok";
  const title = state.setupError ? tr("无法检查接入配置") : !plan ? (state.setupLoading ? tr("正在检查接入配置…") : tr("尚未检查")) :
    errorsList.length ? tr("有配置无法自动处理") : pending ? tr("{0} 项待安装或更新", pending) : tr("MCP 配置与 skill 均为当前版本");
  const apps = plan ? Object.values(plan.apps) : [];
  const mcpCurrent = apps.filter((a) => a.mcp.state === "current" && !a.mcp.pending).length, mcpTotal = apps.filter((a) => !["not-applicable", "not-installed"].includes(a.mcp.state)).length;
  const skillCurrent = apps.filter((a) => a.skill.state === "current").length;
  $("setup-summary").innerHTML =
    '<div class="headline ' + tone + '"><span class="glyph">' + icon(tone === "ok" ? "check" : tone === "idle" ? "minus" : "alert") + "</span><div><b>" + esc(title) + "</b><small>" + esc(state.setupError || (plan ? tr("检查于 {0}", time(plan.checkedAt)) : tr("打开本页时检查"))) + '</small></div></div><div class="kpi"><span>' + tr("当前客户端版本") + '</span><b class="mono">' + esc(short(plan?.clientRevision)) + '</b></div><div class="kpi"><span>' + tr("当前 skill 版本") + '</span><b class="mono">' + esc(short(plan?.skillRevision)) + '</b></div><div class="kpi' + (plan && (mcpCurrent < mcpTotal || skillCurrent < apps.length) ? " warn" : "") + '"><span>' + tr("已是当前版本") + "</span><b>" + (plan ? mcpCurrent + "<small> / " + mcpTotal + " MCP</small> · " + skillCurrent + "<small> / " + apps.length + " skill</small>" : "—") + "</b></div>";
  const order = ORDER.filter((id) => plan?.apps?.[id]);
  $("setup-rows").innerHTML = order.map((id) => {
    const row = plan.apps[id];
    const where = [row.mcp.file, row.skill.path].filter(Boolean).map(pathCode).join("<br>");
    const skillVersions = { ...row.skill, pending: false };
    return "<tr><td>" + monogram(id) + " <b>" + esc(appName(id)) + "</b></td><td>" + versionCell(MCP_STATES, row.mcp, row.mcp.configuredRevision, row.mcp.currentRevision) +
      "</td><td>" + versionCell(SKILL_STATES, skillVersions, row.skill.installedRevision, row.skill.revision) +
      (row.skill.action === "skip" ? '<div class="muted small">' + esc(row.skill.reason ?? "") + "</div>" : "") + '</td><td class="setup-where">' + where + "</td></tr>";
  }).join("") || '<tr><td colspan="4" class="empty">' + (state.setupLoading ? tr("正在检查…") : tr("没有数据")) + "</td></tr>";
  $("setup-changes").innerHTML = errorsList.map((e) => '<p class="detail-error">' + esc(e) + "</p>").join("") +
    ((plan?.changes ?? []).map(changeHtml).join("") || (plan ? '<p class="empty">' + tr("没有需要改动的内容。") + "</p>" : ""));
  $("setup-apply").disabled = locked() || state.setupLoading || !pending || errorsList.length > 0;
  $("setup-apply").textContent = pending ? tr("全部安装 / 更新（{0} 项）", pending) : tr("全部安装 / 更新");
  $("setup-reload-codex").disabled = locked();
  $("setup-check").disabled = state.setupLoading || locked();
}
async function loadSetup() {
  if (state.setupLoading) return;
  state.setupLoading = true;
  renderSetup();
  try {
    const plan = await window.bridge.setup("plan");
    state.setup = { ...plan, checkedAt: new Date().toISOString() };
    state.setupError = "";
  } catch (e) {
    state.setupError = e.message;
  } finally {
    state.setupLoading = false;
    render();
  }
}
$("setup-check").onclick = () => { $("setup-result").textContent = ""; loadSetup(); };
$("setup-apply").onclick = async () => {
  if (locked() || !state.setup) return;
  state.busy = true;
  syncMaintenanceControls();
  render();
  $("setup-result").textContent = tr("正在写入配置与 skill…");
  try {
    const result = await window.bridge.setup("apply", state.setup.planId);
    state.setup = { ...result.status, checkedAt: new Date().toISOString() };
    const backups = [result.results?.mcp?.backupDirectory, result.results?.antigravity?.backupDirectory].filter(Boolean);
    $("setup-result").textContent = tr("已应用 {0} 项改动。{1}{2}", result.applied, backups.length ? tr("备份：{0}。", backups.map(tilde).join(tr("、"))) : "", result.status.changes.length ? tr("仍有 {0} 项未完成，请检查。", result.status.changes.length) : tr("下一步：让已运行的会话加载新配置。"));
    if (result.results?.mcp) $("setup-reload").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    $("setup-result").textContent = e.message;
    state.setup = null;
    void loadSetup();
  } finally {
    state.busy = false;
    syncMaintenanceControls();
    render();
  }
};
$("setup-reload-codex").onclick = async () => {
  if (locked()) return;
  state.busy = true;
  syncMaintenanceControls();
  render();
  $("setup-reload-result").textContent = tr("正在请求 Codex 全局重载 MCP…");
  try {
    const result = await window.bridge.setup("reload-codex");
    $("setup-reload-result").textContent = tr("Codex 已重新加载 MCP{0}。各会话下一次调用 bridge_self 时可核验新的客户端版本。", result?.reloads ? tr("（第 {0} 次）", result.reloads) : "");
  } catch (e) {
    $("setup-reload-result").textContent = tr("未能重载：{0}。有会话运行中、待审批或存在受保护会话时会推迟，空闲后再试。", e.message);
  } finally {
    state.busy = false;
    syncMaintenanceControls();
    render();
  }
};

/* ---------- Multi-machine view ---------- */
// Exposure actions (src/relay/exposure.mjs §10), in display order.
const EXPOSURE_ACTIONS = [
  ["list", tr("列出"), tr("出现在对方的会话列表里")],
  ["read", tr("读取"), tr("对方可读取该会话最近最多 20 轮")],
  ["message", tr("投递"), tr("对方可向该会话发送消息")],
];
function command(text) {
  return '<div class="command"><code>' + esc(text) + '</code><button class="icon-button" data-copy-text="' + esc(text) + '" title="' + tr("复制命令") + '" aria-label="' + tr("复制命令") + '">' + icon("copy") + "</button></div>";
}
function renderMesh() {
  const relay = state.relay, phase = relayPhase();
  if (!relay) {
    $("mesh").innerHTML = '<div class="lead ' + (state.relayError ? "bad" : "idle") + '"><span>' + tr("多机线路") + "</span><b>" + (state.relayError ? tr("无法读取") : tr("正在读取")) + "</b><small>" + esc(state.relayError) + "</small></div><div></div><div></div><div></div>";
    return;
  }
  const status = relay.statusAt ? tr("状态更新于 {0}", ago(relay.statusAt)) : relay.heartbeatAgeMs != null ? tr("链路心跳 {0} 秒前", Math.round(relay.heartbeatAgeMs / 1000)) : tr("尚无链路状态");
  $("mesh").innerHTML =
    '<div class="lead ' + esc(phase.tone === "remote" ? "" : phase.tone) + '"><span>' + tr("多机线路") + "</span><b>" + esc(phase.label) + "</b><small>" + esc(phase.sub) + "</small></div><div><span>" + tr("本机节点") + "</span><b>" + esc(relay.self?.name ?? tr("尚未创建")) + '</b><small class="mono" title="' + esc(relay.self?.nodeId ?? "") + '">' + esc(relay.self?.nodeId ?? tr("运行 relay init 后生成")) + "</small></div><div><span>" + tr("中继") + "</span><b>" + esc(relay.relayHost ?? tr("未配置")) + "</b><small>" + esc(relay.rosterVersion != null ? tr("名册第 {0} 版", relay.rosterVersion) : relay.meshId ? tr("已入网") : tr("尚未入网")) + "</small></div><div><span>" + tr("其他机器在线") + '</span><b class="num">' + (joined() ? relay.online + " / " + relay.nodes.length : "—") + "</b><small>" + esc(status) + "</small></div>";
}
function renderGuide() {
  const relay = state.relay, phase = relay?.phase;
  const show = !!relay && ["not_initialized", "not_enrolled", "link_stopped", "link_starting"].includes(phase);
  $("relay-guide").hidden = !show;
  if (!show) return;
  const order = ["not_initialized", "not_enrolled", "link"], at = phase.startsWith("link") ? 2 : order.indexOf(phase);
  const host = relay.relayHost ?? "<" + tr("中继域名") + ">";
  const svc = relay.service;
  const steps = [
    [tr("生成本机身份"), tr("为这台机器创建节点密钥并记录中继地址。名称会出现在其他机器的名册里。"),
      command("desktop-agent-bridge relay init --name <" + tr("名字") + "> --relay wss://" + host + "/v1/link --origin https://" + host)],
    [tr("加入 mesh"), tr("命令会打印一个入网链接，15 分钟内在控制端手机上打开并用 passkey 确认。链接里只有公钥和一次性码。"),
      command("desktop-agent-bridge relay enroll")],
    [tr("启动中继链路"), svc ? tr("监督器中的 relay-link 状态：{0}{1}。持续异常时到「健康」页查看后台服务。", SERVICE_STATES[svc.state]?.[0] ?? svc.state ?? tr("未知"), svc.lastError ? tr("（{0}）", svc.lastError) : "")
      : tr("入网后监督器会自动启动 relay-link（不占用新的本机端口），连上中继后这里会显示名册里的其他机器。"), ""],
  ];
  $("relay-guide-title").textContent = at < 2 ? tr("让这台机器加入多机线路") : tr("等待中继链路就绪");
  $("relay-steps").innerHTML = steps.map(([title, note, extra], i) =>
    '<li class="' + (i < at ? "done" : i === at ? "current" : "") + '"><b>' + esc(title) + "</b><p>" + esc(note) + "</p>" + (i === at ? extra : "") + "</li>").join("");
}
function renderNodes() {
  const relay = state.relay, nodes = relay?.nodes ?? [];
  $("node-count").textContent = joined() ? tr("{0} 台", nodes.length) : "";
  $("node-rows").innerHTML = nodes.map((node) => {
    const related = state.rows.filter((row) => row.from?.node === node.nodeId || row.to?.node === node.nodeId);
    return '<tr><td><span class="node-name"><span class="dot' + (node.online ? " remote" : "") + '"></span>' + esc(node.name) + '</span></td><td><span class="uid" title="' + esc(node.nodeId) + '">' + esc(node.nodeId.slice(0, 14)) + '…</span> <button class="link" data-copy-text="' + esc(node.nodeId) + '">' + tr("复制") + "</button></td><td>" + badge(node.online ? "remote" : "idle", node.online ? tr("在线") : tr("离线")) + '</td><td class="num">' + related.length + "</td><td><time>" + (related[0] ? time(related[0].createdAt) : "—") + "</time></td></tr>";
  }).join("") || '<tr><td colspan="5" class="empty">' + (!joined() ? tr("加入多机线路后，这里列出名册里的其他机器") : ["connected", "offline"].includes(relay.phase) ? tr("名册里还没有其他机器") : tr("中继链路就绪后，这里列出名册里的其他机器")) + "</td></tr>";
  const cross = state.rows.filter((row) => row.crossNode).slice(0, 8);
  $("relay-recent").innerHTML = cross.length ? '<table class="table compact"><tbody>' + cross.map(rowHtml).join("") + "</tbody></table>" : '<p class="empty">' + tr("还没有跨机消息") + "</p>";
}
function peerChip(peer) {
  if (peer === "*") return '<span class="chip remote">' + tr("所有节点") + "</span>";
  const known = state.relay?.nodes?.find((node) => node.name === peer || node.nodeId === peer);
  return '<span class="chip' + (known ? " remote" : "") + '" title="' + esc(known ? known.nodeId : tr("名册里没有这个节点")) + '">' + esc(known ? known.name : peer) + "</span>";
}
function renderExposureView() {
  const exposure = state.relay?.exposure;
  $("exposure-edit").disabled = !state.relay || locked() || !!state.exposureDraft;
  if (!exposure) { $("exposure-view").innerHTML = '<p class="empty">' + tr("正在读取") + "</p>"; return; }
  const note = '<p class="muted small">' + tr("受保护会话（当前 {0} 个）始终不共享。", exposure.protectedCount) + "</p>";
  if (exposure.error) {
    $("exposure-view").innerHTML = '<p class="detail-error"><b>' + tr("共享设置无法读取") + "</b>" + tr("{0}。路由按出错处理，远程节点目前列不出也投递不了本机会话。编辑并保存会替换这个文件。", esc(exposure.error)) + "</p>" + note;
    return;
  }
  const mode = "<p>" + (exposure.restrictNodes ? badge("warn", tr("只共享清单里的会话")) : badge("ok", tr("全部共享")) + ' <span class="muted small">' + tr("其他机器可以访问全部会话{0}。", exposure.rules.length ? tr("；下面的规则目前只对控制端起作用") : "") + "</span>") + "</p>";
  $("exposure-view").innerHTML = mode + (exposure.rules.length ? '<div class="rules">' + exposure.rules.map((rule) =>
    '<dl class="rule"><dt>' + tr("来自") + "</dt><dd>" + rule.peers.map(peerChip).join("") + "</dd><dt>" + tr("应用") + "</dt><dd>" + tag(rule.app) + "</dd><dt>" + tr("允许") + "</dt><dd>" + EXPOSURE_ACTIONS.filter(([key]) => rule.allow.includes(key)).map(([key, label, note]) => '<span class="chip" title="' + esc(note) + '">' + esc(label) + "</span>").join("") + "</dd>" + (rule.threads ? "<dt>" + tr("会话") + "</dt><dd>" + rule.threads.map((id) => "<code>" + esc(id) + "</code>").join("") + "</dd>" : "") + (rule.projects ? "<dt>" + tr("项目目录") + "</dt><dd>" + rule.projects.map((dir) => "<code>" + esc(dir) + "</code>").join("") + "</dd>" : "") + "</dl>").join("") + "</div>"
    : exposure.restrictNodes ? '<p class="empty">' + tr("清单为空：其他机器看不到，也投递不了这台机器上的任何会话。") + "</p>" : "") + note;
}
const toDraft = (rule) => ({ peers: rule.peers.join(", "), app: rule.app, ...Object.fromEntries(EXPOSURE_ACTIONS.map(([key]) => [key, rule.allow.includes(key)])),
  threads: (rule.threads ?? []).join("\n"), projects: (rule.projects ?? []).join("\n") });
const draftConfig = () => ({ version: 1, restrictNodes: state.exposureRestrict, rules: state.exposureDraft.map((rule) => ({
  peers: rule.peers.split(/[,，\s]+/), app: rule.app, allow: EXPOSURE_ACTIONS.map(([key]) => key).filter((key) => rule[key]),
  threads: rule.threads.split(/[\n,，]+/), projects: rule.projects.split(/\n+/),
})) });
function renderExposureEditor() {
  const editing = !!state.exposureDraft;
  $("exposure-editor").hidden = !editing;
  $("exposure-view").hidden = editing;
  if (!editing) return;
  $("exposure-restrict").checked = state.exposureRestrict;
  $("peer-options").innerHTML = ['<option value="*">' + tr("所有节点") + "</option>", ...(state.relay?.nodes ?? []).map((node) => '<option value="' + esc(node.name) + '">' + esc(node.nodeId) + "</option>")].join("");
  $("exposure-rules").innerHTML = state.exposureDraft.map((rule, i) =>
    '<div class="rule-edit" data-rule="' + i + '"><label>' + tr("来自哪些节点") + '<input type="text" data-field="peers" list="peer-options" value="' + esc(rule.peers) + '" placeholder="' + tr("节点名称或 ID，用逗号分隔；* 表示所有节点") + '" /></label><label>' + tr("应用") + '<select data-field="app">' + ORDER.map((id) => '<option value="' + id + '"' + (rule.app === id ? " selected" : "") + ">" + esc(appName(id)) + "</option>").join("") + '</select></label><div class="wide"><span class="muted small">' + tr("允许") + '</span><div class="checks">' + EXPOSURE_ACTIONS.map(([key, label, note]) =>
      '<label title="' + esc(note) + '"><input type="checkbox" data-field="' + key + '"' + (rule[key] ? " checked" : "") + " />" + esc(label) + "<small>" + esc(note) + "</small></label>").join("") + "</div></div><label>" + tr("会话 ID（每行一个）") + '<textarea data-field="threads" rows="3">' + esc(rule.threads) + "</textarea></label><label>" + tr("项目目录（每行一个，包含子目录）") + '<textarea data-field="projects" rows="3">' + esc(rule.projects) + '</textarea></label><div class="rule-foot"><span class="muted small">' + tr("规则 {0}", i + 1) + '</span><button class="ghost" data-remove-rule="' + i + '">' + tr("删除这条规则") + "</button></div></div>").join("") ||
    '<p class="empty">' + tr("没有规则。{0}", state.exposureRestrict ? tr("保存后其他机器看不到本机任何会话。") : tr("其他机器仍可访问全部会话。")) + "</p>";
  $("exposure-save").disabled = locked();
}
function exposureResult(tone, html) {
  const box = $("exposure-result");
  box.hidden = !html;
  box.className = "check-result " + tone;
  box.innerHTML = html;
}
function startExposureEdit() {
  if (!state.relay || state.exposureDraft) return;
  state.exposureDraft = state.relay.exposure.rules.map(toDraft);
  state.exposureRestrict = state.relay.exposure.restrictNodes === true;
  state.exposureBase = state.relay.exposure.revision;
  exposureResult("", "");
  renderExposureView();
  renderExposureEditor();
}
function stopExposureEdit() {
  state.exposureDraft = null;
  state.exposureBase = null;
  exposureResult("", "");
  renderExposureView();
  renderExposureEditor();
}
$("exposure-edit").onclick = startExposureEdit;
$("exposure-cancel").onclick = stopExposureEdit;
$("exposure-restrict").onchange = (e) => {
  state.exposureRestrict = e.target.checked;
  exposureResult("", "");
  renderExposureEditor();
};
$("exposure-add").onclick = () => {
  state.exposureDraft.push({ peers: "", app: "codex", list: false, read: false, message: true, threads: "", projects: "" });
  renderExposureEditor();
  $("exposure-rules").lastElementChild?.querySelector("input")?.focus();
};
$("exposure-rules").addEventListener("input", (e) => {
  const field = e.target.dataset.field, rule = state.exposureDraft?.[e.target.closest("[data-rule]")?.dataset.rule];
  if (!field || !rule) return;
  rule[field] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
  exposureResult("", "");
});
$("exposure-rules").addEventListener("click", (e) => {
  const remove = e.target.closest("[data-remove-rule]");
  if (!remove) return;
  state.exposureDraft.splice(Number(remove.dataset.removeRule), 1);
  renderExposureEditor();
});
$("exposure-check").onclick = async () => {
  try {
    const result = await window.bridge.relayExposure("validate", draftConfig());
    if (!result.ok) return exposureResult("bad", "<b>" + tr("不能保存：") + "</b>" + esc(result.error));
    exposureResult("ok", "<b>" + tr("格式正确。{0}", state.exposureRestrict ? tr("其他机器和控制端只能访问：") : tr("其他机器全部共享，控制端只能访问：")) + "</b>" + (result.rules.length ? "<ul>" + result.rules.map((line) => "<li>" + esc(line) + "</li>").join("") + "</ul>" : state.exposureRestrict ? tr("没有规则，其他机器看不到任何会话。") : tr("其他机器可以访问全部会话，受保护的除外。")));
  } catch (e) { exposureResult("bad", esc(e.message)); }
};
$("exposure-save").onclick = async () => {
  if (locked()) return;
  $("exposure-save").disabled = true;
  try {
    const result = await window.bridge.relayExposure("save", draftConfig(), state.exposureBase);
    if (result.saved) { state.relay = result.relay; stopExposureEdit(); toast(tr("共享设置已保存，立即生效。")); render(); return; }
    if (result.cancelled) return;
    if (result.conflict) { await loadRelay(); state.exposureBase = state.relay?.exposure.revision ?? state.exposureBase; }
    exposureResult("bad", "<b>" + tr("没有保存：") + "</b>" + esc(result.error));
  } catch (e) { exposureResult("bad", "<b>" + tr("没有保存：") + "</b>" + esc(e.message)); }
  finally { $("exposure-save").disabled = locked(); }
};
$("relay-all-messages").onclick = () => { state.crossOnly = true; state.filter = ""; page("messages"); };
function renderRelay() {
  renderMesh();
  renderGuide();
  renderNodes();
  renderExposureView();
  if (!state.exposureDraft) renderExposureEditor();
}
/* ---------- Status lamps: the title bar says whether the system is well ---------- */
function lamp(target, tone, name, value) {
  return '<button class="lamp ' + esc(tone) + (state.page === target ? " active" : "") + '" data-page="' + target + '"><i class="dot"></i><span>' + esc(name) + "</span><b>" + esc(value) + "</b></button>";
}
function renderNav() {
  const snap = state.snapshot, c = counts(), phase = relayPhase();
  const ids = appIds(), diagnoses = ids.map(diagnose);
  const appIssues = diagnoses.filter((d) => ["warn", "bad"].includes(d.tone));
  const services = serviceStates(snap?.supervisor);
  const pending = setupPending(state.setup);
  $("lamps").innerHTML =
    lamp("messages", state.queueError ? "bad" : c.issue ? "warn" : "ok", tr("路由"), state.queueError ? tr("离线") : c.issue ? tr("{0} 条需检查", c.issue) : c.pending ? tr("{0} 条在途", c.pending) : tr("在线")) +
    lamp("health", !snap ? "idle" : !snap.supervisor ? "bad" : services.unhealthy ? "warn" : "ok", tr("服务"), !snap ? tr("检查中") : !snap.supervisor ? tr("监督器不可用") : services.text) +
    lamp("compat", !snap ? "idle" : appIssues.some((d) => d.tone === "bad") ? "bad" : appIssues.length ? "warn" : "ok", tr("适配"), !snap ? tr("检查中") : appIssues.length ? tr("{0} 个应用需处理", appIssues.length) : tr("{0} 个应用就绪", ids.length)) +
    lamp("setup", state.setupError || state.setup?.errors?.length ? "bad" : !state.setup ? "idle" : pending ? "warn" : "ok", tr("接入"), state.setupError ? tr("无法检查") : !state.setup ? tr("检查中") : pending ? tr("{0} 项待更新", pending) : tr("当前版本")) +
    lamp("relay", !phase ? "idle" : phase.tone, tr("中继"), state.relayError ? tr("无法读取") : !phase ? tr("读取中") : joined() && state.relay.phase === "connected" ? tr("{0} / {1} 台在线", state.relay.online, state.relay.nodes.length) : phase.label);
  $("checked-at").textContent = snap?.checkedAt ? tr("检查于 {0}", ago(snap.checkedAt)) : "";
}
// Renaming signs a new roster with this machine's software controller; machines without one only show the name.
const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
let nodeNameBusy = false, nodeNameError = "";
function renderNodeName() {
  const input = $("node-name"), self = state.relay?.self, can = !!state.relay?.canRename;
  if (document.activeElement !== input && !nodeNameBusy) input.value = self?.name ?? "";
  const draft = input.value.trim(), changed = !!self && draft !== self.name;
  input.disabled = !self || !can || nodeNameBusy;
  $("node-name-save").disabled = input.disabled || !changed || !NODE_NAME.test(draft);
  $("node-name-save").textContent = nodeNameBusy ? tr("正在签发…") : tr("改名");
  const note = $("node-name-note");
  note.classList.toggle("bad", !!nodeNameError || (changed && !NODE_NAME.test(draft)));
  note.textContent = nodeNameError || (!self ? tr("本机还没有加入多机线路") : !can ? tr("名称写在主控签名的名册里。本机还没有主控：运行 relay controller join --name") + " <" + tr("名字") + "> " + tr("建一个，再在已有主控的机器上用 add-controller 把它加入名册") :
    changed && !NODE_NAME.test(draft) ? tr("只能用字母、数字、点、下划线和连字符，以字母或数字开头") :
    changed ? tr("改名会签发新版名册并通知所有机器；本机 ID 和密钥不变") : tr("其他机器和中继里显示的名字"));
}
$("node-name").addEventListener("input", () => { nodeNameError = ""; renderNodeName(); });
$("node-name-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("node-name").value.trim();
  if (!NODE_NAME.test(name) || nodeNameBusy) return;
  nodeNameBusy = true; nodeNameError = ""; renderNodeName();
  try {
    const result = await window.bridge.relayRename(name);
    if (!result?.ok) nodeNameError = tr("改名失败：{0}", result?.error ?? tr("未知错误"));
    else if (result.relay) state.relay = result.relay;
  } catch (error) { nodeNameError = tr("改名失败：{0}", error.message); }
  nodeNameBusy = false; $("node-name").blur(); renderNodeName(); renderAbout();
});
function renderAbout() {
  renderNodeName();
  const snap = state.snapshot ?? {};
  $("about").innerHTML = [
    [tr("控制台"), "Desktop Agent Bridge Console"],
    [tr("已安装 MCP 版本"), snap.installedRevision ?? "—"],
    [tr("已接入应用"), appIds().map(appName).join(tr("、")) || "—"],
    [tr("本机节点"), state.relay?.self ? tr("{0}（{1}）", state.relay.self.name, state.relay.self.nodeId) : tr("未加入多机线路")],
    [tr("监督器启动"), snap.supervisor ? time(snap.supervisor.startedAt) : "—"],
  ].map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("");
}
// The page CSP forbids inline style attributes; apply data-driven styles through CSSOM.
function hydrate() {
  document.querySelectorAll("[data-hue]").forEach((el) => el.style.setProperty("--hue", el.dataset.hue));
  document.querySelectorAll("[data-n]").forEach((el) => el.style.setProperty("--n", el.dataset.n));
  document.querySelectorAll("[data-w]").forEach((el) => (el.style.width = el.dataset.w + "%"));
  document.querySelectorAll("[data-sw]").forEach((el) => el.style.setProperty("--sw", el.dataset.sw));
}

/* ---------- Inspector: whatever is selected in the space, explained ---------- */
const STEP_LABELS = { queued: tr("已入队"), received: tr("经中继收到"), relayed: tr("已交给中继"), accepted: tr("对方节点已接收"), delivered: tr("桌面接受"), acknowledged: tr("对方确认读取"), replied: tr("已回复") };
const REMOTE_STEPS = ["received", "relayed", "accepted"];
let detailRequest = 0;
// Fallback track from the queue row; the main process adds relay stages and timing.
function rowSteps(r) {
  return [
    { key: r.from?.node ? "received" : "queued", at: r.createdAt, reached: true },
    { key: "delivered", at: r.deliveredAt, reached: !!r.deliveredAt },
    { key: "acknowledged", at: r.acknowledgedAt, reached: !!r.acknowledgedAt },
    ...(r.replyId ? [{ key: "replied", at: null, reached: true }] : []),
  ];
}
function endpointBlock(address, nodeName, side) {
  const where = address?.node ? tr("节点 {0}", nodeLabel(address.node, nodeName)) : tr("本机");
  const title = sessionTitle(address);
  return '<button class="end" data-session="' + esc(sessionKey(address)) + '"><small>' + esc(tr("{0}，{1}", side, where)) + "</small>" + tag(address?.app ?? "?") +
    (title ? '<span class="end-title" title="' + esc(title) + '">' + esc(title) + "</span>" : "") + '<span class="uid" title="' + esc(address?.threadId ?? "") + '">' + esc(address?.threadId ?? "—") + "</span></button>";
}
function msgItem(r) {
  return '<button class="msg" data-id="' + esc(r.id) + '"><span class="msg-title">' + esc(rowTitle(r)) + "</span>" + stagePill(r) +
    '<span class="msg-route">' + esc(routeText(r)) + "</span><time>" + time(r.createdAt) + "</time></button>";
}
function msgList(rows, empty, scope) {
  if (!rows.length) return '<p class="empty">' + esc(empty) + "</p>";
  const shown = rows.slice(0, 12);
  return '<div class="msgs">' + shown.map(msgItem).join("") + "</div>" +
    (rows.length > shown.length || scope ? '<button class="link" data-ledger="' + esc(JSON.stringify(scope ?? {})) + '">' + tr("在台账中查看全部 {0} 条", rows.length) + "</button>" : "");
}
function inspHead(kicker, title, extra = "") {
  return '<header class="insp-head">' + (state.sel ? '<button class="link back" data-clear>' + (state.returnTo ? tr("‹ 返回{0}", PAGES[state.returnTo][0]) : tr("‹ 概览")) + "</button>" : "") +
    "<small>" + esc(kicker) + "</small><h2>" + title + "</h2>" + extra + "</header>";
}
function inspectMessage(id) {
  const r = state.rows.find((x) => x.id === id);
  if (!r) return inspHead(tr("消息"), tr("这条消息已不在队列中")) + '<p class="muted">' + tr("它可能已被删除。") + "</p>";
  const d = state.detail?.id === id ? state.detail : null;
  const steps = d?.steps ?? rowSteps(r), failed = group(r.stage) === "issue", code = d?.errorCode ?? r.errorCode;
  const waiting = PENDING.includes(r.stage), firstOpen = steps.findIndex((step) => !step.reached);
  const track = steps.map((step, i) => '<li class="' + (step.reached ? "reached" : waiting && i === firstOpen ? "next" : "") + (REMOTE_STEPS.includes(step.key) ? " remote" : "") + '"><span>' + esc(STEP_LABELS[step.key] ?? step.key) +
    (waiting && i === firstOpen ? "<em>" + tr("正在等这一步") + "</em>" : "") + "</span><time>" + (step.at ? time(step.at) : "") + "</time></li>").join("") +
    (failed ? '<li class="failed"><span>' + esc(stages[r.stage] ?? r.stage) + "<em>" + tr("停在这里") + "</em></span><time></time></li>" : "");
  const fields = [[tr("消息 ID"), r.id], [tr("调用方 ID"), r.callerId], [tr("队列状态"), r.jobStatus],
    ...(r.crossNode ? [[tr("线路"), r.from?.node ? tr("从另一台机器经中继送达本机") : tr("经中继发往另一台机器")]] : []),
    ...(d ? [[tr("需要回复"), d.expectReply ? tr("是") : tr("否")]] : []), ...(d?.taskVersion ? [[tr("任务版本"), d.taskVersion]] : []),
    ...(d?.expiresAt ? [[tr("过期时间"), time(d.expiresAt)]] : []), ...(r.review ? [[tr("处理结论"), r.review]] : []),
    ...(r.reviewedAt ? [[tr("处理时间"), time(r.reviewedAt)]] : []), ...(r.archivedAt ? [[tr("归档时间"), time(r.archivedAt)]] : [])];
  // A message whose outcome is unknown can be deleted only after the owner has recorded a conclusion.
  const deletable = typeof window.bridge.deleteMessage === "function" && !PENDING.includes(r.stage) && (r.stage !== "unknown" || !!r.reviewOutcome);
  const canReview = typeof window.bridge.reviewMessage === "function" && failed;
  const reviewForm = !canReview ? "" : r.reviewOutcome
    ? '<div class="detail-actions">' + (r.archivedAt ? "" : '<button class="secondary" data-review-archive="' + esc(r.id) + '">' + tr("归档") + '</button><button class="secondary" data-review-clear="' + esc(r.id) + '">' + tr("撤销结论") + "</button>") + "</div>"
    : '<form class="review" data-review="' + esc(r.id) + '"><b>' + tr("核对目标会话后，记录处理结论") + "</b>" + REVIEW_OUTCOMES.map(([value, label, hint]) => '<label><input type="radio" name="outcome" value="' + value + '" required><span>' + label + "<small>" + hint + "</small></span></label>").join("") + '<textarea name="note" maxlength="512" rows="2" placeholder="' + tr("备注（可选）：你核对到了什么") + '" aria-label="' + tr("备注") + '"></textarea><div class="detail-actions"><button class="primary">' + tr("记录结论") + '</button></div><p class="muted small">' + tr("只做记录，不会重发或重放这条消息。") + "</p></form>";
  if (!d) void loadDetail(id);
  return inspHead(kinds[r.kind] ?? r.kind, esc(r.callerId || tr("消息")), stagePill(r)) + '<div class="detail-route' + (r.crossNode ? " cross" : "") + '">' + endpointBlock(r.from, r.fromNodeName, tr("发出")) + '<span class="arrow">→</span>' + endpointBlock(r.to, r.toNodeName, tr("送往")) + '</div><ol class="track">' + track + "</ol>" + (r.reason || code ? '<p class="detail-error">' + (code ? "<b>" + esc(CODES[code] ?? code) + "</b>" : "") + esc(r.reason ? deliveryReason(r.reason) : code) + "</p>" : "") + reviewForm + '<dl class="facts">' + fields.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v || "—") + "</dd>").join("") + '</dl><div class="detail-actions"><button class="secondary" data-copy-text="' + esc(r.id) + '">' + tr("复制消息 ID") + "</button>" + (r.replyId ? '<button class="secondary" data-id="' + esc(r.replyId) + '">' + tr("查看关联回复") + "</button>" : "") + (deletable ? '<button class="secondary danger" data-delete="' + esc(r.id) + '">' + tr("删除消息") + "</button>" : "") + '</div><p class="muted" id="delete-result"></p>';
}
async function loadDetail(id) {
  if (typeof window.bridge.messageDetail !== "function") return;
  const ticket = ++detailRequest;
  try {
    const detail = await window.bridge.messageDetail(id);
    if (ticket === detailRequest && state.sel?.type === "message" && state.sel.id === id) { state.detail = detail; renderInspector(); }
  } catch {} // the queue row is enough to show the record
}
const rowsAt = (test) => state.rows.filter((row) => test(sessionKey(row.from)) || test(sessionKey(row.to)));
function inspectSession(key) {
  const address = sessionAddress(key), app = address.app, node = address.node ?? "", thread = address.threadId, rows = rowsAt((place) => place === key);
  const snap = state.snapshot ?? {}, worker = !node && (snap.workers ?? []).find((w) => w.app === app && w.threadId === thread);
  const facts = [[tr("所在机器"), node ? nodeName(node) : tr("本机{0}", state.relay?.self?.name ? tr("（{0}）", state.relay.self.name) : "")], [tr("应用"), appName(app)],
    ...(worker ? [[tr("MCP 进程"), tr("在线 · {0}", !worker.revision ? tr("版本未知") : worker.revision === snap.installedRevision ? tr("当前版本") : tr("建议重载"))]] : node ? [] : [[tr("MCP 进程"), tr("没有已核实的进程")]]),
    [tr("消息"), tr("{0} 条，其中 {1} 条在途", rows.length, rows.filter((row) => PENDING.includes(row.stage) && !row.review).length)]];
  return inspHead(tr("会话"), esc(sessionTitle(address) || appName(app) + " " + shortId(thread))) + '<div class="command"><code title="' + esc(thread) + '">' + esc(thread) + '</code><button class="icon-button" data-copy-text="' + esc(thread) + '" title="' + tr("复制会话 ID") + '" aria-label="' + tr("复制会话 ID") + '">' + icon("copy") + '</button></div><dl class="facts">' + facts.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl><h3>" + tr("经过这个会话的消息") + "</h3>" + msgList(rows, tr("还没有消息"), { search: thread });
}
const pairRows = (ids) => { const set = new Set(ids); return state.rows.filter((row) => set.has([Hive.placeOf(row.from), Hive.placeOf(row.to)].sort().join("~"))); };
function sessionState(s) {
  return s.issue ? [tr("需检查"), "var(--bad)"] : s.pending ? [tr("{0} 条在途", s.pending), "var(--honey-ink)"] : s.unread ? [tr("{0} 条未读", s.unread), "var(--ink)"] : [tr("空闲"), "var(--sub)"];
}
function inspectCell(key) {
  const model = buildHive(), cell = [...(model?.cells ?? []), ...(model?.closed ?? [])].find((c) => c.key === key);
  if (!cell) return inspHead(tr("应用"), tr("已不在蜂巢盘上"));
  if (!cell.app) return inspectMachine(cell.node);
  if (cell.app === "gemini" && !cell.node) return inspectGemini();
  const icons = boardIcons(), remote = !!cell.node, node = remote ? state.relay?.nodes?.find((n) => n.nodeId === cell.node) : null;
  const d = remote ? null : diagnose(cell.app);
  const status = remote ? badge(node?.online && node.apps?.[cell.app]?.running !== false ? "remote" : "idle", !node?.online ? tr("离线") : node.apps?.[cell.app]?.running === false ? tr("未打开") : tr("在线")) : badge(d.tone, d.label);
  const sessions = cell.sessions.slice(0, 40).map((s) => { const [label, ink] = sessionState(s);
    return '<button class="session-row" data-session="' + esc(s.key) + '"><span class="session-text"><b>' + esc(s.title || shortId(s.threadId)) + '</b><small class="mono">' + esc(shortId(s.threadId)) + '</small></span><span class="session-side"><span style="color:' + ink + '">' + esc(label) + "</span><small>" + tr("{0} 条", s.total) + "</small></span></button>"; }).join("");
  const actions = remote ? '<button class="secondary" data-machine="' + esc(cell.node) + '">' + tr("这台机器") + '</button><button class="secondary" data-page="relay">' + tr("多机与会话共享") + "</button>"
    : '<button class="secondary" data-page="compat">' + tr("适配包") + '</button><button class="secondary" data-page="health">' + tr("健康与服务") + '</button><button class="secondary" data-page="setup">' + tr("MCP 接入") + "</button>";
  return (inspHead(remote ? nodeName(cell.node) : tr("本机{0}", state.relay?.self?.name ? " · " + state.relay.self.name : ""), avatar(cell.app, icons) + " " + esc(cell.app ? appName(cell.app) : tr("这台机器")), status) +
    (remote ? "" : appCard(cell.app))) + '<p class="muted small">' + tr("今天 {0} 条往来，共 {1} 条{2}", cell.today, cell.total, remote ? tr("。只列出对方向本机开放、且有过往来的会话。") : tr("。")) + "</p><h3>" + tr("会话") + "</h3>" + (sessions ? '<div class="sessions">' + sessions + "</div>" : '<p class="empty">' + tr("还没有和它往来的会话。") + "</p>") + '<div class="detail-actions">' + actions + "</div>";
}
function inspectGemini() {
  const g = state.snapshot?.gemini, s = geminiState();
  const facts = g ? [[tr("支持的版本"), g.version], [tr("正在处理"), g.active], [tr("排队"), g.queued]] : [];
  const jobs = (g?.jobs ?? []).map((job) => { const [label, tone] = GEMINI_JOBS[job.state];
    return '<div class="session-row"><span class="session-text"><b>' + esc(GEMINI_KINDS[job.kind] ?? job.kind) + "</b><small>" + esc(ago(new Date(job.createdAt).toISOString())) + (job.code ? ' · <span class="mono">' + esc(job.code) + "</span>" : "") + '</small></span><span class="session-side">' + badge(tone, label) + "</span></div>"; }).join("");
  return inspHead(tr("本机{0}", state.relay?.self?.name ? " · " + state.relay.self.name : ""), avatar("gemini", boardIcons()) + " Gemini", badge(s.tone, s.label)) +
    '<p class="muted small">' + tr("供会话调用的生成工具：文字、图片和音乐。它不收发会话消息，生成会占用登录账号的额度。") + '</p><dl class="facts">' + facts.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl><h3>" + tr("最近任务") + "</h3>" +
    (jobs ? '<div class="sessions">' + jobs + "</div>" : '<p class="empty">' + tr("还没有任务。") + "</p>");
}
function inspectPair(id) {
  const p = buildHive()?.pairs.find((x) => x.id === id);
  if (!p) return inspHead(tr("往来"), tr("没有这一对的消息"));
  return inspHead(p.cross ? tr("跨机往来") : tr("本机往来"), esc(cellName(p.a) + " ⇄ " + cellName(p.b))) + '<p class="muted small">' + tr("今天 {0} 条，共 {1} 条{2}{3}。", p.today, p.total, p.pending ? tr("，{0} 条在途", p.pending) : "", p.issue ? tr("，{0} 条需检查", p.issue) : "") + "</p>" + msgList(pairRows([id]), tr("没有消息"));
}
function inspectLink(id) {
  const model = buildHive(), l = model?.links.find((x) => x.id === id);
  if (!l) return inspHead(tr("跨机"), tr("没有这条线"));
  const name = (mid) => model.machines.find((m) => m.id === mid)?.name ?? nodeLabel(mid);
  const pairs = l.pairs.map((pid) => model.pairs.find((p) => p.id === pid)).map((p) => '<button class="pair-row" data-pair="' + esc(p.id) + '"><i class="bar ' + (p.issue ? "bad" : "remote") + '"></i><span>' + esc(cellName(p.a) + " ⇄ " + cellName(p.b)) + "</span><b>" + p.today + "</b></button>").join("");
  return inspHead(tr("跨机"), esc(name(l.A) + " ⇄ " + name(l.B))) + '<p class="muted small">' + tr("今天 {0} 条，共 {1} 条，经端到端加密中继。", l.today, l.total) + '</p><div class="pairs">' + pairs + "</div><h3>" + tr("最近消息") + "</h3>" + msgList(pairRows(l.pairs), tr("没有消息"));
}
function inspectMachine(id) {
  const model = buildHive(), m = model?.machines.find((x) => x.id === id);
  if (!m) return inspHead(tr("机器"), tr("已不在名册中"));
  const icons = boardIcons(), cells = m.cells.map((key) => model.cells.find((c) => c.key === key)).filter((c) => c.app)
    .map((c) => '<button class="pair-row" data-cell="' + esc(c.key) + '">' + avatar(c.app, icons) + "<span>" + esc(appName(c.app)) + "</span><b>" + c.today + "</b></button>").join("");
  if (m.local) {
    const sup = state.snapshot?.supervisor;
    return inspHead(tr("本机"), esc(m.name), badge(state.queueError ? "bad" : "ok", state.queueError ? tr("路由离线") : tr("在线"))) + '<dl class="facts"><dt>' + tr("队列") + "</dt><dd>" + tr("{0} 条消息，{1} 条在途", state.rows.length, counts().pending) + "</dd><dt>" + tr("后台服务") + "</dt><dd>" + (sup ? tr("{0}，累计自动恢复 {1} 次", serviceStates(sup).text, sup.recoveries ?? 0) : tr("无法读取监督器")) + '</dd></dl><div class="pairs">' + cells + '</div><div class="detail-actions"><button class="secondary" data-page="messages">' + tr("消息台账") + '</button><button class="secondary" data-page="health">' + tr("健康与服务") + "</button></div>";
  }
  const rules = (state.relay?.exposure?.rules ?? []).filter((rule) => rule.peers.includes("*") || rule.peers.includes(id) || rule.peers.includes(m.name));
  return inspHead(tr("其他机器"), esc(m.name), badge(m.online ? "remote" : "idle", m.unknown ? tr("不在名册") : m.online ? tr("在线") : tr("离线"))) + '<div class="command"><code title="' + esc(id) + '">' + esc(id) + '</code><button class="icon-button" data-copy-text="' + esc(id) + '" title="' + tr("复制节点 ID") + '" aria-label="' + tr("复制节点 ID") + '">' + icon("copy") + '</button></div><p class="muted small">' + (!state.relay?.exposure?.restrictNodes && !m.unknown ? tr("它可以访问本机的全部会话，受保护的除外。") : rules.length ? tr("清单里有 {0} 条规则允许它访问本机会话。", rules.length) : tr("清单没有向它开放任何本机会话。")) + "</p>" + (cells ? '<div class="pairs">' + cells + "</div>" : '<p class="empty">' + tr("它现在没有打开的应用。") + "</p>") + '<div class="detail-actions"><button class="secondary" data-page="relay">' + tr("多机与会话共享") + "</button></div>";
}
function inspectOverview() {
  const model = buildHive(), all = model?.pairs ?? [], pairs = all.filter((p) => p.today > 0).sort((p, q) => q.today - p.today);
  const rows = pairs.slice(0, 30).map((p) => '<button class="pair-row" data-pair="' + esc(p.id) + '"><i class="bar ' + (p.issue ? "bad" : p.cross ? "remote" : "wire") + '"></i><span>' + esc(cellName(p.a) + " ⇄ " + cellName(p.b)) + "</span><b>" + p.today + "</b></button>").join("");
  return '<header class="insp-head"><h2>' + tr("今天的往来") + "</h2><small>" + tr("按应用两两统计；点一行看这一对的消息") + "</small></header>" + (rows ? '<div class="pairs">' + rows + "</div>" : '<p class="empty">' + (state.queueError ? tr("队列暂不可用") : tr("今天还没有往来")) + "</p>") + (all.length > pairs.length ? '<p class="muted small">' + tr("另有 {0} 对应用以前有过往来，点蜂巢盘上的格子或连线查看。", all.length - pairs.length) + "</p>" : "") + '<div class="detail-actions"><button class="secondary" data-page="messages">' + tr("消息台账") + "</button>" + (joined() ? '<button class="secondary" data-page="relay">' + tr("多机") + "</button>" : "") + "</div>";
}
function renderInspector() {
  const sel = state.sel;
  $("inspector").innerHTML = !sel ? inspectOverview()
    : sel.type === "message" ? inspectMessage(sel.id) : sel.type === "session" ? inspectSession(sel.key) : sel.type === "cell" ? inspectCell(sel.key)
    : sel.type === "pair" ? inspectPair(sel.id) : sel.type === "link" ? inspectLink(sel.id) : sel.type === "machine" ? inspectMachine(sel.id) : inspectOverview();
  hydrate();
}
function select(sel, keepReturn = false) {
  if (!keepReturn) state.returnTo = null;
  if (sel?.type !== "message" || sel.id !== state.detail?.id) state.detail = null;
  state.sel = sel;
  renderHive();
  renderFeed();
  renderInspector();
}

function render() {
  renderNav();
  renderHive();
  renderAsks();
  renderDoing();
  renderFeed();
  renderInspector();
  renderMessages();
  renderRelay();
  renderCompat();
  renderHealth();
  renderSetup();
  renderAbout();
  hydrate();
}
let workbench;
// "space" is home. Every other page is a sheet laid over the space from the right.
function page(name, options = {}) {
  if (state.page === "workbench") workbench?.close();
  state.page = name;
  $("workbench-button").setAttribute("aria-pressed", String(name === "workbench"));
  state.index = 0;
  if (options.filter !== undefined) state.filter = options.filter;
  const open = name !== "space";
  $("sheet").hidden = !open;
  $("scrim").hidden = !open;
  document.querySelectorAll("[data-view]").forEach((section) => (section.hidden = section.dataset.view !== name));
  if (open) {
    $("page-title").textContent = PAGES[name][0];
    $("page-sub").textContent = PAGES[name][1];
    $("sheet-body").scrollTo(0, 0);
  }
  render();
  if (name === "workbench") {
    workbench ??= window.createWorkbench({ $, esc, tr, time, badge, monogram, hydrate, toast, appName, locale: I18n.locale, bridge: window.bridge });
    workbench.open();
  }
  if (name === "setup" && !state.setupLoading) void loadSetup();
  if (name === "relay") void loadRelay();
}

/* ---------- Events ---------- */
let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = !text;
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => ($("toast").hidden = true), 9000);
}
async function runAction(kind, id) {
  if (kind === "health") return page("health");
  if (locked()) return;
  state.busy = true;
  syncMaintenanceControls();
  render();
  toast(tr("正在处理…"));
  try {
    if (kind === "certify") toast(tr("正在准备测试会话并验收两端回执，最长约 17 分钟…"));
    const result = kind === "certify" ? await window.bridge.certify(id) : await window.bridge.update(kind, id);
    toast(result?.message ?? result ?? "");
    await desktops();
  } catch (err) {
    toast(err.message);
  } finally {
    state.busy = false;
    syncMaintenanceControls();
    render();
  }
}
// A message is always shown in the space: leave the sheet, light its line and explain it.
function showMessage(id) {
  const from = state.page !== "space" ? state.page : state.returnTo;
  if (state.page !== "space") page("space");
  state.returnTo = from;
  select({ type: "message", id }, true);
}
function openLedger(scope) {
  state.filter = "";
  state.crossOnly = !!scope.cross;
  state.scope = scope.stage ? { stage: scope.stage } : null;
  $("search").value = scope.search ?? "";
  page("messages");
}
const REVIEW_OUTCOMES = [["confirmed_delivered", tr("已确认送达或已执行"), tr("目标会话里能看到这条消息或它的结果")],
  ["confirmed_not_delivered", tr("已确认没有送达"), tr("目标会话里没有它；需要的话由发出方重新发一条新消息")], ["ignored", tr("忽略"), tr("不再需要核对")]];
async function reviewMessage(id, action, outcome, note) {
  try {
    const result = await window.bridge.reviewMessage(id, action, outcome, note);
    if (result?.cancelled) return;
    toast(action === "record" ? tr("已记录处理结论。") : action === "archive" ? tr("已归档。") : tr("已撤销结论。"));
    await queue();
  } catch (error) { toast(tr("没有完成：{0}", error.message)); }
}
async function deleteMessage(button) {
  button.disabled = true;
  try {
    const result = await window.bridge.deleteMessage(button.dataset.delete);
    if (result.deleted) { toast(tr("已删除，原文已归档。")); select(null); await queue(); }
    else $("delete-result").textContent = result.cancelled ? "" : tr("未删除：{0}", result.reason);
  } catch (error) { $("delete-result").textContent = tr("删除失败：{0}", error.message); }
  finally { button.disabled = false; }
}
document.addEventListener("click", (e) => {
  const pick = (selector) => e.target.closest(selector);
  const copy = pick("[data-copy-text]");
  if (copy) return void window.bridge.copy(copy.dataset.copyText).then(() => toast(tr("已复制")), (err) => toast(err.message));
  const open = pick("[data-open-thread]");
  if (open) return void window.bridge.threads("open", open.dataset.openApp, open.dataset.openThread).catch((err) => toast(err.message));
  const ask = pick("[data-ask]")?.dataset.ask;
  if (ask) {
    if (pick("[data-ask-toggle]")) return toggleAsk(ask);
    if (pick("[data-ask-reload]")) return void readAsk(ask);
    const decide = pick("[data-ask-decide]");
    if (decide || pick("[data-ask-submit]")) {
      const found = draftFrom(e.target);
      if (!found) { toast(tr("请求的内容变了，请再看一遍。")); return flushAsks(); }
      return void submitAsk(ask, found.request, decide ? { decision: decide.dataset.askDecide } : AnswerCard.collect(found.request, found.draft));
    }
  }
  const remove = pick("[data-delete]");
  if (remove) return void deleteMessage(remove);
  const archive = pick("[data-review-archive]"), clear = pick("[data-review-clear]");
  if (archive) return void reviewMessage(archive.dataset.reviewArchive, "archive");
  if (clear) return void reviewMessage(clear.dataset.reviewClear, "clear");
  if (pick("[data-clear]")) { const back = state.returnTo; select(null); if (back) page(back); return; }
  const ledger = pick("[data-ledger]");
  if (ledger) return openLedger(JSON.parse(ledger.dataset.ledger));
  const action = pick("button[data-kind]");
  if (action) return void runAction(action.dataset.kind, action.dataset.app);
  const filter = pick("#filters [data-filter]");
  if (filter) { state.filter = filter.dataset.filter; state.index = 0; return render(); }
  if (pick("[data-unscope]")) { state.scope = null; state.index = 0; return render(); }
  const message = pick("[data-id]");
  if (message) return showMessage(message.dataset.id);
  const target = pick("[data-page]");
  if (target) return page(state.page === target.dataset.page ? "space" : target.dataset.page);
  if (e.target === $("scrim") || pick("#sheet-close")) return page("space");
  const quick = pick("[data-quick-review]");
  if (quick) return void reviewMessage(quick.dataset.quickReview, "record", quick.dataset.outcome, "");
  // A drag on the board is not a click on what it started over.
  if (pick("#hive") && moved) { moved = false; return; }
  const session = pick("[data-session]");
  if (session?.dataset.session) return select({ type: "session", key: session.dataset.session }, true);
  const same = (type, field, value) => state.sel?.type === type && state.sel[field] === value;
  const cell = pick("[data-cell]");
  if (cell) return select(same("cell", "key", cell.dataset.cell) ? null : { type: "cell", key: cell.dataset.cell });
  const pair = pick("[data-pair]");
  if (pair) return select(same("pair", "id", pair.dataset.pair) ? null : { type: "pair", id: pair.dataset.pair });
  const link = pick("[data-link]");
  if (link) return select(same("link", "id", link.dataset.link) ? null : { type: "link", id: link.dataset.link });
  const machine = pick("[data-machine]");
  if (machine) { if (machine.closest("#hive")) focusMachine(machine.dataset.machine); return select({ type: "machine", id: machine.dataset.machine }); }
  // A click on the empty board lets go of the selection.
  if (pick("#hive") && state.sel) select(null);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { if (state.page !== "space") page("space"); else if (state.sel) select(null); return; }
  if (e.key === "Enter" && e.target.matches?.("tr[data-id]")) showMessage(e.target.dataset.id);
  // Things in the space are SVG groups with role=button.
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.("svg [role=button]")) { e.preventDefault(); e.target.dispatchEvent(new MouseEvent("click", { bubbles: true })); }
});
$("cross-only").onclick = () => { state.crossOnly = !state.crossOnly; state.index = 0; render(); };
$("search").oninput = () => { state.index = 0; render(); };
$("prev").onclick = () => { state.index--; render(); };
$("next").onclick = () => { state.index++; render(); };
// The board is drawn in real pixels, so it follows the window.
if (typeof ResizeObserver === "function") {
  let frame = 0;
  new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(renderHive); }).observe($("hive-wrap"));
}

/* ---------- System look: the backdrop material comes from the shell ---------- */
function applySystem(info) {
  const root = document.documentElement;
  if (!root || !info) return;
  if (info.material) root.dataset.material = info.material; else delete root.dataset.material;
  // The accent stays the console's own periwinkle: the board's colours are tuned around it.
}
if (typeof window.bridge.system === "function") window.bridge.system().then(applySystem, () => {});
window.bridge.onSystem?.(applySystem);

/* ---------- Window chrome ---------- */
const maximize = document.querySelector('[data-window="toggleMaximize"]');
function syncWindowState(flag) {
  maximize.classList.toggle("is-maximized", flag);
  maximize.title = flag ? tr("还原") : tr("最大化");
  maximize.setAttribute("aria-label", maximize.title);
}
window.bridge.onMaximized(syncWindowState);
window.bridge.windowAction("state").then(syncWindowState);
document.querySelector(".caption-controls").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-window]");
  if (button) window.bridge.windowAction(button.dataset.window);
});

/* ---------- Settings ---------- */
function readTheme() { try { return localStorage.getItem("theme") || "system"; } catch { return "system"; } }
async function applyTheme(value) {
  document.querySelectorAll("#theme button").forEach((b) => { b.classList.toggle("active", b.dataset.theme === value); b.setAttribute("aria-checked", String(b.dataset.theme === value)); });
  try { localStorage.setItem("theme", value); } catch {}
  state.scheme = value === "light" || value === "dark" ? value : null;
  if (document.documentElement?.style) document.documentElement.style.colorScheme = state.scheme ?? "";
  schemeChanged();
  try { await window.bridge.theme(value); } catch (e) { toast(e.message); }
}
$("theme").onclick = (e) => { const b = e.target.closest("button[data-theme]"); if (b) applyTheme(b.dataset.theme); };
void applyTheme(readTheme());
// A new language redraws the whole page; Settings opens again after it.
document.querySelectorAll("#language button").forEach((b) => { b.classList.toggle("active", b.dataset.language === I18n.choice); b.setAttribute("aria-checked", String(b.dataset.language === I18n.choice)); });
$("language").onclick = (e) => {
  const choice = e.target.closest("button[data-language]")?.dataset.language;
  if (!choice || choice === I18n.choice) return;
  try { if (choice === "system") localStorage.removeItem("language"); else localStorage.setItem("language", choice); sessionStorage.setItem("reopen", "settings"); } catch {}
  location.reload();
};
void window.bridge.language?.(I18n.language).catch((e) => toast(e.message));
const loginStartup = $("login-startup");
async function syncLoginStartup(requested) {
  loginStartup.disabled = true;
  try {
    const actual = await window.bridge.loginStartup(requested);
    loginStartup.checked = actual;
    $("startup-note").textContent = actual ? tr("已注册当前用户登录启动项") : tr("进入 Windows 后显示本机工作区");
    if (requested !== undefined && requested !== actual) throw Error(tr("Windows 启动项状态未生效"));
  } catch (error) {
    $("startup-note").textContent = error.message;
  } finally { loginStartup.disabled = false; }
}
loginStartup.onchange = () => syncLoginStartup(loginStartup.checked);
syncLoginStartup();

/* ---------- Certification ---------- */
function syncMaintenanceControls() {
  const operation = state.maintenance, status = $("maintenance-status");
  status.hidden = !operation;
  status.textContent = operation ? tr("正在{0}，开始于 {1}。完成后可继续操作。", operation.label, new Date(operation.startedAt).toLocaleTimeString(I18n.locale, { hourCycle: "h23" })) : "";
  $("canary-watch").disabled = !!(watching || locked());
}
async function maintenanceStatus() {
  try {
    const operation = await window.bridge.maintenance();
    const changed = JSON.stringify(operation) !== JSON.stringify(state.maintenance);
    state.maintenance = operation;
    syncMaintenanceControls();
    if (changed) render();
  } catch (e) { $("maintenance-status").hidden = false; $("maintenance-status").textContent = tr("无法读取维护状态。{0}", e.message); }
}
async function watchStatus(change = false) {
  if (watching) return;
  watching = true;
  const toggle = $("canary-watch");
  toggle.disabled = true;
  try {
    const prefs = await window.bridge.canaryWatch(change ? toggle.checked : undefined);
    toggle.checked = prefs.enabled;
    const last = prefs.attempts?.[prefs.latest];
    $("canary-watch-status").textContent = last
      ? tr("最近一次：{0}", [last.status, time(last.at), last.error, last.cleanupHint, ...Object.entries(last.packages || {}).map(([app, p]) => appName(app) + " " + (p.capabilities || []).map(capLabel).join(tr("、")))].filter(Boolean).join(" · "))
      : tr("尚未自动验收过构建");
  } catch (e) { if (change) toggle.checked = !toggle.checked; $("canary-watch-status").textContent = e.message; }
  finally { watching = false; syncMaintenanceControls(); }
}
$("canary-watch").onchange = () => watchStatus(true);
void watchStatus();
void maintenanceStatus();
setInterval(() => { if (!document.hidden) void maintenanceStatus(); }, 1000);
setInterval(() => { if (!document.hidden && !$("canary-watch").disabled) void watchStatus(); }, 30000);
/* ---------- Data loading ---------- */
function errors() {
  const msg = [state.queueError, state.adapterError].filter(Boolean).join(" · ");
  $("alert").hidden = !msg;
  $("alert").textContent = msg;
  $("alert").title = msg;
}
let fetching = false, inspecting = false, queueRevision;
async function queue() {
  if (fetching) return;
  fetching = true;
  try {
    const { messages, revision, unchanged } = await window.bridge.queue(queueRevision);
    if (unchanged) return;
    // Older routers have no revision. Keep their existing comparison path.
    const changed = revision || state.queueError || JSON.stringify(messages) !== JSON.stringify(state.rows);
    state.rows = messages;
    queueRevision = revision;
    state.queueError = "";
    if (changed) { state.detail = null; render(); }
  } catch (e) {
    queueRevision = undefined;
    state.queueError = tr("无法读取队列。{0}", e.message);
    render();
  } finally { fetching = false; errors(); }
}
async function desktops() {
  if (inspecting) return;
  inspecting = true;
  $("refresh").classList.add("spinning");
  try {
    state.snapshot = await window.bridge.desktops();
    state.adapterError = "";
  } catch (e) {
    state.adapterError = tr("桌面检查失败。{0}", e.message);
  } finally {
    inspecting = false;
    $("refresh").classList.remove("spinning");
    errors();
    render();
  }
}
let relayLoading = false;
async function loadRelay() {
  if (relayLoading) return;
  relayLoading = true;
  try {
    const relay = await window.bridge.relay();
    const changed = JSON.stringify(relay) !== JSON.stringify(state.relay) || state.relayError;
    state.relay = relay;
    state.relayError = "";
    if (changed) render();
  } catch (e) {
    state.relayError = e.message;
    render();
  } finally { relayLoading = false; }
}
let waitingLoading = false;
async function loadWaiting() {
  if (waitingLoading || typeof window.bridge.threads !== "function") return;
  waitingLoading = true;
  try {
    const list = await window.bridge.threads("waiting");
    const rows = Array.isArray(list) ? list : [];
    if (JSON.stringify(rows) !== JSON.stringify(state.waiting)) {
      state.waiting = rows; render();
      for (const key of state.askOpen) { const w = askRow(key), view = state.askView.get(key); if (w && view && !view.busy && view.signature !== AnswerCard.signature(w)) void readAsk(key); }
    }
  } catch {} finally { waitingLoading = false; }
}
/* ---------- Names and icons for the board ---------- */
async function loadTitles() {
  if (typeof window.bridge.threads !== "function") return;
  try {
    const missing = (buildHive()?.sessions ?? []).filter((s) => !s.title).map(({ node, app, threadId }) => ({ node, app, threadId }));
    const titles = (await window.bridge.threads("titles", missing)) ?? {};
    if (JSON.stringify(titles) !== JSON.stringify(state.titles)) { state.titles = titles; state.titlesRev += 1; render(); }
  } catch {}
}
// Some apps draw their mark on a square of their own: key the square out so every cell shows
// a bare mark. The square's colour is the commonest colour just inside its edge. A white or
// black mark takes the square's colour (a white spark on orange becomes an orange spark), or
// the app's own hue when the square is plain too.
const MARK_HUES = { deepseek: [77, 107, 254] };
async function keyTile(src, hue) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const n = img.naturalWidth, canvas = document.createElement("canvas");
  canvas.width = canvas.height = n;
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const data = g.getImageData(0, 0, n, n), px = data.data, at = (x, y) => (Math.round(y) * n + Math.round(x)) * 4;
  const votes = new Map();
  for (let t = 0.12; t <= 0.88; t += 0.02) for (const [x, y] of [[t, 0.1], [t, 0.9], [0.1, t], [0.9, t]]) {
    const i = at(x * (n - 1), y * (n - 1));
    if (px[i + 3] < 250) continue;
    const key = (px[i] >> 4) + "," + (px[i + 1] >> 4) + "," + (px[i + 2] >> 4), vote = votes.get(key) ?? { n: 0, rgb: [px[i], px[i + 1], px[i + 2]] };
    vote.n++; votes.set(key, vote);
  }
  const bg = [...votes.values()].sort((p, q) => q.n - p.n)[0]?.rgb;
  if (!bg) return null;
  const plain = (r, gg, b) => Math.max(r, gg, b) - Math.min(r, gg, b) < 40;
  const tint = !plain(...bg) ? bg : hue ?? null;
  let x0 = n, y0 = n, x1 = -1, y1 = -1;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = (y * n + x) * 4, d = Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]);
    px[i + 3] = px[i + 3] < 250 ? 0 : Math.round(Math.max(0, Math.min(1, (d - 40) / 70)) * 255);
    if (tint && px[i + 3] && plain(px[i], px[i + 1], px[i + 2])) [px[i], px[i + 1], px[i + 2]] = tint;
    if (px[i + 3] > 24) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  if (x1 < 0) return null;
  g.putImageData(data, 0, 0);
  const side = Math.max(x1 - x0, y1 - y0) + 1, pad = Math.round(side * 0.04), out = document.createElement("canvas");
  out.width = out.height = side + pad * 2;
  out.getContext("2d").drawImage(canvas, x0, y0, x1 - x0 + 1, y1 - y0 + 1, pad + (side - (x1 - x0 + 1)) / 2, pad + (side - (y1 - y0 + 1)) / 2, x1 - x0 + 1, y1 - y0 + 1);
  return small(out);
}
// Icons go into the page's markup on every refresh, so keep each one small: 96 px is
// twice the largest size the console draws.
const ICON_PX = 96;
function small(source) {
  const n = Math.max(source.width, source.height), scale = Math.min(1, ICON_PX / n), out = document.createElement("canvas");
  out.width = Math.round(source.width * scale); out.height = Math.round(source.height * scale);
  const g = out.getContext("2d");
  g.imageSmoothingQuality = "high";
  g.drawImage(source, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}
async function shrink(src) {
  if (!src) return null;
  const img = new Image();
  img.src = src;
  await img.decode();
  return small(img);
}
async function loadIcons() {
  if (typeof window.bridge.icons !== "function") return;
  try {
    const icons = (await window.bridge.icons()) ?? {};
    for (const [app, icon] of Object.entries(icons)) {
      if (!icon) continue;
      if (icon.tile && icon.src) { state.glyphs[app] = await keyTile(icon.src, MARK_HUES[app]).catch(() => null); icon.src = null; }
      else for (const key of ["src", "dark", "light"]) if (icon[key]) icon[key] = await shrink(icon[key]).catch(() => null);
    }
    state.icons = icons;
    render();
  } catch {}
}
// The title bar switches between light and dark; 跟随系统 stays in Settings.
function schemeChanged() {
  const toggle = $("theme-toggle"), dark = darkScheme();
  toggle.classList.toggle("is-dark", dark);
  toggle.title = dark ? tr("切换到浅色") : tr("切换到深色");
  toggle.setAttribute("aria-label", toggle.title);
  // Codex ships a light and a dark mark.
  render();
}
$("theme-toggle").addEventListener("click", () => void applyTheme(darkScheme() ? "light" : "dark"));
if (typeof matchMedia === "function") matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", schemeChanged);

$("refresh").onclick = () => {
  if (state.page === "workbench") return workbench.refresh();
  queue(); desktops(); loadRelay(); void loadTitles(); void loadWaiting(); if (state.page === "setup") loadSetup();
};
let reopen = null;
try { reopen = sessionStorage.getItem("reopen"); sessionStorage.removeItem("reopen"); } catch {}
page(reopen === "settings" ? "settings" : "space");
queue();
desktops();
void loadRelay();
void loadSetup();
void loadTitles();
void loadWaiting();
void loadIcons();
setTimeout(() => void loadTitles(), 10 * 1000); // other machines answer after the first call
setInterval(() => { if (!document.hidden) void loadTitles(); }, 30 * 1000);
setInterval(() => { if (!document.hidden) void loadRelay(); }, 15000);
setInterval(() => { if (!document.hidden) void loadWaiting(); }, 20000);
setInterval(() => { if (!document.hidden) void queue(); }, 3000);
setInterval(() => { if (!document.hidden && !locked()) desktops(); }, 60000);
setInterval(() => { if (!document.hidden) renderNav(); }, 30000);
// The timers above skip hidden windows, so a console restored from the tray
// would show its last snapshot (possibly days old) until the next tick.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  queue(); void maintenanceStatus(); void loadRelay(); void loadWaiting(); renderNav();
  if (!locked()) desktops();
});
document.addEventListener("submit", (e) => {
  const form = e.target.closest?.("form[data-review]");
  if (!form) return;
  e.preventDefault();
  const data = new FormData(form);
  void reviewMessage(form.dataset.review, "record", data.get("outcome"), String(data.get("note") ?? "").trim());
});
