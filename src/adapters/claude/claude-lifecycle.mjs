import {projectURL} from "../../lib/paths.mjs";
import fs from 'node:fs';
import net from 'node:net';
import { compactResultFrame } from './claude-result-frame.mjs';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {withCapability,compatError} from '../../compat/compatibility.mjs';
// Methods a build must have been checked for separately from sending.
const OWN_CAPABILITY={archive:'archive',unarchive:'archive',mcpRetryConnection:'mcp'};
export async function lifecycle(method, options={}) {
  if(method==='status')return lifecycleWire(method,options);
  if(method==='answer')return withCapability('claude','answer',selection=>deliver(method,{...options,payload:{...options.payload,binding:selection.binding,expiresAt:Date.now()+60000}}));
  if(method==='peer')return withCapability('claude','peerSend',selection=>deliver(method,{...options,payload:{...options.payload,binding:selection.binding,expiresAt:Date.now()+60000}}));
  const capability=method==='native'?OWN_CAPABILITY[options.payload?.nativeMethod]??(['start','sendMessage','setModel','setEffort','warmSession','updateSession','mcpReconnect','stop'].includes(options.payload?.nativeMethod)?'send':'read'):'identity';
  return withCapability('claude',capability,selection=>{
    if(selection.profile.evidence.stage==='messaging-verified' && capability==='send' && options.payload.nativeMethod!=='sendMessage')
      throw compatError('CAPABILITY_UNSUPPORTED','This profile is validated for existing-chat messaging only');
    if(selection.profile.coreApiVersion===2 && capability==='send'){
      const required={start:'create',sendMessage:'send',mcpReconnect:'mcp'}[options.payload.nativeMethod];
      if(!required||!selection.profile.capabilities.includes(required)||(required==='mcp'&&options.payload.args?.[1]!=='desktop-bridge'))throw compatError('CAPABILITY_UNSUPPORTED','Native operation was not certified for this build');
    }
    return deliver(method,{...options,payload:{...options.payload,binding:selection.binding,expiresAt:Date.now()+60000}});
  });
}
// The desktop runs, but its page crashed or is not open. Electron raises this before it
// hands the script to the page, so nothing was sent and the caller may retry.
const PAGE_GONE = /^(?:Error: )?(?:Render frame was disposed before WebFrameMain could be accessed|Claude app page unavailable)$/;
export function lifecycleError(result) {
  if (!result.dispatchNotStarted && PAGE_GONE.test(result.error)) return Object.assign(new Error(`Claude's window has no working page (${result.error}); reopen or restart Claude`), { code: 'APP_WINDOW_UNAVAILABLE', status: 503, dispatchNotStarted: true });
  return Object.assign(new Error(result.error),{code:result.code,status:result.status,...result.dispatchNotStarted?{dispatchNotStarted:true}:{}});
}
// While the desktop starts, its helper is not listening yet. A request that never connected
// was never sent, so the caller may keep it queued; a later break leaves the outcome open.
export async function deliver(method,options){
  try{return await lifecycleWire(method,options);}
  catch(error){
    if(!error.neverConnected)throw error;
    throw Object.assign(new Error(`Claude's bridge helper is not reachable yet (${error.message}); nothing was sent`),{code:'APP_NOT_RUNNING',status:503,dispatchNotStarted:true});
  }
}
export function lifecycleWire(method, { pipe = '\\\\.\\pipe\\claude-gui-bridge-control', connectionFile = fileURLToPath(projectURL("runtime/claude-relay/connection.json")), payload = {}, relayRead = false, readStats } = {}) {
  const { token } = JSON.parse(fs.readFileSync(connectionFile, 'utf8'));
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe);
    const large = ['native','peer','answer'].includes(method), limit = large ? 8 * 1024 * 1024 : 65536;
    const parts = [];
    let bytes = 0, units = 0, decoder, connected = false;
    socket.setTimeout(large ? 65000 : 5000, () => socket.destroy(new Error('Claude lifecycle timeout; operation outcome may be unknown')));
    socket.on('error', error => reject(connected ? error : Object.assign(error, { neverConnected: true })));
    socket.on('close', () => reject(new Error('Claude lifecycle pipe closed; operation outcome may be unknown')));
    socket.on('connect', () => { connected = true; socket.write(JSON.stringify({ ...payload, token, method }) + '\n'); });
    socket.on('data', function receive(chunk) {
      if (readStats) readStats.wireBytes += chunk.length;
      // UTF-8 byte length bounds UTF-16 length from above. Only pay for
      // incremental character counting if the byte count crosses the limit.
      // Count the entire received chunk, including the newline, as before.
      if (bytes + chunk.length > limit) {
        if (!decoder) {
          decoder = new StringDecoder('utf8');
          for (const part of parts) units += decoder.write(part).length;
        }
        units += decoder.write(chunk).length;
      }
      if (units > limit) {
        if (readStats) readStats.tooLarge++;
        socket.removeListener('data', receive);
        parts.length = 0;
        return socket.destroy(new Error('Lifecycle response too large'));
      }
      // Find the first line ending in new bytes only. Decode the frame once
      // so multi-byte characters survive a boundary between pipe reads.
      const index = chunk.indexOf(10);
      if (index < 0) { parts.push(chunk); bytes += chunk.length; return; }
      socket.removeListener('data', receive);
      parts.push(chunk.subarray(0,index));
      const frame = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes + index);
      parts.length = 0;
      try {
        // Read-only HTTP passthrough. Never use this for a mutation or a
        // lifecycle operation that needs a decoded result or error.
        if (method === 'native' && relayRead && compactResultFrame(frame)) {
          if (readStats) readStats.compact++;
          socket.end();
          return resolve(frame);
        }
        const result = JSON.parse(frame.toString('utf8'));
        socket.end();
        if (result.error) return reject(lifecycleError(result));
        // Project any non-standard response to the one public result field.
        if (method === 'native' && relayRead) {
          return resolve(Buffer.from(JSON.stringify({result: result.result})));
        }
        resolve(result);
      }
      catch (error) { reject(error); socket.destroy(); }
    });
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const method = process.argv[2] ?? 'status';
  if (!['status', 'reload', 'quit'].includes(method)) throw new Error('Expected status, reload or quit');
  console.log(JSON.stringify(await lifecycle(method)));
}
