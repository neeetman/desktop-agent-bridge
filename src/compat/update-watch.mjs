// Automatic follow-up after desktop updates. The console owns the timer and the
// notification surface; everything here is injected so it can run against fakes.
import { needsInterfaceCheck, provisional, unknownPair } from "./canary-watch.mjs";
import { INTERFACE_RULES } from "./capability-checks.mjs";

export const WATCH_POLICY = Object.freeze({
  retryAfterMs: 30 * 60000,
  maxAttempts: 3,
});

// Failures a person can clear (a click, an open window, a restart that settled)
// are retried; a layout the discovery no longer recognises needs a code change.
const CLASSES = [
  { kind: "structural", pattern: /Manual analysis required|found \d+ matches for/i,
    hint: "新版本的内部结构变了，需要修改适配代码，自动验收不会再重试。" },
  { kind: "permission", pattern: /PermissionError|WinError 5|PROCESS_SNAPSHOT_UNAVAILABLE|(?:desktop_inventory\.py|desktop process).*(?:access denied|拒绝访问)/i,
    hint: "读取桌面进程信息时被拒绝访问（WinError 5），可能是权限不足或存在提权进程；自动验收不会再重试，请检查后手动触发。" },
  { kind: "user", pattern: /no Node-API callback|callback timed out|NATIVE_CALLBACK_PENDING|V8 Integer::New/i,
    hint: "桌面 V8 附着或授权超时。下次自动验收开始时，请检查窗口并点允许。" },
  { kind: "user", pattern: /test chat unavailable or archived/i,
    hint: "专用测试会话不可用（可能被归档）。下次自动验收会重新创建。" },
  { kind: "user", pattern: /Expected one Claude session renderer/i,
    hint: "Claude 当前打开了多个会话窗口或没有会话窗口。只保留一个 Claude 主窗口。" },
  { kind: "user", pattern: /window is closed|CODEX_WINDOW_CLOSED|window closed/i,
    hint: "Codex 窗口已关闭。打开 Codex 窗口。" },
  { kind: "user", pattern: /Desktop changed|changed during validation/i,
    hint: "验收期间桌面重启或更新了，稍后会自动重试。" },
];

export function classify(message = "") {
  const found = CLASSES.find((c) => c.pattern.test(message));
  return found ?? { kind: "unknown", hint: "未归类的失败，稍后会自动重试；反复失败请查看报告。" };
}

// The pair gate only fires when both desktops have readable builds. Say why when
// one desktop is unsupported but the other blocks the automatic run.
export function blockedUnknown(apps) {
  const names = ["codex", "claude"];
  const unknown = names.find((n) => apps[n]?.code === "BUILD_UNSUPPORTED");
  if (!unknown) return null;
  const other = names.find((n) => n !== unknown);
  const row = apps[other];
  if (!apps[unknown]?.runningBuild?.hashes) return { app: unknown, reason: `${unknown} 的构建信息读取不到` };
  if (!row?.runningBuild?.hashes) return { app: unknown, reason: `${other} 没有运行或构建信息读取不到` };
  if (row.code && row.code !== "BUILD_UNSUPPORTED") return { app: unknown, reason: `${other} 当前状态 ${row.code}` };
  return null;
}

function due(attempt, now, policy) {
  if (!attempt) return true;
  if (!attempt.kind) return false; // record from before classification: leave it alone
  if (["structural", "activation", "permission"].includes(attempt.kind) || attempt.done) return false;
  if ((attempt.count ?? 1) >= policy.maxAttempts) return false;
  return now >= (attempt.nextAt ?? 0);
}

/**
 * One tick of the unknown-build watcher.
 * deps: doctor() -> {apps}, certify(app) -> result, importPackage(folder),
 *       activate(app, profileId) (only when idle), notify(title, body), save(prefs), now()
 */
export async function watchUnknownBuilds(prefs, deps, policy = WATCH_POLICY) {
  const now = deps.now();
  const apps = (await deps.doctor()).apps;
  const pair = unknownPair(apps);
  if (!pair) {
    const blocked = blockedUnknown(apps);
    prefs.blocked ??= {};
    if (blocked && !prefs.blocked[blocked.app + ":" + blocked.reason]) {
      prefs.blocked[blocked.app + ":" + blocked.reason] = new Date(now).toISOString();
      deps.save(prefs);
      deps.notify(`${blocked.app} 新构建暂不能自动验收`, blocked.reason + "。恢复后会自动开始。");
    }
    return { action: "none" };
  }
  prefs.attempts ??= {};
  const previous = prefs.attempts[pair.key];
  if (!due(previous, now, policy)) return { action: "skip", attempt: previous };
  const attempt = { at: new Date(now).toISOString(), status: "验收中", count: (previous?.count ?? 0) + 1, unknown: pair.unknown };
  prefs.attempts[pair.key] = attempt;
  prefs.latest = pair.key;
  // Persist before the first native dispatch, including across console restarts.
  deps.save(prefs);
  deps.notify(`开始自动验收 ${pair.unknown.join("、")} 新构建`,
    "最长约 17 分钟。验收会连接 Codex，请在 Codex 弹出授权时点允许。");
  let result;
  try {
    result = await deps.certify(pair.unknown[0]);
  } catch (e) {
    const c = classify(e.message);
    Object.assign(attempt, { status: "需要检查", kind: c.kind, error: e.message, hint: c.hint });
    const retry = !["structural", "permission"].includes(c.kind) && attempt.count < policy.maxAttempts;
    if (retry) attempt.nextAt = now + policy.retryAfterMs;
    deps.save(prefs);
    deps.notify(`自动验收失败（${pair.unknown.join("、")}）`,
      c.hint + (retry ? ` 将于 ${Math.round(policy.retryAfterMs / 60000)} 分钟后重试（第 ${attempt.count}/${policy.maxAttempts} 次）。` : ""));
    return { action: "failed", attempt };
  }
  attempt.packages = result.packages;
  if (result.cleanup) attempt.cleanup = result.cleanup;
  attempt.activation = {};
  const manualCleanup = Object.entries(result.cleanup ?? {})
    .filter(([, row]) => row?.manualCleanupRequired)
    .map(([name]) => name);
  const cleanupNotice = manualCleanup.length
    ? ` ${manualCleanup.join("、")} 测试会话未自动归档（未验证归档能力或归档跳过），请手动清理。`
    : "";
  // Only the desktops that were unknown get a new profile. The partner's package
  // was certified alongside but its running profile stays untouched.
  try {
    for (const name of pair.unknown) {
      const pkg = result.packages?.[name];
      if (!pkg) throw Error(`Certification returned no package for ${name}`);
      await deps.importPackage(pkg.folder);
      const phase = await switchWhenIdle(prefs, deps, name, pkg.profileId);
      attempt.activation[name] = { profileId: pkg.profileId, phase };
    }
  } catch (e) {
    Object.assign(attempt, { status: "激活失败", kind: "activation", error: e.message, hint: "验收已通过但导入或激活失败，需要人工检查；不会自动恢复。" + cleanupNotice });
    deps.save(prefs);
    deps.notify(`新构建已验收，但激活失败`, e.message.slice(0, 200) + cleanupNotice);
    return { action: "activation-failed", attempt };
  }
  const waiting = Object.values(attempt.activation).some((a) => a.phase === "waiting");
  Object.assign(attempt, { status: waiting ? "等待空闲后切换" : "已验收并激活", done: true, ...(cleanupNotice ? { cleanupHint: cleanupNotice.trim() } : {}) });
  delete attempt.nextAt;
  deps.save(prefs);
  deps.notify(`${pair.unknown.join("、")} 新构建已自动适配`,
    Object.entries(attempt.activation).map(([n, a]) => `${n}: ${a.phase}`).join("；") + "。空闲时生效。" + cleanupNotice);
  return { action: "activated", attempt };
}

export const FETCH_POLICY = Object.freeze({ retryAfterMs: 30 * 60000, switchRetryMs: 2 * 60000, pruneEveryMs: 24 * 3600000 });

// A desktop too busy or protected to switch now, or a coordinator that is. Anything else is a failure.
const DEFERRED = /REFRESH_DEFERRED|COORDINATOR_BUSY/;

/**
 * Switch a desktop to a package without holding back its native work. deps.activate gives up
 * at once when the desktop is busy, so the package in use keeps reading and sending; the switch
 * is then kept in prefs.switches, one per app, for retrySwitches.
 * deps: doctor() -> {apps}, activate(app, id) (only when idle), save(prefs), now()
 * Returns "attached" or "waiting"; a switch that fails for another reason throws.
 */
export async function switchWhenIdle(prefs, deps, app, profileId, policy = FETCH_POLICY) {
  prefs.switches ??= {};
  try {
    await deps.activate(app, profileId);
  } catch (e) {
    if (!DEFERRED.test(`${e.code} ${e.message}`)) throw e;
    const startedAt = (await deps.doctor()).apps?.[app]?.runningBuild?.createdAt;
    prefs.switches[app] = { profileId, startedAt, nextAt: deps.now() + policy.switchRetryMs, error: e.message.slice(0, 300) };
    deps.save(prefs);
    return "waiting";
  }
  delete prefs.switches[app];
  deps.save(prefs);
  return "attached";
}

// The last validation's line in the console follows the switches it was waiting for.
function settled(prefs) {
  const last = prefs.attempts?.[prefs.latest];
  if (last?.status === "等待空闲后切换" && !Object.keys(last.activation ?? {}).some((app) => prefs.switches[app]))
    last.status = "已验收并激活";
}

/** Try the switches that were put off. deps: as switchWhenIdle, and notify(title, body). */
export async function retrySwitches(prefs, deps, policy = FETCH_POLICY) {
  // doctor is a full process inventory: ask only when a try is due.
  const waiting = Object.entries(prefs.switches ?? {}).filter(([, pending]) => deps.now() >= pending.nextAt);
  if (!waiting.length) return [];
  const apps = (await deps.doctor()).apps, results = [];
  for (const [app, pending] of waiting) {
    const row = apps?.[app], startedAt = row?.runningBuild?.createdAt;
    if (!startedAt) continue;
    // Made already, or the desktop restarted and picked the best package by itself.
    if (row.profileId === pending.profileId || (pending.startedAt && pending.startedAt !== startedAt)) {
      delete prefs.switches[app];
      settled(prefs);
      deps.save(prefs);
      continue;
    }
    // An activation someone asked to wait for is left alone.
    if (row.transition) continue;
    try {
      const status = await switchWhenIdle(prefs, deps, app, pending.profileId, policy);
      if (status === "attached") { settled(prefs); deps.save(prefs); }
      results.push({ app, status });
    } catch (e) {
      delete prefs.switches[app];
      const last = prefs.attempts?.[prefs.latest];
      if (last?.status === "等待空闲后切换" && last.activation?.[app]) Object.assign(last, { status: "激活失败", error: e.message.slice(0, 300) });
      deps.save(prefs);
      deps.notify(`${app === "codex" ? "Codex" : "Claude"} 适配包已获取，但激活失败`, e.message.slice(0, 200));
      results.push({ app, status: "failed" });
    }
  }
  return results;
}

export function pruneDue(prefs, now, policy = FETCH_POLICY) {
  return !prefs.prunedAt || now - Date.parse(prefs.prunedAt) >= policy.pruneEveryMs;
}

/**
 * Before any certification, look on GitHub for a package of each unknown
 * build, and of each build on a borrowed adapter. One look per build every
 * 30 minutes; the person is told once per build. When GitHub has nothing, the
 * closest validated adapter is probed once against the running build
 * (deps.fallback): with every interface present it also sends, otherwise it only
 * reads. A switch the desktop was too busy or protected for is tried again later.
 * deps: doctor() -> {apps}, fetchShared(app) -> {status, profileId}, activate(app, id) (only when idle),
 *       fallback(app) -> {profileId, capabilities} (optional), notify(title, body), save(prefs), now(),
 *       certifying (automatic certification on)
 */
export async function fetchUnknownBuilds(prefs, deps, policy = FETCH_POLICY) {
  const now = deps.now(), apps = (await deps.doctor()).apps, results = [];
  prefs.fetches ??= {};
  for (const [app, row] of Object.entries(apps)) {
    const hashes = row?.runningBuild?.hashes;
    const unsupported = row?.code === "BUILD_UNSUPPORTED";
    if (!(unsupported || provisional(row)) || !hashes?.asarSha256) continue;
    const key = app + ":" + hashes.asarSha256.slice(0, 16);
    let previous = prefs.fetches[key];
    // A fuller package for this build is already here (it came with a bridge update, say): switch to
    // that one, rather than probe for a lesser one. Tried again while the desktop is busy.
    if (row.fullerProfile && !(previous?.local?.profileId === row.fullerProfile && previous.local.status === "failed")) {
      if (previous?.local?.profileId === row.fullerProfile && now < (previous.local.nextAt ?? 0)) continue;
      const local = { profileId: row.fullerProfile, nextAt: now + policy.switchRetryMs };
      try { await deps.activate(app, row.fullerProfile); local.status = "attached"; }
      catch (e) { local.status = /REFRESH_DEFERRED|NATIVE_CALLBACK_PENDING/.test(`${e.code} ${e.message}`) ? "waiting" : "failed"; local.error = e.message.slice(0, 300); }
      previous = prefs.fetches[key] = { ...previous, local };
      deps.save(prefs);
      if (local.status !== "failed") { results.push({ app, status: local.status }); continue; }
    }
    // A record left by the older probe has never had its interfaces checked: do that now, not at its next look.
    // The same goes for one made with adapter files that a bridge update has since replaced, or checked for less.
    const due = (made) => needsInterfaceCheck(row) && deps.fallback &&
      (!made?.interfaces || (row.seedAdapter && made.adapter !== row.seedAdapter) || (row.outdatedCheck && made.rules !== INTERFACE_RULES[app]));
    const unchecked = previous && due(previous.fallback);
    if ((previous?.done && !unchecked) || (previous && !unchecked && now < (previous.nextAt ?? 0))) continue;
    const name = app === "codex" ? "Codex" : app === "claude" ? "Claude" : app;
    const record = { at: new Date(now).toISOString(), nextAt: now + policy.retryAfterMs };
    let result;
    try { result = await deps.fetchShared(app); }
    catch (e) { prefs.fetches[key] = { ...record, status: "error", error: e.message }; deps.save(prefs); results.push({ app, status: "error" }); continue; }
    if (result.status === "found") {
      try {
        await switchWhenIdle(prefs, deps, app, result.profileId, policy);
        prefs.fetches[key] = { ...record, status: "found", profileId: result.profileId, done: true };
        deps.notify(`${name} 新版本已从 GitHub 获取适配包`, `${result.profileId}，空闲时生效。`);
      } catch (e) {
        prefs.fetches[key] = { ...record, status: "activation-failed", profileId: result.profileId, error: e.message, done: true };
        deps.notify(`${name} 适配包已获取，但激活失败`, e.message.slice(0, 200));
      }
    } else {
      prefs.fetches[key] = { ...record, status: result.status, notified: previous?.notified ?? false, fallback: previous?.fallback, ...(previous?.local ? { local: previous.local } : {}) };
      const entry = prefs.fetches[key];
      // One probe per build and adapter; a failed probe is not repeated on its own. Records without
      // "interfaces" are from the older probe, which could only ever allow reading.
      if (due(entry.fallback)) {
        entry.fallback = { interfaces: true, rules: INTERFACE_RULES[app], at: record.at, ...(row.seedAdapter ? { adapter: row.seedAdapter } : {}) };
        try {
          const made = await deps.fallback(app);
          Object.assign(entry.fallback, { status: "made", profileId: made.profileId, sends: made.capabilities?.includes("send") === true });
        } catch (e) { Object.assign(entry.fallback, { status: "failed", error: e.message.slice(0, 300) }); }
      }
      const made = entry.fallback;
      if (made?.status === "attached" || (made?.profileId && row.profileId === made.profileId)) made.status = "attached";
      else if (made?.profileId) {
        try { await deps.activate(app, made.profileId); made.status = "attached"; delete made.error; }
        catch (e) { made.status = /REFRESH_DEFERRED|NATIVE_CALLBACK_PENDING/.test(`${e.code} ${e.message}`) ? "waiting" : "failed"; made.error = e.message.slice(0, 300); if (made.status === "failed") delete made.profileId; }
      }
      if (!entry.notified) {
        entry.notified = true;
        const reading = ["attached", "waiting"].includes(entry.fallback?.status), sends = reading && entry.fallback.sends;
        if (result.status === "needs-update") deps.notify(`${name} 新版本需要先更新本机代码`, "GitHub 上已有这个版本的适配包，但它对应的适配代码比本机新。git pull 后自动生效。" + (sends ? "在那之前按接口检查结果开放收发。" : reading ? "在那之前只开读取。" : ""));
        else if (result.status === "missing" && sends) deps.notify(`${name} 新版本接口检查通过`, "所需接口都在，已沿用现有适配代码开放收发，空闲时生效。");
        else if (result.status === "missing") deps.notify(`${name} 新版本还没有适配包`, (reading ? "已用最接近版本的适配包只开读取，发送等功能暂停。" : "") + (deps.certifying ? "将自动验收。" : "到「适配」页开始验收。"));
      }
    }
    deps.save(prefs);
    results.push({ app, status: result.status });
  }
  return results;
}

export const MCP_GAP_POLICY = Object.freeze({
  retryAfterMs: 30 * 60000,
  maxAttempts: 3,
  activationRetryMs: 5 * 60000,
  maxActivations: 12,
});

/**
 * One tick of the Codex MCP follow-up. A build certified while a chat was busy or
 * protected is selected without "mcp", so the codex-mcp helper stays detached.
 * When a global MCP reload is currently permitted (deps.canReload: no protected chats,
 * or the local idle-maintenance opt-in), re-certify that build once per retry window,
 * import the package that earned "mcp" and switch to it when idle. Each build is
 * followed separately and gives up after the policy's attempts.
 * deps: doctor(), canReload(), certify(app), importPackage(folder), activate(app, id) (only when idle),
 *       notify(title, body), save(prefs), now()
 */
export async function watchMcpGap(prefs, deps, policy = MCP_GAP_POLICY) {
  const codex = (await deps.doctor()).apps?.codex;
  const build = codex?.runningBuild?.hashes?.asarSha256;
  if (!build || !codex.profileId || !Array.isArray(codex.capabilities) ||
      codex.capabilities.includes("mcp") || codex.transition) return { action: "none" };
  prefs.mcpGap ??= {};
  const row = (prefs.mcpGap[build] ??= { count: 0, activations: 0 });
  const now = deps.now();
  if (row.done || now < (row.nextAt ?? 0) || !deps.canReload()) return { action: "skip", row };
  if (!row.pending) {
    if (row.count >= policy.maxAttempts) return { action: "skip", row };
    row.count++;
    row.at = new Date(now).toISOString();
    // Persist before dispatch so a console restart never repeats the attempt early.
    row.nextAt = now + policy.retryAfterMs;
    deps.save(prefs);
    let pkg;
    try {
      pkg = (await deps.certify("codex")).packages?.codex;
    } catch (e) {
      Object.assign(row, { status: "验收失败", error: e.message.slice(0, 300) });
      deps.save(prefs);
      return { action: "failed", row };
    }
    if (!pkg?.capabilities?.includes("mcp")) {
      Object.assign(row, { status: "MCP 仍被推迟", error: pkg?.checks?.mcp?.reason ?? "MCP capability not certified" });
      deps.save(prefs);
      if (row.count >= policy.maxAttempts)
        deps.notify("Codex MCP 能力补验已停止",
          `连续 ${row.count} 次没有通过：${row.error}。请在所有 Codex 会话空闲时手动验收。`);
      return { action: "deferred", row };
    }
    try {
      await deps.importPackage(pkg.folder);
    } catch (e) {
      Object.assign(row, { status: "导入失败", error: e.message.slice(0, 300) });
      deps.save(prefs);
      return { action: "failed", row };
    }
    row.pending = { folder: pkg.folder, profileId: pkg.profileId };
    deps.save(prefs);
  }
  try {
    await deps.activate("codex", row.pending.profileId);
  } catch (e) {
    // A busy or protected desktop is waited out; only a switch that failed uses up a try.
    if (!DEFERRED.test(`${e.code} ${e.message}`)) row.activations++;
    Object.assign(row, { status: "等待空闲后切换", error: e.message.slice(0, 300) });
    if (row.activations < policy.maxActivations) row.nextAt = now + policy.activationRetryMs;
    else {
      row.done = true;
      deps.notify("Codex MCP 适配包未能切换",
        `${row.pending.profileId} 已导入，但 ${row.activations} 次切换都未完成：${row.error}`);
    }
    deps.save(prefs);
    return { action: "activation-deferred", row };
  }
  Object.assign(row, { status: "已补验并切换", done: true });
  delete row.error;
  delete row.nextAt;
  deps.save(prefs);
  deps.notify("Codex MCP 能力已补齐", `已切换到 ${row.pending.profileId}，codex-mcp 将重新附着。`);
  return { action: "activated", row };
}

// Expected waits never count: a busy recipient, a closed Codex window, an update gate.
const EXPECTED_WAIT = /waits for the current turn|CODEX_WINDOW_CLOSED|window is closed/i;

/**
 * Report messages the router keeps retrying on the same unexpected error.
 * rows: router queue rows; alerts: {key: {since, count}} persisted by the caller.
 * One notification per (route, error text) and one when it clears.
 */
export function stalledDeliveries(rows, alerts, deps, { minMs = 5 * 60000 } = {}) {
  const now = deps.now(), current = new Map();
  for (const row of rows) {
    if (!row.faultSince || !["queued", "dispatching"].includes(row.jobStatus)) continue;
    if (EXPECTED_WAIT.test(row.reason ?? "") || row.faultCode === "CODEX_WINDOW_CLOSED") continue;
    if (now - Date.parse(row.faultSince) < minMs) continue;
    const key = `${row.from?.app}->${row.to?.app}|${row.reason}`;
    const entry = current.get(key) ?? { since: row.faultSince, ids: [], reason: row.reason, route: `${row.from?.app} → ${row.to?.app}` };
    entry.ids.push(row.id);
    current.set(key, entry);
  }
  let changed = false;
  for (const [key, entry] of current) {
    if (alerts[key]) continue;
    alerts[key] = { since: entry.since, notifiedAt: new Date(now).toISOString() };
    changed = true;
    deps.notify(`消息投递受阻（${entry.route}）`,
      `${entry.ids.length} 条消息自 ${entry.since.slice(11, 16)} 起一直失败：${String(entry.reason).slice(0, 160)}。常见原因是桌面应用更新后接口变了。`);
  }
  for (const key of Object.keys(alerts)) {
    if (current.has(key)) continue;
    const route = key.split("|")[0].replace("->", " → ");
    delete alerts[key];
    changed = true;
    deps.notify(`消息投递已恢复（${route}）`, "之前受阻的消息已经发出或不再重试。");
  }
  return { changed, stalled: [...current.values()] };
}

const READ_ONLY_CHECKS = ["list", "inspect", "models", "workspaces"];

/**
 * Exercise the DeepSeek plugin's read-only methods once per plugin activation.
 * deps: imported() -> activation record or null, rpc(method, args), notify, now()
 * state is persisted by the caller.
 */
export async function deepseekSelfTest(state, deps) {
  const imported = deps.imported();
  if (!imported) return { action: "none" };
  const key = `${imported.pid}:${imported.time}:${imported.source}`;
  if (state.key === key && state.done) return { action: "skip" };
  const checks = [];
  let failure = null;
  for (const method of READ_ONLY_CHECKS) {
    if (method === "inspect" && !state.sessionId) { checks.push({ method, ok: true, skipped: "no session" }); continue; }
    try {
      const value = await deps.rpc(method, method === "inspect" ? { sessionId: state.sessionId } : {});
      if (method === "list") state.sessionId = value?.items?.find((i) => !i.blank && i.formatStatus !== "migration-required")?.sessionId ?? value?.items?.[0]?.sessionId ?? null;
      if (method === "inspect" && !Array.isArray(value?.events)) throw Error("inspect returned no events array");
      checks.push({ method, ok: true });
    } catch (e) {
      failure ??= { method, error: e.message };
      checks.push({ method, ok: false, error: e.message });
    }
  }
  // A plugin that is still starting answers nothing; try again on the next tick.
  const unreachable = failure?.method === "list" && !/is not a function|Unsupported native method/i.test(failure.error);
  if (unreachable) return { action: "pending", checks };
  Object.assign(state, { key, done: true, checkedAt: new Date(deps.now()).toISOString(), checks, failure, source: imported.source });
  if (failure) deps.notify("DeepSeek 更新后接口自检失败", `${failure.method}: ${failure.error}`.slice(0, 220) + "。DeepSeek 消息收发会受影响，需要修改插件。");
  return { action: failure ? "failed" : "passed", checks };
}
