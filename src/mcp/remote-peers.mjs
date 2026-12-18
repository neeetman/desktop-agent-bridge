// Cross-machine messaging for the peer router (docs/multi-node-relay.md §8–10).
// The router keeps message semantics; relay-link moves sealed envelopes.
// Outbound: messages/replies to {node,...} become relay items instead of native jobs.
// Inbound: the link posts opened envelopes here; this side validates exposure,
// queues native delivery and reports receipts back to the sender node.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalJson } from '../core/contracts.mjs';
import { readJson } from '../lib/json-storage.mjs';
import { validateExposure, exposed } from '../relay/exposure.mjs';

const NODE_ID = /^n_[a-z2-7]{26}$/;
const APPS = ['codex', 'claude', 'deepseek', 'antigravity'];
const RECEIPT_STAGES = new Set(['delivered', 'completed', 'acknowledged', 'unknown', 'failed', 'expired', 'interrupted']);
const TERMINAL = new Set(['completed', 'failed', 'unknown', 'expired', 'interrupted']);
const RANK = { queued: 0, relayed: 1, accepted: 2, delivered: 3 };
const SKEW_MS = 5 * 60 * 1000, RECEIPT_TTL_MS = 7 * 24 * 3600 * 1000, QUERY_TTL_MS = 2 * 60 * 1000;
// A read result must fit one envelope (256 KiB after encryption and base64).
export const READ_LIMITS = Object.freeze({ maxTurns: 20, defaultTurns: 5, maxStringChars: 8000, maxBytes: 96 * 1024 });

// Shortens every long string and then drops the oldest turns until the result fits.
export function boundedTurns(turns, { turnLimit = READ_LIMITS.defaultTurns, limits = READ_LIMITS } = {}) {
  let truncatedStrings = 0;
  const shorten = value => {
    if (typeof value === 'string') {
      if (value.length <= limits.maxStringChars) return value;
      truncatedStrings++; return `${value.slice(0, limits.maxStringChars)}…[truncated ${value.length - limits.maxStringChars} chars]`;
    }
    if (Array.isArray(value)) return value.map(shorten);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item)]));
    return value;
  };
  const wanted = Math.min(Math.max(1, Number.isSafeInteger(turnLimit) ? turnLimit : limits.defaultTurns), limits.maxTurns);
  let kept = (Array.isArray(turns) ? turns : []).slice(0, wanted).map(shorten);
  const available = Array.isArray(turns) ? turns.length : 0;
  // Linear: every turn and item is measured once (this runs on the router's main thread,
  // and repeated JSON.stringify of a long chat blocked it for seconds).
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const sizes = kept.map(bytes);
  let total = 2, count = 0; // "[" + "]"
  while (count < kept.length && total + sizes[count] + (count ? 1 : 0) <= limits.maxBytes) { total += sizes[count] + (count ? 1 : 0); count++; }
  let droppedItems = 0;
  if (count === 0 && kept.length && Array.isArray(kept[0].items)) {
    // The newest turn alone is too large: keep its latest items so the newest replies stay visible.
    const items = kept[0].items, itemSizes = items.map(bytes);
    const shell = bytes({ ...kept[0], items: [], droppedEarlierItems: items.length }) + 2; // + "[" "]" around the turn list
    let used = shell, first = items.length;
    while (first > 0 && used + itemSizes[first - 1] + (first < items.length ? 1 : 0) <= limits.maxBytes) { used += itemSizes[first - 1] + (first < items.length ? 1 : 0); first--; }
    if (first < items.length) { droppedItems = first; kept = [{ ...kept[0], items: items.slice(first), droppedEarlierItems: first }]; }
    else kept = [];
  } else kept = kept.slice(0, count);
  return { turns: kept, returnedTurns: kept.length, availableTurns: available, truncatedStrings, droppedItems,
    truncated: truncatedStrings > 0 || droppedItems > 0 || kept.length < Math.min(wanted, available) };
}
const error = (status, code, message) => Object.assign(new Error(message), { status, code, dispatchNotStarted: true, dispatchStage: 'notStarted' });
const sameThread = (a, b) => a.app === b.app && a.threadId === b.threadId;

export class RemotePeers {
  // Reading a long, active native chat can take tens of seconds on the other machine; both waits stay under
  // the MCP client's 65 s router timeout. Tests pass a short queryTimeoutMs.
  constructor(router, { relayDirectory, queryTimeoutMs } = {}) {
    this.router = router; this.queryTimeoutMs = queryTimeoutMs;
    this.relayDirectory = relayDirectory ?? path.resolve(router.directory, '..', 'relay');
    router.state.relay ??= {};
    this.state = router.state.relay; this.state.items ??= {}; this.state.seen ??= {};
    this.waiters = new Map();
  }
  get self() { return this.state.status?.self?.nodeId ?? null; }
  exposure() { return validateExposure(readJson(path.join(this.relayDirectory, 'exposure.json'), null)); }
  protectedIds() { try { return JSON.parse(fs.readFileSync(path.join(this.router.directory, 'protected-threads.json'))).threadIds ?? []; } catch { return []; } }
  nodeEntry(id) { return this.state.status?.nodes?.find(node => node.nodeId === id) ?? null; }

  // Accepts a node id or roster name; returns the id, or null for this machine.
  resolveNode(nameOrId) {
    if (nameOrId === undefined || nameOrId === null || nameOrId === '') return null;
    const status = this.state.status;
    if (!status?.self) throw error(503, 'RELAY_NOT_CONFIGURED', 'This machine has not joined a relay mesh (no relay-link status); cross-machine messages are unavailable. Nothing was queued.');
    const node = status.nodes.find(entry => entry.nodeId === nameOrId || entry.name === nameOrId);
    if (!node) throw error(404, 'UNKNOWN_NODE', `Node "${nameOrId}" is not in this machine's roster; use bridge_nodes. Nothing was queued.`);
    return node.nodeId === status.self.nodeId ? null : node.nodeId;
  }

  async validateOutbound(from, to) {
    if (from.node) throw error(400, 'BAD_SENDER', 'Only a local chat can send');
    await this.router.validate(from);
    // Option A (§8.2): same app across machines goes through the native channel when this machine can reach the target.
    if (from.app === to.app) {
      let reachable = false;
      try { reachable = !!(await this.router.backendRequest(to.app, `/v1/threads/${encodeURIComponent(to.threadId)}`))?.thread; } catch {}
      if (reachable) throw error(400, 'NATIVE_CHANNEL_AVAILABLE', `${to.app} can already reach thread ${to.threadId} natively from this machine; use ${to.app}'s own session messaging. Nothing was queued.`);
    }
  }

  // Called from PeerRouter.enqueue for messages addressed to another node.
  queueMessage(message) {
    const self = this.self;
    if (!self) throw error(503, 'RELAY_NOT_CONFIGURED', 'relay identity unknown');
    const job = this.router.state.jobs[message.id]; job.relay = true;
    const from = { node: self, app: message.from.app, threadId: message.from.threadId };
    let inner;
    if (message.kind === 'message') {
      inner = { kind: 'message', id: message.id, from, to: message.to,
        body: { text: message.text, expectReply: message.expectReply, taskVersion: message.taskVersion ?? null, expiresAt: message.expiresAt, callerId: message.callerId ?? null } };
    } else if (message.kind === 'reply') {
      const original = this.router.state.messages[message.replyTo];
      inner = { kind: 'reply', id: message.id, replyTo: original.remoteId, from, to: message.to, body: { text: message.text, taskVersion: message.taskVersion ?? null } };
    } else throw error(400, 'REMOTE_KIND_UNSUPPORTED', `${message.kind} cannot cross machines yet`);
    this.state.items[message.id] = { id: message.id, to: message.to.node, inner, status: 'pending', createdAt: Date.now(), expiresAt: message.expiresAt };
  }
  queueItem(to, inner, ttlMs) {
    const id = inner.id;
    this.state.items[id] = { id, to, inner, status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + ttlMs };
    return id;
  }
  receipt(message, stage, extra = {}) {
    this.queueItem(message.from.node, { kind: 'receipt', id: crypto.randomUUID(), from: { node: this.self }, ref: message.remoteId, stage, at: new Date().toISOString(), ...extra }, RECEIPT_TTL_MS);
  }

  // ---- link-facing endpoints ----
  setStatus(status) {
    if (!NODE_ID.test(status?.self?.nodeId ?? '') || !Array.isArray(status.nodes)) throw error(400, 'BAD_STATUS', 'relay status needs self and nodes');
    this.state.status = status; this.router.save();
    return { ok: true };
  }
  pending({ limit = 20 } = {}) {
    this.expireItems();
    const items = Object.values(this.state.items).filter(item => ['pending', 'sealed'].includes(item.status))
      .sort((a, b) => a.createdAt - b.createdAt).slice(0, Math.min(Math.max(1, limit), 100))
      .map(({ id, to, inner, env, expiresAt }) => ({ id, to, inner, env: env ?? null, expiresAt }));
    return { items };
  }
  outbound({ id, status, env, eid, code, message: detail }) {
    const item = this.state.items[id];
    if (!item) return { ok: true, gone: true };
    const message = this.router.state.messages[id], job = this.router.state.jobs[id];
    if (status === 'sealed') { item.env = env; item.status = 'sealed'; }
    else if (status === 'relayed') {
      delete this.state.items[id];
      if (job?.relay && job.status === 'queued') { job.status = message.status = 'relayed'; job.eid = eid; message.relayedAt = new Date().toISOString(); }
    } else if (status === 'failed') {
      delete this.state.items[id];
      if (job?.relay && !TERMINAL.has(job.status)) { job.status = message.status = 'failed'; job.error = detail ?? code; job.lastErrorCode = code; }
    } else throw error(400, 'BAD_STATUS', 'status must be sealed, relayed or failed');
    this.router.save();
    return { ok: true };
  }

  async inbound({ from, fromName, eid, expiresAt, inner }) {
    if (this.state.seen[eid]) return { duplicate: true };
    if (!NODE_ID.test(from ?? '')) throw error(400, 'UNSUPPORTED_SENDER', 'controller commands are not supported yet');
    if (inner?.from?.node !== from) throw error(400, 'SENDER_MISMATCH', 'inner sender does not match the envelope');
    switch (inner.kind) {
      case 'message': await this.acceptMessage(from, fromName, inner); break;
      case 'reply': this.acceptReply(from, inner); break;
      case 'receipt': this.applyReceipt(from, inner); break;
      case 'query': await this.answerQuery(from, fromName, inner); break;
      case 'query.result': this.waiters.get(inner.ref)?.(inner.body); this.waiters.delete(inner.ref); break;
      default: throw error(400, 'REMOTE_KIND_UNSUPPORTED', `unsupported kind ${inner.kind}`);
    }
    this.state.seen[eid] = expiresAt ?? Date.now() + RECEIPT_TTL_MS;
    this.router.commitQueue();
    return { ok: true };
  }

  async acceptMessage(fromNode, fromName, inner) {
    const key = `${fromNode}:${inner.from.app}:${inner.from.threadId}:${inner.id}`;
    if (this.router.state.keys[key]) return;
    const reject = code => this.queueItem(fromNode, { kind: 'receipt', id: crypto.randomUUID(), from: { node: this.self }, ref: inner.id, stage: 'rejected', code, at: new Date().toISOString() }, RECEIPT_TTL_MS);
    const to = inner.to ?? {};
    const text = inner.body?.text;
    if (to.node !== this.self || !APPS.includes(to.app) || typeof to.threadId !== 'string' || !APPS.includes(inner.from.app) || typeof inner.from.threadId !== 'string') return reject('BAD_ADDRESS');
    if (typeof text !== 'string' || !text.trim() || text.length > 65536) return reject('BAD_MESSAGE');
    // Not exposed and nonexistent look the same to the sender (§10).
    let thread;
    try { thread = (await this.router.backendRequest(to.app, `/v1/threads/${encodeURIComponent(to.threadId)}`))?.thread; }
    catch (failure) {
      if (failure.status === 503) throw failure; // desktop service down: the link retries later
      return reject('RECIPIENT_NOT_EXPOSED');
    }
    const peer = { nodeId: fromNode, name: fromName ?? this.nodeEntry(fromNode)?.name };
    if (!thread || (thread.hostId && thread.hostId !== 'local') || (to.app === 'codex' && thread.kind && thread.kind !== 'codex') ||
        !exposed(this.exposure(), { peer, app: to.app, thread: { id: to.threadId, cwd: thread.cwd, projectId: thread.projectId }, action: 'message', protectedIds: this.protectedIds() }))
      return reject('RECIPIENT_NOT_EXPOSED');
    const now = Date.now();
    const message = {
      id: crypto.randomUUID(), remoteId: inner.id, remoteOrigin: true, callerId: inner.body.callerId ?? null, explicitTtl: true, kind: 'message',
      from: { node: fromNode, app: inner.from.app, threadId: inner.from.threadId }, fromNodeName: peer.name ?? null,
      to: { app: to.app, threadId: to.threadId }, text, expectReply: inner.body.expectReply !== false, replyTo: null, decisionId: null,
      status: 'queued', createdAt: new Date(now).toISOString(),
      expiresAt: Math.min(Number.isSafeInteger(inner.body.expiresAt) ? inner.body.expiresAt : now + 3600000, now + RECEIPT_TTL_MS),
      taskVersion: inner.body.taskVersion ?? null, sourceTurnId: null, receipt: null, consumption: { status: 'unconfirmed', turnId: null }, protocolVersion: 2,
      lastReportedStage: 'accepted',
    };
    this.router.enqueue(message);
    this.router.state.keys[key] = { id: message.id, fingerprint: canonicalJson(inner) };
    this.receipt(message, 'accepted');
  }

  acceptReply(fromNode, inner) {
    const original = this.router.state.messages[inner.replyTo];
    if (!original || original.to.node !== fromNode || !sameThread(original.to, inner.from) || !sameThread(original.from, inner.to ?? {}) || original.from.node) return;
    if (original.replyMessageId || !original.expectReply) return;
    if (typeof inner.body?.text !== 'string' || !inner.body.text.trim()) return;
    const reply = this.router.prepareMessage({ from: { node: fromNode, app: inner.from.app, threadId: inner.from.threadId }, to: original.from, text: inner.body.text,
      replyTo: original.id, messageId: `reply:${original.id}`, expectReply: false, ...(original.taskVersion ? { taskVersion: original.taskVersion } : {}) }, 'reply');
    reply.fromNodeName = this.nodeEntry(fromNode)?.name ?? null;
    // Replies report their delivery back too; otherwise the sender's copy stays 'relayed' forever and cannot be archived.
    Object.assign(reply, { remoteId: inner.id, remoteOrigin: true, lastReportedStage: 'accepted' });
    this.receipt(reply, 'accepted');
    original.replyMessageId = reply.id; original.status = 'replied'; original.responseMode = 'explicit';
    original.consumption = original.consumption?.acknowledgedAt ? original.consumption
      : { status: 'acknowledged', acknowledgedAt: new Date().toISOString(), turnId: null, evidence: 'remote-reply' };
  }

  applyReceipt(fromNode, inner) {
    const message = this.router.state.messages[inner.ref], job = this.router.state.jobs[inner.ref];
    if (!message || !job?.relay || message.to.node !== fromNode) return;
    const at = typeof inner.at === 'string' ? inner.at : new Date().toISOString();
    if (inner.stage === 'acknowledged') {
      if (!message.consumption?.acknowledgedAt) message.consumption = { status: 'acknowledged', acknowledgedAt: at, turnId: null, evidence: 'remote-receipt' };
      if (!message.replyMessageId && ['delivered', 'accepted', 'relayed'].includes(message.status)) message.status = 'consumed';
      return;
    }
    const late = job.status === 'expired' && job.relayExpired;
    if (TERMINAL.has(job.status) && !late) return;
    if (late) delete job.relayExpired;
    const setStatus = status => { job.status = status; if (!message.replyMessageId && (message.status !== 'consumed' || TERMINAL.has(status))) message.status = status; };
    switch (inner.stage) {
      case 'accepted': case 'delivered':
        if (late || RANK[inner.stage] > (RANK[job.status] ?? -1)) setStatus(inner.stage);
        if (inner.stage === 'delivered') message.deliveredAt ??= at;
        break;
      case 'completed': message.deliveredAt ??= at; setStatus('completed'); break;
      case 'rejected': setStatus('failed'); job.error = `Recipient node refused the message (${inner.code})`; job.lastErrorCode = inner.code; break;
      case 'unknown': case 'failed': case 'expired': case 'interrupted':
        setStatus(inner.stage); job.error = inner.error ?? `Remote delivery ${inner.stage}`; break;
    }
  }

  async answerQuery(fromNode, fromName, inner) {
    const body = inner.body ?? {}, results = [];
    const peer = { nodeId: fromNode, name: fromName ?? this.nodeEntry(fromNode)?.name }, config = this.exposure(), protectedIds = this.protectedIds();
    const answer = result => this.queueItem(fromNode, { kind: 'query.result', id: crypto.randomUUID(), from: { node: this.self }, ref: inner.id, body: result }, QUERY_TTL_MS);
    if (body.what === 'thread') return answer(await this.readForPeer(peer, config, protectedIds, body));
    if (body.what !== 'threads') return;
    const apps = APPS.includes(body.app) ? [body.app] : APPS;
    const query = new URLSearchParams({ limit: String(Math.min(Number(body.limit) || 50, 50)), ...(typeof body.q === 'string' ? { q: body.q } : {}) });
    for (const app of apps) {
      if (!config.rules.some(rule => rule.app === app && rule.allow.includes('list'))) continue;
      try {
        const listed = await this.router.backendRequest(app, `/v1/threads?${query}`);
        const threads = [...(listed.pinnedThreads ?? []), ...(listed.threads ?? [])]
          .filter(thread => (!thread.hostId || thread.hostId === 'local') && exposed(config, { peer, app, thread: { id: thread.id, cwd: thread.cwd, projectId: thread.projectId }, action: 'list', protectedIds }))
          .map(({ id, title, status, updatedAt }) => ({ id, title: title ?? null, status: typeof status === 'object' ? status?.type : status ?? null, updatedAt: updatedAt ?? null }));
        results.push({ app, threads });
      } catch (failure) { results.push({ app, error: failure.code ?? 'UNAVAILABLE' }); }
    }
    answer({ results });
  }

  // Not exposed and nonexistent give the same answer (§10).
  async readForPeer(peer, config, protectedIds, { app, threadId, turnLimit }) {
    const hidden = { error: 'THREAD_NOT_EXPOSED' };
    if (!APPS.includes(app) || typeof threadId !== 'string' || !threadId) return hidden;
    if (!config.rules.some(rule => rule.app === app && rule.allow.includes('read'))) return hidden;
    let snapshot;
    try { snapshot = await this.router.backendRequest(app, `/v1/threads/${encodeURIComponent(threadId)}`); }
    catch (failure) { return failure.status === 503 ? { error: 'APP_UNAVAILABLE' } : hidden; }
    const thread = snapshot?.thread;
    if (!thread || (thread.hostId && thread.hostId !== 'local') ||
        !exposed(config, { peer, app, thread: { id: threadId, cwd: thread.cwd, projectId: thread.projectId }, action: 'read', protectedIds })) return hidden;
    const bounded = boundedTurns(snapshot.turns, { turnLimit });
    return {
      thread: { id: threadId, app, title: thread.title ?? null, status: typeof thread.status === 'object' ? thread.status?.type ?? null : thread.status ?? null, archived: thread.archived === true },
      ...bounded, hasMore: snapshot.hasMore === true || bounded.availableTurns > bounded.returnedTurns,
    };
  }

  async ask(node, body, timeoutMs = this.queryTimeoutMs ?? 30000) {
    const nodeId = this.resolveNode(node);
    if (!nodeId) throw error(400, 'LOCAL_NODE', 'This is the local node; omit node for local threads');
    const id = crypto.randomUUID();
    const answer = new Promise(resolve => {
      this.waiters.set(id, resolve);
      setTimeout(() => { if (this.waiters.delete(id)) resolve(null); }, timeoutMs).unref?.();
    });
    this.queueItem(nodeId, { kind: 'query', id, from: { node: this.self }, body }, QUERY_TTL_MS);
    this.router.save();
    return { nodeId, body: await answer };
  }
  // MCP: bridge_list_threads({node}).
  async queryThreads({ node, app, q, limit }) {
    const { nodeId, body } = await this.ask(node, { what: 'threads', app, q, limit });
    if (!body) return { node: nodeId, pending: true, code: 'NODE_NO_ANSWER', error: 'The node did not answer in time (offline, or nothing is exposed to this machine).' };
    return { node: nodeId, results: body.results };
  }
  // MCP: bridge_read_thread({toNode}).
  async readThread({ node, app, threadId, turnLimit }) {
    if (!APPS.includes(app) || typeof threadId !== 'string' || !threadId) throw error(400, 'BAD_ADDRESS', 'app and threadId are required');
    const { nodeId, body } = await this.ask(node, { what: 'thread', app, threadId, turnLimit }, this.queryTimeoutMs ?? 55000);
    if (!body) throw error(504, 'NODE_NO_ANSWER', 'The node did not answer in time (offline or slow); nothing was read.');
    if (body.error) throw error(body.error === 'THREAD_NOT_EXPOSED' ? 404 : 502, body.error, body.error === 'THREAD_NOT_EXPOSED'
      ? `Thread ${threadId} on ${node} is not exposed to this machine for reading (or does not exist).` : `The node could not read the thread (${body.error}).`);
    return { node: nodeId, ...body };
  }

  nodes() {
    const status = this.state.status;
    if (!status) return { configured: false, nodes: [] };
    return { configured: true, connected: status.connected, self: status.self, meshId: status.meshId, rosterVersion: status.rosterVersion, updatedAt: status.at,
      nodes: status.nodes.filter(node => node.nodeId !== status.self.nodeId) };
  }

  expireItems() {
    const now = Date.now();
    for (const item of Object.values(this.state.items)) {
      if (item.status !== 'pending' || item.expiresAt > now) continue;
      delete this.state.items[item.id];
      const job = this.router.state.jobs[item.id], message = this.router.state.messages[item.id];
      if (job?.relay && job.status === 'queued') { job.status = message.status = 'expired'; job.error = 'Message TTL elapsed before it reached the relay'; }
    }
  }

  // Runs on every router tick.
  tick() {
    const now = Date.now();
    let changed = false;
    for (const message of Object.values(this.router.state.messages)) {
      const job = this.router.state.jobs[message.id];
      if (message.remoteOrigin && ['message', 'reply'].includes(message.kind) && job) {
        let stage = this.router.delivery(message).stage;
        if (stage === 'delivered' && job.status === 'completed') stage = 'completed';
        if (RECEIPT_STAGES.has(stage) && stage !== message.lastReportedStage) {
          this.receipt(message, stage, job.error ? { error: String(job.error).slice(0, 500) } : {});
          message.lastReportedStage = stage; changed = true;
        }
      } else if (job?.relay && job.status === 'relayed' && now > message.expiresAt + SKEW_MS) {
        job.status = message.status = 'expired'; job.relayExpired = true; job.error = 'Recipient node did not accept the message before it expired';
        changed = true;
      }
    }
    for (const [eid, until] of Object.entries(this.state.seen)) if (until + SKEW_MS < now) { delete this.state.seen[eid]; changed = true; }
    if (changed) this.router.save();
  }
}
