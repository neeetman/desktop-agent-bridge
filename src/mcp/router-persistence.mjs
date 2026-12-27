// state.json is the only commit point. A delta always describes the complete
// difference from one immutable base, never a chain of uncommitted records.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {invalidJson, readJson, writeTextAsync} from '../lib/json-storage.mjs';

const tables = ['messages','jobs','keys'];
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const basePath = (file,id) => path.join(path.dirname(file),'state.base-'+id+'.json');
const maxChanges = 1024 * 1024;
const validRow = (table,id,row) => record(row) && (table === 'keys' || !Object.hasOwn(row,'id') || row.id === id);

export function readRouterSnapshot(file, {allowNew = false} = {}) {
  const absent = Symbol('absent');
  const head = readJson(file, allowNew ? absent : undefined);
  if (head === absent) {
    // A missing manifest beside a base can be a damaged restore. Starting
    // empty here would forget the operator's receipts and idempotency keys.
    let files;
    try { files = fs.readdirSync(path.dirname(file)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (files.some(name=>/^state\.base-[a-f0-9]{32}\.json$/i.test(name))) throw invalidJson(file);
    return null;
  }
  if (!record(head)) throw invalidJson(file);
  if (!Object.hasOwn(head,'routerDelta')) return {state:head};
  const {base,sha256,state,changes} = head;
  if (head.routerDelta !== 1 || typeof base !== 'string' || !/^[a-f0-9]{32}$/.test(base) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      !record(state) || typeof state.token !== 'string' || !state.token || !record(changes) ||
      !tables.every(k=>state[k]===null && record(changes[k]))) throw invalidJson(file);
  const target = basePath(file,base);
  let data;
  try {
    if (!fs.lstatSync(target).isFile()) throw invalidJson(file);
    const bytes = fs.readFileSync(target);
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw invalidJson(file);
    data = JSON.parse(bytes);
  } catch {
    // Never include parser excerpts or silently fall back to older dispatches.
    throw invalidJson(file);
  }
  if (!record(data) || !tables.every(k=>record(data[k]))) throw invalidJson(file);
  for (const table of tables) {
    for (const source of [data[table],changes[table]]) {
      for (const id of Object.keys(source)) {
        if (!validRow(table,id,source[id])) throw invalidJson(file);
      }
    }
    // Object spread preserves insertion order and treats __proto__ as data.
    state[table] = {...data[table], ...changes[table]};
  }
  return {state, previousBase:target};
}

export function loadRouterState(file) {
  return readRouterSnapshot(file).state;
}

// Order is observable in queue responses. Compare mutable JSON trees with
// their saved value without re-encoding large unchanged message bodies.
function sameValue(value, saved) {
  if (value === saved) return true;
  if (!value || typeof value !== 'object' || !saved || typeof saved !== 'object' ||
      Array.isArray(value) !== Array.isArray(saved) || typeof value.toJSON === 'function') return false;
  if (Array.isArray(value) && value.length !== saved.length) return false;
  const keys = Object.keys(value), before = Object.keys(saved);
  if (keys.length !== before.length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key !== before[i] || !sameValue(value[key], saved[key])) return false;
  }
  return true;
}

// Only deep-frozen rows can share identity with the base. Changed mutable
// rows are serialized before yielding. The delta is relative to the base,
// so reverting a field also removes that update from the next delta.
function capture(state, previous) {
  const index = previous ? null : {};
  const parts = ['{'];
  let size = 0;
  for (const table of tables) {
    const rows = state[table];
    const old = previous?.[table];
    const order = old?.keys();
    if (index) index[table] = new Map();
    parts.push((table === 'messages' ? '' : ',') + JSON.stringify(table) + ':{');
    let comma = '';
    for (const id of Object.keys(rows)) {
      const row = rows[id];
      const prior = old?.get(id);
      if (row === undefined) continue;
      if (!validRow(table,id,row)) throw new Error('Invalid router row');
      // An overlay can only replace existing rows or append new ones.
      // Rebase on removal or reordering to preserve outbox/receive order
      // and retire the deleted content instead of keeping an old copy.
      if (order) {
        const expected = order.next();
        if (!expected.done && expected.value !== id) return null;
      }
      if (prior && sameValue(row, prior)) continue;
      // Stream frozen objects into a checkpoint without holding a second
      // complete copy of the history as UTF-16 strings.
      const frozen = !!index && Object.isFrozen(row);
      const text = frozen ? row : JSON.stringify(row);
      // Optional properties set to undefined disappear in JSON. Differences
      // only in those properties must not force a checkpoint on every save.
      if (prior && JSON.stringify(prior) === text) continue;
      if (index) index[table].set(id, frozen ? row : JSON.parse(text));
      const prefix = comma + JSON.stringify(id) + ':';
      parts.push(prefix,text);
      comma = ',';
      if (previous) {
        size += Buffer.byteLength(prefix) + Buffer.byteLength(text);
        if (size > maxChanges) return null;
      }
    }
    if (order && !order.next().done) return null;
    parts.push('}');
  }
  parts.push('}');
  return {parts,index};
}

export function prepareSnapshot(state, current) {
  const metadata = JSON.stringify({...state, messages:null,jobs:null,keys:null});
  const patch = current && capture(state,current.index);
  if (patch) return {metadata, changes:patch.parts, base:current};
  const {index,parts} = capture(state,null);
  return {metadata,changes:['{"messages":{},"jobs":{},"keys":{}}'],parts,
    base:{id:randomBytes(16).toString('hex'),index}};
}

export function removeBase(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* A reader may still hold it. */ }
}

export async function publishSnapshot(file, snapshot, options, encode) {
  const {metadata,changes,parts,base} = snapshot;
  let published = false;
  try {
    if (parts) {
      const hash = createHash('sha256');
      function* hashed() {
        for (const bytes of encode(parts)) { hash.update(bytes); yield bytes; }
      }
      base.file = basePath(file,base.id);
      if (!await writeTextAsync(base.file,hashed(),options)) return false;
      base.sha256 = hash.digest('hex');
    }
    const header = '{"routerDelta":1,"base":"' + base.id + '","sha256":"' + base.sha256 + '","state":';
    const document = [header,metadata,',"changes":',...changes,'}\n'];
    published = !!await writeTextAsync(file,encode(document),options);
    return published;
  } finally {
    if (!published && parts) removeBase(base.file);
  }
}
