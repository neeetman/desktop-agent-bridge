import test from 'node:test';
import assert from 'node:assert/strict';
import {HealthMonitor} from '../../src/mcp/health-monitor.mjs';

function fixture({initial = {}, request, policy = {}} = {}) {
  let now = Date.parse('2026-11-01T00:00:00Z'), failed = false;
  const calls = [], transitions = [];
  const monitor = new HealthMonitor({initial, now: () => now, policy,
    request: request ?? (async (app, route, ...args) => {
      calls.push({app, route, options: args.at(-1)});
      if (failed) throw new Error('The operation was aborted due to timeout');
      return {ok: true, transport: app};
    }),
    onResult: (row, transition) => { if (transition) transitions.push({app: row.app, transition}); },
  });
  return {monitor, calls, transitions, advance(ms = 30000) { now += ms; }, fail(value = true) { failed = value; }};
}

test('isolated failure is degraded, preserves confirmed health, and recovery produces no alert pair', async () => {
  const f = fixture(); try {
    await f.monitor.probe('codex'); f.advance(); f.fail(); await f.monitor.probe('codex');
    const row = f.monitor.rows.codex;
    assert.equal(row.ok, false); assert.equal(row.confirmedOk, true); assert.equal(row.status, 'degraded');
    assert.equal(row.failedStep, 'service_http'); assert.equal(row.steps[0].timeoutMs, 10000);
    assert.equal(row.errorCode, 'HEALTH_PROBE_TIMEOUT'); assert.ok(row.elapsedMs >= 0);
    f.advance(); f.fail(false); await f.monitor.probe('codex');
    assert.deepEqual(f.transitions, []); assert.equal(f.monitor.rows.codex.consecutiveFailures, 0);
  } finally { f.monitor.close(); }
});

test('persistent failure alerts once after three spaced attempts and recovers once, including across restart', async () => {
  const f = fixture(); let restored; try {
    await f.monitor.probe('codex'); f.fail();
    for (let i = 0; i < 4; i++) { f.advance(); await f.monitor.probe('codex'); }
    assert.deepEqual(f.transitions, [{app: 'codex', transition: 'failure'}]);
    assert.equal(f.monitor.rows.codex.confirmedOk, false);
    restored = fixture({initial: JSON.parse(JSON.stringify(f.monitor.rows))});
    await restored.monitor.probe('codex'); await restored.monitor.probe('codex');
    assert.deepEqual(restored.transitions, [{app: 'codex', transition: 'recovery'}]);
    assert.equal(restored.monitor.rows.codex.recoveredFailures, 4);
  } finally { f.monitor.close(); restored?.monitor.close(); }
});

test('startup failures do not become confirmed by falling back from a null baseline to the last failed sample', async () => {
  const f = fixture(); try {
    f.fail(); await f.monitor.probe('claude'); f.advance(); await f.monitor.probe('claude');
    assert.equal(f.monitor.rows.claude.confirmedOk, null); assert.equal(f.transitions.length, 0);
    f.advance(); await f.monitor.probe('claude');
    assert.deepEqual(f.transitions, [{app: 'claude', transition: 'failure'}]);
  } finally { f.monitor.close(); }
});

test('rapid explicit checks cannot inflate failure counts or emit a false outage', async () => {
  const f = fixture(); try {
    await f.monitor.probe('codex'); f.advance(); f.fail();
    await Promise.all(Array.from({length: 12}, () => f.monitor.check(['codex'])));
    assert.equal(f.monitor.rows.codex.consecutiveFailures, 1); assert.equal(f.calls.length, 3);
    assert.equal(f.transitions.length, 0);
  } finally { f.monitor.close(); }
});

test('slow app is single-flight, healthy peers update immediately, and health HTTP wait stays bounded', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; }), calls = [];
  const f = fixture({policy: {responseWaitMs: 20}, request: async (app, route) => {
    calls.push({app, route});
    if (app === 'codex' && route.startsWith('/v1')) await pending;
    return {ok: true};
  }});
  try {
    const [a, b] = await Promise.all([f.monitor.check(['codex', 'claude', 'deepseek']), f.monitor.check(['codex'])]);
    assert.equal(a.checking, true); assert.equal(b.checking, true);
    assert.equal(f.monitor.rows.claude.ok, true); assert.equal(f.monitor.rows.deepseek.ok, true);
    assert.equal(calls.filter(row => row.app === 'codex').length, 2);
    finish(); await f.monitor.probe('codex');
    assert.equal(f.monitor.rows.codex.ok, true);
  } finally { finish(); f.monitor.close(); }
});

test('native timeout reports its own route, measured duration and budget, and ignores a late completion', async () => {
  let finish, signal;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = fixture({policy: {nativeTimeoutMs: 25}, request: async (app, route, method, body, key, options) => {
    if (route === '/health') return {ok: true};
    signal = options.signal;
    return pending;
  }});
  try {
    const row = await f.monitor.probe('codex');
    assert.equal(row.failedStep, 'native_threads'); assert.equal(row.steps.length, 2);
    assert.equal(row.steps[1].timeoutMs, 25); assert.equal(row.errorCode, 'HEALTH_PROBE_TIMEOUT');
    assert.ok(row.steps[1].elapsedMs >= 15); assert.equal(signal.aborted, true);
    finish({ok: true}); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.monitor.rows.codex.ok, false);
  } finally { finish({ok: true}); f.monitor.close(); }
});

test('closing cancels a probe without saving a false failure or leaking a long timeout', async () => {
  const f = fixture({request: () => new Promise(() => {})});
  const pending = f.monitor.probe('codex'); f.monitor.close();
  await pending;
  assert.equal(f.monitor.rows.codex, undefined); assert.deepEqual(f.transitions, []);
});

test('a closed Codex window is a paused state: no failure count, no alert, clear repair', async () => {
  let closed = true;
  const f = fixture({request: async (app, route) => {
    if (route !== '/health' && closed) throw Object.assign(new Error('Codex is running without its window'), {code: 'CODEX_WINDOW_CLOSED', status: 503});
    return {ok: true, transport: app};
  }});
  try {
    for (let n = 0; n < 5; n++) { await f.monitor.probe('codex'); f.advance(70000); }
    const row = f.monitor.rows.codex;
    assert.equal(row.status, 'paused'); assert.equal(row.consecutiveFailures, 0); assert.equal(row.errorCode, 'CODEX_WINDOW_CLOSED');
    assert.match(row.repair, /window/); assert.deepEqual(f.transitions, []);
    closed = false; await f.monitor.probe('codex');
    assert.equal(f.monitor.rows.codex.status, 'healthy'); assert.deepEqual(f.transitions, []);
  } finally { f.monitor.close(); }
});

test('expired cached samples report status=stale and ok=null instead of healthy while refreshing, without false recovery alerts', async () => {
  let finishCodex;
  const codexPending = new Promise(resolve => { finishCodex = resolve; });
  let slowCodex = false;
  const f = fixture({
    policy: {responseWaitMs: 25, staleAfterMs: 900000},
    request: async (app, route) => {
      if (slowCodex && app === 'codex' && route.startsWith('/v1/threads')) await codexPending;
      return {ok: true, transport: app};
    },
  });
  try {
    await f.monitor.check(['codex', 'claude', 'deepseek', 'antigravity']);
    assert.equal(f.monitor.snapshot('codex').stale, false);
    assert.equal(f.monitor.snapshot('codex').status, 'healthy');

    // Advance 30 hours without background probes (simulating 11-25 -> 11-26 idle period).
    f.advance(30 * 3600 * 1000);
    const beforeRefresh = f.monitor.snapshot('codex');
    assert.equal(beforeRefresh.status, 'stale');
    assert.equal(beforeRefresh.previousStatus, 'healthy');
    assert.equal(beforeRefresh.stale, true);
    assert.equal(beforeRefresh.ok, null);
    assert.equal(beforeRefresh.checking, false);

    // Trigger check(all) while codex native_threads takes longer than responseWaitMs.
    slowCodex = true;
    const result = await f.monitor.check(['codex', 'claude', 'deepseek', 'antigravity']);
    assert.equal(result.checking, true);
    assert.equal(result.stale, true);
    assert.equal(result.ok, false);

    const codexSnap = result.results.find(r => r.app === 'codex');
    assert.equal(codexSnap.status, 'stale');
    assert.equal(codexSnap.previousStatus, 'healthy');
    assert.equal(codexSnap.stale, true);
    assert.equal(codexSnap.ok, null);
    assert.equal(codexSnap.checking, true);

    // Healthy fast peers updated immediately within the same round.
    for (const peer of ['claude', 'deepseek', 'antigravity']) {
      const snap = result.results.find(r => r.app === peer);
      assert.equal(snap.status, 'healthy');
      assert.equal(snap.stale, false);
      assert.equal(snap.ok, true);
      assert.equal(snap.checking, false);
    }

    finishCodex();
    await f.monitor.probe('codex');
    const refreshed = await f.monitor.check(['codex', 'claude', 'deepseek', 'antigravity']);
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.stale, false);
    assert.equal(refreshed.checking, false);
    assert.deepEqual(f.transitions, []);
  } finally {
    finishCodex();
    f.monitor.close();
  }
});

test('a wedged in-flight probe or throwing onResult never blocks other apps or subsequent probe rounds', async () => {
  const hungSignals = [];
  let hangCodex = true;
  let now = Date.parse('2026-11-26T16:16:00Z');
  const monitor = new HealthMonitor({
    now: () => now,
    policy: {responseWaitMs: 20, serviceTimeoutMs: 500, nativeTimeoutMs: 500, maxInFlightMs: 1200},
    request: async (app, route, _method, _body, _key, options) => {
      if (app === 'codex' && hangCodex) {
        hungSignals.push(options.signal);
        return new Promise(() => {});
      }
      return {ok: true, transport: app};
    },
    onResult: row => {
      if (row.app === 'claude') throw Object.assign(new Error('EPERM: rename state.json'), {code: 'EPERM'});
    },
  });
  try {
    const first = await monitor.check(['codex', 'claude', 'deepseek']);
    assert.equal(first.results.find(r => r.app === 'claude').ok, true);
    assert.equal(first.results.find(r => r.app === 'deepseek').ok, true);
    assert.equal(first.results.find(r => r.app === 'codex').checking, true);

    // Simulate wall-clock jump / wedged single-flight exceeding maxInFlightMs, then codex recovers.
    now += 2000;
    hangCodex = false;
    const recovered = await monitor.probe('codex');
    assert.equal(hungSignals[0].aborted, true);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, 'healthy');
    assert.equal(monitor.snapshot('codex').checking, false);
  } finally {
    monitor.close();
  }
});
