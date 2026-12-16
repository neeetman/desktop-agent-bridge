import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {messagesCommand, routerPost, parseThread} from '../../src/cli/messages.mjs';

const routerResult = (overrides = {}) => ({apply: false, deleted: 0, archive: null, skipped: [{id: 'b', reason: 'job is unknown'}],
  deletable: [{id: 'a', kind: 'message', status: 'consumed'}], ...overrides});

test('messages delete previews by default and passes only the selected IDs', async () => {
  const calls = [];
  const post = async (directory, route, body) => { calls.push({directory, route, body}); return routerResult(); };
  const result = await messagesCommand(['messages', 'delete', 'a', 'b', '--reason', 'old noise'], {routerDirectory: 'R', post});
  assert.deepEqual(calls, [{directory: 'R', route: '/v1/admin/delete-messages', body: {apply: false, includeUnacknowledged: false, reason: 'old noise', messageIds: ['a', 'b']}}]);
  assert.equal(result.deletable, 1); assert.deepEqual(result.messageIds, ['a']);
  assert.deepEqual(result.skippedByReason, {'job is unknown': 1}); assert.match(result.next, /--apply/);
});

test('messages prune needs an age, accepts one chat and applies only with --apply', async () => {
  let body;
  const post = async (_directory, _route, value) => { body = value; return routerResult({apply: true, deleted: 1, archive: 'X'}); };
  await assert.rejects(messagesCommand(['messages', 'prune'], {post}), /--older-than-days/);
  await assert.rejects(messagesCommand(['messages', 'prune', '--older-than-days', '0'], {post}), /at least 1/);
  await assert.rejects(messagesCommand(['messages', 'delete'], {post}), /one or more message IDs/);
  const result = await messagesCommand(['messages', 'prune', '--older-than-days', '30', '--thread', 'codex:01a2', '--include-unacknowledged', '--apply'], {post});
  assert.deepEqual(body, {apply: true, includeUnacknowledged: true, olderThanDays: 30, thread: {app: 'codex', threadId: '01a2'}});
  assert.equal(result.deleted, 1); assert.equal(result.archive, 'X'); assert.equal(result.next, undefined);
  assert.throws(() => parseThread('01a2'), /<app>:<threadId>/);
});

test('the router client uses the local connection file and surfaces router errors', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'messages-cli-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({baseUrl: 'http://127.0.0.1:43130', token: 'secret'}));
  let seen;
  const ok = await routerPost(directory, '/v1/admin/delete-messages', {olderThanDays: 30}, {fetchFn: async (url, init) => { seen = {url: String(url), init}; return new Response(JSON.stringify(routerResult())); }});
  assert.equal(seen.url, 'http://127.0.0.1:43130/v1/admin/delete-messages'); assert.equal(seen.init.headers.Authorization, 'Bearer secret');
  assert.equal(ok.deletable.length, 1);
  await assert.rejects(routerPost(directory, '/x', {}, {fetchFn: async () => new Response(JSON.stringify({error: 'Provide either messageIds or olderThanDays'}), {status: 400})}), /either messageIds/);
  fs.writeFileSync(path.join(directory, 'connection.json'), JSON.stringify({baseUrl: 'http://example.com', token: 'secret'}));
  await assert.rejects(routerPost(directory, '/x', {}, {fetchFn: async () => { throw Error('must not be called'); }}), /must be local/);
});
