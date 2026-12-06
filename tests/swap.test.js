import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { frame } from '../console/frame.js';
import { syncPlayer } from '../console/player.js';
import { digest } from '../protocol/value.js';
import { caption, createFixture, MAIN, publish } from './harness.js';

const EARLY = [2000, 6000];
const LATE = [9000, 13000];
const EXTRA = [15000, 17000];

function seedPair(scene) {
  const opening = publish(scene, { cue: 'opening', base: 0, startMs: EARLY[0], endMs: EARLY[1], text: 'Original opening line' });
  const closing = publish(scene, { cue: 'closing', base: 0, startMs: LATE[0], endMs: LATE[1], text: 'Original closing line' });
  return { opening, closing };
}

function swapPlan(pair, id = 'swap-slots') {
  return {
    movement: id,
    items: [
      { cue: 'opening', revision: pair.opening.revision, digest: pair.opening.digest, startMs: LATE[0], endMs: LATE[1] },
      { cue: 'closing', revision: pair.closing.revision, digest: pair.closing.digest, startMs: EARLY[0], endMs: EARLY[1] },
    ],
  };
}

test('grouped swap is prepared invisibly, inspectable with exact dependencies, and applied as one position', t => {
  const scene = createFixture(t);
  const pair = seedPair(scene);
  const room = scene.trust.rooms.get(MAIN);

  const before = scene.frame();
  assert.equal(before.cursor.after, 2);
  assert.deepEqual(before.captions.map(item => item.cue), ['opening', 'closing']);
  assert.equal(frame(before, room, 4000).caption.cue, 'opening');
  assert.equal(frame(before, room, 11000).caption.cue, 'closing');

  const prepared = scene.move(swapPlan(pair), 'move-swap-1').result;
  assert.equal(prepared.status, 'prepared');
  assert.match(prepared.digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual(prepared.items.map(item => item.cue), ['opening', 'closing']);

  // Preparation only records the plan: the live programme and sequence do not move.
  assert.equal(scene.frame().cursor.after, 2);
  assert.deepEqual(scene.frame().captions.map(item => [item.cue, item.startMs, item.endMs]),
    [['opening', EARLY[0], EARLY[1]], ['closing', LATE[0], LATE[1]]]);

  const view = scene.movement('swap-slots').result;
  assert.equal(view.status, 'prepared');
  assert.equal(view.effectiveStatus, 'prepared');
  assert.equal(view.combination.valid, true);
  const opening = view.items.find(item => item.cue === 'opening');
  assert.equal(opening.bound.revision, pair.opening.revision);
  assert.equal(opening.bound.digest, pair.opening.digest);
  assert.equal(opening.bound.text, 'Original opening line');
  assert.deepEqual([opening.bound.startMs, opening.bound.endMs], EARLY);
  assert.deepEqual([opening.target.startMs, opening.target.endMs], LATE);
  assert.equal(opening.bindingCurrent, true);
  const closing = view.items.find(item => item.cue === 'closing');
  assert.deepEqual([closing.bound.startMs, closing.bound.endMs], LATE);
  assert.deepEqual([closing.target.startMs, closing.target.endMs], EARLY);

  const queue = scene.movements('prepared').result;
  assert.equal(queue.items[0].movement, 'swap-slots');
  assert.deepEqual(queue.items[0].cues, ['opening', 'closing']);
  assert.equal(scene.movements('applied').result.items.length, 0);

  // The account owner that prepared the plan cannot review it; the plan digest binds the exact document.
  assert.throws(() => scene.moveDecide(prepared, 'publish', 'same-owner'), { code: 'separation' });
  assert.throws(() => scene.moveDecide({ movement: 'swap-slots', digest: '1'.repeat(64) }),
    { code: 'movement-binding' });
  assert.throws(() => scene.act('editor', MAIN, 'movement', { movement: 'swap-slots' }),
    { code: 'forbidden' });

  const approved = scene.moveDecide(prepared, 'publish').result;
  assert.equal(approved.decision, 'publish');
  assert.equal(approved.sequence, 3);
  const movedOpening = approved.items.find(item => item.cue === 'opening');
  const movedClosing = approved.items.find(item => item.cue === 'closing');
  assert.equal(movedOpening.basedOn, pair.opening.revision);
  assert.equal(movedOpening.revision, 2);
  assert.match(movedOpening.digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual([movedOpening.startMs, movedOpening.endMs], LATE);
  assert.equal(movedClosing.revision, 2);
  assert.deepEqual([movedClosing.startMs, movedClosing.endMs], EARLY);

  const after = scene.frame();
  assert.equal(after.cursor.after, 3);
  assert.deepEqual(after.captions.map(item => [item.cue, item.startMs, item.endMs, item.text]), [
    ['closing', EARLY[0], EARLY[1], 'Original closing line'],
    ['opening', LATE[0], LATE[1], 'Original opening line'],
  ]);
  assert.equal(frame(after, room, 4000).caption.cue, 'closing');
  assert.equal(frame(after, room, 5999).caption.cue, 'closing');
  assert.equal(frame(after, room, 6000).caption, null);
  assert.equal(frame(after, room, 9000).caption.cue, 'opening');
  assert.equal(frame(after, room, 12999).caption.cue, 'opening');

  const health = scene.audit();
  assert.equal(health.sequence, 3);
  assert.equal(health.movements, 1);
  assert.equal(health.editions, 4);
  assert.equal(health.reviews, 4);
  assert.deepEqual(scene.audit(MAIN, health.head), health);

  const delivery = scene.act('manager', MAIN, 'delivery', { after: 2, limit: 8 }).result;
  const movementEvent = delivery.events.find(event => event.action === 'movement');
  assert.ok(movementEvent);
  assert.equal(movementEvent.sequence, 3);
  assert.equal(movementEvent.movement, 'swap-slots');
  assert.deepEqual(movementEvent.items.map(item => item.cue), ['opening', 'closing']);

  assert.throws(() => scene.moveDecide(prepared, 'publish'), { code: 'movement-decided' });
  assert.throws(() => scene.movement('missing-group'), { code: 'movement-missing' });
});

test('a correction approved during preparation stale the old movement; a re-based movement on the real manuscript applies and keeps the correction and unrelated publishes', t => {
  const scene = createFixture(t);
  const pair = seedPair(scene);

  // The old one-at-a-time way: relocating opening into closing's slot overlaps
  // the still-published closing and the independent review rejects it.
  const naive = scene.draft(
    { cue: 'opening', base: 1, startMs: LATE[0], endMs: LATE[1], text: 'Original opening line' },
    'naive-relocate');
  const readiness = scene.act('independent', MAIN, 'readiness', { cue: 'opening', revision: 2 }).result;
  assert.equal(readiness.overlaps[0].cue, 'closing');
  assert.throws(() => scene.decide(naive.result, 'publish'), { code: 'overlap' });
  const naiveReject = scene.decide(naive.result, 'reject').result;
  assert.equal(naiveReject.decision, 'reject');
  assert.equal(scene.frame().cursor.after, 2);

  // First grouped movement binds the two originally approved contents.
  const firstPlan = swapPlan(pair, 'swap-with-correction');
  const first = scene.move(firstPlan, 'move-first').result;
  assert.equal(scene.movement('swap-with-correction').result.effectiveStatus, 'prepared');

  // Rehearsal text correction reaches its independent review while the group is pending.
  const corrected = scene.draft(
    { cue: 'opening', base: 2, startMs: EARLY[0], endMs: EARLY[1], text: 'Corrected opening line' },
    'correction-draft');
  const correctionDecision = scene.decide(corrected.result, 'publish').result;
  assert.equal(correctionDecision.sequence, 3);
  assert.equal(scene.frame().captions[0].text, 'Corrected opening line');

  // The prepared group is now visibly no longer applicable.
  const staleView = scene.movement('swap-with-correction').result;
  assert.equal(staleView.effectiveStatus, 'stale');
  const openingState = staleView.items.find(item => item.cue === 'opening');
  assert.equal(openingState.bindingCurrent, false);
  assert.equal(openingState.supersededRevision, 3);
  assert.equal(openingState.current.revision, 3);
  const staleQueue = scene.movements('stale').result;
  assert.deepEqual(staleQueue.items.map(item => item.movement), ['swap-with-correction']);

  // The stale plan cannot be forced through with its old digest/approval.
  assert.throws(() => scene.moveDecide(first, 'publish'), { code: 'movement-stale' });
  // The reviewer closes the no-longer-applicable movement with a recorded rejection.
  const closed = scene.moveDecide(first, 'reject').result;
  assert.equal(closed.decision, 'reject');
  assert.equal(closed.sequence, null);
  assert.equal(scene.movement('swap-with-correction').result.status, 'rejected');

  // An unrelated sentence keeps publishing independently while the swap todo is open.
  const interlude = publish(scene, {
    cue: 'interlude', base: 0, startMs: EXTRA[0], endMs: EXTRA[1], text: 'Unrelated interlude line',
  });
  assert.equal(interlude.cue, 'interlude');
  assert.equal(scene.frame().cursor.after, 4);

  // Second movement is prepared from the then-current real manuscript: the
  // corrected opening revision and the unchanged closing revision.
  const realPair = { opening: corrected.result, closing: pair.closing };
  const secondPlan = swapPlan(realPair, 'swap-on-real-manuscript');
  const second = scene.move(secondPlan, 'move-second').result;
  const secondView = scene.movement('swap-on-real-manuscript').result;
  assert.equal(secondView.effectiveStatus, 'prepared');
  assert.equal(secondView.combination.valid, true);
  const secondOpening = secondView.items.find(item => item.cue === 'opening');
  assert.equal(secondOpening.bound.revision, 3);
  assert.equal(secondOpening.bound.text, 'Corrected opening line');

  const applied = scene.moveDecide(second, 'publish').result;
  assert.equal(applied.sequence, 5);
  const movedOpening = applied.items.find(item => item.cue === 'opening');
  assert.equal(movedOpening.basedOn, 3);
  assert.equal(movedOpening.revision, 4);
  assert.deepEqual([movedOpening.startMs, movedOpening.endMs], LATE);
  const movedClosing = applied.items.find(item => item.cue === 'closing');
  assert.equal(movedClosing.revision, 2);
  assert.deepEqual([movedClosing.startMs, movedClosing.endMs], EARLY);

  const finalState = scene.frame();
  assert.equal(finalState.cursor.after, 5);
  assert.deepEqual(finalState.captions.map(item => [item.cue, item.revision, item.startMs, item.endMs, item.text]), [
    ['closing', 2, EARLY[0], EARLY[1], 'Original closing line'],
    ['opening', 4, LATE[0], LATE[1], 'Corrected opening line'],
    ['interlude', 1, EXTRA[0], EXTRA[1], 'Unrelated interlude line'],
  ]);
  const room = scene.trust.rooms.get(MAIN);
  assert.equal(frame(finalState, room, 4000).caption.text, 'Original closing line');
  assert.equal(frame(finalState, room, 11000).caption.text, 'Corrected opening line');
  assert.equal(frame(finalState, room, 16000).caption.text, 'Unrelated interlude line');

  const health = scene.audit();
  assert.equal(health.sequence, 5);
  assert.equal(health.movements, 2);
  assert.equal(health.editions, 7);
  assert.equal(health.reviews, 7);
  const delivery = scene.act('manager', MAIN, 'delivery', { after: 0, limit: 16 }).result;
  assert.deepEqual(delivery.events.map(event => event.action),
    ['published', 'published', 'published', 'published', 'movement']);
  assert.equal(delivery.events[4].movement, 'swap-on-real-manuscript');
  assert.deepEqual(scene.audit(MAIN, health.head), health);
});

test('two player state files at different cursors receive the group as one atomic batch over HTTP', async t => {
  const scene = createFixture(t, { now: Date.now(), retention: 8 });
  const pair = seedPair(scene);
  const url = await scene.open();
  const room = scene.trust.rooms.get(MAIN);
  const playerA = join(scene.base, 'player-a.json');
  const playerB = join(scene.base, 'player-b.json');
  const syncA = op => { scene.set(Date.now()); return syncPlayer(playerA, url, scene.keys.screen, room, op); };
  const syncB = op => { scene.set(Date.now()); return syncPlayer(playerB, url, scene.keys.screen, room, op); };

  // Screen A is an established player parked at the original programme cursor.
  const originalA = await syncA('a-initial');
  assert.equal(originalA.mode, 'replace');
  assert.equal(originalA.cursor.after, 2);
  assert.deepEqual(originalA.captions.map(item => item.cue), ['opening', 'closing']);
  assert.equal(frame(originalA, room, 4000).caption.text, 'Original opening line');
  assert.equal(frame(originalA, room, 11000).caption.text, 'Original closing line');

  const plan = swapPlan(pair, 'swap-http-players');
  const prepared = scene.move(plan, 'move-http').result;

  // During preparation every sync still serves the original complete pair.
  const preparing = scene.frame();
  assert.equal(preparing.cursor.after, 2);
  assert.deepEqual(preparing.captions.map(item => [item.cue, item.startMs]),
    [['opening', EARLY[0]], ['closing', LATE[0]]]);

  const approved = scene.moveDecide(prepared).result;
  assert.equal(approved.sequence, 3);

  // The incremental wire from A's old cursor is a single group change carrying
  // both cues at the same sequence position.
  const token = digest(['tour-captions.playback.v1', scene.trust.digest, MAIN, 2]);
  const delta = scene.act('screen', MAIN, 'playback', { after: 2, token }).result;
  assert.equal(delta.mode, 'apply');
  assert.equal(delta.cursor.after, 3);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].movement, 'swap-http-players');
  assert.equal(delta.changes[0].sequence, 3);
  assert.deepEqual(delta.changes[0].items.map(item => item.cue), ['opening', 'closing']);
  assert.equal(delta.changes[0].items[0].caption.text, 'Original opening line');

  // A catches up in one successful sync; the local snapshot jumps from the old
  // pair straight to the swapped pair and is persisted atomically.
  const caughtA = await syncA('a-catch-up');
  assert.equal(caughtA.mode, 'apply');
  assert.equal(caughtA.cursor.after, 3);
  assert.deepEqual(caughtA.captions.map(item => [item.cue, item.startMs, item.endMs]),
    [['closing', EARLY[0], EARLY[1]], ['opening', LATE[0], LATE[1]]]);
  assert.equal(frame(caughtA, room, 4000).caption.cue, 'closing');
  assert.equal(frame(caughtA, room, 11000).caption.cue, 'opening');

  // Screen B is a freshly connected player after activation: it takes the whole
  // consistent snapshot instead of any intermediate state.
  const freshWire = scene.act('screen', MAIN, 'playback', { after: null, token: null }).result;
  assert.equal(freshWire.mode, 'replace');
  assert.equal(freshWire.reason, 'initial');
  const freshB = await syncB('b-first-connect');
  assert.equal(freshB.mode, 'replace');
  assert.equal(freshB.cursor.after, 3);
  assert.deepEqual(freshB.captions.map(item => [item.cue, item.revision, item.startMs]),
    [['closing', 2, EARLY[0]], ['opening', 2, LATE[0]]]);
  assert.equal(frame(freshB, room, 4000).caption.text, 'Original closing line');
  assert.equal(frame(freshB, room, 11000).caption.text, 'Original opening line');

  // A second sync from each settled state is a no-op convergence at the head.
  const againA = await syncA('a-idle');
  assert.equal(againA.mode, 'apply');
  assert.deepEqual(againA.captions.map(item => item.cue), ['closing', 'opening']);
});

test('movement input and whole-combination validation reject invalid groups before anything is stored', t => {
  const scene = createFixture(t);
  const pair = seedPair(scene);

  assert.throws(() => scene.move({ movement: 'bad', items: [] }, 'm-empty'), { code: 'array' });
  assert.throws(() => scene.move({ movement: 'bad', items: [
    { cue: 'opening', revision: 1, digest: pair.opening.digest, startMs: EARLY[0], endMs: EARLY[1] },
  ] }, 'm-one'), { code: 'array' });
  assert.throws(() => scene.move({ movement: 'BadId', items: swapPlan(pair).items }, 'm-id'),
    { code: 'identifier' });
  assert.throws(() => scene.move({ ...swapPlan(pair), extra: true }, 'm-extra'), { code: 'shape' });
  const duplicated = swapPlan(pair, 'dup-cues');
  duplicated.items = [duplicated.items[0], duplicated.items[0]];
  assert.throws(() => scene.move(duplicated, 'm-dup'), { code: 'duplicate' });

  // Targets inside the group overlap each other.
  const within = { movement: 'within-overlap', items: [
    { cue: 'opening', revision: pair.opening.revision, digest: pair.opening.digest, startMs: 2000, endMs: 6000 },
    { cue: 'closing', revision: pair.closing.revision, digest: pair.closing.digest, startMs: 5000, endMs: 7000 },
  ] };
  assert.throws(() => scene.move(within, 'm-within'), { code: 'overlap' });

  // A target overlaps an unrelated published cue outside the group.
  publish(scene, caption('interlude', 0, EXTRA[0], EXTRA[1], 'Outside line'));
  const outsider = { movement: 'outside-overlap', items: [
    { cue: 'opening', revision: pair.opening.revision, digest: pair.opening.digest, startMs: EXTRA[0], endMs: EXTRA[1] },
    { cue: 'closing', revision: pair.closing.revision, digest: pair.closing.digest, startMs: EARLY[0], endMs: EARLY[1] },
  ] };
  assert.throws(() => scene.move(outsider, 'm-outside'), { code: 'overlap' });

  // Binding a revision that is no longer published is rejected at preparation.
  publish(scene, caption('opening', 1, EARLY[0], EARLY[1], 'Replacement opening'));
  const staleBinding = swapPlan(pair, 'stale-binding');
  assert.throws(() => scene.move(staleBinding, 'm-stale-binding'), { code: 'movement-stale' });

  // Unknown cue and bad digest are rejected.
  assert.throws(() => scene.move({ movement: 'ghost', items: [
    { cue: 'ghost', revision: 1, digest: 'a'.repeat(64), startMs: 1000, endMs: 2000 },
    { cue: 'closing', revision: pair.closing.revision, digest: pair.closing.digest, startMs: EARLY[0], endMs: EARLY[1] },
  ] }, 'm-ghost'), { code: 'cue-missing' });
  assert.throws(() => scene.move({ movement: 'bad-digest', items: [
    { cue: 'opening', revision: 2, digest: '0'.repeat(64), startMs: LATE[0], endMs: LATE[1] },
    { cue: 'closing', revision: pair.closing.revision, digest: pair.closing.digest, startMs: EARLY[0], endMs: EARLY[1] },
  ] }, 'm-bad-digest'), { code: 'edition-binding' });

  assert.equal(scene.movements('any').result.items.length, 0);
  assert.equal(scene.audit().movements, 0);
});

test('blocked submitter cannot activate a prepared movement and the programme stays on the old pair', t => {
  const scene = createFixture(t);
  const pair = seedPair(scene);
  const plan = swapPlan(pair, 'blocked-move');
  const prepared = scene.move(plan, 'move-blocked-prepare').result;

  scene.act('manager', MAIN, 'block', { principal: 'editor', reason: 'lost-device' }, 'block-editor-move');
  assert.throws(() => scene.moveDecide(prepared, 'publish'), { code: 'author-blocked' });
  // The plan remains inspectable and the programme stays on the original pair.
  assert.equal(scene.movement('blocked-move').result.effectiveStatus, 'prepared');
  const live = scene.frame();
  assert.equal(live.cursor.after, 2);
  assert.deepEqual(live.captions.map(item => item.cue), ['opening', 'closing']);
  assert.equal(scene.audit().movements, 1);
});

test('signed movement submission and decision retry return the original result without duplicating effects', t => {
  const scene = createFixture(t);
  const pair = seedPair(scene);
  const plan = swapPlan(pair, 'replay-move');

  const submitPacket = scene.envelope('editor', MAIN, 'move', plan, 'move-fixed-op');
  const first = scene.api.request(submitPacket, 'move');
  assert.equal(first.result.movement, 'replay-move');
  const retry = scene.api.request(
    scene.envelope('editor', MAIN, 'move', plan, 'move-fixed-op'), 'move');
  assert.equal(retry.replay, true);
  assert.deepEqual(retry.result, first.result);
  assert.equal(scene.audit().movements, 1);

  const decisionPacket = { movement: 'replay-move', digest: first.result.digest, decision: 'publish' };
  const decisionFirst = scene.api.request(
    scene.envelope('independent', MAIN, 'move-decide', decisionPacket, 'decide-fixed-op'), 'move-decide');
  assert.equal(decisionFirst.result.sequence, 3);
  const decisionRetry = scene.api.request(
    scene.envelope('independent', MAIN, 'move-decide', decisionPacket, 'decide-fixed-op'), 'move-decide');
  assert.equal(decisionRetry.replay, true);
  assert.deepEqual(decisionRetry.result, decisionFirst.result);

  assert.equal(scene.frame().cursor.after, 3);
  assert.equal(scene.audit().movements, 1);
  assert.equal(scene.audit().sequence, 3);
});
