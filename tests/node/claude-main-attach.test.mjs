import {projectURL} from "../../src/lib/paths.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import path from 'node:path';

function fixture(url='https://claude.ai/epitaxy/local_test',sessions=[],manifest={},managerExtra={},configExtra={},extraModules={}){
  let accept;const calls=[];
  const api={getSessionList:async()=>{calls.push('read');return {sessions:[{title:'中文回执'}]};},sendMessage:async(...args)=>{calls.push(args);return {ok:true};}};
  const contents=Object.assign(new EventEmitter(),{id:2,isDestroyed:()=>false,getURL:()=>url,getType:()=> 'window',executeJavaScript:async code=>vm.runInNewContext(code,{window:{'claude.web':{LocalSessions:api}}})});
  const app=Object.assign(new EventEmitter(),{getVersion:()=> '4.29.0',getAppPath:()=>'/desktop'});
  const modules={'node:worker_threads':{isMainThread:true},electron:{app,webContents:{getAllWebContents:()=>[contents]}},'node:fs':{readFileSync:()=>JSON.stringify({token:'test-token'})},'node:net':{createServer:handler=>{accept=handler;return {on(){},listen(){},close(){}};}}};
  modules['node:path']=path;Object.assign(modules,extraModules);
  modules[path.join('/desktop','session.cjs')]={claudeCodeSessionManager:{sessions:new Map(sessions.map(s=>[s.sessionId,s])),...managerExtra}};
  const context={process:{type:'browser',pid:123,mainModule:{require:name=>modules[name]}},module:{exports:{}},setInterval:()=>({unref(){}}),clearInterval(){}};
  vm.runInNewContext(fs.readFileSync(projectURL("claude-main-attach.cjs"),'utf8'),context);
  context.module.exports({connectionFile:'test',transport:'main-renderer-rpc',revision:'test',manifest:{sessionModule:'session.cjs',...manifest},...configExtra});
  return {calls,async request(input){const socket=Object.assign(new EventEmitter(),{setTimeout(){},end(value){this.output=value;},destroy(){this.destroyed=true;}});accept(socket);await socket.listeners('data')[0](Buffer.from(JSON.stringify(input)+'\n'));return socket.output?JSON.parse(socket.output):null;}};
}
test('Claude native renderer RPC authenticates and restricts methods before execution',async()=>{
  const f=fixture();
  assert.equal((await f.request({token:'wrong',method:'native'})).error,'Unauthorized');
  assert.match((await f.request({token:'test-token',method:'native',nativeMethod:'executeJavaScript',args:[],expiresAt:Date.now()+5000})).error,/Unsupported/);
  assert.match((await f.request({token:'test-token',method:'native',nativeMethod:'sendMessage',args:['id','prompt'],expiresAt:Date.now()-1})).error,/expired/);
  assert.deepEqual(f.calls,[]);
});
test('Claude RPC returns asynchronous native results without a control session or file writes',async()=>{
  const f=fixture();const result=await f.request({token:'test-token',method:'native',nativeMethod:'getSessionList',args:[],expiresAt:Date.now()+5000});
  assert.equal(result.result.sessions[0].title,'中文回执');assert.deepEqual(f.calls,['read']);
});
test('Claude RPC reconnects MCP and archives through the native methods',async()=>{
  const f=fixture();
  for(const nativeMethod of ['mcpRetryConnection','archive','unarchive'])
    assert.doesNotMatch((await f.request({token:'test-token',method:'native',nativeMethod,args:['id'],expiresAt:Date.now()+5000}))?.error??'',/Unsupported native/);
});
test('Claude RPC refuses unrelated web origins',async()=>{
  const f=fixture('https://example.com/epitaxy/local_test');
  const result=await f.request({token:'test-token',method:'native',nativeMethod:'getSessionList',args:[],expiresAt:Date.now()+5000});
  assert.match(result.error,/page unavailable/);assert.deepEqual(f.calls,[]);
});
test('Claude worker identity uses the build-specific PID contract and refuses ambiguous or missing PIDs',async()=>{
 const sessions=[{sessionId:'current',cliPid:42,query:{transport:{process:{}}}},{sessionId:'legacy',query:{transport:{process:{pid:43}}}}];
 const modern=fixture(undefined,sessions,{workerPidField:'cliPid'});
 assert.equal((await modern.request({token:'test-token',method:'identity',pid:42})).threadId,'current');
 assert.equal((await modern.request({token:'test-token',method:'identity',pid:43})).workerMatches,0);
 assert.match((await modern.request({token:'test-token',method:'identity'})).error,/positive worker PID/);
 const legacy=fixture(undefined,sessions);
 assert.equal((await legacy.request({token:'test-token',method:'identity',pid:43})).threadId,'legacy');
 const duplicate=fixture(undefined,[...sessions,{sessionId:'other',cliPid:42}],{workerPidField:'cliPid'});
 assert.equal((await duplicate.request({token:'test-token',method:'identity',pid:42})).needsThreadId,true);
});
test('Claude maintenance counts pending approvals and host dialogs from old and new builds as busy',async()=>{
 const maintenance=async(sessions,listed)=>(await fixture(undefined,sessions,{},listed===undefined?{}:{getSessionList:async()=>{if(listed instanceof Error)throw listed;return {sessions:listed};}}).request({token:'test-token',method:'maintenance'}));
 assert.equal((await maintenance([{sessionId:'a'}])).idle,true);
 assert.equal((await maintenance([{sessionId:'a',pendingPermissionRequest:{id:'r'}}])).idle,false);
 assert.equal((await maintenance([{sessionId:'a'}],[{sessionId:'a',pendingToolPermissions:[]}])).idle,true);
 assert.equal((await maintenance([{sessionId:'a'}],[{sessionId:'a',pendingToolPermissions:[{requestId:'r',toolName:'Bash'}]}])).idle,false);
 assert.equal((await maintenance([{sessionId:'a'}],[{sessionId:'a',pendingCwdTrustPrompt:{}}])).idle,false);
 assert.equal((await maintenance([{sessionId:'a'}],[{sessionId:'a',isRunning:true}])).idle,false);
 assert.match((await maintenance([{sessionId:'a'}],new Error('not ready'))).error,/not ready/);
 assert.match((await maintenance([{sessionId:'a'}],null)).error,/cannot confirm idle/);
});
test('Claude peer delivery runs only on a build whose profile validated it, before any send',async()=>{
 const sends=[];const manager={sessions:new Map(),getSessionList:async()=>({sessions:[]}),sendPeerMessage:async(...args)=>{sends.push(args);return {delivery:'delivered'};}};
 const request={token:'test-token',method:'peer',peer:{threadId:'local_a'},expiresAt:Date.now()+5000};
 const unsupported=await fixture().request(request);
 assert.equal(unsupported.code,'CAPABILITY_UNSUPPORTED');assert.equal(unsupported.dispatchNotStarted,true);
 assert.equal((await fixture().request({...request,expiresAt:Date.now()-1})).dispatchNotStarted,true);
 const calls=[];const helper={send:async(context,peer)=>{calls.push([context,peer]);return {delivery:'queued'};}};
 const cache={[path.join('/desktop','session.cjs')]:{exports:{claudeCodeSessionManager:manager}}};
 const f=fixture(undefined,[],{peerSend:{envelopeModule:'e.js'}},{},{adapterRoot:'/adapter'},{'node:module':{_cache:cache},[path.join('/adapter','claude-peer-send.cjs')]:helper});
 assert.equal((await f.request(request)).result.delivery,'queued');
 assert.equal(calls[0][0].manager,manager);assert.equal(JSON.stringify(calls[0][0].spec),'{"envelopeModule":"e.js"}');assert.equal(calls[0][0].appPath,'/desktop');assert.equal(JSON.stringify(calls[0][1]),'{"threadId":"local_a"}');
 assert.deepEqual(sends,[]);
});
