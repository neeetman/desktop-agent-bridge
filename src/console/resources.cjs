// A local, on-demand inventory. The sampler sends only fixed role labels and
// numbers over stdout. In particular, command lines never reach Node or the UI.
const { execFile } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const clients = ["codex", "claude", "deepseek", "antigravity", "gemini"];
const groups = [...clients, "bridge", "console", "mcp"];

function summarize(processes) {
  const rows = groups.map(id => ({id, processes: 0, privateBytes: 0, workingSetPrivate: 0}));
  const byId = new Map(processes.map(p => [p.pid, p]));
  if (!byId.size || byId.size !== processes.length) throw Error("RESOURCE_SNAPSHOT_UNAVAILABLE");
  const assigned = new Map();
  function owner(p) {
    if (assigned.has(p)) return assigned.get(p);
    assigned.set(p, null);
    const parent = byId.get(p.parent);
    const upstream = parent && parent.born <= p.born ? owner(parent) : null;
    let id = null;
    // The supervisor starts several desktops. Ownership stops at each desktop
    // and never spreads to arbitrary shell, compiler or project processes.
    if (clients.includes(p.role) || p.role === "console" || p.role === "bridge") id = p.role;
    else if (p.role === "mcp" && (clients.includes(upstream) || upstream === "mcp")) id = "mcp";
    else if (p.role === "runtime" && upstream === "mcp") id = "mcp";
    else if (upstream && p.role === upstream + "-helper") id = upstream;
    assigned.set(p, id);
    return id;
  }
  for (const p of processes) {
    const id = owner(p);
    const row = rows.find(r => r.id === id);
    if (!row) continue;
    if (![p.privateBytes, p.workingSetPrivate].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw Error("RESOURCE_COUNTERS_UNAVAILABLE");
    }
    row.processes++;
    row.privateBytes += p.privateBytes;
    row.workingSetPrivate += p.workingSetPrivate;
  }
  return rows;
}

// Use the built-in Windows PowerShell, independent of the shell used to launch
// the console. Compare start times as well as PIDs across the two CIM queries.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$session = (Get-Process -Id $PID).SessionId
$root = $env:DAB_RESOURCE_ROOT.TrimEnd('\') + '\'
$products = @{}
function ResourceRole($p) {
  $name = $p.Name
  if ($name -in 'ChatGPT.exe','Codex.exe','Claude.exe') {
    $file = $p.ExecutablePath
    if ($file -and !$products.ContainsKey($file)) {
      try { $products[$file] = [Diagnostics.FileVersionInfo]::GetVersionInfo($file).ProductName }
      catch { $products[$file] = '' }
    }
    $product = if ($file) { $products[$file] }
    if ($name -eq 'Claude.exe') {
      if ($product -eq 'Claude') { return 'claude' }
      return 'claude-helper'
    }
    if ($product -eq 'Codex') { return 'codex' }
    return 'codex-helper'
  }
  switch -Regex ($name) {
    '^DeepSeek Harness\.exe$' { return 'deepseek' }
    '^Antigravity\.exe$' { return 'antigravity' }
    '^Gemini\.exe$' { return 'gemini' }
    '^GeminiConnector\.exe$' { return 'gemini-helper' }
    '^language_server\.exe$' { return 'antigravity-helper' }
    '^dsh-cua-windows\.exe$' { return 'deepseek-helper' }
    '^codex-(computer-use-swift|code-mode-host)\.exe$' { return 'codex-helper' }
    '^(bridge-console|Desktop Agent Bridge)\.exe$' { return 'console' }
    '^msedgewebview2\.exe$' { return 'console-helper' }
    '^(node_repl|mcp[-_].+|.+[-_]mcp)\.exe$' { return 'mcp' }
    '^(node|pythonw?|uvx?|bun|deno|electron)\.exe$' {
      $entry = ''
      if ($p.CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+(?:-\S+\s+)*(?:"(?<arg>[^"]+)"|(?<arg>\S+))') {
        $entry = $Matches.arg.Replace('/', '\')
      }
      if ($entry.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
        $relative = $entry.Substring($root.Length)
        if ($relative -match '^src\\(supervisor\\bridge-supervisor|core\\bridge|mcp\\peer-router|relay\\relay-link)\.mjs$' -or
            $relative -match '^src\\adapters\\(claude\\claude-(bridge|file-relay)|antigravity\\antigravity-bridge|deepseek\\deepseek-bridge)\.mjs$' -or
            $relative -match '^scripts\\runtime\\(supervisor-task\.pyw|(?:codex-mcp-autoattach|claude-autoattach|app-exit-watch|desktop_inventory)\.py)$') { return 'bridge' }
        if ($relative -eq 'src\console\main.cjs') { return 'console' }
      }
      if ($name -eq 'electron.exe' -or $entry -match '\\host\.cjs$') { return 'console-helper' }
      if ($entry -match '(?:^|\\)peer-client\.mjs$|(?:^|[-_\\.])mcp(?:[-_\\.]|$)') { return 'mcp' }
      return 'runtime'
    }
  }
}
$list = Get-CimInstance Win32_Process -Filter "SessionId=$session" -Property Name,ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine
$metrics = @{}
foreach ($m in (Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,WorkingSetPrivate,PrivateBytes,ElapsedTime)) {
  $metrics[[int]$m.IDProcess] = $m
}
if (!$list -or !($list.ProcessId -contains $PID)) { exit 2 }
if (!$metrics[$PID].PrivateBytes -or !$metrics[$PID].WorkingSetPrivate) { exit 3 }
$rows = foreach ($p in $list) {
  $role = ResourceRole $p
  if (!$role -or !$p.CreationDate) { continue }
  $metric = $metrics[[int]$p.ProcessId]
  if (!$metric) { continue }
  # ElapsedTime is a FILETIME in this raw provider. CIM truncates to microseconds.
  $ticks = $p.CreationDate.ToFileTimeUtc()
  if ([Math]::Abs([long]$metric.ElapsedTime - $ticks) -gt 9) { continue }
  [pscustomobject]@{
    pid = $p.ProcessId; parent = $p.ParentProcessId; born = ($ticks - 116444736000000000L) / 10
    role = $role; privateBytes = $metric.PrivateBytes; workingSetPrivate = $metric.WorkingSetPrivate
  }
}
ConvertTo-Json -Compress -InputObject @($rows)
`;

function sample() {
  if (process.platform !== "win32") return Promise.reject(Error("RESOURCE_WINDOWS_REQUIRED"));
  const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const root = process.env.DESKTOP_BRIDGE_ROOT || path.resolve(__dirname, "../..");
  return new Promise((resolve, reject) => {
    execFile(exe, ["-NoLogo", "-NonInteractive", "-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, env: {...process.env, DAB_RESOURCE_ROOT: root} },
      (error, stdout) => {
        // Never forward a PowerShell exception, the command, stderr or invalid output.
        if (error) return reject(Error(error.killed ? "RESOURCE_TIMEOUT" :
          error.code === 3 ? "RESOURCE_COUNTERS_UNAVAILABLE" : "RESOURCE_SNAPSHOT_UNAVAILABLE"));
        try {
          const rows = summarize(JSON.parse(stdout));
          resolve({rows, availableBytes: os.freemem(), totalBytes: os.totalmem(), checkedAt: new Date().toISOString()});
        } catch (problem) {
          reject(Error(problem.message === "RESOURCE_COUNTERS_UNAVAILABLE" ? problem.message : "RESOURCE_SNAPSHOT_UNAVAILABLE"));
        }
      });
  });
}

let pending, last, recordedAt;
async function resources() {
  if (last && performance.now() - recordedAt < 5000) return last;
  pending ??= sample().then(result => {
    last = result;
    recordedAt = performance.now();
    return result;
  }).finally(() => { pending = null; });
  return pending;
}
module.exports = resources;
module.exports.summarize = summarize;
