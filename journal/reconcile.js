import { insist, json, stable } from '../protocol/value.js';
import { loadEdition } from '../programme/edition.js';
import { movementDigest } from '../programme/movement.js';
import { verifyAudit } from './audit.js';

function agreement(value, message) {
  insist(value, 'ledger-projection', message, 500);
}

function historicalGrant(trust, room, name, role, at, blocked) {
  const principal = trust.principals.get(name)?.record;
  return !blocked.has(name) && principal?.grants.some(item => item.room === room &&
    item.role === role && item.from <= at && at < item.until);
}

function verifiedActor(trust, room, entry, blocked, roles) {
  const role = roles[entry.event];
  if (role) {
    agreement(historicalGrant(trust, room, entry.actor, role, entry.occurred, blocked),
      'Audited actor lacked the required programme role at the recorded time');
  }
}

const eventRoles = Object.freeze({ draft: 'writer', publish: 'reviewer', reject: 'reviewer',
  withdraw: 'operator', 'access-blocked': 'operator',
  'movement-submitted': 'writer', 'movement-approved': 'reviewer', 'movement-rejected': 'reviewer' });

function reviewedAt(q, room, cue, revision) {
  const entry = q.get('SELECT decided FROM reviews WHERE room=? AND cue=? AND revision=?', room, cue, revision);
  return entry?.decided ?? null;
}

function confirmEditor(q, trust, entry, room, previous) {
  const version = entry.details.revision;
  const edition = loadEdition(q, room, entry.reference, version);
  const author = trust.principals.get(entry.actor)?.record;
  agreement(trust.principals.has(edition.author) && edition.author === entry.actor && edition.owner === author?.name &&
    version === (previous?.latest ?? 0) + 1 && edition.created === entry.occurred && edition.digest === entry.details.digest,
  'Draft event does not match successive stored revisions');
  return { latest: version, published: previous?.published ?? null };
}

function confirmDecision(q, trust, entry, room, projected) {
  const { revision, digest } = entry.details;
  const edition = loadEdition(q, room, entry.reference, revision);
  const record = q.get('SELECT * FROM reviews WHERE room=? AND cue=? AND revision=?', room, entry.reference, revision);
  const actor = trust.principals.get(entry.actor)?.record;
  agreement(actor && edition.owner !== actor.name && record?.reviewer === entry.actor && record.digest === digest &&
    record.disposition === entry.event && record.decided === entry.occurred && projected?.latest === revision,
  'Review does not match the latest draft and recorded reviewer');
}

function verifyPosition(q, room, entry, sequence, revision) {
  const output = q.get('SELECT * FROM output WHERE room=? AND sequence=?', room, sequence);
  agreement(entry.details.sequence === sequence && output?.cue === entry.reference &&
    output.revision === revision && output.occurred === entry.occurred,
  'Publication event does not match the stored playback position');
}

function verifyControl(q, room, entry, blocked) {
  const row = q.get('SELECT * FROM blocked WHERE room=? AND principal=?', room, entry.reference);
  agreement(!blocked.has(entry.reference) && row?.operator === entry.actor &&
    row.reason === entry.details.reason && row.occurred === entry.occurred, 'Access block differs from its ledger event');
  blocked.add(entry.reference);
}

function verifyOperation(q, room, entry) {
  const info = q.get('SELECT room,fingerprint,result,action,occurred FROM operations WHERE principal=? AND operation=?',
    entry.actor, entry.reference);
  agreement(info?.room === room && info.fingerprint === entry.details.fingerprint &&
    info.action === entry.details.action && info.occurred === entry.occurred &&
    info.result === stable(entry.details.result), 'Recorded operation differs from its original result');
}

export function reconcile(q, trust, room, anchor) {
  const cues = new Map();
  const blocked = new Set();
  const totals = { editions: 0, reviews: 0, operations: 0, sequence: 0, movements: 0 };
  const verified = verifyAudit(q, room, anchor, entry => {
    const current = cues.get(entry.reference);
    verifiedActor(trust, room, entry, blocked, eventRoles);
    switch (entry.event) {
      case 'draft':
        cues.set(entry.reference, confirmEditor(q, trust, entry, room, current));
        totals.editions++;
        break;
      case 'publish':
      case 'reject':
        agreement(!blocked.has(loadEdition(q, room, entry.reference, entry.details.revision).author),
          'Review used a draft from a principal already blocked in that room');
        confirmDecision(q, trust, entry, room, current);
        totals.reviews++;
        if (entry.event === 'publish') {
          if (entry.details.movement) {
            // The group activation owns exactly one playback position, verified by
            // the movement-approved event after all derived revisions are recorded.
            const groupRow = q.get('SELECT payload FROM output WHERE room=? AND sequence=?',
              room, entry.details.sequence);
            const groupPayload = groupRow && json(groupRow.payload, 'movement output');
            agreement(groupPayload?.movement === entry.details.movement &&
              groupPayload.items.some(item => item.cue === entry.reference &&
                item.revision === entry.details.revision && item.digest === entry.details.digest),
              'Movement publication event does not match its atomic group position');
          } else {
            verifyPosition(q, room, entry, ++totals.sequence, entry.details.revision);
          }
          current.published = entry.details.revision;
        }
        break;
      case 'withdraw': {
        const edition = loadEdition(q, room, entry.reference, entry.details.revision);
        const decided = reviewedAt(q, room, entry.reference, entry.details.revision);
        agreement(current?.published === entry.details.revision && edition.digest === entry.details.digest &&
          decided !== null && decided <= entry.occurred,
          'Withdrawal was not for the published edition');
        verifyPosition(q, room, entry, ++totals.sequence, null);
        current.published = null;
        break;
      }
      case 'access-blocked':
        verifyControl(q, room, entry, blocked);
        break;
      case 'movement-submitted': {
        const row = q.get('SELECT * FROM movements WHERE room=? AND movement=?', room, entry.reference);
        agreement(row && row.principal === entry.actor && row.created === entry.occurred &&
          row.digest === entry.details.digest && row.plan === stable(entry.details.plan) &&
          entry.details.digest === movementDigest(room, entry.details.plan),
          'Movement group does not match its submitted ledger record');
        totals.movements++;
        break;
      }
      case 'movement-rejected': {
        const row = q.get('SELECT * FROM movements WHERE room=? AND movement=?', room, entry.reference);
        agreement(row?.status === 'rejected' && row.reviewer === entry.actor &&
          row.decided === entry.occurred && row.decision === 'reject' &&
          row.digest === entry.details.digest && row.sequence === null,
          'Movement rejection does not match its stored decision');
        break;
      }
      case 'movement-approved': {
        const row = q.get('SELECT * FROM movements WHERE room=? AND movement=?', room, entry.reference);
        agreement(row?.status === 'applied' && row.reviewer === entry.actor &&
          row.decided === entry.occurred && row.decision === 'publish' &&
          row.digest === entry.details.digest && row.sequence === entry.details.sequence,
          'Movement approval does not match its stored result');
        const output = q.get('SELECT * FROM output WHERE room=? AND sequence=?', room, entry.details.sequence);
        agreement(output?.kind === 'movement' && output.cue === null && output.revision === null &&
          output.occurred === entry.occurred, 'Movement did not create one atomic playback position');
        const payload = json(output.payload, 'movement output payload');
        agreement(payload.movement === entry.reference &&
          stable(payload.items) === stable(entry.details.items),
          'Atomic movement position differs from the approved group');
        ++totals.sequence;
        break;
      }
      case 'operation':
        agreement(historicalGrant(trust, room, entry.actor,
          { draft: 'writer', decide: 'reviewer', withdraw: 'operator', block: 'operator',
            move: 'writer', 'move-decide': 'reviewer' }[entry.details.action],
          entry.occurred, blocked), 'Operation record does not have its original role');
        verifyOperation(q, room, entry);
        totals.operations++;
        break;
      default:
        agreement(false, 'Room ledger contains an unknown event');
    }
  });
  const rows = q.all('SELECT cue,latest,published FROM cues WHERE room=?', room);
  agreement(rows.length === cues.size && rows.every(row => {
    const known = cues.get(row.cue);
    return known?.latest === row.latest && known.published === row.published;
  }), 'Current cue state does not match recorded decisions');
  const counts = {
    editions: q.get('SELECT count(*) AS n FROM editions WHERE room=?', room).n,
    reviews: q.get('SELECT count(*) AS n FROM reviews WHERE room=?', room).n,
    operations: q.get('SELECT count(*) AS n FROM operations WHERE room=?', room).n,
    sequence: q.get('SELECT count(*) AS n FROM output WHERE room=?', room).n,
    movements: q.get('SELECT count(*) AS n FROM movements WHERE room=?', room).n,
  };
  agreement(blocked.size === q.get('SELECT count(*) AS n FROM blocked WHERE room=?', room).n &&
    stable(counts) === stable(totals) && q.get('SELECT sequence FROM rooms WHERE name=?', room)?.sequence === totals.sequence,
  'Store contains room data without verified ledger events');
  return { ...verified, ...totals, blocked: blocked.size, cues: cues.size };
}
