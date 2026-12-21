import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { trackHeartbeat } from '../../src/supervisor/supervisor-policy.mjs';

test('a heartbeat is fresh while its content keeps changing, whatever the wall clock does', () => {
  const pid = 4242, wall = 1_800_000_000_000;
  // First sight counts as just changed.
  let seen = trackHeartbeat(null, { pid, time: wall }, pid, 1000);
  assert.equal(seen.healthy, true);
  // The writer's clock steps back 29.5 s (a time sync) and forward 40 s: each new beat is fresh.
  seen = trackHeartbeat(seen.beat, { pid, time: wall - 29500 }, pid, 11000);
  assert.equal(seen.healthy, true); assert.equal(seen.beat.seenAt, 11000);
  seen = trackHeartbeat(seen.beat, { pid, time: wall + 40000 }, pid, 21000);
  assert.equal(seen.healthy, true);
  // The same beat read again keeps its first sighting: fresh for 30 s, then stale.
  assert.equal(trackHeartbeat(seen.beat, { pid, time: wall + 40000 }, pid, 50999).healthy, true);
  const stale = trackHeartbeat(seen.beat, { pid, time: wall + 40000 }, pid, 51000);
  assert.equal(stale.healthy, false); assert.equal(stale.beat.seenAt, 21000);
  // Another process's heartbeat, a missing file, or no known pid is never healthy.
  assert.deepEqual(trackHeartbeat(seen.beat, { pid: 7, time: wall }, pid, 52000), { beat: null, healthy: false });
  assert.deepEqual(trackHeartbeat(seen.beat, null, pid, 52000), { beat: null, healthy: false });
  assert.equal(trackHeartbeat(null, { pid: undefined, time: wall }, undefined, 52000).healthy, false);
  // A new process reusing the slot starts its own sighting.
  const next = trackHeartbeat(seen.beat, { pid: 5151, time: wall + 40000 }, 5151, 60000);
  assert.equal(next.healthy, true); assert.equal(next.beat.seenAt, 60000);
});

test('the supervisor measures its own intervals on the monotonic clock', () => {
  const source = fs.readFileSync(new URL('../../src/supervisor/bridge-supervisor.mjs', import.meta.url), 'utf8');
  // Wall-clock time is written only into state.json's lastTickAt, which the console shows.
  assert.deepEqual(source.match(/[^\n]*Date\.now\(\)[^\n]*/g).map(line => (line.match(/[\w.]+=Date\.now\(\)|lastTickAt:Date\.now\(\)/) ?? [line])[0]),
    ['lastTickAt:Date.now()', 'this.state.lastTickAt=Date.now()']);
  assert.match(source, /const clock=\(\)=>performance\.now\(\);/);
  assert.match(source, /trackHeartbeat\(service\.beat,/);
  assert.match(source, /ok:supervisor\.state\.paused\|\|clock\(\)-supervisor\.lastTick<60000/);
  // The watchdog trusts /health instead of comparing state.json's wall clock with its own.
  assert.doesNotMatch(source, /state\?\.lastTickAt/);
});
