import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const active = new Set(['preparing','submitting','submitted','downloading']);
const validId = /^[a-z0-9][a-z0-9_-]{7,63}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function alive(pid) {
  try { process.kill(pid,0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}

// One queue for all stdio processes under the same Windows account.
// Only the owner of the active row can write its next state.
export function openQueue(root, run, finish, isAlive=alive) {
  mkdirSync(join(root,'jobs'),{recursive:true});
  const db=new DatabaseSync(join(root,'media.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS jobs (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE, kind TEXT, format TEXT,
      hash TEXT, prompt TEXT, owner INTEGER, state TEXT, record TEXT
    );`);
  const lookup=db.prepare('SELECT * FROM jobs WHERE id=?');
  const current=db.prepare('SELECT * FROM jobs WHERE owner IS NOT NULL LIMIT 1');
  const next=db.prepare("SELECT * FROM jobs WHERE state='queued' ORDER BY seq LIMIT 1");
  const update=db.prepare('UPDATE jobs SET owner=?,state=?,record=?,prompt=NULL WHERE id=? AND owner=?');
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=fn();
      db.exec('COMMIT');
      return result;
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  function record(row,status,extra={}) {
    const {parentId,turn,conversation,promptDigest}=row.record?JSON.parse(row.record):row;
    return {id:row.id,kind:row.kind,format:row.format,parentId,turn,conversation,promptDigest,status,updatedAt:Date.now(),...extra};
  }
  function mark(row,status,extra={}) {
    const value=record(row,status,extra);
    const owner=active.has(status)?process.pid:null;
    if (!update.run(owner,status,JSON.stringify(value),row.id,row.owner).changes) throw Error('lost_owner');
    row.state=status;
    row.record=JSON.stringify(value);
    return value;
  }
  function recover() {
    const row=current.get();
    if (!row || isAlive(row.owner)) return;
    // Never start another generation after a crash. Only promote a file
    // from a completed Save As, never the browser's in-progress file.
    if (row.state==='downloading') {
      try { mark(row,'completed',finish(row)); return; } catch {}
    }
    mark(row,row.state==='preparing'?'not_submitted':'unknown',{stage:row.state,reason:'worker_exited'});
  }
  function request({id,kind,prompt,format,parentId}) {
    if (typeof id!=='string'||!validId.test(id)) throw Error('invalid_id');
    if (parentId!==undefined && (!kind||typeof parentId!=='string'||!validId.test(parentId)||parentId===id)) throw Error('invalid_parent');
    format??=kind==='music'?'mp3':'image';
    if (kind && (typeof prompt!=='string'||!prompt.trim()||prompt.length>8000||/[\r\n\0]/.test(prompt)||
        !(kind==='image'?format==='image':kind==='music'&&['mp3','mp4'].includes(format)))) throw Error('invalid_input');
    return transaction(()=>{
      recover();
      const existing=lookup.get(id);
      const hash=kind?digest(parentId?[kind,prompt,format,parentId]:[kind,prompt,format]):null;
      if (existing) {
        if (kind && existing.hash!==hash) throw Error('id_conflict');
        return JSON.parse(existing.record);
      }
      const dir=join(root,'jobs',id);
      if (existsSync(dir)) {
        const old=JSON.parse(readFileSync(join(dir,'state.json'),'utf8'));
        if (kind && (parentId||format==='mp4'||old.hash!==digest([kind,prompt]))) throw Error('id_conflict');
        return old;
      }
      if (!kind) throw Error('job_missing');
      const parent=parentId?lookup.get(parentId):null;
      const previous=parent?JSON.parse(parent.record):null;
      if (parentId && (parent?.state!=='completed'||parent.kind!==kind||!previous.conversation||!previous.turn)) throw Error('invalid_parent');
      const promptDigest=createHash('sha256').update(prompt.trim()).digest('hex');
      const value=record({id,kind,format,parentId,turn:(previous?.turn??0)+1,promptDigest},'queued');
      db.prepare('INSERT INTO jobs(id,kind,format,hash,prompt,state,record) VALUES (?,?,?,?,?,?,?)')
        .run(id,kind,format,hash,prompt,'queued',JSON.stringify(value));
      return value;
    });
  }
  async function drain() {
    for (;;) {
      const row=transaction(()=>{
        recover();
        if (!next.get()) return null;
        if (current.get()) return 'busy';
        const item=next.get();
        item.owner=process.pid;
        db.prepare('UPDATE jobs SET owner=? WHERE id=?').run(item.owner,item.id);
        mark(item,'preparing');
        return item;
      });
      if (!row) return;
      if (row==='busy') { await delay(500); continue; }
      try {
        mkdirSync(join(root,'jobs',row.id));
        const {id,kind,format,prompt}=row;
        const {parentId,turn}=JSON.parse(row.record);
        const parent=parentId?JSON.parse(lookup.get(parentId).record):null;
        await run({id,kind,format,prompt,turn,previous:parent?.promptDigest,conversation:parent?.conversation},
          (stage,extra)=>mark(row,stage,extra));
        mark(row,'completed',finish(row));
      } catch (err) {
        const status=row.state==='preparing'?'not_submitted':err.reason==='no_media'?'no_media':'unknown';
        mark(row,status,{stage:row.state,reason:err.reason||'worker_error'});
      }
    }
  }
  async function wait(id,ms,signal) {
    const end=Date.now()+ms;
    for (;;) {
      const value=request({id});
      if (signal?.aborted || Date.now()>=end || !(active.has(value.status)||value.status==='queued')) return value;
      await delay(Math.max(1,Math.min(500,end-Date.now())));
    }
  }
  return {request,drain,wait,close:()=>db.close()};
}
