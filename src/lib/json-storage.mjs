import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function readJson(file, fallback) {
  let contents;
  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
  try {
    return JSON.parse(contents);
  } catch {
    throw invalidJson(file);
  }
}

export function invalidJson(file) {
  // JSON.parse errors can quote fragments of credentials or chat content.
  return Object.assign(new Error(`Invalid JSON in ${file}. Restore a verified copy before retrying.`), {
    code: 'STATE_JSON_INVALID',
    status: 503,
    dispatchNotStarted: true,
  });
}

// Windows refuses to replace a file while another process (a reader, Defender,
// the search indexer) briefly holds it open. Retry those transient refusals
// with a short backoff before giving up; never leave the temporary file behind.
const TRANSIENT_REPLACE = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pause = new Int32Array(new SharedArrayBuffer(4));
export function replaceFile(temporary, file, { attempts = 8, sleep = ms => Atomics.wait(pause, 0, 0, ms), rename = fs.renameSync } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(temporary, file);
      return attempt;
    } catch (error) {
      if (!TRANSIENT_REPLACE.has(error.code) || attempt >= attempts) throw error;
      sleep(Math.min(25 * 2 ** (attempt - 1), 400));
    }
  }
}

// Services that answer requests while they write use this variant: the rename is
// still one synchronous metadata call, but the waits between refused attempts
// yield to the event loop instead of stopping it. `proceed` is checked right
// before every rename; returning false abandons the write (the caller has
// written a newer copy some other way) and reports 0.
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function replaceFileAsync(temporary, file, { attempts = 8, sleep = delay, rename = fs.renameSync, proceed = () => true } = {}) {
  for (let attempt = 1; ; attempt++) {
    if (!proceed()) return 0;
    try {
      rename(temporary, file);
      return attempt;
    } catch (error) {
      if (!TRANSIENT_REPLACE.has(error.code) || attempt >= attempts) throw error;
      await sleep(Math.min(25 * 2 ** (attempt - 1), 400));
    }
  }
}

// Startup writes (connection files that every client reads constantly) happen
// before a service accepts requests, so a long blocking retry is harmless there.
export const STARTUP_REPLACE = { attempts: 40 };
export function writeStartupJson(file, value) {
  return writeJson(file, value, STARTUP_REPLACE);
}

export function writeJson(file, value, options) {
  return writeText(file, JSON.stringify(value, null, 2) + '\n', options);
}

export function writeText(file, text, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    // Atomic replacement alone can publish a filename before its contents
    // survive an unexpected shutdown.
    if (typeof text === 'string' || ArrayBuffer.isView(text)) {
      fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
    } else {
      // A synchronous shutdown may need to flatten a large Router snapshot.
      // Consume each buffer before the generator reuses it, then flush once.
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        for (const chunk of text) fs.writeFileSync(fd, chunk);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    replaceFile(temporary, file, options);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}

// Same staging, flushing and atomic replacement as writeText, without blocking
// the event loop while the bytes are written or while a refused rename waits.
export async function writeTextAsync(file, text, options = {}) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
    const attempts = await replaceFileAsync(temporary, file, options);
    if (!attempts) await fs.promises.rm(temporary, { force: true });
    return attempts;
  } catch (error) {
    try { await fs.promises.rm(temporary, { force: true }); } catch {}
    throw error;
  }
}
