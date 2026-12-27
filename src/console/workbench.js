// The workbench is mounted lazily. Each view owns a single snapshot and never
// refreshes a remote list, scans history or activates a window on a timer.
window.createWorkbench = function createWorkbench({ $, esc, tr, time, badge, monogram, hydrate, toast, appName, locale, bridge }) {
  const content = $("wb-content"), note = $("wb-note"), source = $("wb-source");
  const search = $("wb-search"), app = $("wb-app"), status = $("wb-status"), reload = $("wb-reload");
  const apps = ["codex", "claude", "antigravity", "deepseek"];
  const clients = [...apps, "gemini"];
  let active = false, tab = "resources", serial = 0, sessionRows = [];
  const n = value => Number.isFinite(value) ? value.toLocaleString(locale) : "—";
  const bytes = value => !Number.isFinite(value) ? "—" : value >= 2 ** 30
    ? (value / 2 ** 30).toLocaleString(locale, { maximumFractionDigits: 2 }) + " GiB"
    : n(Math.round(value / 2 ** 20)) + " MiB";
  const label = id => id === "mcp" ? "MCP" : id === "console" ? tr("控制台") : id === "relay" ? tr("中继") :
    id === "deepseek" ? "DeepSeek Harness" : appName(id);
  const title = id => '<span class="wb-app">' + monogram(id) + esc(label(id)) + "</span>";
  const meter = (part, total, klass = "") => '<div class="wb-meter ' + klass + '" aria-hidden="true"><i data-w="' +
    (total > 0 ? Math.max(0, Math.min(100, part / total * 100)) : 0) + '"></i></div>';
  const metric = (name, value) => '<div><span class="muted small">' + esc(name) + '</span><strong>' + esc(value) + "</strong></div>";
  const small = value => '<p class="muted small">' + esc(value) + "</p>";
  const option = (id, text) => '<option value="' + esc(id) + '">' + esc(text) + "</option>";

  function memory(data) {
    const rows = [...data.rows].sort((a, b) => b.workingSetPrivate - a.workingSetPrivate);
    const sum = list => list.reduce((total, row) => total + row.workingSetPrivate, 0);
    const total = sum(rows);
    content.innerHTML = '<section class="panel wb-totals">' +
      metric(tr("合计驻留"), bytes(total)) + metric(tr("客户端"), bytes(sum(rows.filter(r => clients.includes(r.id))))) +
      metric(tr("系统可用"), bytes(data.availableBytes)) + metric(tr("物理内存"), bytes(data.totalBytes)) + '</section>' +
      '<section class="panel flush"><table class="table wb-memory"><thead><tr><th>' + tr("应用") + '</th><th>' + tr("进程数") +
      '</th><th>' + tr("私有工作集") + '</th><th>' + tr("私有提交量") + '</th></tr></thead><tbody>' +
      rows.map(row => '<tr><td>' + title(row.id) + '</td><td>' + n(row.processes) + '</td><td><div class="wb-size">' +
        meter(row.workingSetPrivate, total, clients.includes(row.id) ? "" : "tools") + '<b>' + bytes(row.workingSetPrivate) +
        '</b></div></td><td>' + bytes(row.privateBytes) + '</td></tr>').join("") + '</tbody></table></section>' +
      small(tr("条形图显示各组占合计驻留内存的比例。私有提交量包含未驻留的内存。")) +
      small(tr("仅统计能识别的本机进程。内嵌服务计入客户端，未识别到进程的组显示为 0。"));
  }

  const sourceName = row => {
    if (row.id === "local") return tr("本机");
    if (row.id === "codex") return tr("Codex 已连接的远端");
    const name = row.name || row.id.slice(5);
    return (row.id.startsWith("host:") ? "Codex · " : "Bridge · ") + name +
      (row.online === false ? tr("（离线）") : "");
  };
  function sessions(data) {
    sessionRows = data.rows;
    source.innerHTML = data.sources.map(row => option(row.id, sourceName(row))).join("");
    source.value = data.source;
    if (!source.value) source.value = "local";
    note.textContent = data.unavailable.length ?
      tr("部分来源未能读取，结果可能不完整。{0}", data.unavailable.map(label).join(" / ")) :
      tr("每个应用最多列出近期 {0} 条。仅显示该来源可见的会话，未覆盖全部账号历史。", data.limit);
    showRows();
  }
  const statuses = { idle: tr("空闲"), active: tr("运行中"), running: tr("运行中"), inprogress: tr("运行中"),
    notloaded: tr("未载入"), systemerror: tr("异常"),
    completed: tr("已完成"), failed: tr("失败"), interrupted: tr("已中断"), paused: tr("已暂停") };
  function group(row) {
    if (row.awaiting) return "waiting";
    if (["running", "active", "inprogress"].includes(String(row.status).toLowerCase())) return "busy";
    return row.status;
  }
  function showRows() {
    const query = search.value.trim().toLowerCase();
    const rows = sessionRows.map((row, i) => ({ row, i })).filter(({row: r}) =>
      (!app.value || app.value === r.app) && (!status.value || group(r) === status.value) && (!query ||
        [r.title, r.project, !r.protected && r.threadId, r.hostId, r.nodeId].some(v => v && v.toLowerCase().includes(query))));
    content.innerHTML = '<section class="panel flush"><div class="panel-head padded"><h2>' + tr("近期会话") +
      '</h2><span class="muted">' + n(rows.length) + ' / ' + n(sessionRows.length) + '</span></div>' +
      (rows.length ? rows.map(({row: r, i}) => {
        const state = r.awaiting === "approval" ? tr("等待审批") : r.awaiting === "input" ? tr("等待输入") :
          statuses[String(r.status).toLowerCase()] || "—";
        const name = r.protected ? tr("受保护会话") : r.title || tr("未命名会话");
        const origin = [r.project, r.nodeId || (r.hostId !== "local" && r.hostId)].filter(Boolean).join(" · ");
        const canOpen = r.canOpen && !r.protected && dataLocal(r);
        return '<div class="wb-chat">' + monogram(r.app) +
          '<div class="wb-subject"><b title="' + esc(name) + '">' + esc(name) + '</b><span class="muted small">' +
          esc([label(r.app), origin].filter(Boolean).join(" · ")) + '</span></div>' +
          badge(r.awaiting ? "warn" : "idle", state) + '<time class="small muted">' + esc(time(r.updatedAt)) + '</time>' +
          (r.protected ? '<span></span>' : '<div class="wb-actions">' +
            (canOpen ? '<button class="link" data-wb-open="' + i + '">' + tr("在原应用打开") + '</button>' : '') +
            '<button class="secondary" data-wb-copy="' + i + '" title="' + esc(r.threadId) + '">' + tr("复制 ID") + '</button></div>') +
          '</div>';
      }).join("") : '<p class="empty">' + tr("没有符合条件的会话") + '</p>') + '</section>';
  }
  function dataLocal(row) {
    return source.value === "local" && !row.nodeId && (!row.hostId || row.hostId === "local");
  }

  function history(data) {
    const ids = ["codex", "claude"];
    const reasons = { source: tr("未找到默认目录"), budget: tr("已达扫描上限"), protected: tr("部分路径或会话受保护"),
      unreadable: tr("部分记录不可读"), incomplete: tr("部分计数不完整") };
    const cards = ids.map(id => {
      const entry = data.apps[id], total = entry.totals;
      const state = entry.status === "ok" ? badge("ok", tr("已读取")) : entry.status === "partial" ?
        badge("warn", tr("部分样本")) : badge("idle", entry.status === "empty" ? tr("没有记录") : tr("不可用"));
      return '<section class="panel"><div class="panel-head">' + title(id) + state + '</div>' +
        '<strong class="wb-number">' + (entry.records ? n(total.total) : "—") + ' <small>tokens</small></strong>' +
        '<dl class="wb-counts">' + [[tr("输入（不含缓存）"), total.input], [tr("输出"), total.output],
          [tr("缓存读取"), total.cacheRead], [tr("缓存写入"), total.cacheWrite]].map(([k,v]) =>
          '<dt>' + k + '</dt><dd>' + (entry.records ? n(v) : "—") + '</dd>').join("") + '</dl>' +
        small([tr("{0} 条用量记录", n(entry.records)), ...entry.reasons.map(r => reasons[r])].filter(Boolean).join(" · ")) + '</section>';
    }).join("");
    const daily = ids.map(id => new Map(data.apps[id].daily.map(item => [item.date, item])));
    const dates = [...new Set(daily.flatMap(day => [...day.keys()]))].sort().reverse();
    const peak = Math.max(1, ...daily.flatMap(day => [...day.values()].map(row => row.total ?? 0)));
    const table = dates.length ? '<section class="panel flush"><table class="table wb-days"><thead><tr><th>' + tr("本机日期") +
      '</th><th>Codex</th><th>Claude Code</th></tr></thead><tbody>' + dates.map(date =>
      '<tr><td>' + esc(date) + '</td>' + daily.map((day,i) => {
        const row = day.get(date);
        return '<td><div class="wb-size">' + meter(row?.total || 0, peak, i ? "tools" : "") +
          '<b>' + (row?.records ? n(row.total) : "—") + '</b></div></td>';
      }).join("") + '</tr>').join("") + '</tbody></table></section>' : "";
    const limits = data.apps.codex.limits.map(item => {
      const minutes = item.windowMinutes;
      const period = minutes % 1440 === 0 ? tr("{0} 天", minutes / 1440) :
        minutes % 60 === 0 ? tr("{0} 小时", minutes / 60) : tr("{0} 分钟", minutes);
      return '<div class="wb-quota"><b>' + esc(period) + '</b>' + meter(item.usedPercent, 100) +
        '<b>' + n(item.usedPercent) + '%</b>' + small(tr("记录于 {0}，当时预计 {1} 重置", time(item.observedAt), time(item.resetsAt))) + '</div>';
    }).join("");
    note.textContent = tr("{0} 至 {1}，本机默认目录中的近期样本。数值不代表完整账单。", data.start, data.end);
    content.innerHTML = '<div class="wb-pair">' + cards + '</div>' + table + (limits ?
      '<section class="panel"><h2>' + tr("Codex 额度使用快照（非实时）") + '</h2>' + limits + '</section>' : "") +
      small(tr("统计可能遗漏较早建立的会话、子代理、远端和自定义目录。缺失的计数显示为横线。"));
  }

  async function refresh() {
    if (!active) return;
    const request = ++serial;
    reload.disabled = true;
    $("wb-time").textContent = "";
    note.textContent = tr("读取中");
    content.innerHTML = "";
    sessionRows = [];
    try {
      const data = await (tab === "sessions" ? bridge.sessions(source.value || "local") : bridge[tab]());
      if (request !== serial) return;
      note.textContent = "";
      if (tab === "sessions") sessions(data);
      else if (tab === "resources") memory(data);
      else history(data);
      $("wb-time").textContent = tr("更新于 {0}", time(data.checkedAt || Date.now()));
      hydrate();
    } catch {
      if (request !== serial) return;
      note.textContent = tab === "resources" ? tr("本机内存采样不可用，请检查 Windows 性能计数器后重试。") :
        tr("读取失败，请检查来源后重试。");
    } finally {
      if (request === serial) reload.disabled = false;
    }
  }
  function switchTab(name) {
    tab = name;
    for (const button of $("wb-tabs").querySelectorAll("button")) {
      const current = button.dataset.wbTab === name;
      button.classList.toggle("active", current);
      button.setAttribute("aria-pressed", String(current));
    }
    $("wb-tools").hidden = tab !== "sessions";
    if (tab === "sessions") {
      source.innerHTML = option("local", tr("本机"));
      source.value = "local";
      search.value = app.value = status.value = "";
    }
    void refresh();
  }
  app.innerHTML = option("", tr("全部应用")) + apps.map(id => option(id, label(id))).join("");
  if (window.__TAURI__) {
    const strip = $("wb-clients");
    strip.innerHTML = '<span class="muted small">' + tr("切换到本机窗口") + '</span>' +
      clients.map(id => '<button data-wb-focus="' + id + '">' + title(id) + '</button>').join("");
    strip.hidden = false;
    strip.onclick = async event => {
      const id = event.target.closest("[data-wb-focus]")?.dataset.wbFocus;
      if (!clients.includes(id)) return;
      const ok = await bridge.windowAction("client:" + id).catch(() => false);
      if (!ok) toast(tr("未能切换到唯一可用窗口，请从任务栏选择。"));
    };
  }
  $("wb-tabs").onclick = event => {
    const name = event.target.closest("[data-wb-tab]")?.dataset.wbTab;
    if (["resources", "sessions", "usage"].includes(name) && name !== tab) switchTab(name);
  };
  reload.onclick = refresh;
  source.onchange = () => { search.value = app.value = status.value = ""; void refresh(); };
  search.oninput = app.onchange = status.onchange = () => {
    if (active && tab === "sessions" && !reload.disabled) { showRows(); hydrate(); }
  };
  content.onclick = async event => {
    const action = event.target.closest("[data-wb-open],[data-wb-copy]");
    if (!action) return;
    const row = sessionRows[action.dataset.wbOpen ?? action.dataset.wbCopy];
    if (!row || row.protected) return;
    try {
      if (action.dataset.wbCopy !== undefined) {
        await bridge.copy(row.threadId);
        toast(tr("已复制会话 ID"));
      } else if (dataLocal(row) && row.canOpen) await bridge.threads("open-indexed", row.app, row.threadId);
    } catch { toast(tr("操作失败，请刷新后重试。")); }
  };
  return {
    open() { active = true; switchTab("resources"); },
    refresh,
    close() {
      active = false; ++serial; sessionRows = [];
      content.innerHTML = source.innerHTML = search.value = "";
    },
  };
};
