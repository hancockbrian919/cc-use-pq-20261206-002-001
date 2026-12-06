import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { syncPlayer } from '../console/player.js';
import { service } from '../gateway/service.js';
import { stable } from '../protocol/value.js';
import { caption, createFixture, EPOCH, MAIN, publish, SIDE } from './harness.js';

function revise(path, sql, ...args) {
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare(sql).run(...args).changes, 1);
  } finally {
    db.close();
  }
}

test('different database handles produce one operation result and do not expose rejected writes', t => {
  const scene = createFixture(t);
  const other = service(scene.database, scene.clock);
  try {
    const first = scene.draft(caption(), 'op');
    const same = scene.envelope('editor', MAIN, 'draft', caption(), 'op');
    const second = other.request(same, 'draft');
    assert.deepEqual(second, { ...first, replay: true });
    const changed = scene.envelope('editor', MAIN, 'draft', caption('other'), 'op');
    assert.throws(() => other.request(changed, 'draft'), { code: 'operation-conflict' });
    const crossRoom = scene.envelope('editor', SIDE, 'draft', caption(), 'op');
    assert.throws(() => other.request(crossRoom, 'draft'), { code: 'operation-conflict' });
    scene.step(50);
    scene.decide(first.result);
    const head = scene.audit();
    scene.set(EPOCH + 20);
    assert.throws(() => scene.act('screen', MAIN, 'playback', { after: null, token: null }), { code: 'clock' });
    scene.set(EPOCH + 60);
    assert.deepEqual(scene.audit(MAIN, head.head), head);
    assert.equal(scene.frame().captions.length, 1);
  } finally {
    other.close();
  }
});

test('player state files resume after restart and never replay a withdrawn revision', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const playerPath = join(scene.base, 'player-state.json');
  let url = await scene.open();
  const room = scene.trust.rooms.get(MAIN);
  const sync = op => syncPlayer(playerPath, url, scene.keys.screen, room, op);
  const original = await sync('initial');
  assert.equal(original.mode, 'replace');
  assert.deepEqual(original.captions, []);
  publish(scene);
  const visible = await sync('after-publish');
  assert.equal(visible.mode, 'apply');
  assert.equal(visible.cursor.after, 1);
  if (process.platform !== 'win32') assert.equal(statSync(playerPath).mode & 0o777, 0o600);
  publish(scene, caption('opening', 1, 100, 2400, 'Never display on return'));
  scene.act('manager', MAIN, 'withdraw', { cue: 'opening', revision: 2 });
  url = await scene.restart();
  const restarted = await sync('after-reopen');
  assert.deepEqual(restarted.captions, []);
  assert.equal(restarted.cursor.after, 3);
  const serialized = readFileSync(playerPath, 'utf8');
  assert.ok(!serialized.includes('Never display'));
  assert.ok(!serialized.includes('Synthetic performance line'));
  assert.equal(scene.audit().sequence, 3);
});

test('player state progresses only on a successful same-room sync and holds an exclusive local lock', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  const file = join(scene.base, 'screen.json');
  const room = scene.trust.rooms.get(MAIN);
  const use = (active = room, operation = 'sync') => syncPlayer(file, url, scene.keys.screen, active, operation);
  await use();
  const saved = readFileSync(file, 'utf8');
  const lock = file + '.lock';
  writeFileSync(lock, 'another player', { mode: 0o600 });
  await assert.rejects(use(room, 'busy'), { code: 'EEXIST' });
  assert.equal(readFileSync(lock, 'utf8'), 'another player');
  unlinkSync(lock);
  await assert.rejects(use(scene.trust.rooms.get(SIDE), 'wrong-room'), { code: 'player-binding' });
  scene.act('manager', MAIN, 'block', { principal: 'screen', reason: 'lost-device' });
  await assert.rejects(use(room, 'blocked'), { code: 'principal-blocked' });
  assert.equal(readFileSync(file, 'utf8'), saved);
});

test('journal inspection verifies publication, data integrity and independent room anchors', t => {
  const scene = createFixture(t);
  const cue = publish(scene);
  publish(scene, caption('sidebar'), SIDE);
  scene.act('manager', MAIN, 'withdraw', { cue: cue.cue, revision: cue.revision });
  const health = scene.audit();
  const other = scene.audit(SIDE);
  assert.notEqual(health.head, other.head);
  assert.throws(() => scene.audit(MAIN, other.head), { code: 'audit-anchor' });
  const first = scene.act('manager', MAIN, 'audit', { after: 0, limit: 1 }).result;
  assert.ok(first.hasMore);
  assert.equal(first.events[0].event, 'draft');
  const following = scene.act('manager', MAIN, 'audit', { after: first.next, limit: 1 }).result;
  assert.equal(following.events[0].event, 'operation');
  assert.ok(!stable(following).includes(caption().text));
  revise(scene.database, 'UPDATE rooms SET sequence=? WHERE name=?', 0, MAIN);
  assert.throws(() => scene.audit(MAIN, health.head), { code: 'ledger-projection' });
  assert.deepEqual(scene.audit(SIDE, other.head), other);
});

test('a changed edition, journal row or stored operation cannot masquerade as the original history', t => {
  const scene = createFixture(t);
  publish(scene);
  const result = scene.audit();
  revise(scene.database, 'UPDATE editions SET words=? WHERE room=? AND cue=? AND revision=?', 'Altered local data', MAIN, 'opening', 1);
  assert.throws(() => scene.frame(), { code: 'cue-integrity' });
  assert.throws(() => scene.audit(), { code: 'cue-integrity' });
  revise(scene.database, 'UPDATE editions SET words=? WHERE room=? AND cue=? AND revision=?', caption().text, MAIN, 'opening', 1);
  assert.deepEqual(scene.audit(MAIN, result.head), result);
  const { result: next } = scene.draft(caption('other', 0, 5000, 8000), 'replay-after-edit');
  assert.equal(next.revision, 1);
  revise(scene.database, 'UPDATE operations SET result=? WHERE principal=? AND operation=?', '{}', 'editor', 'replay-after-edit');
  assert.throws(() => scene.draft(caption('other', 0, 5000, 8000), 'replay-after-edit'), { code: 'operation-integrity' });
  assert.throws(() => scene.audit(), { code: 'ledger-projection' });
  revise(scene.database, "UPDATE audit SET details='{}' WHERE room=? AND number=1", MAIN);
  assert.throws(() => scene.audit(), { code: 'audit-integrity' });
});
