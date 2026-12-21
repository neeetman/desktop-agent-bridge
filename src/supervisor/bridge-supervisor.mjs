import {projectURL,sourcePath} from "../lib/paths.mjs";
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { backoffMs, childEnvironment, matchesScript, serviceProcess, shouldRecover, restoreAppState, requireProcessSnapshot, installedDesktopExecutable,runningDesktopCandidates,startBlocker,confirmUnhealthy,NATIVE_PROBE,nativeProbeDue,reportProbeFailure,trackHeartbeat } from './supervisor-policy.mjs';
import { codexMcp } from '../adapters/codex/codex-mcp-control.mjs';
import { lifecycle } from '../adapters/claude/claude-lifecycle.mjs';
import {coordinator} from '../compat/compatibility.mjs';
import {activateProfile} from '../compat/native-management.mjs';
import {writeJson,writeStartupJson} from '../lib/json-storage.mjs';

const ROOT=fileURLToPath(projectURL(''));
const DIRECTORY=sourcePath(ROOT,'runtime/supervisor');
fs.mkdirSync(DIRECTORY,{recursive:true});
const read=(file,fallback=null)=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return fallback;}};
const atomic=(file,value)=>writeJson(file,value);
const run=promisify(execFile);
const quote=value=>"'"+value.replaceAll("'","''")+"'";
const clock=()=>performance.now();
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Every interval this process measures for itself uses the monotonic clock: a wall-clock step
// (a time sync, a manual change, resuming from sleep) must not read as a stale heartbeat, an
// over-age service or a stalled tick. Wall-clock time is kept only in what others read.
const config=read(path.join(DIRECTORY,'config.json'));
if(!config)throw Error('Run install-autostart.ps1 to generate the supervisor configuration');
const environment=childEnvironment(process.env,config);
const WATCHDOG=process.argv.includes('--watchdog');
// Only the supervisor keys saved state to the logon; a slow whoami must not fail a watchdog round.
let logonId=null;
if(!WATCHDOG){
  const logonResult=await run('whoami.exe',['/logonid'],{windowsHide:true,timeout:10000,env:environment});
  logonId=logonResult.stdout.match(/S-1-5-5-\d+-\d+/)?.[0];
  if(!logonId)throw Error('Cannot identify the interactive Windows logon session');
}
const existing=read(path.join(DIRECTORY,'connection.json'));
const token=existing?.token??crypto.randomBytes(32).toString('hex');
const journal=path.join(DIRECTORY,'events.jsonl');
// The journal is diagnostics: a full disk or a locked file must not end the supervisor.
const record=(type,data)=>{try{fs.appendFileSync(journal,JSON.stringify({time:new Date().toISOString(),type,...data})+'\n',{mode:0o600});}catch{}};

async function snapshot(){
  // Filter in CIM and resolve our session once, not once per process. A busy
  // multi-chat desktop may have hundreds of workers; client-side filtering can
  // exceed the snapshot deadline and disable all automatic service recovery.
  const command="$ErrorActionPreference='Stop'; $bridgeSession=(Get-Process -Id $PID).SessionId; $bridgeFilter=\"SessionId = $bridgeSession AND (Name = 'node.exe' OR Name = 'python.exe' OR Name = 'pythonw.exe' OR Name = 'Claude.exe' OR Name = 'ChatGPT.exe' OR Name = 'codex.exe' OR Name = 'DeepSeek Harness.exe')\"; @(Get-CimInstance Win32_Process -Filter $bridgeFilter -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine) | ConvertTo-Json -Compress";
  const {stdout}=await run(config.powershell,['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000,maxBuffer:8*1024*1024,env:environment});
  return requireProcessSnapshot(JSON.parse(stdout.trim()||'[]'),process.pid);
}
async function request(file,route='/health',method='GET',body,timeout=2500){
  const connection=read(file);if(!connection?.baseUrl)throw Error('Connection not ready');
  const response=await fetch(connection.baseUrl+route,{method,headers:{Authorization:`Bearer ${connection.token}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
  const value=await response.json();if(!response.ok)throw Object.assign(Error(value.error??`HTTP ${response.status}`),{code:value.code});return value;
}
const SERVICES=[
  {name:'claude-relay',script:'claude-file-relay.mjs',connection:'runtime/claude-relay/connection.json',http:true,port:43128},
  {name:'claude-attach',script:'claude-autoattach.py',connection:'runtime/claude-attach/connection.json',heartbeat:'runtime/claude-attach/heartbeat.json',python:true},
  {name:'codex-mcp',script:'codex-mcp-autoattach.py',connection:'runtime/codex-mcp/connection.json',heartbeat:'runtime/codex-mcp/heartbeat.json',python:true},
  {name:'codex',script:'bridge.mjs',connection:'runtime/connection.json',http:true,port:43127,app:'codex'},
  {name:'claude',script:'claude-bridge.mjs',connection:'runtime/claude/connection.json',http:true,port:43129,app:'claude'},
  {name:'deepseek',script:'deepseek-bridge.mjs',connection:'runtime/deepseek/connection.json',http:true,port:43133,app:'deepseek'},
  // Bridge service only: the supervisor never launches or restarts the Antigravity desktop.
  {name:'antigravity',script:'antigravity-bridge.mjs',connection:'runtime/antigravity/connection.json',http:true,port:43134},
  {name:'router',script:'peer-router.mjs',connection:'runtime/router/connection.json',http:true,port:43130},
  // Only after this machine joined a relay mesh (relay enroll wrote meshId).
  {name:'relay-link',script:'relay-link.mjs',connection:'runtime/relay/heartbeat.json',heartbeat:'runtime/relay/heartbeat.json'},
];

const relayJoined=()=>!!read(sourcePath(ROOT,'runtime/relay/config.json'))?.meshId;
export class Supervisor {
  constructor(){
    const previous=read(path.join(DIRECTORY,'state.json'),{});
    this.state={pid:process.pid,logonId,startedAt:new Date().toISOString(),lastTickAt:Date.now(),services:{},apps:{},paused:false,recoveries:previous.recoveries??0};
    this.services=new Map(SERVICES.filter(service=>(service.name!=='deepseek'||config.apps.deepseek)&&(service.name!=='antigravity'||config.services?.antigravity?.enabled)).map(service=>[service.name,{...service,failures:0,restarts:previous.services?.[service.name]?.restarts??0,nextStart:0,startedAt:clock(),retired:new Map()}]));
    this.apps=new Map(Object.entries(config.apps).map(([name,value])=>[name,restoreAppState(name,value,previous.apps,previous.logonId===logonId)]));
    this.lastTick=clock();this.ticking=false;this.lastDeepProbe=-Infinity;this.deepBusy=false;this.nativeFailures={codex:0,claude:0,deepseek:0};this.nativeProbes={};this.appWatcher=null;this.appWatcherKey='';
    this.terminated=new Map();
  }
  persist(){
    this.state.lastTickAt=Date.now();this.lastTick=clock();
    // state.json is a report for the console and watchdog. A reader holding it open
    // (EPERM on rename) or a full disk used to throw here, out of the timer, and end
    // the process; the watchdog then restarted the whole supervisor.
    try{this.writeState();}
    catch(error){if(clock()-(this.lastPersistErrorAt??-Infinity)>=300000){this.lastPersistErrorAt=clock();record('supervisor.persist_failed',{code:error.code??null,error:String(error.message??error).slice(0,300)});}}
  }
  writeState(){
    for(const service of this.services.values())this.state.services[service.name]={pid:service.pid??null,state:service.state??'waiting',restarts:service.restarts,failures:service.failures,lastError:service.lastError??null,nextStart:service.nextStart};
    for(const app of this.apps.values())this.state.apps[app.name]={pid:app.pid,runningExecutable:app.executable,installedExecutable:app.installedExecutable??app.executable,updatePending:!!app.pid&&!!app.installedExecutable&&app.executable!==app.installedExecutable,closedByUser:app.closedByUser,lastExitCode:app.lastExitCode??null,state:app.pid?'running':app.closedByUser?'closed_by_user':'starting'};
    atomic(path.join(DIRECTORY,'state.json'),this.state);
  }
  logHandles(name){
    const directory=path.join(DIRECTORY,'logs');fs.mkdirSync(directory,{recursive:true});
    const opened=[];
    for(const suffix of ['stdout','stderr']){
      const file=path.join(directory,`${name}.${suffix}.log`);
      try{if(fs.statSync(file).size>8*1024*1024){fs.copyFileSync(file,file+'.previous');fs.truncateSync(file,0);}}catch{}
      opened.push(fs.openSync(file,'a'));
    }
    return opened;
  }
  launch(executable,args,name){
    const handles=this.logHandles(name);
    // Detached Node/Python workers survive libuv's parent-exit job cleanup.
    // Windows PowerShell is deliberately not launched through this path.
    const child=spawn(executable,args,{cwd:ROOT,env:environment,windowsHide:true,detached:true,stdio:['ignore',...handles]});
    handles.forEach(fd=>fs.closeSync(fd));child.unref();
    child.on('error',error=>record('process.launch_error',{name,error:error.message}));return child;
  }
  async killService(service,rows,reason){
    const row=rows.get(service.pid),script=sourcePath(ROOT,service.script);
    if(!matchesScript(row,script,true))throw Error('PID identity changed; refusing termination');
    process.kill(service.pid);record('service.terminated',{name:service.name,pid:service.pid,reason});
    // Windows may list a terminated process (holding its port) for seconds; no replacement until it is gone.
    service.retired.set(service.pid,{at:clock(),reason});
    // On Windows process.kill is TerminateProcess(pid, 1): the service exits with code 1
    // and cannot write anything itself, so say in its own log who ended it and why.
    this.terminated.set(service.pid,reason);
    try{fs.appendFileSync(path.join(DIRECTORY,'logs',`${service.name}.stderr.log`),`[supervisor ${new Date().toISOString()}] terminated pid ${service.pid}: ${reason} (Windows reports exit code 1)\n`);}catch{}
    service.pid=null;service.child=null;service.state='recovering';service.nextStart=clock()+500;
    service.restarts++;this.state.recoveries++;
  }
  async ensureService(service,rows){
    const connection=read(sourcePath(ROOT,service.connection)),script=sourcePath(ROOT,service.script);
    for(const pid of service.retired.keys())if(!matchesScript(rows.get(pid),script,true))service.retired.delete(pid);
    const candidate=serviceProcess(rows,service.pid,connection?.pid,script,service.retired);
    const valid=!!candidate&&!service.retired.has(candidate.ProcessId)&&matchesScript(candidate,script,true);
    if(valid){
      if(service.pid!==candidate.ProcessId){service.pid=candidate.ProcessId;service.startedAt=clock();record('service.adopted',{name:service.name,pid:service.pid});}
      let healthy=false;
      try{
        if(service.http)healthy=(await request(sourcePath(ROOT,service.connection))).ok===true;
        else {const seen=trackHeartbeat(service.beat,read(sourcePath(ROOT,service.heartbeat)),service.pid,clock());service.beat=seen.beat;healthy=seen.healthy;}
      }catch{}
      service.failures=healthy?0:service.failures+1;
      if(healthy){service.lastError=null;service.nextStart=0;}
      service.state=healthy?'healthy':'starting';
      if(healthy&&service.python){
        const native=read(sourcePath(ROOT,service.name==='claude-attach'?'runtime/claude-attach/status.json':'runtime/codex-mcp/monitor-status.json'));
        const states=service.name==='claude-attach'?(native?.processes??[]):[native];
        const blocked=states.find(row=>['incompatible','attachment_error','awaiting_native_callback','waiting_for_native_callback'].includes(row?.state));
        if(blocked){service.state=blocked.state;service.lastError=blocked.error??blocked.detail??blocked.event??'Native desktop attachment unavailable';}
      }
      const reason=shouldRecover({alive:true,healthy,ageMs:clock()-service.startedAt,failures:service.failures});
      if(reason)await this.killService(service,rows,reason);
      return;
    }
    if(service.child&&service.child.exitCode===null&&clock()-service.startedAt<90000){service.state='starting';return;}
    if(service.pid){record('service.exited',{name:service.name,pid:service.pid});service.pid=null;service.child=null;service.restarts++;this.state.recoveries++;}
    // relay-link starts once this machine has joined a mesh; checked every tick so enrolling needs no supervisor restart.
    if(service.name==='relay-link'&&!relayJoined()){service.state='not_joined';return;}
    service.state='waiting';if(clock()<service.nextStart)return;
    if(service.app&&!this.apps.get(service.app)?.pid)return;
    if(service.name==='claude'){
      try{if(!(await request(sourcePath(ROOT,'runtime/claude-relay/connection.json'))).ok){service.state='waiting_for_native';return;}}
      catch{service.state='waiting_for_native';return;}
    }
    // Never start a second instance while the previous one is still exiting or
    // something still holds the service's fixed port: it would exit with EADDRINUSE.
    const blocker=await startBlocker({rows,retired:service.retired,script,port:service.port});
    if(blocker){
      service.state=blocker.state;service.lastError=blocker.error;
      const key=`${blocker.state}:${blocker.pids??blocker.port}`;
      if(service.blockedBy!==key){service.blockedBy=key;record('service.start_deferred',{name:service.name,state:blocker.state,...blocker.pids?{pids:blocker.pids}:{port:blocker.port}});}
      for(const [pid,retired] of service.retired)if(!retired.reported&&clock()-retired.at>=30000){retired.reported=true;record('service.termination_pending',{name:service.name,pid,reason:retired.reason});}
      return;
    }
    service.blockedBy=null;
    let args=[script];
    if(service.name==='codex'){
      const caller=read(sourcePath(ROOT,'runtime/connection.json'))?.callerThread??config.callerThread;
      args.push('--caller-thread',caller,'--state',sourcePath(ROOT,'runtime'));
    }
    if(service.name==='claude-attach'&&!this.apps.get('claude').pid&&!this.apps.get('claude').closedByUser)args.push('--launch',this.apps.get('claude').executable);
    const child=this.launch(service.python?config.pythonw:config.node,args,service.name);
    service.child=child;service.pid=child.pid;service.startedAt=clock();service.state='starting';service.failures++;
    service.nextStart=clock()+backoffMs(service.failures);
    child.on('exit',(code,signal)=>{
      const terminated=this.terminated.get(child.pid);this.terminated.delete(child.pid);
      service.lastError=code===0?null:terminated?`Terminated by supervisor (${terminated})`:`Exited ${code??signal}`;
      record('service.process_exit',{name:service.name,pid:child.pid,code,signal,...terminated?{terminatedBy:'supervisor',reason:terminated}:{}});
    });
    record('service.started',{name:service.name,pid:child.pid});
  }
  updateAppWatcher(){
    const pids=Object.fromEntries([...this.apps.values()].filter(app=>app.pid).map(app=>[app.name,app.pid]));
    const key=JSON.stringify(pids);if(key===this.appWatcherKey&&this.appWatcher?.exitCode===null)return;
    if(this.appWatcher?.exitCode===null)this.appWatcher.kill();this.appWatcherKey=key;
    if(!Object.keys(pids).length)return;
    const child=spawn(config.pythonw,[sourcePath(ROOT,'app-exit-watch.py'),key],{env:environment,windowsHide:true,stdio:['ignore','pipe','ignore']});this.appWatcher=child;child.unref();
    let buffer='';child.stdout.on('data',chunk=>{
      buffer+=chunk.toString('utf8');let index;
      while((index=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);try{const event=JSON.parse(line),app=this.apps.get(event.app);if(app?.pid===event.pid||(!app?.pid&&app?.previousPid===event.pid)){app.closedByUser=event.clean;app.lastExitCode=event.exitCode;app.nextStart=clock()+backoffMs(++app.failures,2000);record('desktop.exited',event);}}catch{}}
    });
  }
  async ensureApps(rows){
    for(const app of this.apps.values()){
      const candidates=runningDesktopCandidates(app,rows);
      if(candidates.length>1){record('desktop.ambiguous',{app:app.name});continue;}
      const found=candidates[0];
      if(found){
        app.executable=found.ExecutablePath;
        if(app.name==='deepseek'){
          const hasHost=[...rows.values()].some(row=>row.ParentProcessId===found.ProcessId&&row.CommandLine?.includes('dsh-desktop-host'));
          if(!hasHost){
            app.hostMissingAt??=clock();
            if(clock()-app.hostMissingAt>90000){process.kill(found.ProcessId);record('desktop.failed_host_recovery',{app:app.name,pid:found.ProcessId});app.hostMissingAt=null;app.lastExitCode=1;app.launchAtLogin=true;app.nextStart=clock()+1000;continue;}
          }else app.hostMissingAt=null;
        }
        const previous=app.previousPid;app.pid=found.ProcessId;app.missingAt=0;app.launchAtLogin=false;app.closedByUser=false;
        if(previous!==app.pid)app.lastExitCode=null;
        if(previous&&previous!==app.pid){record('desktop.generation_changed',{app:app.name,oldPid:previous,pid:app.pid});if(app.name==='codex'){const service=this.services.get('codex');if(service.pid&&rows.has(service.pid))await this.killService(service,rows,'desktop_restarted');}}
        app.previousPid=app.pid;continue;
      }
      app.pid=null;
      if(app.installedExecutable)app.executable=app.installedExecutable;
      if(app.previousPid&&!app.missingAt)app.missingAt=clock();
      if(app.missingAt&&clock()-app.missingAt<3000)continue;
      if(app.closedByUser||clock()<app.nextStart)continue;
      if(app.name==='claude'){
        // The Claude monitor starts it suspended and installs hooks before resume.
        const attach=this.services.get('claude-attach');
        if(attach.pid&&rows.has(attach.pid)&&clock()-attach.startedAt>15000)await this.killService(attach,rows,'desktop_start_needed');
        continue;
      }
      if(!app.launchAtLogin&&app.lastExitCode===0)continue;
      this.launch(app.executable,[],`desktop-${app.name}`);app.nextStart=clock()+15000;
      record('desktop.started',{app:app.name});
    }
    this.updateAppWatcher();
  }
  async refreshInstalledApps(rows){
    if(clock()-(this.lastPackageRefresh??-Infinity)<30000)return;
    this.lastPackageRefresh=clock();
    try{
      const command="@('OpenAI.Codex','Claude') | ForEach-Object { Get-AppxPackage -Name $_ | Sort-Object Version -Descending | Select-Object -First 1 Name,InstallLocation } | ConvertTo-Json -Compress";
      const {stdout}=await run(config.powershell,['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000,env:environment});
      const value=JSON.parse(stdout.trim()||'[]'),packages=Array.isArray(value)?value:[value];
      let changed=false;
      for(const app of this.apps.values()){
        const executable=installedDesktopExecutable(app.name,packages);
        if(!executable||!fs.existsSync(executable)||executable.toLowerCase()===(app.installedExecutable??app.executable).toLowerCase())continue;
        record('desktop.installation_changed',{app:app.name,previous:app.installedExecutable??app.executable,executable});
        app.installedExecutable=executable;config.apps[app.name].executable=executable;changed=true;
      }
      if(changed)atomic(path.join(DIRECTORY,'config.json'),config);
    }catch(error){record('desktop.installation_refresh_failed',{error:error.message});}
  }
  async nativeProbe(rows){
    if(this.deepBusy||clock()-this.lastDeepProbe<NATIVE_PROBE.failingIntervalMs)return;
    this.deepBusy=true;this.lastDeepProbe=clock();
    try{
      for(const app of ['codex','claude','deepseek']){
        const service=this.services.get(app);if(!this.apps.get(app)?.pid||service.state!=='healthy'||clock()-service.startedAt<30000)continue;
        const transition=coordinator.state().apps[app]?.transition;
        if(transition?.phase==='waitingIdle'){try{await activateProfile(app,transition.to);}catch(error){service.nativeError=error.code??'ACTIVATION_DEFERRED';}continue;}
        const probe=this.nativeProbes[app]??={lastAt:0,slowReportedAt:-Infinity};
        if(!nativeProbeDue({lastAt:probe.lastAt,failures:this.nativeFailures[app]},clock()))continue;
        const started=clock();probe.lastAt=started;
        try{
          await request(sourcePath(ROOT,service.connection),'/v1/threads?limit=1','GET',undefined,NATIVE_PROBE.timeoutMs[app]);
          const durationMs=clock()-started;
          if(this.nativeFailures[app])record('native.probe_recovered',{app,failures:this.nativeFailures[app],durationMs});
          else if(durationMs>=NATIVE_PROBE.slowMs&&started-probe.slowReportedAt>=NATIVE_PROBE.slowReportMs){probe.slowReportedAt=started;record('native.probe_slow',{app,durationMs});}
          this.nativeFailures[app]=0;delete service.nativeError;
        }
        catch(error){
          const failures=++this.nativeFailures[app];if(reportProbeFailure(failures))record('native.probe_failed',{app,failures,durationMs:clock()-started,error:error.message});
          service.nativeError=error.code??'TRANSPORT_UNAVAILABLE';
          // Protocol/version failures are not repaired by restarting services or pages.
          // Process/HTTP watchdog recovery remains independent of native compatibility.
          if(failures===3||(failures>3&&reportProbeFailure(failures)))record('native.repair_deferred',{app,code:service.nativeError,reason:'Use compatibility doctor/idle activation; no GUI refresh performed'});
        }
      }
    }finally{this.deepBusy=false;}
  }
  async tick(){
    if(this.ticking||this.state.paused)return;this.ticking=true;this.persist();
    let phase='snapshot';
    try{const rows=await snapshot();this.state.processInventory={ok:true,checkedAt:new Date().toISOString()};phase='manage';await this.refreshInstalledApps(rows);await this.ensureApps(rows);await Promise.allSettled([...this.services.values()].map(service=>this.ensureService(service,rows).catch(error=>{service.lastError=error.message;})));void this.nativeProbe(rows);}
    catch(error){
      const now=clock(),code=phase==='snapshot'?'PROCESS_SNAPSHOT_UNAVAILABLE':error.code??'SUPERVISOR_ERROR';
      if(phase==='snapshot')this.state.processInventory={ok:false,checkedAt:new Date().toISOString(),code,error:'Process enumeration failed; automatic launch and recovery are blocked'};
      if(phase!=='snapshot'||!this.lastInventoryErrorAt||now-this.lastInventoryErrorAt>=300000){record('supervisor.tick_error',{phase,code,error:error.message});if(phase==='snapshot')this.lastInventoryErrorAt=now;}
    }
    finally{this.persist();this.ticking=false;}
  }
}

async function watchdog(){
  let state=null;
  const unhealthy=await confirmUnhealthy(async()=>{
    state=read(path.join(DIRECTORY,'state.json'));
    // /health reports the supervisor's own monotonic tick age; comparing state.json's wall-clock
    // lastTickAt with this process's clock would read a clock step as a stall.
    return (await request(path.join(DIRECTORY,'connection.json'))).ok===true;
  });
  if(!unhealthy)return console.log('Supervisor healthy');
  if(state?.pid){
    // A hung process query (WMI stalls under load) cannot confirm which process is the
    // supervisor, so nothing is stopped or restarted this round; the next run retries.
    let rows;try{rows=await snapshot();}catch(error){record('watchdog.snapshot_unavailable',{pid:state.pid,error:String(error.message??error).slice(0,300)});return console.log('Process snapshot unavailable; watchdog deferred');}
    const row=rows.get(state.pid);if(matchesScript(row,sourcePath(ROOT,'bridge-supervisor.mjs'))){process.kill(state.pid);record('watchdog.terminated_stale_supervisor',{pid:state.pid});}
  }
  await run(config.powershell,['-NoProfile','-NonInteractive','-Command',`Start-ScheduledTask -TaskName ${quote(config.taskName)}`],{windowsHide:true,timeout:10000,env:environment});
  record('watchdog.restarted_supervisor',{});
}

if(WATCHDOG){try{await watchdog();}catch(error){record('watchdog.failed',{error:String(error.message??error).slice(0,300)});console.error('Watchdog failed:',error.message??error);process.exitCode=1;}}
else{
  const supervisor=new Supervisor();
  const server=http.createServer(async(req,res)=>{
    const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    if(req.headers.origin||req.headers.authorization!==`Bearer ${token}`)return reply(401,{error:'Local supervisor authorization required'});
    if(req.url==='/health')return reply(200,{ok:supervisor.state.paused||clock()-supervisor.lastTick<60000,pid:process.pid});
    if(req.method==='GET'&&req.url==='/status')return reply(200,supervisor.state);
    if(req.method==='POST'&&req.url==='/pause'){supervisor.state.paused=true;supervisor.persist();return reply(200,{paused:true});}
    if(req.method==='POST'&&req.url==='/resume'){supervisor.state.paused=false;void supervisor.tick().catch(()=>{});return reply(200,{paused:false});}
    return reply(404,{error:'Unknown supervisor endpoint'});
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(43131,'127.0.0.1',resolve);});
  writeStartupJson(path.join(DIRECTORY,'connection.json'),{baseUrl:'http://127.0.0.1:43131',token,pid:process.pid});
  record('supervisor.started',{pid:process.pid});
  const tick=()=>supervisor.tick().catch(error=>record('supervisor.tick_error',{phase:'tick',code:error.code??'SUPERVISOR_ERROR',error:String(error.message??error).slice(0,300)}));
  await tick();
  setInterval(()=>void tick(),3000);
}
