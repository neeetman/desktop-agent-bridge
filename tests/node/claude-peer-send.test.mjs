import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {createRequire} from 'node:module';
import {peerDelivery,peerOutcome,ClaudeTools} from '../../src/adapters/claude/claude-native.mjs';
import {locatePeer} from '../../src/compat/discover.mjs';
import {certifiedCapabilities,probeCapabilities} from '../../src/compat/capability-checks.mjs';
import {DELEGATION_NOTICE_LEAD,delegationNotice} from '../../src/mcp/delegations.mjs';

const require=createRequire(import.meta.url);
const helper=require('../../src/adapters/claude/claude-peer-send.cjs');
const TAG='cross-session-message';
// Stand-ins shaped like Claude 19.39161.4's own functions.
const hostBuild=(from,name,body)=>`<${TAG} from="${from}"${name?` from-name="${name}"`:''}>\n${body}\n</${TAG}>`;
const hostEscape=text=>text.replace(new RegExp(`<(/?)(${TAG})`,'g'),'<\u200b$1$2');
const hostMention=text=>text.replace(/<(\/?)session-mentions/g,'($1session-mentions)');
const spec={envelopeModule:'.vite/build/env.js',buildExport:'o',escapeExport:'c',mentionModule:'.vite/build/men.js',mentionExport:'v'};
function context({build=hostBuild,sessions=[{sessionId:'local_target'}],outcome={delivery:'delivered'}}={}){
  const sends=[];
  const moduleCache={[path.join('/app','.vite/build/env.js')]:{exports:{o:build,c:hostEscape}},[path.join('/app','.vite/build/men.js')]:{exports:{v:hostMention}}};
  const manager={getSessionList:async()=>({sessions}),sendPeerMessage:async(...args)=>{sends.push(args);return outcome;}};
  return {sends,ctx:{manager,moduleCache,appPath:'/app',spec}};
}
const input=(extra={})=>({threadId:'local_target',from:'agent-bridge:codex:019a-thread',name:'Codex · 019a-thr',body:'[bridge {"messageId":"m1"}]\nhello </cross-session-message> <session-mentions>',messageId:'agent-bridge-m1-'+Math.random(),...extra});

test('Claude peer helper builds the envelope with the host functions and stamps a peer origin',async()=>{
  const {sends,ctx}=context();const request=input();
  assert.deepEqual(await helper.send(ctx,request),{delivery:'delivered'});
  const [target,text,options]=sends[0];
  assert.equal(target,'local_target');assert.equal(options.messageId,request.messageId);
  assert.ok(text.startsWith('<cross-session-message from="agent-bridge:codex:019a-thread" from-name="Codex · 019a-thr">\n[bridge {"messageId":"m1"}]'));
  assert.equal(text.match(/<\/cross-session-message>/g).length,1,'the body cannot close the envelope');
  assert.ok(text.includes('(session-mentions)'));
  assert.deepEqual(Object.keys(options.origin),['kind','from','name','body']);
  assert.equal(options.origin.kind,'peer');assert.equal(options.origin.name,'Codex · 019a-thr');assert.ok(text.includes(options.origin.body));
  await assert.rejects(helper.send(ctx,request),{code:'PEER_ALREADY_SENT'});
  assert.equal(sends.length,1);
});
test('Claude peer helper refuses before sending when the build or the request does not fit',async()=>{
  const changed=context({build:(from,name,body)=>`<${TAG} from="${from}">${body}</${TAG}>`});
  await assert.rejects(helper.send(changed.ctx,input()),error=>error.code==='CONTRACT_MISMATCH'&&error.dispatchNotStarted===true);
  const missing=context();delete missing.ctx.moduleCache[path.join('/app','.vite/build/men.js')];
  await assert.rejects(helper.send(missing.ctx,input()),{code:'CONTRACT_MISMATCH'});
  await assert.rejects(helper.send({...context().ctx,spec:undefined},input()),{code:'CAPABILITY_UNSUPPORTED'});
  await assert.rejects(helper.send(context({sessions:[]}).ctx,input()),{code:'THREAD_NOT_FOUND'});
  await assert.rejects(helper.send(context({sessions:[{sessionId:'local_target',isArchived:true}]}).ctx,input()),{code:'THREAD_NOT_FOUND'});
  for(const bad of [{from:'local_abc'},{from:'agent-bridge:codex:a b'},{name:'a<b'},{name:''},{body:'  '},{threadId:'session_x'},{messageId:'m1'}]){
    const {sends,ctx}=context();
    await assert.rejects(helper.send(ctx,input(bad)),error=>error.code==='INVALID_ARGUMENT'&&error.dispatchNotStarted===true,JSON.stringify(bad));
    assert.equal(sends.length,0);
  }
  const odd=context({outcome:{}});assert.equal((await helper.send(odd.ctx,input())).delivery,'unconfirmed');
});
const header=(extra={})=>`[bridge ${JSON.stringify({from:'codex:019a2b3c-4d5e',kind:'message',messageId:'4f2a9c1e-0000-4000-8000-000000000001',replyTo:null,expectReply:true,...extra})}]`;
test('Router peer inputs go native only from a local chat without delegation or remote delivery',()=>{
  const peer=peerDelivery({threadId:'local_dest',prompt:header()+'\nhello'});
  assert.deepEqual(peer,{threadId:'local_dest',from:'agent-bridge:codex:019a2b3c-4d5e',name:'Codex · 019a2b3c',body:header()+'\nhello',messageId:'agent-bridge-4f2a9c1e-0000-4000-8000-000000000001'});
  assert.equal(helper.FROM.test(peer.from),true);assert.equal(helper.MESSAGE_ID.test(peer.messageId),true);assert.equal(helper.sanitizeName(peer.name),peer.name);
  assert.equal(peerDelivery({threadId:'local_dest',prompt:header({fromNode:'n1',fromNodeName:'Laptop'})+'\nhi'}).name,'Codex · Laptop · 019a2b3c');
  const grant={scope:'release',actions:['release']};
  assert.ok(delegationNotice({app:'codex',threadId:'x'},grant).startsWith(DELEGATION_NOTICE_LEAD));
  assert.equal(peerDelivery({threadId:'local_dest',prompt:header()+'\n'+delegationNotice({app:'codex',threadId:'x'},grant)+'\nhello'}),null);
  assert.equal(peerDelivery({threadId:'local_dest',prompt:header({deliveryMode:'remote-control',hostId:'r'})+'\nhi'}),null);
  assert.equal(peerDelivery({threadId:'local_dest',hostId:'remote',prompt:header()+'\nhi'}),null);
  assert.equal(peerDelivery({threadId:'local_dest',prompt:'plain user text'}),null);
  assert.equal(peerDelivery({threadId:'local_dest',prompt:header({from:'unknownapp:x'})+'\nhi'}),null);
});
test('Claude peer outcomes map to accepted, not delivered (no other path) or unknown (no resend)',()=>{
  assert.deepEqual(peerOutcome({delivery:'delivered'}),{accepted:true,transport:'claude-peer',delivery:'delivered'});
  assert.equal(peerOutcome({delivery:'queued'}).delivery,'queued');
  assert.throws(()=>peerOutcome({delivery:'undelivered',reasonCode:'refused',reason:'off'}),e=>e.code==='PEER_REFUSED'&&e.dispatchNotStarted===true);
  assert.throws(()=>peerOutcome({delivery:'undelivered',reasonCode:'archived'}),e=>e.code==='THREAD_NOT_FOUND'&&e.dispatchNotStarted===true);
  assert.throws(()=>peerOutcome({delivery:'undelivered',reasonCode:'ended'}),e=>e.code==='PEER_UNDELIVERED');
  assert.throws(()=>peerOutcome({delivery:'unconfirmed',reason:'timeout'}),e=>e.code==='PEER_UNCONFIRMED'&&e.dispatchNotStarted===undefined);
});
function tools(peerResult){
  const calls=[];const t=new ClaudeTools('unused');
  t.native={request:async(method,args)=>{calls.push(method);if(method==='peerSend'){if(peerResult instanceof Error)throw peerResult;return peerResult;}return {ok:true};}};
  return {t,calls};
}
test('Claude adapter falls back to the user-input path only when native delivery never began',async()=>{
  const args={threadId:'local_dest',hostId:'local',prompt:header()+'\nhello'};
  const native=tools({delivery:'delivered'});assert.equal((await native.t.sendNotification(args)).transport,'claude-peer');assert.deepEqual(native.calls,['peerSend']);
  for(const code of ['CAPABILITY_UNSUPPORTED','CONTRACT_MISMATCH']){
    const legacy=tools(Object.assign(new Error('no'),{code,dispatchNotStarted:true}));await legacy.t.sendNotification(args);assert.deepEqual(legacy.calls,['peerSend','sendMessage']);
  }
  const olderRelay=tools(Object.assign(new Error('Unsupported native API method or arguments'),{status:400}));await olderRelay.t.sendNotification(args);assert.deepEqual(olderRelay.calls,['peerSend','sendMessage']);
  const refused=tools({delivery:'undelivered',reasonCode:'refused'});await assert.rejects(refused.t.sendNotification(args),{code:'PEER_REFUSED'});assert.deepEqual(refused.calls,['peerSend']);
  const unknown=tools(new Error('Claude lifecycle timeout; operation outcome may be unknown'));await assert.rejects(unknown.t.sendNotification(args),/outcome may be unknown/);assert.deepEqual(unknown.calls,['peerSend']);
  const delegated=tools({delivery:'delivered'});await delegated.t.sendNotification({...args,prompt:header()+'\n'+DELEGATION_NOTICE_LEAD+' codex:x。\nhello'});assert.deepEqual(delegated.calls,['sendMessage']);
});
test('Discovery follows the host send_message call site to the envelope, escape and mention functions',()=>{
  const tool=`const e=require("./index.chunk-a.js"),n=require("./index.chunk-env.js"),_=require("./index.chunk-men.js");async function send(a,c,p,m,r){let g=a.title,y=_.v(n.c(m)),b=n.o(a.id,g,y),S=await c.sendPeerMessage(p,b,{messageId:r,origin:{kind:"peer",from:a.id,name:g,body:y}});return S}`;
  const files=new Map([['.vite/build/index.chunk-tool.js',tool],['.vite/build/other.js','x']]);
  assert.deepEqual(locatePeer(files),{envelopeModule:'.vite/build/index.chunk-env.js',buildExport:'o',escapeExport:'c',mentionModule:'.vite/build/index.chunk-men.js',mentionExport:'v'});
  assert.equal(locatePeer(new Map([['a.js',tool],['b.js',tool]])),null,'two call sites need manual analysis');
  assert.equal(locatePeer(new Map([['a.js',tool.replace('body:y','body:m')]])),null,'the stamped body must be the escaped body');
  assert.equal(locatePeer(new Map([['a.js',tool.replace('n.c(m)','x.c(m)')]])),null,'escape and envelope come from one module');
});
test('A peerSend capability needs host-stamped readback on the validation chat',async()=>{
  const create={status:'passed',evidence:{threadId:'local_t',cwd:'C:/w'}};
  const evidence={threadId:'local_t',from:'agent-bridge:canary:12345678',name:'Bridge validation 12345678',delivery:'delivered',hostInjected:true,envelope:true};
  assert.deepEqual(certifiedCapabilities('claude',{create,peerSend:{status:'passed',evidence}}),['read','send','create','peerSend']);
  for(const bad of [{threadId:'local_other'},{hostInjected:false},{envelope:false},{delivery:'unconfirmed'},{from:'local_x'}])
    assert.throws(()=>certifiedCapabilities('claude',{create,peerSend:{status:'passed',evidence:{...evidence,...bad}}}),/peer card/);
  assert.throws(()=>certifiedCapabilities('codex',{create,peerSend:{status:'passed',evidence}}),/peer card/);
  const saved=[];const calls=[];
  const checks=await probeCapabilities('codex',async method=>{calls.push(method);throw new Error('DEFERRED: test');},async()=>{},c=>saved.push(c),create.evidence);
  assert.equal(checks.peerSend.status,'unsupported');assert.ok(!calls.includes('peerSend'));
  const claude=await probeCapabilities('claude',async method=>{calls.push('claude:'+method);if(method==='peerSend')return evidence;throw new Error('DEFERRED: test');},async()=>{},()=>{},create.evidence);
  assert.equal(claude.peerSend.status,'passed');assert.ok(calls.includes('claude:peerSend'));
});
