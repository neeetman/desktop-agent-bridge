// Layout for the hive board: one hex lattice, every machine a cluster of app cells on it,
// traffic counted per pair of apps. Pure geometry and counting from queue rows; no DOM,
// so the console, the phone controller and the tests share it.
(function (root, factory) {
  if (typeof module === "object" && module.exports) root.tr ??= require("./i18n.js").tr;
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HiveModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const R = 58, W = Math.sqrt(3) * R;
  const NB = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
  // Where the apps of one machine sit, around its first cell. Every prefix is connected.
  const SHAPE = [[0, 0], [1, 0], [0, 1], [-1, 1], [1, -1], [-1, 0], [0, -1], [2, -1], [2, 0]];
  const ORDER = ["codex", "claude", "deepseek", "antigravity"];
  const WAITING = ["queued", "waiting_for_adapter", "waiting_for_contract", "waiting_for_connection"];
  const PENDING = [...WAITING, "dispatching", "awaiting_ack", "relayed", "accepted"];
  const ISSUE = ["unknown", "failed", "interrupted"];
  const GAP = 3; // hex distance between two machines' cells: two empty cells between them

  const round = (n) => Math.round(n * 10) / 10;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const center = (q, r) => ({ x: W * (q + r / 2), y: 1.5 * R * r });
  const cellId = (q, r) => q + "," + r;
  const hexDist = (a, b) => (Math.abs(a[0] - b[0]) + Math.abs(a[0] + a[1] - b[0] - b[1]) + Math.abs(a[1] - b[1])) / 2;

  // A hexagon with rounded corners, pointy side up.
  function hexPath(c, rad, corner) {
    const rr = corner ?? Math.min(12, rad * 0.22), f = rr / rad;
    const v = [0, 1, 2, 3, 4, 5].map((k) => { const t = (60 * k - 90) * Math.PI / 180; return [c.x + rad * Math.cos(t), c.y + rad * Math.sin(t)]; });
    const p = (a, b) => round(a[0] + (b[0] - a[0]) * f) + " " + round(a[1] + (b[1] - a[1]) * f);
    return v.map((pt, k) => (k ? "L" : "M") + p(pt, v[(k + 5) % 6]) + " Q" + round(pt[0]) + " " + round(pt[1]) + " " + p(pt, v[(k + 1) % 6])).join(" ") + " Z";
  }
  // One tile of the background lattice, for an SVG pattern in world units.
  function latticeTile(inset = 4) {
    const r = R - inset, cells = [[W / 2, R], [0, 2.5 * R], [W, 2.5 * R], [0, -0.5 * R], [W, -0.5 * R]];
    return { x: round(-W / 2), y: -R, w: round(W), h: 3 * R, d: cells.map(([x, y]) => hexPath({ x, y }, r)).join(" ") };
  }

  function ring(radius) {
    const out = [];
    let hex = [NB[4][0] * radius, NB[4][1] * radius];
    for (let side = 0; side < 6; side++) for (let step = 0; step < radius; step++) { out.push(hex); hex = [hex[0] + NB[side][0], hex[1] + NB[side][1]]; }
    // Right of the local machine first, then round clockwise.
    const turn = ([q, r]) => { const c = center(q, r); return ((Math.atan2(c.y, c.x) * 180 / Math.PI) + 30 + 360) % 360; };
    return out.sort((a, b) => turn(a) - turn(b));
  }

  // Address → the app cell it belongs to. Messages the bridge itself sends belong to no cell.
  const placeOf = (address) => (address?.app && address.app !== "bridge" ? (address.node || "") + "|" + address.app : null);
  const sessionOf = (address) => { const place = placeOf(address); return place && address.threadId ? place + "|" + address.threadId : null; };

  function build(input = {}) {
    const rows = input.rows ?? [], since = input.since ?? "", titles = input.titles ?? {};
    // Unread is "delivered, not yet acknowledged": after a day that is history, not work in hand.
    const recent = input.recent ?? since;
    const localApps = input.apps ?? [];
    const nodes = input.nodes ?? [], selfId = input.self?.nodeId ?? "";

    // An app that is known to be closed has no cell, also when old messages name it. Unknown is not closed:
    // a machine with an older bridge does not say, and its apps stay.
    const closed = new Set(localApps.filter((app) => app.running === false).map((app) => "|" + app.id));
    for (const node of nodes) if (node?.nodeId && node.nodeId !== selfId) for (const [app, row] of Object.entries(node.apps ?? {})) if (row?.running === false) closed.add(node.nodeId + "|" + app);

    // 1. Count traffic per cell, per session and per pair of cells.
    const cells = new Map(), sessions = new Map(), pairs = new Map();
    const stat = () => ({ total: 0, today: 0, pending: 0, unread: 0, issue: 0, last: "" });
    const bump = (item, row, address) => {
      const at = String(row.createdAt ?? "");
      item.total++;
      if (at >= since) item.today++;
      if (at > item.last) item.last = at;
      if (row.review) return;
      if (PENDING.includes(row.stage)) item.pending++;
      if (ISSUE.includes(row.stage)) item.issue++;
      // A delivered message waits at its recipient: that is where it is counted.
      if (row.stage === "delivered" && address === row.to && at >= recent) item.unread++;
    };
    const cellOf = (place) => {
      if (!cells.has(place)) { const [node, app] = place.split("|"); cells.set(place, { key: place, node, app, ...stat(), sessions: [] }); }
      return cells.get(place);
    };
    // pending: work an app reports itself, for one that no message names (Gemini).
    for (const app of localApps) cellOf("|" + app.id).pending += app.pending ?? 0;
    // Another machine's apps, as it reported them, so an app with no traffic yet still has its cell.
    for (const node of nodes) if (node?.nodeId && node.nodeId !== selfId) for (const app of Object.keys(node.apps ?? {})) if (ORDER.includes(app)) cellOf(node.nodeId + "|" + app);
    for (const row of rows) {
      for (const address of [row.from, row.to]) {
        const place = placeOf(address);
        if (!place || (address.node && address.node === selfId)) continue;
        bump(cellOf(place), row, address);
        const skey = sessionOf(address);
        if (!skey) continue;
        if (!sessions.has(skey)) {
          const title = titles[(address.node ? address.node + "|" : "") + address.app + "|" + address.threadId] ?? "";
          const item = { key: skey, place, node: address.node || "", app: address.app, threadId: address.threadId, title, ...stat() };
          sessions.set(skey, item);
          cellOf(place).sessions.push(item);
        }
        bump(sessions.get(skey), row, address);
      }
      const a = placeOf(row.from), b = placeOf(row.to);
      if (!a || !b || a === b) continue;
      const id = [a, b].sort().join("~");
      if (!pairs.has(id)) pairs.set(id, { id, a: [a, b].sort()[0], b: [a, b].sort()[1], cross: a.split("|")[0] !== b.split("|")[0], ...stat(), ids: [] });
      const pair = pairs.get(id);
      bump(pair, row, null);
      pair.ids.push(row.id);
    }
    for (const cell of cells.values()) cell.sessions.sort((p, q) => (q.pending + q.issue + q.unread) - (p.pending + p.issue + p.unread) || q.last.localeCompare(p.last));

    // 2. Machines: this one at the centre, the others placed round it with room between.
    const machines = [{ id: "", name: input.self?.name || tr("本机"), local: true, online: true }];
    const known = new Set([""]);
    for (const node of [...nodes].sort((p, q) => String(p.name).localeCompare(String(q.name)))) {
      if (!node?.nodeId || node.nodeId === selfId || known.has(node.nodeId)) continue;
      known.add(node.nodeId);
      machines.push({ id: node.nodeId, name: node.name || node.nodeId.slice(0, 10) + "…", local: false, online: !!node.online });
    }
    for (const cell of cells.values()) if (!known.has(cell.node)) {
      known.add(cell.node);
      machines.push({ id: cell.node, name: cell.node.slice(0, 10) + "…", local: false, online: false, unknown: true });
    }
    const occupied = [], grid = new Map();
    const rank = (id) => { const i = ORDER.indexOf(id); return i < 0 ? 99 : i; };
    const appsOf = (machine) => [...new Set([...cells.values()].filter((cell) => cell.node === machine.id && !closed.has(cell.key)).map((cell) => cell.app))].sort((p, q) => rank(p) - rank(q) || p.localeCompare(q));
    for (const machine of machines) {
      const apps = appsOf(machine), need = Math.max(1, apps.length);
      let origin = [0, 0];
      if (!machine.local) {
        search: for (let radius = 4; radius < 40; radius++) for (const at of ring(radius)) {
          const spots = SHAPE.slice(0, need).map(([q, r]) => [at[0] + q, at[1] + r]);
          if (spots.every((spot) => occupied.every((o) => hexDist(spot, o) >= GAP))) { origin = at; break search; }
        }
      }
      machine.cells = [];
      SHAPE.slice(0, need).forEach(([q, r], i) => {
        const spot = [origin[0] + q, origin[1] + r], app = apps[i] ?? "";
        const place = machine.id + "|" + app, c = center(spot[0], spot[1]);
        const cell = app ? cellOf(place) : { key: place, node: machine.id, app: "", ...stat(), sessions: [], placeholder: true };
        Object.assign(cell, { q: spot[0], r: spot[1], x: round(c.x), y: round(c.y), machine: machine.id });
        if (!app) cells.set(place, cell);
        machine.cells.push(place);
        occupied.push(spot);
        grid.set(cellId(spot[0], spot[1]), machine.id);
      });
      const points = machine.cells.map((place) => cells.get(place));
      machine.x = round(points.reduce((sum, p) => sum + p.x, 0) / points.length);
      machine.y = round(points.reduce((sum, p) => sum + p.y, 0) / points.length);
      machine.bottom = round(Math.max(...points.map((p) => p.y)) + R);
      machine.busy = points.filter((p) => p.pending + p.unread > 0).length;
      machine.issue = points.reduce((sum, p) => sum + p.issue, 0);
    }

    // 3. Lines. Pairs on one machine meet at a shared edge or arc over their machine;
    // pairs across machines are summed per pair of machines and routed between cells.
    const nearOther = (q, r, mine) => NB.some(([dq, dr]) => { const owner = grid.get(cellId(q + dq, r + dr)); return owner !== undefined && !mine.includes(owner); });
    const pairList = [...pairs.values()].sort((p, q) => q.total - p.total);
    const seams = [], arcs = [], machineLinks = new Map();
    for (const pair of pairList) {
      const A = cells.get(pair.a), B = cells.get(pair.b);
      if (!A || !B || A.x === undefined || B.x === undefined) continue;
      if (!pair.cross) {
        if (hexDist([A.q, A.r], [B.q, B.r]) === 1) {
          const mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2, len = Math.hypot(B.x - A.x, B.y - A.y), h = R * 0.22;
          const nx = -(B.y - A.y) / len, ny = (B.x - A.x) / len;
          seams.push({ pair: pair.id, x1: round(mx + nx * h), y1: round(my + ny * h), x2: round(mx - nx * h), y2: round(my - ny * h) });
        } else {
          const m = machines.find((item) => item.id === A.machine), mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
          const ox = mx - m.x, oy = my - m.y, ol = Math.hypot(ox, oy) || 1, bend = R * 1.1;
          const cx = mx + ox / ol * bend, cy = my + oy / ol * bend, cut = (p, d) => { const l = Math.hypot(cx - p.x, cy - p.y); return { x: p.x + (cx - p.x) / l * d, y: p.y + (cy - p.y) / l * d }; };
          const s = cut(A, R * 0.8), e = cut(B, R * 0.8);
          arcs.push({ pair: pair.id, d: "M" + round(s.x) + " " + round(s.y) + " Q" + round(cx) + " " + round(cy) + " " + round(e.x) + " " + round(e.y), mx: round((s.x + 2 * cx + e.x) / 4), my: round((s.y + 2 * cy + e.y) / 4) });
        }
        continue;
      }
      const id = [A.machine, B.machine].sort().join("~");
      if (!machineLinks.has(id)) machineLinks.set(id, { id, A: [A.machine, B.machine].sort()[0], B: [A.machine, B.machine].sort()[1], pairs: [], total: 0, today: 0, pending: 0, issue: 0 });
      const link = machineLinks.get(id);
      link.pairs.push(pair.id);
      for (const field of ["total", "today", "pending", "issue"]) link[field] += pair[field];
    }
    const span = occupied.reduce((m, [q, r]) => Math.max(m, Math.abs(q), Math.abs(r)), 0) + 6;
    const links = [...machineLinks.values()].map((link) => {
      const mine = [link.A, link.B], from = machines.find((m) => m.id === link.A), to = machines.find((m) => m.id === link.B);
      let best = null;
      for (const a of from.cells) for (const b of to.cells) {
        const p = cells.get(a), q = cells.get(b), d = hexDist([p.q, p.r], [q.q, q.r]);
        if (!best || d < best.d) best = { a: p, b: q, d };
      }
      const start = cellId(best.a.q, best.a.r), goal = cellId(best.b.q, best.b.r), prev = new Map([[start, null]]), queue = [[best.a.q, best.a.r]];
      while (queue.length) {
        const [q, r] = queue.shift();
        if (cellId(q, r) === goal) break;
        for (const [dq, dr] of NB) {
          const n = [q + dq, r + dr], k = cellId(n[0], n[1]);
          if (prev.has(k) || Math.abs(n[0]) > span || Math.abs(n[1]) > span) continue;
          if (k !== goal && (grid.has(k) || nearOther(n[0], n[1], mine))) continue;
          prev.set(k, [q, r]);
          queue.push(n);
        }
      }
      let path = [];
      if (prev.has(goal)) for (let at = goal; at; ) { path.unshift(at.split(",").map(Number)); const p = prev.get(at); at = p ? cellId(p[0], p[1]) : null; }
      else path = [[best.a.q, best.a.r], [best.b.q, best.b.r]];
      const pts = path.map(([q, r]) => center(q, r));
      const trim = (p, toward, d) => { const l = Math.hypot(toward.x - p.x, toward.y - p.y) || 1; return { x: p.x + (toward.x - p.x) / l * d, y: p.y + (toward.y - p.y) / l * d }; };
      const s = trim(pts[0], pts[1], R * 0.78), e = trim(pts[pts.length - 1], pts[pts.length - 2], R * 0.78), mid = pts.slice(1, -1);
      const at = mid.length ? mid[Math.floor((mid.length - 1) / 2)] : { x: (s.x + e.x) / 2, y: (s.y + e.y) / 2 };
      return { ...link, through: path.slice(1, -1), live: link.pending > 0,
        d: "M" + round(s.x) + " " + round(s.y) + mid.map((p) => " L" + round(p.x) + " " + round(p.y)).join("") + " L" + round(e.x) + " " + round(e.y),
        mx: round(at.x), my: round(at.y) };
    });

    // 4. Outlines: the cells round each machine, and the cells a link passes through.
    const outline = new Map();
    for (const [q, r] of occupied) for (const [dq, dr] of NB) { const k = cellId(q + dq, r + dr); if (!grid.has(k)) outline.set(k, [q + dq, r + dr]); }
    for (const link of links) for (const [q, r] of link.through) outline.set(cellId(q, r), [q, r]);
    const zone = [...outline.values()].map(([q, r]) => { const c = center(q, r); return { x: round(c.x), y: round(c.y) }; });

    const all = [...cells.values()], shown = all.filter((c) => c.x !== undefined);
    const xs = shown.flatMap((c) => [c.x - R, c.x + R]), ys = shown.flatMap((c) => [c.y - R, c.y + R + 40]);
    const bounds = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
    // closed: apps left off the board, for the cards that still list their chats and messages.
    return { R, cells: shown, closed: all.filter((c) => c.x === undefined), machines, pairs: pairList, sessions: [...sessions.values()], seams, arcs, links, zone, bounds };
  }

  // Camera: a centre in world units and a zoom k (screen px per world unit).
  const K_MIN = 0.3, K_MAX = 2.4;
  // FIT_MIN: names on the cells still read; a board too large for it opens on the machines' middle.
  const FIT_MIN = 0.55, FIT_MAX = 1.3, FIT_FILL = { x: 0.86, y: 0.78 };
  // "Show all": the machines take most of the card and leave room for its title and the rim,
  // and a small board is not blown up past FIT_MAX.
  function fit(bounds, w, h, pad = 40) {
    const bw = Math.max(1, bounds.x1 - bounds.x0), bh = Math.max(1, bounds.y1 - bounds.y0);
    const k = clamp(Math.min((w - pad * 2) / bw, (h - pad * 2) / bh, (w * FIT_FILL.x) / bw, (h * FIT_FILL.y) / bh), FIT_MIN, FIT_MAX);
    return { x: (bounds.x0 + bounds.x1) / 2, y: (bounds.y0 + bounds.y1) / 2, k };
  }
  // The view may run past the board by a margin, no further; a board that fits stays centred.
  function limit(cam, bounds, w, h, margin = 80) {
    const k = clamp(cam.k, K_MIN, K_MAX), vw = w / k, vh = h / k;
    const lock = (v, lo, hi, size) => (hi - lo + 2 * margin <= size ? (lo + hi) / 2 : clamp(v, lo - margin + size / 2, hi + margin - size / 2));
    return { x: lock(cam.x, bounds.x0, bounds.x1, vw), y: lock(cam.y, bounds.y0, bounds.y1, vh), k };
  }
  // Zoom by factor about the screen point (px, py), so the world point under it stays put.
  function zoomAt(cam, px, py, factor, w, h) {
    const k = clamp(cam.k * factor, K_MIN, K_MAX);
    const wx = cam.x + (px - w / 2) / cam.k, wy = cam.y + (py - h / 2) / cam.k;
    return { x: wx - (px - w / 2) / k, y: wy - (py - h / 2) / k, k };
  }
  const viewBox = (cam, w, h) => [cam.x - w / 2 / cam.k, cam.y - h / 2 / cam.k, w / cam.k, h / cam.k].map(round).join(" ");
  const level = (k) => (k < 0.5 ? "far" : k >= 1.4 ? "near" : "normal");

  return { build, fit, limit, zoomAt, viewBox, level, hexPath, latticeTile, center, placeOf, sessionOf, R, W, ORDER, PENDING, ISSUE, K_MIN, K_MAX };
});
