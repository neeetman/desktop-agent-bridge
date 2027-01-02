import {sourcePath} from "../lib/paths.mjs";
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {ROOT,coordinator,sameBinding,compatError} from './compatibility.mjs';
import {executionWire} from '../adapters/codex/codex-execution.mjs';
import {mcpWire} from '../adapters/codex/codex-mcp-control.mjs';
import {lifecycleWire} from '../adapters/claude/claude-lifecycle.mjs';
import {PipeRpc,discoverToolPipe} from '../adapters/codex/native.mjs';
export async function helperStatus(selection,kind){
 if(kind==='messaging'){
  const rpc=new PipeRpc(await discoverToolPipe());
  try {
   const {tools}=await rpc.request('tools/list',{threadStartKind:'all'},5000);
   return {ready:['read_thread','send_message_to_thread'].every(name=>tools?.some(t=>t.name===name)),binding:selection.binding,kind};
  } finally {rpc.close();}
 }
 const value=selection.app==='claude'?await lifecycleWire('status'):kind==='execution'?await executionWire('status'):await mcpWire('status');
 if(!sameBinding(value.binding,selection.binding))throw compatError('IDENTITY_MISMATCH','Running helper belongs to a different installation or activation');
 const ready=selection.app==='claude'?value.records?.some(row=>row.attaches>0&&!row.error):kind==='execution'?value.ready:value.state==='connected';
 return {ready:!!ready,binding:value.binding,kind};
}
export async function idleProbe(previous,app,wire=app==='claude'?(method,params)=>lifecycleWire(method,{payload:params}):executionWire){
 const params={binding:previous.binding,expiresAt:Date.now()+10000};
 try{return await wire('maintenance',params);}
 catch(error){
  // No helper is listening, so no helper operation can be in flight and none is replaced.
  // This is the case when the previous profile's helper was never installed: the Codex
  // 26.1117 host profile, or an unknown desktop build. Every other failure still blocks.
  if(error?.code==='ENOENT')return {authoritative:true,idle:true,previousHelper:'absent'};
  // A disposed Cap'n Web RPC stub marks the resident facade stale on first failure; retry
  // the read-only maintenance check once so the reopened client can answer.
  if(/RPC session was shut down by disposing the main stub/i.test(error?.message??'')){
   return await wire('maintenance',params);
  }
  throw error;
 }
}
export async function attachProbe(selection){
 const caps=selection.profile.capabilities;
 if(selection.app==='codex' && !caps.some(c=>['create','execution','mcp','answer'].includes(c)))return helperStatus(selection,'messaging');
 let python='python';try{python=JSON.parse(fs.readFileSync(sourcePath(ROOT,'runtime/supervisor/config.json'),'utf8')).python;}catch{}
 let anyInstalled=false;
 for(const kind of selection.app==='claude'?['claude']:['execution','mcp'].filter(cap=>caps.includes(cap)||cap==='execution'&&(caps.includes('create')||caps.includes('answer')))){
  await new Promise((resolve,reject)=>{
   // Structured JSON on stdin preserves paths and avoids shell/argv quoting.
   const child=execFile(python,[sourcePath(ROOT,'native-attach.py'),kind],{windowsHide:true,timeout:60000,maxBuffer:1024*1024},(error,stdout)=>{try{const result=JSON.parse(stdout.trim().split('\n').at(-1));result.installed&&!error?resolve():reject(compatError(result.code??'ATTACHMENT_ERROR',result.error??'Attachment not confirmed',{beforeInstall:!anyInstalled&&result.code==='NATIVE_CALLBACK_PENDING'}));}catch{reject(compatError('ATTACHMENT_ERROR','Native attachment failed; inspect update status'));}});child.stdin.end(JSON.stringify(selection));
  });
  anyInstalled=true;
  let status;for(let n=0;n<20;n++){try{status=await helperStatus(selection,kind);}catch{status=null;}if(status?.ready)break;await new Promise(r=>setTimeout(r,250));}
  if(!status?.ready)throw compatError('NATIVE_CALLBACK_PENDING','Helper attached but native readiness is pending');
 }
 return {ready:true,binding:selection.binding};
}
export async function activateProfile(app,id,{onlyIfIdle=false,resume=false}={}){return coordinator.activate(app,id,{onlyIfIdle,resume,idleProbe:previous=>idleProbe(previous,app),attachProbe});}
