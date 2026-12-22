import net from 'node:net';
import path from 'node:path';
export const backoffMs = (failures, base = 1000, ceiling = 60000) => Math.min(ceiling, base * 2 ** Math.max(0, Math.min(16, failures - 1)));
export function childEnvironment(source = process.env, config = {}) {
  const result = { ...source };
  for (const name of Object.keys(result)) if ((name.startsWith('CODEX_') && name !== 'CODEX_HOME') || /^CLAUDE_CODE_(?:HOST_SESSION_ID|SESSION_ID|ENTRYPOINT)$/.test(name)) delete result[name];
  if (config.codexHome) result.CODEX_HOME = config.codexHome;
  if (config.node) result.PATH = path.dirname(config.node) + path.delimiter + (result.PATH ?? result.Path ?? '');
  return result;
}
export function matchesScript(row, script, allowRelative = false) {
  if (!row || !row.CommandLine) return false;
  const normalized = value => value.replaceAll('/', '\\').toLowerCase();
  const command = normalized(row.CommandLine), absolute = normalized(script);
  if (command.includes(`"${absolute}"`) || command.includes(` ${absolute} `) || command.endsWith(` ${absolute}`)) return true;
  if (!allowRelative) return false;
  const name = normalized(path.basename(script));
  return command.includes(` ${name} `) || command.endsWith(` ${name}`);
}
const retiredSet = retired => retired instanceof Set ? retired : retired instanceof Map ? new Set(retired.keys()) : new Set(retired == null ? [] : [retired]);
export function serviceProcess(rows, pid, connectionPid, script, retired) {
  const excluded = retiredSet(retired);
  // Windows venv Python may keep a launcher alive while its child writes the heartbeat.
  const connected = rows.get(connectionPid);
  if (connected && !excluded.has(connected.ProcessId) && matchesScript(connected, script, true)) return connected;
  const known = rows.get(pid);
  if (known && !excluded.has(known.ProcessId) && matchesScript(known, script, true)) return known;
  // A supervisor that just started knows no PID, and a service that is still
  // initializing has not yet replaced the previous instance's PID in its
  // connection file. Find it by its exact script path before launching another.
  return runningInstance(rows, script, excluded) ?? known;
}
export function runningInstance(rows, script, retired) {
  const excluded = new Set(retiredSet(retired));
  // A venv launcher whose worker was terminated exits with it: it is not a live instance.
  for (const pid of [...excluded]) { const parent = rows.get(rows.get(pid)?.ParentProcessId); if (matchesScript(parent, script)) excluded.add(parent.ProcessId); }
  const matches = [...rows.values()].filter(row => !excluded.has(row.ProcessId) && matchesScript(row, script));
  // A venv launcher and its worker both carry the script: keep the outermost one.
  const roots = matches.filter(row => !matches.some(other => other !== row && other.ProcessId === row.ParentProcessId));
  return roots.length === 1 ? roots[0] : null;
}
// Retired PIDs the supervisor terminated that Windows still lists. A replacement
// started now would fight the exiting instance for its port or files.
export function lingeringProcesses(rows, retired, script) {
  return [...retiredSet(retired)].filter(pid => matchesScript(rows.get(pid), script, true));
}
// Binding is the exact condition the replacement needs. Connecting instead is
// not reliable on Windows: a refused localhost connection takes about a second.
export function portAvailable(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}
// Why a service must not be launched yet, or null when a launch is safe.
export async function startBlocker({ rows, retired, script, port, isPortAvailable = portAvailable }) {
  const lingering = lingeringProcesses(rows, retired, script);
  if (lingering.length) return { state: 'stopping', pids: lingering, error: `Waiting for terminated PID ${lingering.join(', ')} to exit` };
  if (port && !await isPortAvailable(port)) return { state: 'port_busy', port, error: `Port ${port} is still in use; not starting a second instance` };
  return null;
}
// One slow answer (a busy disk, a long synchronous write) is not a dead supervisor.
export async function confirmUnhealthy(check, { attempts = 3, delayMs = 2000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { if (await check()) return false; } catch {}
    if (attempt < attempts) await sleep(delayMs);
  }
  return true;
}
// Native probes ask each desktop for its newest thread. Codex is asked about this machine
// only: its combined list waits for every connected host, so a slow cloud host would read as
// a failing desktop. Older builds have only that list, hence the wider budget. A healthy
// desktop is probed less often; a failing one is rechecked sooner.
export const nativeProbeRoute = app => app === 'codex' ? '/v1/threads?limit=1&hostId=local' : '/v1/threads?limit=1';
export const NATIVE_PROBE = {
  timeoutMs: { codex: 45000, claude: 12000, deepseek: 12000 },
  failingIntervalMs: 30000,
  healthyIntervalMs: 120000,
  slowMs: 10000,
  slowReportMs: 3600000,
};
export function nativeProbeDue(probe, now, policy = NATIVE_PROBE) {
  if (!probe?.lastAt) return true;
  return now - probe.lastAt >= (probe.failures ? policy.failingIntervalMs : policy.healthyIntervalMs);
}
// Record the first failures of a run, then every 20th, instead of one event every probe.
export const reportProbeFailure = failures => failures <= 3 || failures % 20 === 0;
// A heartbeat file holds the writer's wall-clock time. Comparing that with the supervisor's own
// clock reads any clock step as staleness, so a beat counts as fresh when its content last
// changed less than staleMs ago on the caller's monotonic clock. A beat seen for the first time
// counts as just changed; the service's startup grace covers that.
export function trackHeartbeat(previous, heartbeat, pid, now, staleMs = 30000) {
  if (!pid || heartbeat?.pid !== pid || !Number.isFinite(heartbeat?.time)) return { beat: null, healthy: false };
  const beat = previous?.pid === pid && previous.time === heartbeat.time ? previous : { pid, time: heartbeat.time, seenAt: now };
  return { beat, healthy: now - beat.seenAt < staleMs };
}
export function shouldRecover({ alive, healthy, ageMs, failures, graceMs = 90000 }) {
  if (!alive) return 'missing';
  if (healthy) return null;
  if (ageMs < graceMs) return null;
  return failures >= 3 ? 'unhealthy' : null;
}
export function restoreAppState(name, config, previous, sameLogon) {
  const saved=sameLogon?previous?.[name]:null;
  return {...config,name,pid:null,previousPid:saved?.pid??null,closedByUser:saved?.closedByUser??false,lastExitCode:saved?.lastExitCode??null,nextStart:0,failures:0,launchAtLogin:!saved?.closedByUser};
}
export function installedDesktopExecutable(name, packages) {
  const identity = {codex:'OpenAI.Codex',claude:'Claude'}[name];
  const executable = {codex:'ChatGPT.exe',claude:'Claude.exe'}[name];
  const installed = packages.find(row => row.Name === identity);
  if (!identity || !installed?.InstallLocation) return null;
  return path.win32.join(installed.InstallLocation, 'app', executable);
}
// Windows paths ignore case, and Windows may report a running claude.exe for an installed Claude.exe.
const samePath = (a, b) => a?.toLowerCase() === b?.toLowerCase();
export const desktopUpdatePending = app => !!app.pid && !!app.installedExecutable && !samePath(app.executable, app.installedExecutable);
export function runningDesktopCandidates(app,rows){
 const values=[...rows.values()],same=samePath;
 return values.filter(row=>{
  const executable=row.ExecutablePath;if(!executable)return false;
  const matches=same(executable,app.executable)||same(executable,app.installedExecutable)||app.name==='codex'&&/\\OpenAI\.Codex_[^\\]+\\app\\ChatGPT\.exe$/i.test(executable)||app.name==='claude'&&/\\Claude_[^\\]+\\app\\Claude\.exe$/i.test(executable);
  return matches&&!same(rows.get(row.ParentProcessId)?.ExecutablePath,executable);
 });
}

export function requireProcessSnapshot(value, supervisorPid) {
  const rows=Array.isArray(value)?value:[value];
  const fail=()=>{throw Object.assign(new Error('Process inventory is incomplete or unavailable; automatic launch and recovery are blocked'),{code:'PROCESS_SNAPSHOT_UNAVAILABLE'});};
  if(!rows.length||rows.some(row=>!row||!Number.isInteger(row.ProcessId)||row.ProcessId<1||!Number.isInteger(row.ParentProcessId)||typeof row.Name!=='string'))fail();
  const own=rows.find(row=>row.ProcessId===supervisorPid);
  if(!own||own.Name.toLowerCase()!=='node.exe'||!own.ExecutablePath||!own.CommandLine)fail();
  const result=new Map(rows.map(row=>[row.ProcessId,row]));
  if(result.size!==rows.length)fail();
  return result;
}
