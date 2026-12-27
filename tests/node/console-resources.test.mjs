import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {createRequire} from 'node:module';
import test from 'node:test';
import {summarize} from '../../src/console/resources.cjs';

const proc = (pid, parent, role, born = pid) => ({pid, parent, role, born, privateBytes: 12, workingSetPrivate: 7});

test('resources count identified workers once even when the supervisor starts a client', () => {
  const rows = summarize([
    proc(1, 0, 'bridge'), proc(2, 1, 'codex'), proc(3, 2, 'codex-helper'),
    proc(4, 3, 'mcp'), proc(5, 4, 'runtime'), proc(6, 3, 'runtime'), proc(7, 6, 'mcp'),
    proc(8, 1, 'claude'), proc(9, 8, 'claude-helper'), proc(10, 9, 'mcp'),
    proc(11, 0, 'console'), proc(12, 11, 'console-helper'), proc(13, 12, 'console-helper'),
    proc(14, 20, 'console-helper'), // a stale parent PID has been reused
    proc(20, 0, 'console'), proc(21, 3, 'console-helper'), proc(22, 5, 'unrelated'),
    proc(23, 0, 'antigravity'), proc(24, 23, 'antigravity-helper'),
    proc(25, 3, 'antigravity-helper'), proc(26, 0, 'gemini'),
    proc(27, 26, 'gemini-helper'), proc(28, 0, 'claude-helper'),
  ].reverse());
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.id, r.processes])), {
    codex: 2, claude: 2, deepseek: 0, antigravity: 2, gemini: 2, bridge: 1, console: 4, mcp: 3,
  });
  for (const r of rows) assert.deepEqual(r, {
    id: r.id, processes: r.processes, privateBytes: r.processes * 12, workingSetPrivate: r.processes * 7,
  });
});

test('missing or corrupt samples are unavailable, never zero-filled', () => {
  assert.throws(() => summarize([]), /RESOURCE_SNAPSHOT_UNAVAILABLE/);
  const row = proc(1, 0, 'codex');
  assert.throws(() => summarize([row, row]), /RESOURCE_SNAPSHOT_UNAVAILABLE/);
  assert.throws(() => summarize([{...row, workingSetPrivate: null}]), /RESOURCE_COUNTERS_UNAVAILABLE/);
});

// Feed only synthetic process records to PowerShell. No real inventory is
// queried, and no app, router or GUI is launched.
test('Windows sampler checks product, entry script, tree and creation time without forwarding raw fields',
  {skip: process.platform !== 'win32'}, async t => {
    const fixture = String.raw`
$env:DAB_RESOURCE_ROOT = 'Z:\Fixture Root'
$created = [DateTime]::FromFileTimeUtc(133000000000000000L)
function Get-Process { [pscustomobject]@{SessionId=7} }
function Row($id,$parent,$name,$command='',$product='') {
  [pscustomobject]@{ Name=$name; ProcessId=$id; ParentProcessId=$parent; CommandLine=$command
    ExecutablePath=$product; CreationDate=$created }
}
$fixture = @(
  Row $PID 0 'powershell.exe'
  Row 1 0 'ChatGPT.exe' '' 'ChatGPT'
  Row 2 0 'ChatGPT.exe' '' 'Codex'
  Row 3 2 'codex.exe' 'codex.exe app-server'
  Row 4 3 'node.exe' 'node.exe "Z:\Fixture Root\src\mcp\peer-client.mjs" private-field'
  Row 5 3 'node.exe' 'node.exe "Z:\Fixture Root\runtime\project\bridge.mjs"'
  Row 6 0 'node.exe' 'node.exe "Z:\Fixture Root\src\core\bridge.mjs"'
  Row 7 2 'mcp-lazy.exe'
  Row 8 7 'python.exe' 'python.exe worker.py'
  Row 9 2 'rustc.exe'
  Row 10 0 'bridge-console.exe'
  Row 11 10 'msedgewebview2.exe'
  Row 12 0 'msedgewebview2.exe'
  Row 13 0 'Gemini.exe'
)
function Get-CimInstance($class) {
  if ($class -eq 'Win32_Process') {
    $products['Codex'] = 'Codex'
    $products['ChatGPT'] = 'ChatGPT'
    return $fixture
  }
  foreach ($row in $fixture) {
    $offset = if ($row.ProcessId -eq 13) { 100000 } else { 9 }
    [pscustomobject]@{ IDProcess=$row.ProcessId; ElapsedTime=$created.ToFileTimeUtc()+$offset
      PrivateBytes=123; WorkingSetPrivate=70 }
  }
}
`;
    const require = createRequire(import.meta.url);
    const file = require.resolve('../../src/console/resources.cjs');
    const original = childProcess.execFile;
    let calls = 0, raw;
    t.mock.method(childProcess, 'execFile', (exe, args, options, callback) => {
      calls++;
      assert.equal(options.windowsHide, true);
      if (calls === 1) return callback(Error('private-field'));
      const source = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      args[args.length - 1] = Buffer.from(fixture + source, 'utf16le').toString('base64');
      return original(exe, args, options, (err, stdout) => {
        raw = stdout;
        callback(err, stdout);
      });
    });
    delete require.cache[file];
    t.after(() => { delete require.cache[file]; });
    const resources = require(file);
    await assert.rejects(resources(), {message: 'RESOURCE_SNAPSHOT_UNAVAILABLE'});
    const [first, second] = await Promise.all([resources(), resources()]);
    assert.equal(first, second);
    assert.equal(await resources(), first);
    assert.equal(calls, 2);
    assert.doesNotMatch(raw, /Fixture Root|private-field|CommandLine|ExecutablePath/i);
    assert.deepEqual(Object.fromEntries(first.rows.map(r => [r.id, r.processes])), {
      codex: 2, claude: 0, deepseek: 0, antigravity: 0, gemini: 0, bridge: 1, console: 2, mcp: 3,
    });
  });
