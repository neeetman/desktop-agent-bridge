// State slot pacing (docs/multi-node-relay.md §6.4): a change in queue counts alone waits
// countsMs; any other change is published at the next check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RelayLink, SLOT_POLICY } from '../../src/relay/relay-link.mjs';
import { generateNodeIdentity, loadNodeKeys, generateControllerDevice } from '../../src/relay/keys.mjs';

test('counts-only changes are paced; other changes go out at the next check', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-pace-'));
  try {
    const keys = await loadNodeKeys(await generateNodeIdentity('desk'));
    const controller = await generateControllerDevice('phone');
    let state = { node: { name: 'desk' }, access: 'peer', health: { apps: { codex: { ok: true } } }, queue: { counts: { consumed: 1 } }, decisions: [], tasks: [], relay: { connected: true, pendingOut: 0 } };
    let clock = 1_000_000;
    const published = [];
    const link = Object.assign(Object.create(RelayLink.prototype), {
      relayProtocol: 2, lastSlotCheck: 0, connected: true, stopped: false, now: () => clock, log: () => {},
      slotPolicy: SLOT_POLICY, files: { slots: path.join(dir, 'slots.json') }, config: { meshId: 'm'.repeat(43) }, keys,
      roster: { controllers: [controller.public] },
      router: async () => ({ state: structuredClone(state) }),
      putDirect: async env => { if (env.slot) published.push(clock); return { t: 'stored' }; },
    });
    const tick = async ms => { clock += ms; await link.publishState(); };
    await tick(0); assert.equal(published.length, 1, 'first publish');
    state.queue.counts.consumed = 2; state.relay.pendingOut = 1;
    await tick(SLOT_POLICY.checkMs); assert.equal(published.length, 1, 'counts alone wait');
    await tick(SLOT_POLICY.countsMs); assert.equal(published.length, 2, 'counts go out after countsMs');
    state.queue.counts.consumed = 3;
    state.health.apps.codex.ok = false;
    await tick(SLOT_POLICY.checkMs); assert.equal(published.length, 3, 'a health change goes out at once');
    await tick(SLOT_POLICY.checkMs); assert.equal(published.length, 3, 'nothing changed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
