"use strict";
// Chat titles for the board, of this machine and of the others in the mesh. A title once seen is
// kept in a file, so it stays when its app is closed or its machine is offline.
const fs = require("node:fs");
const path = require("node:path");
const APPS = ["codex", "claude", "deepseek", "antigravity"];
const LOCAL_MS = 3 * 60 * 1000, REMOTE_MS = 10 * 60 * 1000, RETRY_MS = 60 * 60 * 1000, KEPT = 2000, AT_ONCE = 6;
const keyOf = (node, app, id) => (node ? node + "|" : "") + app + "|" + id;

// post(route, body, timeoutMs) asks the local router; nodes() lists the other machines.
function chatTitles({ file, post, nodes, now = Date.now }) {
  let known = null, localAt = -Infinity, running = null;
  const listed = new Map(), tried = new Map();
  const load = () => {
    if (known) return;
    known = new Map();
    try { for (const [key, title] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).titles)) if (typeof title === "string") known.set(key, title); } catch {}
  };
  let changed = false;
  const learn = (node, app, thread) => {
    if (typeof thread?.id !== "string" || typeof thread.title !== "string" || !thread.title.trim()) return;
    const key = keyOf(node, app, thread.id), title = thread.title.trim().slice(0, 120);
    if (known.get(key) !== title) changed = true;
    known.delete(key); known.set(key, title); // the least recently seen goes first
  };
  const save = () => {
    if (!changed) return;
    changed = false;
    for (const key of known.keys()) { if (known.size <= KEPT) break; known.delete(key); }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + ".tmp", JSON.stringify({ version: 1, titles: Object.fromEntries(known) }));
      fs.renameSync(file + ".tmp", file);
    } catch {}
  };
  const lists = () => Promise.all(APPS.map(async (app) => {
    try {
      const list = await post("/v1/native", { app, route: "/v1/threads?limit=50&kind=all" }, 30000);
      for (const thread of [...(list.pinnedThreads ?? []), ...(list.threads ?? [])]) learn("", app, thread);
    } catch {}
  }));
  const remoteLists = async () => {
    const due = ((await nodes().catch(() => null)) ?? []).filter((node) => node.online && now() - (listed.get(node.nodeId) ?? -Infinity) >= REMOTE_MS);
    await Promise.all(due.map(async (node) => {
      listed.set(node.nodeId, now());
      try {
        const answer = await post("/v1/relay/threads", { node: node.nodeId, limit: 50 }, 60000);
        for (const part of answer.results ?? []) if (APPS.includes(part?.app)) for (const thread of part.threads ?? []) learn(node.nodeId, part.app, thread);
      } catch {}
    }));
  };
  // Lists leave out archived and older chats: those on the board are asked for one by one.
  const single = async (chats) => {
    const open = chats.filter((c) => !known.has(keyOf(c.node, c.app, c.threadId)) && now() - (tried.get(keyOf(c.node, c.app, c.threadId)) ?? -Infinity) >= RETRY_MS).slice(0, AT_ONCE);
    await Promise.all(open.map(async (c) => {
      tried.set(keyOf(c.node, c.app, c.threadId), now());
      try {
        const answer = c.node ? await post("/v1/relay/thread", { node: c.node, app: c.app, threadId: c.threadId, turnLimit: 1 }, 60000)
          : await post("/v1/native", { app: c.app, route: "/v1/threads/" + encodeURIComponent(c.threadId) }, 30000);
        learn(c.node, c.app, { id: c.threadId, title: answer.thread?.title });
      } catch {}
    }));
  };
  // Answers with this machine's titles and all known ones; the other machines, slower to answer,
  // are asked behind it and show at the next call.
  return async function titles(missing) {
    load();
    const chats = (Array.isArray(missing) ? missing : []).slice(0, 50).filter((c) => c && APPS.includes(c.app) && typeof c.threadId === "string" && c.threadId && c.threadId.length <= 160)
      .map((c) => ({ node: typeof c.node === "string" ? c.node : "", app: c.app, threadId: c.threadId }));
    if (now() - localAt >= LOCAL_MS) { localAt = now(); await lists(); save(); }
    running ??= remoteLists().then(() => single(chats)).then(save, () => {}).finally(() => { running = null; });
    return Object.fromEntries(known);
  };
}
module.exports = { chatTitles };
