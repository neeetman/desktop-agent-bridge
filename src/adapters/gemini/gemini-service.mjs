import { Worker, parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { stateDirectory } from './gemini-v8.mjs';
import { GeminiDesktop } from './gemini-desktop.mjs';
import { GeminiQueue, reject, validate } from './gemini-queue.mjs';

if (workerData?.geminiOwner && parentPort) {
  const directory = path.join(stateDirectory(),'queue');
  const queue = new GeminiQueue({directory, root:process.env.DAB_GEMINI_OUTPUT || path.join(directory,'media'),
    adapter:new GeminiDesktop(), mp4:process.env.DAB_GEMINI_MP4 === '1'});
  queue.start();
  parentPort.on('message',async ({id,name,args}) => {
    try {
      if (queue.fault) reject('queue_unavailable',503,false);
      parentPort.postMessage({id,result:await queue.call(name,args)});
    } catch (e) {
      const error = e.status && e.message === e.code ? {code:e.code,status:e.status,dispatchNotStarted:e.dispatchNotStarted}
        : {code:'queue_unavailable',status:503,dispatchNotStarted:false};
      parentPort.postMessage({id,error});
    }
  });
}

// Blocking build inspection, process discovery and SQLite never run on the peer event loop.
export function geminiService(enabled) {
  if (!enabled) return {
    call(name,args) {
      validate(name,args);
      if (name === 'gemini_status') return {enabled:false};
      reject('gemini_disabled',503);
    }
  };
  let worker;
  try { worker = new Worker(new URL(import.meta.url),{workerData:{geminiOwner:true}}); }
  catch { return {call() { reject('queue_unavailable',503); }}; }
  let next = 0, dead = false;
  const pending = new Map();
  worker.on('message',({id,error,result}) => {
    pending.get(id)?.({error,result});
    pending.delete(id);
  });
  const fail = () => {
    dead = true;
    for (const finish of pending.values()) finish({});
    pending.clear();
  };
  worker.on('error',fail);
  worker.on('exit',fail);
  return {
    async call(name,args) {
      if (dead) reject('queue_unavailable',503);
      const id = ++next;
      const {result,error} = await new Promise(resolve => {
        pending.set(id,resolve);
        worker.postMessage({id,name,args});
      });
      if (error) reject(error.code,error.status,error.dispatchNotStarted);
      if (!result) reject('queue_unavailable',503,false);
      return result;
    },
    close:() => worker.terminate()
  };
}
