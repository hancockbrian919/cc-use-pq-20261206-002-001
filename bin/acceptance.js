import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submit } from '../console/client.js';
import { localDocument } from '../console/files.js';
import { syncPlayer } from '../console/player.js';
import { credentials, provision } from '../console/provision.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';

function plan(now) {
  const rooms = [
    { id: 'main-stage', durationMs: 30_000, retention: 2 },
    { id: 'workshop', durationMs: 60_000, retention: 4 },
  ];
  const actors = [['editor', 'writer'], ['reviewer', 'reviewer'], ['screen', 'player'], ['manager', 'operator']];
  return {
    version: 1, service: 'fictional-tour', rooms,
    principals: actors.map(([id, role]) => ({ id, name: id,
      grants: rooms.map(room => ({ room: room.id, role, from: now - 1000, until: now + 300_000 })) })),
  };
}

function change(previous, text) {
  return { cue: 'opening', base: previous, startMs: 0, endMs: 2400, text };
}

const base = mkdtempSync(join(tmpdir(), 'tour-captions-'));
const materials = join(base, 'materials');
const active = join(base, 'gateway.db');
const local = join(base, 'screen.json');
const planTime = Date.now();
provision(plan(planTime), materials);
const config = localDocument(join(materials, 'directory.json'));
const trusted = directory(config);
const open = id => credentials(localDocument(join(materials, id + '.credentials.json'), { private: true }), trusted);
const keys = Object.fromEntries(['editor', 'reviewer', 'screen', 'manager'].map(id => [id, open(id)]));
const main = trusted.rooms.get('main-stage');
let url;
const call = (id, room, action, op, input) => submit(url, keys[id], room, action, op, input);
const write = (op, payload) => call('editor', main.id, 'draft', op, payload);
const approve = (op, draft) => call('reviewer', main.id, 'decide', op, { ...draft, decision: 'publish' });
const play = op => syncPlayer(local, url, keys.screen, main, op);

createService(active, config);
let backing;
let server;
async function restart() {
  if (server) {
    await server.close();
    backing.close();
  }
  backing = service(active);
  server = await listen(backing);
  url = server.url;
}

try {
  await restart();
  const sent = change(0, 'Synthetic first caption');
  const { result: original } = await write('first-draft', sent);
  assert.equal((await write('first-draft', sent)).replay, true);
  assert.deepEqual((await play('first-poll')).captions, []);
  await approve('first-review', original);
  const visible = await play('second-poll');
  assert.equal(visible.captions[0].text, sent.text);

  const { result: edited } = await write('new-draft', change(1, 'Synthetic revised caption'));
  assert.equal((await play('draft-not-visible')).captions[0].revision, 1);
  await approve('new-review', edited);
  const { result: withdrawn } = await call('manager', main.id, 'withdraw', 'remove', { cue: 'opening', revision: 2 });
  assert.equal(withdrawn.sequence, 3);
  await restart();
  const caughtUp = await play('catch-up');
  assert.deepEqual(caughtUp.captions, []);
  assert.equal(caughtUp.cursor.after, 3);
  const { result: audit } = await call('manager', main.id, 'verify', 'inspect-room', { head: null });
  assert.equal(audit.sequence, 3);
  await call('manager', main.id, 'block', 'retire-screen', { principal: 'screen', reason: 'lost-device' });
  await assert.rejects(play('blocked-screen'), { code: 'principal-blocked' });
  const untouched = await call('screen', 'workshop', 'playback', 'workshop-poll', { after: null, token: null });
  assert.deepEqual(untouched.result.captions, []);
  process.stdout.write(JSON.stringify({ signedHttp: true, revisions: audit.editions,
    withdrawnBeforeReconnect: caughtUp.captions.length === 0, blockedOnlyInScope: true }, null, 2) + '\n');
} finally {
  if (server) await server.close();
  backing?.close();
  rmSync(base, { recursive: true, force: true });
}
