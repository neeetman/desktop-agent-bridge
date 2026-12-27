// Draws the hive board as SVG markup from a HiveModel layout and a camera. No DOM, so it
// runs under test; the renderer only sets innerHTML and handles the pointer.
(function (root, factory) {
  if (typeof module === "object" && module.exports) root.tr ??= require("./i18n.js").tr;
  const api = factory(root.HiveModel ?? (typeof require === "function" ? require("./hive-model.js") : null));
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HiveView = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Hive) {
  "use strict";
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const r1 = (n) => Math.round(n * 10) / 10;
  const textW = (str, fs) => Array.from(String(str)).reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 1 : 0.58), 0) * fs;
  const ICON = { claude: 46, codex: 42, deepseek: 50, antigravity: 44, gemini: 46 };

  // sel: {type: "cell" | "pair" | "link" | "machine" | "session", ...}
  function related(model, sel) {
    if (!sel) return null;
    const keep = new Set();
    const pairOf = (id) => model.pairs.find((p) => p.id === id);
    if (sel.type === "cell" || sel.type === "session") {
      const key = sel.type === "cell" ? sel.key : sel.place;
      keep.add(key);
      for (const p of model.pairs) if (p.a === key || p.b === key) { keep.add(p.a); keep.add(p.b); }
    } else if (sel.type === "pair") { const p = pairOf(sel.id); if (p) { keep.add(p.a); keep.add(p.b); } }
    else if (sel.type === "link") { const l = model.links.find((x) => x.id === sel.id); for (const id of l?.pairs ?? []) { const p = pairOf(id); keep.add(p.a); keep.add(p.b); } }
    else if (sel.type === "machine") { for (const c of model.cells) if (c.machine === sel.id) keep.add(c.key); }
    else return null;
    // A selection with nothing on the board (a closed app) dims nothing.
    return model.cells.some((c) => keep.has(c.key)) ? keep : null;
  }

  function render(model, opts) {
    const { cam, w, h, sel = null, icons = {}, apps = {}, motion = true, title = "" } = opts;
    const level = Hive.level(cam.k), ls = 1 / Math.max(cam.k, 0.45), R = model.R;
    const keep = related(model, sel);
    const lit = (key) => !keep || keep.has(key);
    const pairLit = (p) => !keep || (keep.has(p.a) && keep.has(p.b));
    const tile = Hive.latticeTile(), b = model.bounds, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    const fade = Math.max(b.x1 - b.x0, b.y1 - b.y0) / 2 + R * 5;
    const out = [];
    out.push('<defs>' +
      '<pattern id="hive-lat" patternUnits="userSpaceOnUse" x="' + tile.x + '" y="' + tile.y + '" width="' + tile.w + '" height="' + tile.h + '"><path d="' + tile.d + '" class="lat"/></pattern>' +
      '<radialGradient id="hive-fade" gradientUnits="userSpaceOnUse" cx="' + r1(cx) + '" cy="' + r1(cy) + '" r="' + r1(fade) + '"><stop offset=".55" stop-color="#fff"/><stop offset="1" stop-color="#000"/></radialGradient>' +
      '<mask id="hive-mask" maskUnits="userSpaceOnUse" x="-20000" y="-20000" width="40000" height="40000"><rect x="-20000" y="-20000" width="40000" height="40000" fill="url(#hive-fade)"/></mask>' +
      '<radialGradient id="hive-nest"><stop offset="0" class="nest-in"/><stop offset=".6" class="nest-mid"/><stop offset="1" class="nest-out"/></radialGradient>' +
      '<linearGradient id="hive-cell" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="cell-a"/><stop offset="1" class="cell-b"/></linearGradient>' +
      '</defs>');
    out.push('<rect class="board" x="-20000" y="-20000" width="40000" height="40000" fill="url(#hive-lat)" mask="url(#hive-mask)"/>');
    for (const m of model.machines) if (m.local) out.push('<circle cx="' + m.x + '" cy="' + m.y + '" r="' + r1(R * 3.4) + '" fill="url(#hive-nest)"/>');
    if (level !== "far") for (const z of model.zone) out.push('<path class="zone" d="' + Hive.hexPath(z, R - 4) + '"/>');

    // Cross-machine links, drawn under the cells.
    for (const l of model.links) {
      const on = !keep || l.pairs.some((id) => { const p = model.pairs.find((x) => x.id === id); return keep.has(p.a) && keep.has(p.b); });
      const tone = l.issue ? "bad" : "remote";
      out.push('<g class="link ' + tone + (l.live ? " live" : "") + (on ? "" : " dim") + (sel?.type === "link" && sel.id === l.id ? " sel" : "") + '" data-link="' + esc(l.id) + '" role="button" tabindex="0" aria-label="' + esc(title(l)) + '">' +
        '<path class="hit" d="' + l.d + '"/><path class="line" d="' + l.d + '" stroke-width="' + r1((1.6 + Math.log2(l.total + 1) * 0.3) * Math.max(1, ls * 0.8)) + '"/></g>');
      if (l.live && motion) out.push('<circle class="flow ' + tone + '" r="' + r1(5 * ls) + '"><animateMotion dur="' + r1(2.2 + l.through.length * 0.35) + 's" repeatCount="indefinite" path="' + l.d + '"/></circle>');
    }
    // Pairs on one machine: a short tick in the gap between touching cells, a thin curve otherwise.
    // Bright only while a message is in flight; faint for today's traffic; older pairs keep only
    // their hit area (they are still listed and clickable from the cards).
    const quiet = (p) => (p.pending ? " live" : p.issue ? "" : p.today ? " today" : " old");
    // Same-machine pairs whose cells do not touch.
    for (const a of model.arcs) {
      const p = model.pairs.find((x) => x.id === a.pair);
      out.push('<g class="arc ' + (p.issue ? "bad" : "wire") + quiet(p) + (pairLit(p) ? "" : " dim") + (sel?.type === "pair" && sel.id === p.id ? " sel" : "") + '" data-pair="' + esc(p.id) + '" role="button" tabindex="0" aria-label="' + esc(title(p)) + '">' +
        '<path class="hit" d="' + a.d + '"/><path class="line" d="' + a.d + '"/></g>');
    }

    if (level === "far") {
      for (const m of model.machines) {
        const fs = 15 * ls, fs2 = 12.5 * ls, rad = R * 1.9, open = m.cells.filter((key) => !key.endsWith("|")).length, stat = open ? tr("{0} 个应用 · {1} 个在忙", open, m.busy) : tr("没有打开的应用");
        out.push('<g class="hub' + (m.online ? "" : " off") + (lit(m.cells[0]) || !keep ? "" : " dim") + '" data-machine="' + esc(m.id) + '" role="button" tabindex="0" aria-label="' + esc(tr("{0}，{1}", m.name, stat)) + '">' +
          '<path class="shadow" d="' + Hive.hexPath({ x: m.x, y: m.y + 8 }, rad - 4) + '"/><path class="body" d="' + Hive.hexPath(m, rad) + '"/>' +
          '<text x="' + m.x + '" y="' + r1(m.y - fs * 0.4) + '" text-anchor="middle" class="name" font-size="' + r1(fs) + '">' + esc(m.name) + '</text>' +
          '<text x="' + m.x + '" y="' + r1(m.y + fs2 * 1.2) + '" text-anchor="middle" class="sub" font-size="' + r1(fs2) + '">' + esc(stat) + '</text>' +
          (m.issue ? '<text x="' + m.x + '" y="' + r1(m.y + fs2 * 2.7) + '" text-anchor="middle" class="ask" font-size="' + r1(fs2) + '">' + tr("{0} 条需检查", m.issue) + "</text>" : "") + '</g>');
      }
      return { markup: out.join(""), level };
    }

    for (const c of model.cells) {
      const info = apps[c.key] ?? {}, on = info.on !== false, selected = (sel?.type === "cell" && sel.key === c.key) || (sel?.type === "session" && sel.place === c.key);
      const icon = c.app ? icons[c.app] : null, size = (ICON[c.app] ?? 44) * (level === "near" ? 0.82 : 1), dy = level === "near" ? -10 : 0;
      const wait = c.issue > 0 || info.attention;
      out.push('<g class="cell' + (on ? "" : " off") + (lit(c.key) ? "" : " dim") + (selected ? " sel" : "") + (c.pending ? " busy" : "") + '" data-cell="' + esc(c.key) + '" role="button" tabindex="0" aria-label="' + esc(info.label ?? c.key) + '">' +
        '<path class="shadow" d="' + Hive.hexPath({ x: c.x, y: c.y + 5 }, R - 7) + '"/><path class="body" d="' + Hive.hexPath(c, R - 4) + '"/>' +
        (icon ? '<image href="' + esc(icon) + '" x="' + r1(c.x - size / 2) + '" y="' + r1(c.y + dy - size / 2) + '" width="' + r1(size) + '" height="' + r1(size) + '"/>'
          : c.app ? '<text x="' + c.x + '" y="' + r1(c.y + dy + 6) + '" text-anchor="middle" class="mono">' + esc(c.app.slice(0, 2)) + "</text>"
            : '<path class="machine-glyph" d="M' + r1(c.x - 16) + " " + r1(c.y - 11) + "h32v20h-32z M" + r1(c.x - 7) + " " + r1(c.y + 15) + "h14" + '"/>') +
        (c.pending && on ? '<path class="rim" d="' + Hive.hexPath(c, R - 4) + '" pathLength="100"/>' : "") +
        (wait ? '<g class="badge"><circle cx="' + r1(c.x + R * 0.6) + '" cy="' + r1(c.y - R * 0.6) + '" r="11"/><text x="' + r1(c.x + R * 0.6) + '" y="' + r1(c.y - R * 0.6 + 4.5) + '" text-anchor="middle">?</text></g>'
          : c.unread ? '<g class="dots"><circle cx="' + r1(c.x - 9) + '" cy="' + r1(c.y - R - 7) + '" r="2.6"/><circle cx="' + c.x + '" cy="' + r1(c.y - R - 7) + '" r="2.6"/><circle cx="' + r1(c.x + 9) + '" cy="' + r1(c.y - R - 7) + '" r="2.6"/></g>' : "") +
        "</g>");
      if (level === "near" && c.sessions.length) {
        const list = c.sessions.slice(0, 5), n = list.length;
        list.forEach((s, i) => {
          const tone = s.issue ? "issue" : s.pending ? "pending" : s.unread ? "unread" : "idle";
          out.push('<path class="mini ' + tone + '" d="' + Hive.hexPath({ x: c.x + (i - (n - 1) / 2) * 15, y: c.y + 30 }, 6.5, 1.6) + '"/>');
        });
      }
    }
    for (const s of model.seams) {
      const p = model.pairs.find((x) => x.id === s.pair);
      out.push('<g class="seam ' + (p.issue ? "bad" : "wire") + quiet(p) + (pairLit(p) ? "" : " dim") + (sel?.type === "pair" && sel.id === p.id ? " sel" : "") + '" data-pair="' + esc(p.id) + '" role="button" tabindex="0" aria-label="' + esc(title(p)) + '">' +
        '<line class="hit" x1="' + s.x1 + '" y1="' + s.y1 + '" x2="' + s.x2 + '" y2="' + s.y2 + '"/>' +
        '<line class="line" x1="' + s.x1 + '" y1="' + s.y1 + '" x2="' + s.x2 + '" y2="' + s.y2 + '"/></g>');
    }
    // Counts: on every cross-machine link, and on the lines of whatever is selected.
    const pill = (x, y, label, tone) => {
      const fs = 12 * ls, pw = textW(label, fs) + 16 * ls, ph = 20 * ls;
      return '<g class="pill ' + tone + '"><rect x="' + r1(x - pw / 2) + '" y="' + r1(y - ph / 2) + '" width="' + r1(pw) + '" height="' + r1(ph) + '" rx="' + r1(ph / 2) + '" stroke-width="' + r1(ls) + '"/>' +
        '<text x="' + r1(x) + '" y="' + r1(y + fs * 0.36) + '" text-anchor="middle" font-size="' + r1(fs) + '">' + esc(label) + "</text></g>";
    };
    for (const l of model.links) out.push(pill(l.mx, l.my, String(l.today || l.total), l.issue ? "bad" : "remote"));
    if (keep) {
      for (const s of model.seams) { const p = model.pairs.find((x) => x.id === s.pair); if (pairLit(p)) out.push(pill((s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2, String(p.today || p.total), p.issue ? "bad" : "wire")); }
      for (const a of model.arcs) { const p = model.pairs.find((x) => x.id === a.pair); if (pairLit(p)) out.push(pill(a.mx, a.my, String(p.today || p.total), p.issue ? "bad" : "wire")); }
    }
    for (const m of model.machines) {
      const fs = 13 * ls, busy = m.busy ? " " + tr("· {0} 个在忙", m.busy) : m.online ? " " + tr("· 空闲") : " " + tr("· 离线");
      const tw = textW(m.name, fs) * 1.04 + textW(busy, fs) + 34 * ls, th = 26 * ls, y = m.bottom + 18 * ls, x0 = m.x - tw / 2;
      out.push('<g class="tag' + (m.online ? "" : " off") + '" data-machine="' + esc(m.id) + '" role="button" tabindex="0" aria-label="' + esc(tr("{0}，点一下聚焦这台机器", m.name + busy)) + '">' +
        '<rect x="' + r1(x0) + '" y="' + r1(y - th / 2) + '" width="' + r1(tw) + '" height="' + r1(th) + '" rx="' + r1(th / 2) + '" stroke-width="' + r1(ls) + '"/>' +
        '<circle cx="' + r1(x0 + 13 * ls) + '" cy="' + r1(y) + '" r="' + r1(3.5 * ls) + '" class="' + (m.online ? "on" : "off") + '"/>' +
        '<text x="' + r1(x0 + 23 * ls) + '" y="' + r1(y + fs * 0.36) + '" font-size="' + r1(fs) + '"><tspan class="name">' + esc(m.name) + '</tspan><tspan class="' + (m.busy ? "busy" : "idle") + '">' + esc(busy) + "</tspan></text></g>");
    }
    return { markup: out.join(""), level };
  }

  return { render, related };
});
