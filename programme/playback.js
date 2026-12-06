import { cmp, digest, hex, insist, integer, json, shape } from '../protocol/value.js';
import { loadEdition, readEdition } from './edition.js';

function roomState(q, room) {
  const state = q.get('SELECT * FROM rooms WHERE name=?', room.id);
  insist(state, 'room-integrity', 'Playback state is unavailable', 500);
  return state.sequence;
}

function cursorHash(binding, room, sequence) {
  return digest(['tour-captions.playback.v1', binding, room, sequence]);
}

function verifyCursor(raw, binding, room, head) {
  shape(raw, ['after', 'token'], 'playback cursor');
  if (raw.after === null) {
    insist(raw.token === null, 'cursor', 'First connection requires an empty cursor');
    return null;
  }
  const seq = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'playback cursor');
  insist(seq <= head && hex(raw.token, 'playback token') === cursorHash(binding, room, seq),
    'cursor', 'Cursor is not valid for this room and position', 409);
  return seq;
}

function approved(q, room, cue, revision) {
  const item = loadEdition(q, room, cue, revision);
  const proof = q.get('SELECT digest,disposition FROM reviews WHERE room=? AND cue=? AND revision=?', room, cue, revision);
  insist(proof?.disposition === 'publish' && proof.digest === item.digest, 'publication-integrity',
    'Playback contains an edition without its matching approval', 500);
  return readEdition(item);
}

function snapshot(q, room) {
  const stored = q.all(`SELECT c.cue,c.published,e.start_ms,e.end_ms FROM cues c LEFT JOIN editions e
    ON e.room=c.room AND e.cue=c.cue AND e.revision=c.published
    WHERE c.room=? AND c.published IS NOT NULL ORDER BY e.start_ms,c.cue`, room);
  let until = 0;
  return stored.map(row => {
    insist(row.start_ms !== null && row.start_ms >= until,
      'publication-integrity', 'Published snapshot contains inconsistent captions', 500);
    until = row.end_ms;
    return approved(q, room, row.cue, row.published);
  });
}

function currentCaption(q, room, cue) {
  const row = q.get('SELECT published FROM cues WHERE room=? AND cue=?', room, cue);
  insist(row, 'playback-integrity', 'Playback references an unknown caption', 500);
  return row.published === null ? null : approved(q, room, cue, row.published);
}

function currentDelta(q, room, after, head) {
  const changed = q.all('SELECT * FROM output WHERE room=? AND sequence>? ORDER BY sequence', room, after);
  insist(changed.length === head - after && changed.every((item, index) => item.sequence === after + index + 1),
    'playback-integrity', 'Playback sequence is incomplete', 500);
  const operations = [];
  // Ordinary per-cue positions converge to the latest position touching each cue,
  // preserving the convergent incremental wire contract.
  const final = new Map(changed.filter(item => item.kind === 'cue')
    .map(item => [item.cue, item.sequence]));
  for (const [cue, sequence] of final) {
    operations.push({ cue, sequence, caption: currentCaption(q, room, cue) });
  }
  // A grouped relocation is one sequence position whose items are committed by
  // the player as a single batch, so the old and new pairs can never be mixed.
  for (const row of changed) {
    if (row.kind !== 'movement') continue;
    const payload = json(row.payload, 'movement playback payload');
    insist(payload?.movement && Array.isArray(payload.items), 'playback-integrity',
      'Movement position is missing its group payload', 500);
    operations.push({
      sequence: row.sequence,
      movement: payload.movement,
      items: payload.items.map(item => ({ cue: item.cue, caption: currentCaption(q, room, item.cue) })),
    });
  }
  return operations.sort((a, b) => a.sequence - b.sequence || cmp(a.cue ?? a.movement, b.cue ?? b.movement));
}

export function playback(q, room, binding, raw) {
  const head = roomState(q, room);
  const after = verifyCursor(raw, binding, room.id, head);
  const cursor = { after: head, token: cursorHash(binding, room.id, head) };
  if (after === null || head - after > room.retention) {
    return { room: room.id, mode: 'replace', reason: after === null ? 'initial' : 'behind-window',
      cursor, captions: snapshot(q, room.id) };
  }
  return { room: room.id, mode: 'apply', cursor, changes: currentDelta(q, room.id, after, head) };
}
