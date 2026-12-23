import {sourcePath} from "../lib/paths.mjs";
import {coordinator,compatError,ROOT} from '../compat/compatibility.mjs';
import {activateProfile,helperStatus} from '../compat/native-management.mjs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {codexMcp} from '../adapters/codex/codex-mcp-control.mjs';
import {lifecycle} from '../adapters/claude/claude-lifecycle.mjs';
import fs from 'node:fs';
import {setupCaller,removeCaller,listCallers,createTaskAsScript} from '../mcp/script-callers.mjs';
import {antigravityDoctor} from '../adapters/antigravity/antigravity-native.mjs';
const option=(args,name)=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
const options=(args,name)=>args.flatMap((arg,index)=>arg===name&&args[index+1]!==undefined?[args[index+1]]:[]);
const required=(args,name)=>{const value=option(args,name);if(value===undefined||value.startsWith('--'))throw compatError('INVALID_ARGUMENT',`${name} is required`,{status:400});return value;};
// Script callers: credential setup and the narrow task-creation entry for local
// scheduled scripts. The token is never accepted on the command line.
export async function scriptCommand(args,{routerDirectory=sourcePath(ROOT,'runtime/router'),env=process.env}={}){
 if(args[0]==='script-caller'){
  if(args[1]==='setup')return setupCaller({routerDirectory,env,name:required(args,'--name'),projects:options(args,'--project'),maxTasksPerHour:required(args,'--max-per-hour'),authorization:required(args,'--authorization'),toApp:option(args,'--to-app')??'claude',rotate:args.includes('--rotate')});
  if(args[1]==='list')return listCallers(routerDirectory);
  if(args[1]==='remove')return removeCaller({routerDirectory,env,name:required(args,'--name')});
  throw compatError('INVALID_ARGUMENT','Unknown script-caller command',{status:400});
 }
 if(args[0]==='script'&&args[1]==='create-task'){
  const prompt=fs.readFileSync(required(args,'--prompt-file'),'utf8').replace(/^﻿/,'');
  return createTaskAsScript({routerDirectory,env,name:required(args,'--caller'),title:required(args,'--title'),prompt,idempotencyKey:required(args,'--idempotency-key'),projectId:option(args,'--project'),model:option(args,'--model'),effort:option(args,'--effort'),taskVersion:option(args,'--task-version')});
 }
 throw compatError('INVALID_ARGUMENT','Unknown script command',{status:400});
}
// Relay identity and enrollment (docs/multi-node-relay.md §5). Never prints private keys.
export async function relayCommand(args,{directory=sourcePath(ROOT,'runtime/relay'),protector,log=console.error,env=process.env}={}){
 const {NodeStore}=await import('../relay/node-store.mjs');
 const store=new NodeStore(directory,protector?{protector}:{});
 if(args[1]==='init'){
  const name=required(args,'--name'),relayUrl=required(args,'--relay'),relayOrigin=required(args,'--origin');
  store.writeConfig({relayUrl,relayOrigin,meshId:store.config()?.meshId??null});
  const node=store.hasIdentity()?store.publicIdentity():await store.createIdentity(name);
  return {initialized:true,node,next:'desktop-agent-bridge relay enroll'};
 }
 if(args[1]==='enroll'){
  const {enroll}=await import('../relay/relay-link.mjs');
  const verified=await enroll({store,onLink:link=>log(`Open this link on the controller phone within 15 minutes:\n${link}`)});
  return {enrolled:true,meshId:verified.meshId,rosterVersion:verified.roster.version,nodes:verified.roster.nodes.map(({nodeId,name})=>({nodeId,name})),next:'restart the supervisor or run src/relay/relay-link.mjs'};
 }
 if(args[1]==='status')return {config:store.config(),node:store.publicIdentity(),status:(()=>{try{return JSON.parse(fs.readFileSync(store.files.status,'utf8'));}catch{return null;}})(),exposure:store.exposure()};
 if(args[1]==='reset'){
  if(!args.includes('--yes'))throw compatError('CONFIRMATION_REQUIRED','relay reset leaves the mesh and deletes this machine\'s relay identity; rerun with --yes',{status:400});
  store.reset();store.audit({event:'reset'});return {reset:true};
 }
 if(args[1]==='access'){
  // docs/multi-node-relay.md §11.5: local only; no remote command or roster change reaches this file.
  const {validateAccess,ACCESS_LEVELS,DEFAULT_ACCESS}=await import('../relay/controller-access.mjs');
  const {verifyChain}=await import('../relay/roster.mjs');
  const {readJson,writeJson}=await import('../lib/json-storage.mjs');
  const file=path.join(directory,'controller-access.json');
  const current=validateAccess(readJson(file,null));
  const chain=store.chain();
  const controllers=chain.length?(await verifyChain(chain)).roster.controllers:[];
  const view=()=>({file,default:DEFAULT_ACCESS,controllers:controllers.map(({controllerId,name})=>({controllerId,name,level:current.controllers[controllerId]?.level??DEFAULT_ACCESS,grantedAt:current.controllers[controllerId]?.grantedAt??null}))});
  if(args[2]==='list')return view();
  if(args[2]==='set'){
   const wanted=required(args,'--controller'),level=required(args,'--level');
   if(!ACCESS_LEVELS.includes(level))throw compatError('INVALID_ARGUMENT','--level must be none, peer, watch or owner',{status:400});
   const matches=controllers.filter(entry=>entry.controllerId===wanted||entry.name===wanted);
   if(matches.length!==1)throw compatError('UNKNOWN_CONTROLLER',matches.length?`${wanted} names more than one controller; use its id`:`${wanted} is not a controller in this machine's roster`,{status:404});
   const {controllerId,name}=matches[0],previous=current.controllers[controllerId]?.level??DEFAULT_ACCESS;
   current.controllers[controllerId]={level,grantedAt:new Date().toISOString()};
   writeJson(file,current);
   store.audit({event:'controller.access',controller:controllerId,name,from:previous,to:level});
   return {...view(),changed:{controllerId,name,from:previous,to:level},next:'takes effect on the next request and state refresh; no restart needed'};
  }
  throw compatError('INVALID_ARGUMENT','Unknown relay access command',{status:400});
 }
 if(args[1]==='controller'){
  const {SoftController}=await import('../relay/soft-controller.mjs');
  const controller=new SoftController(path.join(directory,'controller'),protector?{protector}:{});
  if(args[2]==='create'){
   const config=store.config();
   const relayUrl=option(args,'--relay')??config?.relayUrl,relayOrigin=option(args,'--origin')??config?.relayOrigin;
   if(!relayUrl||!relayOrigin)throw compatError('INVALID_ARGUMENT','--relay and --origin are required (or run relay init first)',{status:400});
   await controller.create({name:required(args,'--name'),relayUrl,relayOrigin});
   return {created:true,...await controller.status(),warning:'software controller: its keys are DPAPI-protected files, not a hardware passkey; add a phone controller and revoke this one later'};
  }
  // Every machine may hold its own controller: create one for this machine's mesh and print the
  // public join code; a controller already in the mesh adds it with add-controller, then run sync here.
  if(args[2]==='join'){
   const config=store.config();
   if(!config?.meshId)throw compatError('INVALID_ARGUMENT','this machine has not joined a mesh; run relay enroll first',{status:400});
   await controller.create({name:required(args,'--name'),relayUrl:config.relayUrl,relayOrigin:config.relayOrigin,meshId:config.meshId});
   return {created:true,controller:{controllerId:controller.entry.controllerId,name:controller.entry.name,kind:'soft'},meshId:config.meshId,joinCode:controller.joinCode(),
    next:'on a machine whose controller is in the mesh: relay controller add-controller --code <joinCode>; then here: relay controller sync'};
  }
  if(!controller.exists())throw compatError('NO_CONTROLLER','run relay controller create first',{status:400});
  await controller.load();
  if(args[2]==='status')return controller.status();
  if(args[2]==='code')return {controllerId:controller.entry.controllerId,name:controller.entry.name,joinCode:controller.joinCode()};
  if(args[2]==='sync'){const {meshId,roster,fetched}=await controller.sync();return {meshId,version:roster.version,fetched,...await controller.status()};}
  if(args[2]==='add-controller')return controller.addController({code:required(args,'--code')});
  if(args[2]==='mesh')return controller.createMesh({token:env.RELAY_MESH_TOKEN,links:options(args,'--link')});
  if(args[2]==='add')return controller.addNodes({links:options(args,'--link')});
  if(args[2]==='rename')return controller.renameNode({node:required(args,'--node'),name:required(args,'--name')});
  if(args[2]==='revoke'){if(!args.includes('--yes'))throw compatError('CONFIRMATION_REQUIRED','revoking removes the machine from the mesh for good; rerun with --yes',{status:400});return controller.revoke({names:options(args,'--node')});}
  throw compatError('INVALID_ARGUMENT','Unknown relay controller command',{status:400});
 }
 throw compatError('INVALID_ARGUMENT','Unknown relay command',{status:400});
}
export async function refreshClaudeMcp(thread,server='desktop-bridge',request=lifecycle){
 if(!thread||thread.startsWith('--')||!server||server.startsWith('--'))throw compatError('INVALID_ARGUMENT','Claude refresh requires --thread with an exact idle session ID and --server with an MCP server name');
 // mcpReconnect only serves servers signed in through Connect. This is the call behind the
 // app's own Reconnect; evenConnected restarts a local (stdio) server that is still connected.
 const nativeResult=await request('native',{payload:{nativeMethod:'mcpRetryConnection',args:[thread,server,{evenConnected:true}]}});
 if(nativeResult.result?.error)throw compatError('NATIVE_RECONNECT_FAILED',nativeResult.result.error);
 if(nativeResult.result?.queued)return {requested:true,deferred:true,nativeResult,workerVerificationRequired:true};
 return {requested:true,nativeResult,workerVerificationRequired:true};
}
export async function main(args){
 try{
  let result;const app=option(args,'--app');
  if(app&&!['codex','claude','antigravity'].includes(app))throw compatError('INVALID_ARGUMENT','--app must be codex, claude or antigravity');
  if(app==='antigravity'&&args[0]!=='doctor')throw compatError('INVALID_ARGUMENT','Antigravity is gated by contract probes, not compatibility profiles; use doctor --app antigravity');
  if(args[0]==='console'){
   const env={...process.env, DESKTOP_BRIDGE_NODE:process.execPath};
   // The Tauri host, once built (npm run build:console), replaces Electron: it stays in the
   // tray on its own, so this command returns as soon as it has started.
   const host=sourcePath(ROOT,'runtime/windows/console-shell/bridge-console.exe');
   if(!args.includes('--electron')&&fs.existsSync(host)){
    env.DESKTOP_BRIDGE_CONSOLE_HOST=path.join(ROOT,'src','console','host.cjs');
    spawn(host,[],{detached:true,stdio:'ignore',env}).unref();
    return;
   }
   const {default:electron}=await import('electron').catch(()=>{throw Error('Build the console host (npm run build:console) or install the optional Electron dependency to open the console.');});
   delete env.ELECTRON_RUN_AS_NODE;
   const child=spawn(electron,[path.join(ROOT,'src','console','main.cjs')],{stdio:'inherit',env,windowsHide:true});
   process.exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>resolve(code??1));});
   return;
  }else if(args[0]==='doctor'){
   const agy=()=>antigravityDoctor(undefined,{connectionFile:sourcePath(ROOT,'runtime/antigravity/connection.json'),clientLog:sourcePath(ROOT,'runtime/router/mcp-clients.jsonl')});
   if(app==='antigravity')result={apps:{antigravity:await agy()}};
   else{result=await coordinator.doctor(app);if(!app)result.apps={...result.apps,antigravity:await agy()};}
   if(args.includes('--probe')&&app!=='antigravity'){
    if(!app)throw compatError('INVALID_ARGUMENT','--probe requires --app');
    const kind=app==='claude'?'claude':result.apps.codex?.capabilities?.some(c=>['create','execution','answer'].includes(c))?'execution':'messaging';
    const selected=await coordinator.resolve(app,kind==='execution'?'execution':'read');
    result.probe=await helperStatus(selected,kind);result.passive=false;
    if(result.probe.ready){
     const details={helperReady:true,kind};
     await coordinator.report(app,selected.binding,'attached',details);
     Object.assign(result.apps[app],{phase:'attached',probe:details});
    }
   }
  }else if(args[0]==='compat'){
   if(args[1]==='list')result={profiles:coordinator.profiles().map(({profile})=>({id:profile.id,app:profile.app,version:profile.packageVersion,revoked:profile.revoked,adapterDigest:profile.adapterDigest,capabilities:profile.capabilities}))};
   else if(args[1]==='prune'){const {prune}=await import('../compat/shared-packages.mjs');result=await prune(coordinator);}
   else if(args[1]==='fetch'){
    if(!app)throw compatError('INVALID_ARGUMENT','--app is required');
    const {findShared,importShared}=await import('../compat/shared-packages.mjs');
    const row=(await coordinator.doctor(app)).apps[app];
    const {provisional}=await import('../compat/canary-watch.mjs');
    // A build on a borrowed adapter still looks for its real package.
    if(row.profileId&&!provisional(row))result={status:'supported',profileId:row.profileId};
    else{const found=await findShared(app,row.runningBuild?.hashes);result=found.status==='found'?{...found,profile:undefined,profileId:found.profile.id,...await importShared(coordinator,found.profile)}:found;}
   }
   else if(args[1]==='import'){if(!args[2])throw compatError('INVALID_ARGUMENT','A local package directory is required');result=await coordinator.importPackage(args[2]);}
   else {
    if(!app)throw compatError('INVALID_ARGUMENT','--app is required');
    const id=option(args,'--profile');
    if(args[1]==='discover'){
      const {discover}=await import('../compat/discover.mjs');
      const {folder,contract,profile}=await discover(app);
      result={stage:'candidate',folder,contract,profileId:profile.id};
    }else if(args[1]==='fallback'){
      // Borrow the closest validated adapter for a build with no package anywhere, or probe a
      // build again that is attached for reading only or through a replaced adapter.
      const row=(await coordinator.doctor(app)).apps[app];
      const {needsInterfaceCheck}=await import('../compat/canary-watch.mjs');
      if(!needsInterfaceCheck(row))throw compatError('INVALID_ARGUMENT','fallback is only for a build without a validated package');
      const {readFallback}=await import('../compat/certify.mjs');
      const made=await readFallback(app);
      result={...made,...await coordinator.importPackage(made.package)};
    }else if(args[1]==='certify'){
      const {certify}=await import('../compat/certify.mjs');
      result=await certify(app,{codex:option(args,'--codex-thread'),claude:option(args,'--claude-thread')});
    }else if(args[1]==='plan')result=await coordinator.plan(app,id);
    else if(args[1]==='activate'){const now=args.includes('--only-if-idle');if(!id||!now&&!args.includes('--when-idle'))throw compatError('INVALID_ARGUMENT','activate requires --profile and --when-idle or --only-if-idle');result=await activateProfile(app,id,{onlyIfIdle:now});}
    else if(args[1]==='rollback'){const previous=coordinator.state().apps[app]?.previousProfileId;if(!previous)throw compatError('NO_ROLLBACK','No previous profile is recorded');result=await activateProfile(app,previous);}
    else if(args[1]==='recover')result=await coordinator.recover(app);
    else if(args[1]==='refresh-mcp'){if(app==='codex')result=await codexMcp('reload');else result=await refreshClaudeMcp(option(args,'--thread'),option(args,'--server')??'desktop-bridge');}
    else throw compatError('INVALID_ARGUMENT','Unknown compat command');
   }
  }else if(args[0]==='relay'){
   result=await relayCommand(args);
  }else if(args[0]==='script-caller'||args[0]==='script'){
   result=await scriptCommand(args);
  }else if(args[0]==='messages'){
   const {messagesCommand}=await import('./messages.mjs');
   result=await messagesCommand(args,{routerDirectory:sourcePath(ROOT,'runtime/router')});
  }else if(args[0]==='install'){
   if(process.platform!=='win32')throw compatError('UNSUPPORTED_PLATFORM','Desktop installation requires Windows');
   const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',sourcePath(ROOT,'install.ps1'),...args.slice(1)],{stdio:'inherit',windowsHide:true});process.exitCode=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});return;
  }else result={name:'@neeetman/desktop-agent-bridge',commands:['console','doctor [--app codex|claude|antigravity] [--probe]','compat list','compat fetch --app <app>','compat fallback --app <app>','compat prune','compat discover --app <app>','compat certify --app <app> --codex-thread <uuid> --claude-thread <local_uuid>','compat import <local-directory>','compat plan --app <app> [--profile <id>]','compat activate --app <app> --profile <id> --when-idle|--only-if-idle','compat rollback --app <app>','compat recover --app <app>','install <PowerShell installer arguments>','script-caller setup --name <name> --project <abs-path> [--project ...] --max-per-hour <n> --authorization <owner statement> [--rotate]','script-caller list','script-caller remove --name <name>','script create-task --caller <name> --title <title> --prompt-file <file> --idempotency-key <key> [--project <abs-path>] [--model <id>] [--effort <level>]','messages delete <message-id...> [--include-unacknowledged] [--reason <text>] [--apply]','messages prune --older-than-days <n> [--thread <app>:<threadId>] [--include-unacknowledged] [--reason <text>] [--apply]','relay init --name <machine-name> --relay <wss-url> --origin <https-origin>','relay enroll','relay status','relay reset --yes','relay controller create --name <name>','relay controller mesh --link <enroll-link> [--link ...]  (RELAY_MESH_TOKEN in the environment)','relay controller add --link <enroll-link> [--link ...]','relay controller join --name <controller-name>','relay controller code','relay controller add-controller --code <join-code>','relay controller sync','relay controller rename --node <name|id> --name <new-name>','relay controller revoke --node <name> --yes','relay controller status','relay access list','relay access set --controller <name|id> --level owner|watch|peer|none']};
  console.log(JSON.stringify(result,null,2));
 }catch(error){console.error(JSON.stringify({error:error.message,code:error.code??'BRIDGE_ERROR',dispatchNotStarted:error.dispatchNotStarted??false,...(error.status?{httpStatus:error.status}:{}),...(error.retryAfterSeconds?{retryAfterSeconds:error.retryAfterSeconds}:{})}));process.exitCode=1;}
}
