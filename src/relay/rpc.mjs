// Requests and responses between mesh members (docs/multi-node-relay.md §8.5, protocol 2).
// WebCrypto-free and Node-free, so the controller PWA shares it.
import { fail, isObject, requireString, sha256 } from './encoding.mjs';

export const METHODS = Object.freeze(['threads.list', 'thread.read', 'state.get', 'command']);
export const OUTCOMES = Object.freeze(['ok', 'error', 'unknown']);
export const RPC_LIMITS = Object.freeze({ maxWaitMs: 10 * 60 * 1000, responseGraceMs: 5 * 60 * 1000, cacheMs: 60 * 60 * 1000 });
// What each protocol 2 member announces in auth (§6.1.1).
export const NODE_FEATURES = Object.freeze(['slot', 'rpc', 'command']);
export const CONTROLLER_FEATURES = Object.freeze(['slot', 'rpc']);

const sender = inner => inner.from?.node ?? inner.from?.controller;

export function makeRequest({ id = globalThis.crypto.randomUUID(), from, to, method, params = {}, deadline }) {
  return checkRequest({ kind: 'request', id, from, to, method, params, deadline }, { now: deadline - 1 });
}

// Returns the request; throws BAD_REQUEST when malformed. A request past its deadline is reported as expired.
export function checkRequest(inner, { now = Date.now() } = {}) {
  if (!isObject(inner) || inner.kind !== 'request') fail('BAD_REQUEST', 'not a request');
  requireString(inner.id, 'id', { max: 256 });
  if (!sender(inner)) fail('BAD_REQUEST', 'request needs from.node or from.controller');
  if (!isObject(inner.to) || typeof inner.to.node !== 'string') fail('BAD_REQUEST', 'request needs to.node');
  requireString(inner.method, 'method', { max: 64 });
  if (!isObject(inner.params)) fail('BAD_REQUEST', 'params must be an object');
  if (!Number.isSafeInteger(inner.deadline)) fail('BAD_REQUEST', 'deadline must be a millisecond timestamp');
  return { ...inner, expired: now > inner.deadline };
}

export function makeResponse({ request, from, outcome, result, error, id = globalThis.crypto.randomUUID() }) {
  if (!OUTCOMES.includes(outcome)) fail('BAD_RESPONSE', `outcome must be one of ${OUTCOMES.join(', ')}`);
  const response = { kind: 'response', id, from, ref: request.id, outcome };
  if (outcome === 'ok') response.result = result ?? null;
  if (outcome !== 'ok' && error) response.error = { code: String(error.code ?? 'ERROR').slice(0, 64), message: String(error.message ?? '').slice(0, 500) };
  return response;
}

export function checkResponse(inner) {
  if (!isObject(inner) || inner.kind !== 'response') fail('BAD_RESPONSE', 'not a response');
  requireString(inner.id, 'id', { max: 256 }); requireString(inner.ref, 'ref', { max: 256 });
  if (!OUTCOMES.includes(inner.outcome)) fail('BAD_RESPONSE', 'unknown outcome');
  return inner;
}

// How long the response envelope lives (§8.5): until the deadline plus a grace period.
export const responseTtlMs = (request, now = Date.now()) => Math.max(60000, request.deadline - now + RPC_LIMITS.responseGraceMs);

// §5.3.2: the passkey assertion a controller makes to find its mesh again.
export const recoverChallenge = ({ relayOrigin, nonce }) => sha256({ purpose: 'dab.recover/1', relayOrigin, nonce });
