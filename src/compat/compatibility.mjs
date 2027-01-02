import {projectURL,sourcePath} from "../lib/paths.mjs";
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {generated,certifiedCapabilities,interfaceCapabilities,outdatedCheck,requiredCapability} from './capability-checks.mjs';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {readJson,writeJson as atomicJson} from '../lib/json-storage.mjs';
import {idleProtectedMaintenance as readIdleProtectedMaintenance} from '../core/maintenance-settings.mjs';

export const ROOT=fileURLToPath(projectURL(''));
const run=promisify(execFile);
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
export {readJson,atomicJson};
export function compatError(code,message,extra={}){return Object.assign(new Error(message),{code,status:503,dispatchNotStarted:true,dispatchStage:'notStarted',...extra});}
export function adapterDigest(root,files){return digest(canonical(Object.fromEntries([...files].sort().map(file=>[file,digest(fs.readFileSync(safeFile(root,file)))]))));}
// Files a package may carry on top of the adapter it was derived from: the retired N-API agent,
// and the peer delivery helper that discovery adds only for builds with the peer call site.
// Seeds never list them, so they do not count when a package is compared with its seed;
// the package's own adapterDigest still covers their bytes.
const ADDED_ADAPTER_FILES=new Set(['claude-attach-agent.js','claude-peer-send.cjs']);
const runtimeAdapterDigest=(root,files)=>adapterDigest(root,files.filter(file=>!ADDED_ADAPTER_FILES.has(file)));
function safeFile(root,name){if(typeof name!=='string'||path.isAbsolute(name)||name.includes('\\')||name.split('/').some(x=>['..','.',''].includes(x)))throw compatError('INVALID_PROFILE','Unsafe package path');const file=sourcePath(root,name);if(!file.startsWith(path.resolve(root)+path.sep))throw compatError('INVALID_PROFILE','Path escapes package');if(fs.existsSync(file)&&!fs.realpathSync(file).startsWith(fs.realpathSync(root)+path.sep))throw compatError('INVALID_PROFILE','Package symlink escapes its root');return file;}
export function validateProfile(profile){
  if(profile.evidence?.stage==='candidate')throw compatError('INVALID_PROFILE','Structural candidates require live validation before import');
  // A read fallback borrows the closest validated adapter for a build nobody has
  // validated: a structural match plus one live read-only probe, and nothing but reads.
  if(profile.evidence?.stage==='read-verified' && (canonical(profile.capabilities)!==canonical(['read'])||!/^[a-f0-9-]{36}$/i.test(profile.evidence.runId??'')||typeof profile.evidence.seed!=='string'||profile.evidence.probe?.connected!==true))throw compatError('INVALID_PROFILE','A read fallback covers reads only, after a live read probe');
  // The same borrowed adapter, on a build whose live interfaces all match what the bridge calls.
  if(profile.evidence?.stage==='interface-verified' && (!/^[a-f0-9-]{36}$/i.test(profile.evidence.runId??'')||typeof profile.evidence.seed!=='string'||!profile.capabilities?.includes('send')||canonical(interfaceCapabilities(profile.app,profile.evidence.probe))!==canonical(profile.capabilities)))throw compatError('INVALID_PROFILE','Interface evidence does not cover these capabilities');
  if(profile.evidence?.stage==='messaging-verified' && (!Array.isArray(profile.capabilities)||profile.capabilities.length!==2||!['read','send'].every(cap=>profile.capabilities.includes(cap))))throw compatError('INVALID_PROFILE','Messaging evidence only covers read and send');
  const expanded=profile.evidence?.stage==='capability-verified';
  const checkStatuses=['passed','deferred','failed','skipped','unsupported'];
  if(expanded && (!/^[a-f0-9-]{36}$/i.test(profile.evidence.runId)||!['create','permissions','mcp'].every(k=>checkStatuses.includes(profile.evidence.checks?.[k]?.status))||['archive','peerSend'].some(k=>profile.evidence.checks?.[k]!==undefined&&!checkStatuses.includes(profile.evidence.checks[k]?.status))))throw compatError('INVALID_PROFILE','Incomplete capability report');
  if(expanded && canonical(certifiedCapabilities(profile.app,profile.evidence.checks))!==canonical(profile.capabilities))throw compatError('INVALID_PROFILE','Profile capabilities disagree with native evidence');
  if(profile.schemaVersion!==1||profile.coreApiVersion!==(expanded?2:1)||!['codex','claude'].includes(profile.app)||!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(profile.id??'')||profile.platform!=='win32'||profile.arch!=='x64')throw compatError('INVALID_PROFILE','Unsupported profile identity or schema');
  if(!Array.isArray(profile.adapterFiles)||!profile.adapterFiles.length||!Array.isArray(profile.capabilities)||!profile.capabilities.length||!profile.manifests||!profile.evidence?.baseline)throw compatError('INVALID_PROFILE','Profile lacks adapter, capabilities, manifests or evidence');
  if(!/^[a-f0-9]{64}$/.test(profile.adapterDigest??''))throw compatError('INVALID_PROFILE','Invalid adapter digest');
  for(const key of profile.app==='codex'?['executableSha256','chromeSha256','asarSha256']:['executableSha256','asarSha256'])if(!/^[a-f0-9]{64}$/.test(profile.hashes?.[key]??''))throw compatError('INVALID_PROFILE','Invalid desktop hash');
  const allowed=expanded?['read','send','create','permissions','fullAccess','mcp','peerSend','archive','answer']:profile.app==='codex'?profile.evidence?.stage==='interface-verified'?['read','send','create','permissions','fullAccess','answer','mcp','archive']:['read','send','settings','execution','mcp']:profile.evidence?.stage==='interface-verified'?['read','send','identity','mcp','archive','answer']:['read','send','identity'];
  if(profile.capabilities.some(item=>!allowed.includes(item))||new Set(profile.capabilities).size!==profile.capabilities.length)throw compatError('INVALID_PROFILE','Unknown or duplicate capability');
  for(const file of profile.adapterFiles)safeFile(ROOT,file);
  for(const manifest of Object.values(profile.manifests))for(const [key,value] of Object.entries(profile.hashes))if(manifest[key]!==value)throw compatError('INVALID_PROFILE','Manifest/profile desktop hashes disagree');
  return profile;
}
export function coalesceInventory(load){
  let pending;
  return ()=>pending??=(Promise.resolve().then(load).finally(()=>{pending=null;}));
}
async function readWin32Inventory(args) {
  let python='python';try{python=readJson(path.join(ROOT,'runtime/supervisor/config.json')).python??python;}catch{}
  const {stdout}=await run(python,[sourcePath(ROOT,'desktop_inventory.py'),...args],{windowsHide:true,timeout:5000,maxBuffer:2*1024*1024});
  return JSON.parse(stdout.replace(/^\uFEFF/,''));
}

export function verifyWorker(record, processInfo) {
  // A record is written by the worker while it is running. A process born
  // after that observation cannot be that worker, even with the same PID.
  return processInfo?.Name?.toLowerCase() === 'node.exe' &&
    processInfo.ProcessId === record.pid &&
    Date.parse(processInfo.Created) <= Date.parse(record.at);
}

export const desktopInventory=coalesceInventory(async()=>{
  if(process.platform!=='win32')return {processes:[],installed:[]};
  const data=await readWin32Inventory([]);
  if(!Array.isArray(data.processes)||!Array.isArray(data.installed))throw compatError('PROCESS_SNAPSHOT_UNAVAILABLE','Invalid native desktop inventory');
  return data;
});
export class Compatibility {
  constructor(root=ROOT,{inventory=desktopInventory,now=Date.now,alive,idleProtectedMaintenance=readIdleProtectedMaintenance}={}){this.root=path.resolve(root);this.idleProtectedMaintenance=idleProtectedMaintenance;this.directory=path.join(this.root,'runtime/updates');this.file=path.join(this.directory,'state.json');this.inventory=inventory;this.now=now;this.alive=alive??(pid=>{try{process.kill(pid,0);return true;}catch{return false;}});}
  state(){const value=readJson(this.file,{schemaVersion:1,apps:{},leases:{},journal:[]});if(value?.schemaVersion!==1||!value.apps||!value.leases||!Array.isArray(value.journal))throw compatError('STATE_SCHEMA_UNSUPPORTED','Compatibility state schema is unsupported; no state was changed');return value;}
  async locked(fn){
    fs.mkdirSync(this.directory,{recursive:true});let python='python';try{python=readJson(path.join(this.root,'runtime/supervisor/config.json')).python??python;}catch{}
    const child=spawn(python,[sourcePath(ROOT,'coordinator-lock.py'),path.join(this.directory,'coordinator.lock')],{windowsHide:true,stdio:['pipe','pipe','pipe']});let acquired=false;
    child.stderr.resume();child.stdin.on('error',()=>{});
    try{
      await new Promise((resolve,reject)=>{let output='';const timer=setTimeout(()=>reject(compatError('COORDINATOR_BUSY','Coordinator lock timed out')),8000);child.on('error',error=>{clearTimeout(timer);reject(error);});child.on('exit',()=>{clearTimeout(timer);if(!acquired)reject(compatError('COORDINATOR_BUSY','Coordinator lock could not be acquired'));});child.stdout.on('data',chunk=>{output+=chunk;if(output.includes('"locked":true')){acquired=true;clearTimeout(timer);resolve();}});});
      return await fn();
    }finally{const exited=child.exitCode!==null||!child.pid?Promise.resolve():new Promise(resolve=>child.once('close',resolve));child.stdin.end('release\n');if(!acquired)child.kill();await exited;}
  }
  profiles(){
    const catalog=readJson(path.join(this.root,'compat/catalog.json'));if(catalog.schemaVersion!==1||!Array.isArray(catalog.profiles))throw compatError('INVALID_PROFILE','Invalid compatibility catalog');
    // A resident v1 client must still be able to load its catalog after a v2 import.
    const local=['imports.json','history.json','imports-v2.json','history-v2.json'].flatMap(file=>readJson(path.join(this.directory,file),[]));
    const result=[...catalog.profiles.map(file=>({profile:readJson(safeFile(this.root,file)),adapterRoot:this.root})),...local.map(item=>({profile:readJson(path.join(this.directory,'packages',item.digest,'profile.json')),adapterRoot:path.join(this.directory,'packages',item.digest,'adapter')}))];
    const ids=new Map();for(const row of result){validateProfile(row.profile);const id=row.profile.app+':'+row.profile.id,previous=ids.get(id);if(previous&&canonical({...previous.profile,revoked:false})!==canonical({...row.profile,revoked:false}))throw compatError('INVALID_PROFILE','A profile ID cannot be reused for different contents');if(previous?.profile.revoked||(catalog.revoked??[]).includes(id))row.profile={...row.profile,revoked:true};ids.set(id,row);}
    const rows=[...ids.values()];
    for(const row of rows){
      if(!generated(row.profile))continue;
      const exactSeed=ids.get(row.profile.app+':'+row.profile.evidence.seed);
      const rowRuntime=runtimeAdapterDigest(row.adapterRoot,row.profile.adapterFiles);
      const validSeed=exactSeed
        ?!exactSeed.profile.revoked&&(exactSeed.profile.adapterDigest===row.profile.adapterDigest||runtimeAdapterDigest(exactSeed.adapterRoot,exactSeed.profile.adapterFiles)===rowRuntime)
        :rows.some(c=>!generated(c.profile)&&!c.profile.revoked&&c.profile.app===row.profile.app&&runtimeAdapterDigest(c.adapterRoot,c.profile.adapterFiles)===rowRuntime);
      // Implicit revocation: the build itself is not known bad, only the
      // adapter it was generated from is gone; discovery may re-derive it.
      if(!validSeed&&!row.profile.revoked){row.original=row.profile;row.profile={...row.profile,revoked:true};row.staleSeed=true;}
    }
    return rows;
  }
  effectiveCapabilities(selected){
    const capabilities=[...selected.profile.capabilities];
    // Claude's version 1 profiles start chats under "send"; name it so the console shows it.
    if(selected.profile.app==='claude'&&selected.profile.evidence?.stage==='interface-verified')return [...capabilities,'create'];
    if(selected.profile.app!=='codex'||capabilities.includes('fullAccess'))return capabilities;
    const matching=this.profiles().find(({profile,adapterRoot})=>
      !profile.revoked && profile.app==='codex' && profile.capabilities.includes('fullAccess') &&
      profile.evidence?.stage==='capability-verified' &&
      canonical(profile.hashes)===canonical(selected.profile.hashes) &&
      canonical(profile.manifests.execution)===canonical(selected.profile.manifests.execution) &&
      (profile.adapterDigest===selected.profile.adapterDigest||
        runtimeAdapterDigest(adapterRoot,profile.adapterFiles)===runtimeAdapterDigest(selected.adapterRoot,selected.profile.adapterFiles)) &&
      adapterDigest(adapterRoot,profile.adapterFiles)===profile.adapterDigest);
    if(matching)capabilities.push('fullAccess');
    return capabilities;
  }
  pin(selected){
    const hash=digest(canonical(selected.profile)),target=path.join(this.directory,'packages',hash),adapterRoot=path.join(target,'adapter');
    if(!fs.existsSync(path.join(target,'profile.json'))){fs.mkdirSync(adapterRoot,{recursive:true});for(const name of selected.profile.adapterFiles){const file=safeFile(adapterRoot,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.copyFileSync(safeFile(selected.adapterRoot,name),file);}if(adapterDigest(adapterRoot,selected.profile.adapterFiles)!==selected.profile.adapterDigest)throw compatError('ADAPTER_STALE','Adapter changed while copying immutable snapshot');atomicJson(path.join(target,'profile.json'),selected.profile);}
    const historyFile=path.join(this.directory,selected.profile.coreApiVersion===2?'history-v2.json':'history.json');
    const history=readJson(historyFile,[]);if(!history.some(item=>item.digest===hash)){history.push({digest:hash});atomicJson(historyFile,history);}
    return {...selected,adapterRoot};
  }
  identity(){
    const file=path.join(this.directory,'installation.json');let identity=readJson(file,null);
    if(identity&&identity.root!==this.root)throw compatError('IDENTITY_MISMATCH','Installation state was copied from another directory; reinitialize explicitly');
    if(!identity){identity={installationId:crypto.randomUUID(),root:this.root};atomicJson(file,identity);}return identity;
  }
  fileFingerprint(executable,app){
    const files={executableSha256:executable,asarSha256:path.join(path.dirname(executable),'resources/app.asar'),...(app==='codex'?{chromeSha256:path.join(path.dirname(executable),'chrome.dll')}:{})};
    return {files,stamp:canonical(Object.entries(files).map(([key,file])=>{const s=fs.statSync(file,{bigint:true});return [key,path.resolve(file),String(s.ino),String(s.size),String(s.mtimeNs),String(s.ctimeNs)];}))};
  }
  // The bridge's own adapter files a new package would be made from. When they change, a
  // build checked with the older files is worth checking again.
  seedAdapter(app){
    const digests=this.profiles().filter(({profile,adapterRoot})=>profile.app===app&&!generated(profile)&&!profile.revoked&&adapterRoot===this.root).map(row=>row.profile.adapterDigest);
    return digests.length?digest([...new Set(digests)].sort().join()).slice(0,16):null;
  }
  // A package already here for the same bytes that does all the selected one does, and more or
  // with the current adapter. A selection stays with its process, so nothing else would find it.
  fuller(app,selected){
    const own=selected.profile.capabilities;
    return this.profiles().map((row,index)=>({row,index})).filter(({row:{profile}})=>profile.app===app&&!profile.revoked&&profile.id!==selected.profile.id&&
      canonical(profile.hashes)===canonical(selected.profile.hashes)&&own.every(item=>profile.capabilities.includes(item))&&
      (selected.outdated||profile.capabilities.length>own.length))
      .sort((a,b)=>b.row.profile.capabilities.length-a.row.profile.capabilities.length||b.index-a.index)[0]?.row.profile.id??null;
  }
  evaluate(app,inventory,state,requestedId){
    const processes=inventory.processes.filter(row=>row.app===app);
    if(processes.some(row=>row.accessDenied))throw compatError('PROCESS_SNAPSHOT_UNAVAILABLE',`Cannot inspect ${app} desktop process (access denied)`);
    if(processes.length!==1)throw compatError(processes.length?'AMBIGUOUS_DESKTOP':'DESKTOP_NOT_RUNNING',`Exactly one ${app} desktop main process is required`);
    const processInfo=processes[0],generation=digest(canonical(processInfo));const old=state.apps[app]??{};
    const {files,stamp}=this.fileFingerprint(processInfo.executable,app);
    let hashes;
    if(old.generation===generation&&old.fileStamp&&old.fileStamp!==stamp){
      // Windows ctime also changes for metadata updates. Revalidate every byte
      // only when path, file ID, size and mtime stayed identical; real file
      // replacement or content changes still require a new desktop process.
      const contentStamp=value=>canonical(JSON.parse(value).map(row=>row.slice(0,-1)));
      if(contentStamp(old.fileStamp)!==contentStamp(stamp))throw compatError('AWAITING_RESTART','Desktop files changed within the running process generation');
      hashes=Object.fromEntries(Object.entries(files).map(([key,file])=>[key,digest(fs.readFileSync(file))]));
      if(canonical(hashes)!==canonical(old.runningBuild?.hashes))throw compatError('AWAITING_RESTART','Desktop files changed within the running process generation');
    }
    hashes??=old.generation===generation&&old.fileStamp===stamp?old.runningBuild.hashes:Object.fromEntries(Object.entries(files).map(([key,file])=>[key,digest(fs.readFileSync(file))]));
    const matches=this.profiles().filter(row=>row.profile.app===app&&Object.entries(hashes).every(([key,value])=>row.profile.hashes[key]===value));
    // A new process takes the most capable validated match, so a re-certified
    // profile (for example one that added mcp) wins over an older import.
    const preferred=matches.filter(row=>!row.profile.revoked).map((row,index)=>({row,index})).sort((a,b)=>b.row.profile.capabilities.length-a.row.profile.capabilities.length||b.index-a.index)[0]?.row;
    // Keep a live selection only for the process it was bound to. A blocked
    // evaluation records a new generation without a selection, so the binding
    // (written only on selection) tells a restarted process from the same one.
    const sticky=old.generation===generation&&old.binding?.generation===generation?old.profileId:undefined;
    let chosen=matches.find(row=>row.profile.id===(requestedId??sticky))??(!requestedId?preferred:undefined);
    if(!chosen)throw compatError('BUILD_UNSUPPORTED',`No validated ${app} profile matches the running desktop bytes`,{runningBuild:{...processInfo,hashes},fileStamp:stamp,generation});
    // A bridge update that changes the adapter retires the packages made from the older files,
    // but the helper already in this process keeps running from its verified snapshot until
    // the desktop restarts or another package is activated.
    const outdated=!!chosen.staleSeed&&!requestedId&&sticky===chosen.profile.id;
    const {adapterRoot}=chosen,profile=outdated?chosen.original:chosen.profile;if(profile.revoked)throw compatError('PROFILE_REVOKED','Selected compatibility profile was revoked');
    if(adapterDigest(adapterRoot,profile.adapterFiles)!==profile.adapterDigest)throw compatError('ADAPTER_STALE','Adapter bytes no longer match the validated profile');
    return {profile,adapterRoot,...outdated?{outdated:true}:{},profileDigest:digest(canonical(profile)),generation,fileStamp:stamp,runningBuild:{...processInfo,hashes,packageVersion:profile.packageVersion,observedPackageVersion:processInfo.executable.match(/_(\d+(?:\.\d+){2,3})_/)?.[1]??null},installedBuild:inventory.installed.find(row=>row.app===app)??null};
  }
  save(state,event){if(event){state.journal.push({at:new Date(this.now()).toISOString(),...event});state.journal=state.journal.slice(-1000);}atomicJson(this.file,state);}
  // Nearly every call finds the selection unchanged: same desktop process, profile
  // and credentials. Answer those without the cross-process lock or a state write.
  // Under many concurrent tasks the locked path queued past the lock timeout
  // ("Coordinator lock could not be acquired"). Anything not provably unchanged,
  // and every lease request, takes the locked path below. This path never writes.
  resolveUnchanged(app,capability,inventory,pid){
    let state,selected;
    try{state=this.state();selected=this.evaluate(app,inventory,state);}catch{return null;}
    const old=state.apps[app];
    if(!old||old.phase==='blocked'||old.transition||old.profileId!==selected.profile.id||old.generation!==selected.generation||old.profileDigest!==selected.profileDigest||old.fileStamp!==selected.fileStamp)return null;
    if(pid&&selected.runningBuild.pid!==pid)return null;
    const required=requiredCapability(selected.profile,capability);
    if(!selected.profile.capabilities.includes(required))return null;
    const circuit=old.circuits?.[capability];
    if(circuit&&circuit.generation===selected.generation&&circuit.profileDigest===selected.profileDigest)return null;
    const connection=readJson(path.join(this.root,app==='codex'?'runtime/connection.json':'runtime/claude-relay/connection.json'),null);
    if(!connection?.token||digest(connection.token)!==old.credentialDigest)return null;
    const identity=readJson(path.join(this.directory,'installation.json'),null);
    if(!identity||identity.root!==this.root)return null;
    const binding={installationId:identity.installationId,root:this.root,credentialEpoch:old.credentialEpoch??0,generation:selected.generation,activationEpoch:old.activationEpoch??0,profileDigest:selected.profileDigest,adapterDigest:selected.profile.adapterDigest};
    if(canonical(binding)!==canonical(old.binding))return null;
    // The immutable adapter snapshot must already exist; creating it is a write.
    const hash=digest(canonical(selected.profile)),target=path.join(this.directory,'packages',hash);
    if(!fs.existsSync(path.join(target,'profile.json')))return null;
    const pinned={...selected,adapterRoot:path.join(target,'adapter')};
    return {app,...pinned,binding:old.binding,effectiveCapabilities:this.effectiveCapabilities(pinned)};
  }
  // In-flight native requests hold a lease that blocks adapter activation. A lease
  // on an unchanged selection is a small file of its own, so a native call needs
  // neither the cross-process lock nor a rewrite of the shared state file.
  // Ordering: a caller writes its lease and then checks for a transition; an
  // activation records its transition and then checks the leases. At least one
  // side therefore sees the other.
  leaseDirectory(){return path.join(this.directory,'leases');}
  writeLeaseFile(app,binding){
    const id=crypto.randomUUID(),directory=this.leaseDirectory();fs.mkdirSync(directory,{recursive:true});
    fs.writeFileSync(path.join(directory,id+'.json'),JSON.stringify({app,pid:process.pid,createdAt:this.now(),expiresAt:this.now()+120000,binding}),{flag:'wx',mode:0o600});
    return id;
  }
  removeLeaseFile(id){
    if(!/^[0-9a-f-]{36}$/.test(id??''))return false;
    try{fs.unlinkSync(path.join(this.leaseDirectory(),id+'.json'));return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}
  }
  // Live lease files for an app; expired leases and leases of dead processes are removed.
  liveLeaseFiles(app){
    let names=[];try{names=fs.readdirSync(this.leaseDirectory()).filter(name=>name.endsWith('.json'));}catch{return [];}
    const live=[];
    for(const name of names){
      const file=path.join(this.leaseDirectory(),name);let item;
      try{item=JSON.parse(fs.readFileSync(file,'utf8'));}catch{continue;}
      if(item.expiresAt>this.now()&&this.alive(item.pid)){if(item.app===app)live.push(item);}
      else{try{fs.unlinkSync(file);}catch{}}
    }
    return live;
  }
  async resolve(app,capability,{pid,lease=false,probeRead=false}={}){
    const inventory=await this.inventory();
    const unchanged=this.resolveUnchanged(app,capability,inventory,pid);
    if(unchanged&&!lease)return unchanged;
    if(unchanged&&lease){
      const leaseId=this.writeLeaseFile(app,unchanged.binding);
      let transition=true;try{transition=!!this.state().apps[app]?.transition;}catch{}
      if(!transition)return {...unchanged,leaseId};
      this.removeLeaseFile(leaseId); // A transition appeared: the locked path decides.
    }
    return this.locked(()=>{
      const state=this.state(),identity=this.identity();let selected;
      try{selected=this.evaluate(app,inventory,state);}catch(error){const old=state.apps[app]??{};state.apps[app]={...old,...error.runningBuild?{runningBuild:error.runningBuild,fileStamp:error.fileStamp,generation:error.generation}:{},phase:'blocked',blockedReason:error.code,lastError:error.message};this.save(state);throw error;}
      const old=state.apps[app]??{};
      if(pid&&selected.runningBuild.pid!==pid)throw compatError('IDENTITY_MISMATCH','Requested PID is not the selected desktop main process');
      const required=requiredCapability(selected.profile,capability);
      if(!selected.profile.capabilities.includes(required))throw compatError('CAPABILITY_UNSUPPORTED',`${capability} is not validated for this build`);
      const circuit=old.circuits?.[capability];
      const blocked=circuit&&circuit.generation===selected.generation&&circuit.profileDigest===selected.profileDigest;
      const probing=blocked&&capability==='read'&&probeRead&&lease;
      if(blocked){
        const owner=state.leases[circuit.probeLeaseId];
        if(!probing||this.now()-Date.parse(circuit.lastProbeAt??circuit.at)<60000||owner&&owner.expiresAt>this.now()&&this.alive(owner.pid))
          throw compatError('CONTRACT_MISMATCH',`${capability} is blocked after a native contract mismatch; read recovery is rate limited, writes require validated activation`);
      }
      if(old.transition&&old.transition.generation===selected.generation)throw compatError('REFRESH_DEFERRED_BUSY','An adapter transition is waiting for safe activation');
      if(old.transition){old.transition=null;this.save(state,{app,event:'transition.recoveredAfterProcessRestart'});}
      const connection=readJson(path.join(this.root,app==='codex'?'runtime/connection.json':'runtime/claude-relay/connection.json'),null);
      if(!connection?.token)throw compatError('CREDENTIALS_NOT_READY','Start the local HTTP/relay service before native attachment');
      const credentialDigest=digest(connection.token);const changed=old.generation!==selected.generation||old.profileDigest!==selected.profileDigest||old.credentialDigest!==credentialDigest;
      if(changed&&old.generation===selected.generation&&['ready','attached'].includes(old.phase))throw compatError('ADAPTER_STALE','Live helper selection changed; use idle activation or restart the desktop during maintenance');
      const activationEpoch=(old.activationEpoch??0)+(changed?1:0),credentialEpoch=(old.credentialEpoch??0)+(old.credentialDigest!==credentialDigest?1:0);
      const binding={installationId:identity.installationId,root:this.root,credentialEpoch,generation:selected.generation,activationEpoch,profileDigest:selected.profileDigest,adapterDigest:selected.profile.adapterDigest};
      selected=this.pin(selected);
      const row={...old,...selected,circuits:changed?{}:old.circuits??{},profileId:selected.profile.id,binding,credentialDigest,credentialEpoch,activationEpoch,phase:changed?'selected':old.phase==='blocked'?'selected':old.phase??'selected',blockedReason:null};
      state.apps[app]=row;
      const result={app,...selected,binding,effectiveCapabilities:this.effectiveCapabilities(selected)};
      if(lease){result.leaseId=crypto.randomUUID();state.leases[result.leaseId]={app,pid:process.pid,createdAt:this.now(),expiresAt:this.now()+120000,binding};}
      if(probing){result.readProbe=true;row.circuits.read={...circuit,lastProbeAt:new Date(this.now()).toISOString(),probeLeaseId:result.leaseId};}
      this.save(state,changed?{app,event:'selection',profileId:row.profileId,generation:row.generation,activationEpoch}:undefined);return result;
    });
  }
  async release(id){if(this.removeLeaseFile(id))return;return this.locked(()=>{const state=this.state();delete state.leases[id];this.save(state);});}
  // A probe that failed on one chat (a missing thread, an unavailable host) says nothing
  // about the native contract: hand the probe slot back so the next read, likely of a
  // healthy chat, can confirm recovery instead of waiting behind a broken chat's poller.
  async reopenReadProbe(selection){
    return this.locked(()=>{
      const state=this.state(),circuit=state.apps[selection.app]?.circuits?.read;
      if(circuit?.probeLeaseId!==selection.leaseId)return;
      delete circuit.lastProbeAt;delete circuit.probeLeaseId;circuit.reopenedAt=new Date(this.now()).toISOString();this.save(state);
    });
  }
  async confirmReadProbe(selection){
    const inventory=await this.inventory();
    return this.locked(()=>{
      const state=this.state(),row=state.apps[selection.app],circuit=row?.circuits?.read;
      const checked=this.evaluate(selection.app,inventory,state);
      if(!sameBinding(row?.binding,selection.binding)||row.transition||checked.generation!==selection.generation||checked.profileDigest!==selection.profileDigest||circuit?.probeLeaseId!==selection.leaseId)
        throw compatError('CONFIG_EPOCH_CHANGED','Read probe no longer matches the active adapter');
      delete row.circuits.read;this.save(state,{app:selection.app,event:'capability.readRecovered'});
    });
  }
  async trip(app,capability,binding){return this.locked(()=>{const state=this.state(),row=state.apps[app];if(row&&sameBinding(row.binding,binding)){row.circuits??={};row.circuits[capability]={generation:binding.generation,profileDigest:binding.profileDigest,at:new Date(this.now()).toISOString()};this.save(state,{app,event:'capability.contractMismatch',capability});}});}
  async report(app,binding,phase,details={}){return this.locked(()=>{const state=this.state(),row=state.apps[app];if(!row||row.phase==='blocked'||row.transition||canonical(row.binding)!==canonical(binding))throw compatError('CONFIG_EPOCH_CHANGED','Stale helper observation rejected');row.phase=phase;row.probe={at:new Date(this.now()).toISOString(),...details};row.helperProbes??={};row.helperProbes[details.kind??'monitor']=row.probe;this.save(state);return {reported:true};});}
  async doctor(app){
    const inventory=await this.inventory(),state=this.state();const apps={};
    for(const name of app?[app]:['codex','claude']){
      try {
        const row=this.evaluate(name,inventory,state),previous=state.apps[name];
        const current=previous?.generation===row.generation&&previous.profileDigest===row.profileDigest?previous:null;
        apps[name]={runningBuild:row.runningBuild,installedBuild:row.installedBuild,profileId:row.profile.id,profileDigest:row.profileDigest,adapterDigest:row.profile.adapterDigest,capabilities:this.effectiveCapabilities(row),evidenceStage:row.profile.evidence?.stage??null,...row.outdated?{outdatedAdapter:true}:{},...outdatedCheck(row.profile)?{outdatedCheck:true}:{},fullerProfile:this.fuller(name,row),seedAdapter:this.seedAdapter(name),phase:current?.phase??'notAttached',probe:current?.probe??null,circuits:current?.circuits??{},transition:current?.transition??null};
      } catch(error) {
        apps[name]={phase:'blocked',installedBuild:inventory.installed.find(row=>row.app===name)??null,runningBuild:error.runningBuild??null,code:error.code??'DIAGNOSTIC_ERROR',error:error.message};
        try{apps[name].seedAdapter=this.seedAdapter(name);}catch{}
      }
    }
    const workerDirectory = path.join(this.root,'runtime/router/mcp-workers');
    const workers = [];
    if (fs.existsSync(workerDirectory)) {
      for (const name of fs.readdirSync(workerDirectory).filter(name => /^\d+\.json$/.test(name))) {
        const record = readJson(path.join(workerDirectory,name));
        workers.push({...record,alive:false});
      }
    }
    const candidates = workers.filter(record => Number.isSafeInteger(record.pid) && record.pid > 0 && this.alive(record.pid));
    if (candidates.length) {
      try {
        const rows = await readWin32Inventory(['--workers', ...candidates.map(row => String(row.pid))]);
        const byPid = new Map(rows.map(row => [row.ProcessId,row]));
        for (const record of candidates) {
          const info = byPid.get(record.pid);
          record.alive = info?.accessDenied ? null : verifyWorker(record, info);
        }
      } catch {
        for (const record of candidates) record.alive = null;
      }
    }
    return {passive:true,attached:false,apps,workers};
  }
  async plan(app,profileId){const inventory=await this.inventory();const state=this.state(),selected=this.evaluate(app,inventory,state,profileId);return {app,from:state.apps[app]?.profileId??null,to:selected.profile.id,generation:selected.generation,requiresIdle:true,requiresHelperProbe:true,rollbackPossible:!!state.apps[app]?.previousProfileId,protected:this.protectedThreads().length>0,protectedIdleMaintenance:app==='codex'&&this.idleProtectedMaintenance()};}
  protectedThreads(){return readJson(path.join(this.root,'runtime/router/protected-threads.json'),{threadIds:[]}).threadIds??[];}
  // A waiting transition holds back all native work, reads included. onlyIfIdle (automatic switches)
  // withdraws it when the desktop is busy, so the current adapter keeps working until the next try.
  // resume (the supervisor) only carries on a wait somebody asked for: it never prepares a switch,
  // and drops an onlyIfIdle one whose runner is gone instead of waiting on it.
  async activate(app,profileId,{idleProbe,attachProbe,onlyIfIdle=false,resume=false,drainMs=6000}={}){
    const inventory=await this.inventory();let transition;const runner={pid:process.pid,id:crypto.randomUUID(),expiresAt:this.now()+180000};
    await this.locked(()=>{
      const state=this.state();
      if(resume){
        const row=state.apps[app],pending=row?.transition;
        if(pending?.phase!=='waitingIdle'||pending.to!==profileId)return;
        if(pending.onlyIfIdle){
          if(!(pending.runner?.expiresAt>this.now()&&this.alive(pending.runner.pid))){row.transition=null;this.save(state,{app,event:'transition.withdrawn',id:pending.id,code:'RUNNER_GONE'});}
          return;
        }
      }
      const selected=this.pin(this.evaluate(app,inventory,state,profileId)),old=state.apps[app];
      if(!old)throw compatError('NOT_INITIALIZED','Resolve the running desktop before activation');
      // Codex helper replacement touches every chat. Protected chats block it unless the local
      // operator opted in to idle maintenance; idleProbe below then confirms every loaded chat,
      // protected ones included, is idle with no pending approval before anything is replaced.
      if(this.protectedThreads().length&&!(app==='codex'&&this.idleProtectedMaintenance()))throw compatError('REFRESH_DEFERRED_PROTECTED','Protected chats block helper replacement');
      for(const item of Object.values(state.leases))if(item.app===app&&item.expiresAt>this.now()&&this.alive(item.pid))throw compatError('REFRESH_DEFERRED_BUSY','Native requests are still in flight');
      if(old.transition){if(old.transition.phase!=='waitingIdle'||old.transition.to!==profileId)throw compatError('REFRESH_DEFERRED_BUSY','A previous transition must be recovered first');if(old.transition.runner?.expiresAt>this.now()&&this.alive(old.transition.runner.pid))throw compatError('REFRESH_DEFERRED_BUSY','Another activation runner owns this transition');if(old.transition.candidate.profileDigest!==selected.profileDigest||old.transition.generation!==selected.generation)throw compatError('CONFIG_EPOCH_CHANGED','Pending activation candidate changed; cancel or recover it first');transition=old.transition;transition.runner=runner;if(!onlyIfIdle)delete transition.onlyIfIdle;this.save(state);return;}
      transition={id:crypto.randomUUID(),runner,...onlyIfIdle?{onlyIfIdle:true}:{},from:old.profileId,to:profileId,generation:selected.generation,phase:'waitingIdle',candidate:selected,previous:structuredClone({...old,transition:undefined})};
      old.transition=transition;this.save(state,{app,event:'transition.prepared',id:transition.id});
    });
    if(!transition)return {activated:false};
    try{
      // The transition is recorded; lease files written before it are visible now.
      // The console and router read all the time, so one look would nearly always find a short
      // read under way. New ones are held back from here on: let those few finish.
      for(const until=Date.now()+drainMs;this.liveLeaseFiles(app).length&&Date.now()<until;)await new Promise(resolve=>setTimeout(resolve,100));
      if(this.liveLeaseFiles(app).length)throw compatError('REFRESH_DEFERRED_BUSY','Native requests are still in flight');
      const idle=await idleProbe?.(transition.previous);if(!idle?.authoritative||!idle.idle)throw compatError('REFRESH_DEFERRED_BUSY','Native global idle/approval state is not confirmed');
      const binding={...transition.previous.binding,generation:transition.generation,activationEpoch:transition.previous.activationEpoch+1,profileDigest:transition.candidate.profileDigest,adapterDigest:transition.candidate.profile.adapterDigest};
      await this.locked(()=>{const state=this.state(),current=state.apps[app].transition;if(current?.id!==transition.id||current.runner?.id!==runner.id||current.phase!=='waitingIdle')throw compatError('CONFIG_EPOCH_CHANGED','Activation ownership changed');current.phase='attaching';current.binding=binding;this.save(state,{app,event:'transition.attaching',id:transition.id});});
      const result=await attachProbe?.({...transition.candidate,app,binding});
      if(!result?.ready||canonical(result.binding)!==canonical(binding))throw compatError('CONTRACT_MISMATCH','Candidate helper probe did not confirm binding/readiness');
      await this.locked(async()=>{const state=this.state(),current=state.apps[app];if(current.transition?.id!==transition.id)throw compatError('CONFIG_EPOCH_CHANGED','Transition changed concurrently');const checked=this.pin(this.evaluate(app,await this.inventory(),state,profileId));if(checked.generation!==transition.generation||checked.profileDigest!==transition.candidate.profileDigest)throw compatError('CONFIG_EPOCH_CHANGED','Desktop/profile changed during activation');state.apps[app]={...transition.previous,...checked,profileId,previousProfileId:transition.from,binding,activationEpoch:binding.activationEpoch,phase:'ready',circuits:{},transition:null};this.save(state,{app,event:'transition.committed',id:transition.id});});
      return {activated:true,profileId,binding};
    }catch(error){await this.locked(()=>{const state=this.state();const row=state.apps[app];if(row?.transition?.id===transition.id&&row.transition.runner?.id===runner.id){row.transition.phase=row.transition.phase==='attaching'&&!error.beforeInstall?'recoveryRequired':'waitingIdle';delete row.transition.runner;row.transition.error=error.code??'ATTACHMENT_ERROR';const withdrawn=onlyIfIdle&&row.transition.phase==='waitingIdle';if(withdrawn)row.transition=null;this.save(state,{app,event:withdrawn?'transition.withdrawn':'transition.deferred',id:transition.id,code:error.code});}});throw error;}
  }
  async recover(app){return this.locked(()=>{const state=this.state(),row=state.apps[app],transition=row?.transition;if(!transition)return {recovered:false};if(transition.phase!=='waitingIdle')throw compatError('RECOVERY_REQUIRED','Attachment may have started; restart the desktop before clearing transition');if(transition.runner?.expiresAt>this.now()&&this.alive(transition.runner.pid))throw compatError('REFRESH_DEFERRED_BUSY','A live activation runner still owns this transition');row.transition=null;this.save(state,{app,event:'transition.cancelled',id:transition.id});return {recovered:true};});}
  async importPackage(directory){
    directory=path.resolve(directory);const profile=validateProfile(readJson(path.join(directory,'profile.json'))),adapterRoot=path.join(directory,'adapter');
    if(adapterDigest(adapterRoot,profile.adapterFiles)!==profile.adapterDigest)throw compatError('ADAPTER_STALE','Imported package digest does not match');
    const importsFile=path.join(this.directory,profile.coreApiVersion===2?'imports-v2.json':'imports.json');
    return this.locked(()=>{const list=readJson(importsFile,[]),hash=digest(canonical(profile)),target=path.join(this.directory,'packages',hash);
      const existing=this.profiles().find(row=>row.profile.id===profile.id&&row.profile.app===profile.app);
      if(existing){
        if(!existing.profile.revoked && canonical(existing.profile)===canonical(profile) &&
            adapterDigest(existing.adapterRoot,profile.adapterFiles)===profile.adapterDigest){
          return {imported:false,alreadyAvailable:true,profileId:profile.id};
        }
        throw compatError('INVALID_PROFILE','Profile ID already exists with different contents or is revoked');
      }
      fs.mkdirSync(path.join(target,'adapter'),{recursive:true});for(const file of profile.adapterFiles){const from=safeFile(adapterRoot,file);if(fs.lstatSync(from).isSymbolicLink())throw compatError('INVALID_PROFILE','Package symlinks are forbidden');const to=safeFile(path.join(target,'adapter'),file);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(from,to);}if(adapterDigest(path.join(target,'adapter'),profile.adapterFiles)!==profile.adapterDigest)throw compatError('ADAPTER_STALE','Imported adapter changed while copying');atomicJson(path.join(target,'profile.json'),profile);list.push({digest:hash});atomicJson(importsFile,list);return {imported:true,profileId:profile.id};});
  }
}
const coordinator=new Compatibility();
export async function withCapability(app,capability,operation,options){
  return runWithCapability(coordinator,app,capability,operation,options);
}
// Explicit per-chat outcomes; timeouts and unknown errors keep the rate limit.
const SINGLE_CHAT_READ_FAILURES=new Set(['NATIVE_TOOL_FAILED','THREAD_READ_FAILED','THREAD_NOT_FOUND']);
export async function runWithCapability(manager,app,capability,operation,{recoverRead=false}={}){
  const selection=await manager.resolve(app,capability,{lease:true,probeRead:capability==='read'&&recoverRead});
  try{const result=await operation(selection);if(selection.readProbe)await manager.confirmReadProbe(selection);return result;}
  catch(error){
    if(error.code==='CONTRACT_MISMATCH'){try{await manager.trip(app,capability,selection.binding);}catch{}}
    else if(selection.readProbe&&SINGLE_CHAT_READ_FAILURES.has(error.code)){try{await manager.reopenReadProbe(selection);}catch{}}
    throw error;}
  finally{try{await manager.release(selection.leaseId);}catch{/* A stranded lease expires; never replay a write. */}}
}
export function sameBinding(a,b){return !!a&&!!b&&canonical(a)===canonical(b);}
export {coordinator};
