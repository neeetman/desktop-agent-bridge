import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRelay } from '../../src/relay/relay-server.mjs';
import { NodeStore, plainProtector } from '../../src/relay/node-store.mjs';
import { enroll } from '../../src/relay/relay-link.mjs';
import { SoftController, parseEnrollLink } from '../../src/relay/soft-controller.mjs';
import { verifyChain } from '../../src/relay/roster.mjs';
import { relayCommand } from '../../src/cli/bridge-cli.mjs';

const ORIGIN = 'https://relay.example.net:8443', TOKEN = 'controller-test-token';

async function waitingNode(root, name, relay) {
  const store = new NodeStore(path.join(root, name), { protector: plainProtector });
  store.writeConfig({ relayUrl: relay.url, relayOrigin: ORIGIN, meshId: null });
  await store.createIdentity(name);
  let link; const linkSeen = new Promise(resolve => { link = resolve; });
  const joined = enroll({ store, onLink: link });
  return { store, joined, link: await linkSeen };
}

test('a software controller creates the mesh, adds machines later, survives a reload and revokes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-controller-'));
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  try {
    const controller = await new SoftController(path.join(root, 'controller'), { protector: plainProtector })
      .create({ name: 'desk-soft', relayUrl: relay.url, relayOrigin: ORIGIN });
    assert.equal(controller.entry.passkey.rpId, 'relay.example.net');
    await assert.rejects(controller.createMesh({ token: 'wrong', links: [] }), e => e.code === 'MESH_CREATION_DENIED');

    const desk = await waitingNode(root, 'desk', relay);
    assert.equal(parseEnrollLink(desk.link).name, 'desk');
    const created = await controller.createMesh({ token: TOKEN, links: [desk.link] });
    assert.deepEqual(created.enrolled, ['desk']);
    assert.equal((await desk.joined).meshId, created.meshId);

    // Reloaded from disk: the counter continues, so the relay accepts the next signature.
    const reloaded = await new SoftController(path.join(root, 'controller'), { protector: plainProtector }).load();
    const laptop = await waitingNode(root, 'laptop', relay);
    const added = await reloaded.addNodes({ links: [laptop.link] });
    assert.equal(added.version, 2); assert.deepEqual(added.enrolled, ['laptop']);
    const joinedLaptop = await laptop.joined;
    assert.equal(joinedLaptop.roster.version, 2);
    assert.deepEqual(joinedLaptop.roster.nodes.map(n => n.name), ['desk', 'laptop']);
    assert.ok(JSON.parse(fs.readFileSync(path.join(root, 'controller', 'controller.json'), 'utf8')).auth.counter >= 2);

    const revoked = await reloaded.revoke({ names: ['laptop'] });
    assert.equal(revoked.version, 3);
    const { roster } = await verifyChain(reloaded.chain());
    assert.deepEqual(roster.nodes.map(n => n.name), ['desk']);
    assert.equal(roster.revoked[0].id, joinedLaptop.roster.nodes[1].nodeId);
    // A revoked identity cannot be added back.
    await assert.rejects(reloaded.addNodes({ links: [laptop.link] }), /revoked/);

    // Renaming keeps the machine's id and keys; the new name is a new signed roster version.
    const deskId = roster.nodes[0].nodeId;
    await assert.rejects(reloaded.renameNode({ node: 'desk', name: 'bad name' }), /letters, digits/);
    await assert.rejects(reloaded.renameNode({ node: 'desk', name: 'desk-soft' }), /already uses the name/);
    await assert.rejects(reloaded.renameNode({ node: 'nobody', name: 'x' }), /not a machine/);
    const renamed = await relayCommand(['relay', 'controller', 'rename', '--node', deskId, '--name', 'studio-pc'], { directory: root, protector: plainProtector });
    assert.equal(renamed.version, 4);
    const after = (await verifyChain(reloaded.chain())).roster;
    assert.deepEqual(after.nodes.map(n => [n.nodeId, n.name]), [[deskId, 'studio-pc']]);

    // Every machine may hold a controller: desk creates its own from its node config and prints a
    // public join code; the first controller adds it; desk syncs and can then sign rosters too.
    const deskDir = path.join(root, 'desk');
    const joined = await relayCommand(['relay', 'controller', 'join', '--name', 'studio-soft'], { directory: deskDir, protector: plainProtector });
    assert.equal(joined.meshId, created.meshId);
    assert.ok(!JSON.stringify(joined).includes('pkcs8') && !JSON.stringify(joined).includes('secret'));
    await assert.rejects(relayCommand(['relay', 'controller', 'sync'], { directory: deskDir, protector: plainProtector }), 'not in the roster yet');
    await assert.rejects(reloaded.addController({ code: 'bm90LWEtY29kZQ' }), /not a controller join code/);
    assert.equal((await reloaded.addController({ code: joined.joinCode })).version, 5);
    await assert.rejects(reloaded.addController({ code: joined.joinCode }), /already a controller/);
    const synced = await relayCommand(['relay', 'controller', 'sync'], { directory: deskDir, protector: plainProtector });
    assert.deepEqual([synced.version, synced.fetched, synced.controllers.map(c => c.name)], [5, 5, ['desk-soft', 'studio-soft']]);
    // Either controller signs the next version on top of the other's, fetching what it missed first.
    assert.equal((await relayCommand(['relay', 'controller', 'rename', '--node', deskId, '--name', 'studio'], { directory: deskDir, protector: plainProtector })).version, 6);
    assert.equal((await reloaded.renameNode({ node: deskId, name: 'studio-pc' })).version, 7);
    assert.equal((await relayCommand(['relay', 'controller', 'sync'], { directory: deskDir, protector: plainProtector })).nodes[0].name, 'studio-pc');

    const status = await relayCommand(['relay', 'controller', 'status'], { directory: root, protector: plainProtector });
    assert.equal(status.version, 7); assert.equal(status.controller.kind, 'soft');
    assert.ok(!JSON.stringify(status).includes('pkcs8') && !JSON.stringify(status).includes('secret'));
    await assert.rejects(relayCommand(['relay', 'controller', 'revoke', '--node', 'desk'], { directory: root, protector: plainProtector }), e => e.code === 'CONFIRMATION_REQUIRED');
  } finally {
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('enrollment links are parsed strictly', () => {
  assert.throws(() => parseEnrollLink('https://relay.example.net/'), e => e.code === 'BAD_LINK');
  assert.throws(() => parseEnrollLink('https://relay.example.net/#enroll=bm90LWpzb24'), e => e.code === 'BAD_LINK');
});
