import {projectURL,sourcePath} from "../../lib/paths.mjs";
import http from 'node:http';
import { bootstrap } from './claude-renderer.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { lifecycle } from './claude-lifecycle.mjs';
import { fileURLToPath } from 'node:url';
import {NativeQueue} from '../../core/native-queue.mjs';
import {writeStartupJson} from '../../lib/json-storage.mjs';

const root = fileURLToPath(projectURL(''));
const directory = path.resolve(process.argv[2] ?? sourcePath(root, 'runtime', 'claude-relay'));
fs.mkdirSync(directory, { recursive: true });
const credentialsFile = path.join(directory, 'connection.json');
const token = fs.existsSync(credentialsFile) ? JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).token : crypto.randomBytes(32).toString('hex');
const allowed = ['getSessionList', 'getSession', 'getTranscriptTail', 'getTranscriptPage', 'getDetectedProjects', 'getDefaultEffort', 'start', 'sendMessage', 'setModel', 'setEffort', 'warmSession', 'updateSession', 'mcpReconnect', 'mcpRetryConnection', 'archive', 'unarchive', 'stop'];
const heartbeat = path.join(directory, 'heartbeat.json');
const requestFile = path.join(directory, 'request.json');
const responseFile = path.join(directory, 'response.json');
const queue = new NativeQueue();
// Process-lifetime totals only. No session identifiers, requests or results.
const reads = {started:0, wireBytes:0, compact:0, tooLarge:0};
const writes=new Set(['peerSend','answer','start','sendMessage','setModel','setEffort','warmSession','updateSession','mcpReconnect','mcpRetryConnection','archive','unarchive','stop']);
const mainTransport = JSON.parse(fs.readFileSync(sourcePath(root,'claude-attach-compatibility.json'),'utf8')).transport === 'main-renderer-rpc';
const connected = async () => {
  if(mainTransport){try{return (await lifecycle('status')).records.some(row=>row.attaches>0&&!row.error);}catch{return false;}}
  try { return Date.now() - fs.statSync(heartbeat).mtimeMs < 15000; } catch { return false; }
};
async function nativeCall(request, relayRead) {
  // Native cross-session delivery is a main-process operation of its own, not a renderer call.
  if(request.method==='peerSend'){
    if(!mainTransport)throw Object.assign(new Error('Peer delivery needs the main-process transport'),{code:'CAPABILITY_UNSUPPORTED',status:503,dispatchNotStarted:true});
    return (await lifecycle('peer',{payload:{peer:request.args[0]}})).result;
  }
  if(request.method==='answer'){
    if(!mainTransport)throw Object.assign(new Error('Answering needs the main-process transport'),{code:'CAPABILITY_UNSUPPORTED',status:503,dispatchNotStarted:true});
    return (await lifecycle('answer',{payload:{answer:request.args[0]}})).result;
  }
  if(mainTransport){
    if (relayRead) reads.started++;
    const reply=await lifecycle('native',{relayRead,readStats:relayRead ? reads : undefined,payload:{nativeMethod:request.method,args:request.args,expiresAt:Date.now()+60000}});
    return relayRead ? reply : reply.result;
  }
  if (!fs.existsSync(path.join(directory, 'controller.json'))) throw new Error('Claude native control session is not initialized');
  const id = crypto.randomUUID();
  const temporary = `${requestFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ id, token, method: request.method, args: request.args, expiresAt: Date.now() + 60000 }), { mode: 0o600 });
  fs.renameSync(temporary, requestFile);
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const message = JSON.parse(fs.readFileSync(responseFile, 'utf8'));
      if (message.id === id) {
        if (message.error) throw new Error(message.error);
        return message.result;
      }
    } catch (error) { if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Claude native API timeout; mutation outcome unknown');
}
const server = http.createServer(async (req, res) => {
  const sendJson = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(body); };
  const reply = (status, value) => sendJson(status, JSON.stringify(value));
  if (req.headers.origin || req.headers.authorization !== `Bearer ${token}`) return reply(401, { error: 'Local bearer token required' });
  if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, connected: await connected(), transport: mainTransport?'native-main-renderer-rpc':'native-renderer-file-mailbox', pid: process.pid,
    queue:{running:queue.running,pending:queue.pending.length}, reads });
  if (req.method !== 'POST' || req.url !== '/rpc') return reply(404, { error: 'Unknown route' });
  try {
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw new Error('Request too large'); chunks.push(chunk); }
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!(allowed.includes(request.method) || ['peerSend','answer'].includes(request.method)) || !Array.isArray(request.args)) return reply(400, { error: 'Unsupported native API method or arguments' });
    const priority=writes.has(request.method), relayRead=mainTransport && !priority;
    const result=await queue.enqueue(()=>nativeCall(request,relayRead),{priority,cancelled:()=>res.destroyed});
    if (relayRead) return sendJson(200, result);
    reply(200, { result });
  } catch (error) { reply(error.status ?? 502, { error: error.message, code:error.code, dispatchNotStarted:error.dispatchNotStarted }); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(43128, '127.0.0.1', resolve); });
writeStartupJson(credentialsFile, { baseUrl: 'http://127.0.0.1:43128', token, pid: process.pid });

const relative = path.relative(root, directory).replaceAll('\\', '/');
const controllerFile = path.join(directory, 'controller.json');
const controllerId = fs.existsSync(controllerFile) ? JSON.parse(fs.readFileSync(controllerFile, 'utf8')).sessionId : null;
fs.writeFileSync(path.join(directory, 'bootstrap-files.js'), `(${bootstrap.toString()})(${JSON.stringify(root)},${JSON.stringify(relative)},${JSON.stringify(token)},${JSON.stringify(allowed)},${JSON.stringify(controllerId)})`, { mode: 0o600 });
console.log('Claude native file relay listening on 127.0.0.1:43128; bootstrap file generated locally');
