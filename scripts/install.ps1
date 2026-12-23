param(
    [string]$CallerThread = $env:CODEX_THREAD_ID,
    [string[]]$WritableRoots = @(),
    [string[]]$ProtectedThreads = @(),
    [switch]$WithDeepSeek,
    [switch]$WithAntigravity,
    [switch]$AntigravityIdentityHook,
    [switch]$CheckOnly
)
. (Join-Path $PSScriptRoot 'bridge-paths.ps1')
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($ProjectRoot)
$node = (Get-Command node -ErrorAction Stop).Source
$python = (Get-Command python -ErrorAction Stop).Source
$nodeMajor = & $node -p "Number(process.versions.node.split('.')[0])"
if ($LASTEXITCODE -ne 0 -or [int]$nodeMajor -lt 24) { throw 'Node.js 24 or later is required.' }
& $python -c "import sys; assert sys.version_info >= (3,11)"
if ($LASTEXITCODE -ne 0) { throw 'Python 3.11+ is required. See README.md.' }
$v8Bins = @(
    (Join-Path $root 'native/v8host/bin'),
    (Join-Path $root 'native/v8host/build/release/bin')
)
if (-not ($v8Bins | Where-Object { (Test-Path -LiteralPath (Join-Path $_ 'v8inject.exe')) -and (Test-Path -LiteralPath (Join-Path $_ 'v8host.dll')) })) {
    throw 'Build native/v8host first: see Install in README.md.'
}
if (-not (Test-Path -LiteralPath (Join-Path (Split-Path $python) 'pythonw.exe'))) { throw 'pythonw.exe must exist beside the selected Python interpreter.' }
& $node -e "require.resolve('ws',{paths:[process.argv[1]]})" $root
if ($LASTEXITCODE -ne 0) { throw 'Run npm ci in the checkout first.' }
$codex = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
$claude = Get-AppxPackage -Name Claude | Sort-Object Version -Descending | Select-Object -First 1
if (-not $codex -or -not $claude) { throw 'Install and initialize both Codex and Claude Windows desktop packages first.' }
$codexExe = Join-Path $codex.InstallLocation 'app/ChatGPT.exe'
$claudeExe = Join-Path $claude.InstallLocation 'app/Claude.exe'
$check = & $python (SourceFile 'deployment.py') check --codex-executable $codexExe --claude-executable $claudeExe
if ($LASTEXITCODE -ne 0) { throw 'Desktop compatibility check failed. No attachment or configuration update was performed.' }
$check
foreach ($app in ($check | ConvertFrom-Json).apps | Where-Object interfaceCheckNeeded) {
    Write-Warning "No package yet for this $($app.app) build. Keep the console open after installing: it fetches one or checks the running app, and nothing attaches before that."
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$suffix = $identity.User.Value.Split('-')[-1]
foreach ($name in @("DesktopSessionBridge-$suffix", "DesktopSessionBridge-$suffix-Watchdog")) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        $expected = SourceFile 'supervisor-task.pyw'
        if ($task.Description -notlike 'Desktop Session Bridge*' -or
            -not (@($task.Actions) | Where-Object { $_.Arguments -like ('*' + $expected + '*') })) {
            throw "Existing task $name belongs to another installation. Follow docs/migration.md before switching directories."
        }
    }
}
# Fixed ports and native pipe names permit one installation per interactive user.
$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -ge 43127 -and $_.LocalPort -le 43134 })
foreach ($listener in $listeners) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    $owned = $owner -and $owner.CommandLine -and $owner.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0
    if (-not $owned -and $listener.LocalPort -eq 43132) {
        $deepseekConnection = Join-Path $root 'runtime/deepseek-native/connection.json'
        if (Test-Path -LiteralPath $deepseekConnection) {
            $owned = (Get-Content -LiteralPath $deepseekConnection -Raw | ConvertFrom-Json).pid -eq $listener.OwningProcess
        }
    }
    if (-not $owned) { throw "Port $($listener.LocalPort) is owned by another installation/process. No changes were made." }
}
if ($WithDeepSeek) {
    $profile = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.dsh/profiles/desktop/cordis.patch.yml'
    if (-not (Test-Path -LiteralPath $profile)) { throw 'Initialize DeepSeek Harness desktop profile before using -WithDeepSeek.' }
}
if ($WithAntigravity) {
    $languageServer = Join-Path $env:LOCALAPPDATA 'Programs/antigravity/resources/bin/language_server.exe'
    if (-not (Test-Path -LiteralPath $languageServer)) { throw 'Install Antigravity before using -WithAntigravity.' }
}
if (-not $CallerThread) {
    $connectionFile = Join-Path $root 'runtime/connection.json'
    if (Test-Path -LiteralPath $connectionFile) { $CallerThread = (Get-Content -LiteralPath $connectionFile -Raw | ConvertFrom-Json).callerThread }
}
if (-not $CallerThread -and -not $CheckOnly) { throw 'Provide -CallerThread with an existing Codex desktop dispatcher chat ID on this machine.' }
if ($CheckOnly) { Write-Output 'Preflight passed; no processes started, native attachment, config writes or task registration performed.'; return }
$initializeArgs = @((SourceFile 'deployment.py'), 'initialize')
foreach ($directory in $WritableRoots) { $initializeArgs += @('--writable-root', $directory) }
foreach ($thread in $ProtectedThreads) { $initializeArgs += @('--protected-thread', $thread) }
& $python @initializeArgs
if ($LASTEXITCODE -ne 0) { throw 'Machine-local initialization failed.' }
& (SourceFile 'start.ps1') -CallerThread $CallerThread
& $python (SourceFile 'install-peer-mcp.py')
if ($LASTEXITCODE -ne 0) { throw 'MCP configuration installation failed; inspect runtime/mcp-config-backups.' }
if ($WithDeepSeek) {
    & $python (SourceFile 'install-deepseek-plugin.py')
    if ($LASTEXITCODE -ne 0) { throw 'DeepSeek plugin installation failed.' }
}
if ($WithAntigravity) {
    $pluginArgs = @((SourceFile 'install-antigravity-plugin.py'))
    if ($AntigravityIdentityHook) { $pluginArgs += '--identity-hook' }
    & $python @pluginArgs
    if ($LASTEXITCODE -ne 0) { throw 'Antigravity plugin installation failed; inspect runtime/antigravity/plugin-backups.' }
}
# The desktop-bridge skill replaces the per-message guide line for Claude, Codex, DeepSeek and Antigravity.
& $python (SourceFile 'install-bridge-skill.py')
if ($LASTEXITCODE -ne 0) { throw 'desktop-bridge skill installation failed; inspect runtime/skill-backups.' }
& (SourceFile 'install-autostart.ps1') -WithoutDeepSeek:(-not $WithDeepSeek) -WithoutAntigravity:(-not $WithAntigravity)
Write-Output 'Installation registered. Allow the supervisor to start, then run npm run status and verify native communication. Existing GUI sessions may need to reconnect their MCP worker.'
