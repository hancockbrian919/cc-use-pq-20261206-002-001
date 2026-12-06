import { digest, hex, insist, integer, json, stable } from '../protocol/value.js';

const INITIAL = '0'.repeat(64);
const PAGE = 64;

function link(row) {
  return digest(['tour-captions.audit.v1', row.room, row.number, row.occurred,
    row.actor, row.event, row.reference, row.details, row.previous]);
}

function tail(q, room) {
  return q.get('SELECT number,digest FROM audit WHERE room=? ORDER BY number DESC LIMIT 1', room);
}

export function append(q, room, at, actor, event, reference, details) {
  const previous = tail(q, room);
  const row = {
    room, number: (previous?.number ?? 0) + 1, occurred: at, actor, event, reference,
    details: stable(details), previous: previous?.digest ?? INITIAL,
  };
  q.run('INSERT INTO audit VALUES (?,?,?,?,?,?,?,?,?)',
    room, row.number, at, actor, event, reference, row.details, row.previous, link(row));
}

function after(q, room, number, limit) {
  return q.all('SELECT * FROM audit WHERE room=? AND number>? ORDER BY number LIMIT ?', room, number, limit);
}

export function auditPage(q, room, cursor, limit) {
  integer(cursor, 0, Number.MAX_SAFE_INTEGER, 'audit cursor');
  integer(limit, 1, PAGE, 'audit page size');
  const rows = after(q, room, cursor, limit + 1);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  return { room, events: rows.map(row => ({ ...row, details: json(row.details, 'audit details') })),
    next: rows.at(-1)?.number ?? cursor, hasMore };
}

export function verifyAudit(q, room, expected, inspect) {
  if (expected !== null) hex(expected, 'independent audit digest');
  let number = 0;
  let previous = INITIAL;
  let occurred = 0;
  while (true) {
    const page = after(q, room, number, PAGE);
    if (!page.length) break;
    for (const row of page) {
      insist(row.number === number + 1 && row.occurred >= occurred && row.previous === previous &&
        row.digest === link(row), 'audit-integrity', 'Room ledger hash chain is inconsistent', 500);
      inspect({ ...row, details: json(row.details, 'audit details') });
      number = row.number;
      previous = row.digest;
      occurred = row.occurred;
    }
  }
  insist(expected === null || expected === previous, 'audit-anchor', 'Room ledger differs from its independent anchor', 409);
  return { room, head: previous, events: number };
}
