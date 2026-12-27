// Cross-machine messaging for the peer router (docs/multi-node-relay.md §8–10).
// The router keeps message semantics; relay-link moves sealed envelopes.
// Outbound: messages/replies to {node,...} become relay items instead of native jobs.
// Inbound: the link posts opened envelopes here; this side validates exposure,
// queues native delivery and reports receipts back to the sender node.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalJson, AWAITING_KINDS } from '../core/contracts.mjs';
import { readJson, writeJson } from '../lib/json-storage.mjs';
import { validateExposure, exposed, mayShare } from '../relay/exposure.mjs';
import { checkRequest, makeRequest, makeResponse, responseTtlMs, RPC_LIMITS } from '../relay/rpc.mjs';
import { accessLevel } from '../relay/controller-access.mjs';
import { ownerDelegation } from './delegations.mjs';

const NODE_ID = /^n_[a-z2-7]{26}$/, CONTROLLER_ID = /^c_[a-z2-7]{26}$/;
// Controller actions this node executes (docs/multi-node-relay.md §11.4, P2a). The rest answer UNSUPPORTED_ACTION.
export const P2A_ACTIONS = Object.freeze(['message.archive', 'message.delete', 'thread.protect', 'thread.unprotect', 'exposure.update', 'link.pause', 'link.resume']);
// §12.1 state slot bounds.
// A desktop service answered that the chat is not there (404), as opposed to not answering. Other
// 4xx (a token being rotated, rate limits) say nothing about the chat either.
const answeredMissing = failure => failure?.status === 404;

export const STATE_LIMITS = Object.freeze({ maxItems: 50, maxQuestionChars: 500, maxErrorChars: 300, maxBytes: 40 * 1024, attentionDays: 7 });
const APPS = ['codex', 'claude', 'deepseek', 'antigravity'];
const RECEIPT_STAGES = new Set(['delivered', 'completed', 'acknowledged', 'unknown', 'failed', 'expired', 'interrupted']);
const TERMINAL = new Set(['completed', 'failed', 'unknown', 'expired', 'interrupted']);
const RANK = { queued: 0, relayed: 1, accepted: 2, delivered: 3 };
// Clock samples (NTP style): a response that took longer than this to come back says little about the clock,
// and a tighter sample is kept over a looser one for this long.
const CLOCK_MAX_RTT_MS = 5000, CLOCK_KEEP_MS = 10 * 60 * 1000;
// How long an incoming message waits for the recipient's app to look the chat up before it is
// taken anyway and checked again when it is about to be delivered.
const LOOKUP_WAIT_MS = 5000;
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
  // Stop measuring when the next turn cannot fit. Serializing every discarded
  // turn first can materialize tens of MiB for a 96 KiB result. Keep shortening
  // above unchanged so truncatedStrings still counts the whole requested slice.
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const itemBytes = item => item === undefined ? 4 : bytes(item); // JSON arrays encode holes as null.
  let total = 2, count = 0; // "[" + "]"
  for (const turn of kept) {
    const items = Array.isArray(turn?.items) ? turn.items : null;
    let next = total + (count ? 1 : 0) + bytes(items ? { ...turn, items: [] } : turn);
    if (items) {
      for (let i = 0; i < items.length && next <= limits.maxBytes; i++)
        next += (i ? 1 : 0) + itemBytes(items[i]);
    }
    if (next > limits.maxBytes) break;
    total = next;
    count++;
  }
  let droppedItems = 0;
  if (count === 0 && kept.length && Array.isArray(kept[0].items)) {
    // The newest turn alone is too large: keep its latest items so the newest replies stay visible.
    const items = kept[0].items;
    const shell = bytes({ ...kept[0], items: [], droppedEarlierItems: items.length }) + 2; // + "[" "]" around the turn list
    let used = shell, first = items.length;
    while (first > 0) {
      const size = itemBytes(items[first - 1]) + (first < items.length ? 1 : 0);
      if (used + size > limits.maxBytes) break;
      used += size;
      first--;
    }
    if (first < items.length) { droppedItems = first; kept = [{ ...kept[0], items: items.slice(first), droppedEarlierItems: first }]; }
    else kept = [];
  } else kept = kept.slice(0, count);
  return { turns: kept, returnedTurns: kept.length, availableTurns: available, truncatedStrings, droppedItems,
    truncated: truncatedStrings > 0 || droppedItems > 0 || kept.length < Math.min(wanted, available) };
}
const error = (status, code, message) => Object.assign(new Error(message), { status, code, dispatchNotStarted: true, dispatchStage: 'notStarted' });
const sameThread = (a, b) => a.app === b.app && a.threadId === b.threadId;

const APPS_REFRESH_MS = 2 * 60 * 1000;
export class RemotePeers {
  // Reading a long, active native chat can take tens of seconds on the other machine; both waits stay under
  // the MCP client's 65 s router timeout. Tests pass a short queryTimeoutMs.
  constructor(router, { relayDirectory, queryTimeoutMs, openApps } = {}) {
    this.router = router; this.queryTimeoutMs = queryTimeoutMs;
    // Tells which desktop apps are open here; the router service sets it (open-apps.mjs).
    this.openApps = openApps ?? (async () => ({}));
    this.lookupWaitMs = LOOKUP_WAIT_MS;
    this.relayDirectory = relayDirectory ?? path.resolve(router.directory, '..', 'relay');
    router.state.relay ??= {};
    this.state = router.state.relay; this.state.items ??= {}; this.state.seen ??= {};
    // Protocol 2: cached responses by request id, and controller commands by command id (§8.5, §11.4).
    this.state.responses ??= {}; this.state.commands ??= {}; this.state.clock ??= {};
    // Which desktop apps each other machine runs, from its state.get answer (refreshed every few minutes).
    this.state.peerApps ??= {}; this.appsAskedAt = new Map();
    this.waiters = new Map();
    // When each request of ours went out, in memory only: a clock sample needs both ends of the round trip.
    this.sentAt = new Map();
  }
  get self() { return this.state.status?.self?.nodeId ?? null; }
  exposure() { return validateExposure(readJson(path.join(this.relayDirectory, 'exposure.json'), null)); }
  // §11.5: none | peer | owner; only a local command changes it.
  controllerLevel(controllerId) { return accessLevel(readJson(path.join(this.relayDirectory, 'controller-access.json'), null), controllerId); }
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
    // verified: this machine's router identified the sending chat from its runtime, as for local
    // delegation. The receiving machine trusts it only because the envelope is signed by this node.
    const from = { node: self, app: message.from.app, threadId: message.from.threadId, ...(message.senderVerified ? { verified: true } : {}) };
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
    // While the link is paused (link.pause), only traffic to controllers moves.
    const items = Object.values(this.state.items).filter(item => ['pending', 'sealed'].includes(item.status) && !(this.state.paused && NODE_ID.test(item.to)))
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

  // verified: relay-link checked the command's passkey assertion (§11.3); only it may say so.
  async inbound({ from, fromName, eid, expiresAt, inner, verified = false }) {
    if (this.state.seen[eid]) return { duplicate: true };
    let outcome = { ok: true };
    if (CONTROLLER_ID.test(from ?? '')) {
      if (inner?.from?.controller !== from) throw error(400, 'SENDER_MISMATCH', 'inner sender does not match the envelope');
      if (inner.kind !== 'request') throw error(400, 'REMOTE_KIND_UNSUPPORTED', `controllers send requests, not ${inner.kind}`);
      outcome = { ok: true, ...await this.handleRequest(from, fromName, inner, { verified }) };
      this.state.seen[eid] = expiresAt ?? Date.now() + RECEIPT_TTL_MS;
      this.router.commitQueue();
      return outcome;
    }
    if (!NODE_ID.test(from ?? '')) throw error(400, 'UNSUPPORTED_SENDER', 'unknown sender');
    if (inner?.from?.node !== from) throw error(400, 'SENDER_MISMATCH', 'inner sender does not match the envelope');
    if (this.state.paused && ['message', 'reply', 'request'].includes(inner.kind)) throw error(423, 'LINK_PAUSED', 'the relay link is paused by a controller');
    switch (inner.kind) {
      case 'message': await this.acceptMessage(from, fromName, inner); break;
      case 'reply': this.acceptReply(from, inner); break;
      case 'receipt': this.applyReceipt(from, inner); break;
      case 'query': await this.answerQuery(from, fromName, inner); break;
      case 'query.result': this.waiters.get(inner.ref)?.(inner.body); this.waiters.delete(inner.ref); break;
      case 'request': await this.handleRequest(from, fromName, inner, { verified: false }); break;
      case 'response':
        this.noteClock(from, inner);
        this.waiters.get(inner.ref)?.(inner); this.waiters.delete(inner.ref); break;
      default: throw error(400, 'REMOTE_KIND_UNSUPPORTED', `unsupported kind ${inner.kind}`);
    }
    this.state.seen[eid] = expiresAt ?? Date.now() + RECEIPT_TTL_MS;
    this.router.commitQueue();
    return outcome;
  }

  // ---- protocol 2: requests and responses (§8.5) ----
  // A request can be delivered again while its first copy still runs: both wait for that one run.
  handleRequest(from, fromName, inner, options) {
    const key = `${from}:${inner?.id}`;
    this.running ??= new Map();
    if (!this.running.has(key)) this.running.set(key, this.runRequest(from, fromName, inner, options).finally(() => this.running.delete(key)));
    return this.running.get(key);
  }
  async runRequest(from, fromName, inner, { verified }) {
    let request;
    try { request = checkRequest(inner); } catch { return {}; }
    // An expired request is answered, never run: the sender learns why, and how far apart the clocks are.
    if (request.expired) {
      const now = Date.now(), skew = Number.isSafeInteger(request.sentAt) ? Math.round((now - request.sentAt) / 1000) : null;
      const failure = { code: 'EXPIRED', message: `request expired on arrival: deadline ${new Date(request.deadline).toISOString()}, this machine's clock ${new Date(now).toISOString()}` +
        (skew === null ? '' : `; it reads ${skew}s after the sender's send time, so the clocks likely differ by about that much`) };
      this.queueItem(from, makeResponse({ request, from: { node: this.self }, outcome: 'error', error: failure }), RPC_LIMITS.responseGraceMs);
      return {};
    }
    const cached = this.state.responses[request.id];
    if (cached) { this.queueItem(from, cached.response, responseTtlMs(request)); return {}; }
    const isController = CONTROLLER_ID.test(from);
    // §11.5: a peer-level controller sees only what the exposure rules list; only owner skips them.
    const level = isController ? this.controllerLevel(from) : null, controller = level === 'owner';
    const peer = { nodeId: from, name: fromName ?? this.nodeEntry(from)?.name ?? this.controllerName(from) };
    let outcome = 'ok', result, failure, reconnect = false;
    try {
      if (level === 'none' && request.method !== 'state.get') throw error(403, 'CONTROLLER_NOT_AUTHORIZED', 'this machine gives the controller no access');
      switch (request.method) {
        case 'threads.list': result = await this.listThreads(peer, request.params, { controller }); break;
        case 'thread.read': {
          const read = await this.readForPeer(peer, this.exposure(), this.protectedIds(), request.params, { controller });
          if (read.error) { outcome = 'error'; failure = { code: read.error, message: read.error }; } else result = read;
          break;
        }
        case 'state.get': {
          if (level === 'owner' || level === 'watch') await this.refreshWaiting();
          result = this.stateSummary({ level: level ?? 'peer', open: await this.openApps().catch(() => ({})) }); break;
        }
        case 'waiting.read': case 'waiting.answer':
          if (isController) throw error(403, 'NOT_A_NODE', 'only machines of the mesh may ask for this');
          result = await this.router.answers.handle(request.method, peer, request.params); break;
        case 'command': {
          if (!isController) throw error(403, 'NOT_A_CONTROLLER', 'only controllers send commands');
          if (!controller) throw error(403, 'CONTROLLER_NOT_AUTHORIZED', 'commands need owner access, granted on this machine with relay access set');
          // A command whose approval was already used is answered from the record, never run again.
          if (!verified) {
            const record = this.state.commands[request.params?.command?.id];
            if (!record) throw error(403, 'REPLAYED', 'approval nonce was already used');
            ({ outcome, result, error: failure } = this.commandOutcome(record));
            break;
          }
          ({ outcome, result, error: failure } = await this.executeCommand(request.params.command, from));
          reconnect = outcome === 'ok' && request.params.command.action === 'link.resume';
          break;
        }
        default: throw error(400, 'UNKNOWN_METHOD', `unknown method ${request.method}`);
      }
    } catch (caught) {
      if (caught.status === 503 && !['command', 'waiting.answer'].includes(request.method)) throw caught; // desktop down: the link retries
      outcome = 'error'; failure = { code: caught.code ?? 'ERROR', message: caught.message };
    }
    const response = makeResponse({ request, from: { node: this.self }, outcome, result, error: failure });
    this.state.responses[request.id] = { response, until: request.deadline + RPC_LIMITS.cacheMs };
    this.queueItem(from, response, responseTtlMs(request));
    return reconnect ? { reconnect: true } : {};
  }

  commandOutcome(record) {
    if (record.status === 'done') return record.result;
    return { outcome: 'unknown', error: { code: 'OUTCOME_UNKNOWN', message: 'the command started earlier but its result was not recorded; check the state before retrying' } };
  }

  // §11.4: the start is on disk before the action runs; a crash leaves it 'started', reported as unknown.
  async executeCommand(command, controllerId) {
    const record = this.state.commands[command.id];
    if (record) return this.commandOutcome(record);
    const base = { action: command.action, controller: controllerId, startedAt: new Date().toISOString(), expiresAt: command.expiresAt };
    this.state.commands[command.id] = { ...base, status: 'started' };
    if (await this.router.save() === false || this.router.store?.closed)
      throw error(503, 'STATE_NOT_DURABLE', 'Command start could not be saved. The action was not executed.');
    let result;
    try { result = { outcome: 'ok', result: await this.runAction(command) }; }
    catch (caught) { result = { outcome: 'error', error: { code: caught.code ?? 'ERROR', message: caught.message } }; }
    this.state.commands[command.id] = { ...base, status: 'done', finishedAt: new Date().toISOString(), result };
    this.audit({ event: 'command', id: command.id, action: command.action, controller: controllerId, target: command.target?.object ?? null, outcome: result.outcome, code: result.error?.code ?? null });
    this.router.save();
    return result;
  }

  async runAction(command) {
    const params = command.params ?? {};
    switch (command.action) {
      case 'message.archive': return this.ownerArchive(params.messageIds, params.reason ?? 'archived from a controller');
      case 'message.delete': {
        const removed = this.router.deleteMessages({ messageIds: params.messageIds, reason: params.reason ?? 'deleted from a controller', includeUnacknowledged: params.includeUnacknowledged === true, apply: true });
        return { deleted: removed.deleted, skipped: removed.skipped.slice(0, 50) };
      }
      case 'thread.protect': case 'thread.unprotect': return this.setProtected(command.target?.object, command.action === 'thread.protect');
      case 'exposure.update': {
        let value;
        try { value = validateExposure(params.exposure); } catch (caught) { throw error(400, 'BAD_EXPOSURE', caught.message); }
        // A controller that does not know restrictNodes must not lift the restriction by leaving it out.
        // An unreadable file shares nothing now, so replacing it keeps the restriction too.
        let restricted = true; try { restricted = this.exposure().restrictNodes === true; } catch {}
        if (value.restrictNodes === undefined && restricted) value = { ...value, restrictNodes: true };
        writeJson(path.join(this.relayDirectory, 'exposure.json'), value);
        return { rules: value.rules.length };
      }
      case 'link.pause': this.state.paused = true; return { paused: true };
      case 'link.resume': this.state.paused = false; return { paused: false };
      default: throw error(400, 'UNSUPPORTED_ACTION', `${command.action} is not available on this machine yet`);
    }
  }

  ownerArchive(ids, reason) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || typeof reason !== 'string' || reason.length > 512) throw error(400, 'BAD_PARAMS', 'messageIds must list 1-100 IDs and reason must be text up to 512 characters');
    const rows = [...new Set(ids)].map(id => {
      const row = this.router.state.messages[id];
      if (!row) throw error(404, 'MESSAGE_NOT_FOUND', `message ${id} not found`);
      if (!['completed', 'failed', 'interrupted', 'expired'].includes(this.router.state.jobs[id]?.status) || !['completed', 'replied', 'failed', 'interrupted', 'expired'].includes(row.status))
        throw error(409, 'NOT_TERMINAL', `message ${id} is still active or its outcome is unknown`);
      return row;
    });
    for (const row of rows) if (!row.archivedAt) { const mutable = this.router.mutable(row.id); mutable.archivedAt = new Date().toISOString(); mutable.archiveReason = reason; }
    return { archivedMessageIds: rows.map(row => row.id) };
  }

  setProtected(threadId, on) {
    if (typeof threadId !== 'string' || !threadId || threadId.length > 256) throw error(400, 'BAD_PARAMS', 'target.object must be a thread id');
    const file = path.join(this.router.directory, 'protected-threads.json');
    const current = readJson(file, null) ?? { threadIds: [] };
    const ids = new Set(Array.isArray(current.threadIds) ? current.threadIds : []);
    if (on) ids.add(threadId); else ids.delete(threadId);
    writeJson(file, { ...current, threadIds: [...ids] });
    return { threadId, protected: on };
  }

  audit(event) {
    try { fs.mkdirSync(this.relayDirectory, { recursive: true }); fs.appendFileSync(path.join(this.relayDirectory, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'); } catch {}
  }

  controllerName(id) { return this.state.status?.controllers?.find(entry => entry.controllerId === id)?.name; }

  // §12.1: what controllers see in this node's state slot. Protected chats show status only.
  // §11.5: peer level gets health and counts only; none gets nothing but the node name.
  // Chats that wait for their person (§12.1 waiting), for owner and watch controllers only. Listing
  // every app on each 30-second state check would be wasteful: the rows are kept for maxAgeMs.
  async refreshWaiting(maxAgeMs = 20000) {
    if (this.waiting && Date.now() - this.waiting.at < maxAgeMs) return this.waiting.rows;
    this.waitingLoad ??= (async () => {
      const rows = [], seen = new Set();
      await Promise.all(APPS.map(async app => {
        try {
          const listed = await this.router.backendRequest(app, '/v1/threads?limit=50&kind=all');
          for (const thread of [...(listed.pinnedThreads ?? []), ...(listed.threads ?? [])]) {
            const awaiting = thread?.awaiting, key = `${app}:${thread?.id}`;
            if (typeof thread?.id !== 'string' || (thread.hostId && thread.hostId !== 'local') || !AWAITING_KINDS.includes(awaiting?.kind) || seen.has(key)) continue;
            seen.add(key);
            rows.push({ app, threadId: thread.id, title: thread.title ?? null, kind: awaiting.kind, question: awaiting.question ?? null,
              options: Array.isArray(awaiting.options) ? awaiting.options : [], tool: awaiting.tool ?? null, detail: awaiting.title ?? null, prompt: awaiting.prompt ?? null,
              at: thread.updatedAt ?? null });
          }
        } catch {}
      }));
      this.waiting = { at: Date.now(), rows };
      return rows;
    })().finally(() => { this.waitingLoad = null; });
    return this.waitingLoad;
  }

  stateSummary({ level = 'owner', open = {} } = {}) {
    const node = { name: this.state.status?.self?.name ?? null, protocol: 2 };
    if (level === 'none') return { node, access: 'none' };
    const router = this.router, protectedIds = new Set(this.protectedIds()), limit = STATE_LIMITS.maxItems;
    const hidden = thread => thread && protectedIds.has(thread.threadId);
    const counts = {}, attention = [], since = Date.now() - STATE_LIMITS.attentionDays * 86400000;
    for (const message of Object.values(router.state.messages)) {
      if (message.archivedAt || !router.state.jobs[message.id]) continue;
      const stage = router.delivery(message).stage;
      counts[stage] = (counts[stage] ?? 0) + 1;
      // Only recent problems need a person; older ones, and ones checked here already, stay in the counts.
      if ((stage === 'unknown' || stage === 'failed') && !message.review && Date.parse(message.createdAt) >= since) attention.push({ id: message.id, kind: message.kind, stage, from: message.from, to: message.to, at: message.createdAt,
        error: hidden(message.from) || hidden(message.to) ? null : String(router.state.jobs[message.id]?.error ?? '').slice(0, STATE_LIMITS.maxErrorChars) || null });
    }
    attention.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const decisions = Object.values(router.state.decisions).filter(row => row.status === 'pending')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(row => ({ id: row.id, from: row.from, to: row.to, askedAt: row.createdAt,
        ...(hidden(row.to) || hidden(row.from) ? { protected: true } : { question: String(row.question).slice(0, STATE_LIMITS.maxQuestionChars), options: row.options, recommendation: row.recommendation ?? null }) }));
    const health = Object.fromEntries(Object.entries(router.state.health ?? {}).filter(([, row]) => row && typeof row === 'object').map(([app, row]) => [app, { ok: row.ok === true, checkedAt: row.checkedAt ?? null, code: row.code ?? null,
      ...(typeof open[app] === 'boolean' ? { running: open[app] } : {}) }]));
    const outgoing = Object.values(this.state.items).filter(item => ['pending', 'sealed'].includes(item.status)).length;
    const relay = { connected: this.state.status?.connected === true, pendingOut: outgoing, paused: this.state.paused === true };
    if (level !== 'owner' && level !== 'watch') return { node, access: level, health: { apps: health }, queue: { counts }, decisions: [], tasks: [], relay };
    const text = (value, max) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
    const waiting = (this.waiting?.rows ?? []).map(row => protectedIds.has(row.threadId)
      ? { app: row.app, threadId: row.threadId, kind: row.kind, protected: true, at: row.at }
      : { app: row.app, threadId: row.threadId, kind: row.kind, title: text(row.title, 120), question: text(row.question, STATE_LIMITS.maxQuestionChars),
        options: row.options.map(option => text(option, 80)).filter(Boolean).slice(0, 8), tool: text(row.tool, 80), detail: text(row.detail, 300), prompt: text(row.prompt, 80), at: row.at });
    // The slot envelope is at most 64 KiB (§6.3); halve the lists until the body fits well inside.
    let keep = limit, summary;
    do {
      summary = {
        node, access: level,
        health: { apps: health },
        queue: { counts, attention: attention.slice(0, keep), ...(attention.length > keep ? { truncated: true } : {}) },
        decisions: decisions.slice(0, keep), ...(decisions.length > keep ? { decisionsTruncated: true } : {}),
        waiting: waiting.slice(0, keep), ...(waiting.length > keep ? { waitingTruncated: true } : {}),
        tasks: [],
        relay,
      };
      keep = Math.floor(keep / 2);
    } while (keep > 0 && Buffer.byteLength(JSON.stringify(summary)) > STATE_LIMITS.maxBytes);
    return summary;
  }

  async acceptMessage(fromNode, fromName, inner) {
    const key = `${fromNode}:${inner.from.app}:${inner.from.threadId}:${inner.id}`;
    if (this.router.state.keys[key]) return;
    const reject = code => this.queueItem(fromNode, { kind: 'receipt', id: crypto.randomUUID(), from: { node: this.self }, ref: inner.id, stage: 'rejected', code, at: new Date().toISOString() }, RECEIPT_TTL_MS);
    const to = inner.to ?? {};
    const text = inner.body?.text;
    if (to.node !== this.self || !APPS.includes(to.app) || typeof to.threadId !== 'string' || !APPS.includes(inner.from.app) || typeof inner.from.threadId !== 'string') return reject('BAD_ADDRESS');
    if (typeof text !== 'string' || !text.trim() || text.length > 65536) return reject('BAD_MESSAGE');
    const peer = { nodeId: fromNode, name: fromName ?? this.nodeEntry(fromNode)?.name };
    // A slow or failing app must not hold the link up, nor leave the sender without a word: the
    // message is taken now, and checkRecipient() decides before anything reaches the chat.
    let timer;
    const checked = await Promise.race([this.recipientAccess(peer, to),
      new Promise(resolve => { timer = setTimeout(resolve, this.lookupWaitMs, { reason: 'no answer yet' }); })]).finally(() => clearTimeout(timer));
    if (this.router.state.keys[key]) return;
    if (checked.allowed === false) return reject('RECIPIENT_NOT_EXPOSED');
    const now = Date.now();
    const message = {
      id: crypto.randomUUID(), remoteId: inner.id, remoteOrigin: true, callerId: inner.body.callerId ?? null, explicitTtl: true, kind: 'message',
      from: { node: fromNode, app: inner.from.app, threadId: inner.from.threadId }, fromNodeName: peer.name ?? null,
      to: { app: to.app, threadId: to.threadId }, text, expectReply: inner.body.expectReply !== false, replyTo: null, decisionId: null,
      status: 'queued', createdAt: new Date(now).toISOString(),
      expiresAt: Math.min(Number.isSafeInteger(inner.body.expiresAt) ? inner.body.expiresAt : now + 3600000, now + RECEIPT_TTL_MS),
      taskVersion: inner.body.taskVersion ?? null, sourceTurnId: null, receipt: null, consumption: { status: 'unconfirmed', turnId: null }, protocolVersion: 2,
      lastReportedStage: 'accepted', ...(checked.allowed ? {} : { recipientUnchecked: true }),
    };
    const grant = ownerDelegation(this.router.delegationPath, message.from, inner.from.verified === true);
    if (grant) message.delegationGrant = grant;
    this.router.enqueue(message);
    this.router.state.keys[key] = { id: message.id, fingerprint: canonicalJson(inner) };
    this.receipt(message, 'accepted');
  }

  // Whether another machine may message this chat: true, false, or undefined with a reason when its
  // app did not say. Not exposed and nonexistent look the same to the sender (§10).
  async recipientAccess(peer, to) {
    let thread;
    try { thread = (await this.router.backendRequest(to.app, `/v1/threads/${encodeURIComponent(to.threadId)}`))?.thread; }
    catch (failure) {
      // Only the service's own answer that the chat is not there refuses the message. A busy or
      // failing service (a timeout, a 5xx, no answer) says nothing about sharing.
      return answeredMissing(failure) ? { allowed: false } : { reason: failure.message };
    }
    return { allowed: Boolean(thread) && !(thread.hostId && thread.hostId !== 'local') && !(to.app === 'codex' && thread.kind && thread.kind !== 'codex') &&
      exposed(this.exposure(), { peer, app: to.app, thread: { id: to.threadId, cwd: thread.cwd, projectId: thread.projectId }, action: 'message', protectedIds: this.protectedIds() }) };
  }

  // Before the first delivery of a message taken without that check. True lets it go out; otherwise
  // it stays queued until the app answers or the message expires, or it is refused.
  async checkRecipient(message, job) {
    const { allowed, reason } = await this.recipientAccess({ nodeId: message.from.node, name: message.fromNodeName ?? this.nodeEntry(message.from.node)?.name }, message.to);
    if (job.status !== 'queued') return false;
    if (allowed) { delete message.recipientUnchecked; delete job.lastError; delete job.lastErrorCode; this.router.save(); return true; }
    if (allowed === false) {
      delete message.recipientUnchecked;
      job.status = message.status = 'failed'; job.error = 'The chat is not shared with that machine, or does not exist'; job.lastErrorCode = 'RECIPIENT_NOT_EXPOSED';
      message.lastReportedStage = 'failed';
      this.receipt(message, 'rejected', { code: 'RECIPIENT_NOT_EXPOSED' });
    } else if (job.lastErrorCode !== 'RECIPIENT_UNAVAILABLE') {
      job.lastErrorCode = 'RECIPIENT_UNAVAILABLE'; job.lastError = `The ${message.to.app} service could not look up the chat: ${reason}`;
    } else return false;
    this.router.save();
    return false;
  }

  acceptReply(fromNode, inner) {
    const original = this.router.state.messages[inner.replyTo];
    if (!original || original.to.node !== fromNode || !sameThread(original.to, inner.from) || !sameThread(original.from, inner.to ?? {}) || original.from.node) return;
    if (original.replyMessageId || !original.expectReply) return;
    if (typeof inner.body?.text !== 'string' || !inner.body.text.trim()) return;
    const reply = this.router.prepareMessage({ from: { node: fromNode, app: inner.from.app, threadId: inner.from.threadId }, to: original.from, text: inner.body.text,
      replyTo: original.id, messageId: `reply:${original.id}`, expectReply: false, ...(original.taskVersion ? { taskVersion: original.taskVersion } : {}) }, 'reply');
    reply.fromNodeName = this.nodeEntry(fromNode)?.name ?? null;
    const grant = ownerDelegation(this.router.delegationPath, reply.from, inner.from.verified === true);
    if (grant) reply.delegationGrant = grant;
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
    // An unknown outcome may be settled later, when the recipient finds the message in its chat.
    const settled = job.status === 'unknown' && ['delivered', 'completed'].includes(inner.stage);
    const late = settled || job.status === 'expired' && job.relayExpired;
    if (TERMINAL.has(job.status) && !late) return;
    if (late) delete job.relayExpired;
    if (settled) delete job.error;
    const setStatus = status => { job.status = status; if (!message.replyMessageId && (message.status !== 'consumed' || TERMINAL.has(status))) message.status = status; };
    switch (inner.stage) {
      case 'accepted': case 'delivered':
        if (late || RANK[inner.stage] > (RANK[job.status] ?? -1)) setStatus(inner.stage);
        if (inner.stage === 'delivered') message.deliveredAt ??= at;
        break;
      case 'completed': message.deliveredAt ??= at; setStatus('completed'); break;
      case 'rejected': setStatus('failed'); job.error = `Recipient node refused the message (${inner.code})` + (inner.code === 'RECIPIENT_NOT_EXPOSED'
        ? `. ${this.nodeEntry(fromNode)?.name ?? fromNode} does not share chat ${message.to.threadId} with this machine for messages (it is protected, or sharing is restricted there), or the chat does not exist. Do not resend: its owner must first allow it on that machine.` : ''); job.lastErrorCode = inner.code; break;
      case 'unknown': case 'failed': case 'expired': case 'interrupted':
        setStatus(inner.stage); job.error = inner.error ?? `Remote delivery ${inner.stage}`; break;
    }
  }

  async answerQuery(fromNode, fromName, inner) {
    const body = inner.body ?? {};
    const peer = { nodeId: fromNode, name: fromName ?? this.nodeEntry(fromNode)?.name };
    const answer = result => this.queueItem(fromNode, { kind: 'query.result', id: crypto.randomUUID(), from: { node: this.self }, ref: inner.id, body: result }, QUERY_TTL_MS);
    if (body.what === 'thread') return answer(await this.readForPeer(peer, this.exposure(), this.protectedIds(), body));
    if (body.what !== 'threads') return;
    answer(await this.listThreads(peer, body));
  }

  // Nodes see what this machine shares (§10). Owner controllers see every local chat, but protected ones without titles.
  async listThreads(peer, body, { controller = false } = {}) {
    const config = this.exposure(), protectedIds = this.protectedIds();
    const apps = APPS.includes(body.app) ? [body.app] : APPS;
    const query = new URLSearchParams({ limit: String(Math.min(Number(body.limit) || 50, 50)), ...(typeof body.q === 'string' ? { q: body.q } : {}) });
    // Side by side: one slow app must not hold back the others past the asker's wait.
    const results = await Promise.all(apps.map(async app => {
      if (!controller && !mayShare(config, { peer, app, action: 'list' })) return null;
      try {
        const listed = await this.router.backendRequest(app, `/v1/threads?${query}`);
        const threads = [...(listed.pinnedThreads ?? []), ...(listed.threads ?? [])]
          .filter(thread => (!thread.hostId || thread.hostId === 'local') && (controller || exposed(config, { peer, app, thread: { id: thread.id, cwd: thread.cwd, projectId: thread.projectId }, action: 'list', protectedIds })))
          // A controller learns that a chat waits for its person and of which kind, never the question itself.
          .map(({ id, title, status, updatedAt, awaiting }) => ({ id, title: controller && protectedIds.includes(id) ? null : title ?? null, ...(controller && protectedIds.includes(id) ? { protected: true } : {}),
            status: typeof status === 'object' ? status?.type : status ?? null, updatedAt: updatedAt ?? null,
            ...(controller && AWAITING_KINDS.includes(awaiting?.kind) ? { awaiting: awaiting.kind } : {}) }));
        return { app, threads };
      } catch (failure) { return { app, error: failure.code ?? 'UNAVAILABLE' }; }
    }));
    return { results: results.filter(Boolean) };
  }

  // Not exposed and nonexistent give the same answer (§10).
  // Controllers are not limited by exposure, but never read a protected chat's content (§10).
  async readForPeer(peer, config, protectedIds, { app, threadId, turnLimit }, { controller = false } = {}) {
    const hidden = { error: 'THREAD_NOT_EXPOSED' };
    if (!APPS.includes(app) || typeof threadId !== 'string' || !threadId) return hidden;
    if (controller && protectedIds.includes(threadId)) return { error: 'THREAD_PROTECTED' };
    if (!controller && !mayShare(config, { peer, app, action: 'read' })) return hidden;
    let snapshot;
    try { snapshot = await this.router.backendRequest(app, `/v1/threads/${encodeURIComponent(threadId)}`); }
    catch (failure) { return answeredMissing(failure) ? hidden : { error: 'APP_UNAVAILABLE' }; }
    const thread = snapshot?.thread;
    if (!thread || (thread.hostId && thread.hostId !== 'local') ||
        (!controller && !exposed(config, { peer, app, thread: { id: threadId, cwd: thread.cwd, projectId: thread.projectId }, action: 'read', protectedIds }))) return hidden;
    const bounded = boundedTurns(snapshot.turns, { turnLimit });
    return {
      thread: { id: threadId, app, title: thread.title ?? null, status: typeof thread.status === 'object' ? thread.status?.type ?? null : thread.status ?? null, archived: thread.archived === true },
      ...bounded, hasMore: snapshot.hasMore === true || bounded.availableTurns > bounded.returnedTurns,
    };
  }

  // The responder stamped `at` somewhere between our send and our receipt: take the midpoint, as NTP does.
  // The error is at most half the round trip, so slow round trips are dropped and tighter samples win.
  noteClock(from, inner) {
    const sent = this.sentAt.get(inner.ref);
    this.sentAt.delete(inner.ref);
    if (sent === undefined || !Number.isSafeInteger(inner.at)) return;
    const now = Date.now(), rttMs = now - sent;
    if (rttMs < 0 || rttMs > CLOCK_MAX_RTT_MS) return;
    const previous = this.state.clock[from];
    if (Number.isSafeInteger(previous?.rttMs) && previous.rttMs < rttMs && now - Date.parse(previous.at) < CLOCK_KEEP_MS) return;
    this.state.clock[from] = { offsetMs: Math.round(inner.at - (sent + now) / 2), rttMs, at: new Date(now).toISOString() };
  }

  async ask(node, body, timeoutMs = this.queryTimeoutMs ?? 30000) {
    const nodeId = this.resolveNode(node);
    if (!nodeId) throw error(400, 'LOCAL_NODE', 'This is the local node; omit node for local threads');
    const id = crypto.randomUUID();
    // Protocol 2 peers get a request (§8.5); others keep the protocol 1 query.
    const rpc = (this.nodeEntry(nodeId)?.features ?? []).includes('rpc');
    const answer = new Promise(resolve => {
      this.waiters.set(id, resolve);
      setTimeout(() => { this.sentAt.delete(id); if (this.waiters.delete(id)) resolve(null); }, timeoutMs).unref?.();
    });
    if (rpc) {
      const { what, ...params } = body;
      const method = { thread: 'thread.read', state: 'state.get', waiting: 'waiting.read', answer: 'waiting.answer' }[what] ?? 'threads.list';
      const sentAt = Date.now();
      this.sentAt.set(id, sentAt);
      this.queueItem(nodeId, makeRequest({ id, from: { node: this.self }, to: { node: nodeId }, method, params, deadline: sentAt + timeoutMs, sentAt }), timeoutMs);
    } else this.queueItem(nodeId, { kind: 'query', id, from: { node: this.self }, body }, QUERY_TTL_MS);
    this.router.save();
    const reply = await answer;
    if (!rpc || !reply) return { nodeId, body: reply };
    if (reply.outcome === 'ok') return { nodeId, body: reply.result };
    return { nodeId, body: { error: reply.error?.code ?? 'REMOTE_ERROR', message: reply.error?.message ?? null } };
  }
  // MCP: bridge_list_threads({node}).
  async queryThreads({ node, app, q, limit }) {
    const { nodeId, body } = await this.ask(node, { what: 'threads', app, q, limit });
    if (!body) return { node: nodeId, pending: true, code: 'NODE_NO_ANSWER', error: 'The node did not answer in time (offline, slow, or its clock is far off).' };
    if (body.error) return { node: nodeId, code: body.error, error: body.message ?? body.error };
    return { node: nodeId, results: body.results };
  }
  // MCP: bridge_read_thread({toNode}).
  async readThread({ node, app, threadId, turnLimit }) {
    if (!APPS.includes(app) || typeof threadId !== 'string' || !threadId) throw error(400, 'BAD_ADDRESS', 'app and threadId are required');
    const { nodeId, body } = await this.ask(node, { what: 'thread', app, threadId, turnLimit }, this.queryTimeoutMs ?? 55000);
    if (!body) throw error(504, 'NODE_NO_ANSWER', 'The node did not answer in time (offline or slow); nothing was read.');
    if (body.error) throw error(body.error === 'THREAD_NOT_EXPOSED' ? 404 : 502, body.error, body.error === 'THREAD_NOT_EXPOSED'
      ? `Thread ${threadId} on ${node} is not exposed to this machine for reading (or does not exist).` : `The node could not read the thread (${body.message ?? body.error}).`);
    return { node: nodeId, ...body };
  }

  nodes() {
    const status = this.state.status;
    if (!status) return { configured: false, nodes: [] };
    return { configured: true, connected: status.connected, self: status.self, meshId: status.meshId, rosterVersion: status.rosterVersion, updatedAt: status.at,
      nodes: status.nodes.filter(node => node.nodeId !== status.self.nodeId).map(node => {
        // From that node's tightest recent response, within a day; positive means its clock is ahead,
        // and the true offset lies within half of clockRttMs either way.
        const clock = this.state.clock?.[node.nodeId];
        const apps = this.state.peerApps?.[node.nodeId];
        return { ...node, ...(apps ? { apps: apps.apps, appsSeenAt: apps.at } : {}),
          ...(clock && Date.now() - Date.parse(clock.at) < 24 * 3600 * 1000 ? { clockOffsetMs: clock.offsetMs, ...(Number.isSafeInteger(clock.rttMs) ? { clockRttMs: clock.rttMs } : {}), clockSeenAt: clock.at } : {}) };
      }) };
  }

  expireItems() {
    const now = Date.now();
    let changed = false;
    for (const item of Object.values(this.state.items)) {
      if (item.status !== 'pending' || item.expiresAt > now) continue;
      delete this.state.items[item.id];
      changed = true;
      const job = this.router.state.jobs[item.id], message = this.router.state.messages[item.id];
      if (job?.relay && job.status === 'queued') { job.status = message.status = 'expired'; job.error = 'Message TTL elapsed before it reached the relay'; }
    }
    if (changed) this.router.save();
  }

  // Runs on every router tick.
  // Asks each online protocol 2 machine which apps it runs, at most every APPS_REFRESH_MS. Peer level:
  // the answer holds app names and health only, never threads.
  refreshPeerApps(now = Date.now()) {
    for (const node of this.state.status?.nodes ?? []) {
      if (!node.online || node.nodeId === this.self || !(node.features ?? []).includes('rpc')) continue;
      if (now - (this.appsAskedAt.get(node.nodeId) ?? 0) < APPS_REFRESH_MS) continue;
      this.appsAskedAt.set(node.nodeId, now);
      this.ask(node.nodeId, { what: 'state' }).then(({ body }) => {
        const apps = body?.health?.apps;
        if (!apps || typeof apps !== 'object') return;
        this.state.peerApps[node.nodeId] = { apps: Object.fromEntries(Object.entries(apps).map(([app, row]) => [app, { ok: row?.ok === true, ...(typeof row?.running === 'boolean' ? { running: row.running } : {}) }])), at: new Date().toISOString() };
        this.router.save();
      }).catch(() => {});
    }
  }
  tick() {
    const now = Date.now();
    try { this.refreshPeerApps(now); } catch {}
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
    for (const [id, row] of Object.entries(this.state.responses)) if (row.until < now) { delete this.state.responses[id]; changed = true; }
    for (const [id, row] of Object.entries(this.state.commands)) if (row.status === 'done' && (row.expiresAt ?? 0) + RPC_LIMITS.cacheMs < now) { delete this.state.commands[id]; changed = true; }
    if (changed) this.router.save();
  }
}
