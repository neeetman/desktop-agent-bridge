// Enrollment links (docs/multi-node-relay.md §13.1): <relayOrigin>/#enroll=<b64u canonical JSON>.
import { b64u, fromB64u, fromUtf8, canonical, ProtocolError } from './encoding.mjs';

export const enrollmentLink = (relayOrigin, node, code, relayUrl) =>
  `${relayOrigin}/#enroll=${b64u(new TextEncoder().encode(canonical({ v: 1, relayUrl, nodeId: node.nodeId, name: node.name, signPub: node.signPub, boxPub: node.boxPub, code: b64u(code) })))}`;

export function parseEnrollLink(link) {
  const encoded = String(link).split('#enroll=')[1];
  if (!encoded) throw new ProtocolError('BAD_LINK', 'not an enrollment link (missing #enroll=)');
  let payload;
  try { payload = JSON.parse(fromUtf8(fromB64u(encoded, 'enroll'))); } catch { throw new ProtocolError('BAD_LINK', 'enrollment link payload is not valid'); }
  if (payload.v !== 1 || typeof payload.code !== 'string') throw new ProtocolError('BAD_LINK', 'unsupported enrollment link');
  return payload;
}
