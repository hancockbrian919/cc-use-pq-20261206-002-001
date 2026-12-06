import { createPublicKey } from 'node:crypto';
import { cmp, decode, different, digest, enumOf, insist, integer, list, shape, slug, when } from './value.js';

const ROLES = ['writer', 'reviewer', 'player', 'operator'];
const MAX_DURATION = 4 * 60 * 60 * 1000;

function signer(value) {
  const bytes = decode(value, 44, 'public key');
  let publicKey;
  try {
    publicKey = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
  } catch {
    insist(false, 'public-key', 'Invalid public key');
  }
  insist(publicKey.asymmetricKeyType === 'ed25519' &&
    publicKey.export({ type: 'spki', format: 'der' }).equals(bytes), 'public-key', 'Expected Ed25519 key');
  return publicKey;
}

function room(raw) {
  shape(raw, ['id', 'durationMs', 'retention'], 'room');
  return {
    id: slug(raw.id, 'room'),
    durationMs: integer(raw.durationMs, 1000, MAX_DURATION, 'programme duration'),
    retention: integer(raw.retention, 1, 128, 'playback event retention'),
  };
}

function grant(raw, rooms) {
  shape(raw, ['room', 'role', 'from', 'until'], 'grant');
  const record = {
    room: slug(raw.room, 'room'), role: enumOf(raw.role, ROLES, 'role'),
    from: when(raw.from, 'grant start'), until: when(raw.until, 'grant end'),
  };
  insist(rooms.has(record.room) && record.from < record.until, 'grant', 'Grant scope or time is invalid');
  return record;
}

function unorderedGrants(raw, rooms) {
  const grants = different(list(raw, 1, 64, 'grants').map(item => grant(item, rooms)),
    entry => entry.room + '/' + entry.role, 'grants');
  return grants.sort((a, b) => cmp(a.room, b.room) || cmp(a.role, b.role));
}

function principal(raw, rooms) {
  shape(raw, ['id', 'name', 'key', 'grants'], 'principal');
  const publicKey = signer(raw.key);
  const record = {
    id: slug(raw.id, 'principal'), name: slug(raw.name, 'account owner'),
    key: raw.key, grants: unorderedGrants(raw.grants, rooms),
  };
  return { record, publicKey };
}

export function directory(raw) {
  shape(raw, ['version', 'service', 'rooms', 'principals'], 'programme directory');
  enumOf(raw.version, [1], 'directory version');
  const rooms = different(list(raw.rooms, 1, 24, 'rooms').map(room), value => value.id, 'rooms');
  rooms.sort((a, b) => cmp(a.id, b.id));
  const roomIndex = new Map(rooms.map(value => [value.id, value]));
  const identities = different(list(raw.principals, 2, 128, 'principals').map(value => principal(value, roomIndex)),
    value => value.record.id, 'principal identifiers');
  different(identities, value => value.record.key, 'principal keys');
  identities.sort((a, b) => cmp(a.record.id, b.record.id));
  const principals = new Map(identities.map(value => [value.record.id, value]));
  const document = {
    version: 1, service: slug(raw.service, 'service'), rooms, principals: identities.map(value => value.record),
  };
  const roles = new Map(rooms.map(value => [value.id, new Set()]));
  for (const value of identities) {
    for (const item of value.record.grants) roles.get(item.room).add(item.role);
  }
  for (const available of roles.values()) {
    insist(ROLES.every(role => available.has(role)), 'room-roles', 'Each room needs all programme roles');
  }
  return { document, digest: digest(document), rooms: roomIndex, principals };
}

export function permit(identity, room, role, issuedAt, now) {
  const grant = identity.record.grants.find(item => item.room === room && item.role === role);
  insist(grant && issuedAt >= grant.from && now >= grant.from && issuedAt < grant.until && now < grant.until,
    'forbidden', 'The operation is outside the principal grant', 403);
  return grant;
}
