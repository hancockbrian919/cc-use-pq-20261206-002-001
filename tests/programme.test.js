import assert from 'node:assert/strict';
import test from 'node:test';
import { frame } from '../console/frame.js';
import { caption, createFixture, MAIN, publish, SIDE } from './harness.js';

test('publishing requires authorized review of the current exact draft by an independent account owner', t => {
  const scene = createFixture(t);
  const { result } = scene.draft(caption());
  assert.deepEqual(scene.frame().captions, []);
  const proposed = { ...result, decision: 'publish' };
  assert.throws(() => scene.act('editor', MAIN, 'decide', proposed), { code: 'forbidden' });
  assert.throws(() => scene.act('same-owner', MAIN, 'decide', proposed), { code: 'separation' });
  assert.throws(() => scene.decide({ ...result, digest: '1'.repeat(64) }), { code: 'edition-binding' });
  const { result: updated } = scene.draft(caption('opening', 1, 100, 2400, 'New synthetic line'));
  assert.throws(() => scene.decide(result), { code: 'revision-conflict' });
  assert.equal(scene.decide(updated).result.sequence, 1);
  assert.equal(scene.frame().captions[0].text, 'New synthetic line');
  const archived = scene.act('independent', MAIN, 'inspect', { cue: 'opening', revision: 1 }).result;
  assert.equal(archived.revision, 1);
  assert.equal(archived.published, 2);
  assert.equal(archived.decision, null);
  assert.equal(scene.audit().editions, 2);
});

test('rejection leaves old publication until another independently reviewed replacement', t => {
  const scene = createFixture(t);
  const before = publish(scene);
  const active = scene.frame();
  const { result: failed } = scene.draft(caption('opening', 1, 0, 2500, 'Rejected text only'));
  const decision = scene.decide(failed, 'reject').result;
  assert.equal(decision.sequence, null);
  assert.equal(scene.frame().captions[0].digest, before.digest);
  assert.deepEqual(scene.frame(active.cursor).changes, []);
  const inspected = scene.act('independent', MAIN, 'inspect', { cue: 'opening', revision: null }).result;
  assert.equal(inspected.revision, 2);
  assert.equal(inspected.decision.disposition, 'reject');
  assert.equal(inspected.published, 1);
  const approved = publish(scene, caption('opening', 2, 1000, 3400, 'Valid replacement'));
  const next = scene.frame(active.cursor);
  assert.equal(next.changes.length, 1);
  assert.equal(next.changes[0].caption.digest, approved.digest);
  assert.equal(scene.audit().reviews, 3);
});

test('programme time is bounded and overlapping decisions are rejected atomically', t => {
  const scene = createFixture(t);
  for (const body of [
    caption('outside', 0, 0, 80_001),
    caption('inverted', 0, 4000, 1000),
    caption('long', 0, 0, 45_001),
  ]) {
    assert.throws(() => scene.draft(body), error => ['integer', 'caption-interval'].includes(error.code));
  }
  assert.equal(scene.audit().operations, 0);
  publish(scene, caption('opening', 0, 1000, 3000));
  const { result: overlaps } = scene.draft(caption('second', 0, 2800, 4000));
  const expected = scene.act('independent', MAIN, 'readiness', { cue: 'second', revision: 1 }).result;
  assert.equal(expected.canReview, true);
  assert.equal(expected.overlaps[0].cue, 'opening');
  assert.throws(() => scene.decide(overlaps), { code: 'overlap' });
  assert.equal(scene.frame().cursor.after, 1);
  publish(scene, caption('second', 1, 3000, 4000));
  const state = scene.frame();
  assert.equal(state.captions.length, 2);
  assert.equal(frame(state, scene.trust.rooms.get(MAIN), 100).nextChangeAt, 1000);
  assert.equal(frame(state, scene.trust.rooms.get(MAIN), 2999).caption.cue, 'opening');
  assert.equal(frame(state, scene.trust.rooms.get(MAIN), 3000).caption.cue, 'second');
  assert.equal(frame(state, scene.trust.rooms.get(MAIN), 4000).caption, null);
});

test('withdrawal applies only to the currently visible revision and never returns hidden bodies', t => {
  const scene = createFixture(t);
  publish(scene);
  const checkpoint = scene.frame();
  publish(scene, caption('opening', 1, 0, 2600, 'Never return this offline revision'));
  assert.throws(() => scene.act('manager', MAIN, 'withdraw', { cue: 'opening', revision: 1 }),
    { code: 'publication-conflict' });
  const { result } = scene.act('manager', MAIN, 'withdraw', { cue: 'opening', revision: 2 });
  assert.equal(result.sequence, 3);
  const current = scene.frame(checkpoint.cursor);
  assert.equal(current.mode, 'apply');
  assert.deepEqual(current.changes, [{ cue: 'opening', sequence: 3, caption: null }]);
  assert.ok(!JSON.stringify(current).includes('Never return'));
  assert.deepEqual(scene.frame().captions, []);
  const old = scene.act('independent', MAIN, 'inspect', { cue: 'opening', revision: 2 }).result;
  assert.equal(old.decision.disposition, 'publish');
  assert.equal(old.published, null);
  assert.equal(scene.audit().sequence, 3);
});

test('rooms independently advance and cross-room cursors or grants cannot be borrowed', t => {
  const scene = createFixture(t);
  publish(scene);
  publish(scene, caption('opening', 0, 0, 2000, 'Other room text'), SIDE);
  const state = scene.frame();
  assert.equal(state.cursor.after, scene.frame(undefined, SIDE).cursor.after);
  assert.notEqual(state.cursor.token, scene.frame(undefined, SIDE).cursor.token);
  assert.throws(() => scene.frame(state.cursor, SIDE), { code: 'cursor' });
  assert.throws(() => scene.act('other-screen', MAIN, 'playback', { after: null, token: null }), { code: 'forbidden' });
  assert.throws(() => scene.act('screen', MAIN, 'inspect', { cue: 'opening', revision: null }), { code: 'forbidden' });
  assert.equal(scene.frame(undefined, SIDE).captions[0].text, 'Other room text');
});

test('operator activity lists revisions but excludes all cue bodies', t => {
  const scene = createFixture(t, { retention: 1 });
  publish(scene, caption('opening', 0, 0, 2000, 'One withheld synthetic line'));
  const start = scene.frame();
  publish(scene, caption('opening', 1, 0, 2000, 'New public line'));
  scene.act('manager', MAIN, 'withdraw', { cue: 'opening', revision: 2 });
  const status = scene.act('manager', MAIN, 'delivery', { after: 0, limit: 2 }).result;
  assert.equal(status.head, 3);
  assert.equal(status.visible, 0);
  assert.equal(status.oldestIncrementalCursor, 2);
  assert.equal(status.hasMore, true);
  assert.deepEqual(status.events.map(item => item.revision), [1, 2]);
  const last = scene.act('manager', MAIN, 'delivery', { after: status.next, limit: 2 }).result;
  assert.equal(last.events[0].action, 'withdrawn');
  assert.equal(last.events[0].actor, 'manager');
  assert.ok(!JSON.stringify(status).includes('withheld'));
  assert.deepEqual(scene.frame(start.cursor).captions, []);
  assert.equal(scene.frame(start.cursor).reason, 'behind-window');
});

test('reviewer rundown pages can show a waiting draft above a visible earlier revision', t => {
  const scene = createFixture(t);
  publish(scene, caption('first'));
  scene.draft(caption('first', 1, 0, 2300, 'Waiting for independent review'));
  publish(scene, caption('second', 0, 4000, 5000));
  const evaluate = (status, after, limit) => scene.act('independent', MAIN, 'rundown', { status, after, limit }).result;
  const page = evaluate('any', null, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.items[0].status, 'awaiting-review');
  assert.equal(page.items[0].latest.revision, 2);
  assert.equal(page.items[0].published.revision, 1);
  const second = evaluate('any', page.next, 1);
  assert.equal(second.hasMore, false);
  assert.equal(second.items[0].cue, 'second');
  assert.deepEqual(evaluate('rejected', null, 2).items, []);
});

test('terminal block stops a previously authorized writer and their unreviewed draft, in one room only', t => {
  const scene = createFixture(t);
  publish(scene);
  const { result: unreviewed } = scene.draft(caption('other', 0, 3500, 6000), 'before-block');
  const changed = scene.act('manager', MAIN, 'block', { principal: 'editor', reason: 'lost-device' }, 'block-editor');
  assert.equal(changed.result.alreadyBlocked, false);
  assert.equal(scene.act('manager', MAIN, 'block', { principal: 'editor', reason: 'lost-device' }, 'block-editor').replay, true);
  assert.throws(() => scene.draft(caption('other', 0, 3500, 6000), 'before-block'), { code: 'principal-blocked' });
  assert.throws(() => scene.decide(unreviewed), { code: 'author-blocked' });
  assert.equal(scene.frame().captions.length, 1);
  assert.equal(scene.draft(caption('other'), 'other-room', SIDE).result.revision, 1);
  assert.equal(scene.audit().blocked, 1);
  assert.equal(scene.audit(SIDE).blocked, 0);
});
