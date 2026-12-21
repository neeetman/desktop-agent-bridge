import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {ROOT} from '../../src/compat/compatibility.mjs';
import {sourcePath} from '../../src/lib/paths.mjs';
import {findShared,publish,prune,sharedIds} from '../../src/compat/shared-packages.mjs';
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

test('publishing writes the active local profile into the catalog once, and only if the adapter bytes match',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'compat-publish-'));
  try{
    fs.mkdirSync(path.join(root,'compat'));
    fs.writeFileSync(path.join(root,'compat/catalog.json'),JSON.stringify({schemaVersion:1,profiles:[]}));
    for(const name of seed.adapterFiles)fs.copyFileSync(sourcePath(ROOT,name),path.join(root,name));
    const local={...seed,id:'codex-local-caps'},stale={...seed,id:'claude-local',app:'claude',adapterDigest:'0'.repeat(64)};
    const manager={state:()=>({apps:{codex:{profileId:local.id},claude:{profileId:stale.id}}}),
      profiles:()=>[{profile:local,adapterRoot:'elsewhere'},{profile:stale,adapterRoot:'elsewhere'}]};
    const first=publish(manager,{root});
    assert.deepEqual(first.results.map(r=>r.status),['published','adapter-differs']);
    assert.deepEqual(first.files,['compat/codex/codex-local-caps.json','compat/catalog.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'compat/codex/codex-local-caps.json'),'utf8')),local);
    assert.ok(sharedIds(root).has('codex:codex-local-caps'));
    assert.deepEqual(publish(manager,{root,app:'codex'}).results.map(r=>r.status),['shared']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'compat/catalog.json'),'utf8')).profiles.length,1);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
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
