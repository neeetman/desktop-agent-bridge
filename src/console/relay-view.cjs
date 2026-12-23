// Pure data shaping for the console's multi-machine view. The main process reads
// runtime/relay/* and the router's /v1/relay/* endpoints; only the fields below
// reach the renderer. Private keys, router tokens, public key material and
// message text never leave the main process.
const { createHash } = require("node:crypto");

const NODE_ID = /^n_[a-z2-7]{26}$/;
const APPS = ["codex", "claude", "deepseek", "antigravity"];
// relay-link writes its heartbeat every 10 s.
const HEARTBEAT_STALE_MS = 45 * 1000;
const RELAY_PENDING = ["relayed", "accepted"];
// Exposure actions (src/relay/exposure.mjs), in the order they are shown.
const ACTION_ORDER = ["list", "read", "message"];
const ACTION_LABELS = { list: "列出", read: "读取", message: "投递" };
const ERROR_CODE = /\(([A-Z][A-Z0-9_]{2,})\)\s*$/;

const text = (value, max = 200) => (typeof value === "string" ? value.slice(0, max) : null);
const nodeId = (value) => (typeof value === "string" && NODE_ID.test(value) ? value : null);

function relayOriginHost(origin) {
  try {
    const url = new URL(origin);
    return /^(https?|wss?):$/.test(url.protocol) ? url.host : null;
  } catch {
    return null;
  }
}

function exposureRevision(raw) {
  return raw == null ? "absent" : createHash("sha256").update(String(raw)).digest("hex").slice(0, 16);
}

// One phase per machine, in setup order: init → enroll → link → relay.
const KNOWN_APPS = ["codex", "claude", "deepseek", "antigravity"];
function relayPhase({ identity, config, nodes, nodesError, heartbeatAgeMs }) {
  if (!identity) return "not_initialized";
  if (!config?.meshId) return "not_enrolled";
  if (nodesError || !nodes?.configured) return heartbeatAgeMs == null || heartbeatAgeMs > HEARTBEAT_STALE_MS ? "link_stopped" : "link_starting";
  return nodes.connected ? "connected" : "offline";
}

function summarizeRelay({ config = null, identity = null, heartbeat = null, nodes = null, nodesError = null,
  exposure = null, exposureRaw = null, exposureError = null, protectedCount = 0, service = null, now = Date.now() } = {}) {
  const pub = identity?.public ?? identity ?? null;
  const self = pub && nodeId(pub.nodeId) ? { nodeId: pub.nodeId, name: text(pub.name, 80) } : null;
  const heartbeatAgeMs = typeof heartbeat?.time === "number" ? Math.max(0, now - heartbeat.time) : null;
  const phase = relayPhase({ identity: self, config, nodes, nodesError, heartbeatAgeMs });
  const remote = (nodes?.configured ? nodes.nodes ?? [] : [])
    .filter((node) => nodeId(node?.nodeId) && node.nodeId !== self?.nodeId)
    .map((node) => ({ nodeId: node.nodeId, name: text(node.name, 80) ?? node.nodeId, online: node.online === true,
      // Apps the machine reported (names from a fixed set, health as a boolean) and its clock offset.
      ...(node.apps && typeof node.apps === "object" ? { apps: Object.fromEntries(Object.entries(node.apps).filter(([app]) => KNOWN_APPS.includes(app)).map(([app, row]) => [app, { ok: row?.ok === true, ...(typeof row?.running === "boolean" ? { running: row.running } : {}) }])) } : {}),
      ...(Number.isFinite(node.clockOffsetMs) ? { clockOffsetMs: Math.round(node.clockOffsetMs) } : {}) }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return {
    phase,
    self: self ? { ...self, ...(nodes?.self?.name ? { name: text(nodes.self.name, 80) } : {}) } : null,
    relayHost: relayOriginHost(config?.relayOrigin) ?? relayOriginHost(config?.relayUrl),
    meshId: text(nodes?.meshId ?? config?.meshId, 80),
    rosterVersion: Number.isSafeInteger(nodes?.rosterVersion) ? nodes.rosterVersion : null,
    connected: nodes?.configured ? nodes.connected === true : false,
    statusAt: text(nodes?.updatedAt, 40),
    heartbeatAgeMs,
    nodesError: nodesError ? text(String(nodesError.message ?? nodesError), 300) : null,
    nodes: remote,
    online: remote.filter((node) => node.online).length,
    service: service ? { state: text(service.state, 40), restarts: service.restarts ?? 0, lastError: text(service.lastError, 300) } : null,
    exposure: {
      revision: exposureRevision(exposureRaw),
      restrictNodes: exposure?.restrictNodes === true,
      rules: exposureError ? [] : (exposure?.rules ?? []).map(cleanRule),
      error: exposureError ? text(String(exposureError.message ?? exposureError), 300) : null,
      protectedCount,
    },
  };
}

function cleanRule(rule) {
  return {
    peers: [...(rule.peers ?? [])],
    app: rule.app,
    allow: [...(rule.allow ?? [])],
    ...(rule.threads?.length ? { threads: [...rule.threads] } : {}),
    ...(rule.projects?.length ? { projects: [...rule.projects] } : {}),
  };
}

// Editor drafts come from form fields: trim, drop blanks and duplicates, then let
// src/relay/exposure.mjs validateExposure decide.
function normalizeExposureDraft(draft, validateExposure) {
  if (!draft || typeof draft !== "object" || !Array.isArray(draft.rules)) throw Error("共享设置格式应为 {version:1, rules:[...]}");
  if (draft.rules.length > 200) throw Error("规则过多（最多 200 条）");
  const list = (value) => [...new Set((Array.isArray(value) ? value : []).map((item) => (typeof item === "string" ? item.trim() : item)).filter((item) => item !== ""))];
  const config = {
    version: 1,
    ...(draft.restrictNodes === true ? { restrictNodes: true } : {}),
    rules: draft.rules.map((rule) => {
      const clean = { peers: list(rule?.peers), app: rule?.app, allow: list(rule?.allow) };
      const threads = list(rule?.threads), projects = list(rule?.projects);
      if (threads.length) clean.threads = threads;
      if (projects.length) clean.projects = projects;
      return clean;
    }),
  };
  return validateExposure(config);
}

function describeRule(rule) {
  const peers = rule.peers.includes("*") ? "所有节点" : rule.peers.join("、");
  const scope = [rule.threads?.length ? rule.threads.length + " 个会话" : "", rule.projects?.length ? rule.projects.length + " 个项目" : ""].filter(Boolean).join("和");
  const allow = ACTION_ORDER.filter((action) => rule.allow.includes(action)).map((action) => ACTION_LABELS[action]).join("、");
  // A space between Latin and CJK text, none between CJK characters.
  return peers + (/[\x21-\x7e]$/.test(peers) ? " " : "") + "可" + allow + " " + rule.app + " 的 " + scope;
}

// Confirmation text for the native dialog when saving the exposure list.
function exposureChangeSummary(before, after) {
  const key = (rule) => JSON.stringify(cleanRule(rule));
  const old = new Set((before?.rules ?? []).map(key)), next = new Set(after.rules.map(key));
  const added = after.rules.filter((rule) => !old.has(key(rule)));
  const removed = (before?.rules ?? []).filter((rule) => !next.has(key(rule)));
  const restricted = after.restrictNodes === true;
  const mode = restricted === (before?.restrictNodes === true) ? [] : [restricted ? "其他机器改为只能访问清单里的会话" : "其他机器改为可以访问全部会话（受保护会话除外）"];
  const lines = [...mode, ...added.map((rule) => "+ " + describeRule(rule)), ...removed.map((rule) => "− " + describeRule(rule))];
  return { added: added.length, removed: removed.length, lines: lines.length ? lines : ["规则内容没有变化"] };
}

function errorCode(row) {
  if (typeof row.faultCode === "string" && row.faultCode) return row.faultCode;
  return ERROR_CODE.exec(row.reason ?? "")?.[1] ?? null;
}

// Adds cross-machine fields to /v1/queue rows. Remote-origin messages carry
// from.node; outbound ones carry to.node. Names come from the router's roster.
function annotateQueue(messages, relayNodes) {
  const names = new Map();
  if (relayNodes?.configured) {
    if (relayNodes.self?.nodeId) names.set(relayNodes.self.nodeId, relayNodes.self.name);
    for (const node of relayNodes.nodes ?? []) names.set(node.nodeId, node.name);
  }
  for (const row of messages ?? []) {
    const fromNode = row.from?.node ?? null, toNode = row.to?.node ?? null;
    row.crossNode = !!(fromNode || toNode);
    if (fromNode) {
      row.remoteOrigin = true;
      row.fromNodeName = row.fromNodeName ?? names.get(fromNode) ?? null;
    }
    if (toNode) row.toNodeName = names.get(toNode) ?? null;
    const code = errorCode(row);
    if (code) row.errorCode = code;
  }
  return messages;
}

// /v1/message returns the full record; the console needs only timing and
// routing fields for the timeline, never the message text.
function messageDetail(record, relayNodes) {
  const { message = {}, job = {}, delivery = {} } = record ?? {};
  const [row] = annotateQueue([{ ...delivery, from: message.from ?? delivery.from, to: message.to ?? delivery.to, fromNodeName: message.fromNodeName ?? undefined }], relayNodes);
  const stage = delivery.stage ?? job.status ?? null;
  const at = (value) => (typeof value === "string" ? value : null);
  const outbound = !!row.to?.node, inbound = !!row.from?.node;
  const reachedRelay = outbound && (!!message.relayedAt || ["relayed", "accepted", "delivered", "completed", "acknowledged", "replied"].includes(stage) || job.status === "accepted");
  const remoteAccepted = outbound && (["accepted", "delivered", "completed"].includes(job.status) || !!message.deliveredAt || !!delivery.acknowledgedAt || !!delivery.replyId);
  const steps = [{ key: "queued", at: at(message.createdAt ?? delivery.createdAt), reached: true }];
  if (inbound) steps[0].key = "received";
  if (outbound) {
    steps.push({ key: "relayed", at: at(message.relayedAt), reached: reachedRelay });
    steps.push({ key: "accepted", at: null, reached: remoteAccepted });
  }
  steps.push({ key: "delivered", at: at(message.deliveredAt ?? delivery.deliveredAt), reached: !!(message.deliveredAt ?? delivery.deliveredAt) || job.status === "completed" });
  steps.push({ key: "acknowledged", at: at(delivery.acknowledgedAt), reached: !!delivery.acknowledgedAt });
  if (message.expectReply || delivery.replyId) steps.push({ key: "replied", at: null, reached: !!delivery.replyId });
  const failed = ["failed", "unknown", "expired", "interrupted"].includes(stage);
  return {
    id: text(message.id ?? delivery.id, 128),
    stage,
    kind: text(message.kind ?? delivery.kind, 40),
    crossNode: row.crossNode,
    remoteOrigin: !!message.remoteOrigin || inbound,
    fromNodeName: row.fromNodeName ?? null,
    toNodeName: row.toNodeName ?? null,
    expectReply: message.expectReply !== false,
    taskVersion: text(message.taskVersion, 300),
    expiresAt: typeof message.expiresAt === "number" ? new Date(message.expiresAt).toISOString() : null,
    errorCode: text(job.lastErrorCode, 80) ?? row.errorCode ?? null,
    steps,
    ...(failed ? { failure: { stage, at: null } } : {}),
  };
}

const PENDING_STAGES = ["queued", "waiting_for_adapter", "waiting_for_contract", "waiting_for_connection", "dispatching", "awaiting_ack", ...RELAY_PENDING];

module.exports = {
  APPS, HEARTBEAT_STALE_MS, PENDING_STAGES, ACTION_ORDER,
  relayOriginHost, exposureRevision, relayPhase, summarizeRelay, normalizeExposureDraft,
  exposureChangeSummary, describeRule, annotateQueue, messageDetail,
};
