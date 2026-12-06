import { permit } from '../protocol/directory.js';
import { insist, json, shape, slug, stable } from '../protocol/value.js';
import { activePrincipal } from '../programme/access.js';

export function operationAt(q, principal, operation) {
  return q.get('SELECT * FROM operations WHERE principal=? AND operation=?', principal, operation);
}

export function verifiedReceipt(q, record) {
  const proof = q.get(`SELECT details,digest,occurred FROM audit WHERE room=? AND actor=?
    AND event='operation' AND reference=?`, record.room, record.principal, record.operation);
  const saved = proof && json(proof.details, 'operation audit');
  insist(saved?.fingerprint === record.fingerprint && saved.action === record.action &&
    stable(saved.result) === record.result && proof.occurred === record.occurred,
  'operation-integrity', 'Saved result is not consistent with the operation ledger', 500);
  return {
    principal: record.principal,
    operation: record.operation,
    room: record.room,
    action: record.action,
    at: record.occurred,
    fingerprint: record.fingerprint,
    journal: proof.digest,
    result: saved.result,
  };
}

export function lookupReceipt(q, request, now, operationRole) {
  const { document, identity, room } = request;
  shape(document.payload, ['original'], 'receipt query');
  const original = slug(document.payload.original, 'original operation');
  // First establish that the caller still has permission to perform stateful
  // work in this room. Absence and previously recorded results are private.
  const available = identity.record.grants.filter(grant => grant.room === room.id &&
    grant.role !== 'player' && grant.from <= document.issuedAt && grant.from <= now &&
    grant.until > document.issuedAt && grant.until > now);
  insist(available.length > 0, 'forbidden', 'Receipt lookup requires a current room staff grant', 403);
  activePrincipal(q, room.id, document.principal);
  const record = operationAt(q, document.principal, original);
  insist(record?.room === room.id, 'receipt-missing', 'Operation receipt does not exist in this room', 404);
  permit(identity, room.id, operationRole(record.action), document.issuedAt, now);
  return verifiedReceipt(q, record);
}
