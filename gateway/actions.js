import { auditPage, append } from '../journal/audit.js';
import { lookupReceipt } from '../journal/receipts.js';
import { reconcile } from '../journal/reconcile.js';
import { blockPrincipal } from '../programme/access.js';
import { createEdition, readEdition } from '../programme/edition.js';
import { playback } from '../programme/playback.js';
import { decide, reviewView, withdraw } from '../programme/publication.js';
import { deliveryStatus } from '../programme/monitor.js';
import { readiness, rundown } from '../programme/rundown.js';
import { decideMovement, movementList, movementView, prepareMovement } from '../programme/movement.js';
import { insist, shape } from '../protocol/value.js';

function draft(q, trust, request, now) {
  const { room, document, identity } = request;
  const result = createEdition(q, room, document.principal, identity.record.name, document.payload, now);
  append(q, room.id, now, document.principal, 'draft', result.cue, { revision: result.revision, digest: result.digest });
  return result;
}

function describe(q, trust, request) {
  const { room, document } = request;
  shape(document.payload, ['cue', 'revision'], 'caption inspection');
  const { edition, latest, published, decision } = reviewView(q, room.id, document.payload.cue, document.payload.revision);
  return { ...readEdition(edition), author: edition.author, created: edition.created, latest, published, decision };
}

function audit(q, trust, request) {
  const { room, document } = request;
  const raw = shape(document.payload, ['after', 'limit'], 'audit view');
  return auditPage(q, room.id, raw.after, raw.limit);
}

function verifyRoom(q, trust, request) {
  const { room, document } = request;
  const raw = shape(document.payload, ['head'], 'audit verification');
  return reconcile(q, trust, room.id, raw.head);
}

const routes = {
  draft: { role: 'writer', write: true, run: draft },
  inspect: { role: 'reviewer', run: describe },
  readiness: { role: 'reviewer', run: (q, trust, { room, document }) => readiness(q, room, document.payload) },
  rundown: { role: 'reviewer', run: (q, trust, { room, document }) => rundown(q, room, document.payload) },
  decide: { role: 'reviewer', write: true, run: (q, trust, { room, document, identity }, now) =>
    decide(q, room, document.principal, identity.record.name, document.payload, now) },
  move: { role: 'writer', write: true, run: (q, trust, { room, document, identity }, now) =>
    prepareMovement(q, room, document.principal, identity.record.name, document.payload, now) },
  movement: { role: 'reviewer', run: (q, trust, { room, document }) => movementView(q, room, document.payload) },
  movements: { role: 'reviewer', run: (q, trust, { room, document }) => movementList(q, room, document.payload) },
  'move-decide': { role: 'reviewer', write: true, run: (q, trust, { room, document, identity }, now) =>
    decideMovement(q, room, document.principal, identity.record.name, document.payload, now) },
  withdraw: { role: 'operator', write: true, run: (q, trust, { room, document }, now) =>
    withdraw(q, room, document.principal, document.payload, now) },
  block: { role: 'operator', write: true, run: (q, trust, { room, document }, now) =>
    blockPrincipal(q, trust, room.id, document.principal, document.payload, now) },
  playback: { role: 'player', run: (q, trust, { room, document }) => playback(q, room, trust.digest, document.payload) },
  receipt: { run: (q, trust, proof, now) => lookupReceipt(q, proof, now, name => action(name).role) },
  audit: { role: 'operator', run: audit },
  delivery: { role: 'operator', run: (q, trust, { room, document }) => deliveryStatus(q, room, document.payload) },
  verify: { role: 'operator', run: verifyRoom },
};

export function action(name) {
  insist(Object.hasOwn(routes, name), 'action', 'Unknown protocol action', 404);
  return routes[name];
}
