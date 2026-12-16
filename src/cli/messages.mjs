// Owner-only message deletion through the local peer router. Previews by default;
// --apply archives the removed records under <root>/archive before deleting them.
// The router token is read from the router's connection file and never printed.
import fs from 'node:fs';
import path from 'node:path';
import {compatError} from '../compat/compatibility.mjs';

const option = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

export async function routerPost(routerDirectory, route, body, {fetchFn = fetch, timeoutMs = 30000} = {}) {
  const connection = JSON.parse(fs.readFileSync(path.join(routerDirectory, 'connection.json'), 'utf8'));
  const base = new URL(connection.baseUrl);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1') throw compatError('INVALID_ENDPOINT', 'Router endpoint must be local');
  const response = await fetchFn(new URL(route, base), {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: {Authorization: 'Bearer ' + connection.token, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error ?? `Router returned HTTP ${response.status}`), {code: data.code ?? 'ROUTER_ERROR', status: response.status});
  return data;
}

export function parseThread(value) {
  const match = /^(codex|claude|deepseek|antigravity):(.+)$/.exec(value ?? '');
  if (!match) throw compatError('INVALID_ARGUMENT', '--thread must be <app>:<threadId>, for example codex:01a2...', {status: 400});
  return {app: match[1], threadId: match[2]};
}

// A compact view: totals by status and skip reason, and every ID so a delete can be reviewed.
export function summarize(result) {
  const count = (rows, key) => rows.reduce((totals, row) => ({...totals, [key(row)]: (totals[key(row)] ?? 0) + 1}), {});
  return {
    apply: result.apply,
    deletable: result.deletable.length,
    deletableByStatus: count(result.deletable, row => `${row.kind}/${row.status}`),
    skipped: result.skipped.length,
    skippedByReason: count(result.skipped, row => row.reason.replace(/ [0-9a-f-]{36} /, ' ')),
    deleted: result.deleted,
    archive: result.archive,
    messageIds: result.deletable.map(row => row.id),
    ...(result.apply ? {} : {next: result.deletable.length ? 'Review the IDs, then rerun with --apply to archive and delete them.' : 'Nothing to delete.'}),
  };
}

export async function messagesCommand(args, {routerDirectory, post = routerPost} = {}) {
  const common = {apply: args.includes('--apply'), includeUnacknowledged: args.includes('--include-unacknowledged'),
    ...(option(args, '--reason') !== undefined ? {reason: option(args, '--reason')} : {})};
  let body;
  if (args[1] === 'delete') {
    const rest = args.slice(2);
    const ids = rest.filter((arg, index) => !arg.startsWith('--') && rest[index - 1] !== '--reason');
    if (!ids.length) throw compatError('INVALID_ARGUMENT', 'messages delete requires one or more message IDs', {status: 400});
    body = {...common, messageIds: ids};
  } else if (args[1] === 'prune') {
    const days = Number(option(args, '--older-than-days'));
    if (!Number.isFinite(days) || days < 1) throw compatError('INVALID_ARGUMENT', 'messages prune requires --older-than-days <n> (at least 1)', {status: 400});
    body = {...common, olderThanDays: days, ...(option(args, '--thread') ? {thread: parseThread(option(args, '--thread'))} : {})};
  } else throw compatError('INVALID_ARGUMENT', 'Use messages delete <id...> or messages prune --older-than-days <n>', {status: 400});
  return summarize(await post(routerDirectory, '/v1/admin/delete-messages', body));
}
