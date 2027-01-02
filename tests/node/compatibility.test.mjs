import {projectURL,sourcePath} from "../../src/lib/paths.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {runWithCapability,Compatibility,adapterDigest,atomicJson,compatError} from '../../src/compat/compatibility.mjs';
import bindingModule from '../../src/compat/helper-binding.cjs';
import {DesktopTools} from '../../src/adapters/codex/native.mjs';
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
test('read circuit recovers only after a validated read; write circuits are never probed',async()=>{
 const f=fixture();try{
  const s=await f.manager.resolve('codex','read');await f.manager.trip('codex','read',s.binding);
  let calls=0;const op=async()=>{calls++;return {thread:{},turns:[]};};
  await assert.rejects(runWithCapability(f.manager,'codex','read',op,{recoverRead:true}),{code:'CONTRACT_MISMATCH'});
  f.tick(60001);
  await assert.rejects(runWithCapability(f.manager,'codex','read',op),{code:'CONTRACT_MISMATCH'});
  await runWithCapability(f.manager,'codex','read',op,{recoverRead:true});assert.equal(calls,1);assert.equal(f.manager.state().apps.codex.circuits.read,undefined);
  await f.manager.trip('codex','send',s.binding);f.tick(60001);
  await assert.rejects(runWithCapability(f.manager,'codex','send',op,{recoverRead:true}),{code:'CONTRACT_MISMATCH'});assert.equal(calls,1);
 }finally{f.close();}
});
test('a recovery probe that fails on one chat hands the slot back; a timeout keeps the rate limit',async()=>{
 const f=fixture();try{
  const s=await f.manager.resolve('codex','read');await f.manager.trip('codex','read',s.binding);f.tick(60001);
  const broken=async()=>{throw Object.assign(Error('invalid paginated history lineage'),{code:'NATIVE_TOOL_FAILED'});};
  await assert.rejects(runWithCapability(f.manager,'codex','read',broken,{recoverRead:true}),{code:'NATIVE_TOOL_FAILED'});
  assert.ok(f.manager.state().apps.codex.circuits.read,'a failed single-chat read does not close the breaker');
  // No minute wait: the next read, of a healthy chat, recovers at once.
  await runWithCapability(f.manager,'codex','read',async()=>({thread:{},turns:[]}),{recoverRead:true});
  assert.equal(f.manager.state().apps.codex.circuits.read,undefined);
  await f.manager.trip('codex','read',s.binding);f.tick(60001);
  await assert.rejects(runWithCapability(f.manager,'codex','read',async()=>{throw Error('Native request timeout: tools/call');},{recoverRead:true}),/timeout/);
  await assert.rejects(runWithCapability(f.manager,'codex','read',async()=>({thread:{},turns:[]}),{recoverRead:true}),{code:'CONTRACT_MISMATCH'});
 }finally{f.close();}
});
test('read recovery is single-flight, retains a failed circuit and rejects stale evidence',async()=>{
 const f=fixture();try{
  const s=await f.manager.resolve('codex','read');await f.manager.trip('codex','read',s.binding);f.tick(60001);
  const probe=await f.manager.resolve('codex','read',{lease:true,probeRead:true});f.tick(60001);
  await assert.rejects(f.manager.resolve('codex','read',{lease:true,probeRead:true}),{code:'CONTRACT_MISMATCH'});
  await f.manager.release(probe.leaseId);
  await assert.rejects(runWithCapability(f.manager,'codex','read',async()=>{throw compatError('CONTRACT_MISMATCH','still invalid');},{recoverRead:true}),{code:'CONTRACT_MISMATCH'});
  assert.ok(f.manager.state().apps.codex.circuits.read);f.tick(60001);
  await assert.rejects(runWithCapability(f.manager,'codex','read',async()=>{f.inventory().processes[0].createdAt='changed';return {};},{recoverRead:true}),{code:'CONFIG_EPOCH_CHANGED'});
  assert.ok(f.manager.state().apps.codex.circuits.read);
 }finally{f.close();}
});
function fixture(){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-compat-')),root=path.join(base,'checkout with spaces'),appdir=path.join(base,'application');fs.mkdirSync(path.join(appdir,'resources'),{recursive:true});fs.mkdirSync(root);
 const executable=path.join(appdir,'app.exe');fs.writeFileSync(executable,'exe');fs.writeFileSync(path.join(appdir,'chrome.dll'),'chrome');fs.writeFileSync(path.join(appdir,'resources/app.asar'),'asar');fs.writeFileSync(sourcePath(root,'adapter.cjs'),'// adapter v1\n');
 const hashes={executableSha256:sha('exe'),chromeSha256:sha('chrome'),asarSha256:sha('asar')};
 const profile={schemaVersion:1,coreApiVersion:1,id:'test-v1',app:'codex',platform:'win32',arch:'x64',packageVersion:'1.0.0',hashes,adapterFiles:['adapter.cjs'],adapterDigest:adapterDigest(root,['adapter.cjs']),capabilities:['read','send','execution','mcp','settings'],manifests:{execution:{...hashes},mcp:{...hashes}},evidence:{baseline:'fixture'},revoked:false};
 atomicJson(sourcePath(root,'compat/profile.json'),profile);atomicJson(sourcePath(root,'compat/catalog.json'),{schemaVersion:1,profiles:['compat/profile.json']});atomicJson(sourcePath(root,'runtime/connection.json'),{token:'fixture-secret'});
 let inventory={processes:[{app:'codex',pid:101,createdAt:'first',executable}],installed:[{app:'codex',version:'2.0.0',directory:'new-package'}]};
 let now=1000,maintenance=false;const manager=new Compatibility(root,{inventory:async()=>structuredClone(inventory),now:()=>now,alive:()=>true,idleProtectedMaintenance:()=>maintenance});
 const update=change=>{Object.assign(profile,change);atomicJson(sourcePath(root,'compat/profile.json'),profile);};
 return {base,root,appdir,profile,manager,update,inventory:()=>inventory,setInventory:value=>{inventory=value;},tick:value=>{now+=value;},setMaintenance:value=>{maintenance=value;},close:()=>fs.rmSync(base,{recursive:true,force:true})};
}
test('passive doctor verifies bytes without creating installation/state or exposing credentials',async()=>{const f=fixture();try{const before=fs.readdirSync(path.join(f.root,'runtime'));const result=await f.manager.doctor('codex');assert.equal(result.apps.codex.profileId,'test-v1');assert.equal(result.apps.codex.installedBuild.version,'2.0.0');assert.equal(result.apps.codex.runningBuild.packageVersion,'1.0.0');assert.deepEqual(fs.readdirSync(path.join(f.root,'runtime')),before);assert.ok(!JSON.stringify(result).includes('fixture-secret'));}finally{f.close();}});
test('doctor names corrupt state without exposing its contents or rewriting it', async () => {
 const f=fixture();
 try {
  const damaged=Buffer.from('\0private-fragment');
  fs.mkdirSync(f.manager.directory,{recursive:true});
  fs.writeFileSync(f.manager.file,damaged);
  await assert.rejects(f.manager.doctor('codex'), error =>
    error.code==='STATE_JSON_INVALID' && error.dispatchNotStarted &&
    error.message.includes(f.manager.file) && !error.message.includes('private-fragment'));
  assert.deepEqual(fs.readFileSync(f.manager.file),damaged);
 } finally { f.close(); }
});
test('accessDenied process row blocks only that app with PROCESS_SNAPSHOT_UNAVAILABLE rather than DESKTOP_NOT_RUNNING',async()=>{
 const f=fixture();try{
  f.setInventory({processes:[{app:'codex',pid:101,createdAt:null,executable:null,accessDenied:true}],installed:[]});
  const doc=await f.manager.doctor('codex');
  assert.equal(doc.apps.codex.code,'PROCESS_SNAPSHOT_UNAVAILABLE');
  await assert.rejects(f.manager.resolve('codex','read'),{code:'PROCESS_SNAPSHOT_UNAVAILABLE'});
 }finally{f.close();}
});
test('activate after desktop upgrade uses the new generation in binding rather than the previous blocked generation',async()=>{
 const f=fixture();try{
  await f.manager.resolve('codex','read');
  fs.writeFileSync(path.join(f.appdir,'resources/app.asar'),'asar-v2');
  f.setInventory({processes:[{app:'codex',pid:202,createdAt:'second',executable:path.join(f.appdir,'app.exe')}],installed:[]});
  await assert.rejects(f.manager.resolve('codex','read'),{code:'BUILD_UNSUPPORTED'});
  const hashesV2={executableSha256:sha('exe'),chromeSha256:sha('chrome'),asarSha256:sha('asar-v2')};
  const pkg=path.join(f.base,'pkg-v2');fs.mkdirSync(path.join(pkg,'adapter'),{recursive:true});
  fs.copyFileSync(sourcePath(f.root,'adapter.cjs'),path.join(pkg,'adapter/adapter.cjs'));
  atomicJson(path.join(pkg,'profile.json'),{...f.profile,id:'test-v2',packageVersion:'2.0.0',hashes:hashesV2,manifests:{execution:{...hashesV2},mcp:{...hashesV2}}});
  await f.manager.importPackage(pkg);
  const res=await f.manager.activate('codex','test-v2',{
   idleProbe:async()=>({authoritative:true,idle:true}),
   attachProbe:async sel=>{assert.equal(sel.binding.generation,sel.generation);return {ready:true,binding:sel.binding};},
  });
  assert.equal(res.activated,true);
  assert.equal(f.manager.state().apps.codex.binding.generation,f.manager.state().apps.codex.generation);
 }finally{f.close();}
});
test('doctor does not report a previous process as attached', async () => {
 const f=fixture();
 try {
  const selected=await f.manager.resolve('codex','read');
  await f.manager.report('codex',selected.binding,'attached');
  assert.equal((await f.manager.doctor('codex')).apps.codex.phase,'attached');
  f.inventory().processes[0].createdAt='after-reboot';
  const app=(await f.manager.doctor('codex')).apps.codex;
  assert.equal(app.profileId,'test-v1');
  assert.equal(app.phase,'notAttached');
  assert.equal(app.probe,null);
 } finally { f.close(); }
});
test('same PID recovers after unsupported hashes are added; capability revocation is immediately enforced',async()=>{const f=fixture();try{f.update({hashes:{...f.profile.hashes,executableSha256:sha('wrong')},manifests:{execution:{...f.profile.hashes,executableSha256:sha('wrong')}}});await assert.rejects(f.manager.resolve('codex','read'),{code:'BUILD_UNSUPPORTED'});f.update({hashes:{...f.profile.hashes,executableSha256:sha('exe')},manifests:{execution:{...f.profile.hashes,executableSha256:sha('exe')}}});const result=await f.manager.resolve('codex','send');assert.equal(result.runningBuild.pid,101);f.update({revoked:true});await assert.rejects(f.manager.resolve('codex','read'),{code:'PROFILE_REVOKED'});}finally{f.close();}});
test('a revoked selection does not follow a restarted desktop once the build is reported unsupported',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');f.update({revoked:true});await assert.rejects(f.manager.resolve('codex','read'),{code:'PROFILE_REVOKED'});f.setInventory({...f.inventory(),processes:[{...f.inventory().processes[0],pid:102,createdAt:'second'}]});await assert.rejects(f.manager.resolve('codex','read'),{code:'BUILD_UNSUPPORTED'});await assert.rejects(f.manager.resolve('codex','read'),{code:'BUILD_UNSUPPORTED'});assert.equal((await f.manager.doctor('codex')).apps.codex.code,'BUILD_UNSUPPORTED');}finally{f.close();}});
test('PID reuse changes generation; same-process replacement of bytes requires restart',async()=>{const f=fixture();try{const first=await f.manager.resolve('codex','read');f.inventory().processes[0].createdAt='second';const next=await f.manager.resolve('codex','read');assert.notEqual(first.binding.generation,next.binding.generation);fs.writeFileSync(path.join(f.appdir,'resources/app.asar'),'changed in place');await assert.rejects(f.manager.resolve('codex','read'),{code:'AWAITING_RESTART'});}finally{f.close();}});
test('ctime-only changes rehash native files without replacing bindings; changed bytes still require restart',async()=>{
 const f=fixture();try{
  const first=await f.manager.resolve('codex','read');
  const original=f.manager.fileFingerprint.bind(f.manager), baseline=original(f.inventory().processes[0].executable,'codex');
  const rows=JSON.parse(baseline.stamp);rows[0][5]=String(BigInt(rows[0][5])+1n);
  const metadataStamp=JSON.stringify(rows);
  f.manager.fileFingerprint=()=>({...baseline,stamp:metadataStamp});
  const refreshed=await f.manager.resolve('codex','read');
  assert.deepEqual(refreshed.binding,first.binding);
  assert.equal(f.manager.state().apps.codex.fileStamp,metadataStamp);
  // Even with unchanged path, ID, size and mtime hints, bytes must match.
  rows[0][5]=String(BigInt(rows[0][5])+1n);
  f.manager.fileFingerprint=()=>({...baseline,stamp:JSON.stringify(rows)});
  fs.writeFileSync(path.join(f.appdir,'app.exe'),'bad');
  await assert.rejects(f.manager.resolve('codex','send'),{code:'AWAITING_RESTART'});
 }finally{f.close();}
});

test('adapter tampering and copied installation identity are rejected',async()=>{const f=fixture();try{const selected=await f.manager.resolve('codex','read');fs.appendFileSync(path.join(f.root,'adapter.cjs'),'changed');assert.ok((await f.manager.resolve('codex','read')).binding);fs.appendFileSync(path.join(selected.adapterRoot,'adapter.cjs'),'tampered snapshot');await assert.rejects(f.manager.resolve('codex','read'),{code:'ADAPTER_STALE'});atomicJson(path.join(f.root,'runtime/updates/installation.json'),{installationId:'old',root:'other-directory'});await assert.rejects(f.manager.resolve('codex','read'),{code:'IDENTITY_MISMATCH'});}finally{f.close();}});
test('all unvalidated desktop write paths refuse before touching native transport',async()=>{let nativeCalls=0;const tools=new DesktopTools('fixture','caller',{guardRuntime:async()=>{throw compatError('BUILD_UNSUPPORTED','fixture');}});tools.rpc.request=async()=>{nativeCalls++;};for(const name of ['send_message_to_thread','create_thread'])await assert.rejects(tools.rawCall(name,{}),{code:'BUILD_UNSUPPORTED'});await assert.rejects(tools.readSettings('unmanaged'),{code:'BUILD_UNSUPPORTED'});assert.equal(nativeCalls,0);});
test('leases and protected chats block activation before helper replacement',async()=>{const f=fixture();try{const selected=await f.manager.resolve('codex','read',{lease:true});let attaches=0;await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({idle:true,authoritative:true}),attachProbe:async()=>{attaches++;}}),{code:'REFRESH_DEFERRED_BUSY'});await f.manager.release(selected.leaseId);atomicJson(path.join(f.root,'runtime/router/protected-threads.json'),{threadIds:['protected']});await assert.rejects(f.manager.activate('codex','test-v1'),{code:'REFRESH_DEFERRED_PROTECTED'});assert.equal(attaches,0);}finally{f.close();}});
test('idle-maintenance opt-in lets a Codex activation past protected chats only after the native idle probe',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');atomicJson(path.join(f.root,'runtime/router/protected-threads.json'),{threadIds:['protected']});f.setMaintenance(true);assert.equal((await f.manager.plan('codex','test-v1')).protectedIdleMaintenance,true);let attaches=0;await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({idle:false,authoritative:true}),attachProbe:async()=>{attaches++;}}),{code:'REFRESH_DEFERRED_BUSY'});assert.equal(attaches,0);await f.manager.recover('codex');f.setMaintenance(false);await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({idle:true,authoritative:true}),attachProbe:async()=>{attaches++;}}),{code:'REFRESH_DEFERRED_PROTECTED'});assert.equal(attaches,0);}finally{f.close();}});
test('idle activation commits a new epoch; rollback selects only a matching current build',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');const second={...f.profile,id:'test-v2'};atomicJson(path.join(f.root,'compat/second.json'),second);atomicJson(path.join(f.root,'compat/catalog.json'),{schemaVersion:1,profiles:['compat/profile.json','compat/second.json']});const result=await f.manager.activate('codex','test-v2',{idleProbe:async()=>({idle:true,authoritative:true}),attachProbe:async selected=>({ready:true,binding:selected.binding})});assert.equal(result.binding.activationEpoch,2);assert.equal(f.manager.state().apps.codex.previousProfileId,'test-v1');const restored=await f.manager.activate('codex','test-v1',{idleProbe:async()=>({idle:true,authoritative:true}),attachProbe:async selected=>({ready:true,binding:selected.binding})});assert.equal(restored.binding.activationEpoch,3);await assert.rejects(f.manager.plan('codex','nonexistent'),{code:'BUILD_UNSUPPORTED'});}finally{f.close();}});
test('an automatic switch that finds the desktop busy is withdrawn, so reads go on; a started one is not',async()=>{const f=fixture();try{
  await f.manager.resolve('codex','read');
  const busy={onlyIfIdle:true,idleProbe:async()=>({idle:false,authoritative:true}),attachProbe:async()=>assert.fail('must not attach')};
  await assert.rejects(f.manager.activate('codex','test-v1',busy),{code:'REFRESH_DEFERRED_BUSY'});
  assert.equal(f.manager.state().apps.codex.transition,null);
  const read=await f.manager.resolve('codex','read',{lease:true});await f.manager.release(read.leaseId);
  // It also clears a switch an older console left waiting.
  await assert.rejects(f.manager.activate('codex','test-v1',{...busy,onlyIfIdle:false}),{code:'REFRESH_DEFERRED_BUSY'});
  assert.equal(f.manager.state().apps.codex.transition.phase,'waitingIdle');
  await assert.rejects(f.manager.activate('codex','test-v1',busy),{code:'REFRESH_DEFERRED_BUSY'});
  assert.equal(f.manager.state().apps.codex.transition,null);
  // Once attachment may have begun, the outcome is unknown and still needs recovery.
  await assert.rejects(f.manager.activate('codex','test-v1',{onlyIfIdle:true,idleProbe:async()=>({idle:true,authoritative:true}),attachProbe:async()=>{throw Error('lost');}}),/lost/);
  assert.equal(f.manager.state().apps.codex.transition.phase,'recoveryRequired');
}finally{f.close();}});
test('busy/approval state defers; a restarted coordinator preserves transition without replay',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');let installs=0;await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({idle:false,authoritative:true}),attachProbe:async()=>{installs++;}}),{code:'REFRESH_DEFERRED_BUSY'});const restarted=new Compatibility(f.root,{inventory:async()=>f.inventory()});assert.equal(restarted.state().apps.codex.transition.phase,'waitingIdle');assert.equal(installs,0);assert.equal((await restarted.recover('codex')).recovered,true);assert.equal(restarted.state().apps.codex.transition,null);}finally{f.close();}});
test('crash after attachment begins blocks replay until desktop generation changes',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({idle:true,authoritative:true}),attachProbe:async()=>{throw Error('simulated crash');}}),/simulated/);assert.equal(f.manager.state().apps.codex.transition.phase,'recoveryRequired');await assert.rejects(f.manager.recover('codex'),{code:'RECOVERY_REQUIRED'});await assert.rejects(f.manager.resolve('codex','send'),{code:'REFRESH_DEFERRED_BUSY'});f.inventory().processes[0].createdAt='after-restart';assert.ok((await f.manager.resolve('codex','read')).binding);assert.equal(f.manager.state().apps.codex.transition,null);}finally{f.close();}});
test('stale helper reports and old install bindings cannot be mistaken for current readiness',async()=>{const f=fixture();try{const first=await f.manager.resolve('codex','read');f.inventory().processes[0].createdAt='new';const second=await f.manager.resolve('codex','read');await assert.rejects(f.manager.report('codex',first.binding,'ready'),{code:'CONFIG_EPOCH_CHANGED'});const guard=bindingModule.createGuard(f.root,'codex',second.binding);assert.throws(()=>guard.check({binding:first.binding,expiresAt:Date.now()+10000}),{code:'IDENTITY_MISMATCH'});assert.throws(()=>guard.replacement({binding:{...second.binding,root:'old-directory'}}),{code:'IDENTITY_MISMATCH'});assert.throws(()=>guard.check({binding:second.binding,expiresAt:0}),{code:'REQUEST_EXPIRED'});guard.check({binding:second.binding,expiresAt:Date.now()+10000});}finally{f.close();}});
test('local package import is content-addressed and rejects traversal or changed code',async()=>{const f=fixture();try{const directory=path.join(f.base,'package');fs.mkdirSync(path.join(directory,'adapter'),{recursive:true});fs.copyFileSync(path.join(f.root,'adapter.cjs'),path.join(directory,'adapter/adapter.cjs'));const profile={...f.profile,id:'imported'};atomicJson(path.join(directory,'profile.json'),profile);assert.equal((await f.manager.importPackage(directory)).profileId,'imported');assert.equal((await f.manager.importPackage(directory)).alreadyAvailable,true);assert.ok(f.manager.profiles().some(row=>row.profile.id==='imported'));profile.id='changed';atomicJson(path.join(directory,'profile.json'),profile);fs.appendFileSync(path.join(directory,'adapter/adapter.cjs'),'tampered');await assert.rejects(f.manager.importPackage(directory),{code:'ADAPTER_STALE'});profile.adapterFiles=['../escape'];atomicJson(path.join(directory,'profile.json'),profile);await assert.rejects(f.manager.importPackage(directory),{code:'INVALID_PROFILE'});}finally{f.close();}});
test('a resume carries on an asked-for wait only: it prepares nothing and drops an abandoned automatic switch',async()=>{const f=fixture();try{
  await f.manager.resolve('codex','read');
  const journal=()=>f.manager.state().journal.length;
  const never={resume:true,idleProbe:async()=>assert.fail('must not probe'),attachProbe:async()=>assert.fail('must not attach')};
  // Withdrawn between the supervisor's look and its call: nothing is prepared again.
  const before=journal();
  assert.deepEqual(await f.manager.activate('codex','test-v1',never),{activated:false});
  assert.equal(journal(),before);
  const wait=runner=>{const state=f.manager.state();state.apps.codex.transition={id:'t',onlyIfIdle:true,to:'test-v1',phase:'waitingIdle',...runner?{runner}:{}};f.manager.save(state);};
  // Its own runner is still at work.
  wait({pid:process.pid,id:'r',expiresAt:f.manager.now()+60000});
  await f.manager.activate('codex','test-v1',never);
  assert.equal(f.manager.state().apps.codex.transition.id,'t');
  // The runner was killed mid-wait: dropped, not waited on.
  wait();
  await f.manager.activate('codex','test-v1',never);
  assert.equal(f.manager.state().apps.codex.transition,null);
  // A wait that was asked for is carried on.
  await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({authoritative:true,idle:false})}),{code:'REFRESH_DEFERRED_BUSY'});
  assert.equal(f.manager.state().apps.codex.transition.onlyIfIdle,undefined);
  await f.manager.activate('codex','test-v1',{resume:true,idleProbe:async()=>({authoritative:true,idle:true}),attachProbe:async selected=>({ready:true,binding:selected.binding})});
  assert.equal(f.manager.state().apps.codex.transition,null);
}finally{f.close();}});
test('deferred when-idle activation resumes once without replacing a busy helper',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');let installs=0;await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>({authoritative:true,idle:false})}),{code:'REFRESH_DEFERRED_BUSY'});const id=f.manager.state().apps.codex.transition.id;await f.manager.activate('codex','test-v1',{idleProbe:async()=>({authoritative:true,idle:true}),attachProbe:async selected=>{installs++;return {ready:true,binding:selected.binding};}});assert.equal(installs,1);assert.ok(f.manager.state().journal.some(row=>row.id===id&&row.event==='transition.committed'));}finally{f.close();}});
test('immutable previous adapter survives source replacement and can actually be selected for rollback',async()=>{const f=fixture();try{const first=await f.manager.resolve('codex','read');const original=fs.readFileSync(path.join(first.adapterRoot,'adapter.cjs'),'utf8');fs.writeFileSync(path.join(f.root,'adapter.cjs'),'// v2');const second={...f.profile,id:'test-v2',adapterDigest:adapterDigest(f.root,['adapter.cjs'])};atomicJson(path.join(f.root,'compat/second.json'),second);atomicJson(path.join(f.root,'compat/catalog.json'),{schemaVersion:1,profiles:['compat/second.json']});await f.manager.activate('codex','test-v2',{idleProbe:async()=>({authoritative:true,idle:true}),attachProbe:async selected=>({ready:true,binding:selected.binding})});await f.manager.activate('codex','test-v1',{idleProbe:async()=>({authoritative:true,idle:true}),attachProbe:async selected=>{assert.equal(fs.readFileSync(path.join(selected.adapterRoot,'adapter.cjs'),'utf8'),original);return {ready:true,binding:selected.binding};}});}finally{f.close();}});
test('read-only profile does not grant write capabilities',async()=>{const f=fixture();try{f.update({capabilities:['read']});await f.manager.resolve('codex','read');await assert.rejects(f.manager.resolve('codex','send'),{code:'CAPABILITY_UNSUPPORTED'});}finally{f.close();}});
test('an OS lock is released when its Node owner crashes; no stale lockfile deletion is needed',async()=>{const f=fixture();let child;try{const url=projectURL("compatibility.mjs").href;const script=`import {Compatibility} from ${JSON.stringify(url)};const c=new Compatibility(process.argv[1]);await c.locked(async()=>{process.stdout.write('HELD\\n');await new Promise(()=>{});});`;child=spawn(process.execPath,['--input-type=module','-e',script,f.root],{windowsHide:true,stdio:['ignore','pipe','pipe']});child.stderr.resume();await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('lock owner did not start')),5000);child.on('error',reject);child.stdout.on('data',chunk=>{if(String(chunk).includes('HELD')){clearTimeout(timer);resolve();}});});const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;const result=await f.manager.locked(()=>42);assert.equal(result,42);}finally{if(child?.exitCode===null)child.kill();f.close();}});
test('concurrent activation requests cannot both replace helpers',async()=>{const f=fixture();try{await f.manager.resolve('codex','read');let enter,unblock,installs=0;const entered=new Promise(resolve=>enter=resolve),gate=new Promise(resolve=>unblock=resolve);const operation=f.manager.activate('codex','test-v1',{idleProbe:async()=>{enter();await gate;return {idle:true,authoritative:true};},attachProbe:async selected=>{installs++;return {ready:true,binding:selected.binding};}});await entered;await assert.rejects(f.manager.activate('codex','test-v1'),{code:'REFRESH_DEFERRED_BUSY'});await assert.rejects(f.manager.recover('codex'),{code:'REFRESH_DEFERRED_BUSY'});unblock();await operation;assert.equal(installs,1);}finally{f.close();}});
test('a contract circuit blocks only the affected capability and resets with a new desktop generation',async()=>{const f=fixture();try{const selected=await f.manager.resolve('codex','send');await f.manager.trip('codex','send',selected.binding);await assert.rejects(f.manager.resolve('codex','send'),{code:'CONTRACT_MISMATCH'});await f.manager.resolve('codex','read');f.inventory().processes[0].createdAt='fresh';await f.manager.resolve('codex','send');}finally{f.close();}});
test('a failure after native thread creation cannot be reported as a safe unsent creation',async()=>{let creates=0;const tools=new DesktopTools('fixture','caller',{guardRuntime:async(_app,_cap,fn)=>fn({binding:{generation:'fixture',activationEpoch:1}}),executionRuntime:{ensureExecution:async()=>{},executionRpc:async method=>{if(method==='create'){creates++;return {threadId:'native-created'};}}}});tools.rawCall=async()=>{throw compatError('CONTRACT_MISMATCH','readback changed');};await assert.rejects(tools.call('create_thread',{executionPolicy:{sandboxMode:'read-only'},requestId:'fixture',target:{type:'projectless'},prompt:'test'}),error=>error.dispatchNotStarted===false&&error.createdThreadId==='native-created');assert.equal(creates,1);});
test('global idle inventory includes every loaded-thread page and refuses broken pagination',async()=>{const cursors=[];const ids=await bindingModule.loadedThreadIds({sendAppServerRequest:async(method,args)=>{assert.equal(method,'thread/loaded/list');cursors.push(args.cursor);return args.cursor===null?{data:['idle-first-page'],nextCursor:'page2'}:{data:['busy-second-page'],nextCursor:null};}});assert.deepEqual(ids,['idle-first-page','busy-second-page']);assert.deepEqual(cursors,[null,'page2']);await assert.rejects(bindingModule.loadedThreadIds({sendAppServerRequest:async()=>({data:[],nextCursor:'same'})}),{code:'CONTRACT_MISMATCH'});});

test('a new process selects the most capable validated profile, not the first imported',async()=>{const f=fixture();try{
  // An older, less capable profile listed first (as an earlier import would be).
  const lesser={...f.profile,id:'test-v0',capabilities:['read','send']};
  atomicJson(sourcePath(f.root,'compat/lesser.json'),lesser);
  atomicJson(sourcePath(f.root,'compat/catalog.json'),{schemaVersion:1,profiles:['compat/lesser.json','compat/profile.json']});
  const result=await f.manager.doctor('codex');assert.equal(result.apps.codex.profileId,'test-v1');
  // A revoked capable profile is never preferred.
  f.update({revoked:true});const fallback=await f.manager.doctor('codex');assert.equal(fallback.apps.codex.profileId,'test-v0');
}finally{f.close();}});

test('an unchanged selection resolves without the cross-process lock or a state write; any change takes the locked path',async()=>{const f=fixture();try{
  let locks=0;const locked=f.manager.locked.bind(f.manager);f.manager.locked=fn=>{locks++;return locked(fn);};
  const stateFile=path.join(f.root,'runtime/updates/state.json');
  const first=await f.manager.resolve('codex','read');assert.equal(locks,1);
  const written=fs.statSync(stateFile).mtimeMs;
  const second=await f.manager.resolve('codex','send');assert.equal(locks,1);
  assert.deepEqual(second.binding,first.binding);assert.equal(second.profile.id,first.profile.id);assert.equal(second.adapterRoot,first.adapterRoot);
  assert.equal(fs.statSync(stateFile).mtimeMs,written);
  // A lease on an unchanged selection is a file of its own: no lock, no state write.
  const leaseDir=path.join(f.root,'runtime/updates/leases');
  const leased=await f.manager.resolve('codex','read',{lease:true});assert.equal(locks,1);
  assert.ok(fs.existsSync(path.join(leaseDir,leased.leaseId+'.json')));assert.equal(fs.statSync(stateFile).mtimeMs,written);
  await f.manager.release(leased.leaseId);assert.ok(!fs.existsSync(path.join(leaseDir,leased.leaseId+'.json')));assert.equal(locks,1);
  // An activation records its transition, then finds the live lease and defers without probing.
  const held=await f.manager.resolve('codex','read',{lease:true});let probes=0;
  await assert.rejects(f.manager.activate('codex','test-v1',{idleProbe:async()=>{probes++;return {authoritative:true,idle:true};},attachProbe:async()=>({ready:true}),drainMs:0}),{code:'REFRESH_DEFERRED_BUSY'});
  assert.equal(probes,0);assert.equal(f.manager.state().apps.codex.transition.phase,'waitingIdle');
  // While that transition waits, a new lease takes the locked path and is refused.
  await assert.rejects(f.manager.resolve('codex','read',{lease:true}),{code:'REFRESH_DEFERRED_BUSY'});
  await f.manager.release(held.leaseId);await f.manager.recover('codex');
  const afterRecover=await f.manager.resolve('codex','read',{lease:true});await f.manager.release(afterRecover.leaseId);
  // A read that ends on its own only delays the switch.
  const short=await f.manager.resolve('codex','read',{lease:true});setTimeout(()=>f.manager.release(short.leaseId),250);let leftover;
  await assert.rejects(f.manager.activate('codex','test-v1',{onlyIfIdle:true,idleProbe:async()=>{leftover=f.manager.liveLeaseFiles('codex').length;return {authoritative:true,idle:false};}}),{code:'REFRESH_DEFERRED_BUSY'});
  assert.equal(leftover,0);assert.ok(!f.manager.state().apps.codex.transition);
  // Expired leases and leases of dead processes are swept and never block.
  fs.writeFileSync(path.join(leaseDir,crypto.randomUUID()+'.json'),JSON.stringify({app:'codex',pid:999999,createdAt:0,expiresAt:0}));
  assert.deepEqual(f.manager.liveLeaseFiles('codex'),[]);assert.deepEqual(fs.readdirSync(leaseDir),[]);
  locks=0;
  // An unvalidated capability is reported by the locked path.
  await assert.rejects(f.manager.resolve('codex','create'),{code:'CAPABILITY_UNSUPPORTED'});assert.equal(locks,1);
  // New credentials change the binding epoch: locked path, new binding.
  atomicJson(sourcePath(f.root,'runtime/connection.json'),{token:'rotated-secret'});
  const rotated=await f.manager.resolve('codex','read');assert.equal(locks,2);assert.notEqual(rotated.binding.credentialEpoch,first.binding.credentialEpoch);
  await f.manager.resolve('codex','read');assert.equal(locks,2);
  // A tripped circuit is enforced by the locked path.
  await f.manager.trip('codex','send',rotated.binding);
  await assert.rejects(f.manager.resolve('codex','send'),{code:'CONTRACT_MISMATCH'});
  // A new desktop process generation is a change.
  f.inventory().processes[0].createdAt='restarted';const moved=await f.manager.resolve('codex','read');
  assert.notEqual(moved.binding.generation,rotated.binding.generation);
}finally{f.close();}});
