import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {ROOT} from '../../src/compat/compatibility.mjs';
import {sourcePath} from '../../src/lib/paths.mjs';
import {findShared,prune} from '../../src/compat/shared-packages.mjs';
import {Compatibility} from '../../src/compat/compatibility.mjs';
import {fetchUnknownBuilds,pruneDue} from '../../src/compat/update-watch.mjs';

const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
// Any committed profile will do: its adapter bytes are the repository's own.
const catalog=JSON.parse(fs.readFileSync(path.join(ROOT,'compat/catalog.json'),'utf8'));
const seedFile=catalog.profiles.find(name=>name.startsWith('compat/codex/'));
const seed=JSON.parse(fs.readFileSync(path.join(ROOT,seedFile),'utf8'));
const remote=files=>async relative=>{if(!(relative in files))throw Error('missing '+relative);return Buffer.from(JSON.stringify(files[relative]));};

test('a remote profile is used only for the exact build and only with this checkout\'s adapter bytes',async()=>{
  const other={...seed,id:'codex-other',hashes:{...seed.hashes,asarSha256:'f'.repeat(64)}};
  const rehash=(profile,asarSha256)=>({...profile,hashes:{...profile.hashes,asarSha256},manifests:Object.fromEntries(Object.entries(profile.manifests).map(([k,m])=>[k,{...m,asarSha256}]))});
  const newer={...rehash(seed,'e'.repeat(64)),id:'codex-newer',adapterDigest:'0'.repeat(64)};
  const readRemote=remote({'compat/catalog.json':{schemaVersion:1,profiles:['compat/codex/other.json','compat/codex/seed.json','compat/codex/newer.json','../escape.json']},
    'compat/codex/other.json':other,'compat/codex/seed.json':seed,'compat/codex/newer.json':newer});
  const found=await findShared('codex',seed.hashes,{readRemote});
  assert.equal(found.status,'found');assert.equal(found.profile.id,seed.id);
  // One hash differs: no match, whatever else is equal.
  assert.equal((await findShared('codex',{...seed.hashes,executableSha256:'a'.repeat(64)},{readRemote})).status,'missing');
  // The build is known remotely, but for adapter code this checkout does not have.
  assert.deepEqual(await findShared('codex',newer.hashes,{readRemote}),{status:'needs-update',profileId:'codex-newer',revision:null});
  // A revoked profile is not offered.
  const revoked=remote({'compat/catalog.json':{schemaVersion:1,profiles:['compat/codex/seed.json'],revoked:['codex:'+seed.id]},'compat/codex/seed.json':seed});
  assert.equal((await findShared('codex',seed.hashes,{readRemote:revoked})).status,'missing');
  await assert.rejects(findShared('codex',null,{readRemote}),{code:'BUILD_UNREADABLE'});
});

test('pruning keeps what is active, previous, leased or new and removes the rest, lists first',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'compat-prune-'));
  try{
    const make=(id,{age=3*86400000}={})=>{
      const profile={app:'codex',id},name=digest(canonical(profile)),folder=path.join(directory,'packages',name);
      fs.mkdirSync(path.join(folder,'adapter'),{recursive:true});fs.writeFileSync(path.join(folder,'profile.json'),JSON.stringify(profile));
      const at=new Date(Date.now()-age);fs.utimesSync(folder,at,at);return name;
    };
    const active=make('active'),previous=make('previous'),leased=make('leased'),fresh=make('fresh',{age:3600000}),old=make('old'),older=make('older');
    fs.writeFileSync(path.join(directory,'imports-v2.json'),JSON.stringify([{digest:active},{digest:previous},{digest:leased},{digest:fresh},{digest:old}]));
    fs.writeFileSync(path.join(directory,'history-v2.json'),JSON.stringify([{digest:active},{digest:older}]));
    let saved;
    const manager={directory,locked:fn=>fn(),save:(state,event)=>{saved=event;},liveLeaseFiles:()=>[],
      state:()=>({apps:{codex:{profileId:'active',previousProfileId:'previous'}},leases:{x:{binding:{profileDigest:leased}}}})};
    const result=await prune(manager);
    assert.deepEqual(result.removed.map(r=>r.profileId).sort(),['old','older']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory,'imports-v2.json'),'utf8')).map(r=>r.digest),[active,previous,leased,fresh]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory,'history-v2.json'),'utf8')).map(r=>r.digest),[active]);
    assert.deepEqual(fs.readdirSync(path.join(directory,'packages')).sort(),[active,previous,leased,fresh].sort());
    assert.equal(saved.count,2);
    assert.deepEqual((await prune(manager)).removed,[]);
    // Packages the console still means to switch to stay, however old.
    const pending=make('pending'),gap=make('gap'),made=make('made');
    const root=path.join(directory,'root');fs.mkdirSync(path.join(root,'runtime/candidates'),{recursive:true});
    fs.writeFileSync(path.join(root,'runtime/candidates/console-watch.json'),JSON.stringify({switches:{codex:{profileId:'pending'}},
      mcpGap:{a:{pending:{profileId:'gap'}},b:{pending:{profileId:'made'},done:true}}}));
    assert.deepEqual((await prune({...manager,root})).removed.map(r=>r.digest),[made]);
    assert.deepEqual([pending,gap].filter(name=>!fs.existsSync(path.join(directory,'packages',name))),[]);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('an unknown build is looked up in the repository before certification, once per build per half hour',async()=>{
  let now=1e12;const notes=[],activations=[],saves=[];let reply={status:'missing'};
  const hashes={asarSha256:'a'.repeat(64)};
  const deps={doctor:async()=>({apps:{codex:{code:'BUILD_UNSUPPORTED',runningBuild:{hashes}},claude:{profileId:'known'}}}),
    fetchShared:async app=>({...reply,app}),activate:async(app,id)=>activations.push([app,id]),
    notify:(title)=>notes.push(title),save:p=>saves.push(JSON.stringify(p)),now:()=>now,certifying:false};
  const prefs={};
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[{app:'codex',status:'missing'}]);
  assert.equal(notes.length,1);assert.match(notes[0],/还没有适配包/);
  // Within 30 minutes nothing is fetched again; later it is, without a second notice.
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[]);
  now+=31*60000;reply={status:'found',profileId:'codex-new'};
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[{app:'codex',status:'found'}]);
  assert.deepEqual(activations,[['codex','codex-new']]);assert.equal(notes.length,2);
  now+=31*60000;assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[]);
  assert.ok(pruneDue({},now));assert.ok(!pruneDue({prunedAt:new Date(now-3600000).toISOString()},now));
});

test('a build with no package anywhere is attached for reading only, after a live read probe',async()=>{
  const {readFallback}=await import('../../src/compat/certify.mjs');
  const {validateProfile}=await import('../../src/compat/compatibility.mjs');
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'compat-fallback-'));
  try{
    const asarSha256='d'.repeat(64);
    const candidate=()=>{const profile=structuredClone(seed);profile.hashes={...profile.hashes,asarSha256};
      for(const m of Object.values(profile.manifests))m.asarSha256=asarSha256;
      profile.id='codex-26.1300.0.0-dddddddddddddddd-candidate';profile.evidence={baseline:'Unverified structural candidate',stage:'candidate',seed:seed.id};
      return {folder,profile,adapterRoot:ROOT,build:{pid:1,hashes:profile.hashes}};};
    const service={locked:fn=>fn(),alive:()=>false};
    const lock=path.join(folder,'runner.json');
    let closed=0,calls=[];
    const toolSchemas=async()=>{throw Error('tool pipe unavailable');};
    const made=await readFallback('codex',{service,lock,toolSchemas,discoverBuild:async()=>candidate(),check:async()=>{},
      open:async(c,thread,runId,ms)=>{assert.equal(thread,undefined);assert.ok(ms<=120000);return {call:async m=>{calls.push(m);return {connected:true,transport:'rpc'};},close:()=>closed++};}});
    assert.deepEqual(calls,['probe']);assert.equal(closed,1);assert.ok(!fs.existsSync(lock));
    assert.match(made.profileId,/-read-[a-f0-9]{8}$/);assert.equal(made.seed,seed.id);
    const written=JSON.parse(fs.readFileSync(path.join(folder,'profile.json'),'utf8'));
    assert.deepEqual(written.capabilities,['read']);assert.equal(written.evidence.stage,'read-verified');
    validateProfile(written);
    // Anything beyond reads is refused for this kind of package.
    assert.throws(()=>validateProfile({...written,capabilities:['read','send']}),/reads only/);
    // With tool schemas that accept what the bridge passes, the same build also sends.
    fs.rmSync(path.join(folder,'profile.json'));
    const open=async()=>({call:async()=>({connected:true}),close:()=>{}});
    const tool=(name,keys,required)=>({name,inputSchema:{type:'object',required,properties:Object.fromEntries(keys.map(k=>[k,true]))}});
    const read=tool('read_thread',['threadId','hostId','turnLimit'],['threadId']),write=tool('send_message_to_thread',['threadId','hostId','prompt'],['threadId','prompt']);
    const run=tools=>readFallback('codex',{service,lock,open,discoverBuild:async()=>candidate(),check:async()=>{},toolSchemas:async()=>tools});
    const api=await run([read,write]);assert.match(api.profileId,/-api-[a-f0-9]{8}$/);
    const full=JSON.parse(fs.readFileSync(path.join(folder,'profile.json'),'utf8'));
    assert.deepEqual(full.capabilities,['read','send']);assert.equal(full.evidence.stage,'interface-verified');validateProfile(full);
    // A manager with every reply method also answers waiting chats, and nothing more than that.
    const {CODEX_ANSWER_METHODS:replies,checkExecutionOperation,requiredCapability,limitedExecution}=await import('../../src/compat/capability-checks.mjs');
    const answering=methods=>readFallback('codex',{service,lock,open,discoverBuild:async()=>({...candidate(),interfaces:{managerMethods:methods}}),check:async()=>{},toolSchemas:async()=>[read,write]});
    assert.deepEqual((await answering(replies.slice(1))).capabilities,['read','send']);
    assert.deepEqual((await answering(replies)).capabilities,['read','send','answer']);
    const able=JSON.parse(fs.readFileSync(path.join(folder,'profile.json'),'utf8'));validateProfile(able);
    assert.equal(requiredCapability(able,'execution'),'answer');assert.equal(limitedExecution(able),true);
    for(const method of ['waiting','answer'])checkExecutionOperation(able.capabilities,method,{});
    for(const method of ['create','set_permissions','prepare'])assert.throws(()=>checkExecutionOperation(able.capabilities,method,{sandboxMode:'read-only',approvalPolicy:'on-request'}),/outside the validated profile/);
    // With every creation method it also creates chats and changes permissions; one missing costs all three.
    const {CODEX_MANAGER_METHODS:methods}=await import('../../src/compat/capability-checks.mjs');
    assert.deepEqual((await answering(methods.filter(m=>m!=='updateThreadSettingsForNextTurn'))).capabilities,['read','send','answer']);
    assert.deepEqual((await answering(methods)).capabilities,['read','send','create','permissions','fullAccess','answer']);
    const creating=JSON.parse(fs.readFileSync(path.join(folder,'profile.json'),'utf8'));validateProfile(creating);
    assert.equal(requiredCapability(creating,'execution'),'create');
    for(const policy of [{sandboxMode:'read-only',approvalPolicy:'on-request'},{sandboxMode:'danger-full-access',approvalPolicy:'never'}])
      for(const method of ['create','set_permissions','prepare'])checkExecutionOperation(creating.capabilities,method,policy);
    assert.throws(()=>checkExecutionOperation(creating.capabilities,'create',{sandboxMode:'workspace-write',approvalPolicy:'never'}),/outside the validated profile/);
    // MCP reload needs every app server request, archiving only its tool; each is granted by itself.
    const {CODEX_MCP_REQUESTS:requests,INTERFACE_RULES,outdatedCheck}=await import('../../src/compat/capability-checks.mjs');
    const archive=tool('set_thread_archived',['source','threadId','hostId','archived'],['archived']);
    const serving=(appServer,tools)=>readFallback('codex',{service,lock,open:async()=>({call:async()=>({connected:true,appServer}),close:()=>{}}),discoverBuild:async()=>candidate(),check:async()=>{},toolSchemas:async()=>tools});
    assert.deepEqual((await serving({mcpStatus:true,requests},[read,write,archive])).capabilities,['read','send','mcp','archive']);
    const checked=JSON.parse(fs.readFileSync(path.join(folder,'profile.json'),'utf8'));validateProfile(checked);
    assert.equal(outdatedCheck(checked),false);assert.equal(outdatedCheck({...checked,evidence:{...checked.evidence,rules:undefined}}),true);
    assert.equal(checked.evidence.rules,INTERFACE_RULES.codex);
    for(const less of [{mcpStatus:false,requests},{mcpStatus:true,requests:requests.filter(r=>r!=='config/mcpServer/reload')},undefined])
      assert.deepEqual((await serving(less,[read,write])).capabilities,['read','send']);
    // The in-app probe looks for exactly these requests.
    assert.deepEqual(JSON.parse(/wanted = (\[.*?\])/.exec(fs.readFileSync(new URL('../../src/compat/canary-native.cjs',import.meta.url),'utf8'))[1]),requests);
    // Capabilities must follow from the recorded probe.
    assert.throws(()=>validateProfile({...full,capabilities:['read','send','execution']}),/does not cover/);
    assert.throws(()=>validateProfile({...full,evidence:{...full.evidence,probe:{...full.evidence.probe,tools:[read]}}}),/does not cover/);
    // A renamed or newly required argument keeps the build at reads.
    for(const changed of [tool('send_message_to_thread',['threadId','hostId','text'],['threadId']),tool('send_message_to_thread',['threadId','hostId','prompt','intent'],['threadId','prompt','intent'])])
      assert.deepEqual((await run([read,changed])).capabilities,['read']);
    // A probe that fails leaves nothing behind and releases the lock.
    fs.rmSync(path.join(folder,'profile.json'));
    await assert.rejects(readFallback('codex',{service,lock,discoverBuild:async()=>candidate(),check:async()=>{},
      open:async()=>({call:async()=>({connected:false}),close:()=>closed++})}),/read probe failed/);
    assert.ok(!fs.existsSync(path.join(folder,'profile.json')));assert.ok(!fs.existsSync(lock));assert.equal(closed,2);
  }finally{fs.rmSync(folder,{recursive:true,force:true});}
});

test('a build known by its interfaces must confirm the requested permissions before work is sent',async()=>{
  const {verifyExecution}=await import('../../src/compat/capability-checks.mjs');
  const native=(sandboxMode,approvalPolicy,writableRoots=[],networkAccess=false)=>({cwd:'D:\\Work\\a',nextTurnPermissions:{sandboxMode,approvalPolicy,writableRoots},nativeNextTurnSettings:{sandboxPolicy:{networkAccess}}});
  const write={sandboxMode:'workspace-write',approvalPolicy:'on-request'},ok=native('workspace-write','on-request',['d:/work/a/']);
  assert.equal(verifyExecution('prepare',write,ok),ok);
  verifyExecution('create',write,{threadId:'t',execution:ok});verifyExecution('set_permissions',write,{nativeExecution:ok});
  // Ignored, widened or unreadable settings are all refused, and a created chat stays named.
  for(const bad of [native('danger-full-access','on-request'),native('workspace-write','never',['D:\\Work\\a']),native('workspace-write','on-request',['D:\\']),
    native('workspace-write','on-request',['D:\\Work\\a'],true),{loaded:false}])
    assert.throws(()=>verifyExecution('create',write,{threadId:'t',execution:bad}),{code:'EXECUTION_READBACK_MISMATCH',createdThreadId:'t'});
  assert.throws(()=>verifyExecution('prepare',undefined,ok),{code:'EXECUTION_READBACK_MISMATCH'});
});

test('an empty GitHub lookup tries the read fallback once, and a read-only build keeps looking for its package',async()=>{
  let now=1e12;const notes=[],activations=[];let fallbacks=0,reply={status:'missing'};
  const hashes={asarSha256:'b'.repeat(64)};
  let row={code:'BUILD_UNSUPPORTED',runningBuild:{hashes}};
  const deps={doctor:async()=>({apps:{codex:row}}),fetchShared:async()=>reply,
    fallback:async()=>{fallbacks++;return {profileId:'codex-read'};},activate:async(app,id)=>activations.push(id),
    notify:(title,body)=>notes.push(title+'|'+body),save:()=>{},now:()=>now,certifying:false};
  const prefs={};
  await fetchUnknownBuilds(prefs,deps);
  assert.equal(fallbacks,1);assert.deepEqual(activations,['codex-read']);
  assert.equal(notes.length,1);assert.match(notes[0],/只开读取/);
  // Now attached read-only: no second fallback, but GitHub is still checked every 30 minutes.
  row={runningBuild:{hashes},profileId:'codex-read',capabilities:['read']};
  now+=31*60000;reply={status:'found',profileId:'codex-real'};
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[{app:'codex',status:'found'}]);
  assert.equal(fallbacks,1);assert.deepEqual(activations,['codex-read','codex-real']);
  // A failed fallback is recorded and not retried by itself.
  const failing={...deps,doctor:async()=>({apps:{claude:{code:'BUILD_UNSUPPORTED',runningBuild:{hashes:{asarSha256:'c'.repeat(64)}}}}}),
    fallback:async()=>{fallbacks++;throw Error('No compatible baseline adapter available');}};
  reply={status:'missing'};const p2={};await fetchUnknownBuilds(p2,failing);now+=31*60000;await fetchUnknownBuilds(p2,failing);
  assert.equal(fallbacks,2);assert.equal(Object.values(p2.fetches)[0].fallback.status,'failed');
});

test('a new Claude build sends only when every method the bridge calls is there',async()=>{
  const {interfaceCapabilities,CLAUDE_READ_METHODS,CLAUDE_WRITE_METHODS,CLAUDE_EXTRA_METHODS}=await import('../../src/compat/capability-checks.mjs');
  const methods=[...CLAUDE_READ_METHODS,...CLAUDE_WRITE_METHODS];
  assert.deepEqual(interfaceCapabilities('claude',{connected:true,methods,sessionMap:true}),['read','send','identity']);
  assert.deepEqual(interfaceCapabilities('claude',{connected:true,methods,sessionMap:false}),['read','send']);
  for(const missing of methods)assert.deepEqual(interfaceCapabilities('claude',{connected:true,methods:methods.filter(m=>m!==missing),sessionMap:true}),['read']);
  assert.deepEqual(interfaceCapabilities('claude',{connected:false,methods}),[]);
  // The in-page probe asks for exactly these names.
  const source=fs.readFileSync(new URL('../../src/compat/canary-native.cjs',import.meta.url),'utf8');
  assert.deepEqual(JSON.parse(/JSON\.stringify\((\["getSessionList".*?\])\)/.exec(source)[1]),[...methods,...CLAUDE_EXTRA_METHODS]);
  // Reconnecting MCP and archiving are separate: missing ones cost only themselves.
  const all=[...methods,...CLAUDE_EXTRA_METHODS],caps=list=>interfaceCapabilities('claude',{connected:true,methods:list,sessionMap:true});
  assert.deepEqual(caps(all),['read','send','identity','mcp','archive','answer']);
  assert.deepEqual(caps(all.filter(m=>m!=='respondToToolPermission')),['read','send','identity','mcp','archive']);
  assert.deepEqual(caps(all.filter(m=>m!=='unarchive')),['read','send','identity','mcp','answer']);
  assert.deepEqual(caps(all.filter(m=>m!=='mcpRetryConnection')),['read','send','identity','archive','answer']);
});

test('the interface check accepts exactly the builds without a usable package',async()=>{
  const {needsInterfaceCheck,provisional}=await import('../../src/compat/canary-watch.mjs');
  const full={capabilities:['read','send'],evidenceStage:'interface-verified'},old={...full,evidenceStage:'capability-verified',outdatedAdapter:true};
  for(const row of [{code:'BUILD_UNSUPPORTED'},{capabilities:['read']},{...full,outdatedAdapter:true},old])assert.equal(needsInterfaceCheck(row),true);
  for(const row of [full,{code:'PROFILE_REVOKED',outdatedAdapter:true},undefined])assert.equal(needsInterfaceCheck(row),false);
  assert.equal(provisional(old),true);
  // The console's watcher and the command it runs must agree, or the check is refused.
  const cli=fs.readFileSync(new URL('../../src/cli/bridge-cli.mjs',import.meta.url),'utf8');
  assert.match(cli,/if\(!needsInterfaceCheck\(row\)\)throw/);
});

test('a bridge update that changes the adapter gets the build checked once more',async()=>{
  let now=1e12,probes=0;const activations=[];
  const hashes={asarSha256:'d'.repeat(64)},key='claude:'+'d'.repeat(16);
  let row={runningBuild:{hashes},profileId:'claude-old',capabilities:['read','send'],evidenceStage:'interface-verified',seedAdapter:'one'};
  const deps={doctor:async()=>({apps:{claude:row}}),fetchShared:async()=>({status:'missing'}),
    fallback:async()=>({profileId:'claude-new-'+(++probes),capabilities:['read','send','mcp']}),
    activate:async(app,id)=>{activations.push(id);throw Error('{"code":"REFRESH_DEFERRED_PROTECTED"}');},
    notify:()=>{},save:()=>{},now:()=>now,certifying:false};
  const prefs={fetches:{[key]:{nextAt:now+20*60000,notified:true,fallback:{interfaces:true,status:'attached',profileId:'claude-old'}}}};
  // The current adapter is still in use: nothing to do.
  await fetchUnknownBuilds(prefs,deps);assert.equal(probes,0);
  row={...row,outdatedAdapter:true,seedAdapter:'two'};
  await fetchUnknownBuilds(prefs,deps);assert.equal(probes,1);assert.equal(prefs.fetches[key].fallback.status,'waiting');
  now+=60000;await fetchUnknownBuilds(prefs,deps);assert.equal(probes,1);
  // Restarted before the check: the old package no longer matches, so it is checked at once.
  row={code:'BUILD_UNSUPPORTED',runningBuild:{hashes},seedAdapter:'three'};
  await fetchUnknownBuilds(prefs,deps);assert.equal(probes,2);assert.equal(activations.at(-1),'claude-new-2');
});

test('a bridge update that extends the check gets a Codex build checked once more',async()=>{
  let now=1e12,probes=0;const hashes={asarSha256:'a'.repeat(64)},key='codex:'+'a'.repeat(16);
  const row={runningBuild:{hashes},profileId:'codex-old',capabilities:['read','send'],evidenceStage:'interface-verified',outdatedCheck:true,seedAdapter:'one'};
  const deps={doctor:async()=>({apps:{codex:row}}),fetchShared:async()=>({status:'missing'}),fallback:async()=>{probes++;throw Error('probe failed');},
    activate:async()=>{},notify:()=>{},save:()=>{},now:()=>now,certifying:false};
  const prefs={fetches:{[key]:{nextAt:now+20*60000,notified:true,fallback:{interfaces:true,adapter:'one',status:'attached',profileId:'codex-old'}}}};
  await fetchUnknownBuilds(prefs,deps);assert.equal(probes,1);
  now+=31*60000;await fetchUnknownBuilds(prefs,deps);assert.equal(probes,1);
});

test('a build stuck at reading is probed again once, and a deferred switch is retried without a new probe',async()=>{
  let now=1e12,probes=0,blocked=true;const activations=[],notes=[];
  const hashes={asarSha256:'e'.repeat(64)},row={runningBuild:{hashes},profileId:'claude-read',capabilities:['read']};
  const deps={doctor:async()=>({apps:{claude:row}}),fetchShared:async()=>({status:'missing'}),
    fallback:async()=>{probes++;return {profileId:'claude-api',capabilities:['read','send']};},
    activate:async(app,id)=>{activations.push(id);if(blocked)throw Error('{"error":"Protected chats block helper replacement","code":"REFRESH_DEFERRED_PROTECTED"}');},
    notify:title=>notes.push(title),save:()=>{},now:()=>now,certifying:false};
  const key='claude:'+'e'.repeat(16),prefs={fetches:{[key]:{nextAt:now+20*60000,notified:true,fallback:{status:'failed',error:'old probe'}}}};
  // The old record's half-hour wait does not hold back the first interface check; the new record's does.
  await fetchUnknownBuilds(prefs,deps);assert.equal(probes,1);assert.equal(prefs.fetches[key].fallback.status,'waiting');
  now+=60000;await fetchUnknownBuilds(prefs,deps);assert.equal(activations.length,1);
  now+=31*60000;blocked=false;await fetchUnknownBuilds(prefs,deps);
  assert.equal(probes,1);assert.deepEqual(activations,['claude-api','claude-api']);assert.equal(prefs.fetches[key].fallback.status,'attached');
  now+=31*60000;await fetchUnknownBuilds(prefs,deps);assert.equal(activations.length,2);
});

test('automatic validation still treats a read-only build as unknown',async()=>{
  const {unknownPair}=await import('../../src/compat/canary-watch.mjs');
  const build=h=>({hashes:{asarSha256:h}});
  assert.equal(unknownPair({codex:{runningBuild:build('a'),capabilities:['read','send']},claude:{runningBuild:build('b'),capabilities:['read','send']}}),null);
  assert.deepEqual(unknownPair({codex:{runningBuild:build('a'),capabilities:['read']},claude:{runningBuild:build('b'),capabilities:['read','send']}}).unknown,['codex']);
});

test('a fuller package that is already here is switched to before anything is probed',async()=>{
  let now=1e12,busy=true,probes=0;const activations=[],hashes={asarSha256:'f'.repeat(64)};
  const row={runningBuild:{hashes},profileId:'codex-api',capabilities:['read','send'],evidenceStage:'interface-verified',outdatedAdapter:true,seedAdapter:'two',fullerProfile:'codex-caps'};
  const deps={doctor:async()=>({apps:{codex:row}}),fetchShared:async()=>({status:'missing'}),fallback:async()=>{probes++;return {profileId:'codex-lesser',capabilities:['read','send']};},
    activate:async(app,id)=>{activations.push(id);if(busy)throw Error('{"code":"REFRESH_DEFERRED_BUSY"}');},notify:()=>{},save:()=>{},now:()=>now,certifying:false};
  const prefs={fetches:{['codex:'+'f'.repeat(16)]:{done:true}}};
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[{app:'codex',status:'waiting'}]);
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[]);
  now+=3*60000;busy=false;
  assert.deepEqual(await fetchUnknownBuilds(prefs,deps),[{app:'codex',status:'attached'}]);
  assert.deepEqual([activations,probes],[['codex-caps','codex-caps'],0]);
});

test('a package counts as fuller only for the same bytes, and only if nothing is lost',()=>{
  const hashes={asarSha256:'1'},make=(id,capabilities,more={})=>({profile:{app:'codex',id,hashes,capabilities,...more}});
  const rows=[make('caps',['read','send','mcp']),make('same',['read','send']),make('bad',['read','send','mcp','create'],{revoked:true}),make('other',['read','send','mcp','create'],{hashes:{asarSha256:'2'}}),make('lossy',['read','mcp','create'])];
  const fuller=(profile,outdated)=>Compatibility.prototype.fuller.call({profiles:()=>rows},'codex',{profile:{id:'now',hashes,...profile},outdated});
  assert.equal(fuller({capabilities:['read','send']}),'caps');
  assert.equal(fuller({capabilities:['read','send','mcp']}),null);
  assert.equal(fuller({capabilities:['read','send','mcp']},true),'caps');
});
