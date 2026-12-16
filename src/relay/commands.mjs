// Controller commands and human authorization (docs/multi-node-relay.md §11).
import { sha256, sha256B64u, fromB64u, fail, isObject, requireString, requireInt } from './encoding.mjs';
import { verifyAssertion } from './webauthn.mjs';
import { LIMITS } from './envelope.mjs';

// 'device': the controller's relay login is enough (read-only).
// 'passkey': a user-verified WebAuthn assertion bound to this exact command.
export const ACTIONS = Object.freeze({
  'query': 'device',
  'decision.answer': 'passkey',
  'task.approve': 'passkey',
  'task.reject': 'passkey',
  'message.send': 'passkey',
  'message.resend': 'passkey',
  'message.archive': 'passkey',
  'message.delete': 'passkey',
  'thread.protect': 'passkey',
  'thread.unprotect': 'passkey',
  'exposure.update': 'passkey',
  'link.pause': 'passkey',
  'link.resume': 'passkey',
});
// Never accepted remotely, whoever signs them.
export const LOCAL_ONLY = Object.freeze(['permission.approve', 'execution.set', 'delegation.create']);

export async function commandChallenge(command) {
  return sha256({
    purpose: 'dab.command/1', meshId: command.meshId, controllerId: command.from?.controller,
    action: command.action, target: command.target, paramsSha256: await sha256B64u(command.params ?? {}),
    nonce: command.nonce, issuedAt: command.issuedAt, expiresAt: command.expiresAt, rosterVersion: command.rosterVersion,
  });
}

// state: {seen(nonce): boolean, remember(nonce, expiresAt), signCounts: {}, addedAt(controllerId): rosterVersion}
// Returns the command when authorized; throws ProtocolError otherwise. Business rules (§11.3 step 6) stay with the caller.
export async function verifyCommand(command, { roster, meshId, nodeId, state, now = Date.now() }) {
  if (!isObject(command) || command.kind !== 'command') fail('BAD_COMMAND', 'not a command');
  requireString(command.id, 'id', { max: 256 });
  const action = requireString(command.action, 'action', { max: 64 });
  if (LOCAL_ONLY.includes(action)) fail('LOCAL_ONLY', `${action} can only be done on the machine itself`);
  const level = ACTIONS[action];
  if (!level) fail('UNKNOWN_ACTION', `unknown action ${action}`);
  if (command.meshId !== meshId) fail('WRONG_MESH', 'command belongs to another mesh');
  if (command.target?.node !== nodeId) fail('WRONG_TARGET', 'command targets another node');
  const controllerId = command.from?.controller;
  const controller = roster.controllers.find(entry => entry.controllerId === controllerId);
  if (!controller) fail('UNAUTHORIZED_SIGNER', `${controllerId} is not an active controller`);
  if (level === 'device') return command;

  requireInt(command.rosterVersion, 'rosterVersion'); requireInt(command.issuedAt, 'issuedAt'); requireInt(command.expiresAt, 'expiresAt');
  if (command.rosterVersion > roster.version) fail('ROSTER_BEHIND', 'command was made against a newer roster; sync first');
  if (command.rosterVersion < (state.addedAt?.(controllerId) ?? 1)) fail('UNAUTHORIZED_SIGNER', 'command predates the controller joining the mesh');
  if (fromB64u(requireString(command.nonce, 'nonce'), 'nonce').length < 16) fail('BAD_COMMAND', 'nonce must be at least 16 bytes');
  if (command.expiresAt <= command.issuedAt || command.expiresAt - command.issuedAt > roster.policy.approvalTtlMs) fail('BAD_TTL', 'approval lifetime exceeds policy.approvalTtlMs');
  if (now < command.issuedAt - LIMITS.skewMs) fail('CLOCK_SKEW', 'command was issued in the future');
  if (now > command.expiresAt) fail('EXPIRED', 'approval has expired');
  if (state.seen(command.nonce)) fail('REPLAYED', 'approval nonce was already used');
  const { signCount } = await verifyAssertion({
    assertion: command.auth, passkey: controller.passkey,
    challenge: await commandChallenge(command), lastSignCount: state.signCounts[controllerId] ?? 0,
  });
  state.signCounts[controllerId] = signCount;
  state.remember(command.nonce, command.expiresAt);
  return command;
}
