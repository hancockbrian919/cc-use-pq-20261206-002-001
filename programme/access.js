import { append } from '../journal/audit.js';
import { enumOf, insist, shape, slug } from '../protocol/value.js';

export function activePrincipal(q, room, principal) {
  insist(!q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?', room, principal), 'principal-blocked',
    'This principal is blocked for the programme room', 403);
}

export function blockPrincipal(q, directory, room, operator, raw, now) {
  shape(raw, ['principal', 'reason'], 'access block');
  const principal = slug(raw.principal, 'principal');
  const reason = enumOf(raw.reason, ['lost-device', 'end-of-duty', 'administrative'], 'access block reason');
  const identity = directory.principals.get(principal);
  const roles = identity?.record.grants.filter(grant => grant.room === room);
  insist(roles?.length, 'principal-room', 'Principal has no grant for this room', 404);
  insist(!roles.some(grant => grant.role === 'operator') && operator !== principal,
    'operator-block', 'Operator grants require directory-level administration', 409);
  const previous = q.get('SELECT reason FROM blocked WHERE room=? AND principal=?', room, principal);
  if (previous) {
    insist(previous.reason === reason, 'block-conflict', 'Principal is already blocked for a different reason', 409);
    return { room, principal, reason, alreadyBlocked: true };
  }
  q.run('INSERT INTO blocked VALUES (?,?,?,?,?)', room, principal, operator, now, reason);
  append(q, room, now, operator, 'access-blocked', principal, { reason });
  return { room, principal, reason, alreadyBlocked: false };
}
