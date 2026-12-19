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
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M4.2 4.2l2.1 2.1m11.4 11.4 2.1 2.1M2 12h3m14 0h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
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
  bridge: { name: "Bridge", mono: "Br", hue: "#64748b", kind: "internal" },
};
const ORDER = ["codex", "claude", "deepseek", "antigravity"];
const meta = (id) => APP_META[id] ?? { name: id.charAt(0).toUpperCase() + id.slice(1), mono: id.slice(0, 2), hue: "#6b7280", kind: "desktop" };
const appName = (id) => meta(id).name;

const CAPS = [
  ["read", "读取"], ["send", "发送"], ["create", "创建会话"], ["permissions", "权限切换"], ["fullAccess", "完全访问"], ["mcp", "MCP"], ["archive", "归档"],
];
const CODEX_ONLY = ["permissions", "fullAccess"];
const capLabel = (name) => CAPS.find(([key]) => key === name)?.[1] ?? name;
const CHECK_STATUS = { passed: "已通过", deferred: "已推迟", unsupported: "不支持", failed: "未通过" };
const CHECK_VERB = { deferred: "推迟了", unsupported: "判定不支持", failed: "未通过" };
// Probes run only when a session calls bridge_health; older samples are history, not current state.
const STALE_MS = 15 * 60 * 1000;
const fresh = (h) => !!h?.checkedAt && Date.now() - new Date(h.checkedAt).getTime() < STALE_MS;
const healthStep = (h) => (!h || !fresh(h) ? "off" : h.status === "healthy" ? "done" : h.status === "unhealthy" ? "fail" : "wait");
const REASONS = [
  [/protected desktop chat/i, "存在受保护会话，全局 MCP 重载测试被跳过"],
  [/requires Connect/i, "需要在 Claude 界面中手动连接 desktop-bridge 服务器"],
  [/busy|not idle/i, "有会话正在运行，重载测试被推迟"],
  [/managed Codex chat/i, "该能力只适用于桥接托管的 Codex 会话"],
];
const reasonZh = (reason) => {
  if (!reason) return "";
  const hit = REASONS.find(([pattern]) => pattern.test(reason));
  return hit ? hit[1] : reason.replace(/^DEFERRED:\s*/, "");
};
const CODES = {
  CAPABILITY_UNSUPPORTED: "当前适配包没有验证这项能力",
  BUILD_UNSUPPORTED: "没有与正在运行的桌面字节匹配的已验证适配包",
  CODEX_WINDOW_CLOSED: "Codex 窗口已关闭（只在托盘运行），读取会话暂停；投递消息时会自动打开窗口",
  IDENTITY_MISMATCH: "运行中的桌面与适配包身份不一致，桌面可能刚刚更新",
  CONTRACT_MISMATCH: "原生接口与适配包契约不符",
  REFRESH_DEFERRED_BUSY: "桌面正忙，附着推迟到空闲时",
  ADAPTER_STALE: "附着中的适配包已过期，需要空闲时激活或重启桌面",
  ATTACHMENT_ERROR: "附着过程出错",
  ENOENT: "原生管道不存在，桌面可能未运行或尚未附着",
  ECONNREFUSED: "后端服务拒绝连接",
  TIMEOUT: "探测超时",
  // Cross-machine delivery (docs/multi-node-relay.md §8–10)
  RECIPIENT_NOT_EXPOSED: "对方节点的暴露清单没有包含这个会话（或会话不存在），消息被拒收",
  RELAY_NOT_CONFIGURED: "这台机器还没有加入多机线路",
  UNKNOWN_NODE: "名册里没有这个节点",
  NATIVE_CHANNEL_AVAILABLE: "同一应用可以直接用原生会话消息送达，不经过中继",
  NODE_NO_ANSWER: "对方节点没有及时回应（离线，或没有向本机暴露任何会话）",
  BAD_ADDRESS: "对方节点认为收件地址无效",
  BAD_MESSAGE: "对方节点认为消息内容无效",
  REMOTE_KIND_UNSUPPORTED: "这种消息类型暂时不能跨机发送",
  REMOTE_TASK_UNSUPPORTED: "暂不支持在另一台机器上创建会话",
  THREAD_NOT_EXPOSED: "对方节点没有允许读取这个会话（或会话不存在）",
};
const SERVICES = {
  router: "消息路由", codex: "Codex 后端", "codex-mcp": "Codex MCP 附着", claude: "Claude 后端",
  "claude-relay": "Claude 中继", "claude-attach": "Claude 附着", deepseek: "DeepSeek 后端", antigravity: "Antigravity 后端",
  "relay-link": "多机中继链路",
};
const SERVICE_STATES = {
  healthy: ["运行正常", "ok"], starting: ["启动中", "info"], recovering: ["恢复中", "info"], waiting: ["等待", "idle"], waiting_for_native: ["等待桌面", "idle"],
  incompatible: ["版本不兼容", "warn"], attachment_error: ["附着失败", "bad"], awaiting_native_callback: ["等待附着重试", "warn"],
  waiting_for_native_callback: ["等待附着重试", "warn"], closed_by_user: ["用户已关闭", "idle"], running: ["运行中", "ok"],
  stopping: ["停止中", "info"], port_busy: ["端口被占用", "warn"], not_joined: ["未入网", "idle"],
};
const STEP_NAMES = { service_http: "服务 HTTP", native_threads: "原生会话查询" };
const stages = {
  queued: "已入队", waiting_for_adapter: "等待版本适配", waiting_for_contract: "接口验证待恢复", waiting_for_connection: "等待连接恢复",
  dispatching: "投递中", delivered: "已投递", acknowledged: "已读", replied: "已回复", unknown: "结果未知", failed: "失败",
  expired: "已过期", interrupted: "已中断", completed: "已完成", awaiting_ack: "等待确认",
  relayed: "已交给中继", accepted: "对方已接收",
};
const kinds = { message: "消息", reply: "回复", health: "健康通知", decision_answer: "决策答复", decision_request: "决策请求" };
const PENDING = ["queued", "waiting_for_adapter", "waiting_for_contract", "waiting_for_connection", "dispatching", "awaiting_ack", "relayed", "accepted"];
const FILTERS = [["", "全部"], ["pending", "待处理"], ["delivered", "已投递"], ["read", "已读 / 已回复"], ["issue", "需检查"], ["reviewed", "已复核"]];
const PAGES = {
  messages: ["消息台账", "全部投递记录：筛选、复核记录与删除"],
  relay: ["多机", "经公网中继连接的其他机器与暴露清单"],
  compat: ["适配", "桌面构建与适配包、未知版本的验收与导入"],
  health: ["健康", "应用诊断、健康探测与后台服务"],
  setup: ["接入", "各应用的 MCP 配置与 desktop-bridge skill"],
  settings: ["设置", "外观与启动偏好"],
};

const state = {
  page: "space", rows: [], index: 0, sel: null, detail: null, returnTo: null, scope: null, filter: "", busy: false,
  snapshot: null, queueError: "", adapterError: "", certifyApp: null, maintenance: null,
  setup: null, setupError: "", setupLoading: false,
  relay: null, relayError: "", crossOnly: false, exposureDraft: null, exposureBase: null,
};
let watching = false;
// Console maintenance (manual or automatic validation, imports, activation) runs one at a time in
// the main process; while any runs, conflicting controls are disabled and the owner is shown.
const locked = () => state.busy || !!state.maintenance;
const NAV_ACTIONS = ["certify", "health"];

/* ---------- Formatting helpers ---------- */
const time = (value) => value
  ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
  : "—";
function ago(value) {
  if (!value) return "—";
  const seconds = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return Math.round(seconds / 60) + " 分钟前";
  if (seconds < 86400) return Math.round(seconds / 3600) + " 小时前";
  return time(value);
}
const badge = (tone, text) => '<span class="badge ' + esc(tone) + '">' + esc(text) + "</span>";
const monogram = (id) => '<span class="monogram" data-hue="' + esc(meta(id).hue) + '">' + esc(meta(id).mono) + "</span>";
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
const stagePill = (row) => badge(row.review ? "idle" : stageTone(row.stage), row.review ? "已复核" : stages[row.stage] ?? row.stage);

/* ---------- Diagnosis: one clear state per app ---------- */
function appIds() {
  const snap = state.snapshot ?? {};
  const ids = new Set([...Object.keys(snap.apps ?? {}), "deepseek", ...Object.keys(snap.supervisor?.apps ?? {})]);
  return [...ids].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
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
    if (tripped.includes(name)) return { name, status: "tripped", note: "契约不符，已熔断" };
    if (granted.has(name)) return { name, status: "ok", note: "已验证" };
    if (check) return { name, status: check.status === "passed" ? "none" : check.status, note: (CHECK_STATUS[check.status] ?? check.status) + (check.reason ? "：" + reasonZh(check.reason) : "") };
    return { name, status: "none", note: "未验证" };
  });
}
// Apps gated by live contract probes (Antigravity) report `contract` instead of a compatibility profile.
const probeGated = (id) => !!state.snapshot?.apps?.[id]?.contract;
function diagnose(id) {
  const snap = state.snapshot;
  const m = meta(id);
  if (!snap) return { tone: "idle", label: "检查中", steps: [], issue: null };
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
    { label: "运行", s: running ? "done" : sup?.state === "closed_by_user" ? "off" : "fail" },
    { label: "匹配适配包", s: !running ? "off" : matched ? "done" : "fail" },
    { label: "附着", s: !matched ? "off" : attached ? "done" : monitorBlocked ? "fail" : "wait" },
    { label: "健康探测", s: healthStep(health) },
  ];
  const goCertify = { label: "重新验收", kind: "certify", primary: true };
  const probe = { label: "检查连接", kind: "probe" };

  if (!running) {
    const byUser = sup?.state === "closed_by_user" || sup?.closedByUser;
    return { tone: "idle", label: byUser ? "已关闭" : "未运行", steps, issue: {
      tone: "idle", title: m.name + (byUser ? " 已由用户关闭" : " 没有在运行"),
      lines: [byUser ? "监督器不会自动重新打开它。需要投递消息时，请手动打开桌面应用。" : "启动桌面应用后，控制台会自动匹配适配包并附着。"] } };
  }
  if (!matched) {
    const code = row?.code ?? "BUILD_UNSUPPORTED";
    return { tone: "bad", label: "未知构建", steps, issue: {
      tone: "bad", title: "未知构建：版本 " + version(row) + " 没有可用的适配包", raw: true,
      lines: [esc(CODES[code] ?? row?.error ?? code), "<code>" + esc(code) + "</code>" + (row?.error ? " " + esc(row.error) : "")],
      next: "在「适配」页检查 GitHub 上的适配包，或运行验收生成新适配包。",
      actions: [goCertify, { label: "检查 GitHub", kind: "upstream" }] } };
  }
  if (row?.transition) {
    return { tone: "info", label: "切换适配包中", steps, issue: { tone: "info", title: "正在切换到 " + (row.transition.to ?? "新适配包"),
      lines: ["阶段：" + (row.transition.phase === "waitingIdle" ? "等待所有会话空闲" : row.transition.phase) + (row.transition.error ? "（" + row.transition.error + "）" : "")] } };
  }
  if (monitorBlocked) {
    const code = mon.code ?? "ATTACHMENT_ERROR";
    if (code === "CAPABILITY_UNSUPPORTED" || /not validated/i.test(mon.error ?? "")) {
      const capName = /^(\w+) is not validated/.exec(mon.error ?? "")?.[1] ?? "mcp";
      const check = cert?.checks?.[capName];
      const granted = (row.capabilities ?? []).map(capLabel).join(" · ");
      const lines = [];
      if (check) lines.push("验收 <code>" + esc((cert.runId ?? "").slice(0, 8)) + "</code> " + esc(CHECK_VERB[check.status] ?? check.status) + " " + esc(capLabel(capName)) + " 检查：" + esc(reasonZh(check.reason) || "未给出原因") + "。");
      else lines.push("当前适配包没有包含 " + esc(capLabel(capName)) + " 能力。");
      lines.push("已验证的能力（" + esc(granted || "无") + "）照常可用；" + esc(m.name) + " 会话暂时不能调用 desktop-bridge MCP 工具。");
      lines.push("<code>" + esc(code) + "</code> " + esc(mon.error ?? ""));
      return { tone: "warn", label: "已匹配 · 未附着", steps, issue: { tone: "warn", raw: true,
        title: "MCP 未附着：当前适配包未验证 " + capLabel(capName) + " 能力", lines,
        next: check?.reason && /protected/i.test(check.reason)
          ? "让所有 " + m.name + " 会话空闲、解除受保护会话后重新运行验收，通过后导入新适配包。"
          : "满足验收条件后重新运行验收，通过后导入新适配包。",
        actions: [goCertify, probe] } };
    }
    return { tone: mon.state === "attachment_error" ? "bad" : "warn", label: mon.state === "attachment_error" ? "附着失败" : "已匹配 · 未附着", steps, issue: {
      tone: mon.state === "attachment_error" ? "bad" : "warn", title: "附着被阻止：" + (CODES[code] ?? code),
      lines: ["<code>" + esc(code) + "</code> " + esc(mon.error ?? "")], raw: true,
      next: code === "IDENTITY_MISMATCH" ? "桌面可能刚更新。检查 GitHub 适配包或重新验收。" : "空闲时检查连接；仍失败时到「健康」页查看服务状态。",
      actions: code === "IDENTITY_MISMATCH" ? [goCertify, probe] : [probe, { label: "查看健康", kind: "health" }] } };
  }
  if (monitorWaiting) {
    const waiting = mon.state !== "attaching";
    return { tone: waiting ? "warn" : "info", label: waiting ? "等待附着重试" : "正在附着", steps, issue: {
      tone: waiting ? "warn" : "info", title: waiting ? "上次 V8 附着未就绪，等待自动重试" : "正在通过原生 V8 附着到 " + m.name,
      lines: waiting ? [(mon.error ? mon.error + " " : "") + "后台监视器会自动退避重试，也可立即检查连接。"] : ["原生 V8 引导附着通常在数秒内完成，无需手动切换会话。"],
      actions: waiting ? [probe] : [] } };
  }
  const circuits = Object.keys(row.circuits ?? {});
  if (circuits.length) {
    return { tone: "warn", label: "能力熔断", steps, issue: { tone: "warn", title: "已暂停：" + circuits.map(capLabel).join("、"),
      lines: ["运行中发现原生契约与适配包不符，相关能力已自动停用。其他能力不受影响。"], next: "重新验收或导入新适配包后恢复。", actions: [goCertify] } };
  }
  if (!attached) {
    return { tone: "warn", label: "已匹配 · 未附着", steps, issue: { tone: "warn", title: "适配包已匹配，附着进程还没有报告就绪",
      lines: ["适配包 <code>" + esc(row.profileId) + "</code>"], raw: true, next: "检查连接以确认原生接口是否就绪。", actions: [probe] } };
  }
  if (fresh(health) && !["healthy", "stale"].includes(health.status)) return healthIssue(id, health, steps);
  return { tone: "ok", label: "已附着", steps, issue: null };
}
function healthIssue(id, health, steps) {
  if (health.status === "paused") return { tone: "idle", label: "窗口已关闭", steps, issue: {
    tone: "idle", title: meta(id).name + " 窗口已关闭",
    lines: [CODES[health.errorCode] ?? health.error ?? ""],
    next: "打开 " + meta(id).name + " 窗口后即可读取会话；投递消息不受影响。" } };
  const bad = health.status === "unhealthy";
  return { tone: bad ? "bad" : "warn", label: bad ? "探测失败" : "健康降级", steps, issue: {
    tone: bad ? "bad" : "warn", title: (bad ? "健康探测已确认失败" : "最近一次健康探测失败") + (health.failedStep ? "：" + (STEP_NAMES[health.failedStep] ?? health.failedStep) : ""),
    lines: [(CODES[health.errorCode] ?? "") + (health.errorCode ? " <code>" + esc(health.errorCode) + "</code>" : ""), esc(health.error ?? "")].filter(Boolean), raw: true,
    next: bad ? "到「健康」页查看各步骤耗时。" : "单次失败不代表断开，等待下一次独立探测。",
    actions: [{ label: "查看健康", kind: "health" }] } };
}
function diagnoseService(id, snap) {
  const sup = snap.supervisor?.apps?.[id], health = snap.health?.[id];
  const online = id === "deepseek" ? snap.deepseek : health?.ok;
  const desktopClosed = sup && !sup.pid;
  const steps = [
    { label: "桥接服务", s: online ? "done" : online === false ? "fail" : "off" },
    { label: "桌面", s: sup ? (sup.pid ? "done" : "off") : "off" },
    { label: "健康探测", s: healthStep(health) },
  ];
  if (!online) return { tone: "bad", label: "服务离线", steps, issue: { tone: "bad", title: meta(id).name + " 桥接服务没有响应",
    lines: ["监督器会自动重启后台服务。持续离线时到「健康」页查看服务状态。"], actions: [{ label: "查看健康", kind: "health" }] } };
  if (desktopClosed) return { tone: "idle", label: "服务在线 · 桌面未打开", steps, issue: { tone: "idle",
    title: "桥接服务在线，" + (meta(id).name + " " + (meta(id).sub ?? "")).trim() + " 桌面未打开",
    lines: [sup.closedByUser || sup.state === "closed_by_user" ? "桌面由用户关闭，监督器不会自动重新打开。需要投递消息时请打开它。" : "桌面没有运行。"] } };
  if (fresh(health) && !["healthy", "stale"].includes(health.status)) return healthIssue(id, health, steps);
  return { tone: "ok", label: "服务在线", steps, issue: null };
}
function diagnoseProbe(id, snap) {
  const row = snap.apps[id], m = meta(id), health = snap.health?.[id];
  const failed = (row.contract?.checks ?? []).filter((check) => !check.ok);
  const steps = [
    { label: "已安装", s: row.installed ? "done" : "off" },
    { label: "接口契约", s: !row.installed ? "off" : row.contract?.ok ? "done" : "fail" },
    { label: "应用运行", s: !row.contract?.ok ? "off" : row.hub ? "done" : "off" },
    { label: "桥接服务", s: !row.hub ? "off" : row.service?.ok ? "done" : "wait" },
  ];
  if (!row.installed) return { tone: "idle", label: "未安装", steps, issue: { tone: "idle", title: "没有检测到 " + m.name,
    lines: ["安装后控制台会自动检测。"] } };
  if (!row.contract?.ok) return { tone: "bad", label: "接口契约不符", steps, issue: { tone: "bad", raw: true,
    title: m.name + " 的原生接口与适配器不一致",
    lines: failed.map((check) => "<code>" + esc(check.check) + "</code> " + esc(check.error ?? "未通过")),
    next: m.name + " 可能已更新。适配器更新前，桥接会拒绝向它投递。" } };
  if (!row.hub) return { tone: "idle", label: "未运行", steps, issue: { tone: "idle", title: m.name + " 没有在运行",
    lines: ["打开 " + m.name + " 后，桥接会自动连接到它的 hub。"] } };
  if (!row.service?.ok) return { tone: "warn", label: "桥接服务未就绪", steps, issue: { tone: "warn", raw: true,
    title: m.name + " 桥接服务" + ({ initializing: "正在初始化", not_started: "尚未启动", unreachable: "无法连接" }[row.service?.state] ?? "未就绪"),
    lines: [row.service?.error ? "<code>" + esc(row.service.state ?? "") + "</code> " + esc(row.service.error) : "监督器会自动启动后台服务。"],
    actions: [{ label: "查看健康", kind: "health" }] } };
  if (fresh(health) && !["healthy", "stale"].includes(health.status)) return healthIssue(id, health, steps);
  return { tone: "ok", label: "已连接", steps, issue: null };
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
    (issue.next ? '<p class="next">下一步：' + esc(issue.next) + "</p>" : "") +
    (issue.actions?.length ? '<div class="actions">' + actionButtons(id, issue.actions) + "</div>" : "") + "</div>";
}
function capsHtml(id) {
  if (meta(id).kind === "service" || !state.snapshot?.apps?.[id]) return "";
  if (probeGated(id)) return '<div class="caps">' + (state.snapshot.apps[id].contract.checks ?? []).map((check) =>
    '<span class="cap ' + (check.ok ? "ok" : "failed") + '" title="' + esc(check.error ?? "接口检查通过") + '">' + esc(check.check) + "</span>").join("") + "</div>";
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
/* ---------- The space: machines as zones, sessions as nodes, messages as flows ---------- */
const svgEsc = esc;
const clip = (value, max) => { const text = String(value ?? ""); return text.length > max ? text.slice(0, max - 1) + "…" : text; };
const nodeLabel = (id, name) => name || (id ? id.slice(0, 10) + "…" : "");
const RELAY_PHASES = {
  not_initialized: { tone: "idle", label: "未入网", sub: "这台机器还没有多机身份" },
  not_enrolled: { tone: "idle", label: "等待入网", sub: "已生成身份，尚未加入 mesh" },
  link_stopped: { tone: "bad", label: "链路未运行", sub: "relay-link 没有向路由报告状态" },
  link_starting: { tone: "warn", label: "链路启动中", sub: "relay-link 正在连接路由" },
  offline: { tone: "warn", label: "中继离线", sub: "无法连接公网中继，跨机消息停在本机队列" },
  connected: { tone: "remote", label: "已连接", sub: "经端到端加密中继收发" },
};
const relayPhase = () => (state.relay ? RELAY_PHASES[state.relay.phase] ?? { tone: "idle", label: state.relay.phase, sub: "" } : null);
const joined = () => !!state.relay && !["not_initialized", "not_enrolled"].includes(state.relay.phase);

// space-model.js is loaded before this file; without it (unit tests of this file alone) the space stays empty.
const Space = typeof SpaceModel === "undefined" ? null : SpaceModel;
const shortId = (threadId) => String(threadId ?? "").replace(/^local_/, "").slice(0, 8);
const locate = (address) => Space?.locate(address) ?? { key: "" };
const flowKey = (row) => [locate(row.from).key, locate(row.to).key].sort().join(" ~ ");
const nodeName = (id) => state.relay?.nodes?.find((node) => node.nodeId === id)?.name ?? nodeLabel(id);
const placeApp = (key) => (key.startsWith("dock|") ? key.slice(5) : key.includes("|") && !key.startsWith("zone|") ? key.split("|")[1] : "");
const placeNode = (key) => (key.startsWith("zone|") ? key.slice(5) : key.startsWith("dock|") || key === "router" ? "" : key.split("|")[0]);
const placeThread = (key) => (key === "router" || key.startsWith("dock|") || key.startsWith("zone|") ? "" : key.split("|").slice(2).join("|"));
function placeLabel(key) {
  if (key === "router") return "本机路由";
  const node = placeNode(key), app = placeApp(key), thread = placeThread(key);
  return [app ? appName(app) : "", thread ? shortId(thread) : "", node ? "@" + nodeName(node) : ""].filter(Boolean).join(" ") || "本机";
}
const beltCell = (key) => Space?.BELT.find((cell) => cell.key === key);
const inStage = (row, key) => { const cell = beltCell(key); return !!cell && cell.stages.includes(row.stage) && (key !== "issue" || !row.review); };

// What the current selection lights up: the flows it travels and the places they join.
function focusOf(model) {
  const sel = state.sel;
  if (!sel || !model) return null;
  const flows = new Set(), places = new Set(), ids = new Set();
  const take = (flow) => { flows.add(flow.key); flow.ends.forEach((end) => places.add(end)); };
  if (sel.type === "message") {
    const row = state.rows.find((item) => item.id === sel.id);
    if (!row) return null;
    ids.add(row.id);
    places.add(locate(row.from).key).add(locate(row.to).key);
    flows.add(flowKey(row));
  } else if (sel.type === "flow") model.flows.filter((flow) => flow.key === sel.key).forEach(take);
  else if (sel.type === "session") { places.add(sel.key); model.flows.filter((flow) => flow.ends.includes(sel.key)).forEach(take); }
  else if (sel.type === "app") { places.add("dock|" + sel.id); model.flows.filter((flow) => flow.ends.some((end) => !placeNode(end) && placeApp(end) === sel.id)).forEach(take); }
  else if (sel.type === "node") { places.add("zone|" + sel.id); model.flows.filter((flow) => flow.ends.some((end) => placeNode(end) === sel.id)).forEach(take); }
  else if (sel.type === "router") { places.add("router"); model.flows.filter((flow) => flow.ends.includes("router")).forEach(take); }
  else if (sel.type === "gate") model.flows.filter((flow) => flow.cross).forEach(take);
  else if (sel.type === "stage") {
    for (const row of state.rows) if (inStage(row, sel.key)) { ids.add(row.id); flows.add(flowKey(row)); places.add(locate(row.from).key).add(locate(row.to).key); }
  }
  return { flows, places, ids };
}
function countPill(x, y, n, tone) {
  const w = n > 99 ? 28 : n > 9 ? 23 : 18;
  return '<g class="count ' + tone + '"><rect x="' + (x - w) + '" y="' + (y - 8) + '" width="' + w + '" height="16" rx="8"/><text x="' + (x - w / 2) + '" y="' + (y + 4) + '" text-anchor="middle">' + n + "</text></g>";
}
// Quiet lines (nothing on its way, nothing to check) appear only for a selection, and then
// only the most recent few: a session that has talked to forty others is not forty lines.
const QUIET_LINES = 12;
function drawnFlows(model, focus) {
  const quiet = model.flows.filter((flow) => flow.quiet && focus?.flows.has(flow.key)).sort((a, b) => b.last.localeCompare(a.last));
  const keep = new Set(quiet.slice(0, QUIET_LINES).map((flow) => flow.key));
  return { flows: model.flows.filter((flow) => !flow.quiet || keep.has(flow.key)), omitted: quiet.length - keep.size };
}
function chipSvg(chip, focus) {
  const cls = ["seat", chip.issue ? "has-issue" : chip.pending ? "has-pending" : "", chip.remote ? "remote" : "",
    state.sel?.type === "session" && state.sel.key === chip.key ? "sel" : "", focus && !focus.places.has(chip.key) ? "dim" : ""].filter(Boolean).join(" ");
  const note = chip.issue ? chip.issue + " 条需检查" : chip.pending ? chip.pending + " 条在途" : chip.unread ? chip.unread + " 条未读" : chip.total + " 条消息";
  const cy = chip.y + chip.h / 2, room = chip.w - 30 - (chip.issue || chip.pending || chip.unread ? 32 : chip.worker ? 14 : 0);
  return '<g class="' + cls + '" data-session="' + esc(chip.key) + '" tabindex="0" role="button" aria-label="' + esc(appName(chip.app) + " 会话 " + shortId(chip.threadId) + "，" + note) + '">' +
    '<rect x="' + chip.x + '" y="' + chip.y + '" width="' + chip.w + '" height="' + chip.h + '" rx="8"/>' +
    '<line class="tick" data-hue="' + esc(meta(chip.app).hue) + '" x1="' + (chip.x + 9) + '" y1="' + (cy - 7) + '" x2="' + (chip.x + 9) + '" y2="' + (cy + 7) + '"/>' +
    '<text class="id" x="' + (chip.x + 18) + '" y="' + (cy + 4) + '">' + svgEsc(clip(shortId(chip.threadId), Math.max(4, Math.floor(room / 7)))) + "</text>" +
    (chip.issue ? countPill(chip.x + chip.w - 6, cy, chip.issue, "bad") : chip.pending ? countPill(chip.x + chip.w - 6, cy, chip.pending, chip.remote ? "remote" : "wire")
      : chip.unread ? countPill(chip.x + chip.w - 6, cy, chip.unread, "unread") + "<title>" + chip.unread + " 条已投递、尚未读取</title>"
      : chip.worker ? '<circle class="live" cx="' + (chip.x + chip.w - 12) + '" cy="' + cy + '" r="3"><title>MCP 进程在线</title></circle>' : "") + "</g>";
}
function moreSvg(more, focus, target) {
  const lit = !focus || more.keys.some((key) => focus.places.has(key));
  return '<g class="seat more' + (lit ? "" : " dim") + '" ' + target + ' tabindex="0" role="button" aria-label="另有 ' + more.count + ' 个会话">' +
    '<rect x="' + more.x + '" y="' + more.y + '" width="' + more.w + '" height="' + more.h + '" rx="8"/>' +
    '<text class="id" x="' + (more.x + 12) + '" y="' + (more.y + more.h / 2 + 4) + '">另有 ' + more.count + " 个会话</text>" +
    (more.issue ? countPill(more.x + more.w - 6, more.y + more.h / 2, more.issue, "bad") : more.pending ? countPill(more.x + more.w - 6, more.y + more.h / 2, more.pending, more.remote ? "remote" : "wire") : "") + "</g>";
}
function spaceSvg(model) {
  const focus = focusOf(model), parts = [], lines = [], seats = [], sel = state.sel, relay = state.relay, phase = relayPhase(), down = !!state.queueError;
  const { local, gate, hub } = model;
  // Zones
  parts.push('<rect class="zone" x="' + local.x + '" y="' + local.y + '" width="' + local.w + '" height="' + local.h + '" rx="14"/>' +
    '<text class="zone-name" x="' + (local.x + 16) + '" y="' + (local.y + 27) + '">本机' + (relay?.self?.name ? " · " + svgEsc(clip(relay.self.name, 20)) : "") + "</text>" +
    '<text class="zone-sub" x="' + (local.x + local.w - 16) + '" y="' + (local.y + 27) + '" text-anchor="end">' + svgEsc(down ? "路由离线，消息暂停流转" : (model.seated < model.sessions ? "显示 " + model.seated + " / " : "") + model.sessions + " 个会话 · " + state.rows.length + " 条消息") + "</text>");
  // Flows are drawn over the zones and docks but under every session, the gate and the router.
  const drawn = drawnFlows(model, focus);
  for (const flow of drawn.flows) {
    const cls = ["flow", flow.tone, flow.live ? "live" : "", focus && !focus.flows.has(flow.key) ? "dim" : "", sel?.type === "flow" && sel.key === flow.key ? "sel" : "", focus?.flows.has(flow.key) ? "lit" : ""].filter(Boolean).join(" ");
    lines.push('<g class="' + cls + '" data-flow="' + esc(flow.key) + '" tabindex="0" role="button" aria-label="' + esc(flow.ends.map(placeLabel).join(" 与 ") + " 之间 " + flow.count + " 条消息") + '">' +
      '<path class="hit" d="' + flow.d + '"/><path class="line" data-sw="' + flow.weight + '" d="' + flow.d + '"/></g>');
  }
  // Relay gate
  const live = relay?.phase === "connected", gateTone = !relay || !joined() ? "ghost" : live ? "remote" : phase.tone;
  seats.push('<g class="gate ' + gateTone + (sel?.type === "gate" ? " sel" : "") + '" data-gate="1" tabindex="0" role="button" aria-label="中继：' + esc(phase?.label ?? "正在读取") + '">' +
    '<rect class="rail" x="' + (gate.x - 4) + '" y="' + (gate.y + 62) + '" width="8" height="' + (gate.h - 62) + '" rx="4"/>' +
    '<rect class="plate" x="' + (gate.x - 33) + '" y="' + gate.y + '" width="66" height="50" rx="10"/>' +
    '<text class="lbl" x="' + gate.x + '" y="' + (gate.y + 21) + '" text-anchor="middle">中继</text>' +
    '<text class="sub" x="' + gate.x + '" y="' + (gate.y + 38) + '" text-anchor="middle">' + svgEsc(clip(phase?.label ?? "读取中", 6)) + "</text></g>");
  // Local docks
  for (const dock of model.docks) {
    const d = dock.info ?? { tone: "idle", label: "" };
    const dim = focus && !focus.places.has("dock|" + dock.app) && ![...dock.chips.map((chip) => chip.key), ...(dock.more?.keys ?? [])].some((key) => focus.places.has(key));
    const cls = esc(d.tone) + (sel?.type === "app" && sel.id === dock.app ? " sel" : "") + (dim ? " dim" : "");
    const label = 'data-app="' + esc(dock.app) + '" tabindex="0" role="button" aria-label="' + esc(appName(dock.app) + "：" + d.label) + '"';
    parts.push('<g class="dock ' + cls + '" ' + label + '><rect class="box" x="' + dock.x + '" y="' + dock.y + '" width="' + dock.w + '" height="' + dock.h + '" rx="10"/>' +
      (dock.chips.length || dock.more ? "" : '<text class="hint" x="' + (dock.x + 24) + '" y="' + (dock.y + 62) + '">还没有消息往来</text>') + "</g>");
    // The dock's name and state sit above the flows so a line never strikes them out.
    seats.push('<g class="dock head ' + cls + '" data-app="' + esc(dock.app) + '" aria-hidden="true">' +
      '<rect class="hue" data-hue="' + esc(meta(dock.app).hue) + '" x="' + (dock.x + 12) + '" y="' + (dock.y + 13) + '" width="4" height="16" rx="2"/>' +
      '<text class="lbl" x="' + (dock.x + 24) + '" y="' + (dock.y + 26) + '">' + svgEsc(clip(appName(dock.app), 14)) + "</text>" +
      '<text class="sub" x="' + (dock.x + dock.w - 32) + '" y="' + (dock.y + 26) + '" text-anchor="end">' + svgEsc(clip([d.label, subtitle(dock.app)].filter(Boolean).join(" · "), Math.max(6, Math.floor((dock.w - 150) / 8)))) + "</text>" +
      '<circle class="state" cx="' + (dock.x + dock.w - 20) + '" cy="' + (dock.y + 21) + '" r="4.5"/></g>');
    for (const chip of dock.chips) seats.push(chipSvg(chip, focus));
    if (dock.more) seats.push(moreSvg(dock.more, focus, 'data-app="' + esc(dock.app) + '"'));
  }
  // Router
  seats.push('<g class="hub' + (down ? " down" : "") + (sel?.type === "router" ? " sel" : "") + (focus && !focus.places.has("router") ? " dim" : "") + '" data-router="1" tabindex="0" role="button" aria-label="本机路由">' +
    '<rect x="' + hub.x + '" y="' + hub.y + '" width="' + hub.w + '" height="' + hub.h + '" rx="12"/>' +
    '<circle class="state" cx="' + (hub.x + hub.w / 2) + '" cy="' + (hub.y + 22) + '" r="5"/>' +
    '<text class="lbl" x="' + (hub.x + hub.w / 2) + '" y="' + (hub.y + 50) + '" text-anchor="middle">路由</text>' +
    '<text class="sub" x="' + (hub.x + hub.w / 2) + '" y="' + (hub.y + 68) + '" text-anchor="middle">' + (down ? "离线" : "在线") + "</text></g>");
  // Other machines
  for (const zone of model.zones) {
    const dim = focus && !focus.places.has("zone|" + zone.nodeId) && ![...zone.chips.map((chip) => chip.key), ...(zone.more?.keys ?? [])].some((key) => focus.places.has(key));
    parts.push('<g class="zone-remote' + (zone.online ? " online" : "") + (sel?.type === "node" && sel.id === zone.nodeId ? " sel" : "") + (dim ? " dim" : "") + '" data-node="' + esc(zone.nodeId) + '" tabindex="0" role="button" aria-label="' + esc(zone.name + (zone.online ? " 在线" : " 离线")) + '">' +
      '<rect class="zone" x="' + zone.x + '" y="' + zone.y + '" width="' + zone.w + '" height="' + zone.h + '" rx="14"/>' +
      '<circle class="state" cx="' + (zone.x + 20) + '" cy="' + (zone.y + 22) + '" r="4.5"/>' +
      '<text class="zone-name" x="' + (zone.x + 32) + '" y="' + (zone.y + 27) + '">' + svgEsc(clip(zone.name, 16)) + "</text>" +
      '<text class="zone-sub" x="' + (zone.x + zone.w - 14) + '" y="' + (zone.y + 27) + '" text-anchor="end">' + (zone.known ? (zone.online ? "在线" : "离线") : "不在名册") + "</text>" +
      (zone.chips.length || zone.more ? "" : '<text class="hint" x="' + (zone.x + 20) + '" y="' + (zone.y + 64) + '">还没有跨机消息</text>') + "</g>");
    for (const chip of zone.chips) seats.push(chipSvg(chip, focus));
    if (zone.more) seats.push(moreSvg(zone.more, focus, 'data-node="' + esc(zone.nodeId) + '"'));
  }
  if (model.overflow) {
    const box = model.overflow;
    parts.push('<g class="zone-remote more" data-page="relay" tabindex="0" role="button"><rect class="zone" x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.h + '" rx="14"/>' +
      '<text class="zone-name" x="' + (box.x + 32) + '" y="' + (box.y + box.h / 2 + 5) + '">另有 ' + box.count + " 台机器</text>" +
      '<text class="zone-sub" x="' + (box.x + box.w - 14) + '" y="' + (box.y + box.h / 2 + 5) + '" text-anchor="end">' + box.online + " 台在线</text></g>");
  }
  if (model.ghost) {
    const box = model.ghost, lines = !relay ? ["正在读取多机状态"] : !joined() ? ["这台机器还没有加入多机线路。", "加入后，名册里的其他机器", "会作为区域出现在这里。"]
      : ["connected", "offline"].includes(relay.phase) ? ["名册里还没有其他机器。"] : ["中继链路就绪后，", "这里显示名册里的其他机器。"];
    parts.push('<g class="zone-remote ghost" data-page="relay" tabindex="0" role="button" aria-label="其他机器：查看多机"><rect class="zone" x="' + box.x + '" y="' + box.y + '" width="' + box.w + '" height="' + box.h + '" rx="14"/>' +
      '<text class="zone-name" x="' + (box.x + 20) + '" y="' + (box.y + 27) + '">其他机器</text>' +
      lines.map((line, i) => '<text class="hint" x="' + (box.x + 20) + '" y="' + (box.y + 64 + i * 20) + '">' + svgEsc(line) + "</text>").join("") + "</g>");
  }
  parts.push(...lines, ...seats);
  // Messages standing on their lines: the position is the stage.
  for (const flow of drawn.flows) {
    for (const packet of flow.packets) {
      const single = packet.ids.length === 1, hit = focus?.ids.size ? packet.ids.some((id) => focus.ids.has(id)) : false;
      const cls = ["packet", packet.tone, packet.moving ? "moving" : "", focus && !focus.flows.has(flow.key) ? "dim" : "", hit ? "sel" : ""].filter(Boolean).join(" ");
      const stageNames = [...new Set(packet.ids.map((id) => stages[state.rows.find((row) => row.id === id)?.stage] ?? ""))].filter(Boolean).join("、");
      parts.push('<g class="' + cls + '" ' + (single ? 'data-id="' + esc(packet.ids[0]) + '"' : 'data-flow="' + esc(flow.key) + '"') + ' tabindex="0" role="button" aria-label="' + esc(packet.ids.length + " 条消息：" + stageNames) + '">' +
        "<title>" + svgEsc(packet.ids.length + " 条 · " + stageNames) + "</title>" +
        (packet.moving ? '<circle class="halo" cx="' + packet.x + '" cy="' + packet.y + '" r="7"/>' : "") +
        '<circle class="body" cx="' + packet.x + '" cy="' + packet.y + '" r="' + (single ? 5.5 : 8) + '"/>' +
        (single ? (packet.tone === "bad" ? '<path class="glyph" d="M' + packet.x + " " + (packet.y - 2.6) + "v2.8m0 2v.4" + '"/>' : "")
          : '<text x="' + packet.x + '" y="' + (packet.y + 3.6) + '" text-anchor="middle">' + packet.ids.length + "</text>") + "</g>");
    }
  }
  return '<svg class="space-map" width="' + model.width + '" height="' + model.height + '" viewBox="0 0 ' + model.width + " " + model.height + '" role="group" aria-label="协作空间">' + parts.join("") + "</svg>";
}
let spaceModel = null;
function renderSpace() {
  if (!Space) return;
  const box = $("space"), snap = state.snapshot ?? {};
  spaceModel = Space.build({
    width: box.clientWidth, height: box.clientHeight, rows: state.rows,
    apps: appIds().map((id) => { const d = diagnose(id); return { id, tone: d.tone, label: d.label }; }),
    nodes: state.relay?.nodes ?? [], workers: snap.workers ?? [],
  });
  box.innerHTML = spaceSvg(spaceModel);
}
function renderBelt() {
  if (!Space) return;
  const cells = Space.belt(state.rows), c = counts();
  $("belt").innerHTML = '<div class="belt-track">' + cells.map((cell, i) => {
    const active = state.sel?.type === "stage" && state.sel.key === cell.key;
    return '<button class="cell ' + cell.tone + (cell.count ? "" : " zero") + (active ? " active" : "") + '" data-stage="' + cell.key + '" aria-pressed="' + active + '">' +
      "<span>" + esc(cell.label) + "</span><b>" + cell.count + (cell.crossCount && !cell.cross ? "<small>" + cell.crossCount + " 条跨机</small>" : "") + "</b></button>" +
      (i < 5 ? '<i class="join" aria-hidden="true">›</i>' : i === 5 ? '<i class="gap" aria-hidden="true"></i>' : "");
  }).join("") + "</div>" +
    '<div class="belt-side"><span class="muted small">' + (c.reviewed ? "已复核 " + c.reviewed + " 条<br>" : "") + "共 " + c.all + ' 条</span><button class="secondary" data-page="messages">消息台账</button></div>';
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
  $("scope-chips").innerHTML = scope ? '<button class="toggle-chip" data-unscope aria-pressed="true">阶段：' + esc(beltCell(scope)?.label ?? scope) + " ×</button>" : "";
  const filtered = state.rows.filter((r) => (!state.filter || queueGroup(r) === state.filter) && (!state.crossOnly || r.crossNode) && (!scope || inStage(r, scope)) && (!q || JSON.stringify(r).toLowerCase().includes(q)));
  const size = 20;
  state.index = Math.min(state.index, Math.max(0, Math.ceil(filtered.length / size) - 1));
  const start = state.index * size;
  $("rows").innerHTML = filtered.slice(start, start + size).map(rowHtml).join("") ||
    '<tr><td colspan="5" class="empty">' + (state.queueError ? "队列暂不可用" : state.crossOnly && !c.cross ? "还没有跨机消息" : "没有匹配的消息") + "</td></tr>";
  $("range").textContent = filtered.length ? start + 1 + "–" + Math.min(start + size, filtered.length) + " / " + filtered.length + " 条" : "0 条";
  $("prev").disabled = start === 0;
  $("next").disabled = start + size >= filtered.length;
}
function workerSummary(id) {
  const snap = state.snapshot ?? {}, workers = (snap.workers ?? []).filter((w) => w.app === id);
  if (snap.unverifiedWorkerApps?.includes(id)) return '<div class="workers">暂时无法核验 MCP 进程，请刷新后再查看。</div>';
  if (!workers.length) return '<div class="workers">暂无已核实的 MCP 进程</div>';
  const stale = workers.filter((w) => w.revision && w.revision !== snap.installedRevision).length;
  const rows = workers.map((w) => "<li>" + esc(w.threadId || "进程 " + w.pid) + " · " + (!w.revision ? "版本未知" : w.revision === snap.installedRevision ? "当前版本" : "建议重载") + "</li>");
  const hint = id === "claude" ? "空闲时可重连指定会话。" : "在空闲且无受保护会话时全局重载。";
  return '<details class="workers"><summary>MCP 进程 ' + workers.length + " 个，" + stale + " 个建议重载</summary><ul>" + rows.join("") + "</ul>" + hint + "</details>";
}
function renderCompat() {
  const snap = state.snapshot ?? {}, ids = Object.keys(snap.apps ?? {}).filter((id) => !probeGated(id));
  const gated = Object.keys(snap.apps ?? {}).filter(probeGated);
  const previous = Object.fromEntries([...$("packages").querySelectorAll("select[data-app]")].map((e) => [e.dataset.app, e.options.length > 1 ? e.value : undefined]));
  const openWorkers = new Set([...$("packages").querySelectorAll("details.workers[open]")].map((e) => e.closest("[data-card]").dataset.card));
  $("packages").innerHTML = ids.map((id) => {
    const row = snap.apps[id] ?? {}, d = diagnose(id), cert = snap.certifications?.[id];
    const profiles = (snap.profiles ?? []).filter((p) => p.app === id), selected = previous[id] ?? "";
    const button = (action, title, primary = false) => '<button data-kind="' + action + '" data-app="' + id + '" class="' + (primary ? "primary" : "secondary") + '"' + (locked() ? " disabled" : "") + ">" + title + "</button>";
    return '<article class="app-card compat-card ' + d.tone + '" data-card="' + esc(id) + '"><div class="app-head">' + monogram(id) + '<div class="names"><b>' + esc(appName(id)) + "</b><small>" + esc(version(row)) + "</small></div>" + badge(d.tone, d.label) + "</div>" +
      '<div class="package-grid"><div class="field"><span>当前适配包</span><code>' + esc(row.profileId || row.code || "尚未匹配") + "</code></div>" +
      '<div class="field"><span>最近验收</span><b>' + (cert ? esc(cert.runId.slice(0, 8)) + " · " + esc(cert.stage === "passed" ? "通过" : cert.stage) : "—") + "</b></div>" +
      '<div class="field"><span>附着阶段</span><b>' + esc({ attached: "已附着", ready: "已就绪", selected: "已匹配", notAttached: "未附着", blocked: "已阻止" }[row.phase] ?? row.phase ?? "—") + "</b></div></div>" +
      issueHtml(id, d.issue) + workerSummary(id) + capsHtml(id) +
      (cert?.cleanup?.manualCleanupRequired ? '<p class="workers">最近验收的测试会话未自动归档（' + esc(cert.cleanup.hint || "当前构建未验证归档能力或归档跳过") + "），请手动归档清理：<code>" + esc((cert.cleanup.threadIds ?? []).join(", ")) + "</code></p>" :
        row.profileId && !(row.capabilities ?? []).includes("archive") ? '<p class="workers">当前适配包尚未验证「归档」能力；若运行验收中断将跳过自动归档，需手动清理测试会话。</p>' : "") +
      '<div class="compat-actions">' + button("probe", "检查连接") + button("upstream", "检查 GitHub") + button("local", "导入本机包") + button("discover", "生成候选") +
      '<span class="spacer"></span><label>激活<select data-app="' + esc(id) + '"><option value="">自动匹配</option>' +
      profiles.map((p) => '<option value="' + esc(p.id) + '"' + (p.id === selected ? " selected" : "") + ">" + esc(p.id) + "</option>").join("") + "</select></label>" + button("activate", "空闲时激活", true) + "</div></article>";
  }).join("") + gated.map((id) => appCard(id).replace("</article>", '<p class="workers">' + esc(appName(id)) + " 不使用适配包：每次连接前实时探测原生接口契约，上方列出各项检查。</p></article>")).join("") ||
    '<p class="empty">没有检测到桌面应用</p>';
  for (const id of openWorkers) $("packages").querySelector('[data-card="' + id + '"] details.workers')?.setAttribute("open", "");
  const select = $("certify-app"), current = state.certifyApp ?? select.value;
  select.innerHTML = ids.map((id) => '<option value="' + esc(id) + '"' + (id === current ? " selected" : "") + ">" + esc(appName(id)) + "</option>").join("");
  const profiles = snap.profiles ?? [];
  $("profile-count").textContent = profiles.length + " 个";
  $("profiles").innerHTML = profiles.map((p) => "<tr" + (snap.apps?.[p.app]?.profileId === p.id ? ' class="current"' : "") + '><td><code>' + esc(p.id) + "</code>" + (snap.apps?.[p.app]?.profileId === p.id ? " " + badge("ok", "使用中") : "") + "</td><td>" + tag(p.app) + "</td><td>" + esc(p.version ?? "—") + '</td><td class="err">' + esc((p.capabilities ?? []).map(capLabel).join(" · ") || "—") + "</td></tr>").join("") ||
    '<tr><td colspan="4" class="empty">没有已安装的适配包</td></tr>';
}
function renderHealth() {
  const snap = state.snapshot ?? {}, sup = snap.supervisor;
  $("app-grid").innerHTML = appIds().map(appCard).join("");
  const services = Object.entries(sup?.services ?? {});
  const unhealthy = services.filter(([, s]) => s.state !== "healthy").length;
  $("supervisor").innerHTML =
    '<div class="headline ' + (!sup ? "bad" : unhealthy ? "warn" : "ok") + '"><span class="glyph">' + icon(!sup || unhealthy ? "alert" : "check") + "</span><div><b>" +
    (!sup ? "监督器不可用" : unhealthy ? unhealthy + " 个后台服务不在正常状态" : "后台服务运行正常") + "</b><small>" +
    (sup ? "监督器启动于 " + time(sup.startedAt) + "，最近巡检 " + ago(sup.lastTickAt) + (sup.paused ? " · 已暂停" : "") : "无法读取监督器状态") + "</small></div></div>" +
    '<div class="kpi"><span>后台服务</span><b>' + (services.length - unhealthy) + "<small> / " + services.length + " 正常</small></b></div>" +
    '<div class="kpi"><span>累计自动恢复</span><b>' + (sup?.recoveries ?? "—") + "</b></div>" +
    '<div class="kpi"><span>消息路由</span><b>' + (state.queueError ? "离线" : "在线") + "</b></div>";
  $("services").innerHTML = services.map(([name, s]) => {
    const [label, tone] = SERVICE_STATES[s.state] ?? [s.state ?? "未知", "idle"];
    return "<tr><td><b>" + esc(SERVICES[name] ?? name) + '</b> <span class="uid">' + esc(name) + "</span></td><td>" + badge(tone, label) + '</td><td class="mono">' + esc(s.pid ?? "—") + "</td><td>" + esc(s.restarts ?? 0) + '</td><td class="err">' + esc(s.lastError ?? "") + "</td></tr>";
  }).join("") || '<tr><td colspan="5" class="empty">没有服务数据</td></tr>';
  const ids = appIds().filter((id) => snap.health?.[id] || ORDER.includes(id));
  $("probes").innerHTML = ids.map((id) => {
    const h = snap.health?.[id];
    if (!h) return '<article class="app-card idle"><div class="app-head">' + monogram(id) + '<div class="names"><b>' + esc(appName(id)) + "</b><small>尚无探测记录</small></div>" + badge("idle", "无数据") + "</div></article>";
    const stale = !fresh(h) || h.status === "stale";
    const tone = stale ? "idle" : { healthy: "ok", degraded: "warn", unhealthy: "bad", paused: "idle" }[h.status] ?? "info";
    const statusText = { healthy: "健康", degraded: "降级", unhealthy: "故障", checking: "检查中", stale: "待刷新", paused: "窗口已关闭" }[h.status] ?? h.status;
    const label = stale && h.status !== "stale" ? "过期 · " + statusText : statusText;
    const stepRows = (h.steps ?? []).map((step) => {
      const pct = step.timeoutMs ? Math.min(100, (step.elapsedMs / step.timeoutMs) * 100) : 0;
      return '<div class="probe-step"><span>' + esc(STEP_NAMES[step.step] ?? step.step) + '</span><span class="bar' + (step.ok ? "" : " bad") + '"><i data-w="' + pct.toFixed(1) + '"></i></span><span>' + esc(step.elapsedMs) + " ms" + (step.ok ? "" : " ✕") + "</span></div>";
    }).join("");
    const issue = h.status === "healthy" ? null
      : h.status === "stale" && !h.failedStep ? { tone: "idle", title: "探测样本已超过 15 分钟",
          lines: [esc(h.repair || "探测只在会话调用 bridge_health 时按需运行，旧样本不代表当前故障。")] }
      : { tone: stale ? "idle" : tone, title: (stale ? "上次结果：" : "") + (STEP_NAMES[h.failedStep] ?? h.failedStep ?? "探测") + " 失败" + (h.consecutiveFailures ? "（连续 " + h.consecutiveFailures + " 次）" : ""),
          lines: [(h.errorCode ? "<code>" + esc(h.errorCode) + "</code> " : "") + esc(h.error ?? ""), h.repair ? esc(h.repair) : "",
            stale ? "这是 " + esc(ago(h.checkedAt)) + "的结果，不代表当前状态。探测只在会话调用 bridge_health 时运行。" : ""].filter(Boolean), raw: true };
    return '<article class="app-card ' + tone + '"><div class="app-head">' + monogram(id) + '<div class="names"><b>' + esc(appName(id)) + "</b><small>" + esc(ago(h.checkedAt)) + " · 共 " + esc(h.elapsedMs ?? "—") + " ms</small></div>" + badge(tone, label) + "</div>" +
      '<div class="probe-steps">' + stepRows + "</div>" + issueHtml(id, issue) + "</article>";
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
  current: ["已是当前版本", "ok"], outdated: ["需要更新", "warn"], missing: ["未配置", "warn"], unreadable: ["无法读取", "bad"],
  "not-installed": ["插件未安装", "idle"], "not-applicable": ["不适用", "idle"],
};
const SKILL_STATES = {
  current: ["已是当前版本", "ok"], outdated: ["需要更新", "warn"], missing: ["未安装", "warn"], modified: ["被改动", "warn"], unmanaged: ["同名 skill 非本项目", "bad"],
};
const SKILL_TARGETS = { claude: "~/.claude/skills", agents: "~/.agents/skills（Codex 与 DeepSeek 共用）", antigravity: "Antigravity 插件 skills/" };
const CHANGE_TITLES = {
  "mcp-config": (c) => appName(c.app) + " MCP 配置",
  "cc-switch": () => "cc-switch 登记",
  "antigravity-plugin": () => "Antigravity 插件（MCP 与 skill）",
  skill: (c) => "desktop-bridge skill · " + (SKILL_TARGETS[c.target] ?? c.target),
};
function setupPending(plan) {
  return (plan?.changes ?? []).length;
}
function versionCell(states, row, configured, current) {
  const [label, tone] = states[row?.state] ?? [row?.state ?? "未知", "idle"];
  const pending = row?.pending && row.state === "current" ? badge("warn", "路径待更新") : "";
  const versions = configured || row?.state === "outdated" || row?.state === "current"
    ? '<div class="setup-versions"><code>' + esc(short(configured)) + "</code> → <code>" + esc(short(current)) + "</code></div>" : "";
  return badge(tone, label) + pending + (row?.ccSwitchPending ? badge("warn", "cc-switch 待同步") : "") + versions +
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
    body = '<p class="muted small">' + esc({ create: "新建", "backup-and-replace": "备份后替换" }[change.action] ?? change.action) + " · " +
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
  const title = state.setupError ? "无法检查接入配置" : !plan ? (state.setupLoading ? "正在检查接入配置…" : "尚未检查") :
    errorsList.length ? "有配置无法自动处理" : pending ? pending + " 项待安装或更新" : "MCP 配置与 skill 均为当前版本";
  const apps = plan ? Object.values(plan.apps) : [];
  const mcpCurrent = apps.filter((a) => a.mcp.state === "current" && !a.mcp.pending).length, mcpTotal = apps.filter((a) => !["not-applicable", "not-installed"].includes(a.mcp.state)).length;
  const skillCurrent = apps.filter((a) => a.skill.state === "current").length;
  $("setup-summary").innerHTML =
    '<div class="headline ' + tone + '"><span class="glyph">' + icon(tone === "ok" ? "check" : tone === "idle" ? "minus" : "alert") + "</span><div><b>" + esc(title) + "</b><small>" +
    esc(state.setupError || (plan ? "检查于 " + time(plan.checkedAt) : "打开本页时检查")) + "</small></div></div>" +
    '<div class="kpi"><span>当前客户端版本</span><b class="mono">' + esc(short(plan?.clientRevision)) + "</b></div>" +
    '<div class="kpi"><span>当前 skill 版本</span><b class="mono">' + esc(short(plan?.skillRevision)) + "</b></div>" +
    '<div class="kpi' + (plan && (mcpCurrent < mcpTotal || skillCurrent < apps.length) ? " warn" : "") + '"><span>已是当前版本</span><b>' +
    (plan ? mcpCurrent + "<small> / " + mcpTotal + " MCP</small> · " + skillCurrent + "<small> / " + apps.length + " skill</small>" : "—") + "</b></div>";
  const order = ORDER.filter((id) => plan?.apps?.[id]);
  $("setup-rows").innerHTML = order.map((id) => {
    const row = plan.apps[id];
    const where = [row.mcp.file, row.skill.path].filter(Boolean).map(pathCode).join("<br>");
    const skillVersions = { ...row.skill, pending: false };
    return "<tr><td>" + monogram(id) + " <b>" + esc(appName(id)) + "</b></td><td>" + versionCell(MCP_STATES, row.mcp, row.mcp.configuredRevision, row.mcp.currentRevision) +
      "</td><td>" + versionCell(SKILL_STATES, skillVersions, row.skill.installedRevision, row.skill.revision) +
      (row.skill.action === "skip" ? '<div class="muted small">' + esc(row.skill.reason ?? "") + "</div>" : "") + '</td><td class="setup-where">' + where + "</td></tr>";
  }).join("") || '<tr><td colspan="4" class="empty">' + (state.setupLoading ? "正在检查…" : "没有数据") + "</td></tr>";
  $("setup-changes").innerHTML = errorsList.map((e) => '<p class="detail-error">' + esc(e) + "</p>").join("") +
    ((plan?.changes ?? []).map(changeHtml).join("") || (plan ? '<p class="empty">没有需要改动的内容。</p>' : ""));
  $("setup-apply").disabled = locked() || state.setupLoading || !pending || errorsList.length > 0;
  $("setup-apply").textContent = pending ? "全部安装 / 更新（" + pending + " 项）" : "全部安装 / 更新";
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
  $("setup-result").textContent = "正在写入配置与 skill…";
  try {
    const result = await window.bridge.setup("apply", state.setup.planId);
    state.setup = { ...result.status, checkedAt: new Date().toISOString() };
    const backups = [result.results?.mcp?.backupDirectory, result.results?.antigravity?.backupDirectory].filter(Boolean);
    $("setup-result").textContent = "已应用 " + result.applied + " 项改动。" + (backups.length ? "备份：" + backups.map(tilde).join("、") + "。" : "") +
      (result.status.changes.length ? "仍有 " + result.status.changes.length + " 项未完成，请检查。" : "下一步：让已运行的会话加载新配置。");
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
  $("setup-reload-result").textContent = "正在请求 Codex 全局重载 MCP…";
  try {
    const result = await window.bridge.setup("reload-codex");
    $("setup-reload-result").textContent = "Codex 已重新加载 MCP" + (result?.reloads ? "（第 " + result.reloads + " 次）" : "") + "。各会话下一次调用 bridge_self 时可核验新的客户端版本。";
  } catch (e) {
    $("setup-reload-result").textContent = "未能重载：" + e.message + "。有会话运行中、待审批或存在受保护会话时会推迟，空闲后再试。";
  } finally {
    state.busy = false;
    syncMaintenanceControls();
    render();
  }
};

/* ---------- Multi-machine view ---------- */
// Exposure actions (src/relay/exposure.mjs §10), in display order.
const EXPOSURE_ACTIONS = [
  ["list", "列出", "出现在对方的会话列表里"],
  ["read", "读取", "对方可读取该会话最近最多 20 轮"],
  ["message", "投递", "对方可向该会话发送消息"],
];
function command(text) {
  return '<div class="command"><code>' + esc(text) + '</code><button class="icon-button" data-copy-text="' + esc(text) + '" title="复制命令" aria-label="复制命令">' + icon("copy") + "</button></div>";
}
function renderMesh() {
  const relay = state.relay, phase = relayPhase();
  if (!relay) {
    $("mesh").innerHTML = '<div class="lead ' + (state.relayError ? "bad" : "idle") + '"><span>多机线路</span><b>' + (state.relayError ? "无法读取" : "正在读取") + "</b><small>" + esc(state.relayError) + "</small></div><div></div><div></div><div></div>";
    return;
  }
  const status = relay.statusAt ? "状态更新于 " + ago(relay.statusAt) : relay.heartbeatAgeMs != null ? "链路心跳 " + Math.round(relay.heartbeatAgeMs / 1000) + " 秒前" : "尚无链路状态";
  $("mesh").innerHTML =
    '<div class="lead ' + esc(phase.tone === "remote" ? "" : phase.tone) + '"><span>多机线路</span><b>' + esc(phase.label) + "</b><small>" + esc(phase.sub) + "</small></div>" +
    "<div><span>本机节点</span><b>" + esc(relay.self?.name ?? "尚未创建") + '</b><small class="mono" title="' + esc(relay.self?.nodeId ?? "") + '">' + esc(relay.self?.nodeId ?? "运行 relay init 后生成") + "</small></div>" +
    "<div><span>中继</span><b>" + esc(relay.relayHost ?? "未配置") + "</b><small>" + esc(relay.rosterVersion != null ? "名册第 " + relay.rosterVersion + " 版" : relay.meshId ? "已入网" : "尚未入网") + "</small></div>" +
    "<div><span>其他机器在线</span><b class=\"num\">" + (joined() ? relay.online + " / " + relay.nodes.length : "—") + "</b><small>" + esc(status) + "</small></div>";
}
function renderGuide() {
  const relay = state.relay, phase = relay?.phase;
  const show = !!relay && ["not_initialized", "not_enrolled", "link_stopped", "link_starting"].includes(phase);
  $("relay-guide").hidden = !show;
  if (!show) return;
  const order = ["not_initialized", "not_enrolled", "link"], at = phase.startsWith("link") ? 2 : order.indexOf(phase);
  const host = relay.relayHost ?? "<中继域名>";
  const svc = relay.service;
  const steps = [
    ["生成本机身份", "为这台机器创建节点密钥并记录中继地址。名称会出现在其他机器的名册里。",
      command("desktop-agent-bridge relay init --name <本机名称> --relay wss://" + host + "/v1/link --origin https://" + host)],
    ["加入 mesh", "命令会打印一个入网链接，15 分钟内在控制端手机上打开并用 passkey 确认。链接里只有公钥和一次性码。",
      command("desktop-agent-bridge relay enroll")],
    ["启动中继链路", svc ? "监督器中的 relay-link 状态：" + (SERVICE_STATES[svc.state]?.[0] ?? svc.state ?? "未知") + (svc.lastError ? "（" + svc.lastError + "）" : "") + "。持续异常时到「健康」页查看后台服务。"
      : "入网后监督器会自动启动 relay-link（不占用新的本机端口），连上中继后这里会显示名册里的其他机器。", ""],
  ];
  $("relay-guide-title").textContent = at < 2 ? "让这台机器加入多机线路" : "等待中继链路就绪";
  $("relay-steps").innerHTML = steps.map(([title, note, extra], i) =>
    '<li class="' + (i < at ? "done" : i === at ? "current" : "") + '"><b>' + esc(title) + "</b><p>" + esc(note) + "</p>" + (i === at ? extra : "") + "</li>").join("");
}
function renderNodes() {
  const relay = state.relay, nodes = relay?.nodes ?? [];
  $("node-count").textContent = joined() ? nodes.length + " 台" : "";
  $("node-rows").innerHTML = nodes.map((node) => {
    const related = state.rows.filter((row) => row.from?.node === node.nodeId || row.to?.node === node.nodeId);
    return '<tr><td><span class="node-name"><span class="dot' + (node.online ? " remote" : "") + '"></span>' + esc(node.name) + "</span></td>" +
      '<td><span class="uid" title="' + esc(node.nodeId) + '">' + esc(node.nodeId.slice(0, 14)) + '…</span> <button class="link" data-copy-text="' + esc(node.nodeId) + '">复制</button></td>' +
      "<td>" + badge(node.online ? "remote" : "idle", node.online ? "在线" : "离线") + '</td><td class="num">' + related.length + "</td><td><time>" + (related[0] ? time(related[0].createdAt) : "—") + "</time></td></tr>";
  }).join("") || '<tr><td colspan="5" class="empty">' + (!joined() ? "加入多机线路后，这里列出名册里的其他机器" : ["connected", "offline"].includes(relay.phase) ? "名册里还没有其他机器" : "中继链路就绪后，这里列出名册里的其他机器") + "</td></tr>";
  const cross = state.rows.filter((row) => row.crossNode).slice(0, 8);
  $("relay-recent").innerHTML = cross.length ? '<table class="table compact"><tbody>' + cross.map(rowHtml).join("") + "</tbody></table>" : '<p class="empty">还没有跨机消息</p>';
}
function peerChip(peer) {
  if (peer === "*") return '<span class="chip remote">所有节点</span>';
  const known = state.relay?.nodes?.find((node) => node.name === peer || node.nodeId === peer);
  return '<span class="chip' + (known ? " remote" : "") + '" title="' + esc(known ? known.nodeId : "名册里没有这个节点") + '">' + esc(known ? known.name : peer) + "</span>";
}
function renderExposureView() {
  const exposure = state.relay?.exposure;
  $("exposure-edit").disabled = !state.relay || locked() || !!state.exposureDraft;
  if (!exposure) { $("exposure-view").innerHTML = '<p class="empty">正在读取</p>'; return; }
  const note = '<p class="muted small">受保护会话（当前 ' + exposure.protectedCount + " 个）无论清单怎么写都不会暴露。</p>";
  if (exposure.error) {
    $("exposure-view").innerHTML = '<p class="detail-error"><b>暴露清单无法读取</b>' + esc(exposure.error) + "。路由按出错处理，远程节点目前列不出也投递不了本机会话。编辑并保存会替换这个文件。</p>" + note;
    return;
  }
  $("exposure-view").innerHTML = (exposure.rules.length ? '<div class="rules">' + exposure.rules.map((rule) =>
    '<dl class="rule"><dt>来自</dt><dd>' + rule.peers.map(peerChip).join("") + "</dd><dt>应用</dt><dd>" + tag(rule.app) + "</dd>" +
    "<dt>允许</dt><dd>" + EXPOSURE_ACTIONS.filter(([key]) => rule.allow.includes(key)).map(([key, label, note]) => '<span class="chip" title="' + esc(note) + '">' + esc(label) + "</span>").join("") + "</dd>" +
    (rule.threads ? "<dt>会话</dt><dd>" + rule.threads.map((id) => "<code>" + esc(id) + "</code>").join("") + "</dd>" : "") +
    (rule.projects ? "<dt>项目目录</dt><dd>" + rule.projects.map((dir) => "<code>" + esc(dir) + "</code>").join("") + "</dd>" : "") + "</dl>").join("") + "</div>"
    : '<p class="empty">暴露清单为空：远程节点看不到，也投递不了这台机器上的任何会话。</p>') + note;
}
const toDraft = (rule) => ({ peers: rule.peers.join(", "), app: rule.app, ...Object.fromEntries(EXPOSURE_ACTIONS.map(([key]) => [key, rule.allow.includes(key)])),
  threads: (rule.threads ?? []).join("\n"), projects: (rule.projects ?? []).join("\n") });
const draftConfig = () => ({ version: 1, rules: state.exposureDraft.map((rule) => ({
  peers: rule.peers.split(/[,，\s]+/), app: rule.app, allow: EXPOSURE_ACTIONS.map(([key]) => key).filter((key) => rule[key]),
  threads: rule.threads.split(/[\n,，]+/), projects: rule.projects.split(/\n+/),
})) });
function renderExposureEditor() {
  const editing = !!state.exposureDraft;
  $("exposure-editor").hidden = !editing;
  $("exposure-view").hidden = editing;
  if (!editing) return;
  $("peer-options").innerHTML = ['<option value="*">所有节点</option>', ...(state.relay?.nodes ?? []).map((node) => '<option value="' + esc(node.name) + '">' + esc(node.nodeId) + "</option>")].join("");
  $("exposure-rules").innerHTML = state.exposureDraft.map((rule, i) =>
    '<div class="rule-edit" data-rule="' + i + '">' +
    '<label>来自哪些节点<input type="text" data-field="peers" list="peer-options" value="' + esc(rule.peers) + '" placeholder="节点名称或 ID，用逗号分隔；* 表示所有节点" /></label>' +
    '<label>应用<select data-field="app">' + ORDER.map((id) => '<option value="' + id + '"' + (rule.app === id ? " selected" : "") + ">" + esc(appName(id)) + "</option>").join("") + "</select></label>" +
    '<div class="wide"><span class="muted small">允许</span><div class="checks">' + EXPOSURE_ACTIONS.map(([key, label, note]) =>
      '<label title="' + esc(note) + '"><input type="checkbox" data-field="' + key + '"' + (rule[key] ? " checked" : "") + " />" + esc(label) + "<small>" + esc(note) + "</small></label>").join("") + "</div></div>" +
    '<label>会话 ID（每行一个）<textarea data-field="threads" rows="3">' + esc(rule.threads) + "</textarea></label>" +
    '<label>项目目录（每行一个，包含子目录）<textarea data-field="projects" rows="3">' + esc(rule.projects) + "</textarea></label>" +
    '<div class="rule-foot"><span class="muted small">规则 ' + (i + 1) + '</span><button class="ghost" data-remove-rule="' + i + '">删除这条规则</button></div></div>').join("") ||
    '<p class="empty">没有规则：保存后远程节点看不到本机任何会话。</p>';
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
    if (!result.ok) return exposureResult("bad", "<b>不能保存：</b>" + esc(result.error));
    exposureResult("ok", "<b>格式正确，保存后生效的规则：</b>" + (result.rules.length ? "<ul>" + result.rules.map((line) => "<li>" + esc(line) + "</li>").join("") + "</ul>" : "没有规则，远程节点看不到任何会话。"));
  } catch (e) { exposureResult("bad", esc(e.message)); }
};
$("exposure-save").onclick = async () => {
  if (locked()) return;
  $("exposure-save").disabled = true;
  try {
    const result = await window.bridge.relayExposure("save", draftConfig(), state.exposureBase);
    if (result.saved) { state.relay = result.relay; stopExposureEdit(); toast("暴露清单已保存，立即生效。"); render(); return; }
    if (result.cancelled) return;
    if (result.conflict) { await loadRelay(); state.exposureBase = state.relay?.exposure.revision ?? state.exposureBase; }
    exposureResult("bad", "<b>没有保存：</b>" + esc(result.error));
  } catch (e) { exposureResult("bad", "<b>没有保存：</b>" + esc(e.message)); }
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
  const services = Object.values(snap?.supervisor?.services ?? {}), unhealthy = services.filter((s) => s.state !== "healthy").length;
  const pending = setupPending(state.setup);
  $("lamps").innerHTML =
    lamp("messages", state.queueError ? "bad" : c.issue ? "warn" : "ok", "路由", state.queueError ? "离线" : c.issue ? c.issue + " 条需检查" : c.pending ? c.pending + " 条在途" : "在线") +
    lamp("health", !snap ? "idle" : !snap.supervisor ? "bad" : unhealthy ? "warn" : "ok", "服务", !snap ? "检查中" : !snap.supervisor ? "监督器不可用" : services.length - unhealthy + " / " + services.length + " 正常") +
    lamp("compat", !snap ? "idle" : appIssues.some((d) => d.tone === "bad") ? "bad" : appIssues.length ? "warn" : "ok", "适配", !snap ? "检查中" : appIssues.length ? appIssues.length + " 个应用需处理" : ids.length + " 个应用就绪") +
    lamp("setup", state.setupError || state.setup?.errors?.length ? "bad" : !state.setup ? "idle" : pending ? "warn" : "ok", "接入", state.setupError ? "无法检查" : !state.setup ? "检查中" : pending ? pending + " 项待更新" : "当前版本") +
    lamp("relay", !phase ? "idle" : phase.tone, "中继", state.relayError ? "无法读取" : !phase ? "读取中" : joined() && state.relay.phase === "connected" ? state.relay.online + " / " + state.relay.nodes.length + " 台在线" : phase.label);
  $("checked-at").textContent = snap?.checkedAt ? "检查于 " + ago(snap.checkedAt) : "";
}
function renderAbout() {
  const snap = state.snapshot ?? {};
  $("about").innerHTML = [
    ["控制台", "Desktop Agent Bridge Console"],
    ["已安装 MCP 版本", snap.installedRevision ?? "—"],
    ["已接入应用", appIds().map(appName).join("、") || "—"],
    ["本机节点", state.relay?.self ? state.relay.self.name + "（" + state.relay.self.nodeId + "）" : "未加入多机线路"],
    ["监督器启动", snap.supervisor ? time(snap.supervisor.startedAt) : "—"],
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
const STEP_LABELS = { queued: "已入队", received: "经中继收到", relayed: "已交给中继", accepted: "对方节点已接收", delivered: "桌面接受", acknowledged: "对方确认读取", replied: "已回复" };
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
  const where = address?.node ? "节点 " + nodeLabel(address.node, nodeName) : "本机";
  const key = locate(address).key;
  return '<button class="end" data-session="' + esc(placeThread(key) ? key : "") + '"><small>' + esc(side + "，" + where) + "</small>" + tag(address?.app ?? "?") +
    '<span class="uid" title="' + esc(address?.threadId ?? "") + '">' + esc(address?.threadId ?? "—") + "</span></button>";
}
function msgItem(r) {
  return '<button class="msg" data-id="' + esc(r.id) + '"><span class="msg-title">' + esc(r.callerId || kinds[r.kind] || r.kind) + "</span>" + stagePill(r) +
    '<span class="msg-route">' + esc(placeLabel(locate(r.from).key) + " → " + placeLabel(locate(r.to).key)) + "</span><time>" + time(r.createdAt) + "</time></button>";
}
function msgList(rows, empty, scope) {
  if (!rows.length) return '<p class="empty">' + esc(empty) + "</p>";
  const shown = rows.slice(0, 12);
  return '<div class="msgs">' + shown.map(msgItem).join("") + "</div>" +
    (rows.length > shown.length || scope ? '<button class="link" data-ledger="' + esc(JSON.stringify(scope ?? {})) + '">在台账中查看全部 ' + rows.length + " 条</button>" : "");
}
function inspHead(kicker, title, extra = "") {
  return '<header class="insp-head">' + (state.sel ? '<button class="link back" data-clear>' + (state.returnTo ? "‹ 返回" + PAGES[state.returnTo][0] : "‹ 概览") + "</button>" : "") +
    "<small>" + esc(kicker) + "</small><h2>" + title + "</h2>" + extra + "</header>";
}
function inspectMessage(id) {
  const r = state.rows.find((x) => x.id === id);
  if (!r) return inspHead("消息", "这条消息已不在队列中") + '<p class="muted">它可能已被删除。</p>';
  const d = state.detail?.id === id ? state.detail : null;
  const steps = d?.steps ?? rowSteps(r), failed = group(r.stage) === "issue", code = d?.errorCode ?? r.errorCode;
  const waiting = PENDING.includes(r.stage), firstOpen = steps.findIndex((step) => !step.reached);
  const track = steps.map((step, i) => '<li class="' + (step.reached ? "reached" : waiting && i === firstOpen ? "next" : "") + (REMOTE_STEPS.includes(step.key) ? " remote" : "") + '"><span>' + esc(STEP_LABELS[step.key] ?? step.key) +
    (waiting && i === firstOpen ? "<em>正在等这一步</em>" : "") + "</span><time>" + (step.at ? time(step.at) : "") + "</time></li>").join("") +
    (failed ? '<li class="failed"><span>' + esc(stages[r.stage] ?? r.stage) + "<em>停在这里</em></span><time></time></li>" : "");
  const fields = [["消息 ID", r.id], ["调用方 ID", r.callerId], ["队列状态", r.jobStatus],
    ...(r.crossNode ? [["线路", r.from?.node ? "从另一台机器经中继送达本机" : "经中继发往另一台机器"]] : []),
    ...(d ? [["需要回复", d.expectReply ? "是" : "否"]] : []), ...(d?.taskVersion ? [["任务版本", d.taskVersion]] : []),
    ...(d?.expiresAt ? [["过期时间", time(d.expiresAt)]] : []), ...(r.review ? [["处理结论", r.review]] : []),
    ...(r.reviewedAt ? [["处理时间", time(r.reviewedAt)]] : []), ...(r.archivedAt ? [["归档时间", time(r.archivedAt)]] : [])];
  // A message whose outcome is unknown can be deleted only after the owner has recorded a conclusion.
  const deletable = typeof window.bridge.deleteMessage === "function" && !PENDING.includes(r.stage) && (r.stage !== "unknown" || !!r.reviewOutcome);
  const canReview = typeof window.bridge.reviewMessage === "function" && failed;
  const reviewForm = !canReview ? "" : r.reviewOutcome
    ? '<div class="detail-actions">' + (r.archivedAt ? "" : '<button class="secondary" data-review-archive="' + esc(r.id) + '">归档</button><button class="secondary" data-review-clear="' + esc(r.id) + '">撤销结论</button>') + "</div>"
    : '<form class="review" data-review="' + esc(r.id) + '"><b>核对目标会话后，记录处理结论</b>' +
      REVIEW_OUTCOMES.map(([value, label, hint]) => '<label><input type="radio" name="outcome" value="' + value + '" required><span>' + label + "<small>" + hint + "</small></span></label>").join("") +
      '<textarea name="note" maxlength="512" rows="2" placeholder="备注（可选）：你核对到了什么" aria-label="备注"></textarea>' +
      '<div class="detail-actions"><button class="primary">记录结论</button></div><p class="muted small">只做记录，不会重发或重放这条消息。</p></form>';
  if (!d) void loadDetail(id);
  return inspHead(kinds[r.kind] ?? r.kind, esc(r.callerId || "消息"), stagePill(r)) +
    '<div class="detail-route' + (r.crossNode ? " cross" : "") + '">' + endpointBlock(r.from, r.fromNodeName, "发出") + '<span class="arrow">→</span>' + endpointBlock(r.to, r.toNodeName, "送往") + "</div>" +
    '<ol class="track">' + track + "</ol>" +
    (r.reason || code ? '<p class="detail-error">' + (code ? "<b>" + esc(CODES[code] ?? code) + "</b>" : "") + esc(r.reason ?? code) + "</p>" : "") +
    reviewForm +
    '<dl class="facts">' + fields.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v || "—") + "</dd>").join("") + "</dl>" +
    '<div class="detail-actions"><button class="secondary" data-copy-text="' + esc(r.id) + '">复制消息 ID</button>' + (r.replyId ? '<button class="secondary" data-id="' + esc(r.replyId) + '">查看关联回复</button>' : "") +
    (deletable ? '<button class="secondary danger" data-delete="' + esc(r.id) + '">删除消息</button>' : "") + "</div>" + '<p class="muted" id="delete-result"></p>';
}
async function loadDetail(id) {
  if (typeof window.bridge.messageDetail !== "function") return;
  const ticket = ++detailRequest;
  try {
    const detail = await window.bridge.messageDetail(id);
    if (ticket === detailRequest && state.sel?.type === "message" && state.sel.id === id) { state.detail = detail; renderInspector(); }
  } catch {} // the queue row is enough to show the record
}
const rowsAt = (test) => state.rows.filter((row) => test(locate(row.from).key) || test(locate(row.to).key));
function inspectSession(key) {
  const app = placeApp(key), node = placeNode(key), thread = placeThread(key), rows = rowsAt((place) => place === key);
  const snap = state.snapshot ?? {}, worker = !node && (snap.workers ?? []).find((w) => w.app === app && w.threadId === thread);
  const facts = [["所在机器", node ? nodeName(node) : "本机" + (state.relay?.self?.name ? "（" + state.relay.self.name + "）" : "")], ["应用", appName(app)],
    ...(worker ? [["MCP 进程", "在线 · " + (!worker.revision ? "版本未知" : worker.revision === snap.installedRevision ? "当前版本" : "建议重载")]] : node ? [] : [["MCP 进程", "没有已核实的进程"]]),
    ["消息", rows.length + " 条，其中 " + rows.filter((row) => PENDING.includes(row.stage) && !row.review).length + " 条在途"]];
  return inspHead("会话", tag(app) + " " + esc(shortId(thread))) +
    '<div class="command"><code title="' + esc(thread) + '">' + esc(thread) + '</code><button class="icon-button" data-copy-text="' + esc(thread) + '" title="复制会话 ID" aria-label="复制会话 ID">' + icon("copy") + "</button></div>" +
    '<dl class="facts">' + facts.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl>" +
    "<h3>经过这个会话的消息</h3>" + msgList(rows, "还没有消息", { search: thread });
}
function inspectFlow(key) {
  const rows = state.rows.filter((row) => flowKey(row) === key), ends = key.split(" ~ ");
  return inspHead("线路", esc(ends.map(placeLabel).join(" ⇄ "))) +
    '<p class="muted">' + rows.length + " 条消息走过这条线" + (ends.some((end) => placeNode(end)) ? "，经中继跨机。" : "，都在本机。") + "</p>" + msgList(rows, "没有消息");
}
function inspectApp(id) {
  const rows = rowsAt((place) => !placeNode(place) && placeApp(place) === id);
  return inspHead("本机应用", esc(appName(id))) + appCard(id) +
    '<div class="detail-actions"><button class="secondary" data-page="compat">适配包</button><button class="secondary" data-page="health">健康与服务</button><button class="secondary" data-page="setup">MCP 接入</button></div>' +
    "<h3>最近消息</h3>" + msgList(rows, "还没有消息");
}
function inspectNode(id) {
  const node = state.relay?.nodes?.find((item) => item.nodeId === id), rows = rowsAt((place) => placeNode(place) === id);
  const rules = (state.relay?.exposure?.rules ?? []).filter((rule) => rule.peers.includes("*") || rule.peers.includes(id) || (node && rule.peers.includes(node.name)));
  return inspHead("其他机器", esc(node?.name ?? nodeLabel(id)), badge(node?.online ? "remote" : "idle", node ? (node.online ? "在线" : "离线") : "不在名册")) +
    '<div class="command"><code title="' + esc(id) + '">' + esc(id) + '</code><button class="icon-button" data-copy-text="' + esc(id) + '" title="复制节点 ID" aria-label="复制节点 ID">' + icon("copy") + "</button></div>" +
    '<p class="muted">' + (rules.length ? "暴露清单里有 " + rules.length + " 条规则允许它访问本机会话。" : "暴露清单没有向它开放任何本机会话。") + "</p>" +
    '<div class="detail-actions"><button class="secondary" data-page="relay">多机与暴露清单</button></div>' +
    "<h3>与它往来的消息</h3>" + msgList(rows, "还没有跨机消息");
}
function inspectRouter() {
  const sup = state.snapshot?.supervisor, services = Object.values(sup?.services ?? {}), unhealthy = services.filter((s) => s.state !== "healthy").length;
  const rows = rowsAt((place) => place === "router");
  return inspHead("本机", "消息路由", badge(state.queueError ? "bad" : "ok", state.queueError ? "离线" : "在线")) +
    '<dl class="facts"><dt>队列</dt><dd>' + state.rows.length + " 条消息，" + counts().pending + " 条在途</dd><dt>后台服务</dt><dd>" + (sup ? services.length - unhealthy + " / " + services.length + " 正常，累计自动恢复 " + (sup.recoveries ?? 0) + " 次" : "无法读取监督器") +
    "</dd><dt>最近巡检</dt><dd>" + esc(sup ? ago(sup.lastTickAt) : "—") + "</dd></dl>" +
    (state.queueError ? '<p class="detail-error">' + esc(state.queueError) + "</p>" : "") +
    '<div class="detail-actions"><button class="secondary" data-page="messages">消息台账</button><button class="secondary" data-page="health">健康与服务</button></div>' +
    "<h3>桥接自己发出的通知</h3>" + msgList(rows, "没有健康通知");
}
function inspectGate() {
  const relay = state.relay, phase = relayPhase(), rows = state.rows.filter((row) => row.crossNode);
  return inspHead("多机线路", "中继", phase ? badge(phase.tone, phase.label) : "") +
    '<p class="muted">' + esc(phase?.sub ?? (state.relayError || "正在读取")) + "</p>" +
    (relay ? '<dl class="facts"><dt>中继</dt><dd>' + esc(relay.relayHost ?? "未配置") + "</dd><dt>本机节点</dt><dd>" + esc(relay.self?.name ?? "尚未创建") + "</dd><dt>名册</dt><dd>" +
      esc(relay.rosterVersion != null ? "第 " + relay.rosterVersion + " 版，" + relay.online + " / " + relay.nodes.length + " 台其他机器在线" : "尚未入网") + "</dd></dl>" : "") +
    '<div class="detail-actions"><button class="secondary" data-page="relay">' + (joined() ? "节点与暴露清单" : "如何加入") + "</button></div>" +
    "<h3>跨机消息</h3>" + msgList(rows, "还没有跨机消息", { cross: true });
}
function inspectStage(key) {
  const cell = beltCell(key), rows = state.rows.filter((row) => inStage(row, key));
  return inspHead("阶段", esc(cell?.label ?? key)) +
    '<p class="muted">' + rows.length + " 条消息停在这一阶段，空间里已标出它们走的线。</p>" + msgList(rows, "没有消息停在这里", { stage: key });
}
function inspectOverview() {
  const ids = appIds(), diagnoses = ids.map((id) => [id, diagnose(id)]);
  const attention = diagnoses.filter(([, d]) => ["warn", "bad"].includes(d.tone));
  const c = counts(), relay = state.relay, phase = relayPhase();
  const relayTrouble = joined() && ["bad", "warn"].includes(phase?.tone);
  const worst = state.queueError || diagnoses.some(([, d]) => d.tone === "bad") ? "bad" : attention.length || relayTrouble || c.issue ? "warn" : state.snapshot ? "ok" : "idle";
  const headline = state.queueError ? ["路由离线", "无法读取消息队列，消息暂停流转"]
    : !state.snapshot ? ["正在检查桌面", "首次检查需要几秒"]
    : attention.length ? [attention.length + " 个应用需要处理", attention.map(([id, d]) => appName(id) + "：" + d.label).join("，")]
    : relayTrouble ? ["本机正常，" + phase.label, phase.sub]
    : c.issue ? [c.issue + " 条消息需检查", "应用和线路都正常"]
    : ["一切正常", ids.length + " 个应用接入本机路由" + (joined() ? "，" + relay.online + " / " + relay.nodes.length + " 台其他机器在线" : "")];
  const items = attention.map(([id, d]) => '<li><span class="sev ' + d.tone + '"></span><div><b>' + esc(appName(id) + "：" + (d.issue?.title ?? d.label)) + "</b><small>" + esc(d.issue?.next ?? "") + "</small>" +
    '<div class="actions"><button class="link" data-app="' + esc(id) + '">在空间中查看</button>' + (d.issue?.actions?.[0] ? actionButtons(id, [{ ...d.issue.actions[0], primary: false }]) : "") + "</div></div></li>");
  if (relayTrouble) items.push('<li><span class="sev ' + (phase.tone === "bad" ? "bad" : "warn") + '"></span><div><b>多机线路：' + esc(phase.label) + "</b><small>" + esc(phase.sub) + "。本机消息不受影响。</small>" +
    '<div class="actions"><button class="link" data-page="relay">查看多机</button></div></div></li>');
  if (c.issue) items.push('<li><span class="sev bad"></span><div><b>' + c.issue + " 条消息结果未知或失败</b><small>核对目标会话后在复核记录中说明，不会自动重放。</small>" +
    '<div class="actions"><button class="link" data-stage="issue">在空间中标出</button></div></div></li>');
  if (state.queueError) items.push('<li><span class="sev bad"></span><div><b>消息路由不可用</b><small>' + esc(state.queueError) + "</small></div></li>");
  return '<div class="verdict ' + worst + '"><b>' + esc(headline[0]) + "</b><small>" + esc(headline[1]) + "</small></div>" +
    "<h3>需要处理</h3>" + '<ul class="attention">' + (items.join("") || '<li class="all-clear"><span class="sev"></span><div><b>没有需要处理的事项</b><small>新的问题会显示在这里。</small></div></li>') + "</ul>" +
    "<h3>最近消息</h3>" + msgList(state.rows.slice(0, 6), state.queueError ? "队列暂不可用" : "还没有消息") +
    '<p class="muted small hint-line">点空间里的会话、线或线上的圆点，这里会说明它。</p>';
}
function renderInspector() {
  const sel = state.sel;
  $("inspector").innerHTML = !sel ? inspectOverview()
    : sel.type === "message" ? inspectMessage(sel.id) : sel.type === "session" ? inspectSession(sel.key) : sel.type === "flow" ? inspectFlow(sel.key)
    : sel.type === "app" ? inspectApp(sel.id) : sel.type === "node" ? inspectNode(sel.id) : sel.type === "router" ? inspectRouter()
    : sel.type === "gate" ? inspectGate() : inspectStage(sel.key);
  hydrate();
}
function select(sel, keepReturn = false) {
  if (!keepReturn) state.returnTo = null;
  if (sel?.type !== "message" || sel.id !== state.detail?.id) state.detail = null;
  state.sel = sel;
  renderSpace();
  renderBelt();
  renderInspector();
}

function render() {
  renderNav();
  renderSpace();
  renderBelt();
  renderInspector();
  renderMessages();
  renderRelay();
  renderCompat();
  renderHealth();
  renderSetup();
  renderAbout();
  hydrate();
}
// "space" is home. Every other page is a sheet laid over the space from the right.
function page(name, options = {}) {
  state.page = name;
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
  if (kind === "certify") { state.certifyApp = id; page("compat"); $("certify-panel").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
  if (kind === "health") return page("health");
  if (locked()) return;
  const profile = $("packages").querySelector('select[data-app="' + id + '"]')?.value || undefined;
  state.busy = true;
  syncMaintenanceControls();
  render();
  toast("正在处理…");
  try {
    const result = await window.bridge.update(kind, id, kind === "activate" ? profile : undefined);
    toast(result?.message ?? result ?? "");
    await desktops();
    if (result?.profileId) { const select = $("packages").querySelector('select[data-app="' + id + '"]'); if (select) select.value = result.profileId; }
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
const REVIEW_OUTCOMES = [["confirmed_delivered", "已确认送达或已执行", "目标会话里能看到这条消息或它的结果"],
  ["confirmed_not_delivered", "已确认没有送达", "目标会话里没有它；需要的话由发出方重新发一条新消息"], ["ignored", "忽略", "不再需要核对"]];
async function reviewMessage(id, action, outcome, note) {
  try {
    const result = await window.bridge.reviewMessage(id, action, outcome, note);
    if (result?.cancelled) return;
    toast(action === "record" ? "已记录处理结论。" : action === "archive" ? "已归档。" : "已撤销结论。");
    await queue();
  } catch (error) { toast("没有完成：" + error.message); }
}
async function deleteMessage(button) {
  button.disabled = true;
  try {
    const result = await window.bridge.deleteMessage(button.dataset.delete);
    if (result.deleted) { toast("已删除，原文已归档。"); select(null); await queue(); }
    else $("delete-result").textContent = result.cancelled ? "" : "未删除：" + result.reason;
  } catch (error) { $("delete-result").textContent = "删除失败：" + error.message; }
  finally { button.disabled = false; }
}
document.addEventListener("click", (e) => {
  const pick = (selector) => e.target.closest(selector);
  const copy = pick("[data-copy-text]");
  if (copy) return void window.bridge.copy(copy.dataset.copyText).then(() => toast("已复制"), (err) => toast(err.message));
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
  const stage = pick("[data-stage]");
  if (stage) return select(state.sel?.type === "stage" && state.sel.key === stage.dataset.stage ? null : { type: "stage", key: stage.dataset.stage });
  const session = pick("[data-session]");
  if (session?.dataset.session) return select({ type: "session", key: session.dataset.session }, true);
  const flow = pick("[data-flow]");
  if (flow) return select({ type: "flow", key: flow.dataset.flow });
  const app = pick("[data-app]:not(select):not(button[data-kind])");
  if (app && (app.closest("#space") || app.closest("#inspector"))) return select({ type: "app", id: app.dataset.app });
  const node = pick("[data-node]");
  if (node) return select({ type: "node", id: node.dataset.node });
  if (pick("[data-router]")) return select({ type: "router" });
  if (pick("[data-gate]")) return select({ type: "gate" });
  // A click on empty space lets go of the selection.
  if (pick("#space") && state.sel) select(null);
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
$("certify-app").onchange = () => (state.certifyApp = $("certify-app").value);
// The space is laid out in real pixels, so it follows the window.
if (typeof ResizeObserver === "function") {
  let frame = 0;
  new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { renderSpace(); hydrate(); }); }).observe($("space"));
}

/* ---------- System look: accent colour and backdrop material come from the shell ---------- */
function applySystem(info) {
  const root = document.documentElement;
  if (!root || !info) return;
  if (info.material) root.dataset.material = info.material; else delete root.dataset.material;
  const hex = /^#?([0-9a-f]{6})/i.exec(info.accent ?? "")?.[1];
  if (!hex) return;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  root.style.setProperty("--accent", "#" + hex);
  root.style.setProperty("--accent-ink", (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.6 ? "#111111" : "#ffffff");
}
if (typeof window.bridge.system === "function") window.bridge.system().then(applySystem, () => {});
window.bridge.onSystem?.(applySystem);

/* ---------- Window chrome ---------- */
const maximize = document.querySelector('[data-window="toggleMaximize"]');
function syncWindowState(flag) {
  maximize.classList.toggle("is-maximized", flag);
  maximize.title = flag ? "还原" : "最大化";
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
  try { await window.bridge.theme(value); } catch (e) { toast(e.message); }
}
$("theme").onclick = (e) => { const b = e.target.closest("button[data-theme]"); if (b) applyTheme(b.dataset.theme); };
void applyTheme(readTheme());
const loginStartup = $("login-startup");
async function syncLoginStartup(requested) {
  loginStartup.disabled = true;
  try {
    const actual = await window.bridge.loginStartup(requested);
    loginStartup.checked = actual;
    $("startup-note").textContent = actual ? "已注册当前用户登录启动项" : "进入 Windows 后显示本机工作区";
    if (requested !== undefined && requested !== actual) throw Error("Windows 启动项状态未生效");
  } catch (error) {
    $("startup-note").textContent = error.message;
  } finally { loginStartup.disabled = false; }
}
loginStartup.onchange = () => syncLoginStartup(loginStartup.checked);
syncLoginStartup();

/* ---------- Certification ---------- */
$("certify-form").onsubmit = async (event) => {
  event.preventDefault();
  if (locked()) return;
  state.busy = true;
  syncMaintenanceControls();
  $("certify-result").textContent = "正在准备测试会话并验收两端回执…";
  try { $("certify-result").textContent = await window.bridge.certify($("certify-app").value); }
  catch (e) { $("certify-result").textContent = e.message; }
  finally { state.busy = false; syncMaintenanceControls(); await desktops(); }
};
function syncMaintenanceControls() {
  const operation = state.maintenance, status = $("maintenance-status");
  status.hidden = !operation;
  status.textContent = operation ? "正在" + operation.label + "，开始于 " +
    new Date(operation.startedAt).toLocaleTimeString("zh-CN", { hour12: false }) + "。完成后可继续操作。" : "";
  $("certify-form").querySelector("button").disabled = locked();
  $("canary-watch").disabled = !!(watching || locked());
}
async function maintenanceStatus() {
  try {
    const operation = await window.bridge.maintenance();
    const changed = JSON.stringify(operation) !== JSON.stringify(state.maintenance);
    state.maintenance = operation;
    syncMaintenanceControls();
    if (changed) render();
  } catch (e) { $("maintenance-status").hidden = false; $("maintenance-status").textContent = "无法读取维护状态。" + e.message; }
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
      ? "最近一次：" + [last.status, time(last.at), last.error, last.cleanupHint, ...Object.entries(last.packages || {}).map(([app, p]) => appName(app) + " " + (p.capabilities || []).map(capLabel).join("、"))].filter(Boolean).join(" · ")
      : "尚未自动验收过构建";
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
let fetching = false, inspecting = false;
async function queue() {
  if (fetching) return;
  fetching = true;
  try {
    const { messages } = await window.bridge.queue();
    const changed = JSON.stringify(messages) !== JSON.stringify(state.rows) || state.queueError;
    state.rows = messages;
    state.queueError = "";
    if (changed) { state.detail = null; render(); }
  } catch (e) {
    state.queueError = "无法读取队列。" + e.message;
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
    state.adapterError = "桌面检查失败。" + e.message;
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
$("refresh").onclick = () => { queue(); desktops(); loadRelay(); if (state.page === "setup") loadSetup(); };
page("space");
queue();
desktops();
void loadRelay();
void loadSetup();
setInterval(() => { if (!document.hidden) void loadRelay(); }, 15000);
setInterval(() => { if (!document.hidden) void queue(); }, 3000);
setInterval(() => { if (!document.hidden && !locked()) desktops(); }, 60000);
setInterval(() => { if (!document.hidden) renderNav(); }, 30000);
// The timers above skip hidden windows, so a console restored from the tray
// would show its last snapshot (possibly days old) until the next tick.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  queue(); void maintenanceStatus(); void loadRelay(); renderNav();
  if (!locked()) desktops();
});
document.addEventListener("submit", (e) => {
  const form = e.target.closest?.("form[data-review]");
  if (!form) return;
  e.preventDefault();
  const data = new FormData(form);
  void reviewMessage(form.dataset.review, "record", data.get("outcome"), String(data.get("note") ?? "").trim());
});
