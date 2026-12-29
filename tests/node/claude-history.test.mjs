import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ClaudeTools, claudeTurns} from '../../src/adapters/claude/claude-native.mjs';
import {archivedTurn, ClaudeHistory, noteHistorySize} from '../../src/adapters/claude/claude-history.mjs';

const user=uuid=>({type:'user',uuid,message:{content:'question'}});
const final=(uuid,text='done')=>({type:'assistant',uuid,timestamp:'2026-11-10T12:00:00Z',
  message:{stop_reason:'end_turn',content:[{type:'text',text}]}});
const tool=uuid=>({type:'user',uuid,message:{content:[{type:'tool_result',content:'x'.repeat(10000)}]}});
const tooLarge=()=>Object.assign(Error('Lifecycle response too large'),{status:502});

test('smaller pages preserve turn boundaries, discard tool payloads and remember only the width',async()=>{
  const calls=[],tools=new ClaudeTools();
  let answer='first';
  tools.native={async request(method,args){
    if(method==='getSession')return {sessionId:'one',isRunning:true};
    calls.push([method,...args]);
    if(method==='getTranscriptTail') {
      if(args[1]>16)throw tooLarge();
      return {messages:[tool('tool'),final('answer',answer),user('next')],hasMore:true};
    }
    assert.equal(args[1],'tool');
    if(args[2]>8)throw tooLarge();
    return {messages:[user('question'),tool('tool')],hasMore:false,found:true};
  }};
  const read=()=>tools.call('read_thread',{threadId:'one',turnLimit:2});
  const first=await read();
  assert.deepEqual(first.turns.map(x=>[x.id,x.status]),[['next','inProgress'],['question','completed']]);
  assert.equal(first.turns[1].items[0].text,'first');
  assert.deepEqual(calls.map(x=>x.at(-1)),[32,16,16,8]);
  answer='new';
  const second=await read();
  assert.equal(second.turns[1].items[0].text,'new');
  assert.deepEqual(calls.slice(4).map(x=>x.at(-1)),[8,8]);
  assert.ok(!JSON.stringify(second).includes('x'.repeat(100)));
});

test('single-row overflow, transient native failures and non-advancing cursors fail closed',async()=>{
  const history=new ClaudeHistory();
  async function read(request,id){
    for await(const page of history.pages({request},id))assert.equal(page.more,true);
  }
  const sizes=[];
  await assert.rejects(read(async(method,args)=>{sizes.push(args.at(-1));throw tooLarge();},'chat'),/too large/);
  assert.deepEqual(sizes,[32,16,8,4,2,1]);
  let n=0;
  await assert.rejects(read(async()=>{n++;throw new Error('unavailable');},'chat2'),/unavailable/);
  assert.equal(n,1);
  await assert.rejects(read(async()=>({messages:[user('repeated')],hasMore:true}),'chat3'),{code:'CLAUDE_HISTORY_INCOMPLETE'});
  await assert.rejects(read(async()=>({messages:[],found:false}),'chat4'),{code:'CLAUDE_HISTORY_INCOMPLETE'});
  await assert.rejects(read(async()=>({messages:[user(undefined)],hasMore:false}),'chat5'),{code:'CLAUDE_HISTORY_INCOMPLETE'});
  assert.equal(claudeTurns([user('parent'),{type:'result',isSidechain:true}],{})[0].status,'inProgress');
});

test('a repeated transcript row is read once, and a measured page size carries a long chat',async()=>{
  // A page holds its rows oldest first; its first row is the cursor for the page before it.
  const all=Array.from({length:4000},(_,i)=>user('row'+i)); // newest first
  const at=new Map(all.map((row,i)=>[row.uuid,i]));
  const serve=bytes=>{
    const sizes=[];
    return {sizes,async request(method,args){
      const [,cursor,size]=args;
      sizes.push(size);
      const start=cursor?at.get(cursor)+1:0;
      const rows=all.slice(start,start+size).reverse();
      // Native transcripts can carry the very same row twice.
      const page={messages:[rows[0],...rows].filter(Boolean),hasMore:start+size<all.length};
      if(bytes)noteHistorySize(page,bytes);
      return page;
    }};
  };
  const walk=async native=>{
    const seen=new Set();let pages=0,more=true;
    for await(const page of new ClaudeHistory().pages(native,'chat')){
      pages++;more=page.more;
      for(const row of page.rows)assert.ok(!seen.has(row.uuid),'a repeat reaches the caller');
      for(const row of page.rows)seen.add(row.uuid);
    }
    return {pages,more,rows:seen.size};
  };
  const measured=serve(4096),blind=serve(0);
  const grown=await walk(measured);
  assert.deepEqual(measured.sizes.slice(0,4),[32,64,128,200]);
  assert.deepEqual([grown.rows,grown.more],[4000,false]);
  // Without a measured size the walk stays narrow: it stops short, and says so.
  const short=await walk(blind);
  assert.deepEqual(new Set(blind.sizes),new Set([32]));
  assert.deepEqual([short.pages,short.more],[48,true]);
  assert.ok(short.rows<grown.rows);
  await assert.rejects((async()=>{
    for await(const page of new ClaudeHistory().pages({async request(){
      return {messages:[user('same'),user('same')],hasMore:true};
    }},'stuck'))assert.ok(page);
  })(),{code:'CLAUDE_HISTORY_INCOMPLETE'});
  // Only repeats on the last page: the chat has been read to its start.
  const rows=[];
  for await(const page of new ClaudeHistory().pages({async request(method,args){
    return args[1]?{messages:[user('a')],hasMore:false}:{messages:[user('b'),user('a')],hasMore:true};
  }},'end'))rows.push(...page.rows.map(row=>row.uuid));
  assert.deepEqual(rows,['b','a']);
});

test('archived completion needs the native final plus an unbroken compacted chain to that very user',async t=>{
  const projects=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-history-'));
  t.after(()=>fs.rmSync(projects,{recursive:true,force:true}));
  const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const session={cliSessionId:id(0),originCwd:path.resolve('fixture-project'),isArchived:true,turnRunning:false,isRunning:false};
  const folder=path.join(projects,session.originCwd.replace(/[^A-Za-z0-9]/g,'-'));
  fs.mkdirSync(folder);
  const file=path.join(folder,id(0)+'.jsonl');
  const question=user(id(1)),anchor=final(id(4));
  const rows=[question,{uuid:id(2),type:'system',subtype:'compact_boundary',logicalParentUuid:id(1)},
    {...user(id(3)),isCompactSummary:true,parentUuid:id(2)},{...anchor,parentUuid:id(3)}];
  const save=items=>fs.writeFileSync(file,items.map(x=>JSON.stringify({sessionId:id(0),...x})).join('\n'));
  const verify=(state=session,turn=id(1),last=anchor)=>archivedTurn(state,turn,last,{projects});
  save(rows);
  assert.equal(claudeTurns(rows,session).length,1);
  const match=await verify();
  assert.equal(match.id,id(1));
  assert.equal(match.completedAt,anchor.timestamp);
  assert.equal(match.completionEvidence,'native-final-after-compaction');
  assert.equal(match.items[0].text,'done');
  assert.equal(await verify({...session,isRunning:true}),null);
  assert.equal(await verify({...session,isArchived:false}),null);
  assert.equal(await verify(session,id(3)),null);
  assert.equal(await verify(session,id(1),final(id(4),'different')),null);
  assert.equal(await verify({...session,cliSessionId:'../elsewhere'}),null);
  for(const override of [{isCompactSummary:false},{parentUuid:id(8)},{isSidechain:true},{parentUuid:id(3)},{sessionId:id(8)}]){
    save(rows.map((r,i)=>i===2?{...r,...override}:r));
    assert.equal(await verify(),null);
  }
  save([...rows,question]);
  assert.equal(await verify(),null);
  save([...rows,{type:'result',uuid:id(5),parentUuid:anchor.uuid,is_error:true}]);
  assert.equal(await verify(),null);
  save(rows);fs.appendFileSync(file,'\n{');
  assert.equal(await verify(),null);
});

test('a lost send to Claude is proved only by a bridge input in the chat, read back no further than the send',async()=>{
  const now=Date.parse('2026-12-29T03:30:05Z'),at=s=>new Date(now+s*1000).toISOString();
  const header=ids=>`[bridge ${JSON.stringify(ids)}]\nhello`;
  const input=(uuid,s,content,extra)=>({type:'user',uuid,timestamp:at(s),message:{content},...extra});
  const newest=[input('u1',5,header({messageId:'plain'})),
    input('u2',6,`<cross-session-message from="agent-bridge:codex:c" from-name="Codex">\n${header({messageId:'card'})}\n</cross-session-message>`,{isMeta:true}),
    input('u3',7,[{type:'text',text:header({messageId:'lead',messageIds:['one','two']})}]),
    // None of these is an input the bridge sent.
    input('u4',8,`Did this arrive?\n${header({messageId:'quoted'})}`),
    input('u5',9,[{type:'tool_result',content:header({messageId:'printed'})}]),
    input('u6',10,header({messageId:'side'}),{isSidechain:true}),
    {type:'assistant',uuid:'a1',timestamp:at(11),message:{content:[{type:'text',text:header({messageId:'said'})}]}}];
  const calls=[],tools=new ClaudeTools();
  tools.native={async request(method,args){
    calls.push(method);assert.equal(method,'getTranscriptPage');
    if(!args[1])return {messages:newest,hasMore:true};
    assert.equal(args[1],'u1','an older page than the send is never asked for');
    return {messages:[input('u0',-3600,header({messageId:'before'}))],hasMore:true};
  }};
  const find=(...messageIds)=>tools.findDeliveredInput({threadId:'local_a',messageIds,since:now});
  for(const id of ['plain','card','lead','two'])assert.equal(await find('absent',id),true,id);
  for(const id of ['quoted','printed','side','said','absent']){
    calls.length=0;assert.equal(await find(id),false,id);assert.equal(calls.length,2);
  }
});
