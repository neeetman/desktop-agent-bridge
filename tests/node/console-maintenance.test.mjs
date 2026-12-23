import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const consoleRoot = new URL('../../src/console/', import.meta.url);
function mainFixture() {
  let complete;
  const context = {
    __dirname: path.dirname(fileURLToPath(new URL('console-core.cjs', consoleRoot))),
    process, console, module: {},
    require(name) {
      if(name === 'node:fs/promises')return {readFile:async()=>{throw Object.assign(Error('missing'),{code:'ENOENT'});}};
      if(name === 'node:child_process')return {execFile(_exe,_args,_options,callback){complete=callback;return {stdin:{on(){},end(){}}};}};
      return require(name.startsWith('./')?fileURLToPath(new URL(name,consoleRoot)):name);
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('console-core.cjs',consoleRoot),'utf8')+
    '\nglobalThis.api={update,beginMaintenance,status:()=>updating};',context);
  return {...context.api,complete:(...args)=>complete(...args)};
}

test('an update blocked by background validation names the owner and preserves its lock',async()=>{
  const f=mainFixture();
  f.beginMaintenance('自动验收未知构建（最长约 17 分钟）');
  const owner=f.status();
  await assert.rejects(f.update('probe','codex'),/自动验收未知构建.*开始于/);
  assert.equal(f.status(),owner);
  assert.ok(!Number.isNaN(Date.parse(owner.startedAt)));
});

test('failed and successful console operations release maintenance for the next request',async()=>{
  const f=mainFixture();
  const failed=f.update('probe','codex');
  await new Promise(setImmediate);
  await assert.rejects(f.update('probe','claude'),/检查 codex 连接/);
  const rejected=assert.rejects(failed,/probe failed/);
  f.complete(Error('probe failed'),'','');
  await rejected;
  assert.equal(f.status(),null);
  const next=f.update('probe','claude');
  await new Promise(setImmediate);
  f.complete(null,JSON.stringify({probe:{ready:true}}),'');
  assert.equal(await next,'原生接口已就绪。');
  assert.equal(f.status(),null);
});

test('background maintenance is visible and disables conflicting console controls until completion',async()=>{
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{value:'',textContent:'',innerHTML:'',hidden:false,dataset:{},
      classList:{toggle(){},add(){},remove(){}},style:{setProperty(){}},setAttribute(){},addEventListener(){},
      scrollTo(){},scrollIntoView(){},querySelectorAll:()=>[],
      querySelector:selector=>element(id+selector)});
    return elements.get(id);
  };
  let operation={label:'自动验收未知构建（最长约 17 分钟）',startedAt:new Date().toISOString()};
  const context={document:{hidden:false,getElementById:element,querySelector:element,querySelectorAll:()=>[],addEventListener(){}},
    setInterval(){},setTimeout(){},clearTimeout(){},window:{scrollTo(){},bridge:{
      loginStartup:async()=>false,onMaximized(){},windowAction:async()=>false,theme:async()=>({}),
      queue:async()=>({messages:[]}),desktops:async()=>({apps:{codex:{phase:'blocked',code:'BUILD_UNSUPPORTED',runningBuild:{pid:1}}},profiles:[]}),
      canaryWatch:async()=>({enabled:true,attempts:{}}),maintenance:async()=>operation,
    }}};
  vm.runInNewContext(['i18n.js','renderer.js'].map(file=>fs.readFileSync(new URL(file,consoleRoot),'utf8')).join('\n')+
    '\nglobalThis.api={maintenanceStatus};',context);
  await new Promise(setImmediate);
  assert.match(element('maintenance-status').textContent,/自动验收未知构建/);
  assert.equal(element('maintenance-status').hidden,false);
  assert.match(element('packages').innerHTML,/disabled/);
  assert.equal(element('canary-watch').disabled,true);
  operation=null;
  await context.api.maintenanceStatus();
  assert.equal(element('maintenance-status').hidden,true);
  assert.doesNotMatch(element('packages').innerHTML,/disabled/);
  assert.equal(element('canary-watch').disabled,false);
});

test('console renders V8 retry state, Antigravity service name, and stale health samples without false failure banners',async()=>{
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{value:'',textContent:'',innerHTML:'',hidden:false,dataset:{},
      classList:{toggle(){},add(){},remove(){}},style:{setProperty(){}},setAttribute(){},addEventListener(){},
      scrollTo(){},scrollIntoView(){},querySelectorAll:()=>[],
      querySelector:selector=>element(id+selector)});
    return elements.get(id);
  };
  const nowIso=new Date().toISOString();
  const context={document:{hidden:false,getElementById:element,querySelector:element,querySelectorAll:()=>[],addEventListener(){}},
    setInterval(){},setTimeout(){},clearTimeout(){},window:{scrollTo(){},bridge:{
      loginStartup:async()=>false,onMaximized(){},windowAction:async()=>false,theme:async()=>({}),
      queue:async()=>({messages:[]}),
      desktops:async()=>({
        apps:{codex:{runningBuild:{pid:100,packageVersion:'26.1120.6357.0'},phase:'selected',profileId:'codex-test',capabilities:['read','archive']}},
        monitors:{codex:{state:'waiting_for_native_callback',error:'V8 bootstrap timed out'}},
        supervisor:{startedAt:nowIso,lastTickAt:Date.now(),paused:false,recoveries:0,services:{antigravity:{pid:42,state:'healthy',restarts:0}}},
        health:{codex:{status:'stale',ok:null,checkedAt:new Date(Date.now()-20*60*1000).toISOString(),elapsedMs:120,steps:[]}},
        profiles:[],
      }),
      canaryWatch:async()=>({enabled:false,attempts:{}}),maintenance:async()=>null,
    }}};
  vm.runInNewContext(['i18n.js','renderer.js'].map(file=>fs.readFileSync(new URL(file,consoleRoot),'utf8')).join('\n'),context);
  await new Promise(setImmediate);
  assert.match(element('app-grid').innerHTML,/等待附着重试/);
  assert.doesNotMatch(element('app-grid').innerHTML,/唤醒回调/);
  assert.match(element('services').innerHTML,/Antigravity 后端/);
  assert.match(element('probes').innerHTML,/探测样本已超过 15 分钟/);
  assert.doesNotMatch(element('probes').innerHTML,/探测 失败/);
});

test('a service that waits for a closed app is no fault; the same state with the app open is',async()=>{
  const draw=async(codexPid,extra={})=>{
    const elements=new Map(),element=id=>{
      if(!elements.has(id))elements.set(id,{value:'',textContent:'',innerHTML:'',hidden:false,dataset:{},classList:{toggle(){},add(){},remove(){}},style:{setProperty(){}},
        setAttribute(){},addEventListener(){},scrollTo(){},scrollIntoView(){},querySelectorAll:()=>[],querySelector:selector=>element(id+selector)});
      return elements.get(id);
    };
    const context={document:{hidden:false,getElementById:element,querySelector:element,querySelectorAll:()=>[],addEventListener(){}},setInterval(){},setTimeout(){},clearTimeout(){},
      window:{scrollTo(){},bridge:{loginStartup:async()=>false,onMaximized(){},windowAction:async()=>false,theme:async()=>({}),queue:async()=>({messages:[]}),
        desktops:async()=>({apps:{codex:{phase:'selected',profileId:'p',runningBuild:codexPid?{pid:codexPid}:null}},profiles:[],
          supervisor:{startedAt:new Date().toISOString(),lastTickAt:Date.now(),recoveries:0,apps:{codex:{pid:codexPid}},services:{router:{pid:1,state:'healthy'},
            'codex-mcp':{pid:2,state:'incompatible',lastError:'Exactly one codex desktop main process is required'},...extra}}}),
        canaryWatch:async()=>({enabled:false,attempts:{}}),maintenance:async()=>null}}};
    vm.runInNewContext(['i18n.js','renderer.js'].map(file=>fs.readFileSync(new URL(file,consoleRoot),'utf8')).join('\n'),context);
    for(let i=0;i<4;i++)await new Promise(setImmediate);
    return id=>element(id).innerHTML;
  };
  const closed=await draw(null);
  assert.match(closed('supervisor'),/后台服务运行正常[\s\S]*1 个服务在等应用打开/);
  assert.match(closed('services'),/应用未打开/);
  assert.doesNotMatch(closed('services'),/版本不兼容|Exactly one/);
  assert.match(closed('lamps'),/1 \/ 1 正常/);
  const open=await draw(9);
  assert.match(open('supervisor'),/1 个后台服务不在正常状态/);
  assert.match(open('services'),/版本不兼容[\s\S]*Exactly one/);
  const crashing=await draw(null,{codex:{pid:null,state:'recovering'}});
  assert.match(crashing('supervisor'),/1 个后台服务不在正常状态/,'a service that keeps failing is reported even while its app is closed');
});
