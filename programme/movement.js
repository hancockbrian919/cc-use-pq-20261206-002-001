import { cmp, digest, enumOf, hex, insist, integer, json, list, shape, slug, stable, when } from '../protocol/value.js';
import { append } from '../journal/audit.js';
import { editionDigest, loadEdition, readEdition } from './edition.js';

const MOVEMENT_DOMAIN = 'tour-captions.movement.v1';
const MAX_ITEMS = 8;
const MAX_TARGET_MS = 45_000;

export function movementDigest(room, plan) {
  return digest([MOVEMENT_DOMAIN, room, plan]);
}

function targetInterval(raw, room) {
  const start = integer(raw.startMs, 0, room.durationMs, 'movement target start');
  const end = integer(raw.endMs, 0, room.durationMs, 'movement target end');
  insist(end > start && end - start <= MAX_TARGET_MS, 'movement-interval', 'Target span is invalid');
  return { startMs: start, endMs: end };
}

export function movementInput(raw, room) {
  shape(raw, ['movement', 'items'], 'grouped relocation');
  const movement = slug(raw.movement, 'movement');
  const items = list(raw.items, 2, MAX_ITEMS, 'movement items').map(entry => {
    shape(entry, ['cue', 'revision', 'digest', 'startMs', 'endMs'], 'movement item');
    const cue = slug(entry.cue, 'cue');
    const revision = integer(entry.revision, 1, Number.MAX_SAFE_INTEGER - 1, 'bound revision');
    const fingerprint = hex(entry.digest, 'bound digest');
    const interval = targetInterval(entry, room);
    return { cue, revision, digest: fingerprint, ...interval };
  });
  insist(new Set(items.map(item => item.cue)).size === items.length,
    'duplicate', 'A movement must relocate each cue at most once');
  return { movement, items };
}

function loadMovement(q, roomId, movement) {
  const row = q.get('SELECT * FROM movements WHERE room=? AND movement=?', roomId, movement);
  insist(row, 'movement-missing', 'Movement group is unknown in this room', 404);
  const plan = jsonPlan(row.plan);
  insist(movementDigest(roomId, plan) === row.digest,
    'movement-integrity', 'Movement plan differs from its sealed digest', 500);
  return { row, plan };
}

function jsonPlan(text) {
  const plan = json(text, 'stored movement plan');
  insist(plan && typeof plan === 'object' && !Array.isArray(plan) && Array.isArray(plan.items),
    'movement-integrity', 'Stored movement plan is malformed', 500);
  return plan;
}

function readBinding(q, roomId, item) {
  const state = q.get('SELECT * FROM cues WHERE room=? AND cue=?', roomId, item.cue);
  insist(state, 'cue-missing', 'Movement references an unknown caption', 404);
  const edition = loadEdition(q, roomId, item.cue, item.revision);
  insist(edition.digest === item.digest, 'edition-binding',
    'Movement binds content that does not match its digest', 409);
  const approval = q.get('SELECT disposition FROM reviews WHERE room=? AND cue=? AND revision=?',
    roomId, item.cue, item.revision);
  insist(approval?.disposition === 'publish', 'edition-unapproved',
    'Movement depends on content that is not an approved publication', 409);
  return { state, edition };
}

// Validate the complete projected combination against every currently published
// caption. Cues owned by the group vacate their current slots, so only outsiders
// and the group's own target intervals participate.
export function combinationProblems(q, roomId, plan) {
  const projected = plan.items.map(item => ({ cue: item.cue, start: item.startMs, end: item.endMs }));
  const ordered = [...projected].sort((a, b) => a.start - b.start || cmp(a.cue, b.cue));
  const problems = [];
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (current.start < previous.end) {
      problems.push({
        code: 'overlap', kind: 'within-group',
        cues: [previous.cue, current.cue],
        intervals: [{ cue: previous.cue, startMs: previous.start, endMs: previous.end },
          { cue: current.cue, startMs: current.start, endMs: current.end }],
        message: 'Target slots of the grouped captions overlap',
      });
    }
  }
  const groupCues = new Set(plan.items.map(item => item.cue));
  const outsiders = q.all(`SELECT c.cue,c.published,e.start_ms,e.end_ms
    FROM cues c JOIN editions e ON e.room=c.room AND e.cue=c.cue AND e.revision=c.published
    WHERE c.room=? AND c.published IS NOT NULL`, roomId);
  for (const target of projected) {
    for (const outsider of outsiders) {
      if (groupCues.has(outsider.cue)) continue;
      if (target.start < outsider.end_ms && outsider.start_ms < target.end) {
        problems.push({
          code: 'overlap', kind: 'outside-cue',
          cues: [target.cue, outsider.cue],
          intervals: [
            { cue: target.cue, startMs: target.start, endMs: target.end },
            { cue: outsider.cue, startMs: outsider.start_ms, endMs: outsider.end_ms },
          ],
          message: 'A grouped target overlaps an independently published caption',
        });
      }
    }
  }
  return problems;
}

function describeItem(q, roomId, item) {
  const { state, edition } = readBinding(q, roomId, item);
  const current = state.published === null ? null : readEdition(loadEdition(q, roomId, item.cue, state.published));
  const bindingCurrent = state.published === item.revision &&
    current !== null && current.digest === item.digest;
  return {
    cue: item.cue,
    bound: {
      revision: item.revision, digest: item.digest,
      startMs: edition.start_ms, endMs: edition.end_ms, text: edition.words,
      author: edition.author, owner: edition.owner,
    },
    target: { startMs: item.startMs, endMs: item.endMs },
    current,
    bindingCurrent,
    supersededRevision: bindingCurrent ? null : state.published,
  };
}

function publicItem(item) {
  return { cue: item.cue, revision: item.revision, digest: item.digest,
    startMs: item.startMs, endMs: item.endMs };
}

export function prepareMovement(q, room, actor, owner, raw, now) {
  const plan = movementInput(raw, room);
  const duplicate = q.get('SELECT movement FROM movements WHERE room=? AND movement=?', room.id, plan.movement);
  insist(!duplicate, 'movement-conflict', 'A movement with this identifier already exists in the room', 409);
  const bindings = plan.items.map(item => ({ item, ...readBinding(q, room.id, item) }));
  const moved = bindings.filter(binding => binding.state.published !== binding.item.revision);
  insist(moved.length === 0, 'movement-stale',
    'A movement must bind the current published revision of every dependent caption', 409);
  const problems = combinationProblems(q, room.id, plan);
  insist(problems.length === 0, 'overlap',
    'The grouped combination is not valid: ' + problems.map(problem => problem.message).join('; '), 409);
  const at = when(now, 'movement time');
  const fingerprint = movementDigest(room.id, plan);
  q.run(`INSERT INTO movements
      (room,movement,principal,owner,status,plan,digest,created,decided,reviewer,decision,sequence,result)
    VALUES (?,?,?,?, 'prepared', ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
    room.id, plan.movement, actor, owner, stable(plan), fingerprint, at);
  append(q, room.id, at, actor, 'movement-submitted', plan.movement, { digest: fingerprint, plan });
  return {
    movement: plan.movement, digest: fingerprint, status: 'prepared',
    items: plan.items.map(publicItem), combination: { valid: true, problems: [] },
  };
}

export function movementView(q, room, raw) {
  shape(raw, ['movement'], 'movement inspection');
  const id = slug(raw.movement, 'movement');
  const { row, plan } = loadMovement(q, room.id, id);
  const items = plan.items.map(item => describeItem(q, room.id, item));
  const problems = combinationProblems(q, room.id, plan);
  const drifted = items.some(item => !item.bindingCurrent);
  const effectiveStatus = row.status === 'prepared' && (drifted || problems.length > 0)
    ? 'stale' : row.status;
  return {
    room: room.id, movement: id, status: row.status, effectiveStatus, digest: row.digest,
    submittedBy: { principal: row.principal, owner: row.owner },
    created: row.created,
    decision: row.decision === null ? null : {
      reviewer: row.reviewer, disposition: row.decision, decided: row.decided,
    },
    sequence: row.sequence,
    items,
    combination: { valid: problems.length === 0, problems },
  };
}

function summaryRow(q, roomId, row) {
  const plan = jsonPlan(row.plan);
  const drifted = plan.items.some(item => {
    const state = q.get('SELECT published FROM cues WHERE room=? AND cue=?', roomId, item.cue);
    return state?.published !== item.revision;
  });
  const problems = row.status === 'prepared' ? combinationProblems(q, roomId, plan) : [];
  const effectiveStatus = row.status === 'prepared' && (drifted || problems.length > 0)
    ? 'stale' : row.status;
  return {
    movement: row.movement, status: row.status, effectiveStatus, digest: row.digest,
    submittedBy: { principal: row.principal, owner: row.owner },
    created: row.created, decided: row.decided, reviewer: row.reviewer,
    decision: row.decision, sequence: row.sequence,
    cues: plan.items.map(item => item.cue),
    items: plan.items.map(publicItem),
  };
}

export function movementList(q, room, raw) {
  shape(raw, ['status', 'after', 'limit'], 'movement queue filter');
  const state = {
    choice: enumOf(raw.status, ['any', 'prepared', 'applied', 'rejected', 'stale'], 'movement status'),
    after: raw.after === null ? '' : slug(raw.after, 'movement cursor'),
    limit: integer(raw.limit, 1, 128, 'movement page size'),
  };
  const rows = q.all('SELECT * FROM movements WHERE room=? AND movement>? ORDER BY movement',
    room.id, state.after);
  const items = [];
  for (const row of rows) {
    const summary = summaryRow(q, room.id, row);
    if (state.choice !== 'any' && summary.effectiveStatus !== state.choice) continue;
    items.push(summary);
    if (items.length > state.limit) break;
  }
  const hasMore = items.length > state.limit;
  if (hasMore) items.pop();
  return { room: room.id, items, hasMore, next: items.at(-1)?.movement ?? raw.after ?? null };
}

function activate(q, room, row, plan, reviewer, at) {
  const sequenceRow = q.get('UPDATE rooms SET sequence=sequence+1 WHERE name=? RETURNING sequence', room.id);
  const sequence = sequenceRow.sequence;
  const applied = [];
  for (const item of plan.items) {
    const { edition: source } = readBinding(q, room.id, item);
    const state = q.get('SELECT latest FROM cues WHERE room=? AND cue=?', room.id, item.cue);
    const revision = state.latest + 1;
    const sealed = {
      revision, start_ms: item.startMs, end_ms: item.endMs, words: source.words,
      author: row.principal, owner: row.owner, created: at,
    };
    const fingerprint = editionDigest(room.id, item.cue, sealed);
    q.run(`INSERT INTO editions
        (room,cue,revision,start_ms,end_ms,words,digest,author,owner,created)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      room.id, item.cue, revision, item.startMs, item.endMs, source.words,
      fingerprint, row.principal, row.owner, at);
    q.run('UPDATE cues SET latest=?, published=? WHERE room=? AND cue=?',
      revision, revision, room.id, item.cue);
    q.run('INSERT INTO reviews VALUES (?,?,?,?,?,?,?)',
      room.id, item.cue, revision, fingerprint, reviewer, at, 'publish');
    // The relocated revision is a derived draft owned by the movement submitter;
    // its independent review is the group decision being recorded.
    append(q, room.id, at, row.principal, 'draft', item.cue, { revision, digest: fingerprint });
    append(q, room.id, at, reviewer, 'publish', item.cue,
      { revision, digest: fingerprint, sequence, movement: row.movement });
    applied.push({
      cue: item.cue, revision, digest: fingerprint, basedOn: item.revision,
      startMs: item.startMs, endMs: item.endMs,
    });
  }
  q.run(`INSERT INTO output (room,sequence,cue,revision,occurred,kind,payload)
    VALUES (?,?,NULL,NULL,?,'movement',?)`,
    room.id, sequence, at, stable({ movement: row.movement, items: applied }));
  const result = { movement: row.movement, decision: 'publish', sequence, items: applied };
  q.run(`UPDATE movements SET status='applied', decided=?, reviewer=?, decision='publish',
      sequence=?, result=? WHERE room=? AND movement=?`,
    at, reviewer, sequence, stable(result), room.id, row.movement);
  append(q, room.id, at, reviewer, 'movement-approved', row.movement,
    { digest: row.digest, sequence, items: applied });
  return result;
}

export function decideMovement(q, room, actor, owner, raw, now) {
  shape(raw, ['movement', 'digest', 'decision'], 'movement decision');
  const id = slug(raw.movement, 'movement');
  const fingerprint = hex(raw.digest, 'movement digest');
  const decision = enumOf(raw.decision, ['publish', 'reject'], 'decision');
  const { row, plan } = loadMovement(q, room.id, id);
  insist(row.digest === fingerprint, 'movement-binding',
    'Decision references a movement plan different from the one reviewed', 409);
  insist(row.status === 'prepared', 'movement-decided',
    'This movement group was already decided', 409);
  insist(row.owner !== owner, 'separation',
    'The account owner that prepared the movement cannot review it', 403);
  insist(!q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?', room.id, row.principal),
    'author-blocked', 'The movement submitter is blocked in this room', 409);
  for (const item of plan.items) {
    const binding = readBinding(q, room.id, item);
    insist(!q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?',
      room.id, binding.edition.author), 'author-blocked',
      'A caption depended on by the movement has a blocked author', 409);
  }
  const at = when(now, 'movement decision time');
  if (decision === 'reject') {
    q.run(`UPDATE movements SET status='rejected', decided=?, reviewer=?, decision='reject'
      WHERE room=? AND movement=?`, at, actor, room.id, id);
    append(q, room.id, at, actor, 'movement-rejected', id, { digest: row.digest });
    return { movement: id, decision: 'reject', sequence: null };
  }
  // Re-check every binding and the whole combination under the live state inside
  // the write transaction, so a correction or an unrelated publish landing during
  // preparation can never be overwritten by the stale plan.
  for (const item of plan.items) {
    const { state } = readBinding(q, room.id, item);
    insist(state.published === item.revision, 'movement-stale',
      `Movement ${id} depends on ${item.cue} revision ${item.revision}, but revision ${state.published} is now published; re-base the movement on the current manuscript`,
      409);
  }
  const problems = combinationProblems(q, room.id, plan);
  insist(problems.length === 0, 'overlap',
    'The grouped combination is no longer valid: ' + problems.map(problem => problem.message).join('; '), 409);
  return activate(q, room, row, plan, actor, at);
}
