import {performance} from 'node:perf_hooks';
import {nativeProbeRoute} from '../supervisor/supervisor-policy.mjs';

export const HEALTH_POLICY = Object.freeze({
  intervalMs: 30000,
  serviceTimeoutMs: 10000,
  nativeTimeoutMs: 75000,
  failuresBeforeAlert: 3,
  minimumFailureMs: 60000,
  responseWaitMs: 2500,
  staleAfterMs: 900000,
});

// Only read-only health requests use these budgets. Native writes are never retried.
export class HealthMonitor {
  constructor({request, initial = {}, onResult = () => {}, now = Date.now, policy = {}}) {
    this.request = request;
    this.rows = initial;
    this.onResult = onResult;
    this.now = now;
    this.policy = {...HEALTH_POLICY, ...policy};
    this.inFlight = new Map();
    this.lastStarted = new Map();
    this.controllers = new Set();
    this.closed = false;
  }

  maxInFlightMs() {
    return this.policy.maxInFlightMs ?? (this.policy.serviceTimeoutMs + this.policy.nativeTimeoutMs + 5000);
  }

  isRowStale(row, now = this.now()) {
    if (!row) return false;
    const checkedMs = row.checkedAt ? Date.parse(row.checkedAt) : NaN;
    if (!Number.isFinite(checkedMs)) return true;
    const ageMs = now - checkedMs;
    return ageMs >= this.policy.staleAfterMs;
  }

  probe(app) {
    if (this.closed) return Promise.resolve(this.rows[app]);
    const now = this.now();
    const existing = this.inFlight.get(app);
    if (existing) {
      const flightElapsed = now - existing.startedAt;
      if (flightElapsed < 0 || flightElapsed < this.maxInFlightMs()) return existing.promise;
      existing.evicted = true;
      const reason = Object.assign(new Error(`Health probe exceeded max in-flight budget (${this.maxInFlightMs()} ms)`), {code: 'HEALTH_PROBE_TIMEOUT'});
      for (const controller of existing.controllers) controller.abort(reason);
      this.inFlight.delete(app);
      this.lastStarted.delete(app);
    }
    const started = this.lastStarted.get(app);
    const elapsed = started === undefined ? Infinity : now - started;
    if (this.rows[app] && !this.isRowStale(this.rows[app], now) && elapsed >= 0 && elapsed < this.policy.intervalMs) {
      return Promise.resolve(this.rows[app]);
    }
    this.lastStarted.set(app, now);
    const entry = {startedAt: now, controllers: new Set(), evicted: false, promise: null};
    entry.promise = this.run(app, entry).finally(() => {
      if (this.inFlight.get(app) === entry) this.inFlight.delete(app);
    });
    this.inFlight.set(app, entry);
    return entry.promise;
  }

  async step(app, step, route, timeoutMs, steps, runEntry) {
    const started = performance.now(), controller = new AbortController();
    this.controllers.add(controller);
    runEntry?.controllers.add(controller);
    let timer, onAbort;
    const timeout = new Promise((_, reject) => {
      onAbort = () => reject(controller.signal.reason ?? new Error('Health probe cancelled'));
      controller.signal.addEventListener('abort', onAbort, {once: true});
      timer = setTimeout(() => {
        const error = Object.assign(new Error(`Health ${step} exceeded ${timeoutMs} ms`), {code: 'HEALTH_PROBE_TIMEOUT'});
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => this.request(app, route, 'GET', undefined, undefined, {signal: controller.signal, timeoutMs, healthProbe: true})),
        timeout,
      ]);
      if (value?.ok === false) throw Object.assign(new Error('Service reports unhealthy'), {code: 'SERVICE_UNHEALTHY'});
      steps.push({step, route, timeoutMs, elapsedMs: Math.round(performance.now() - started), ok: true});
      return value;
    } catch (error) {
      const timedOut = /timeout|timed out|aborted due to timeout/i.test(error.message ?? '') || ['TimeoutError', 'AbortError'].includes(error.name);
      steps.push({step, route, timeoutMs, elapsedMs: Math.round(performance.now() - started), ok: false,
        errorCode: typeof error.code === 'string' ? error.code : timedOut ? 'HEALTH_PROBE_TIMEOUT' : 'HEALTH_PROBE_FAILED', httpStatus: error.status ?? null, error: error.message});
      throw error;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      runEntry?.controllers.delete(controller);
      this.controllers.delete(controller);
    }
  }

  async run(app, runEntry) {
    const previous = this.rows[app] ?? {}, startedAt = new Date(this.now()).toISOString(), started = performance.now(), steps = [];
    const oldConfirmed = Object.hasOwn(previous, 'confirmedOk') ? previous.confirmedOk : previous.ok;
    let service, error;
    try {
      service = await this.step(app, 'service_http', '/health', this.policy.serviceTimeoutMs, steps, runEntry);
      await this.step(app, 'native_threads', nativeProbeRoute(app), this.policy.nativeTimeoutMs, steps, runEntry);
    } catch (caught) { error = caught; }
    if (this.closed || runEntry?.evicted) return this.rows[app];
    const now = this.now(), checkedAt = new Date(now).toISOString(), ok = !error;
    // A desktop paused by the user (Codex running from the tray, window closed) is a known
    // state, not a fault: it neither counts toward the failure alert nor clears an earlier one.
    const paused = error?.code === 'CODEX_WINDOW_CLOSED';
    const consecutiveFailures = ok ? 0 : paused ? previous.consecutiveFailures ?? 0 : (previous.consecutiveFailures ?? 0) + 1;
    const firstFailureAt = ok || (paused && !previous.firstFailureAt) ? null : previous.firstFailureAt ?? checkedAt;
    let confirmedOk = oldConfirmed;
    if (ok) confirmedOk = true;
    else if (!paused && consecutiveFailures >= this.policy.failuresBeforeAlert && now - Date.parse(firstFailureAt) >= this.policy.minimumFailureMs) confirmedOk = false;
    const failed = steps.find(step => !step.ok);
    const row = {
      app, ok, confirmedOk: confirmedOk ?? null,
      status: ok ? 'healthy' : paused ? 'paused' : confirmedOk === false ? 'unhealthy' : 'degraded',
      startedAt, checkedAt, elapsedMs: Math.round(performance.now() - started),
      lastSuccessAt: ok ? checkedAt : previous.lastSuccessAt ?? null,
      transport: service?.transport ?? previous.transport ?? null,
      consecutiveFailures, firstFailureAt, steps,
      failedStep: failed?.step ?? null, errorCode: failed?.errorCode ?? null, error: error?.message ?? null,
      lastFailure: failed ? {...failed, checkedAt, consecutiveFailures} : previous.lastFailure ?? null,
      recoveredFailures: ok ? previous.consecutiveFailures ?? 0 : 0,
      repair: ok ? null : paused
        ? 'Codex is running from the tray with its window closed, so chat reads are paused. Open the Codex window; message delivery reopens it automatically.'
        : confirmedOk === false
        ? 'Persistent probe failure. Inspect bridge_health steps and service logs; check compatibility after upgrades. Repair only when the affected work is idle.'
        : 'Transient or unconfirmed failure; wait for the next independent read-only probe. Do not restart desktops or replay tasks.',
    };
    this.rows[app] = row;
    const transition = confirmedOk === false && oldConfirmed !== false ? 'failure'
      : confirmedOk === true && oldConfirmed === false ? 'recovery' : null;
    try { this.onResult(row, transition); } catch {}
    return row;
  }

  snapshot(app) {
    const row = this.rows[app];
    const now = this.now();
    const checking = this.inFlight.has(app);
    const parsedCheckedAt = row?.checkedAt ? Date.parse(row.checkedAt) : NaN;
    const ageMs = Number.isFinite(parsedCheckedAt) ? Math.max(0, now - parsedCheckedAt) : null;
    if (!row) {
      return {app, ok: null, confirmedOk: null, status: 'checking', stale: false, lastSuccessAt: null, checking, ageMs: null};
    }
    const stale = this.isRowStale(row, now);
    if (!stale) {
      return {...row, stale: false, checking, ageMs};
    }
    return {
      ...row,
      ok: null,
      stale: true,
      previousStatus: row.status,
      status: 'stale',
      checking,
      ageMs,
      repair: checking
        ? 'Cached health sample is stale; a fresh read-only probe is running in the background. Re-check bridge_health shortly.'
        : 'Cached health sample is stale; run bridge_health to trigger a fresh read-only probe.',
    };
  }

  async check(apps) {
    const pending = apps.map(app => Promise.resolve().then(() => this.probe(app)));
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(resolve => {timer = setTimeout(resolve, this.policy.responseWaitMs);}),
      ]);
    } finally { clearTimeout(timer); }
    const results = apps.map(app => this.snapshot(app));
    return {
      ok: results.every(row => row.ok === true && !row.stale),
      stale: results.some(row => row.stale === true),
      checking: results.some(row => row.checking),
      policy: this.policy,
      results,
    };
  }

  close() {
    this.closed = true;
    for (const controller of this.controllers) controller.abort(new Error('Health monitor closed'));
  }
}
