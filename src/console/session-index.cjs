"use strict";
const { win32 } = require("node:path");

const APPS = ["codex", "claude", "deepseek", "antigravity"];
const ROUTER = "runtime/router/connection.json";
const LIMIT = 50;
const NODE_ID = /^n_[a-z2-7]{26}$/;
const HOST_ID = /^(?:remote-control|ssh|wsl):[^\s\x00-\x1f\x7f]{1,200}$/;
const CODEX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_ID = /^local_[a-zA-Z0-9-]{1,64}$/;
const SERVER_ID = /^session_\w{6,120}$/;
const text = (s, max) => typeof s === "string" && s.trim() ? s.trim().slice(0, max) : null;
const validHost = id => typeof id === "string" && HOST_ID.test(id);
function timestamp(value) {
  const n = typeof value === "number" ? (value < 1e12 ? value * 1000 : value)
    : typeof value === "string" ? Date.parse(value) : NaN;
  return n > 0 && n <= 8.64e15 ? Math.trunc(n) : null;
}
function project(thread) {
  for (const name of [thread.projectName, thread.workspaceName, thread.cwd]) {
    if (typeof name === "string" && name.trim()) return text(win32.basename(name), 100);
  }
  return null;
}
function roster(value) {
  const nodes = new Map();
  if (value?.configured && Array.isArray(value.nodes)) for (const n of value.nodes) {
    const id = n?.nodeId;
    if (typeof id !== "string" || !NODE_ID.test(id) || id === value.self?.nodeId) continue;
    nodes.set(id, { id: "node:" + id, name: text(n.name, 80), online: !!(value.connected && n.online) });
  }
  return nodes;
}

// Each request reads one source. Remote enumeration only runs on an explicit
// source selection. Keep just the host selectors and local deep-link targets.
module.exports = function createSessionIndex({ localPost, relayNodes, read }) {
  let hosts = new Map(), links = new Map(), selected;
  const pending = new Map();
  async function protectedIds() {
    try {
      const { threadIds } = await read("runtime/router/protected-threads.json");
      if (Array.isArray(threadIds) && threadIds.every(id => typeof id === "string")) return new Set(threadIds);
    } catch (error) {
      if (error.code === "ENOENT") return new Set();
    }
    throw Error("Session protection unavailable");
  }
  async function nativeList(app, source) {
    const request = (route, timeout) => localPost(ROUTER, "/v1/native", { app, route }, timeout);
    const query = new URLSearchParams({ limit: String(LIMIT) });
    if (app === "codex") {
      // Older services silently ignore scope and may pull all remote hosts.
      const scope = source === "codex" ? "remote" : "host";
      const caps = await request("/v1/capabilities", 5000);
      if (!Array.isArray(caps?.threadScopes) || !caps.threadScopes.includes(scope)) throw Error("Scope unavailable");
      query.set("threadScope", scope);
      if (scope === "host") query.set("hostId", source === "local" ? "local" : source.slice(5));
    }
    return request("/v1/threads?" + query, source === "codex" ? 20000 : 12000);
  }
  async function load(source) {
    const node = source.startsWith("node:") ? source.slice(5) : null;
    const host = source.startsWith("host:") ? source.slice(5) : null;
    if (source !== "local" && source !== "codex" && !hosts.has(host) && !(node && NODE_ID.test(node)))
      throw Error("Unknown session source");
    if (source === "local") links.clear();
    const hidden = await protectedIds();
    const nodes = relayNodes(node ? 0 : 10000).then(roster, () => new Map());
    const rows = [], unavailable = new Set(), targets = new Map();

    function append(app, list) {
      if (!Array.isArray(list?.threads) || list.error) { unavailable.add(app); return; }
      const seen = new Set();
      const pinned = Array.isArray(list.pinnedThreads) ? list.pinnedThreads : [];
      for (const thread of [...pinned.slice(0, LIMIT), ...list.threads.slice(0, LIMIT)]) {
        const id = thread?.id;
        if (typeof id !== "string" || !/^[\w.:-]{1,180}$/.test(id) || (thread.kind && thread.kind !== app)) continue;
        const hostId = thread.hostId ?? null;
        if (node && hostId !== null && hostId !== "local") continue;
        if (source === "local" && hostId !== "local") continue;
        if (host && hostId !== host) continue;
        if (source === "codex" && !hosts.has(hostId)) continue;
        const key = JSON.stringify([hostId, id]);
        if (seen.has(key)) continue;
        seen.add(key);
        const locked = thread.protected === true || hidden.has(id);
        const state = thread.status?.type ?? thread.status;
        const waiting = thread.awaiting?.kind ?? thread.awaiting;
        const canOpen = !locked && source === "local" && thread.kind === app &&
          (app === "codex" && CODEX_ID.test(id) || app === "claude" && CLAUDE_ID.test(id) &&
            typeof thread.linkId === "string" && SERVER_ID.test(thread.linkId));
        if (canOpen) targets.set(app + "|" + id, app === "claude" ? thread.linkId : null);
        rows.push({
          app, threadId: id, hostId: node ? null : hostId, nodeId: node,
          title: locked ? null : text(thread.title, 160), project: locked || node ? null : project(thread),
          protected: locked, canOpen, updatedAt: timestamp(thread.updatedAt),
          status: ["active", "idle", "notLoaded", "systemError", "running", "paused", "inProgress", "completed", "failed", "interrupted"].includes(state) ? state : null,
          awaiting: ["input", "approval"].includes(waiting) ? waiting : null,
        });
        if (seen.size === LIMIT) break;
      }
    }
    if (node) {
      if (!(await nodes).get(node)?.online) unavailable.add("relay");
      else try {
        const answer = await localPost(ROUTER, "/v1/relay/threads", { node, limit: LIMIT }, 35000);
        if (answer?.node !== node || answer.error || !Array.isArray(answer.results)) throw Error("Unavailable");
        for (const app of APPS) {
          const list = answer.results.find(entry => entry?.app === app);
          if (list) append(app, list);
        }
      } catch { unavailable.add("relay"); }
    } else {
      await Promise.all((source === "local" ? APPS : ["codex"]).map(async app => {
        try {
          const list = await nativeList(app, source);
          if (source === "codex") {
            const failures = new Set((list.unavailableHosts ?? []).map(row => row?.hostId));
            if (failures.size) unavailable.add(app);
            const found = new Map();
            for (const id of list.remoteHostIds.filter(validHost).slice(0, 50))
              found.set(id, { id: "host:" + id, name: id, online: !failures.has(id) });
            hosts = found;
          }
          append(app, list);
        } catch { unavailable.add(app); }
      }));
      if (source === "local") links = targets;
    }
    const sources = [{id: "local", name: null, online: true}, {id: "codex", name: null, online: null},
      ...hosts.values(), ...(await nodes).values()];
    rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return { source, sources, checkedAt: new Date().toISOString(), limit: LIMIT, rows, unavailable: [...unavailable] };
  }
  async function index(source = "local") {
    if (typeof source !== "string") throw Error("Unknown session source");
    selected = source;
    if (!pending.has(source)) pending.set(source, load(source).finally(() => pending.delete(source)));
    return pending.get(source);
  }
  index.canOpen = (app, id) => selected === "local" && typeof app === "string" && typeof id === "string" && links.has(app + "|" + id);
  index.authorizeOpen = async (app, id) => {
    if (!index.canOpen(app, id)) return false;
    const link = links.get(app + "|" + id);
    const hidden = await protectedIds();
    return !hidden.has(id) && index.canOpen(app, id) && links.get(app + "|" + id) === link;
  };
  index.linkId = id => selected === "local" ? links.get("claude|" + id) : undefined;
  return index;
};
