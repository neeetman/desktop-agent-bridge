import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import usage from '../../src/console/usage.cjs';

const id = '01234567-aaaa-1111-2222-1234567890ab';
const other = '01234567-bbbb-1111-2222-1234567890ab';
const local = new Date(2026, 3, 9, 12);
const timestamp = local.toISOString();
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-'));
  const old = process.env.DESKTOP_BRIDGE_ROOT;
  t.after(async () => {
    if (old == null) delete process.env.DESKTOP_BRIDGE_ROOT;
    else process.env.DESKTOP_BRIDGE_ROOT = old;
    await fs.rm(root, {recursive:true, force:true});
  });
  process.env.DESKTOP_BRIDGE_ROOT = root;
  t.mock.method(os, 'homedir', () => root);
  t.mock.timers.enable({apis:['Date'], now:local.getTime()+1000});
  const codex = path.join(root, '.codex/sessions/2026/04/09', 'rollout-2026-04-09T12-00-00-' + id + '.jsonl');
  const claude = path.join(root, '.claude/projects/private-project', id + '.jsonl');
  const guard = path.join(root, 'runtime/router/protected-threads.json');
  for (const file of [codex,claude,guard]) await fs.mkdir(path.dirname(file), {recursive:true});
  return {root,codex,claude,guard};
}
const lines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const tokens = n => ({input_tokens:10*n, cached_input_tokens:4*n, output_tokens:2*n, reasoning_output_tokens:n, total_tokens:12*n});
const event = (n, last, rate_limits) => ({timestamp,type:'event_msg',payload:{type:'token_count', rate_limits,
  info:{total_token_usage:tokens(n),last_token_usage:last == null ? null : tokens(last)}}});
const message = (key,output=8) => ({timestamp,type:'assistant',sessionId:id,message:{id:key,content:'private text',
  usage:{input_tokens:10,cache_read_input_tokens:5,cache_creation_input_tokens:6,output_tokens:output}}});

test('Codex increments, repeated counters and snapshots are counted independently', async t => {
  const {root,codex} = await fixture(t);
  const reset = +local + 60000;
  const limits = {limit_id:'codex',primary:{used_percent:102.5,window_minutes:300,resets_at:reset/1000},
    secondary:{used_percent:'unknown',window_minutes:1,resets_at:0}, credits:{balance:'private'}};
  await fs.writeFile(codex, lines([
    event(10,1), event(10,1,limits), event(12,null), event(13,1),
    {timestamp,type:'response_item',payload:{type:'token_count',info:{last_token_usage:tokens(3)}}},
  ]));
  const [result, same] = await Promise.all([usage(),usage()]);
  assert.equal(result, same);
  const {apps:{codex:sample}} = result;
  assert.deepEqual([result.days,result.start,result.end], [7,'2026-04-03','2026-04-09']);
  assert.equal(sample.status,'ok');
  assert.deepEqual(sample.totals,{input:24,output:8,cacheRead:16,cacheWrite:null,total:48});
  assert.equal(sample.records,3);
  assert.equal(sample.daily.at(-1).total,48);
  assert.equal(sample.daily[0].total,null);
  assert.deepEqual(sample.limits,[{windowMinutes:300,usedPercent:102.5,resetsAt:new Date(reset).toISOString(),observedAt:timestamp}]);
  for (const fragment of [id, root, 'private', 'credits']) assert.ok(!JSON.stringify(result).includes(fragment));
});

test('Claude deduplicates streamed blocks and groups by local date, with no body or ID exposure', async t => {
  const {claude} = await fixture(t);
  await fs.writeFile(claude,lines([
    message('private-key',3),message('private-key'),
    {...message('previous'),timestamp:new Date(2026,3,8,23,59).toISOString()},
    {...message('older'),timestamp:new Date(2026,3,2,23,59).toISOString()},
    {...message('ignore'),type:'user'},
  ]));
  const sample = (await usage()).apps.claude;
  assert.equal(sample.records,2);
  assert.equal(sample.daily.at(-2).records,1);
  assert.equal(sample.daily.at(-1).records,1);
  assert.equal(sample.status,'ok');
  assert.deepEqual(sample.totals,{input:20,output:16,cacheRead:10,cacheWrite:12,total:58});
  assert.deepEqual(sample.limits,[]);
  assert.doesNotMatch(JSON.stringify(sample), /private|01234567/);
});

test('unknown cache values, ambiguous cumulative counts and invalid records never become zero', async t => {
  const {codex,claude} = await fixture(t);
  await fs.writeFile(codex, lines([event(50,null),event(55,null),{...event(57,2),timestamp:'2026-04-09T07:00:00'},
    {...event(57,2),timestamp:new Date(+local+100000).toISOString()}]));
  const m = message('x');
  delete m.message.usage.cache_creation_input_tokens;
  await fs.writeFile(claude, lines([m,message('bad',-1)])+'{"usage":');
  const {apps} = await usage();
  assert.equal(apps.codex.records,1);
  assert.equal(apps.codex.totals.total,60);
  assert.equal(apps.claude.records,1);
  assert.equal(apps.claude.totals.cacheWrite,null);
  assert.equal(apps.claude.totals.total,null);
  for (const sample of Object.values(apps)) assert.deepEqual(sample.reasons,['incomplete']);
});

test('only supported files are opened, and an invalid exclusion list fails closed', async t => {
  const {guard,codex,claude} = await fixture(t);
  await fs.writeFile(codex,lines([event(1,1)]));
  await fs.writeFile(claude,lines([message('x')]));
  await fs.writeFile(path.join(path.dirname(claude),'other.jsonl'),lines([message('y')]));
  await fs.writeFile(guard,JSON.stringify({threadIds:['local_'+id]}));
  const open = t.mock.method(fs,'open');
  const {apps} = await usage();
  for (const sample of Object.values(apps)) assert.deepEqual(sample.reasons,['protected']);
  assert.deepEqual(open.mock.calls.map(call => call.arguments[0]),[guard]);
  await fs.writeFile(guard,'{');
  assert.equal((await usage()).apps.codex.status,'unavailable');
});

test('large files read a bounded tail and skip an incomplete leading line', async t => {
  const {codex,claude} = await fixture(t);
  await fs.writeFile(codex,lines([event(1,1)]) + 'x'.repeat(4*1024*1024) + '\n' + lines([event(3,2)]));
  await fs.writeFile(claude,lines([message('x')]));
  await fs.link(claude,claude.replace(id,other));
  const {apps} = await usage();
  assert.deepEqual(apps.codex.reasons,['budget']);
  assert.equal(apps.codex.records,1);
  assert.equal(apps.codex.totals.total,24);
  assert.equal(apps.claude.records,0);
  assert.deepEqual(apps.claude.reasons,['protected']);
});
