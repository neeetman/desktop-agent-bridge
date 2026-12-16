// Live verification of cross-machine messaging WITHOUT replacing the running
// installation: a sidecar router (own state, ephemeral port) plus relay-link,
// delivering through the live installation's desktop adapters.
//
//   node scripts/dev/relay-sidecar.mjs init   --dir D --name N --relay wss://host:port/v1/link --origin https://host:port
//   node scripts/dev/relay-sidecar.mjs enroll --dir D                 (prints the enrollment link, waits)
//   node scripts/dev/relay-sidecar.mjs run    --dir D --live-root R   (sidecar router + link, foreground)
//   node scripts/dev/relay-sidecar.mjs send   --dir D --from-app A --from-thread T --node N --app A --thread T --text X [--message-id M]
//   node scripts/dev/relay-sidecar.mjs reply  --dir D --app A --thread T --message-id M --text X
//   node scripts/dev/relay-sidecar.mjs inbox  --dir D --app A --thread T
//   node scripts/dev/relay-sidecar.mjs read   --dir D --node N --app A --thread T [--turns K]
//   node scripts/dev/relay-sidecar.mjs message --dir D --id M
//   node scripts/dev/relay-sidecar.mjs nodes  --dir D
//   RELAY_MESH_TOKEN=... node scripts/dev/relay-sidecar.mjs controller --relay URL --link L1 --link L2
//
// `controller` is for verification meshes only: it uses an in-memory software
// passkey that is discarded on exit, so the mesh it creates can never be changed.
// Real meshes are created from the phone controller.
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { NodeStore } from '../../src/relay/node-store.mjs';
import { RelayLink, enroll, routerClient } from '../../src/relay/relay-link.mjs';
import { startRouter } from '../../src/mcp/peer-router.mjs';
import { fromB64u, fromUtf8 } from '../../src/relay/encoding.mjs';
import { enrollmentMac, DEFAULT_POLICY } from '../../src/relay/roster.mjs';
import { generateControllerDevice } from '../../src/relay/keys.mjs';
import { createAuthenticator, signRoster } from '../../tests/node/relay-fixtures.mjs';

const args = process.argv.slice(2), command = args[0];
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const options = name => args.flatMap((arg, i) => arg === name ? [args[i + 1]] : []);
const required = name => { const value = option(name); if (!value) throw new Error(`${name} is required`); return value; };
const print = value => console.log(JSON.stringify(value, null, 2));
const dir = () => path.resolve(required('--dir'));
const store = () => new NodeStore(path.join(dir(), 'relay'));
const call = () => routerClient(path.join(dir(), 'router', 'connection.json'));

const LIVE_CONNECTIONS = { codex: 'runtime/connection.json', claude: 'runtime/claude/connection.json', deepseek: 'runtime/deepseek/connection.json', antigravity: 'runtime/antigravity/connection.json' };
// Reaches the live installation's desktop adapters (tokens are read, never printed).
function liveBackend(liveRoot) {
  return async (app, route, method = 'GET', body, key, options = {}) => {
    const file = path.join(liveRoot, LIVE_CONNECTIONS[app] ?? 'invalid');
    let connection;
    try { connection = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw Object.assign(new Error(`${app} adapter is not running`), { status: 503, code: 'SERVICE_INITIALIZING', dispatchNotStarted: true }); }
    if (connection.initializing || !connection.baseUrl) throw Object.assign(new Error(`${app} adapter is initializing`), { status: 503, code: 'SERVICE_INITIALIZING', dispatchNotStarted: true });
    let response;
    try {
      response = await fetch(connection.baseUrl + route, { method, headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 65000) });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') throw Object.assign(new Error(`${app} adapter refused the connection`), { status: 503, code: 'SERVICE_INITIALIZING', dispatchNotStarted: true });
      throw error;
    }
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(typeof result.error === 'string' ? result.error : JSON.stringify(result)), { status: response.status, code: result.code, dispatchNotStarted: result.dispatchNotStarted, dispatchStage: result.dispatchStage });
    return result;
  };
}

async function controller() {
  const relayUrl = required('--relay'), token = process.env.RELAY_MESH_TOKEN;
  if (!token) throw new Error('set RELAY_MESH_TOKEN');
  const links = options('--link').map(link => JSON.parse(fromUtf8(fromB64u(link.split('#enroll=')[1]))));
  if (links.length < 1) throw new Error('pass at least one --link');
  const device = await generateControllerDevice('verify-controller');
  const authenticator = await createAuthenticator({ rpId: new URL(relayUrl.replace(/^ws/, 'http')).hostname, origin: new URL(relayUrl.replace(/^ws/, 'http')).origin });
  const entry = { ...device.public, passkey: authenticator.passkey };
  const roster = { type: 'dab.roster/1', meshId: null, version: 1, prev: null, issuedAt: new Date().toISOString(),
    nodes: links.map(({ nodeId, name, signPub, boxPub }) => ({ nodeId, name, signPub, boxPub })), controllers: [entry], revoked: [], policy: { ...DEFAULT_POLICY } };
  const signed = await signRoster(roster, { entry, authenticator });
  const socket = new WebSocket(relayUrl), frames = [];
  const next = t => new Promise((resolve, reject) => {
    const check = () => { const i = frames.findIndex(f => f.t === t || f.t === 'error'); if (i >= 0) { const f = frames.splice(i, 1)[0]; return f.t === 'error' ? reject(new Error(`${f.code}: ${f.message}`)) : resolve(f); } setTimeout(check, 50); };
    check();
  });
  socket.on('message', data => frames.push(JSON.parse(data.toString())));
  await next('challenge');
  socket.send(JSON.stringify({ t: 'genesis', token, signed }));
  const { meshId } = await next('mesh');
  for (const link of links) {
    socket.send(JSON.stringify({ t: 'enroll.offer', nodeId: link.nodeId, payload: { chain: [signed], mac: await enrollmentMac(fromB64u(link.code), roster) } }));
    await next('enroll.sent');
  }
  socket.close();
  return { meshId, nodes: roster.nodes.map(({ nodeId, name }) => ({ nodeId, name })), note: 'software controller discarded; this verification mesh cannot be modified' };
}

async function run() {
  const liveRoot = path.resolve(required('--live-root'));
  const directory = path.join(dir(), 'router');
  const running = await startRouter({ directory, port: Number(option('--port') ?? 0), backendRequest: liveBackend(liveRoot), delegationPath: path.join(dir(), 'no-delegations.json') });
  // The live router forwards native callbacks; a second forwarder would duplicate them.
  clearInterval(running.router.callbackTimer); clearInterval(running.router.healthTimer);
  running.router.remote.relayDirectory = path.join(dir(), 'relay');
  const log = entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  const link = await new RelayLink({ store: store(), router: call(), log }).start();
  log({ event: 'sidecar.ready', router: `127.0.0.1:${running.server.address().port}`, liveRoot });
  const stop = async () => { await link.stop(); await running.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

try {
  switch (command) {
    case 'init': {
      const s = store();
      s.writeConfig({ relayUrl: required('--relay'), relayOrigin: required('--origin'), meshId: s.config()?.meshId ?? null });
      print({ node: s.hasIdentity() ? s.publicIdentity() : await s.createIdentity(required('--name')) });
      break;
    }
    case 'enroll': {
      const verified = await enroll({ store: store(), onLink: link => { console.log(`ENROLL_LINK ${link}`); if (option('--link-file')) fs.writeFileSync(option('--link-file'), link); } });
      print({ enrolled: true, meshId: verified.meshId, nodes: verified.roster.nodes.map(({ nodeId, name }) => ({ nodeId, name })) });
      break;
    }
    case 'controller': print(await controller()); break;
    case 'run': await run(); break;
    case 'send': print(await call()('/v1/send', { from: { app: required('--from-app'), threadId: required('--from-thread') },
      to: { node: required('--node'), app: required('--app'), threadId: required('--thread') }, text: required('--text'), messageId: option('--message-id'), expectReply: !args.includes('--no-reply') })); break;
    case 'reply': print(await call()('/v1/reply', { from: { app: required('--app'), threadId: required('--thread') }, messageId: required('--message-id'), text: required('--text') })); break;
    case 'ack': print(await call()('/v1/ack', { from: { app: required('--app'), threadId: required('--thread') }, messageId: required('--message-id') })); break;
    case 'inbox': print(await call()('/v1/receive', { who: { app: required('--app'), threadId: required('--thread') }, summaryOnly: false })); break;
    case 'message': print(await call()('/v1/message', { id: required('--id') })); break;
    case 'nodes': print(await call()('/v1/relay/nodes', {})); break;
    case 'read': print(await call()('/v1/relay/thread', { node: required('--node'), app: required('--app'), threadId: required('--thread'), turnLimit: option('--turns') ? Number(option('--turns')) : undefined })); break;
    default: throw new Error('unknown command; see the header of this file');
  }
} catch (error) { console.error(JSON.stringify({ error: error.message, code: error.code ?? null })); process.exitCode = 1; }
