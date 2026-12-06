import { insist, integer, json, shape } from '../protocol/value.js';

function options(value) {
  shape(value, ['after', 'limit'], 'playback activity request');
  return {
    after: integer(value.after, 0, Number.MAX_SAFE_INTEGER, 'activity cursor'),
    limit: integer(value.limit, 1, 64, 'activity page size'),
  };
}

function recordedAction(q, room, output) {
  const event = q.get(`SELECT event, actor, details FROM audit WHERE room=? AND reference=?
    AND event IN ('publish','withdraw') AND json_extract(details,'$.sequence')=?`, room, output.cue, output.sequence);
  insist(event && (output.revision === null ? event.event === 'withdraw' : event.event === 'publish'),
    'activity-integrity', 'Playback position has no matching recorded decision', 500);
  const label = output.revision === null ? 'withdrawn' : 'published';
  return {
    sequence: output.sequence, cue: output.cue, at: output.occurred,
    revision: output.revision, action: label, actor: event.actor,
  };
}

function movementAction(q, room, output) {
  const payload = json(output.payload, 'movement activity payload');
  const event = q.get(`SELECT actor FROM audit WHERE room=? AND reference=?
    AND event='movement-approved' AND json_extract(details,'$.sequence')=?`,
  room, payload.movement, output.sequence);
  insist(event, 'activity-integrity', 'Movement position has no matching approval ledger', 500);
  return {
    sequence: output.sequence, at: output.occurred, action: 'movement',
    actor: event.actor, movement: payload.movement,
    items: payload.items.map(item => ({ cue: item.cue, revision: item.revision })),
  };
}

export function deliveryStatus(q, room, raw) {
  const { after, limit } = options(raw);
  const row = q.get('SELECT sequence FROM rooms WHERE name=?', room.id);
  insist(row, 'room-integrity', 'Programme room is absent from the ledger', 500);
  insist(after <= row.sequence, 'cursor', 'Activity cursor is ahead of publication', 409);
  const statistics = q.get(`SELECT count(*) AS cues, count(published) AS visible,
    count(CASE WHEN published<>latest OR published IS NULL THEN 1 END) AS notLatest
    FROM cues WHERE room=?`, room.id);
  const entries = q.all('SELECT * FROM output WHERE room=? AND sequence>? ORDER BY sequence LIMIT ?', room.id, after, limit + 1);
  const hasMore = entries.length > limit;
  if (hasMore) entries.pop();
  const expected = Math.min(limit, row.sequence - after);
  insist(entries.length === expected && entries.every((item, i) => item.sequence === after + i + 1),
    'activity-integrity', 'Publication activity skips a position', 500);
  return {
    room: room.id,
    head: row.sequence,
    oldestIncrementalCursor: Math.max(0, row.sequence - room.retention),
    ...statistics,
    events: entries.map(item => item.kind === 'movement'
      ? movementAction(q, room.id, item)
      : recordedAction(q, room.id, item)),
    next: entries.at(-1)?.sequence ?? after,
    hasMore,
  };
}
