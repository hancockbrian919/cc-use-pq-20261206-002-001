import { enumOf, insist, integer, shape, slug } from '../protocol/value.js';
import { loadEdition, readEdition } from './edition.js';

function filter(raw) {
  shape(raw, ['status', 'after', 'limit'], 'rundown filter');
  return {
    state: enumOf(raw.status, ['any', 'awaiting-review', 'rejected', 'visible', 'withdrawn'], 'rundown status'),
    after: raw.after === null ? '' : slug(raw.after, 'rundown cursor'),
    limit: integer(raw.limit, 1, 128, 'rundown page size'),
  };
}

function classify(row) {
  if (row.latest_state === null) return 'awaiting-review';
  if (row.latest_state === 'reject') return 'rejected';
  if (row.published === row.latest) return 'visible';
  return 'withdrawn';
}

export function rundown(q, room, raw) {
  const criteria = filter(raw);
  const rows = q.all(`SELECT c.cue,c.latest,c.published,r.disposition AS latest_state
    FROM cues c LEFT JOIN reviews r ON r.room=c.room AND r.cue=c.cue AND r.revision=c.latest
    WHERE c.room=? AND c.cue>? ORDER BY c.cue`, room.id, criteria.after);
  const matched = [];
  for (const row of rows) {
    const status = classify(row);
    if (criteria.state !== 'any' && criteria.state !== status) continue;
    const edition = loadEdition(q, room.id, row.cue, row.latest);
    const publicEdition = row.published === null ? null : loadEdition(q, room.id, row.cue, row.published);
    matched.push({ cue: row.cue, status, latest: readEdition(edition), published: publicEdition && readEdition(publicEdition) });
    if (matched.length > criteria.limit) break;
  }
  const hasMore = matched.length > criteria.limit;
  if (hasMore) matched.pop();
  return { room: room.id, items: matched, hasMore, next: matched.at(-1)?.cue ?? raw.after };
}

export function readiness(q, room, raw) {
  shape(raw, ['cue', 'revision'], 'readiness request');
  const cue = slug(raw.cue, 'cue');
  const version = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'revision');
  const item = loadEdition(q, room.id, cue, version);
  const state = q.get('SELECT latest,published FROM cues WHERE room=? AND cue=?', room.id, cue);
  insist(state, 'cue-missing', 'Caption cue is missing', 404);
  const blockers = q.all(`SELECT e.cue,e.revision,e.start_ms,e.end_ms FROM cues c JOIN editions e
    ON e.room=c.room AND e.cue=c.cue AND e.revision=c.published
    WHERE c.room=? AND c.cue<>? AND e.start_ms<? AND e.end_ms>? ORDER BY e.start_ms,e.cue`,
  room.id, cue, item.end_ms, item.start_ms);
  const decision = q.get('SELECT disposition FROM reviews WHERE room=? AND cue=? AND revision=?', room.id, cue, version);
  const blocked = q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?', room.id, item.author);
  return {
    room: room.id, cue, revision: version, digest: item.digest, latest: state.latest, published: state.published,
    priorDecision: decision?.disposition ?? null,
    overlaps: blockers.map(row => ({ cue: row.cue, revision: row.revision, startMs: row.start_ms, endMs: row.end_ms })),
    authorBlocked: !!blocked,
    canReview: state.latest === version && !decision && !blocked,
  };
}
