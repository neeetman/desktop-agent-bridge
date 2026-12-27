// Local, owner-initiated samples only. No account lookup, remote requests, persistent
// cache, caller-supplied paths or identifiers in the result. Never export parsed rows.
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { performance } = require("node:perf_hooks");
const MiB = 1024 * 1024;
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const names = {
  codex: new RegExp("^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(" + uuid + ")\\.jsonl$", "i"),
  claude: new RegExp("^(" + uuid + ")\\.jsonl$", "i"),
};
const keys = ["input", "output", "cacheRead", "cacheWrite", "total"];
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const day = date => [date.getFullYear(), String(date.getMonth()+1).padStart(2,"0"), String(date.getDate()).padStart(2,"0")].join("-");
function offset(date, n) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
}
function empty() {
  return { input: null, output: null, cacheRead: null, cacheWrite: null, total: null };
}
function aggregate(target, sample) {
  for (const key of keys) {
    if (target.records === 0) target[key] = sample[key];
    else if (target[key] === null || sample[key] === null) target[key] = null;
    else target[key] = count(target[key] + sample[key]);
  }
  target.records++;
}

// Do not walk links/junctions or follow a file replaced between lstat and open.
async function directory(base, ...children) {
  for (const child of children) {
    base = path.join(base, child);
    if (!(await fs.lstat(base)).isDirectory()) throw Error("unsafe directory");
  }
  return base;
}
async function tail(file, stat, bytes) {
  if (!stat.isFile() || stat.nlink !== 1) throw Error("unsafe file");
  const fd = await fs.open(file, "r");
  try {
    const actual = await fd.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino)
      throw Error("file changed");
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await fd.read(buffer, 0, bytes, stat.size - bytes);
    if (bytesRead !== bytes) throw Error("short read");
    return buffer;
  } finally { await fd.close(); }
}
async function exclusions() {
  const root = process.env.DESKTOP_BRIDGE_ROOT || path.resolve(__dirname, "../..");
  let file, stat;
  try {
    file = path.join(await directory(root, "runtime", "router"), "protected-threads.json");
    stat = await fs.lstat(file);
  } catch (error) { return error.code === "ENOENT" ? new Set() : null; }
  try {
    if (stat.size > 256 * 1024) return null;
    const {threadIds} = JSON.parse((await tail(file, stat, stat.size)).toString("utf8"));
    if (!Array.isArray(threadIds) || threadIds.some(id => typeof id !== "string")) return null;
    return new Set(threadIds.flatMap(id => id.toLowerCase().match(new RegExp(uuid, "g")) ?? []));
  } catch { return null; }
}

// A rollout date is its creation date. Include the adjacent dates for different
// UTC offsets. Older resumed rollouts and Claude subagent folders are out of scope.
async function candidates(app, base, ctx) {
  const files = [];
  let entries = 0, folders = 0;
  async function visit(folder, projects = false) {
    if (ctx.stop()) return;
    let dir;
    try { dir = await fs.opendir(folder); }
    catch { ctx.warn("unreadable"); return; }
    for await (const entry of dir) {
      if (++entries > 1500 || ctx.stop()) { ctx.warn("budget"); break; }
      if (entry.isSymbolicLink()) { ctx.warn("protected"); continue; }
      const file = path.join(folder, entry.name);
      if (projects) {
        if (!entry.isDirectory()) continue;
        if (++folders > 64) { ctx.warn("budget"); break; }
        await visit(file);
        continue;
      }
      const id = names[app].exec(entry.name)?.[1].toLowerCase();
      if (!id || !entry.isFile()) continue;
      if (ctx.hidden.has(id)) { ctx.warn("protected"); continue; }
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1) { ctx.warn("protected"); continue; }
        if (stat.mtimeMs >= ctx.start && stat.size > 0) files.push({file, stat, id});
      } catch { ctx.warn("unreadable"); }
    }
  }
  if (app === "claude") await visit(base, true);
  else for (let n = 1; n >= -7 && entries <= 1500 && !ctx.stop(); n--) {
    try { await visit(await directory(base, ...day(offset(ctx.now, n)).split("-"))); }
    catch (error) { if (error.code !== "ENOENT") ctx.warn("unreadable"); }
  }
  return files.sort((a,b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

function windows(limits, timestamp) {
  if (!limits || (limits.limit_id != null && limits.limit_id !== "codex")) return [];
  const rows = [];
  for (const w of [limits.primary, limits.secondary]) {
    if (!count(w?.window_minutes) || !Number.isFinite(w.used_percent) || w.used_percent < 0 ||
        !count(w.resets_at) || w.resets_at * 1000 < timestamp ||
        w.resets_at * 1000 > timestamp + w.window_minutes * 60000 + 60000 || w.resets_at > 253402300799) continue;
    rows.push({windowMinutes:w.window_minutes, usedPercent:w.used_percent,
      resetsAt:new Date(w.resets_at * 1000).toISOString(), observedAt:new Date(timestamp).toISOString()});
  }
  return rows;
}

// Codex includes cached input in input_tokens, and reasoning in output_tokens.
// Use the incremental sample once per cumulative counter, never sum running totals.
function codexSample(info, cursor, ctx) {
  const current = info.total_token_usage, before = cursor.previous;
  const currentTotal = count(current?.total_tokens), previousTotal = count(before?.total_tokens);
  if (currentTotal !== null && currentTotal === previousTotal) return null;
  cursor.previous = current;
  let u = info.last_token_usage;
  if (!u && previousTotal !== null && currentTotal > previousTotal) {
    const diff = key => count(current[key]) !== null && count(before[key]) !== null ? count(current[key] - before[key]) : null;
    u = {input_tokens:diff("input_tokens"), output_tokens:diff("output_tokens"), cached_input_tokens:diff("cached_input_tokens"),
      cache_write_input_tokens:diff("cache_write_input_tokens"), total_tokens:currentTotal - previousTotal};
  }
  if (!u) { if (currentTotal !== 0) ctx.warn("incomplete"); return null; }
  const raw = count(u.input_tokens), output = count(u.output_tokens), cacheRead = count(u.cached_input_tokens);
  const cacheWrite = count(u.cache_write_input_tokens);
  const total = raw !== null && output !== null ? count(raw + output) : count(u.total_tokens);
  if (total === null || (u.total_tokens != null && total !== u.total_tokens) ||
      (currentTotal !== null && total > currentTotal) ||
      (u.cache_write_input_tokens != null && cacheWrite === null) ||
      (raw !== null && (cacheRead ?? 0) + (cacheWrite ?? 0) > raw)) {
    ctx.warn("incomplete"); return null;
  }
  if (!total) return null;
  if (currentTotal === null || (previousTotal !== null && currentTotal - previousTotal !== total))
    ctx.warn("incomplete");
  const input = raw === null || cacheRead === null ? null : raw - cacheRead - (cacheWrite ?? 0);
  if (input === null || output === null) ctx.warn("incomplete");
  return {input, output, cacheRead, cacheWrite, total};
}

function claudeSample(u, ctx) {
  const input = count(u.input_tokens), output = count(u.output_tokens);
  const cacheRead = count(u.cache_read_input_tokens), cacheWrite = count(u.cache_creation_input_tokens);
  if (input === null || output === null) { ctx.warn("incomplete"); return null; }
  const total = cacheRead === null || cacheWrite === null ? null : count(input + output + cacheRead + cacheWrite);
  if (total === null) ctx.warn("incomplete");
  return {input, output, cacheRead, cacheWrite, total};
}

function collect(app, row, id, cursor, ctx) {
  const p = row?.payload;
  if (app === "codex" ? row?.type !== "event_msg" || p?.type !== "token_count"
    : row?.type !== "assistant" || !row.message?.usage) return;
  if (typeof row.timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.timestamp)) {
    ctx.warn("incomplete"); return;
  }
  const t = Date.parse(row.timestamp);
  if (!Number.isFinite(t) || t > ctx.now.getTime()) { ctx.warn("incomplete"); return; }
  if (t < ctx.start) {
    if (app === "codex" && p.info) cursor.previous = p.info.total_token_usage;
    return;
  }
  let key, sample;
  if (app === "codex") {
    const limits = windows(p.rate_limits, t);
    if (limits.length && t > ctx.observed) { ctx.observed = t; ctx.limits = limits; }
    if (!p.info) return;
    sample = codexSample(p.info, cursor, ctx);
    key = id + ":" + (count(p.info.total_token_usage?.total_tokens) ?? "time-" + t);
  } else {
    if (typeof row.sessionId === "string" && row.sessionId.toLowerCase() !== id) { ctx.warn("protected"); return; }
    const msg = row.message.id;
    if (typeof msg !== "string" || !msg.length || msg.length > 160) { ctx.warn("incomplete"); return; }
    key = msg;
    sample = claudeSample(row.message.usage, ctx);
  }
  if (!sample) return;
  // Multiple Claude content blocks can carry the same message and usage.
  const old = ctx.samples.get(key);
  if (!old || (app === "claude" && t >= old.t)) ctx.samples.set(key, {t, sample});
}

async function scan(app, ctx) {
  const base = await directory(os.homedir(), ...(app === "codex" ? [".codex","sessions"] : [".claude","projects"]));
  const files = await candidates(app, base, ctx);
  let remaining = 24 * MiB, scanned = 0, lines = 0;
  for (const {file,stat,id} of files) {
    if (!remaining || ++scanned > 96 || ctx.stop()) { ctx.warn("budget"); break; }
    const bytes = Math.min(stat.size, 4 * MiB, remaining);
    remaining -= bytes;
    let buf;
    try { buf = await tail(file, stat, bytes); }
    catch { ctx.warn("unreadable"); continue; }
    let start = 0;
    if (bytes < stat.size) {
      ctx.warn("budget");
      start = buf.indexOf(10) + 1;
      if (!start) continue;
    }
    const cursor = {};
    while (start < bytes) {
      if (++lines > 100000 || ctx.stop() || ctx.samples.size >= 20000) { ctx.warn("budget"); return; }
      if (lines % 512 === 0) await new Promise(resolve => setImmediate(resolve));
      let end = buf.indexOf(10, start);
      if (end < 0) end = bytes;
      const line = buf.subarray(start,end);
      start = end + 1;
      if (!line.includes(app === "codex" ? '"token_count"' : '"usage"')) continue;
      if (line.length > 256 * 1024) { ctx.warn("budget"); continue; }
      try { collect(app, JSON.parse(line.toString("utf8")), id, cursor, ctx); }
      catch { ctx.warn("incomplete"); }
    }
  }
}

async function summary(app, dates, now, hidden) {
  const reasons = new Set();
  const deadline = performance.now() + 2500;
  const ctx = {now, hidden, start:dates[0].getTime(), samples:new Map(), limits:[], observed:0,
    warn:reason => reasons.add(reason), stop:() => performance.now() >= deadline};
  let unavailable = !hidden;
  if (hidden) {
    try { await scan(app, ctx); }
    catch (error) { unavailable = true; reasons.add(error.code === "ENOENT" ? "source" : "unreadable"); }
  } else reasons.add("protected");
  if (ctx.stop()) reasons.add("budget");
  const daily = dates.map(date => ({date:day(date), records:0, ...empty()}));
  const byDay = new Map(daily.map(row => [row.date, row]));
  const all = {records:0, ...empty()};
  for (const {t,sample} of ctx.samples.values()) {
    aggregate(byDay.get(day(new Date(t))), sample);
    aggregate(all, sample);
  }
  const {records, ...totals} = all;
  const status = unavailable ? "unavailable" : reasons.size ? "partial" : records || ctx.limits.length ? "ok" : "empty";
  return {status, records, totals, daily, limits:ctx.limits, reasons:[...reasons]};
}

async function readUsage() {
  const now = new Date();
  const dates = Array.from({length:7}, (_,i) => offset(now, i - 6));
  const hidden = await exclusions();
  const [codex, claude] = await Promise.all(["codex","claude"].map(app => summary(app, dates, now, hidden)));
  return {days:dates.length, start:day(dates[0]), end:day(now), apps:{codex,claude}};
}
let pending;
async function usage() {
  pending ??= readUsage().finally(() => { pending = null; });
  return pending;
}
module.exports = usage;
module.exports.usage = usage;
