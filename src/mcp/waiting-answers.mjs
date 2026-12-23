// Answering chats that wait for their person (docs/multi-node-relay.md §11.7), here or on another
// machine. This side only carries the owner's answer: the adapter that holds the chat re-reads
// the request and checks the passkey. Deliberately absent from the MCP tool catalog.
import fs from 'node:fs';
import path from 'node:path';
import answerLib from '../core/answer-gate.cjs';

const APPS = ['codex', 'claude', 'deepseek', 'antigravity'];
const REMOTE_MAX_BYTES = 100 * 1024; // what is left of one 256 KiB envelope after encryption and base64
const error = (status, code, message) => Object.assign(new Error(message), { status, code, dispatchNotStarted: true });

// Whole requests only: a shortened one could not be confirmed, because part of it was not shown.
export function boundRequests(requests, maxBytes = REMOTE_MAX_BYTES) {
  let used = 0;
  return requests.map(request => {
    const size = Buffer.byteLength(JSON.stringify(request));
    if (used + size <= maxBytes) { used += size; return request; }
    return { requestId: request.requestId, digest: request.digest, kind: request.kind, title: String(request.title ?? '').slice(0, 300) || null, detail: null, questions: [], answerable: false, reason: 'too_long', proof: request.proof };
  });
}

export class WaitingAnswers {
  constructor({ router, remote, directory }) {
    Object.assign(this, { router, remote, directory });
    this.approversFile = path.join(directory, 'approvers.json');
  }
  check({ app, threadId }) {
    if (!APPS.includes(app) || typeof threadId !== 'string' || !threadId || threadId.length > 256) throw error(400, 'BAD_ADDRESS', 'app and threadId are required');
  }
  audit(entry) {
    try { fs.mkdirSync(this.directory, { recursive: true }); fs.appendFileSync(path.join(this.directory, 'audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n'); } catch {}
  }
  local({ app, threadId }) { return this.router.backendRequest(app, `/v1/threads/${encodeURIComponent(threadId)}/waiting`); }
  async submit({ app, threadId, requestId, digest, answer, proof }, from) {
    const entry = { event: 'answer', app, threadId, requestId, from: from ?? 'this machine', decision: answer?.decision ?? 'answered' };
    try {
      const result = await answerLib.submitted(this.router.backendRequest(app, `/v1/threads/${encodeURIComponent(threadId)}/waiting`, 'POST', { requestId, digest, answer, proof, requireProof: from !== undefined }));
      this.audit({ ...entry, outcome: 'ok' });
      return result;
    } catch (failure) { this.audit({ ...entry, outcome: failure.code ?? 'error' }); throw failure; }
    finally { this.remote.waiting = null; }
  }
  // ---- the console's side ----
  async read(body) {
    this.check(body);
    return body.node ? this.remoteCall(body.node, { what: 'waiting', app: body.app, threadId: body.threadId }) : this.local(body);
  }
  async answer(body) {
    this.check(body);
    const { app, threadId, requestId, digest, answer, proof } = body;
    if (!body.node) return this.submit(body);
    return this.remoteCall(body.node, { what: 'answer', app, threadId, requestId, digest, answer, proof }, true);
  }
  offer({ node, approver }) { return this.remoteCall(node, { what: 'approver', approver: answerLib.checkApprover(approver) }); }
  async remoteCall(node, body, writes = false) {
    const nodeId = this.remote.resolveNode(node);
    if (nodeId && !(this.remote.nodeEntry(nodeId)?.features ?? []).includes('answer')) throw error(501, 'NODE_TOO_OLD', 'That machine is offline or its bridge cannot answer waiting chats yet; update it first');
    const { body: result } = await this.remote.ask(node, body);
    if (!result) throw Object.assign(error(504, writes ? 'ANSWER_UNKNOWN' : 'NODE_NO_ANSWER', writes ? 'That machine did not report back in time; look at the chat before answering again' : 'That machine did not answer in time'), writes ? { dispatchNotStarted: false } : {});
    if (result.error) throw Object.assign(error(409, result.error, result.message ?? result.error), result.error === 'ANSWER_UNKNOWN' ? { dispatchNotStarted: false } : {});
    return result;
  }
  // ---- requests from another machine ----
  async handle(method, peer, params) {
    if (method === 'approver.offer') return this.receiveOffer(peer, params.approver);
    this.check(params);
    const readable = await this.remote.readForPeer(peer, this.remote.exposure(), this.remote.protectedIds(), { app: params.app, threadId: params.threadId, turnLimit: 1 });
    if (readable.error) throw error(404, readable.error, 'This chat is not shared with that machine');
    if (method === 'waiting.read') return { requests: boundRequests((await this.local(params)).requests) };
    return this.submit(params, peer.nodeId);
  }
  // Another machine's console asks to be trusted. It stays an offer until the owner confirms here.
  receiveOffer(peer, approver) {
    answerLib.checkApprover(approver);
    const known = answerLib.loadApprovers(this.approversFile).find(item => item.credentialId === approver.credentialId);
    if (known?.publicKey === approver.publicKey) return { status: 'trusted' };
    if (known) throw error(409, 'BAD_APPROVER', 'That passkey id is already registered with another key');
    const { id, name, rpId, origins, credentialId, publicKey, alg } = approver;
    this.remote.state.approverOffers ??= {};
    this.remote.state.approverOffers[peer.nodeId] = { nodeId: peer.nodeId, nodeName: peer.name ?? null, at: new Date().toISOString(), approver: { id, name, rpId, origins, credentialId, publicKey, alg } };
    this.router.save();
    return { status: 'pending' };
  }
  offers() { return { offers: Object.values(this.remote.state.approverOffers ?? {}) }; }
  settleOffer({ nodeId, credentialId }) {
    const offer = this.remote.state.approverOffers?.[nodeId];
    if (!offer || offer.approver.credentialId !== credentialId) throw error(404, 'OFFER_GONE', 'That offer is no longer there');
    delete this.remote.state.approverOffers[nodeId]; this.router.save();
    return { settled: true };
  }
}
