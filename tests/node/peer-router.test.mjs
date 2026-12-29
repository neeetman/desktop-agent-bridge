import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PeerRouter, startRouter } from '../../src/mcp/peer-router.mjs';

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-router-'));
  const sends = []; let busy = false, unknown = false,taskStatus='completed',nativeTurn=null;
  const backendRequest = async (app, route, method, body, key) => {
    if (route.endsWith('/settings')) return { settings: {} };
    if (method === 'POST') { sends.push({ app, route, body, key }); if (unknown) throw Object.assign(new Error('timeout'), { status: 502 }); return { id: `task-${sends.length}`, status: 'running' }; }
    if (route.startsWith('/v1/tasks/')) return { status: taskStatus, result: 'PEER_ACK',turnId:nativeTurn };
    return { thread: { status: { type: busy ? 'active' : 'idle' } },turns:nativeTurn?[{id:nativeTurn,status:'inProgress'}]:[] };
  };
  let healthNow=Date.parse('2026-11-01T00:00:00Z');
  const router = new PeerRouter({ directory, backendRequest, pollMs: 1e9, coalesce: null, healthOptions:{now:()=>healthNow}, skillState:()=>({state:'missing'}) });
  const tick = router.tick.bind(router); router.tick = async () => {};
  return { router, tick, sends, backendRequest, directory, advanceHealth(){healthNow+=30000;}, setBusy(value) { busy = value; }, setUnknown(value) { unknown = value; },setTask(value){taskStatus=value;},setTurn(value){nativeTurn=value;}, close() { router.close(); fs.rmSync(directory, { recursive: true, force: true }); } };
}
const from = { app: 'codex', threadId: 'c' }, to = { app: 'claude', threadId: 'a' };

test('known-unsent adapter waits respect TTL; uncertain writes are not expired or replayed',async()=>{
 const f=fixture();try{
  const m=await f.router.send({from,to,text:'old instructions'});m.expiresAt=Date.now()-1;
  const job=f.router.state.jobs[m.id];job.blockedByUpdate='CONTRACT_MISMATCH';
  assert.equal(f.router.delivery(m).stage,'waiting_for_contract');await f.tick();
  assert.equal(job.status,'expired');assert.equal(f.sends.length,0);
  const uncertain=await f.router.send({from,to,text:'unknown input'});uncertain.expiresAt=Date.now()-1;
  f.router.state.jobs[uncertain.id].status='unknown';await f.tick();
  assert.equal(f.router.state.jobs[uncertain.id].status,'unknown');assert.equal(f.sends.length,0);
 }finally{f.close();}
});

test('a recovered key conflict is terminal and is never queued for another dispatch', async () => {
 const f=fixture();
 let attempts=0;
 try {
  const message=await f.router.send({from,to,text:'historical input'});
  f.router.backendRequest=async(app,route,method,...rest)=>{
   if(method!=='POST')return f.backendRequest(app,route,method,...rest);
   attempts++;
   throw Object.assign(Error('Historical key is reserved'),{status:409,code:'RECOVERED_KEY_RESERVED'});
  };
  await f.tick();
  await f.tick();
  assert.equal(attempts,1);
  assert.equal(f.router.state.jobs[message.id].status,'unknown');
 } finally { f.close(); }
});

test('reply-requesting inputs do not read the recipient or wait for a turn; receipts survive restart',async()=>{
 const f=fixture();let sends=0;const backend=async(app,route,method,body)=>{
  if(route.endsWith('/settings'))return {settings:{}};
  if(method==='POST'){sends++;assert.equal(body.peerNotification,true);return {id:'accepted-'+sends,status:'completed',completionEvidence:'native-input-accepted'};}
  if(route.startsWith('/v1/tasks/'))return {status:'completed',completionEvidence:'native-input-accepted'};
  throw Object.assign(Error('read circuit blocked'),{status:503,code:'CONTRACT_MISMATCH'});
 };
 try{
  f.router.backendRequest=backend;
  const first=await f.router.send({from,to,text:'first',messageId:'one'});await f.tick();
  const second=await f.router.send({from,to,text:'steer',messageId:'two'});await f.tick();
  assert.equal(sends,2);assert.equal(first.status,'delivered');assert.equal(second.consumption.status,'unconfirmed');assert.equal(first.responseMode,'explicit');
  f.router.close();const restored=new PeerRouter({directory:f.directory,backendRequest:backend,pollMs:1e9});
  try{
   await restored.tick();assert.equal(sends,2);
   await restored.reply({from:to,messageId:first.id,text:'exact reply'});
   await restored.reply({from:to,messageId:first.id,text:'exact reply'});
   assert.equal(restored.delivery(restored.state.messages[first.id]).stage,'replied');
   assert.equal(restored.receive(from).messages.length,1);
  }finally{restored.close();}
 }finally{f.close();}
});

test('a fast explicit reply is not overwritten by a slower native acceptance response',async()=>{
 const f=fixture();try{
  const m=await f.router.send({from,to,text:'fast reply'});
  f.router.backendRequest=async(app,route,method,...rest)=>{
   if(method==='POST'){
    await f.router.reply({from:to,messageId:m.id,text:'already handled'});
    return {id:'native',status:'completed',completionEvidence:'native-input-accepted'};
   }
   if(route.startsWith('/v1/tasks/'))return {status:'completed',completionEvidence:'native-input-accepted'};
   return f.backendRequest(app,route,method,...rest);
  };
  await f.tick();assert.equal(m.status,'replied');assert.equal(f.router.delivery(m).stage,'replied');
  assert.equal(f.router.receive(from).messages.length,1);
 }finally{f.close();}
});

test('a no-reply notification overtakes a running request and enters its active chat',async()=>{
 const f=fixture();try{
  f.setTask('running');const parent=await f.router.send({from,to,text:'long task'});await f.tick();
  f.setBusy(true);const notice=await f.router.send({from,to,text:'foreground ready',expectReply:false});await f.tick();
  assert.equal(f.sends.length,2);assert.equal(f.sends[1].body.peerNotification,true);
  assert.equal(f.router.state.jobs[parent.id].status,'delivered');
  assert.equal(f.router.state.jobs[notice.id].status,'delivered');
  assert.equal(notice.consumption?.status,'unconfirmed');
 }finally{f.close();}
});

test('update preflight blocks queued delivery without turning a known-unsent request into unknown',async()=>{
 const f=fixture();try{f.setTask('running');const message=await f.router.send({from,to,text:'defer update',messageId:'update'});let blocked=true;
 f.router.backendRequest=async(app,route,method,...rest)=>{if(method==='POST'&&blocked)throw Object.assign(Error('unsupported'),{status:503,code:'BUILD_UNSUPPORTED',dispatchNotStarted:true});return f.backendRequest(app,route,method,...rest);};
 await f.tick();assert.equal(f.router.state.jobs[message.id].status,'queued');assert.equal(f.router.state.jobs[message.id].blockedByUpdate,'BUILD_UNSUPPORTED');assert.equal(f.sends.length,0);
 blocked=false;await f.tick();assert.equal(f.sends.length,1);assert.equal(f.router.state.jobs[message.id].status,'delivered');
 }finally{f.close();}
});
test('a restart requeues unexpired deliveries that ended on a stored refusal, and nothing else',async()=>{
 const f=fixture();try{
  const make=async(text,job={},message={})=>{const m=await f.router.send({from,to,text});
   Object.assign(f.router.state.jobs[m.id],{status:'failed',blockedByUpdate:'PROFILE_REVOKED',error:'Stored failed result for task x'},job);Object.assign(f.router.state.messages[m.id],{status:'failed'},message);return m.id;};
  const lead=await make('lead'),follower=await make('follower',{blockedByUpdate:undefined,batchLead:lead});
  f.router.state.jobs[lead].batch=[lead,follower];
  const other=await make('other',{error:'Claude session not found'}),direct=await make('direct',{blockedByUpdate:undefined}),
   unknown=await make('unknown',{status:'unknown'},{status:'unknown'}),expired=await make('expired',{},{expiresAt:Date.now()-1}),reviewed=await make('reviewed',{},{review:{outcome:'ignored'}});
  f.router.requeueRefused();
  const status=id=>f.router.state.jobs[id].status;
  assert.equal(status(lead),'queued');assert.equal(status(follower),'dispatching');
  assert.deepEqual([lead,follower].map(id=>f.router.state.messages[id].status),['queued','queued']);
  assert.deepEqual([other,direct,unknown,expired,reviewed].map(status),['failed','failed','unknown','failed','failed']);
  await f.tick();await f.tick();
  assert.equal(f.sends.length,1);assert.equal(f.sends[0].key,`peer-router:${lead}`);
  assert.ok(f.router.state.messages[lead].deliveredAt);assert.ok(f.router.state.messages[follower].deliveredAt);
 }finally{f.close();}
});
test('decision answers persist while the original sender is updating and are dispatched after recovery',async()=>{
 const f=fixture();try{f.setTask('running');const decision=await f.router.requestDecision({from,to,question:'choose',options:['A','B']});
 f.router.backendRequest=async(app,route,...rest)=>{if(app==='codex')throw Object.assign(Error('updating'),{status:503,code:'BUILD_UNSUPPORTED',dispatchNotStarted:true});return f.backendRequest(app,route,...rest);};
 const answer=await f.router.answerDecision({from:to,decisionId:decision.id,answer:'A'});assert.equal(answer.status,'answered');assert.equal(f.router.state.jobs[answer.answerMessageId].status,'queued');await f.tick();assert.equal(f.router.state.jobs[answer.answerMessageId].status,'queued');
 f.router.backendRequest=f.backendRequest;await f.tick();assert.equal(f.router.state.jobs[answer.answerMessageId].status,'delivered');assert.equal((await f.router.answerDecision({from:to,decisionId:decision.id,answer:'A'})).answerMessageId,answer.answerMessageId);
 }finally{f.close();}
});
test('peer request automatically returns one final reply, delivers while busy, and cannot form a reply loop', async () => {
  const f = fixture(); try {
    f.setTask('running');
    const message = await f.router.send({ from, to, text: 'ping', messageId: 'm' });
    f.setBusy(true); await f.tick(); assert.equal(f.sends.length, 1);
    f.setBusy(false); await f.tick();f.setBusy(true);f.setTurn('delivery-turn');await f.router.acknowledge({from:to,messageId:message.id});f.setBusy(false);f.setTask('completed');await f.tick();await f.tick();
    assert.equal(f.sends.length, 2);
    assert.equal(f.router.state.messages[message.id].status, 'replied');
    const inbox = f.router.receive(from); assert.equal(inbox.messages[0].text, 'PEER_ACK'); assert.equal(inbox.messages[0].expectReply, false);
    assert.equal(f.router.receive(from, inbox.cursor).messages.length, 0);
  } finally { f.close(); }
});
test('a completed but unacknowledged or different native turn is never auto-forwarded as the answer',async()=>{
  const f=fixture();try{
    const m=await f.router.send({from,to,text:'queued task'});await f.tick();await f.tick();
    assert.equal(m.status,'awaiting_ack');assert.equal(f.router.receive(from).messages.length,0);
    await f.router.reply({from:to,messageId:m.id,text:'explicitly reviewed answer'});assert.equal(f.router.receive(from).messages.length,1);
  }finally{f.close();}
});
test('decision validates recipient/options and persists an answer for the original sender', async () => {
  const f = fixture(); try {
    const decision = await f.router.requestDecision({ from, to, question: 'choose', options: ['A', 'B'], messageId: 'd' });
    await assert.rejects(f.router.answerDecision({ from, decisionId: decision.id, answer: 'A' }), /designated/);
    await assert.rejects(f.router.answerDecision({ from: to, decisionId: decision.id, answer: 'C' }), /offered/);
    await f.router.answerDecision({ from: to, decisionId: decision.id, answer: 'A' });
    await f.router.answerDecision({ from: to, decisionId: decision.id, answer: 'A' });
    assert.equal(f.router.receive(from).messages.length, 1);
    assert.equal(f.router.receive(from).messages[0].kind, 'decision_answer');
    assert.equal(f.router.state.decisions[decision.id].answer, 'A');
  } finally { f.close(); }
});
test('a recipient can decline every option with a reason, which closes the decision and reaches the sender', async () => {
  const f = fixture(); try {
    const decision = await f.router.requestDecision({ from, to, question: 'choose', options: ['A', 'B'] });
    await assert.rejects(f.router.answerDecision({ from, decisionId: decision.id, decline: true, context: 'x' }), /designated/);
    await assert.rejects(f.router.answerDecision({ from: to, decisionId: decision.id, decline: true }), /context/);
    await assert.rejects(f.router.answerDecision({ from: to, decisionId: decision.id, decline: true, answer: 'A', context: 'x' }), /not both/);
    await f.router.answerDecision({ from: to, decisionId: decision.id, decline: true, context: 'neither is safe' });
    await f.router.answerDecision({ from: to, decisionId: decision.id, decline: true, context: 'neither is safe' });
    await assert.rejects(f.router.answerDecision({ from: to, decisionId: decision.id, answer: 'A' }), /Already answered/);
    await assert.rejects(f.router.withdrawDecision({ from, decisionId: decision.id, reason: 'late' }), /already declined/);
    const inbox = f.router.receive(from).messages;
    assert.equal(inbox.length, 1); assert.equal(inbox[0].kind, 'decision_answer'); assert.match(inbox[0].text, /所有选项都不选.*neither is safe/);
    assert.equal(decision.status, 'declined'); assert.equal(decision.answer, undefined);
    await f.tick();
    assert.equal(f.router.state.jobs[decision.messageId].skippedReason, 'decision_already_answered');
    assert.equal(f.sends.length, 1); assert.equal(f.sends[0].app, 'codex');
  } finally { f.close(); }
});
test('the sender can withdraw a decision: unsent it never goes out, sent it is followed by one notice', async () => {
  const f = fixture(); try {
    const unsent = await f.router.requestDecision({ from, to, question: 'choose', options: ['A', 'B'] });
    await assert.rejects(f.router.withdrawDecision({ from: to, decisionId: unsent.id, reason: 'x' }), /Only the chat that asked/);
    await assert.rejects(f.router.withdrawDecision({ from, decisionId: unsent.id }), /reason/);
    await f.router.withdrawDecision({ from, decisionId: unsent.id, reason: 'solved' });
    await f.tick(); assert.equal(f.sends.length, 0); assert.equal(unsent.status, 'withdrawn');
    await assert.rejects(f.router.answerDecision({ from: to, decisionId: unsent.id, answer: 'A' }), { code: 'DECISION_WITHDRAWN', status: 409 });
    const sent = await f.router.requestDecision({ from, to, question: 'again', options: ['A', 'B'] });
    await f.tick(); assert.equal(f.sends.length, 1);
    await f.router.withdrawDecision({ from, decisionId: sent.id, reason: 'solved' });
    await f.router.withdrawDecision({ from, decisionId: sent.id, reason: 'solved' });
    await f.tick(); assert.equal(f.sends.length, 2); assert.match(f.sends[1].body.prompt, /已撤回这条决策.*solved/);
  } finally { f.close(); }
});
test('a decision withdrawn while its sender is being checked is not sent', async () => {
  const f = fixture(); try {
    const decision = await f.router.requestDecision({ from, to, question: 'choose', options: ['A', 'B'] });
    const validate = f.router.validate.bind(f.router);
    f.router.validate = async who => { f.router.validate = validate; await f.router.withdrawDecision({ from, decisionId: decision.id, reason: 'solved' }); return validate(who); };
    await f.tick(); assert.equal(decision.status, 'withdrawn'); assert.equal(f.sends.length, 0);
  } finally { f.close(); }
});
test('stable message IDs deduplicate and uncertain native mutations are never replayed', async () => {
  const f = fixture(); try {
    const first = await f.router.send({ from, to, text: 'ping', messageId: 'm' });
    const duplicate = await f.router.send({ to, from, messageId: 'm', text: 'ping' }); assert.equal(first.id, duplicate.id);
    await assert.rejects(f.router.send({ from, to, text: 'different', messageId: 'm' }), /reused/);
    f.setUnknown(true); await f.tick(); await f.tick(); assert.equal(f.sends.length, 1); assert.equal(f.router.state.jobs[first.id].status, 'unknown');
    const restored = new PeerRouter({ directory: f.directory, backendRequest: f.backendRequest, pollMs: 1e9 });
    try { await restored.tick(); assert.equal(f.sends.length, 1); } finally { restored.close(); }
  } finally { f.close(); }
});

test('DeepSeek participates in routing and app identity separates identical thread IDs', async () => {
  const f=fixture();try{
    const codex={app:'codex',threadId:'same-id'},deepseek={app:'deepseek',threadId:'same-id'};
    const message=await f.router.send({from:codex,to:deepseek,text:'ping',messageId:'m'});
    await f.router.reply({from:deepseek,messageId:message.id,text:'deepseek ack'});
    assert.equal(f.router.receive(codex).messages[0].from.app,'deepseek');
    assert.equal(f.router.receive(deepseek).messages[0].from.app,'codex');
    const decision=await f.router.requestDecision({from:deepseek,to:codex,question:'choose',options:['A','B']});
    await f.router.answerDecision({from:codex,decisionId:decision.id,answer:'A'});
    assert.equal(f.router.receive(deepseek).messages.at(-1).kind,'decision_answer');
  }finally{f.close();}
});
test('delivery and a candidate native turn never claim consumption; only the addressed recipient can ack',async()=>{
  const f=fixture();try{
    f.setTask('running');const m=await f.router.send({from,to,text:'v2 task',taskVersion:'spec.md@sha256:v2'});await f.tick();
    assert.equal(m.status,'delivered');assert.equal(m.consumption.status,'unconfirmed');
    f.setTurn('turn-A');await f.tick();assert.equal(m.observedNativeTurnId,'turn-A');assert.equal(m.consumption.status,'unconfirmed');
    await assert.rejects(f.router.acknowledge({from,messageId:m.id}),/recipient/);
    f.setBusy(true);const ack=await f.router.acknowledge({from:to,messageId:m.id});
    assert.equal(ack.consumption.turnId,'turn-A');assert.deepEqual(ack.receipt.consumedMessageIds,[m.id]);assert.equal(m.status,'consumed');
  }finally{f.close();}
});
test('explicit reply racing final completion produces one reply, with version and consumption receipt',async()=>{
  const f=fixture();try{
    f.setTask('running');const m=await f.router.send({from,to,text:'task',taskVersion:'spec@v2'});await f.tick();f.setTask('completed');
    await Promise.all([f.router.reply({from:to,messageId:m.id,text:'explicit'}),f.tick()]);await f.tick();
    const replies=f.router.receive(from).messages;assert.equal(replies.length,1);assert.equal(replies[0].text,'explicit');assert.equal(replies[0].taskVersion,'spec@v2');assert.deepEqual(replies[0].receipt.consumedMessageIds,[m.id]);
  }finally{f.close();}
});
test('same acknowledged turn explicit send suppresses automatic final forwarding, other turns do not',async()=>{
  for(const sameTurn of [true,false]){
    const f=fixture();try{
      f.setTask('running');const m=await f.router.send({from,to,text:'task'});await f.tick();
      f.setBusy(true);f.setTurn('turn-A');await f.router.acknowledge({from:to,messageId:m.id});f.setTurn(sameTurn?'turn-A':'turn-B');
      const outbound=await f.router.send({from:to,to:from,text:'explicit send',expectReply:false});
      await new Promise(resolve=>setImmediate(resolve)); // turn correlation runs after durable acceptance
    assert.equal(m.autoReplySuppressedBy,sameTurn?outbound.id:undefined);
      f.setBusy(false);f.setTask('completed');await f.tick();
      assert.equal(Boolean(m.replyMessageId),false);
      assert.equal(m.status,sameTurn?'completed':'awaiting_ack');
    }finally{f.close();}
  }
});
test('notifications reject replies, retain source/version at the start and share a fixed guide',async()=>{
  const f=fixture();try{
    const m=await f.router.send({from,to,text:'notice',expectReply:false,taskVersion:'spec@v3'});
    const prompt=f.router.prompt(m);assert.ok(prompt.startsWith('[bridge '));assert.ok(prompt.includes('"expectReply":false'));assert.ok(prompt.includes('"taskVersion":"spec@v3"'));
    assert.ok(fs.existsSync(path.join(f.directory,'peer-guide-v2.md')));assert.equal(fs.existsSync(path.join(f.directory,`message-${m.id}.md`)),false);
    await assert.rejects(f.router.reply({from:to,messageId:m.id,text:'loop'}),/expectReply=false/);await f.tick();await f.tick();assert.equal(f.router.receive(from).messages.length,0);
  }finally{f.close();}
});
test('health returns native probe failures with a previous success and repair hint',async()=>{
  const f=fixture();try{
    const first=await f.router.health('codex');assert.equal(first.results[0].ok,true);
    f.router.backendRequest=async()=>{throw Error('missing desktop pipe');};
    f.advanceHealth();const second=await f.router.health('codex');assert.equal(second.results[0].ok,false);assert.equal(second.results[0].lastSuccessAt,first.results[0].lastSuccessAt);assert.match(second.results[0].repair,/Transient/);assert.equal(second.results[0].failedStep,'service_http');
  }finally{f.close();}
});
test('health subscriptions notify once per transition, persist baseline, and skip protected chats',async()=>{
  const f=fixture();try{
    f.router.state.healthSubscribers={one:{who:from},protected:{who:{app:'codex',threadId:'protected'}}};
    fs.writeFileSync(path.join(f.directory,'protected-threads.json'),JSON.stringify({threadIds:['protected']}));
    await f.router.health('codex');f.router.backendRequest=async()=>{throw Error('offline');};
    for(let i=0;i<3;i++){f.advanceHealth();await f.router.health('codex');}await f.router.health('codex');
    assert.equal(f.router.receive(from).messages.length,1);assert.equal(f.router.receive(from).messages[0].expectReply,false);
    assert.equal(f.router.receive({app:'codex',threadId:'protected'}).messages.length,0);
    f.router.backendRequest=f.backendRequest;f.advanceHealth();await f.router.health('codex');assert.equal(f.router.receive(from).messages.length,2);
    await f.router.save();const restored=new PeerRouter({directory:f.directory,backendRequest:f.backendRequest,pollMs:1e9});
    try{await restored.health('codex');assert.equal(restored.receive(from).messages.length,2);}finally{restored.close();}
  }finally{f.close();}
});
test('unloaded chats remain valid recipients when native model settings have no connected client',async()=>{
  const f=fixture();try{
    f.router.backendRequest=async(app,route,...args)=>{if(route.endsWith('/settings'))throw Error('no-client-found');return f.backendRequest(app,route,...args);};
    const message=await f.router.send({from,to,text:'wake unloaded recipient'});assert.equal(message.status,'queued');
  }finally{f.close();}
});

test('health notices never wake archived recipients and expire only known-unsent health jobs',async()=>{
  const f=fixture();try{
    f.router.state.healthSubscribers={one:{who:to}};
    f.router.recordHealth({app:'codex',ok:false},'failure');
    f.router.recordHealth({app:'codex',ok:true},'recovery');
    const notices=f.router.receive(to).messages;
    const ordinary=await f.router.send({from,to,text:'explicit collaboration'});
    f.router.state.jobs[notices[1].id].status=notices[1].status='unknown';
    f.router.backendRequest=async(app,route,...rest)=>route.startsWith('/v1/threads/')?{thread:{archived:true,status:{type:'idle'}}}:f.backendRequest(app,route,...rest);
    await f.router.processJob(f.router.state.jobs[notices[0].id]);
    assert.equal(f.sends.length,0);assert.deepEqual(f.router.state.healthSubscribers,{});
    assert.equal(notices[0].status,'expired');assert.equal(f.router.state.jobs[notices[0].id].skippedReason,'health_recipient_archived');
    assert.equal(notices[1].status,'unknown');assert.equal(f.router.state.jobs[ordinary.id].status,'queued');
    await f.router.save();const restored=new PeerRouter({directory:f.directory,backendRequest:f.backendRequest,pollMs:1e9});
    try{assert.deepEqual(restored.state.healthSubscribers,{});assert.equal(restored.state.messages[notices[0].id].status,'expired');}finally{restored.close();}
    await assert.rejects(f.router.setHealthSubscription({from:to,subscribe:true}),/Archived/);
  }finally{f.close();}
});

test('offline unsubscribe cancels queued health notices and does not retry uncertain or dispatched work',async()=>{
  const f=fixture();try{
    f.router.state.healthSubscribers={one:{who:to}};
    for(let i=0;i<4;i++)f.router.recordHealth({app:'codex',ok:false},'failure');
    const notices=f.router.receive(to).messages;
    for(const [i,status] of [[1,'unknown'],[2,'dispatching'],[3,'delivered']])f.router.state.jobs[notices[i].id].status=notices[i].status=status;
    f.router.backendRequest=async()=>{throw Error('desktop offline');};
    await f.router.setHealthSubscription({from:to,subscribe:false});
    assert.deepEqual(f.router.state.healthSubscribers,{});assert.equal(notices[0].status,'expired');
    assert.deepEqual(notices.slice(1).map(m=>m.status),['unknown','dispatching','delivered']);
  }finally{f.close();}
});

test('health delivery rechecks unsubscribe after a slow native read and applies changed app filters',async()=>{
  const f=fixture();try{
    f.router.state.healthSubscribers={one:{who:to}};
    f.router.recordHealth({app:'codex',ok:false},'failure');
    const notice=f.router.receive(to).messages[0];let release,started;
    const entered=new Promise(resolve=>{started=resolve;});
    f.router.backendRequest=async()=>{started();return new Promise(resolve=>{release=resolve;});};
    const pending=f.router.processJob(f.router.state.jobs[notice.id]);await entered;
    await f.router.setHealthSubscription({from:to,subscribe:false});release({thread:{status:{type:'idle'}}});await pending;
    assert.equal(f.sends.length,0);assert.equal(notice.status,'expired');
    f.router.state.healthSubscribers={one:{who:to}};
    f.router.recordHealth({app:'codex',ok:false},'failure');
    const filtered=f.router.receive(to).messages.at(-1);
    f.router.state.healthSubscribers.one.apps=['claude'];
    await f.router.processJob(f.router.state.jobs[filtered.id]);assert.equal(filtered.status,'expired');
    f.router.state.healthSubscribers.one.apps=null;
    f.router.recordHealth({app:'codex',ok:false},'failure');
    const protectedNotice=f.router.receive(to).messages.at(-1);
    fs.writeFileSync(path.join(f.directory,'protected-threads.json'),JSON.stringify({threadIds:[to.threadId]}));
    await f.router.processJob(f.router.state.jobs[protectedNotice.id]);assert.equal(protectedNotice.status,'expired');
  }finally{f.close();}
});
test('legacy unconfirmed messages do not inflate current pending consumption counts; archive is not ack',async()=>{
  const f=fixture();try{
    const m=await f.router.send({from,to,text:'old notice',expectReply:false});await f.tick();delete m.protocolVersion;delete m.consumption;
    const receipt=f.router.receipt(to,null);assert.equal(receipt.unconfirmedDeliveredCount,0);assert.equal(receipt.legacyUnconfirmedCount,1);
    await assert.rejects(async()=>f.router.archiveMessages({from,messageIds:[m.id],reason:'wrong inbox'}),/recipient/);
    const result=f.router.archiveMessages({from:to,messageIds:[m.id],reason:'Historical completed notice'});
    assert.equal(result.consumptionUnchanged,true);assert.equal(m.consumption,undefined);assert.equal(result.receipt.legacyUnconfirmedCount,0);
    assert.equal(f.router.receive(to).messages.length,0);assert.equal(f.router.receive(to,'',true).messages.length,1);
    assert.equal(f.router.receive(to,'',true,true).messages[0].text,undefined);
    assert.equal(f.router.receive(to,m.id).messages.length,0);
  }finally{f.close();}
});
test('archiving is atomic and cannot hide active or uncertain work',async()=>{
  const f=fixture();try{
    const done=await f.router.send({from,to,text:'completed notice',expectReply:false});await f.tick();f.setTask('running');const active=await f.router.send({from,to,text:'active'});await f.tick();
    assert.throws(()=>f.router.archiveMessages({from:to,messageIds:[done.id,active.id],reason:'must fail atomically'}),/terminal/);assert.equal(done.archivedAt,undefined);assert.equal(active.consumption.status,'unconfirmed');
  }finally{f.close();}
});

test('same-app messages and decision requests are rejected across all harnesses; cross-app traffic is unaffected',async()=>{
 const f=fixture();try{
  for(const app of ['claude','codex','deepseek','antigravity']){
   const a={app,threadId:app==='claude'?'local_x':'x'},b={app,threadId:app==='claude'?'local_y':'y'};
   await assert.rejects(f.router.send({from:a,to:b,text:'hi'}),err=>err.code==='SAME_APP_FORBIDDEN'&&err.status===400&&(app!=='antigravity'||/ANTIGRAVITY_AGENTAPI_EXE/.test(err.message)));
   await assert.rejects(f.router.requestDecision({from:a,to:b,question:'q',options:['x','y']}),{code:'SAME_APP_FORBIDDEN'});
  }
  assert.equal(Object.keys(f.router.state.messages).length,0);assert.equal(Object.keys(f.router.state.decisions).length,0);
  const m=await f.router.send({from,to,text:'cross-app'});assert.equal(m.to.app,'claude');
 }finally{f.close();}
});

test('app-prefixed threadIds, nonexistent threads and remote/non-desktop Codex threads are rejected before enqueue with dispatchNotStarted=true', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-router-recipient-'));
  const remoteId = '01a21268-b0a5-74f0-aa57-e3ae9c50239a';
  let senderMissing = false;
  const backendRequest = async (app, route, method) => {
    if (method === 'POST') return {id: 'task-ok', status: 'completed', completionEvidence: 'native-input-accepted'};
    if (route === `/v1/threads/${remoteId}`) {
      return {thread: {id: remoteId, kind: 'codex', hostId: 'remote-control:env_e_6a42b6930fa88324b6aca9e7e9072c33', status: {type: 'idle'}}};
    }
    if (route === '/v1/threads/durable-1') {
      return {thread: {id: 'durable-1', kind: 'codex', hostId: 'durable', status: {type: 'idle'}}};
    }
    if (route === '/v1/threads/web-chat-1') {
      return {thread: {id: 'web-chat-1', kind: 'chatgpt', status: {type: 'idle'}}};
    }
    if (route === '/v1/threads/unloaded-local') {
      return {thread: {id: 'unloaded-local', kind: 'codex', hostId: 'local', status: {type: 'notLoaded'}}};
    }
    if (route === '/v1/threads/unmaterialized-local') {
      throw Object.assign(new Error('Thread unmaterialized-local is not materialized yet; thread/turns/list is unavailable before first user message'), {status: 502});
    }
    if (route === '/v1/threads/window-closed-local') {
      throw Object.assign(new Error('Codex is running without its window'), {status: 503, code: 'CODEX_WINDOW_CLOSED', dispatchNotStarted: true});
    }
    if (route === '/v1/threads/missing-codex') {
      throw Object.assign(new Error('No Codex thread found for threadId: missing-codex. Hosts without a readable match: local'), {status: 502});
    }
    if (route === '/v1/threads/missing-claude') {
      throw Object.assign(new Error('Claude session not found'), {status: 502});
    }
    if (route === '/v1/threads/missing-deepseek') {
      throw Object.assign(new Error('session "missing-deepseek" not found'), {status: 502});
    }
    if (route === '/v1/threads/missing-agy') {
      throw Object.assign(new Error('Antigravity conversation missing-agy not found'), {status: 404, code: 'THREAD_NOT_FOUND'});
    }
    if (senderMissing && route === '/v1/threads/ephemeral-sender') {
      throw Object.assign(new Error('Claude session not found'), {status: 404, code: 'THREAD_NOT_FOUND'});
    }
    return {thread: {id: route.split('/').at(-1), kind: app, hostId: 'local', status: {type: 'idle'}}, turns: []};
  };
  const running = await startRouter({directory, port: 0, backendRequest});
  running.router.tick = async () => {};
  const router = running.router;
  try {
    // 1. <app>: prefixed threadIds rejected explicitly before enqueue (matching & mismatched).
    await assert.rejects(
      router.requestDecision({
        from: {app: 'codex', threadId: '01a21379'},
        to: {app: 'claude', threadId: 'claude:local_47a2ef72-6b98-4ebd-a455-98def5311beb'},
        question: 'Continue?',
        options: ['Yes', 'No'],
      }),
      error => error.code === 'INVALID_THREAD_ID' && error.status === 400 && error.dispatchNotStarted === true && /local_47a2ef72/.test(error.message),
    );
    await assert.rejects(
      router.send({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId: 'claude:local_2'}, text: 'wrong prefix'}),
      {code: 'INVALID_THREAD_ID', status: 400, dispatchNotStarted: true},
    );

    // 2. Durable/non-desktop Codex threads and remote decision requests are rejected before enqueue.
    await assert.rejects(
      router.send({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId: 'durable-1'}, text: 'durable cloud'}),
      error => error.code === 'REMOTE_THREAD_READ_ONLY' && error.status === 400 && error.dispatchNotStarted === true && /durable/.test(error.message),
    );
    await assert.rejects(
      router.requestDecision({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId: remoteId}, question: 'Q', options: ['A', 'B']}),
      error => error.code === 'REMOTE_DECISION_UNSUPPORTED' && error.status === 400 && error.dispatchNotStarted === true && /remote-control:/.test(error.message),
    );
    await assert.rejects(
      router.requestDecision({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId: 'durable-1'}, question: 'Q', options: ['A', 'B']}),
      {code: 'REMOTE_THREAD_READ_ONLY', status: 400, dispatchNotStarted: true},
    );
    await assert.rejects(
      router.send({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId: 'web-chat-1'}, text: 'web'}),
      {code: 'RECIPIENT_NOT_DELIVERABLE', status: 400, dispatchNotStarted: true},
    );

    // 3. Nonexistent threads across all 4 adapters rejected before enqueue.
    for (const [app, threadId] of [['codex', 'missing-codex'], ['claude', 'missing-claude'], ['deepseek', 'missing-deepseek'], ['antigravity', 'missing-agy']]) {
      const sender = app === 'claude' ? {app: 'codex', threadId: 'local-c'} : {app: 'claude', threadId: 'local_1'};
      await assert.rejects(
        router.send({from: sender, to: {app, threadId}, text: 'hello'}),
        {code: 'RECIPIENT_NOT_DELIVERABLE', status: 404, dispatchNotStarted: true},
      );
    }

    // HTTP /v1/send surfaces dispatchNotStarted=true and code in JSON response, with empty queue.
    const httpRes = await fetch(`http://127.0.0.1:${running.server.address().port}/v1/send`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${router.state.token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId: 'durable-1'}, text: 'via http'}),
    });
    assert.equal(httpRes.status, 400);
    const httpBody = await httpRes.json();
    assert.equal(httpBody.code, 'REMOTE_THREAD_READ_ONLY');
    assert.equal(httpBody.dispatchNotStarted, true);
    assert.equal(httpBody.dispatchStage, 'notStarted');
    assert.equal(Object.keys(router.state.messages).length, 0);
    assert.equal(Object.keys(router.state.decisions).length, 0);

    // 4. reply and answerDecision also validate their target before mutating state or enqueueing.
    const inbound = await router.send({from: {app: 'claude', threadId: 'ephemeral-sender'}, to: {app: 'codex', threadId: 'local-c'}, text: 'ask'});
    const dec = await router.requestDecision({from: {app: 'claude', threadId: 'ephemeral-sender'}, to: {app: 'codex', threadId: 'local-c'}, question: 'pick', options: ['X', 'Y']});
    senderMissing = true;
    await assert.rejects(
      router.reply({from: {app: 'codex', threadId: 'local-c'}, messageId: inbound.id, text: 'answer'}),
      {code: 'RECIPIENT_NOT_DELIVERABLE', status: 404, dispatchNotStarted: true},
    );
    assert.equal(inbound.replyMessageId, undefined);
    await assert.rejects(
      router.answerDecision({from: {app: 'codex', threadId: 'local-c'}, decisionId: dec.id, answer: 'X'}),
      {code: 'RECIPIENT_NOT_DELIVERABLE', status: 404, dispatchNotStarted: true},
    );
    assert.equal(router.state.decisions[dec.id].status, 'pending');

    // 5. Valid queueable states (unloaded local, unmaterialized local, closed window) still enqueue cleanly.
    for (const threadId of ['unloaded-local', 'unmaterialized-local', 'window-closed-local']) {
      const queued = await router.send({from: {app: 'claude', threadId: 'local_1'}, to: {app: 'codex', threadId}, text: `to ${threadId}`});
      assert.equal(queued.status, 'queued');
    }
  } finally {
    await running.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('Codex remote-control/ssh/wsl threads accept bridge_send, track remote turn completion, and auto-forward final reply without local bridge_ack', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-router-rc-'));
  const remoteId = '01a21268-b0a5-74f0-aa57-e3ae9c50239a';
  const remoteHost = 'remote-control:env_e_6a42b6930fa88324b6aca9e7e9072c33';
  const posts = [];
  let remoteTaskStatus = 'running';
  const backendRequest = async (app, route, method, body) => {
    if (route.endsWith('/settings')) return {settings: {}};
    if (method === 'POST') {
      posts.push({app, route, body});
      return app === 'codex'
        ? {id: 'rc-task-1', status: 'running'}
        : {id: 'reply-task-1', status: 'completed', completionEvidence: 'native-input-accepted'};
    }
    if (route === '/v1/tasks/rc-task-1') {
      return remoteTaskStatus === 'completed'
        ? {id: 'rc-task-1', status: 'completed', turnId: 'rc-turn-9', result: 'Remote MSI Codex completed verification.'}
        : {id: 'rc-task-1', status: 'running'};
    }
    if (route === '/v1/tasks/reply-task-1') {
      return {id: 'reply-task-1', status: 'completed', completionEvidence: 'native-input-accepted'};
    }
    if (route === `/v1/threads/${remoteId}`) {
      return {thread: {id: remoteId, kind: 'codex', hostId: remoteHost, status: {type: 'idle'}}, turns: []};
    }
    return {thread: {id: route.split('/').at(-1), kind: app, hostId: 'local', status: {type: 'idle'}}, turns: []};
  };
  const router = new PeerRouter({directory, backendRequest, pollMs: 1e9, coalesce: null, skillState: () => ({state: 'missing'})});
  const tick = router.tick.bind(router);
  router.tick = async () => {};
  try {
    const sender = {app: 'antigravity', threadId: '737a3d3d-8950-4646-a94c-10c7fc8222f3'};
    const msg = await router.send({from: sender, to: {app: 'codex', threadId: remoteId}, text: 'check UE capture', expectReply: true});
    assert.equal(msg.remoteHostId, remoteHost);
    assert.equal(msg.responseMode, 'remote-turn');

    await tick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].app, 'codex');
    assert.equal(posts[0].body.hostId, remoteHost);
    assert.equal(posts[0].body.trackTurnCompletion, true);
    assert.match(posts[0].body.prompt, /"deliveryMode":"remote-control"/);
    assert.match(posts[0].body.prompt, /请勿调用 bridge_ack 或 bridge_reply/);
    assert.doesNotMatch(posts[0].body.prompt, /桌面通信指南：/);

    remoteTaskStatus = 'completed';
    await tick(); // Completes remote task and enqueues automatic reply back to sender
    await tick(); // Delivers automatic reply to sender
    assert.equal(msg.consumption.evidence, 'remote-control-turn-completed');
    assert.equal(msg.consumption.turnId, 'rc-turn-9');
    assert.equal(msg.status, 'replied');
    const inbox = router.receive(sender);
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].text, 'Remote MSI Codex completed verification.');
    assert.equal(inbox.messages[0].expectReply, false);
  } finally {
    router.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

function deletionFixture(t) {
  const f = fixture();
  const archiveDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-router-archive-'));
  f.router.archiveDirectory = archiveDirectory;
  t.after(() => { f.close(); fs.rmSync(archiveDirectory, { recursive: true, force: true }); });
  return { ...f, archiveDirectory };
}
test('an owner conclusion makes an unknown outcome reviewable, archivable and deletable without resending it', async t => {
  const f = deletionFixture(t);
  const lost = await f.router.send({ from, to, text: 'maybe delivered', expectReply: false, messageId: 'lost-1' });
  f.setUnknown(true); await f.tick(); await f.tick();
  assert.equal(f.router.delivery(lost).stage, 'unknown');
  const sent = f.sends.length;
  assert.equal(f.router.deleteMessages({ messageIds: [lost.id] }).skipped[0].reason, 'outcome unknown and not reviewed by the owner');
  assert.throws(() => f.router.archiveMessages({ from: to, messageIds: [lost.id], reason: 'tidy' }), /Only terminal messages/);
  assert.throws(() => f.router.reviewMessage({ id: lost.id, outcome: 'resend' }), /outcome must be/);
  assert.throws(() => f.router.reviewMessage({ id: lost.id, archive: true }), /outcome must be/);
  const done = await f.router.send({ from, to, text: 'fine', expectReply: false }); f.setUnknown(false); await f.tick();
  assert.throws(() => f.router.reviewMessage({ id: done.id, outcome: 'ignored' }), /Only messages that need a check/);
  // Until checked, a machine's state slot lists it for its owner's console; once checked, only its count stays.
  assert.deepEqual(f.router.remote.stateSummary().queue.attention.map(m => m.id), [lost.id]);
  const recorded = f.router.reviewMessage({ id: lost.id, outcome: 'confirmed_not_delivered', note: ' target chat shows nothing ' });
  assert.deepEqual([f.router.remote.stateSummary().queue.attention, f.router.remote.stateSummary().queue.counts.unknown], [[], 1]);
  assert.equal(recorded.delivery.stage, 'unknown', 'the job keeps its state');
  assert.deepEqual([recorded.delivery.review.outcome, recorded.delivery.review.note], ['confirmed_not_delivered', 'target chat shows nothing']);
  await f.tick(); await f.tick();
  assert.equal(f.sends.filter(send => send.key?.includes(lost.id) || send.body?.text?.includes?.('maybe delivered')).length <= sent, true);
  assert.equal(f.router.state.jobs[lost.id].status, 'unknown', 'a review never retries the job');
  assert.equal(f.router.reviewMessage({ id: lost.id, clear: true }).delivery.review, undefined);
  f.router.reviewMessage({ id: lost.id, outcome: 'ignored' });
  assert.ok(f.router.reviewMessage({ id: lost.id, archive: true }).delivery.archivedAt);
  assert.throws(() => f.router.reviewMessage({ id: lost.id, clear: true }), /archived review cannot be withdrawn/);
  assert.deepEqual(f.router.archiveMessages({ from: to, messageIds: [lost.id], reason: 'tidy' }).archivedMessageIds, [lost.id]);
  const applied = f.router.deleteMessages({ messageIds: [lost.id], apply: true, reason: 'owner reviewed' });
  assert.equal(applied.deleted, 1);
  assert.equal(JSON.parse(fs.readFileSync(applied.archive, 'utf8')).records[0].message.review.outcome, 'ignored');
});
test('the review route is an admin route and no MCP tool reaches it', async () => {
  const router = fs.readFileSync(new URL('../../src/mcp/peer-router.mjs', import.meta.url), 'utf8');
  assert.match(router, /case '\/v1\/admin\/review-message':return reply\(200,router\.reviewMessage\(data\)\);/);
  for (const file of ['peer-call.mjs', 'peer-catalog.mjs', 'remote-peers.mjs'])
    assert.doesNotMatch(fs.readFileSync(new URL('../../src/mcp/' + file, import.meta.url), 'utf8'), /review-message|reviewMessage/, file);
});

test('owner deletion previews first, archives before deleting, and keeps unfinished work', async t => {
  const f = deletionFixture(t);
  const done = await f.router.send({ from, to, text: 'finished notice', expectReply: false, messageId: 'notice-1' }); await f.tick();
  f.setTask('running'); const active = await f.router.send({ from, to, text: 'still running', expectReply: false }); await f.tick();
  const preview = f.router.deleteMessages({ messageIds: [done.id, active.id, 'missing'] });
  assert.equal(preview.apply, false); assert.equal(preview.deleted, 0);
  assert.deepEqual(preview.deletable.map(row => row.id), [done.id]);
  assert.equal(preview.deletable[0].text, undefined, 'previews never carry message text');
  assert.deepEqual(preview.skipped.map(row => row.id).sort(), [active.id, 'missing'].sort());
  assert.ok(f.router.state.messages[done.id], 'a preview changes nothing');
  const applied = f.router.deleteMessages({ messageIds: [done.id, active.id], apply: true, reason: 'test cleanup' });
  assert.equal(applied.deleted, 1);
  const archived = JSON.parse(fs.readFileSync(applied.archive, 'utf8'));
  assert.equal(path.dirname(applied.archive), f.archiveDirectory);
  assert.equal(archived.reason, 'test cleanup'); assert.equal(archived.records[0].message.text, 'finished notice');
  assert.equal(f.router.state.messages[done.id], undefined); assert.equal(f.router.state.jobs[done.id], undefined);
  assert.ok(f.router.state.messages[active.id], 'unfinished work stays');
  // The idempotency key survives as a hash-only tombstone: no replay, no content kept.
  const tombstone = f.router.state.keys[`${from.app}:${from.threadId}:notice-1`];
  assert.equal(tombstone.fingerprint, undefined); assert.match(tombstone.fingerprintSha256, /^[0-9a-f]{64}$/); assert.ok(tombstone.deletedAt);
  await assert.rejects(f.router.send({ from, to, text: 'finished notice', expectReply: false, messageId: 'notice-1' }), error => error.code === 'MESSAGE_DELETED' && error.status === 410);
  await assert.rejects(f.router.send({ from, to, text: 'different text', expectReply: false, messageId: 'notice-1' }), error => error.status === 409);
  // The router reloads tombstones without tripping over the missing message.
  assert.doesNotThrow(() => new PeerRouter({ directory: f.directory, backendRequest: f.backendRequest, pollMs: 1e9, skillState: () => ({ state: 'missing' }) }).close());
});
test('prune selects by age and chat, skips protected chats, and needs exactly one selector', async t => {
  const f = deletionFixture(t);
  const other = { app: 'claude', threadId: 'b' };
  const old = await f.router.send({ from, to, text: 'old', expectReply: false });
  const recent = await f.router.send({ from, to, text: 'recent', expectReply: false });
  const elsewhere = await f.router.send({ from, to: other, text: 'old elsewhere', expectReply: false });
  await f.tick();
  for (const m of [old, elsewhere]) m.createdAt = new Date(Date.now() - 40 * 86400000).toISOString();
  assert.throws(() => f.router.deleteMessages({}), /either messageIds or olderThanDays/);
  assert.throws(() => f.router.deleteMessages({ messageIds: [old.id], olderThanDays: 30 }), /either messageIds or olderThanDays/);
  assert.throws(() => f.router.deleteMessages({ olderThanDays: 0 }), /at least 1/);
  assert.deepEqual(f.router.deleteMessages({ olderThanDays: 30 }).deletable.map(row => row.id).sort(), [old.id, elsewhere.id].sort());
  assert.deepEqual(f.router.deleteMessages({ olderThanDays: 30, thread: other }).deletable.map(row => row.id), [elsewhere.id]);
  fs.writeFileSync(path.join(f.directory, 'protected-threads.json'), JSON.stringify({ threadIds: [other.threadId] }));
  const result = f.router.deleteMessages({ olderThanDays: 30, apply: true });
  assert.equal(result.deleted, 1); assert.equal(f.router.state.messages[old.id], undefined);
  assert.ok(f.router.state.messages[elsewhere.id]); assert.ok(f.router.state.messages[recent.id]);
  assert.equal(result.skipped.find(row => row.id === elsewhere.id).reason, 'protected chat');
});
test('a message and its reply are deleted together or not at all', async t => {
  const f = deletionFixture(t);
  const question = await f.router.send({ from, to, text: 'question' }); await f.tick();
  const answer = await f.router.reply({ from: to, messageId: question.id, text: 'answer' });
  f.setTask('running'); await f.tick();
  const blocked = f.router.deleteMessages({ messageIds: [question.id] });
  assert.equal(blocked.deletable.length, 0);
  assert.deepEqual(blocked.skipped.map(row => row.id).sort(), [question.id, answer.id].sort());
  f.setTask('completed'); await f.tick();
  // The question still waits for its turn evidence; once that finishes the pair can go.
  assert.equal(f.router.deleteMessages({ messageIds: [answer.id] }).skipped.find(row => row.id === question.id).reason, 'job is awaiting_ack');
  f.router.state.jobs[question.id].status = 'completed';
  const applied = f.router.deleteMessages({ messageIds: [answer.id], apply: true });
  assert.equal(applied.deleted, 2);
  assert.equal(f.router.state.messages[question.id], undefined); assert.equal(f.router.state.messages[answer.id], undefined);
});

test('a burst of notifications from one chat reaches the recipient as one input; each keeps its ID and ack', async () => {
  const f = fixture();
  try {
    f.router.coalesce = { quietMs: 60000, maxHoldMs: 120000, maxMessages: 20 };
    const first = await f.router.send({ from, to, text: 'step 1 done', expectReply: false });
    await f.tick();
    assert.equal(f.sends.length, 1, 'the first message of a burst goes out at once');
    const rest = [];
    for (const text of ['step 2 done', 'step 3 done', 'step 3 done']) rest.push(await f.router.send({ from, to, text, expectReply: false }));
    await f.tick();
    assert.equal(f.sends.length, 1, 'the follow-ups wait for the sender to go quiet');
    for (const m of rest) assert.equal(f.router.state.jobs[m.id].status, 'queued');
    // Quiet long enough: one input carries all three, in order, under a batch header.
    for (const m of rest) m.createdAt = new Date(Date.now() - 61000).toISOString();
    f.router.lastPairDispatch.clear();
    await f.tick();
    assert.equal(f.sends.length, 2);
    const prompt = f.sends[1].body.prompt;
    const header = JSON.parse(prompt.slice('[bridge '.length, prompt.indexOf(']\n')));
    assert.equal(header.kind, 'batch');
    assert.deepEqual(header.messageIds, rest.map(m => m.id));
    assert.ok(prompt.indexOf('step 2 done') < prompt.indexOf('step 3 done'));
    assert.match(f.sends[1].key, new RegExp(rest[0].id));
    // Followers mirror the native task of the message that carried them (here it completes at once).
    const lead = f.router.state.jobs[rest[0].id];
    for (const m of rest) {
      assert.equal(f.router.state.jobs[m.id].status, lead.status);
      assert.equal(f.router.state.jobs[m.id].taskId, lead.taskId);
      assert.ok(f.router.state.messages[m.id].deliveredAt);
    }
    assert.equal(f.router.state.messages[rest[1].id].batchedWith, rest[0].id);
    // One ack call covers the whole batch.
    const acked = await f.router.acknowledge({ from: to, messageIds: rest.map(m => m.id) });
    assert.equal(acked.acknowledged, 3);
    for (const m of rest) assert.equal(f.router.state.messages[m.id].consumption.status, 'acknowledged');
    for (const m of rest) assert.equal(f.router.state.jobs[m.id].status, 'completed');
    assert.equal(f.router.state.jobs[first.id].status, 'completed');
    // A request queued behind held notifications flushes them first, so order is kept.
    const notes = [await f.router.send({ from, to, text: 'note 1', expectReply: false }), await f.router.send({ from, to, text: 'note 2', expectReply: false })];
    const ask = await f.router.send({ from, to, text: 'please review', expectReply: true });
    await f.tick();
    assert.equal(f.sends.length, 3); assert.match(f.sends[2].body.prompt, /note 1[\s\S]*note 2/);
    await f.tick();
    assert.equal(f.sends.length, 4); assert.match(f.sends[3].body.prompt, /please review/);
    assert.notEqual(f.router.state.jobs[ask.id].status, 'queued');
    for (const m of notes) assert.equal(f.router.state.jobs[m.id].status, 'completed');
  } finally { f.close(); }
});

test('one bridge_reply text can answer several requests from the same chat', async () => {
  const f = fixture();
  try {
    const asks = [];
    for (const text of ['check A', 'check B']) asks.push(await f.router.send({ from, to, text, expectReply: true }));
    await f.tick();
    const result = await f.router.reply({ from: to, messageIds: [...asks.map(m => m.id), 'missing-id'], text: 'both fine' });
    assert.equal(result.replied, 2);
    assert.equal(result.results.at(-1).status, 404);
    for (const m of asks) {
      const original = f.router.state.messages[m.id];
      assert.equal(original.status, 'replied');
      assert.equal(f.router.state.messages[original.replyMessageId].replyTo, m.id);
    }
    await assert.rejects(f.router.reply({ from: to, messageIds: [], text: 'x' }), /1 to 50/);
  } finally { f.close(); }
});

test('one reply text for several requests reaches the asking chat once, even with coalescing off', async () => {
  const f = fixture();
  try {
    const asks = [];
    for (const text of ['check A', 'check B', 'check C']) asks.push(await f.router.send({ from, to, text, expectReply: true }));
    await f.tick();
    // Only inputs to the asking chat count; the asks themselves keep going out to the other side.
    const toAsker = () => f.sends.filter(x => x.app === from.app);
    // A tick while the replies are still being made sends none of them.
    // (the tick runs while the second reply is being made, after the first one exists).
    let ticked = false, calls = 0;
    const validate = f.router.validateRecipient.bind(f.router);
    f.router.validateRecipient = async (...args) => { if (++calls === 2) { ticked = true; await f.tick(); } return validate(...args); };
    const result = await f.router.reply({ from: to, messageIds: asks.map(m => m.id), text: 'all three fine' });
    assert.equal(result.replied, 3);
    assert.equal(ticked, true); assert.equal(toAsker().length, 0, 'nothing left while the group was open');
    const replies = asks.map(m => f.router.state.messages[f.router.state.messages[m.id].replyMessageId]);
    assert.equal(new Set(replies.map(r => r.replyGroup)).size, 1);
    await f.tick();
    assert.equal(toAsker().length, 1, 'one input carries all three replies');
    const prompt = toAsker()[0].body.prompt;
    assert.equal(prompt.split('all three fine').length, 2, 'the text appears once');
    assert.match(prompt, /3 条内容相同/);
    for (const r of replies) assert.ok(f.router.state.messages[r.id].deliveredAt);
    await f.tick(); await f.tick();
    assert.equal(toAsker().length, 1);
  } finally { f.close(); }
});

test('followers of a lead that completes straight from dispatch are not left queued', async () => {
  const f = fixture();
  try {
    f.router.coalesce = { quietMs: 60000, maxHoldMs: 120000, maxMessages: 20 };
    const base = f.backendRequest;
    f.router.backendRequest = async (app, route, method, ...rest) => route.startsWith('/v1/tasks/') ? { status: 'completed', completionEvidence: 'native-input-accepted' } : base(app, route, method, ...rest);
    const notes = [];
    for (const text of ['a', 'b']) notes.push(await f.router.send({ from, to, text, expectReply: false }));
    for (const m of notes) m.createdAt = new Date(Date.now() - 61000).toISOString();
    await f.tick(); await f.tick();
    for (const m of notes) assert.equal(f.router.state.jobs[m.id].status, 'completed');
    for (const m of notes) assert.notEqual(f.router.state.messages[m.id].status, 'queued');
    // A follower stranded by the earlier code is repaired on the next tick.
    const stranded = f.router.mutable(notes[1].id); stranded.status = 'queued';
    await f.tick();
    assert.notEqual(f.router.state.messages[notes[1].id].status, 'queued');
  } finally { f.close(); }
});

test('batch followers catch up with their lead after a restart, and never outlive a missing lead', async () => {
  const f = fixture();
  try {
    f.router.coalesce = { quietMs: 60000, maxHoldMs: 120000, maxMessages: 20 };
    f.router.lastPairDispatch.set(`|${from.app}:${from.threadId}>${to.app}:${to.threadId}`, Date.now());
    const notes = [];
    for (const text of ['a', 'b', 'c']) notes.push(await f.router.send({ from, to, text, expectReply: false }));
    for (const m of notes) m.createdAt = new Date(Date.now() - 61000).toISOString();
    f.router.lastPairDispatch.clear();
    await f.tick();
    const [lead, ...followers] = notes.map(m => f.router.state.jobs[m.id]);
    assert.deepEqual(lead.batch, notes.map(m => m.id));
    // Simulate a stop after the lead's state was stored but before the copy to its followers.
    for (const job of followers) { job.status = 'dispatching'; delete job.taskId; }
    await f.router.save(); f.router.close();
    const restored = new PeerRouter({ directory: f.directory, backendRequest: f.backendRequest, pollMs: 1e9, coalesce: null });
    try {
      await restored.tick();
      for (const job of followers) assert.equal(restored.state.jobs[job.id].status, restored.state.jobs[lead.id].status);
      assert.equal(restored.state.jobs[followers[0].id].taskId, restored.state.jobs[lead.id].taskId);
      // A follower whose lead record is gone is not left dispatching forever.
      restored.state.jobs[followers[1].id].status = 'dispatching';
      delete restored.state.jobs[lead.id];
      await restored.tick();
      assert.equal(restored.state.jobs[followers[1].id].status, 'unknown');
    } finally { restored.close(); }
  } finally { try { f.close(); } catch {} }
});

test('a delivery proven later leaves the unknown state without another send', async () => {
 const f=fixture();let settled=false,posts=0;
 try {
  const message=await f.router.send({from,to,text:'slow input'});
  f.router.backendRequest=async(app,route,method,...rest)=>{
   if(method==='POST'){posts++;return {id:'t1',status:'unknown',error:'Native request timeout'};}
   if(route.startsWith('/v1/dispatch-record'))return {taskId:'t1',status:settled?'completed':'unknown'};
   if(route.startsWith('/v1/tasks/'))return {status:'completed',completionEvidence:'native-input-accepted'};
   return f.backendRequest(app,route,method,...rest);
  };
  await f.tick();await f.tick();assert.equal(f.router.delivery(message).stage,'unknown');
  settled=true;f.router.reconcileAt.clear();await f.tick();await f.tick();
  assert.equal(f.router.delivery(message).stage,'delivered');assert.equal(f.router.state.jobs[message.id].status,'completed');
  assert.equal(f.router.delivery(message).reason,null);assert.equal(posts,1);
 } finally { f.close(); }
});

test('an unknown delivery says what interrupted it, and blames a restart only for a restart', async () => {
  for (const [interrupt, record, status, expected] of [
    [true, { taskId: 't', status: 'unknown' }, 'unknown', 'Delivery not confirmed: timeout'],
    [true, { taskId: 't', status: 'failed' }, 'failed', 'Delivery failed: timeout'],
    [false, { taskId: null, status: null }, 'unknown', 'Delivery not confirmed: the router restarted during delivery'],
  ]) {
    const f = fixture();
    try {
      const { id } = await f.router.send({ from, to, text: 'hello' }), job = f.router.state.jobs[id];
      f.router.backendRequest = async (app, route, ...rest) => route.startsWith('/v1/dispatch-record') ? record : f.backendRequest(app, route, ...rest);
      if (interrupt) { f.setUnknown(true); await f.tick(); } else job.status = 'dispatching'; // as a restart leaves it
      await f.tick();
      assert.equal(job.status, status); assert.equal(job.error, expected); assert.equal(f.router.delivery(f.router.state.messages[id]).reason, expected);
      assert.equal(f.sends.length, interrupt ? 1 : 0, 'never sent again');
    } finally { f.close(); }
  }
});
