import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { destination, publish, verifyParent } from './gemini-artifacts.mjs';
import { peerTools } from '../../mcp/peer-catalog.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const transitions = {
  queued: ['preparing','cancelled'], preparing: ['submitting','failed','queued'],
  submitting: ['submitted','unknown'], submitted: ['downloading','completed','unknown'],
  downloading: ['verifying','unknown','failed'], verifying: ['completed','failed','unknown']
};
const safeCodes = new Set(['render_busy','render_unavailable','attachment_required','busy_or_draft','ui_changed','gemini_unavailable','build_unsupported',
  'conversation_mismatch','media_tools_missing','download_failed','artifact_invalid','quota_or_auth','worker_lost','invalid_output','unsupported_format']);
export function reject(code, status = 400, dispatchNotStarted = true) {
  throw Object.assign(Error(code), { code, status, dispatchNotStarted, dispatchStage: dispatchNotStarted ? 'notStarted' : 'unknown' });
}
export function validate(name, args) {
  const spec = peerTools.find(t => t.name === name && name.startsWith('gemini_'))?.inputSchema;
  if (!spec || !args || typeof args !== 'object' || Array.isArray(args) ||
      spec.required.some(k => !Object.hasOwn(args,k))) reject('invalid_argument');
  for (const [k,v] of Object.entries(args)) {
    const field = spec.properties[k];
    if (!Object.hasOwn(spec.properties,k) || typeof v !== 'string' || !v.trim() ||
        v.length > field.maxLength || (field.enum && !field.enum.includes(v)) ||
        /[\x00-\x1f\u2028\u2029]/.test(v)) reject('invalid_argument');
  }
}
function view(j, read = false) {
  const { jobId, conversationId, turn, parentJobId, kind, format, promptLength, state, code,
    dispatchNotStarted, artifact, createdAt, updatedAt } = j;
  return { jobId, conversationId, turn, parentJobId, kind, format, promptLength, state, code,
    dispatchNotStarted, artifact, createdAt, updatedAt, ...(read ? { answer: j.answer } : {}) };
}

export class GeminiQueue {
  constructor({ directory, root, adapter, mp4 = false }) {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    fs.mkdirSync(directory, { recursive: true });
    // Independent SQLite file holds a process-lifetime OS lock. A dead owner
    // releases it even if it never got to run a shutdown handler.
    this.lock = new DatabaseSync(path.join(directory,'owner.sqlite'));
    try {
      this.lock.exec('BEGIN EXCLUSIVE');
      this.db = new DatabaseSync(path.join(directory,'jobs.sqlite'));
      this.db.exec('PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, digest TEXT UNIQUE, data TEXT NOT NULL)');
      this.root = destination(root);
      this.adapter = adapter;
      this.mp4 = mp4;
      this.jobs = this.db.prepare('SELECT data FROM jobs ORDER BY rowid').all().map(r => JSON.parse(r.data));
      for (const j of this.jobs) {
        if (j.state === 'preparing') this.move(j,'queued');
        if (['submitting','downloading','verifying'].includes(j.state)) this.move(j,'unknown',{code:'worker_lost'});
      }
    } catch (e) {
      this.db?.close();
      this.lock.close();
      throw e;
    }
  }

  move(j, state, patch = {}) {
    if (!transitions[j.state]?.includes(state)) throw Error('illegal_transition');
    const next = { ...j, ...patch, state, updatedAt: Date.now() };
    if (state === 'submitting') next.dispatchNotStarted = false;
    if (!transitions[state]) delete next.prompt;
    this.db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(next),j.jobId);
    Object.assign(j,next);
    if (!transitions[state]) delete j.prompt;
  }

  async call(name, args = {}) {
    validate(name,args);
    if (name === 'gemini_status') {
      return { enabled:true, mp4:this.mp4, formats:this.mp4 ? ["text","original","mp3","mp4"] : ["text","original","mp3"], ...(await this.adapter.status()),
        queued:this.jobs.filter(j => j.state === 'queued').length,
        running:this.jobs.filter(j => transitions[j.state] && j.state !== 'queued').length,
        lastError:this.jobs.findLast(j => j.code)?.code };
    }
    if (name === 'gemini_conversations') {
      return { conversations:[...new Map(this.jobs.map(j => [j.conversationId,view(j)])).values()] };
    }
    if (name === 'gemini_read') {
      const turns = this.jobs.filter(j => j.conversationId === args.conversationId);
      if (!turns.length) reject('conversation_missing',404);
      return { turns:turns.map(j => view(j,true)) };
    }
    if (name === 'gemini_generate') return this.enqueue(args);
    const job = this.jobs.find(j => j.jobId === args.jobId);
    if (!job) reject('job_missing',404);
    if (name === 'gemini_cancel') {
      if (job.state !== 'queued') reject('not_queued',409,job.dispatchNotStarted);
      this.move(job,'cancelled');
    }
    return view(job);
  }

  enqueue(args) {
    const { kind, prompt, idempotencyKey, conversationId, parentJobId, outputDir = '' } = args;
    const format = args.format ?? ({text:'text',image:'original',music:'mp3'})[kind];
    const digest = hash(idempotencyKey);
    const request = hash([kind,prompt,format,conversationId,parentJobId,outputDir]);
    const old = this.jobs.find(j => j.digest === digest);
    if (old) {
      if (old.request !== request) reject('idempotency_conflict',409);
      return view(old);
    }
    if (!(kind === 'text' && format === 'text' || kind === 'image' && format === 'original' ||
      kind === 'music' && (format === 'mp3' || format === 'mp4' && this.mp4))) reject('unsupported_format');
    let parent;
    if (parentJobId || conversationId) {
      const id = conversationId ?? this.jobs.find(j => j.jobId === parentJobId)?.conversationId;
      const turns = this.jobs.filter(j => j.conversationId === id && !(j.dispatchNotStarted && !transitions[j.state]));
      parent = turns.at(-1);
      if (parent?.state !== 'completed' || parent.kind !== kind || (parentJobId && parent.jobId !== parentJobId))
        reject('invalid_parent',409);
      if (parent.artifact && !fs.existsSync(parent.artifact.path)) reject('artifact_missing',409);
    }
    let directory;
    try { directory = destination(this.root,outputDir); } catch { reject('invalid_output'); }
    const j = { jobId:randomUUID(), digest, request, kind, format, prompt:prompt.trim(), promptLength:prompt.trim().length,
      directory, outputDir, conversationId:parent?.conversationId ?? randomUUID(), parentJobId:parent?.jobId,
      remote:parent?.remote, turn:(parent?.turn ?? 0)+1, state:'queued', dispatchNotStarted:true, createdAt:Date.now() };
    this.db.prepare('INSERT INTO jobs VALUES(?,?,?)').run(j.jobId,digest,JSON.stringify(j));
    this.jobs.push(j);
    this.start();
    return view(j);
  }

  start() {
    if (!this.running && !this.closed) {
      this.running = Promise.resolve().then(() => this.drain()).catch(() => {
        this.fault = true;
      }).finally(() => { this.running = null; });
    }
  }

  async drain() {
    while (!this.closed) {
      const j = this.jobs.find(row => row.state === 'submitted') ?? this.jobs.find(row => row.state === 'queued');
      if (!j) return;
      try {
        if (j.state === 'queued') {
          this.move(j,'preparing');
          if (destination(this.root,j.outputDir) !== j.directory) reject('invalid_output');
          if (j.format === 'mp4' && !this.mp4) reject('unsupported_format');
          if (j.parentJobId) {
            const parent = this.jobs.find(row => row.jobId === j.parentJobId);
            if (parent?.state !== 'completed' || parent.remote !== j.remote) reject('conversation_mismatch');
            if (parent.artifact) await verifyParent(parent.artifact).catch(() => reject('artifact_invalid'));
          }
          await this.adapter.prepare(j);
          this.move(j,'submitting');
          const remote = await this.adapter.submit(j);
          if (!remote || j.remote && remote !== j.remote) reject('conversation_mismatch');
          this.move(j,'submitted',{remote});
        }
        const result = await this.adapter.wait(j);
        if (result.remote !== j.remote || result.turn !== j.turn) reject('conversation_mismatch');
        let artifact;
        if (j.kind !== 'text') {
          if (j.format === 'mp4' && !this.mp4) reject('unsupported_format');
          this.move(j,'downloading');
          if (destination(this.root,j.outputDir) !== j.directory) reject('invalid_output');
          const file = path.join(j.directory,j.jobId + '.part');
          if (fs.existsSync(file)) reject('download_failed');
          await this.adapter.download(j,file);
          this.move(j,'verifying');
          artifact = await publish(file,j);
        } else if (!result.answer) reject('ui_changed');
        this.move(j,'completed',{artifact,answer:result.answer});
      } catch (error) {
        const certain = j.state === 'preparing' || j.state === 'verifying' ||
          (j.state === 'downloading' && error.code === 'download_failed');
        const code = safeCodes.has(error.code) ? error.code : certain ? 'gemini_unavailable' : 'submission_unknown';
        this.move(j,certain ? 'failed' : 'unknown',{code});
      } finally {
        await this.adapter.release?.();
      }
    }
  }

  async close() {
    this.closed = true;
    this.adapter.stop?.();
    await this.running;
    this.db.close();
    this.lock.close();
  }
}
