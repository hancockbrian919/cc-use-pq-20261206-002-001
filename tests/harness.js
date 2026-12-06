import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentials, provision } from '../console/provision.js';
import { localDocument } from '../console/files.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';
import { signRequest } from '../protocol/request.js';

export const EPOCH = 1_800_000_000_000;
export const MAIN = 'main-stage';
export const SIDE = 'workshop';

export function topology(now, retention = 3) {
  const rooms = [
    { id: MAIN, durationMs: 80_000, retention },
    { id: SIDE, durationMs: 60_000, retention: 4 },
  ];
  const operators = [
    ['editor', 'editor', [['writer', MAIN], ['writer', SIDE]]],
    ['same-owner', 'editor', [['reviewer', MAIN]]],
    ['independent', 'independent', [['reviewer', MAIN], ['reviewer', SIDE]]],
    ['manager', 'manager', [['operator', MAIN], ['operator', SIDE]]],
    ['screen', 'screen', [['player', MAIN], ['player', SIDE]]],
    ['other-screen', 'other-screen', [['player', SIDE]]],
  ];
  return {
    version: 1, service: 'sample-tour', rooms,
    principals: operators.map(([id, name, grants]) => ({
      id, name, grants: grants.map(([role, room]) => ({ room, role, from: now - 1000, until: now + 400_000 })),
    })),
  };
}

export function createFixture(t, options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'tour-caption-test-'));
  const files = join(base, 'directory');
  const database = join(base, 'programme.db');
  let now = options.now ?? EPOCH;
  const clock = () => now;
  const plan = topology(now, options.retention);
  const initialized = provision(plan, files);
  const document = localDocument(join(files, initialized.publicFile));
  const trust = directory(document);
  const keys = Object.fromEntries(initialized.issued.map(record => [
    record.principal, credentials(localDocument(join(files, record.filename), { private: true }), trust),
  ]));
  const seed = createService(database, document, clock);
  let api = service(database, clock);
  let server = null;
  let counter = 0;
  t.after(async () => {
    if (server) await server.close();
    api?.close();
    rmSync(base, { recursive: true, force: true });
  });
  function envelope(actor, room, action, payload, op = 'operation-' + (++counter), timestamp = now) {
    return signRequest({
      version: 1, directory: trust.digest, principal: actor, operation: op,
      room, action, issuedAt: timestamp, payload,
    }, keys[actor].key);
  }
  const act = (actor, room, action, payload, op) => api.request(envelope(actor, room, action, payload, op), action);
  return {
    base, database, plan, trust, keys, seed, document, files, clock,
    get api() { return api; },
    step: increase => { now += increase; },
    set: value => { now = value; },
    open: async () => { server = await listen(api); return server.url; },
    async restart() {
      if (server) await server.close();
      api.close();
      api = service(database, clock);
      if (server) {
        server = await listen(api);
        return server.url;
      }
      return null;
    },
    envelope, act,
    draft: (payload, op, room = MAIN) => act('editor', room, 'draft', payload, op),
    decide: (entry, decision = 'publish', room = MAIN) =>
      act('independent', room, 'decide', { ...entry, decision }),
    move: (payload, op, room = MAIN, actor = 'editor') => act(actor, room, 'move', payload, op),
    movement: (movement, actor = 'independent', room = MAIN) =>
      act(actor, room, 'movement', { movement }),
    movements: (status = 'any', after = null, limit = 32, actor = 'independent', room = MAIN) =>
      act(actor, room, 'movements', { status, after, limit }),
    moveDecide: (entry, decision = 'publish', actor = 'independent', room = MAIN) =>
      act(actor, room, 'move-decide', { movement: entry.movement, digest: entry.digest, decision }),
    frame: (payload = { after: null, token: null }, room = MAIN) => act('screen', room, 'playback', payload).result,
    audit: (room = MAIN, head = null) => act('manager', room, 'verify', { head }).result,
  };
}

export function caption(cue = 'opening', base = 0, startMs = 0, endMs = 2300, text = 'Synthetic performance line') {
  return { cue, base, startMs, endMs, text };
}

export function publish(scene, payload = caption(), room = MAIN) {
  const { result } = scene.draft(payload, undefined, room);
  scene.decide(result, 'publish', room);
  return result;
}
