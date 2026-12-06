import { enumOf, hex, insist, integer, shape, slug } from '../protocol/value.js';
import { append } from '../journal/audit.js';
import { loadEdition } from './edition.js';

function activeCue(q, room, cue) {
  const state = q.get('SELECT * FROM cues WHERE room=? AND cue=?', room, cue);
  insist(state, 'cue-missing', 'Caption cue is missing', 404);
  return state;
}

function advance(q, room, cue, revision, now) {
  const result = q.get('UPDATE rooms SET sequence=sequence+1 WHERE name=? RETURNING sequence', room.id);
  insist(result, 'room-integrity', 'Programme room is absent from the store', 500);
  q.run('UPDATE cues SET published=? WHERE room=? AND cue=?', revision, room.id, cue);
  q.run('INSERT INTO output (room,sequence,cue,revision,occurred) VALUES (?,?,?,?,?)',
    room.id, result.sequence, cue, revision, now);
  return result.sequence;
}

function clashes(q, room, row) {
  return q.all(`SELECT c.cue FROM cues c JOIN editions e
    ON e.room=c.room AND e.cue=c.cue AND e.revision=c.published
    WHERE c.room=? AND c.cue<>? AND e.start_ms<? AND e.end_ms>? ORDER BY c.cue`,
  room.id, row.cue, row.end_ms, row.start_ms);
}

export function decide(q, room, actor, owner, raw, now) {
  shape(raw, ['cue', 'revision', 'digest', 'decision'], 'caption decision');
  const cue = slug(raw.cue, 'cue');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'revision');
  const fingerprint = hex(raw.digest, 'caption revision digest');
  const decision = enumOf(raw.decision, ['publish', 'reject'], 'decision');
  const state = activeCue(q, room.id, cue);
  insist(state.latest === revision, 'revision-conflict', 'This draft is no longer the latest', 409);
  const edition = loadEdition(q, room.id, cue, revision);
  insist(edition.digest === fingerprint, 'edition-binding', 'Decision references different content', 409);
  insist(edition.owner !== owner, 'separation', 'The author cannot review their own caption', 403);
  const blocked = q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?', room.id, edition.author);
  insist(!blocked, 'author-blocked', 'The draft author is blocked in this room', 409);
  const prior = q.get('SELECT 1 FROM reviews WHERE room=? AND cue=? AND revision=?', room.id, cue, revision);
  insist(!prior, 'decision-conflict', 'This revision was already decided', 409);
  if (decision === 'publish') {
    insist(clashes(q, room, edition).length === 0, 'overlap', 'Caption overlaps another published cue', 409);
  }
  q.run('INSERT INTO reviews VALUES (?,?,?,?,?,?,?)', room.id, cue, revision, fingerprint, actor, now, decision);
  const sequence = decision === 'publish' ? advance(q, room, cue, revision, now) : null;
  append(q, room.id, now, actor, decision, cue, { revision, digest: fingerprint, sequence });
  return { cue, revision, decision, sequence };
}

export function withdraw(q, room, actor, raw, now) {
  shape(raw, ['cue', 'revision'], 'caption withdrawal');
  const cue = slug(raw.cue, 'cue');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'public revision');
  const active = activeCue(q, room.id, cue);
  insist(active.published === revision, 'publication-conflict', 'This revision is not the current published caption', 409);
  const edition = loadEdition(q, room.id, cue, revision);
  const sequence = advance(q, room, cue, null, now);
  append(q, room.id, now, actor, 'withdraw', cue, { revision, digest: edition.digest, sequence });
  return { cue, withdrawn: revision, sequence };
}

export function reviewView(q, room, cueId, rawRevision) {
  const cue = slug(cueId, 'cue');
  const current = activeCue(q, room, cue);
  const revision = rawRevision === null ? current.latest : integer(rawRevision, 1, Number.MAX_SAFE_INTEGER, 'revision');
  const edition = loadEdition(q, room, cue, revision);
  const decision = q.get('SELECT reviewer,disposition,decided FROM reviews WHERE room=? AND cue=? AND revision=?',
    room, cue, revision) ?? null;
  return { edition, decision, latest: current.latest, published: current.published };
}
