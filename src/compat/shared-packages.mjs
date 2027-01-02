// Compatibility packages come from the project's GitHub repository: the maintained
// catalog under compat/ on its main branch. A machine that meets an unknown build looks
// there for that exact build. Only data comes from the remote: a fetched profile must
// name the adapter bytes this checkout already has, so a fetch never brings new code.
// Newer adapter code arrives only with a normal git pull. Packages validated on a
// machine stay on that machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ROOT,adapterDigest,validateProfile,compatError,readJson,atomicJson} from './compatibility.mjs';
import {sourcePath} from '../lib/paths.mjs';

const run=promisify(execFile);
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
const APPS=['codex','claude'];
const PROFILE_PATH=/^compat\/(codex|claude)\/[A-Za-z0-9._-]+\.json$/;
const LOCAL_LISTS=['imports.json','history.json','imports-v2.json','history-v2.json'];
// A package imported this recently is kept even if nothing uses it yet: an
// activation may be waiting for the desktop to go idle.
export const PRUNE_GRACE_MS=24*3600000;

const sameHashes=(a,b)=>!!a&&!!b&&Object.keys(a).length===Object.keys(b).length&&Object.entries(a).every(([key,value])=>b[key]===value);

async function git(root,args,{timeout=60000,maxBuffer=4*1024*1024}={}){
  try{return (await run('git',['-C',root,...args],{windowsHide:true,timeout,maxBuffer,encoding:'buffer'})).stdout;}
  catch(error){throw compatError('REMOTE_UNAVAILABLE',`git ${args[0]} failed: ${String(error.stderr||error.message).trim().slice(0,300)}`);}
}

/**
 * Look on the remote branch for a profile of exactly this build. Returns
 * {status:'found', profile, revision}, or {status:'missing'|'needs-update', revision}.
 * needs-update: the remote has the build, but for adapter bytes this checkout lacks.
 */
export async function findShared(app,hashes,{root=ROOT,remote='origin',branch='main',fetch=true,readRemote}={}){
  if(!APPS.includes(app))throw compatError('INVALID_ARGUMENT','Unsupported desktop');
  if(!hashes)throw compatError('BUILD_UNREADABLE','The running desktop fingerprint is unavailable');
  const ref=`${remote}/${branch}`;
  if(fetch&&!readRemote)await git(root,['fetch','--quiet',remote,branch],{timeout:90000});
  const read=readRemote??(async relative=>git(root,['show',`${ref}:${relative}`]));
  const revision=readRemote?null:String(await git(root,['rev-parse',ref])).trim();
  const catalog=JSON.parse(String(await read('compat/catalog.json')));
  if(catalog.schemaVersion!==1||!Array.isArray(catalog.profiles))throw compatError('INVALID_PROFILE','Invalid remote compatibility catalog');
  let stale=null;
  for(const name of catalog.profiles){
    if(!PROFILE_PATH.test(name)||!name.startsWith(`compat/${app}/`))continue;
    const profile=JSON.parse(String(await read(name)));
    if(profile.app!==app||profile.revoked||(catalog.revoked??[]).includes(app+':'+profile.id)||!sameHashes(profile.hashes,hashes))continue;
    try{validateProfile(profile);}catch{continue;}
    if(adapterDigest(root,profile.adapterFiles)!==profile.adapterDigest){stale=profile;continue;}
    return {status:'found',profile,revision};
  }
  return stale?{status:'needs-update',profileId:stale.id,revision}:{status:'missing',revision};
}

/** Import a profile found by findShared, with this checkout's own adapter files. */
export async function importShared(manager,profile,{root=ROOT}={}){
  const existing=manager.profiles().find(row=>row.profile.app===profile.app&&row.profile.id===profile.id);
  if(existing&&!existing.profile.revoked)return {imported:false,alreadyAvailable:true,profileId:profile.id};
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-bridge-shared-'));
  try{
    for(const name of profile.adapterFiles){
      const target=path.join(folder,'adapter',name);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.copyFileSync(sourcePath(root,name),target);
    }
    fs.writeFileSync(path.join(folder,'profile.json'),JSON.stringify(profile));
    return await manager.importPackage(folder);
  }finally{fs.rmSync(folder,{recursive:true,force:true});}
}

/**
 * Remove local packages nothing needs: each app keeps its active and previous
 * profile, anything an activation, a live lease or a switch the console still means
 * to make refers to, and anything imported in the last day. Committed catalog profiles are never touched.
 */
export async function prune(manager,{now=Date.now(),graceMs=PRUNE_GRACE_MS}={}){
  return manager.locked(()=>{
    const state=manager.state(),dir=manager.directory,packages=path.join(dir,'packages');
    const keepIds=new Set(),keepDigests=new Set();
    for(const [app,row] of Object.entries(state.apps??{})){
      for(const id of [row.profileId,row.previousProfileId,row.transition?.candidate?.profile?.id,row.transition?.previous?.profileId])if(id)keepIds.add(app+':'+id);
      for(const value of [row.profileDigest,row.binding?.profileDigest,row.transition?.candidate?.profileDigest,row.transition?.previous?.binding?.profileDigest])if(value)keepDigests.add(value);
    }
    for(const lease of Object.values(state.leases??{}))if(lease.binding?.profileDigest)keepDigests.add(lease.binding.profileDigest);
    for(const app of APPS)for(const lease of manager.liveLeaseFiles(app))if(lease.binding?.profileDigest)keepDigests.add(lease.binding.profileDigest);
    // A switch put off for a busy desktop leaves no transition behind; the console remembers it.
    const watch=manager.root?readJson(path.join(manager.root,'runtime/candidates/console-watch.json'),{}):{};
    for(const [app,item] of Object.entries(watch.switches??{}))keepIds.add(app+':'+item.profileId);
    for(const item of Object.values(watch.mcpGap??{}))if(item.pending&&!item.done)keepIds.add('codex:'+item.pending.profileId);
    const lists=Object.fromEntries(LOCAL_LISTS.map(file=>[file,readJson(path.join(dir,file),[])]));
    const known=new Set(Object.values(lists).flat().map(item=>item.digest));
    let names=[];try{names=fs.readdirSync(packages);}catch{}
    const keep=new Set(),removed=[];
    for(const name of new Set([...known,...names])){
      const folder=path.join(packages,name);
      let profile=null,age=0;
      try{profile=readJson(path.join(folder,'profile.json'));age=now-fs.statSync(folder).mtimeMs;}catch{}
      const id=profile?profile.app+':'+profile.id:null;
      // The folder name is the digest of the profile as imported.
      if(!/^[a-f0-9]{64}$/.test(name)||(profile&&digest(canonical(profile))!==name)||keepDigests.has(name)||(id&&keepIds.has(id))||age<graceMs)keep.add(name);
      else removed.push({digest:name,profileId:profile?.id??null,app:profile?.app??null});
    }
    if(!removed.length)return {removed:[],kept:keep.size};
    const gone=new Set(removed.map(r=>r.digest));
    // Lists first: a list entry without its folder would break every profile load.
    for(const [file,list] of Object.entries(lists)){
      const next=list.filter(item=>!gone.has(item.digest));
      if(next.length!==list.length)atomicJson(path.join(dir,file),next);
    }
    for(const name of gone)fs.rmSync(path.join(packages,name),{recursive:true,force:true});
    manager.save(state,{event:'packages.pruned',count:removed.length});
    return {removed,kept:keep.size};
  });
}
