import { digest, insist, integer, shape, slug, when } from '../protocol/value.js';

const MAX_TEXT = 1200;
const MAX_EDITION_MS = 45_000;
const MAX_CUES = 512;

function words(value) {
  insist(typeof value === 'string' && value.length > 0 && value === value.trim() &&
    Buffer.byteLength(value) <= MAX_TEXT && !/[\p{Cc}\p{Cf}<>]/u.test(value) &&
    !/[\uD800-\uDFFF]/u.test(value), 'caption-text', 'Expected bounded plain caption text');
  return value;
}

function position(raw, maximum) {
  const start = integer(raw.startMs, 0, maximum, 'caption start');
  const end = integer(raw.endMs, 0, maximum, 'caption end');
  insist(end > start && end - start <= MAX_EDITION_MS, 'caption-interval', 'Caption span is invalid');
  return { start, end };
}

export function draftInput(raw, room) {
  shape(raw, ['cue', 'base', 'startMs', 'endMs', 'text'], 'draft');
  return {
    cue: slug(raw.cue, 'cue'), base: integer(raw.base, 0, Number.MAX_SAFE_INTEGER - 1, 'previous revision'),
    ...position(raw, room.durationMs), text: words(raw.text),
  };
}

export function editionDigest(room, cue, edition) {
  return digest(['tour-captions.edition.v1', room, cue, edition.revision, edition.start_ms,
    edition.end_ms, edition.words, edition.author, edition.owner, edition.created]);
}

function seal(room, actor, owner, entry, at) {
  return {
    room: room.id, cue: entry.cue, revision: entry.base + 1,
    start_ms: entry.start, end_ms: entry.end, words: entry.text,
    author: actor, owner, created: when(at, 'draft time'),
  };
}

export function createEdition(q, room, actor, owner, raw, now) {
  const entry = draftInput(raw, room);
  const existing = q.get('SELECT * FROM cues WHERE room=? AND cue=?', room.id, entry.cue);
  insist((existing?.latest ?? 0) === entry.base, 'revision-conflict', 'Draft is not based on the current version', 409);
  if (existing) {
    q.run('UPDATE cues SET latest=? WHERE room=? AND cue=?', entry.base + 1, room.id, entry.cue);
  } else {
    const count = q.get('SELECT count(*) AS count FROM cues WHERE room=?', room.id).count;
    insist(count < MAX_CUES, 'cue-limit', 'Room has reached its cue limit', 409);
    q.run('INSERT INTO cues VALUES (?,?,1,NULL)', room.id, entry.cue);
  }
  const row = seal(room, actor, owner, entry, now);
  const fingerprint = editionDigest(room.id, entry.cue, row);
  q.run('INSERT INTO editions VALUES (?,?,?,?,?,?,?,?,?,?)', room.id, entry.cue, row.revision, row.start_ms,
    row.end_ms, row.words, fingerprint, row.author, row.owner, row.created);
  return { cue: entry.cue, revision: row.revision, digest: fingerprint };
}

export function loadEdition(q, room, cue, version) {
  const item = q.get('SELECT * FROM editions WHERE room=? AND cue=? AND revision=?', room, cue, version);
  insist(item, 'cue-missing', 'Caption revision is missing', 404);
  insist(editionDigest(room, cue, item) === item.digest, 'cue-integrity', 'Caption revision differs from its digest', 500);
  return item;
}

export function readEdition(row) {
  return { cue: row.cue, revision: row.revision, digest: row.digest, startMs: row.start_ms, endMs: row.end_ms, text: row.words };
}
