import { performance } from 'node:perf_hooks';
import { writeText, writeTextAsync } from '../lib/json-storage.mjs';
import { prepareSnapshot, publishSnapshot, removeBase } from './router-persistence.mjs';
export { loadRouterState } from './router-persistence.mjs';

// Persists the router state without stopping the event loop.
//
// - save() only marks the state dirty. One write runs at a time; every change made
//   while it runs is written by the next one, so a burst of saves costs one write.
// - whenDurable() resolves true once every change made before the call is on disk,
//   or false when that write failed (the state stays in memory and is retried).
//   Callers that must not act before their change survives a crash (native dispatch,
//   HTTP acceptance) wait for it; background bookkeeping does not.
// - The file is staged, flushed and renamed atomically, exactly like writeJson. A
//   rename refused by a reader, Defender or the indexer waits asynchronously.
// - Finished local messages older than COLD_AFTER_MS are deep-frozen with their job.
//   Their JSON text is cached, so a save only serializes the messages that can still
//   change. Code that changes such a message must first call thaw(id); a write to a
//   frozen record throws instead of being lost silently.
export const COLD_AFTER_MS = 24 * 3600 * 1000;
const COLD_JOB = new Set(['completed', 'failed', 'interrupted', 'expired']);
const COLD_MESSAGE = new Set(['completed', 'replied', 'consumed', 'delivered', 'failed', 'interrupted', 'expired']);

// writeFile awaits each iterable chunk before asking for the next one. Reuse
// that scratch space only inside one write, never across overlapping saves.
function* encodeSnapshot(parts) {
  const block = Buffer.allocUnsafe(256 * 1024);
  let used = 0;
  for (const part of parts) {
    const text = typeof part === 'string' ? part : JSON.stringify(part);
    const bytes = Buffer.byteLength(text);
    if (used && used + bytes > block.length) {
      yield block.subarray(0, used);
      used = 0;
    }
    if (bytes > block.length) yield Buffer.from(text);
    else used += block.write(text, used);
  }
  if (used) yield block.subarray(0, used);
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

export class RouterStateStore {
  constructor({ file, state, log = message => console.error(message), retryMs = 2000, coalesceMs = 0, replace = {}, now = Date.now,
    incremental = false, previousBase } = {}) {
    Object.assign(this, { file, state, log, retryMs, coalesceMs, replace, now, incremental });
    this.baseFile = previousBase;
    this.base = null;
    this.checkpointGeneration = 0;
    this.generation = 0; this.durableGeneration = 0;
    this.waiters = []; this.timer = null; this.writing = null; this.closed = false;
    this.failure = null; this.cache = new WeakMap(); this.lastSerializeMs = 0;
  }

  save() {
    if (this.closed) return Promise.resolve(false);
    this.generation++;
    this.schedule(this.failure ? this.retryMs : this.coalesceMs);
    return this.whenDurable();
  }

  // Like save(), this waits for the requested generation, including when an
  // older write is already running. A failed checkpoint is retried as one.
  checkpoint() {
    this.checkpointGeneration = this.generation + 1;
    return this.save();
  }

  whenDurable(generation = this.generation) {
    if (this.durableGeneration >= generation) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise(resolve => this.waiters.push({ generation, resolve }));
  }

  get pending() { return this.generation > this.durableGeneration; }

  schedule(delayMs) {
    if (this.closed || this.writing || this.timer) return;
    // Not unref'd: a pending change keeps the process alive until it is written.
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delayMs);
  }

  settle(generation, durable) {
    const waiting = this.waiters.filter(waiter => waiter.generation <= generation);
    this.waiters = this.waiters.filter(waiter => waiter.generation > generation);
    for (const waiter of waiting) waiter.resolve(durable);
  }

  async flush() {
    if (this.closed || this.writing || !this.pending) return;
    const generation = this.generation;
    let failed = false;
    this.writing = (async () => {
      const started = performance.now();
      const useDelta = this.incremental === true || (this.incremental === 'auto' &&
        (this.baseFile || Object.keys(this.state.messages).length >= 512 || Object.keys(this.state.keys).length >= 512));
      const rebase = this.checkpointGeneration > this.durableGeneration;
      const snapshot = useDelta ? prepareSnapshot(this.state, rebase ? null : this.base) : null;
      const chunks = snapshot ? null : this.serializeChunks();
      this.lastSerializeMs = performance.now() - started;
      // A newer copy written synchronously by close() wins; this one is discarded.
      const options = { ...this.replace, proceed: () => !this.closed };
      const published = snapshot
        ? await publishSnapshot(this.file, snapshot, options, encodeSnapshot)
        : await writeTextAsync(this.file, encodeSnapshot(chunks), options);
      if (!published || this.closed) return;
      const old = this.baseFile;
      this.base = snapshot?.base;
      this.baseFile = this.base?.file;
      if (old && old !== this.baseFile) removeBase(old);
      this.durableGeneration = Math.max(this.durableGeneration, generation);
      if (this.failure) { this.log(`router state saved after ${this.failure.count} failed attempt(s)`); this.failure = null; }
      this.settle(generation, true);
    })();
    try { await this.writing; }
    catch (error) {
      failed = true;
      this.failure = { code: error.code ?? 'SAVE_FAILED', count: (this.failure?.count ?? 0) + 1, at: new Date().toISOString() };
      this.log(`router state save failed (${this.failure.code}, attempt ${this.failure.count}); retrying`);
      this.settle(generation, false);
    } finally { this.writing = null; }
    // Keep serialization to at most about half of the main thread's time.
    if (this.pending) this.schedule(failed ? this.retryMs : Math.max(this.coalesceMs, Math.min(1000, this.lastSerializeMs)));
  }

  // Shutdown: write whatever is still pending synchronously, so a stop never
  // loses a change. A write still in flight is abandoned before its rename.
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer); this.timer = null;
    if (this.pending || this.writing || this.baseFile) {
      try {
        writeText(this.file, encodeSnapshot(this.serializeChunks(true)), this.replace);
        this.durableGeneration = this.generation;
        removeBase(this.baseFile);
        this.base = this.baseFile = null;
      }
      catch (error) { this.log(`router state save failed at shutdown (${error.code ?? 'SAVE_FAILED'})`); }
    }
    this.settle(Infinity, this.durableGeneration >= this.generation);
  }

  // Snapshot every mutable row before yielding to I/O. Keep complete JSON
  // strings as separate pieces so cached rows never need to be concatenated
  // and a UTF-16 surrogate pair is never split across two encodings.
  serializeChunks(streamFrozen = false) {
    const chunks = ['{'];
    let comma = '';
    for (const [key, value] of Object.entries(this.state)) {
      if (['messages', 'jobs', 'keys'].includes(key) && value && typeof value === 'object' && !Array.isArray(value)) {
        chunks.push(comma + JSON.stringify(key) + ':{');
        let separator = '';
        for (const id of Object.keys(value)) {
          const row = value[id];
          const frozen = row && typeof row === 'object' && Object.isFrozen(row);
          let text = frozen ? (streamFrozen ? row : this.cache.get(row)) : undefined;
          if (text === undefined) {
            text = JSON.stringify(row);
            if (text === undefined) continue;
            if (frozen) this.cache.set(row, text);
          }
          chunks.push(separator + JSON.stringify(id) + ':', text);
          separator = ',';
        }
        chunks.push('}');
      } else {
        const text = JSON.stringify(value);
        if (text === undefined) continue;
        chunks.push(comma + JSON.stringify(key) + ':', text);
      }
      comma = ',';
    }
    chunks.push('}\n');
    return chunks;
  }

  // Single-string representation for diagnostics and byte parity checks.
  serialize() { return this.serializeChunks().join(''); }

  // Remote and relayed messages keep changing through relay receipts, and a message
  // that still expects a reply or turn evidence can change too; they stay mutable.
  coolable(message, job, cutoff) {
    return !!job && COLD_JOB.has(job.status) && !job.needsLookup && !job.relay &&
      COLD_MESSAGE.has(message.status) && Date.parse(message.createdAt) < cutoff &&
      !message.remoteOrigin && !message.from?.node && !message.to?.node &&
      !(message.expectReply && !message.replyMessageId) && !message.pendingTurnChecks?.length;
  }

  coolDown() {
    const cutoff = this.now() - COLD_AFTER_MS, { messages, jobs } = this.state;
    let frozen = 0;
    for (const message of Object.values(messages)) {
      if (Object.isFrozen(message)) continue;
      const job = jobs[message.id];
      if (!this.coolable(message, job, cutoff)) continue;
      deepFreeze(message); deepFreeze(job); frozen++;
    }
    // A cold idempotency record repeats much of its message. It is never
    // patched in place: deletion replaces the entry with a new tombstone.
    // Reuse its serialized form under the same immutability rule.
    for (const entry of Object.values(this.state.keys ?? {})) {
      if (entry && messages[entry.id] && Object.isFrozen(messages[entry.id])) deepFreeze(entry);
    }
    return frozen;
  }

  // Returns a mutable copy of a frozen message and its job, stored in their place.
  thaw(id) {
    const { messages, jobs } = this.state;
    if (messages[id] && Object.isFrozen(messages[id])) messages[id] = structuredClone(messages[id]);
    if (jobs[id] && Object.isFrozen(jobs[id])) jobs[id] = structuredClone(jobs[id]);
    return messages[id];
  }
}
