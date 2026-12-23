import test from 'node:test';
import assert from 'node:assert/strict';
import {PeerRouter} from '../../src/mcp/peer-router.mjs';
import {callPeerTool} from '../../src/mcp/peer-call.mjs';

test('outbox scopes sender, pagination and status without disclosing prompts',()=>{
  const router=Object.create(PeerRouter.prototype);
  const from={app:'codex',threadId:'x'},other={app:'claude',threadId:'x'};
  router.state={messages:{},jobs:{}};
  for(const [id,sender,status] of [['a',from,'queued'],['b',other,'unknown'],['c',from,'unknown']]){
    router.state.messages[id]={id,from:sender,to:other,text:'private'};
    router.state.jobs[id]={status};
  }
  const page=router.outbox({from,limit:1});
  assert.equal(page.nextCursor,'c');
  assert.deepEqual(router.outbox({from,after:'c'}).receipts.map(r=>r.id),['a']);
  assert.equal(router.outbox({from,stage:'unknown'}).receipts.length,1);
  assert.ok(!JSON.stringify(page).includes('private'));
  assert.throws(()=>router.outbox({from,after:'b'}));
});
test('timeout returns the exact transmitted lookup key even if caller omitted it',async()=>{
  let transmitted;
  const invoke=()=>callPeerTool('bridge_send',{toApp:'claude',toThreadId:'x',text:'test'}, {
    self:async()=>({app:'codex',threadId:'c'}),request:async(_,body)=>{
      transmitted=body.messageId;throw new DOMException('timeout','TimeoutError');
    }
  });
  await assert.rejects(invoke(),e=>e.code==='SEND_RECEIPT_UNCONFIRMED'&&!!transmitted&&e.lookupMessageId===transmitted);
});

test('a remote unknown outcome is corrected by later proof, and a refusal names the chat to share',async()=>{
  const {RemotePeers}=await import('../../src/mcp/remote-peers.mjs');
  const make=status=>({message:{to:{node:'n1',app:'codex',threadId:'t9'},status},job:{status,relay:true,error:'timeout'}});
  const apply=(row,inner)=>RemotePeers.prototype.applyReceipt.call({router:{state:{messages:{m:row.message},jobs:{m:row.job}}},nodeEntry:()=>({name:'HOME'})},'n1',{ref:'m',...inner});
  const late=make('unknown');apply(late,{stage:'completed'});
  assert.equal(late.job.status,'completed');assert.equal(late.job.error,undefined);assert.ok(late.message.deliveredAt);
  const failed=make('failed');apply(failed,{stage:'completed'});assert.equal(failed.job.status,'failed','other final outcomes stay final');
  const refused=make('relayed');apply(refused,{stage:'rejected',code:'RECIPIENT_NOT_EXPOSED'});
  assert.equal(refused.job.lastErrorCode,'RECIPIENT_NOT_EXPOSED');assert.match(refused.job.error,/HOME does not share chat t9.*Do not resend/);
});
