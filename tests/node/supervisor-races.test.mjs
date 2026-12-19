import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {serviceProcess,runningInstance,lingeringProcesses,startBlocker,portAvailable,confirmUnhealthy} from '../../src/supervisor/supervisor-policy.mjs';

// The supervised script is the fake service itself, so the process snapshot rows
// below carry real PIDs and real command lines, and the fixed port is a real one.
const script=fileURLToPath(new URL('../fixtures/fake-service.mjs',import.meta.url));
const row=child=>({ProcessId:child.pid,ParentProcessId:process.pid,Name:'node.exe',ExecutablePath:process.execPath,CommandLine:`"${process.execPath}" "${script}"`});
async function startFake(port=0){
  const child=fork(script,[String(port)],{stdio:['ignore','ignore','pipe','ipc']});
  const outcome=await Promise.race([once(child,'message').then(([message])=>({port:message.port})),once(child,'exit').then(([code])=>({code}))]);
  return {child,...outcome};
}
async function stop(child){if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}}

test('a replacement started while the terminated instance still holds the port exits with code 1',{timeout:20000},async()=>{
  const old=await startFake();
  try{
    // What the old supervisor did 500 ms after TerminateProcess: launch at once.
    const duplicate=await startFake(old.port);
    assert.equal(duplicate.code,1);
  }finally{await stop(old.child);}
});

test('after a termination no replacement starts until the old PID is gone and its port is free',{timeout:20000},async()=>{
  const old=await startFake();
  try{
    const retired=new Map([[old.child.pid,{at:Date.now(),reason:'unhealthy'}]]);
    let rows=new Map([[old.child.pid,row(old.child)]]);
    // The connection file still names the terminated PID; it must not be adopted again.
    assert.equal(serviceProcess(rows,null,old.child.pid,script,retired),undefined);
    assert.deepEqual(lingeringProcesses(rows,retired,script),[old.child.pid]);
    assert.equal((await startBlocker({rows,retired,script,port:old.port}))?.state,'stopping');
    // A snapshot that no longer lists the PID while the socket is still bound: the port decides.
    rows=new Map();
    const busy=await startBlocker({rows,retired,script,port:old.port});
    assert.equal(busy?.state,'port_busy');assert.equal(busy.port,old.port);
    await stop(old.child);
    assert.equal(await startBlocker({rows,retired,script,port:old.port}),null);
    const replacement=await startFake(old.port);
    try{assert.equal(replacement.port,old.port);}finally{await stop(replacement.child);}
  }finally{await stop(old.child);}
});

test('a restarted supervisor adopts the initializing instance instead of launching a second one',{timeout:20000},async()=>{
  const running=await startFake();
  try{
    // A new supervisor knows no PID, and the instance has not yet replaced the dead
    // predecessor's PID in its connection file (the router writes it only after loading state).
    const stalePid=2**31-1;
    const rows=new Map([[running.child.pid,row(running.child)],[process.pid,{ProcessId:process.pid,ParentProcessId:0,Name:'node.exe',ExecutablePath:process.execPath,CommandLine:`"${process.execPath}" "D:\\bridge\\bridge-supervisor.mjs"`}]]);
    assert.equal(rows.get(stalePid),undefined);
    assert.equal(serviceProcess(rows,undefined,stalePid,script,new Map())?.ProcessId,running.child.pid);
    // Even when Windows withholds the command line, the bound port still prevents the duplicate.
    const hidden=new Map([[running.child.pid,{...row(running.child),CommandLine:null}]]);
    assert.equal(serviceProcess(hidden,undefined,stalePid,script,new Map()),undefined);
    assert.equal((await startBlocker({rows:hidden,retired:new Map(),script,port:running.port}))?.state,'port_busy');
  }finally{await stop(running.child);}
});

test('instance discovery uses exact script paths and the outermost venv process',()=>{
  const path='D:\\bridge\\monitor.py';
  const launcher={ProcessId:10,ParentProcessId:1,CommandLine:`pythonw "${path}"`};
  const worker={ProcessId:11,ParentProcessId:10,CommandLine:`python "${path}"`};
  const other={ProcessId:12,ParentProcessId:1,CommandLine:'python "D:\\other\\monitor.py"'};
  const relative={ProcessId:13,ParentProcessId:1,CommandLine:'python monitor.py'};
  assert.equal(runningInstance(new Map([[10,launcher],[11,worker],[12,other],[13,relative]]),path),launcher);
  // The launcher of a terminated worker exits with it and is not adopted.
  assert.equal(runningInstance(new Map([[10,launcher],[11,worker]]),path,new Map([[11,{}]])),null);
  // Two independent instances: adopt neither rather than guess.
  assert.equal(runningInstance(new Map([[10,launcher],[14,{...launcher,ProcessId:14}]]),path),null);
});

test('port probe reports a free port as available and a bound one as busy',{timeout:20000},async()=>{
  const fake=await startFake();
  try{assert.equal(await portAvailable(fake.port),false);}finally{await stop(fake.child);}
  assert.equal(await portAvailable(fake.port),true);
});

test('the watchdog restarts the supervisor only after repeated failed health checks',async()=>{
  const sleep=async()=>{};
  let calls=0;
  assert.equal(await confirmUnhealthy(async()=>++calls>=2,{sleep}),false);
  assert.equal(calls,2);
  calls=0;
  assert.equal(await confirmUnhealthy(async()=>{calls++;throw Error('timeout');},{sleep}),true);
  assert.equal(calls,3);
});

test('native probes give Codex a list budget above its measured 14-16 s and pace healthy desktops',async()=>{
  const {NATIVE_PROBE,nativeProbeDue,reportProbeFailure}=await import('../../src/supervisor/supervisor-policy.mjs');
  assert.ok(NATIVE_PROBE.timeoutMs.codex>=30000);
  assert.equal(NATIVE_PROBE.timeoutMs.claude,12000);
  const now=1_000_000;
  assert.equal(nativeProbeDue(undefined,now),true);
  assert.equal(nativeProbeDue({lastAt:now-60000,failures:0},now),false,'a healthy desktop waits for the longer interval');
  assert.equal(nativeProbeDue({lastAt:now-NATIVE_PROBE.healthyIntervalMs,failures:0},now),true);
  assert.equal(nativeProbeDue({lastAt:now-NATIVE_PROBE.failingIntervalMs,failures:2},now),true,'a failing desktop is rechecked sooner');
  assert.deepEqual([1,2,3,4,19,20,21,40].map(reportProbeFailure),[true,true,true,false,false,true,false,true]);
});
