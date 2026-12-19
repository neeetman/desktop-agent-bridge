// Layout for the collaboration space: machines are zones, sessions are nodes inside
// their app's dock, and messages are flows between them. Pure geometry from queue
// rows; no DOM, so the console, the phone controller and the tests share it.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.SpaceModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const WAITING = ["queued", "waiting_for_adapter", "waiting_for_contract", "waiting_for_connection"];
  const DISPATCHING = ["dispatching", "awaiting_ack"];
  const PENDING = [...WAITING, ...DISPATCHING, "relayed", "accepted"];
  const ISSUE = ["unknown", "failed", "interrupted"];
  // Refusals decided by the other machine: the message stopped at its edge, not at the relay.
  const REMOTE_REFUSALS = ["RECIPIENT_NOT_EXPOSED", "THREAD_NOT_EXPOSED", "BAD_ADDRESS", "BAD_MESSAGE", "REMOTE_KIND_UNSUPPORTED", "REMOTE_TASK_UNSUPPORTED"];
  // The stage belt, in travel order. Each message sits in exactly one cell.
  const BELT = [
    { key: "waiting", label: "排队", stages: WAITING, tone: "wire" },
    { key: "dispatching", label: "投递中", stages: DISPATCHING, tone: "wire" },
    { key: "relayed", label: "已交给中继", stages: ["relayed"], tone: "remote", cross: true },
    { key: "accepted", label: "对方已接收", stages: ["accepted"], tone: "remote", cross: true },
    { key: "delivered", label: "已投递", stages: ["delivered", "completed"], tone: "ok" },
    { key: "read", label: "已读 / 已回复", stages: ["acknowledged", "replied"], tone: "rest" },
    { key: "issue", label: "需检查", stages: ISSUE, tone: "bad" },
  ];

  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const shortId = (threadId) => String(threadId ?? "").replace(/^local_/, "").slice(0, 8);

  // Where an address lives in the space. Messages from the bridge itself start at the
  // router; an address without a session belongs to its app's dock or to the machine.
  function locate(address) {
    const node = address?.node || "", app = address?.app || "";
    if (!app || app === "bridge") return { key: node ? "zone|" + node : "router", node, app: "", threadId: "" };
    if (!address.threadId) return { key: node ? "zone|" + node : "dock|" + app, node, app, threadId: "" };
    return { key: node + "|" + app + "|" + address.threadId, node, app, threadId: address.threadId, session: true };
  }

  // How far along its path a message is (0 = sender, 1 = recipient) and how to mark it.
  // Returns null for messages that have arrived and been read, or were reviewed.
  function stagePosition(row) {
    const cross = !!(row.from?.node || row.to?.node), stage = row.stage;
    if (row.review) return null;
    if (WAITING.includes(stage)) return { t: cross ? 0.08 : 0.14, tone: cross ? "remote" : "wire", moving: false };
    if (DISPATCHING.includes(stage)) return { t: cross ? 0.26 : 0.5, tone: cross ? "remote" : "wire", moving: true };
    if (stage === "relayed") return { t: 0.5, tone: "remote", moving: true };
    if (stage === "accepted") return { t: 0.76, tone: "remote", moving: true };
    if (stage === "delivered") return { t: 0.93, tone: "ok", moving: false };
    if (ISSUE.includes(stage)) return { t: cross ? (REMOTE_REFUSALS.includes(row.errorCode) ? 0.76 : 0.5) : 0.5, tone: "bad", moving: false };
    return null;
  }

  function belt(rows) {
    return BELT.map((cell) => {
      const hits = (rows ?? []).filter((row) => cell.stages.includes(row.stage) && (cell.key !== "issue" || !row.review));
      return { ...cell, count: hits.length, crossCount: hits.filter((row) => row.from?.node || row.to?.node).length };
    });
  }

  function cubic(seg, t) {
    const [p0, c1, c2, p3] = seg, u = 1 - t;
    return {
      x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
    };
  }
  function along(segs, t) {
    const scaled = clamp(t, 0, 1) * segs.length, index = Math.min(segs.length - 1, Math.floor(scaled));
    return cubic(segs[index], scaled - index);
  }
  const round = (n) => Math.round(n * 10) / 10;
  const pathOf = (segs) => segs.map(([p0, c1, c2, p3], i) =>
    (i ? "" : "M" + round(p0.x) + " " + round(p0.y)) + " C" + round(c1.x) + " " + round(c1.y) + " " + round(c2.x) + " " + round(c2.y) + " " + round(p3.x) + " " + round(p3.y)).join("");

  // A flow between two anchors. Cross-machine flows pass through the relay gate, so a
  // message handed to the relay is drawn standing on it.
  function route(a, b, gate) {
    // Returns the curve and whether it runs from a to b (cross-machine curves always run local → remote).
    if (!!a.remote !== !!b.remote) {
      const near = a.remote ? b : a, far = a.remote ? a : b;
      const gy = clamp((near.y + far.y) / 2, gate.y + 76, gate.y + gate.h - 30);
      const k1 = Math.max(30, (gate.x - near.x) * 0.45), k2 = Math.max(24, (far.x - gate.x) * 0.5);
      const mid = { x: gate.x, y: gy };
      const segs = [
        [near, { x: near.x + k1, y: near.y }, { x: gate.x - k1, y: gy }, mid],
        [mid, { x: gate.x + k2, y: gy }, { x: far.x - k2, y: far.y }, far],
      ];
      return { segs, forward: near === a };
    }
    const dx = b.x - a.x, dy = b.y - a.y;
    if (Math.abs(dx) > 60) {
      const k = dx * 0.45;
      return { segs: [[a, { x: a.x + k, y: a.y }, { x: b.x - k, y: b.y }, b]], forward: true };
    }
    const k = 44 + Math.abs(dy) * 0.22;
    return { segs: [[a, { x: a.x + k, y: a.y }, { x: b.x + k, y: b.y }, b]], forward: true };
  }

  // A real queue holds weeks of sessions. Only the ones that matter now get a seat: those
  // with a message on its way, to check or unread, a live MCP process, or recent traffic.
  // A box with none of those still shows its latest few so it is never blank.
  const ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
  const byUrgency = (p, q) => (q.pending + q.issue) - (p.pending + p.issue) || q.unread - p.unread || Number(q.worker) - Number(p.worker) || q.last.localeCompare(p.last);
  function seated(sessions) {
    const sorted = [...sessions].sort(byUrgency), active = sorted.filter((item) => item.active);
    return active.length ? active : sorted.slice(0, 3);
  }

  // Session chips inside a box (an app dock or a remote machine). Busiest first; the
  // rest collapse into one "+N" chip that keeps their flows attached.
  function placeChips(box, headerH, sessions, remote) {
    const padX = 12, gap = 8, chipH = 28;
    const cols = box.w >= 430 ? 3 : box.w >= 250 ? 2 : 1;
    const chipW = (box.w - padX * 2 - gap * (cols - 1)) / cols;
    const fit = Math.max(1, Math.floor((box.h - headerH - 6) / (chipH + gap)));
    const capacity = cols * fit;
    const sorted = [...sessions].sort(byUrgency), wanted = seated(sessions);
    const shown = wanted.length < sorted.length || wanted.length > capacity ? wanted.slice(0, Math.max(1, capacity - 1)) : wanted;
    const hidden = sorted.filter((item) => !shown.includes(item));
    const slot = (i) => ({ x: box.x + padX + (i % cols) * (chipW + gap), y: box.y + headerH + Math.floor(i / cols) * (chipH + gap), w: chipW, h: chipH });
    const chips = shown.map((session, i) => ({ ...session, ...slot(i), remote }));
    const more = hidden.length ? { ...slot(shown.length), count: hidden.length, keys: hidden.map((session) => session.key),
      pending: hidden.reduce((sum, session) => sum + session.pending, 0), issue: hidden.reduce((sum, session) => sum + session.issue, 0), remote } : null;
    return { chips, more };
  }

  function build(input = {}) {
    const W = Math.max(720, Math.round(input.width || 1200)), H = Math.max(400, Math.round(input.height || 640));
    const rows = input.rows ?? [], nodes = input.nodes ?? [];
    const pad = 14, gateW = 72, gap = 12, zoneHead = 44, dockHead = 42;

    // 1. Sessions seen in the queue, plus live MCP workers that have not messaged yet.
    const sessions = new Map();
    const session = (place) => {
      if (!sessions.has(place.key)) sessions.set(place.key, { ...place, last: "", total: 0, pending: 0, issue: 0, unread: 0, worker: false, active: false });
      return sessions.get(place.key);
    };
    for (const row of rows) {
      for (const address of [row.from, row.to]) {
        const place = locate(address);
        if (!place.session) continue;
        const item = session(place);
        item.total++;
        if (String(row.createdAt ?? "") > item.last) item.last = String(row.createdAt ?? "");
        if (row.review) continue;
        if (PENDING.includes(row.stage)) item.pending++;
        if (ISSUE.includes(row.stage)) item.issue++;
        // A delivered message waits at its recipient: that is where it is counted.
        if (row.stage === "delivered" && address === row.to) item.unread++;
      }
    }
    for (const worker of input.workers ?? []) {
      if (!worker?.threadId || !worker.app) continue;
      session(locate({ app: worker.app, threadId: worker.threadId })).worker = true;
    }
    const all = [...sessions.values()];
    const since = new Date((input.now ?? Date.now()) - ACTIVE_WINDOW_MS).toISOString();
    for (const item of all) item.active = item.pending + item.issue + item.unread > 0 || item.worker || item.last >= since;

    // 2. Zones. Remote machines take a column on the right; the relay gate stands between.
    const remoteIds = [...new Set(all.filter((item) => item.node).map((item) => item.node))];
    const roster = nodes.map((node) => ({ nodeId: node.nodeId, name: node.name, online: !!node.online, known: true }));
    for (const id of remoteIds) if (!roster.some((node) => node.nodeId === id)) roster.push({ nodeId: id, name: id.slice(0, 10) + "…", online: false, known: false });
    for (const row of rows) for (const address of [row.from, row.to]) {
      if (address?.node && !roster.some((node) => node.nodeId === address.node)) roster.push({ nodeId: address.node, name: address.node.slice(0, 10) + "…", online: false, known: false });
    }
    const remoteW = Math.round(clamp(W * 0.27, 216, 340));
    const local = { x: pad, y: pad, w: W - pad * 2 - gateW - remoteW, h: H - pad * 2 };
    const gate = { x: local.x + local.w + gateW / 2, y: pad, h: H - pad * 2, w: gateW };
    const remoteX = local.x + local.w + gateW;

    // 3. Local docks, one per app, in a grid; the router stands at the zone's gate side.
    const appIds = [...(input.apps ?? []).map((app) => app.id)];
    for (const item of all) if (!item.node && !appIds.includes(item.app)) appIds.push(item.app);
    const hubW = 78;
    const area = { x: local.x + 12, y: local.y + zoneHead, w: local.w - 24 - hubW - 14, h: local.h - zoneHead - 12 };
    const cols = appIds.length <= 1 ? 1 : area.w >= 500 ? 2 : 1, rowCount = Math.max(1, Math.ceil(appIds.length / cols));
    const dockW = (area.w - gap * (cols - 1)) / cols, dockH = (area.h - gap * (rowCount - 1)) / rowCount;
    // In a single column a dock is as tall as its sessions need; spare height is shared out.
    const chipCols = dockW >= 430 ? 3 : dockW >= 250 ? 2 : 1, rowH = 36, base = dockHead + 6 + rowH;
    const wants = appIds.map((id) => {
      const mine = all.filter((item) => !item.node && item.app === id), seats = seated(mine).length;
      return Math.max(0, Math.ceil((seats + (seats < mine.length ? 1 : 0)) / chipCols) - 1);
    });
    const spare = area.h - gap * (appIds.length - 1) - base * appIds.length;
    let extraRows = wants.map(() => 0);
    if (cols === 1 && spare > 0) {
      let left = Math.floor(spare / rowH);
      for (let pass = 0; left > 0 && pass < 40; pass++) {
        let gave = false;
        wants.forEach((want, i) => { if (left > 0 && extraRows[i] < want) { extraRows[i]++; left--; gave = true; } });
        if (!gave) break;
      }
    }
    const used = extraRows.reduce((sum, n) => sum + n, 0) * rowH, slack = cols === 1 ? Math.max(0, spare - used) / Math.max(1, appIds.length) : 0;
    const anchors = new Map();
    let cursor = area.y;
    const docks = appIds.map((id, i) => {
      const height = cols === 1 ? base + extraRows[i] * rowH + slack : dockH;
      const box = cols === 1 ? { x: area.x, y: cursor, w: dockW, h: height } : { x: area.x + (i % cols) * (dockW + gap), y: area.y + Math.floor(i / cols) * (dockH + gap), w: dockW, h: dockH };
      cursor += height + gap;
      const placed = placeChips(box, dockHead, all.filter((item) => !item.node && item.app === id), false);
      anchors.set("dock|" + id, { x: box.x + box.w - 20, y: box.y + 21 });
      return { app: id, ...box, ...placed, info: (input.apps ?? []).find((app) => app.id === id) ?? null };
    });
    const hub = { x: local.x + local.w - 12 - hubW, y: local.y + local.h / 2 - 46, w: hubW, h: 92 };
    anchors.set("router", { x: hub.x + hub.w / 2, y: hub.y + hub.h / 2 });

    const shownNodes = roster.length > 4 ? roster.slice(0, 3) : roster, restNodes = roster.slice(shownNodes.length);
    const slots = shownNodes.length + (restNodes.length ? 1 : 0);
    const zoneH = slots ? (H - pad * 2 - gap * (slots - 1)) / slots : H - pad * 2;
    const zones = shownNodes.map((node, i) => {
      const box = { x: remoteX, y: pad + i * (zoneH + gap), w: remoteW, h: zoneH };
      const placed = placeChips(box, zoneHead, all.filter((item) => item.node === node.nodeId), true);
      anchors.set("zone|" + node.nodeId, { x: box.x + 20, y: box.y + 22, remote: true });
      return { ...node, ...box, ...placed };
    });
    const overflow = restNodes.length ? { x: remoteX, y: pad + shownNodes.length * (zoneH + gap), w: remoteW, h: zoneH, count: restNodes.length, online: restNodes.filter((node) => node.online).length } : null;
    if (overflow) for (const node of restNodes) {
      const point = { x: overflow.x + 20, y: overflow.y + overflow.h / 2, remote: true };
      anchors.set("zone|" + node.nodeId, point);
      for (const item of all) if (item.node === node.nodeId) anchors.set(item.key, point);
    }
    const ghost = slots ? null : { x: remoteX, y: pad, w: remoteW, h: H - pad * 2 };

    for (const box of [...docks, ...zones]) {
      for (const chip of box.chips) anchors.set(chip.key, { x: chip.x + chip.w / 2, y: chip.y + chip.h / 2, remote: chip.remote, left: chip.x, right: chip.x + chip.w });
      if (box.more) {
        const shared = { x: box.more.x + box.more.w / 2, y: box.more.y + box.more.h / 2, remote: box.more.remote, left: box.more.x, right: box.more.x + box.more.w };
        for (const key of box.more.keys) anchors.set(key, shared);
      }
    }

    // A message mark must not sit on a session it has nothing to do with: where a line
    // passes over another chip, the mark slides along the line to the nearest clear spot.
    const chipBoxes = [...docks, ...zones].flatMap((box) => [...box.chips, ...(box.more ? [box.more] : [])]);
    const covered = (point) => chipBoxes.some((chip) => point.x > chip.x - 8 && point.x < chip.x + chip.w + 8 && point.y > chip.y - 8 && point.y < chip.y + chip.h + 8);
    const clearSpot = (segs, t) => {
      for (const shift of [0, 0.05, -0.05, 0.1, -0.1, 0.15, -0.15, 0.2, -0.2]) {
        const point = along(segs, clamp(t + shift, 0.03, 0.97));
        if (!covered(point)) return point;
      }
      return along(segs, t);
    };

    // 4. Flows: one line per pair of places, however many messages travelled it.
    const flows = new Map();
    for (const row of rows) {
      const from = locate(row.from), to = locate(row.to);
      const a = anchors.get(from.key), b = anchors.get(to.key);
      if (!a || !b || a === b) continue;
      const key = [from.key, to.key].sort().join(" ~ ");
      if (!flows.has(key)) {
        // A flow leaves a chip from the edge that faces the other end.
        const port = (from, other) => (from.left === undefined ? from : { ...from, x: from.remote || (!other.remote && other.x < from.x - 60) ? from.left : from.right });
        const path = route(port(a, b), port(b, a), gate);
        flows.set(key, { key, ends: [from.key, to.key].sort(), segs: path.segs, d: pathOf(path.segs), cross: !!a.remote !== !!b.remote, forward: path.forward,
          count: 0, pending: 0, issue: 0, unread: 0, last: "", ids: [], marks: new Map(), first: a });
      }
      const flow = flows.get(key);
      flow.count++;
      flow.ids.push(row.id);
      if (String(row.createdAt ?? "") > flow.last) flow.last = String(row.createdAt ?? "");
      const position = stagePosition(row);
      if (!position) continue;
      // Delivered messages have arrived: they are counted at the recipient, not marked on the line.
      if (position.tone === "ok") { flow.unread++; continue; }
      if (position.tone === "bad") flow.issue++;
      else flow.pending++;
      // The path was drawn from one end; a message sent from the other end runs backwards.
      const t = (flow.first === a) === flow.forward ? position.t : 1 - position.t;
      const slot = position.tone + "@" + t.toFixed(2);
      if (!flow.marks.has(slot)) flow.marks.set(slot, { ...clearSpot(flow.segs, t), tone: position.tone, moving: position.moving, ids: [] });
      flow.marks.get(slot).ids.push(row.id);
    }
    const list = [...flows.values()].map((flow) => {
      const { marks, segs, first, forward, ...rest } = flow;
      // A quiet flow has nothing on its way and nothing to check. The view draws it only for
      // a selection, so the space shows what is happening and not everything that ever did.
      return { ...rest, tone: flow.issue ? "bad" : flow.pending ? (flow.cross ? "remote" : "wire") : "rest",
        live: flow.pending > 0, quiet: !flow.issue && !flow.pending, weight: round(1.4 + Math.min(1.4, Math.log2(flow.count) * 0.35)),
        packets: [...marks.values()].map((mark) => ({ ...mark, x: round(mark.x), y: round(mark.y) })) };
    }).sort((p, q) => Number(p.tone !== "rest") - Number(q.tone !== "rest"));

    const seatCount = [...docks, ...zones].reduce((sum, box) => sum + box.chips.length, 0);
    return { width: W, height: H, local, gate, hub, docks, zones, overflow, ghost, flows: list, sessions: all.length, seated: seatCount };
  }

  return { build, belt, stagePosition, locate, shortId, BELT, PENDING, ISSUE };
});
