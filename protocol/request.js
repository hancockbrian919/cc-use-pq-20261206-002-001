import { sign, verify } from 'node:crypto';
import { decode, digest, hex, insist, shape, slug, stable, when } from './value.js';

const DOMAIN = 'tour-captions.request.v1';
export const LIFETIME = 120_000;
export const LEAD = 1000;

function boundedPayload(payload) {
  const stack = [{ value: payload, depth: 0 }];
  let visited = 0;
  while (stack.length) {
    const { value, depth } = stack.pop();
    visited += 1;
    insist(visited <= 256 && depth <= 12, 'payload-complexity', 'Request payload is too complex');
    if (value === null || typeof value !== 'object') {
      insist(['boolean', 'string', 'number'].includes(typeof value) || value === null,
        'payload-type', 'Request payload must be JSON');
      continue;
    }
    for (const element of Object.values(value)) stack.push({ value: element, depth: depth + 1 });
  }
}

function body(raw) {
  shape(raw, ['version', 'directory', 'principal', 'operation', 'room', 'action', 'issuedAt', 'payload'], 'request');
  insist(raw.version === 1, 'version', 'Unknown request version');
  boundedPayload(raw.payload);
  return {
    version: 1, directory: hex(raw.directory, 'directory digest'),
    principal: slug(raw.principal, 'principal'), operation: slug(raw.operation, 'operation'),
    room: slug(raw.room, 'room'), action: slug(raw.action, 'request action'),
    issuedAt: when(raw.issuedAt, 'issue time'), payload: raw.payload,
  };
}

function signingBytes(document) {
  return Buffer.from(stable([DOMAIN, document]));
}

export function signRequest(raw, key) {
  insist(key?.type === 'private' && key.asymmetricKeyType === 'ed25519', 'key', 'An Ed25519 private key is required');
  const document = body(raw);
  return { document, signature: sign(null, signingBytes(document), key).toString('base64url') };
}

export function authenticate(raw, trust, action, now) {
  shape(raw, ['document', 'signature'], 'signed request');
  const document = body(raw.document);
  insist(document.directory === trust.digest && document.action === action,
    'binding', 'Request does not identify this service and action', 401);
  const identity = trust.principals.get(document.principal);
  insist(identity, 'principal', 'Unknown request principal', 401);
  const signature = decode(raw.signature, 64, 'signature');
  insist(verify(null, signingBytes(document), identity.publicKey, signature),
    'signature', 'Request signature is invalid', 401);
  when(now, 'server time');
  insist(document.issuedAt <= now + LEAD && now - document.issuedAt <= LIFETIME,
    'request-time', 'The request is outside its admissible time window', 401);
  const room = trust.rooms.get(document.room);
  insist(room, 'room', 'Unknown programme room', 404);
  const fingerprint = digest(['tour-captions.operation.v1', document.directory, document.principal,
    document.operation, document.room, document.action, document.payload]);
  return { document, fingerprint, identity, room };
}
