import { action } from './actions.js';
import { directory, permit } from '../protocol/directory.js';
import { authenticate } from '../protocol/request.js';
import { insist, json, stable, when } from '../protocol/value.js';
import { activePrincipal } from '../programme/access.js';
import { append } from '../journal/audit.js';
import { operationAt, verifiedReceipt } from '../journal/receipts.js';
import { identity, initialize, open } from '../journal/store.js';

export function createService(path, raw, clock = Date.now) {
  const trust = directory(raw);
  return initialize(path, q => {
    q.run('INSERT INTO identity VALUES(1,?,?,?)', stable(trust.document), trust.digest, when(clock(), 'startup time'));
    for (const name of trust.rooms.keys()) q.run('INSERT INTO rooms(name) VALUES (?)', name);
    return { service: trust.document.service, directory: trust.digest };
  });
}

function authorize(q, proof, operation, now) {
  const { document, identity, room } = proof;
  if (operation.role) permit(identity, room.id, operation.role, document.issuedAt, now);
  activePrincipal(q, room.id, document.principal);
}

function once(q, trust, proof, operation, now) {
  const { document, fingerprint } = proof;
  const existing = operationAt(q, document.principal, document.operation);
  if (existing) {
    insist(existing.fingerprint === fingerprint, 'operation-conflict', 'Operation already has different signed inputs', 409);
    return { replay: true, result: verifiedReceipt(q, existing).result };
  }
  const result = operation.run(q, trust, proof, now);
  q.run('INSERT INTO operations VALUES (?,?,?,?,?,?,?)', document.principal, document.operation,
    document.room, document.action, fingerprint, stable(result), now);
  append(q, document.room, now, document.principal, 'operation', document.operation,
    { action: document.action, fingerprint, result });
  return { replay: false, result };
}

export function service(path, clock = Date.now) {
  const db = open(path);
  let trust;
  try {
    trust = db.read(q => {
      const row = identity(q);
      const parsed = directory(json(row.directory, 'stored directory'));
      insist(parsed.digest === row.fingerprint, 'directory-integrity', 'Directory digest does not match store', 500);
      return parsed;
    });
  } catch (error) {
    db.close();
    throw error;
  }
  return Object.freeze({
    info: { service: trust.document.service, directory: trust.digest },
    request(raw, name) {
      const now = when(clock(), 'request time');
      const operation = action(name);
      const proof = authenticate(raw, trust, name, now);
      if (!operation.write) {
        return db.read(q => {
          insist(now >= identity(q).clock, 'clock', 'Service clock is earlier than the last accepted change', 503);
          authorize(q, proof, operation, now);
          return { result: operation.run(q, trust, proof, now) };
        });
      }
      return db.write(q => {
        insist(now >= identity(q).clock, 'clock', 'Service clock is earlier than the last accepted change', 503);
        authorize(q, proof, operation, now);
        const result = once(q, trust, proof, operation, now);
        q.run('UPDATE identity SET clock=? WHERE singleton=1', now);
        return result;
      });
    },
    close: () => db.close(),
  });
}
