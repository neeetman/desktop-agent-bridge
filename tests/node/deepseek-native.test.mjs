import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { apply } from '../../src/adapters/deepseek/deepseek-plugin.mjs';
import { DeepSeekNative, DeepSeekTools, deepseekTurns, deepseekSelection } from '../../src/adapters/deepseek/deepseek-native.mjs';

test('native Host plugin activates, authorizes calls, binds each tool to the runtime Agent, and disposes the listener', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deepseek-plugin-'));
  const definitions = [], disposers = [];
  const services = { sessionController: { list: () => ({items:[{sessionId:'d1'}]}) }, workspaceRegistry: {}, agents: {}, tools: { register: value => definitions.push(value) } };
  const ctx = { ...services, get: key => services[key], effect: init => disposers.push(init()), on: () => {} };
  try {
    await apply(ctx, { directory, port: 0 });
    const connectionFile = path.join(directory, 'runtime/deepseek-native/connection.json');
    const native = new DeepSeekNative(connectionFile);
    assert.deepEqual(await native.request('list'), {items:[{sessionId:'d1'}]});
    const c = JSON.parse(fs.readFileSync(connectionFile));
    assert.equal((await fetch(c.baseUrl+'/health')).status, 401);
    const self = definitions.find(t => t.name.endsWith('__bridge_self'));
    const result = await self.execute({}, {agent:{session:{id:'d1'}}});
    assert.equal(JSON.parse(result.content[0].text).threadId, 'd1');
    assert.equal(JSON.parse(result.content[0].text).app, 'deepseek');
    await assert.rejects(self.execute({fromThreadId:'another'}, {agent:{session:{id:'d1'}}}), /disagrees/);
    await assert.rejects(self.execute({}, {}), /Agent is required/);
    disposers.splice(0).forEach(dispose=>dispose());
    await assert.rejects(native.request('list'));
  } finally { disposers.forEach(dispose=>dispose()); fs.rmSync(directory, {recursive:true,force:true}); }
});

test('durable DeepSeek turn boundaries preserve final replies and failures', () => {
  const events = [
    {type:'turn/start',data:{turn:1}},
    {type:'assistant/message',seq:3,data:{message:{content:[{type:'text',text:'working'}]}}},
    {type:'assistant/message',seq:6,data:{message:{content:[{type:'text',text:'ACK'}]}}},
    {type:'turn/end',data:{turn:1,reason:{kind:'completed'}}},
    {type:'turn/start',data:{turn:2}},
    {type:'turn/end',data:{turn:2,reason:{kind:'error',error:{message:'bad request'}}}},
  ];
  const turns = deepseekTurns(events);
  assert.equal(turns[0].status,'completed'); assert.equal(turns[0].items[0].phase,'commentary'); assert.equal(turns[0].items[1].phase,'final_answer');
  assert.equal(turns[1].status,'failed'); assert.equal(turns[1].error.message,'bad request');
});

test('DeepSeek maps none to native off and rejects unsupported models/efforts before session creation', async () => {
  const catalog={default:{model:'flash'},groups:[{id:'deepseek',models:[{id:'flash',reasoning:{efforts:[{id:'off'},{id:'low'},{id:'high'},{id:'max'}]}}]}]};
  assert.deepEqual(deepseekSelection(catalog,'flash','none'),{provider:'deepseek',model:'flash',reasoningEffort:'off'});
  const tools=new DeepSeekTools(),calls=[];
  tools.native.request=async method=>{calls.push(method);if(method==='models')return catalog;throw Error('Unexpected mutation');};
  await assert.rejects(tools.call('create_thread',{target:{type:'project',projectId:'p'},model:'flash',thinking:'medium'}),/supports reasoning efforts/);
  await assert.rejects(tools.call('create_thread',{target:{type:'project',projectId:'p'},model:'retired'}),/Unknown DeepSeek model/);
  assert.deepEqual(calls,['models','models']);
});
test('a cwd becomes the DeepSeek workspace for that folder before the chat is created', async () => {
  const tools = new DeepSeekTools(path.join(os.tmpdir(), 'no-connection.json')), requests = [];
  tools.native = { request: async (method, args) => { requests.push([method, args]); return { created: false, workspace: { id: 'ws-7', path: args.path } }; } };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deepseek-cwd-'));
  try {
    const execution = await tools.prepareExecution({ cwd: folder, target: { type: 'projectless' } });
    assert.deepEqual(requests, [['createWorkspace', { path: path.resolve(folder) }]]);
    assert.deepEqual(execution.target, { type: 'project', projectId: 'ws-7', environment: { type: 'local' } });
    assert.equal(execution.cwd, undefined);
    await assert.rejects(tools.prepareExecution({ cwd: path.join(folder, 'missing'), target: { type: 'projectless' } }), e => e.code === 'CWD_NOT_FOUND');
    await assert.rejects(tools.prepareExecution({ cwd: folder, target: { type: 'project', projectId: 'x' } }), /not both/);
    assert.equal(requests.length, 1);
    const kept = { target: { type: 'projectless' } };
    assert.equal(await tools.prepareExecution(kept, { threadId: 'existing' }), kept);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

const MODEL = 'deepseek-v4.1-flash-1214-uncensored-thinking';
const harnessCatalog = () => ({ default: { provider: 'deepseek-account', model: 'deepseek-v4-flash' }, routableProviders: ['deepseek-account', 'deepseek'], failures: [],
  groups: [{ id: 'deepseek-account', name: 'Account', models: [{ id: 'deepseek-v4-flash', name: 'Flash' }] },
    { id: 'deepseek', name: 'DeepSeek', models: [{ id: MODEL, name: 'Flash uncensored', reasoning: { efforts: [{ id: 'off' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' } }] }] });
// A Host plugin activation over mocked services; sessionController and modelController stand in for one Harness release.
async function activate(sessionController, modelController) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deepseek-models-'));
  const disposers = [];
  const services = { sessionController, workspaceRegistry: { list: () => [{ id: 'w1', title: 'W', path: directory, sessionIds: ['s1'] }] }, agents: { get: () => undefined }, tools: { register: () => {} }, ...(modelController ? { modelController } : {}) };
  const ctx = { ...services, get: key => services[key], effect: init => disposers.push(init()), on: () => {} };
  await apply(ctx, { directory, port: 0 });
  const close = () => { disposers.splice(0).forEach(dispose => dispose()); fs.rmSync(directory, { recursive: true, force: true }); };
  return { tools: new DeepSeekTools(path.join(directory, 'runtime/deepseek-native/connection.json')), scope: JSON.parse(fs.readFileSync(path.join(directory, 'runtime/deepseek-native/scope.json'))), close };
}
// Harness 0.3.0 session surface: no modelCatalog and no inspect; history comes from events/state.
function newHarnessSession(calls) {
  return {
    list: async () => ({ items: [{ sessionId: 's1', cwd: 'D:/w' }] }),
    projections: async () => ({ values: {} }),
    events: async () => ({ records: [], hasMore: false }),
    state: async () => ({ running: false }),
    create: async args => { calls.push(['create', args]); return { sessionId: 's1' }; },
    rename: async args => { calls.push(['rename', args]); return {}; },
    selectModel: async args => { calls.push(['selectModel', args]); return { selected: { provider: args.provider, model: args.model, ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}) } }; },
    prompt: async args => { calls.push(['prompt', args]); return {}; },
  };
}

test('create_thread with a named model reaches the Harness 0.3.0 catalog through modelController', async () => {
  const calls = [];
  const { tools, scope, close } = await activate(newHarnessSession(calls), { catalog: async () => harnessCatalog() });
  try {
    assert.equal(scope.modelController, true);
    assert.deepEqual(await tools.call('create_thread', { target: { type: 'project', projectId: 'w1' }, model: MODEL, thinking: 'max', prompt: 'reverse it' }), { threadId: 's1', hostId: 'local' });
    assert.deepEqual(calls.map(([name]) => name), ['create', 'selectModel', 'prompt']);
    assert.deepEqual(calls[1][1], { sessionId: 's1', provider: 'deepseek', model: MODEL, reasoningEffort: 'max' });
    const listed = await tools.listModels();
    assert.deepEqual(listed.models.find(item => item.id === MODEL), { id: MODEL, name: 'Flash uncensored', provider: 'deepseek', efforts: ['none', 'high', 'max'], defaultEffort: 'high' });
    assert.equal(listed.default.model, 'deepseek-v4-flash');
  } finally { close(); }
});

test('older Harness keeps using sessionController.modelCatalog even when modelController exists', async () => {
  const calls = [];
  const session = { ...newHarnessSession(calls), modelCatalog: async () => harnessCatalog() };
  const { tools, close } = await activate(session, { catalog: async () => { throw new Error('new catalog must not be read'); } });
  try {
    await tools.call('create_thread', { target: { type: 'project', projectId: 'w1' }, model: MODEL, prompt: 'go' });
    assert.deepEqual(calls[1], ['selectModel', { sessionId: 's1', provider: 'deepseek', model: MODEL }]);
  } finally { close(); }
});

test('a Harness without any model catalog refuses a named model before creating a session', async () => {
  const calls = [];
  const { tools, close } = await activate(newHarnessSession(calls));
  try {
    await assert.rejects(tools.call('create_thread', { target: { type: 'project', projectId: 'w1' }, model: MODEL, prompt: 'go' }),
      error => error.code === 'MODEL_CATALOG_UNSUPPORTED' && error.status === 501 && error.dispatchNotStarted === true && /model selection is unsupported/.test(error.message));
    await assert.rejects(tools.listModels(), { code: 'MODEL_CATALOG_UNSUPPORTED' });
    assert.deepEqual(calls, []);
    // Without a model or thinking request no catalog is needed, so creation still works.
    await tools.call('create_thread', { target: { type: 'project', projectId: 'w1' }, prompt: 'go' });
    assert.deepEqual(calls.map(([name]) => name), ['create', 'prompt']);
  } finally { close(); }
});

test('a model the catalog does not list is refused, naming providers that failed to list', async () => {
  const calls = [];
  const catalog = { ...harnessCatalog(), groups: [], failures: [{ id: 'deepseek', name: 'DeepSeek', message: 'API key missing' }] };
  const { tools, close } = await activate(newHarnessSession(calls), { catalog: async () => catalog });
  try {
    await assert.rejects(tools.call('create_thread', { target: { type: 'project', projectId: 'w1' }, model: MODEL, prompt: 'go' }),
      error => error.status === 400 && error.message.includes(MODEL) && error.message.includes('deepseek: API key missing'));
    assert.deepEqual(calls, []);
  } finally { close(); }
});
