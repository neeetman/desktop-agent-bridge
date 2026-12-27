// Keep the local HTTP response and the console's offline view on the same allowlist.
// A snapshot is historical. Its timestamp and status must not imply a new probe.
module.exports = function healthSnapshot(rows) {
  const result = {};
  for (const app of ["codex", "claude", "deepseek", "antigravity"]) {
    const row = rows?.[app];
    if (!row || typeof row !== "object") continue;
    result[app] = {
      status: row.status, ok: row.ok, checkedAt: row.checkedAt, elapsedMs: row.elapsedMs,
      failedStep: row.failedStep, errorCode: row.errorCode, error: row.error, repair: row.repair,
      consecutiveFailures: row.consecutiveFailures, lastSuccessAt: row.lastSuccessAt,
      steps: Array.isArray(row.steps) ? row.steps.filter(Boolean).map(({step, elapsedMs, timeoutMs, ok, errorCode}) =>
        ({step, elapsedMs, timeoutMs, ok, errorCode})) : [],
    };
  }
  return result;
};
