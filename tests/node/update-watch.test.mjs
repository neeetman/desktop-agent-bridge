import test from 'node:test';
import assert from 'node:assert/strict';
import {classify, blockedUnknown, watchUnknownBuilds, watchMcpGap, retrySwitches, FETCH_POLICY, MCP_GAP_POLICY, deepseekSelfTest, stalledDeliveries, WATCH_POLICY} from '../../src/compat/update-watch.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {idleProtectedMaintenance, settingsFile} from '../../src/core/maintenance-settings.mjs';

const build = h => ({runningBuild: {hashes: {asarSha256: h}}});
const apps = (codex, claude) => ({codex, claude});

function harness({certify, activate, appsValue} = {}) {
  const log = {notes: [], saves: 0, imported: [], activated: [], certified: []};
  let clock = 1_000_000;
  const deps = {
    doctor: async () => ({apps: appsValue ?? apps(build('c'), {...build('n'), code: 'BUILD_UNSUPPORTED'})}),
    certify: async app => { log.certified.push(app); if (certify) return certify(app); return {packages: {claude: {folder: 'F-claude', profileId: 'claude-new'}, codex: {folder: 'F-codex', profileId: 'codex-old'}}}; },
    importPackage: async folder => { log.imported.push(folder); },
    activate: async (app, id) => { log.activated.push([app, id]); if (activate) return activate(app, id); return {phase: 'waitingIdle'}; },
    notify: (title, body) => log.notes.push(title + ' | ' + body),
    save: () => { log.saves++; },
    now: () => clock,
  };
  return {deps, log, advance: ms => { clock += ms; }};
}

test('classify separates layout changes from things a person can clear', () => {
  assert.equal(classify('Manual analysis required: found 0 matches for manager').kind, 'structural');
  assert.equal(classify('PermissionError: [WinError 5] 拒绝访问。').kind, 'permission');
  assert.equal(classify('Cannot inspect codex desktop process (access denied)').kind, 'permission');
  assert.equal(classify('codex native callback timed out: no Node-API callback').kind, 'user');
  assert.equal(classify('Claude test chat unavailable or archived').kind, 'user');
  assert.equal(classify('something odd').kind, 'unknown');
});

test('a passing run imports and activates only the unknown desktop', async () => {
  const {deps, log} = harness();
  const prefs = {enabled: true, attempts: {}};
  const result = await watchUnknownBuilds(prefs, deps);
  assert.equal(result.action, 'activated');
  assert.deepEqual(log.certified, ['claude']);
  assert.deepEqual(log.imported, ['F-claude']);
  assert.deepEqual(log.activated, [['claude', 'claude-new']]);
  assert.equal(result.attempt.done, true);
  assert.match(log.notes[0], /Codex/);
  // Already handled: nothing runs again for the same pair.
  assert.equal((await watchUnknownBuilds(prefs, deps)).action, 'skip');
  assert.equal(log.certified.length, 1);

  // When cleanup reports manualCleanupRequired, the notification and attempt surface it.
  const m = harness({
    certify: async () => ({
      packages: {claude: {folder: 'F-claude', profileId: 'claude-new'}, codex: {folder: 'F-codex', profileId: 'codex-old'}},
      cleanup: {claude: {status: 'skipped_unvalidated', manualCleanupRequired: true, threadIds: ['local_1']}},
    }),
  });
  const prefs2 = {enabled: true, attempts: {}};
  const res2 = await watchUnknownBuilds(prefs2, m.deps);
  assert.equal(res2.action, 'activated');
  assert.match(res2.attempt.cleanupHint, /手动清理/);
  assert.match(m.log.notes.at(-1), /手动清理/);
});

test('a missed Codex click is retried after the backoff and then gives up', async () => {
  const {deps, log, advance} = harness({certify: () => { throw Error('codex native callback timed out: no Node-API callback'); }});
  const prefs = {enabled: true, attempts: {}};
  assert.equal((await watchUnknownBuilds(prefs, deps)).action, 'failed');
  assert.match(log.notes.at(-1), /点允许/);
  assert.equal((await watchUnknownBuilds(prefs, deps)).action, 'skip');
  for (let i = 1; i < WATCH_POLICY.maxAttempts; i++) { advance(WATCH_POLICY.retryAfterMs); assert.equal((await watchUnknownBuilds(prefs, deps)).action, 'failed'); }
  advance(WATCH_POLICY.retryAfterMs);
  assert.equal((await watchUnknownBuilds(prefs, deps)).action, 'skip');
  assert.equal(log.certified.length, WATCH_POLICY.maxAttempts);
});

test('a structural or permission failure is never retried; activation failure stops without recovery', async () => {
  const s = harness({certify: () => { throw Error('Manual analysis required: found 0 matches for manager'); }});
  const prefs = {attempts: {}};
  await watchUnknownBuilds(prefs, s.deps);
  s.advance(WATCH_POLICY.retryAfterMs * 10);
  assert.equal((await watchUnknownBuilds(prefs, s.deps)).action, 'skip');
  assert.match(s.log.notes.at(-1), /修改适配代码/);

  const p = harness({certify: () => { throw Error('PermissionError: [WinError 5] 拒绝访问。'); }});
  const pPerm = {attempts: {}};
  await watchUnknownBuilds(pPerm, p.deps);
  p.advance(WATCH_POLICY.retryAfterMs * 10);
  assert.equal((await watchUnknownBuilds(pPerm, p.deps)).action, 'skip');
  assert.equal(p.log.certified.length, 1);
  assert.match(p.log.notes.at(-1), /WinError 5/);
  assert.doesNotMatch(p.log.notes.at(-1), /分钟后重试/);

  const a = harness({activate: () => { throw Error('ATTACHMENT_ERROR'); }});
  const p2 = {attempts: {}};
  assert.equal((await watchUnknownBuilds(p2, a.deps)).action, 'activation-failed');
  a.advance(WATCH_POLICY.retryAfterMs * 10);
  assert.equal((await watchUnknownBuilds(p2, a.deps)).action, 'skip');
});

// A desktop that answers "busy" until told otherwise, as the CLI words it.
function busyDesktop() {
  const state = {busy: true, startedAt: 'first', profileId: 'claude-api', transition: null};
  const h = harness({activate: () => { if (state.busy) throw Error('{"error":"Native global idle/approval state is not confirmed","code":"REFRESH_DEFERRED_BUSY"}'); return {activated: true}; }});
  const unknown = h.deps.doctor;
  let certified = false;
  h.deps.doctor = async () => certified
    ? {apps: {claude: {profileId: state.profileId, transition: state.transition, runningBuild: {createdAt: state.startedAt}}}}
    : unknown();
  const certify = h.deps.certify;
  h.deps.certify = async app => { const result = await certify(app); certified = true; return result; };
  return {...h, state};
}

test('a busy desktop does not fail a certification: the switch is kept and made later', async () => {
  const {deps, log, advance, state} = busyDesktop();
  const prefs = {enabled: true, attempts: {}};
  const result = await watchUnknownBuilds(prefs, deps);
  assert.equal(result.action, 'activated');
  assert.equal(result.attempt.status, '等待空闲后切换');
  assert.equal(result.attempt.activation.claude.phase, 'waiting');
  assert.equal(prefs.switches.claude.profileId, 'claude-new');
  assert.doesNotMatch(log.notes.join(), /失败/);

  assert.deepEqual(await retrySwitches(prefs, deps), []);
  advance(FETCH_POLICY.switchRetryMs);
  assert.deepEqual(await retrySwitches(prefs, deps), [{app: 'claude', status: 'waiting'}]);
  state.busy = false;
  advance(FETCH_POLICY.switchRetryMs);
  assert.deepEqual(await retrySwitches(prefs, deps), [{app: 'claude', status: 'attached'}]);
  assert.deepEqual(prefs.switches, {});
  assert.equal(result.attempt.status, '已验收并激活');
  assert.equal(log.activated.length, 3);
  assert.equal(log.certified.length, 1);
});

test('a put-off switch is dropped once made or after a restart, waits for another, and reports a real failure', async () => {
  const pending = () => ({switches: {claude: {profileId: 'claude-new', startedAt: 'first', nextAt: 0}}});
  for (const change of [{profileId: 'claude-new'}, {startedAt: 'second'}]) {
    const {deps, log, state} = busyDesktop();
    await watchUnknownBuilds({attempts: {}}, deps);
    Object.assign(state, change);
    const prefs = pending();
    assert.deepEqual(await retrySwitches(prefs, deps), []);
    assert.deepEqual(prefs.switches, {});
    assert.equal(log.activated.length, 1);
  }
  const held = busyDesktop();
  await watchUnknownBuilds({attempts: {}}, held.deps);
  held.state.transition = {phase: 'waitingIdle'};
  const prefs = pending();
  assert.deepEqual(await retrySwitches(prefs, held.deps), []);
  assert.equal(prefs.switches.claude.profileId, 'claude-new');
  held.state.transition = null;
  held.deps.activate = async () => { throw Error('ATTACHMENT_ERROR'); };
  assert.deepEqual(await retrySwitches(prefs, held.deps), [{app: 'claude', status: 'failed'}]);
  assert.deepEqual(prefs.switches, {});
  assert.match(held.log.notes.at(-1), /Claude 适配包已获取，但激活失败/);
});

test('the console never asks for a switch that waits', () => {
  const core = fs.readFileSync(new URL('../../src/console/console-core.cjs', import.meta.url), 'utf8');
  assert.doesNotMatch(core, /--when-idle/);
  assert.match(core, /"--only-if-idle"/);
});

test('records written before classification are left alone', async () => {
  const {deps, log} = harness();
  const prefs = {attempts: {}};
  const key = 'asarSha256=c|asarSha256=n';
  prefs.attempts[key] = {at: 'old', status: '需要检查', error: 'x'};
  assert.equal((await watchUnknownBuilds(prefs, deps)).action, 'skip');
  assert.equal(log.certified.length, 0);
});

test('an unsupported desktop blocked by its partner is reported once', async () => {
  const blockedApps = apps({...build('c'), code: 'APP_NOT_RUNNING'}, {...build('n'), code: 'BUILD_UNSUPPORTED'});
  assert.match(blockedUnknown(blockedApps).reason, /codex 当前状态 APP_NOT_RUNNING/);
  const {deps, log} = harness({appsValue: blockedApps});
  const prefs = {attempts: {}};
  await watchUnknownBuilds(prefs, deps);
  await watchUnknownBuilds(prefs, deps);
  assert.equal(log.notes.length, 1);
  assert.equal(log.certified.length, 0);
});

test('DeepSeek self-test runs read-only methods once per plugin activation', async () => {
  const calls = [], notes = [];
  let imported = {pid: 1, time: 't1', source: 'a'};
  let broken = true;
  const deps = {
    imported: () => imported, now: () => 0, notify: t => notes.push(t),
    rpc: async (method, args) => {
      calls.push(method);
      if (method === 'list') return {items: [{sessionId: 's1', blank: false}]};
      if (method === 'inspect') { assert.deepEqual(args, {sessionId: 's1'}); if (broken) throw Error('ctx.sessionController.inspect is not a function'); return {events: []}; }
      return {};
    },
  };
  const state = {};
  assert.equal((await deepseekSelfTest(state, deps)).action, 'failed');
  assert.deepEqual(calls, ['list', 'inspect', 'models', 'workspaces']);
  assert.equal(notes.length, 1);
  assert.equal((await deepseekSelfTest(state, deps)).action, 'skip');
  broken = false; imported = {pid: 1, time: 't2', source: 'b'};
  assert.equal((await deepseekSelfTest(state, deps)).action, 'passed');
  assert.equal(notes.length, 1);
});

test('DeepSeek self-test waits while the plugin is unreachable', async () => {
  const state = {};
  const result = await deepseekSelfTest(state, {imported: () => ({pid: 1, time: 't', source: 's'}), now: () => 0, notify: () => assert.fail('no alert'), rpc: async () => { throw Error('fetch failed'); }});
  assert.equal(result.action, 'pending');
  assert.equal(state.done, undefined);
});

test('stalled deliveries alert once per route and error, ignore expected waits, and clear', () => {
  const notes = [], alerts = {};
  const now = Date.parse('2026-11-24T08:00:00Z');
  const row = (id, extra) => ({id, from: {app: 'deepseek'}, to: {app: 'codex'}, jobStatus: 'queued', reason: 'ctx.sessionController.inspect is not a function', faultSince: '2026-11-24T07:49:32Z', ...extra});
  const deps = {notify: t => notes.push(t), now: () => now};
  const rows = [row('a'), row('b'), row('c', {faultSince: '2026-11-24T07:58:00Z'}),
    row('d', {reason: 'Callback continuation waits for the current turn'}), row('e', {faultCode: 'CODEX_WINDOW_CLOSED', reason: 'closed'})];
  const first = stalledDeliveries(rows, alerts, deps);
  assert.equal(first.stalled.length, 1);
  assert.deepEqual(first.stalled[0].ids, ['a', 'b']);
  assert.equal(notes.length, 1);
  assert.equal(stalledDeliveries(rows, alerts, deps).changed, false);
  assert.equal(stalledDeliveries([], alerts, deps).changed, true);
  assert.match(notes.at(-1), /已恢复/);
  assert.deepEqual(alerts, {});
});

function gapHarness({capabilities = ['read', 'send'], canReload = true, certify, activate} = {}) {
  const log = {notes: [], certified: 0, imported: [], activated: []};
  let clock = 5_000_000, caps = capabilities;
  const deps = {
    doctor: async () => ({apps: {codex: {runningBuild: {hashes: {asarSha256: 'b1'}}, profileId: 'codex-90', capabilities: caps}}}),
    canReload: () => canReload,
    certify: async () => { log.certified++; return certify(); },
    importPackage: async folder => { log.imported.push(folder); },
    activate: async (app, id) => { log.activated.push([app, id]); if (activate) return activate(); caps = [...caps, 'mcp']; return {activated: true}; },
    notify: (title, body) => log.notes.push(title + ' | ' + body),
    save: () => {},
    now: () => clock,
  };
  return {deps, log, advance: ms => { clock += ms; }, setReload: v => { canReload = v; }};
}
const mcpPkg = {packages: {codex: {folder: 'F-mcp', profileId: 'codex-mcp', capabilities: ['read', 'send', 'mcp'], checks: {mcp: {status: 'passed'}}}}};
const deferredPkg = {packages: {codex: {folder: 'F-no', profileId: 'codex-no', capabilities: ['read', 'send'], checks: {mcp: {status: 'deferred', reason: 'DEFERRED: protected desktop chat'}}}}};

test('a Codex build without mcp is re-certified only when a reload is allowed, then imported and switched', async () => {
  const h = gapHarness({canReload: false, certify: () => mcpPkg});
  const prefs = {};
  assert.equal((await watchMcpGap(prefs, h.deps)).action, 'skip');
  assert.equal(h.log.certified, 0);
  h.setReload(true);
  const result = await watchMcpGap(prefs, h.deps);
  assert.equal(result.action, 'activated');
  assert.deepEqual(h.log.imported, ['F-mcp']);
  assert.deepEqual(h.log.activated, [['codex', 'codex-mcp']]);
  assert.equal((await watchMcpGap(prefs, h.deps)).action, 'none');
  assert.equal(h.log.certified, 1);
});

test('a deferred mcp check backs off and stops after the policy attempts', async () => {
  const h = gapHarness({certify: () => deferredPkg});
  const prefs = {};
  for (let i = 0; i < MCP_GAP_POLICY.maxAttempts; i++) {
    assert.equal((await watchMcpGap(prefs, h.deps)).action, 'deferred');
    assert.equal((await watchMcpGap(prefs, h.deps)).action, 'skip');
    h.advance(MCP_GAP_POLICY.retryAfterMs);
  }
  assert.equal((await watchMcpGap(prefs, h.deps)).action, 'skip');
  assert.equal(h.log.certified, MCP_GAP_POLICY.maxAttempts);
  assert.deepEqual(h.log.imported, []);
  assert.match(h.log.notes.at(-1), /补验已停止/);
});

test('a busy switch keeps the imported package and retries activation without re-certifying', async () => {
  let busy = true;
  const h = gapHarness({certify: () => mcpPkg, activate: () => { if (busy) throw Error('REFRESH_DEFERRED_BUSY'); return {activated: true}; }});
  const prefs = {};
  assert.equal((await watchMcpGap(prefs, h.deps)).action, 'activation-deferred');
  h.advance(MCP_GAP_POLICY.activationRetryMs);
  busy = false;
  assert.equal((await watchMcpGap(prefs, h.deps)).action, 'activated');
  assert.equal(h.log.certified, 1);
  assert.deepEqual(h.log.imported, ['F-mcp']);
  assert.equal(h.log.activated.length, 2);
});

test('waiting for a busy Codex never uses up the switch tries; a failing switch does', async () => {
  let error = '{"code":"REFRESH_DEFERRED_BUSY"}';
  const h = gapHarness({certify: () => mcpPkg, activate: () => { throw Error(error); }});
  const prefs = {};
  for (let i = 0; i < MCP_GAP_POLICY.maxActivations + 2; i++) {
    assert.equal((await watchMcpGap(prefs, h.deps)).action, 'activation-deferred');
    h.advance(MCP_GAP_POLICY.activationRetryMs);
  }
  assert.equal(prefs.mcpGap.b1.done, undefined);
  error = 'ATTACHMENT_ERROR';
  for (let i = 0; i < MCP_GAP_POLICY.maxActivations; i++) {
    await watchMcpGap(prefs, h.deps);
    h.advance(MCP_GAP_POLICY.activationRetryMs);
  }
  assert.equal(prefs.mcpGap.b1.done, true);
  assert.match(h.log.notes.at(-1), /未能切换/);
});

test('the idle-maintenance opt-in is off unless the local settings file says true', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-settings-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const file = settingsFile(home);
  assert.equal(idleProtectedMaintenance(file), false);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '{not json');
  assert.equal(idleProtectedMaintenance(file), false);
  fs.writeFileSync(file, JSON.stringify({allowIdleProtectedMaintenance: 'yes'}));
  assert.equal(idleProtectedMaintenance(file), false);
  fs.writeFileSync(file, JSON.stringify({allowIdleProtectedMaintenance: true}));
  assert.equal(idleProtectedMaintenance(file), true);
});
