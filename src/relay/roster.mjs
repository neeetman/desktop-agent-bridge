// Rosters (docs/multi-node-relay.md §4.3, §5): the only source of mesh membership.
// A signed roster is {roster, sig:{controllerId, webauthn}}; webauthn.challenge = sha256(roster).
import { b64u, fromB64u, sha256, sha256B64u, hmacSha256, equalBytes, fail, isObject, requireString, requireInt } from './encoding.mjs';
import { validateNode, validateController } from './keys.mjs';
import { verifyAssertion } from './webauthn.mjs';
import { LIMITS } from './envelope.mjs';

export const ROSTER_TYPE = 'dab.roster/1';
export const DEFAULT_POLICY = Object.freeze({ approvalTtlMs: 10 * 60 * 1000, envelopeTtlMs: LIMITS.maxTtlMs });
const MAX_APPROVAL_TTL_MS = 60 * 60 * 1000;

export const rosterHash = roster => sha256B64u(roster);
export const rosterChallenge = roster => sha256(roster);
// The mesh is named after its genesis roster.
export const meshIdOf = genesis => rosterHash(genesis);

export async function validateRoster(roster) {
  if (!isObject(roster) || roster.type !== ROSTER_TYPE) fail('BAD_ROSTER', `roster.type must be ${ROSTER_TYPE}`);
  requireInt(roster.version, 'version');
  const genesis = roster.version === 1;
  if (roster.version < 1) fail('BAD_ROSTER', 'version starts at 1');
  if (genesis ? roster.prev !== null || roster.meshId !== null : typeof roster.prev !== 'string' || typeof roster.meshId !== 'string')
    fail('BAD_ROSTER', 'genesis has prev=null and meshId=null; later versions carry both');
  if (Number.isNaN(Date.parse(requireString(roster.issuedAt, 'issuedAt', { max: 40 })))) fail('BAD_ROSTER', 'issuedAt must be an ISO date');
  if (!Array.isArray(roster.nodes) || !Array.isArray(roster.controllers) || !Array.isArray(roster.revoked)) fail('BAD_ROSTER', 'nodes, controllers and revoked must be arrays');
  const ids = new Set(), names = new Set();
  const unique = (id, name) => {
    if (ids.has(id)) fail('BAD_ROSTER', `duplicate member ${id}`);
    if (names.has(name)) fail('BAD_ROSTER', `duplicate member name ${name}`);
    ids.add(id); names.add(name);
  };
  for (const node of roster.nodes) { await validateNode(node); unique(node.nodeId, node.name); }
  for (const controller of roster.controllers) { await validateController(controller); unique(controller.controllerId, controller.name); }
  if (!roster.controllers.length) fail('NO_CONTROLLER', 'a roster must keep at least one controller');
  for (const entry of roster.revoked) {
    if (!isObject(entry) || typeof entry.id !== 'string' || typeof entry.at !== 'string') fail('BAD_ROSTER', 'revoked entries need id and at');
    if (ids.has(entry.id)) fail('BAD_ROSTER', `revoked member ${entry.id} is still listed`);
  }
  const policy = roster.policy;
  if (!isObject(policy)) fail('BAD_ROSTER', 'policy is required');
  if (!Number.isSafeInteger(policy.approvalTtlMs) || policy.approvalTtlMs <= 0 || policy.approvalTtlMs > MAX_APPROVAL_TTL_MS) fail('BAD_ROSTER', 'policy.approvalTtlMs is out of range');
  if (!Number.isSafeInteger(policy.envelopeTtlMs) || policy.envelopeTtlMs <= 0 || policy.envelopeTtlMs > LIMITS.maxTtlMs) fail('BAD_ROSTER', 'policy.envelopeTtlMs is out of range');
  return roster;
}

export function member(roster, id) {
  return roster.nodes.find(node => node.nodeId === id) ?? roster.controllers.find(controller => controller.controllerId === id) ?? null;
}
// Nodes may be addressed by nodeId or by their unique name.
export function resolveNode(roster, nameOrId) {
  return roster.nodes.find(node => node.nodeId === nameOrId || node.name === nameOrId) ?? null;
}
export const isRevoked = (roster, id) => roster.revoked.some(entry => entry.id === id);

// signCounts: {[controllerId]: number}, updated in place when a signature verifies.
async function verifyRosterSignature(signed, signerRoster, signCounts) {
  if (!isObject(signed?.sig)) fail('BAD_ROSTER', 'signed roster needs sig');
  const controller = signerRoster.controllers.find(entry => entry.controllerId === signed.sig.controllerId);
  if (!controller) fail('UNAUTHORIZED_SIGNER', `${signed.sig.controllerId} is not a controller of the signing roster`);
  const { signCount } = await verifyAssertion({
    assertion: signed.sig.webauthn, passkey: controller.passkey,
    challenge: await rosterChallenge(signed.roster), lastSignCount: signCounts[controller.controllerId] ?? 0,
  });
  signCounts[controller.controllerId] = signCount;
}

// Genesis is signed by a controller it lists itself; trust comes from the
// enrollment MAC (enrollmentMac) the first node checks separately.
export async function verifyGenesis(signed, { signCounts = {} } = {}) {
  await validateRoster(signed.roster);
  if (signed.roster.version !== 1) fail('BAD_ROSTER', 'genesis must be version 1');
  await verifyRosterSignature(signed, signed.roster, signCounts);
  return { meshId: await meshIdOf(signed.roster), roster: signed.roster };
}

// §4.3: exactly current.version + 1, chained by prev, signed by a current controller.
export async function verifyUpdate(current, signed, { meshId, signCounts = {} }) {
  await validateRoster(signed.roster);
  const next = signed.roster;
  if (next.version !== current.version + 1) fail('ROSTER_GAP', `expected roster version ${current.version + 1}, got ${next.version}`);
  if (next.prev !== await rosterHash(current)) fail('ROSTER_FORK', 'roster.prev does not match the current roster');
  if (next.meshId !== meshId) fail('WRONG_MESH', 'roster belongs to another mesh');
  await verifyRosterSignature(signed, current, signCounts);
  return next;
}

// The next version's draft: same members and policy, chained to current.
export async function draftNext(current, meshId, issuedAt = new Date().toISOString()) {
  return { ...structuredClone(current), meshId, version: current.version + 1, prev: await rosterHash(current), issuedAt };
}
// The roster version in which a member first appeared (for command rosterVersion checks, §11.3).
export function addedAt(chain, id) {
  const signed = chain.find(entry => member(entry.roster, id));
  return signed ? signed.roster.version : null;
}

// Verifies a whole chain from genesis; returns {meshId, roster} for the newest version.
export async function verifyChain(chain, { signCounts = {} } = {}) {
  if (!Array.isArray(chain) || !chain.length) fail('BAD_ROSTER', 'roster chain is empty');
  let { meshId, roster } = await verifyGenesis(chain[0], { signCounts });
  for (const signed of chain.slice(1)) roster = await verifyUpdate(roster, signed, { meshId, signCounts });
  return { meshId, roster };
}

// §5.1: binds a roster to the one-time code shown in the joining node's QR code.
export const enrollmentMac = async (enrollCode, roster) => b64u(await hmacSha256(enrollCode, await sha256(roster)));

export async function checkEnrollment(roster, { node, enrollCode, mac }) {
  if (!equalBytes(fromB64u(mac, 'mac'), fromB64u(await enrollmentMac(enrollCode, roster), 'mac'))) fail('ENROLLMENT_MAC', 'roster is not bound to this enrollment code');
  const listed = roster.nodes.find(entry => entry.nodeId === node.nodeId);
  if (!listed || listed.signPub !== node.signPub || listed.boxPub !== node.boxPub) fail('ENROLLMENT_KEYS', 'roster does not list this node with its own keys');
  return roster;
}
