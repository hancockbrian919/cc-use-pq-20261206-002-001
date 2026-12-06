import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { sendEnvelope } from '../console/client.js';
import { localDocument } from '../console/files.js';
import { credentials, provision } from '../console/provision.js';
import { directory } from '../protocol/directory.js';
import { authenticate, LIFETIME, signRequest } from '../protocol/request.js';
import { stable } from '../protocol/value.js';
import { caption, createFixture, EPOCH, MAIN, SIDE } from './harness.js';

function raw(url, pathname, data, options = {}) {
  const source = Buffer.from(data);
  const parsed = new URL(pathname, url);
  return new Promise((resolve, reject) => {
    const req = request(parsed, {
      method: options.method ?? 'POST',
      headers: { 'content-type': 'application/json', 'content-length': source.length, ...options.headers },
    }, res => {
      const chunks = [];
      res.on('data', bytes => chunks.push(bytes));
      res.on('error', reject);
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, value: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end(source);
  });
}

test('provisioning issues canonical public records and isolates individual private files', t => {
  const scene = createFixture(t);
  const shuffled = structuredClone(scene.document);
  shuffled.rooms.reverse();
  shuffled.principals.reverse();
  shuffled.principals[0].grants.reverse();
  assert.equal(directory(shuffled).digest, scene.seed.directory);
  assert.equal(scene.seed.service, 'sample-tour');
  const duplicate = structuredClone(scene.document);
  duplicate.principals[1].key = duplicate.principals[0].key;
  assert.throws(() => directory(duplicate), { code: 'duplicate' });
  const invalid = structuredClone(scene.plan);
  invalid.principals[5].grants[0].room = 'missing-room';
  assert.throws(() => provision(invalid, join(scene.base, 'not-created')), { code: 'grant' });
  const actual = localDocument(join(scene.files, 'screen.credentials.json'), { private: true });
  const other = localDocument(join(scene.files, 'editor.credentials.json'), { private: true });
  assert.equal(credentials(actual, scene.trust).principal, 'screen');
  assert.throws(() => credentials({ ...actual, key: other.key }, scene.trust), { code: 'key-binding' });
  assert.throws(() => credentials({ ...actual, directory: '2'.repeat(64) }, scene.trust), { code: 'credential-binding' });
  assert.ok(!JSON.stringify(scene.document).includes(actual.key));
  assert.throws(() => provision(scene.plan, scene.files), { code: 'EEXIST' });
});

test('the proof fixes service, role, action, content and operation identity', t => {
  const scene = createFixture(t);
  const signed = scene.envelope('editor', MAIN, 'draft', caption(), 'draft-once');
  const proof = authenticate(signed, scene.trust, 'draft', scene.clock());
  assert.equal(proof.room.id, MAIN);
  assert.equal(proof.identity.record.name, 'editor');
  assert.throws(() => authenticate(signed, scene.trust, 'withdraw', scene.clock()), { code: 'binding' });
  const forged = structuredClone(signed);
  forged.document.payload.text = 'Synthetic altered body';
  assert.throws(() => authenticate(forged, scene.trust, 'draft', scene.clock()), { code: 'signature' });
  const crossRoom = structuredClone(signed);
  crossRoom.document.room = SIDE;
  assert.throws(() => authenticate(crossRoom, scene.trust, 'draft', scene.clock()), { code: 'signature' });
  const newService = structuredClone(scene.document);
  newService.service = 'different-tour';
  assert.throws(() => authenticate(signed, directory(newService), 'draft', scene.clock()), { code: 'binding' });
  assert.throws(() => scene.api.request({ ...signed, signature: signed.signature + '=' }, 'draft'), { code: 'encoding' });
  const fake = randomBytes(64).toString('base64url');
  assert.throws(() => scene.api.request({ ...signed, signature: fake }, 'draft'), { code: 'signature' });
  assert.equal(scene.audit().operations, 0);
});

test('request lifetime, declared grants and bounded signed JSON are checked separately', t => {
  const scene = createFixture(t);
  const expired = scene.envelope('editor', MAIN, 'draft', caption(), 'expired', EPOCH - LIFETIME - 1);
  const future = scene.envelope('editor', MAIN, 'draft', caption(), 'future', EPOCH + 1001);
  assert.throws(() => scene.api.request(expired, 'draft'), { code: 'request-time' });
  assert.throws(() => scene.api.request(future, 'draft'), { code: 'request-time' });
  const issuedBeforeGrant = scene.envelope('editor', MAIN, 'draft', caption(), 'previous', EPOCH - 1001);
  assert.throws(() => scene.api.request(issuedBeforeGrant, 'draft'), { code: 'forbidden' });
  let input = {};
  for (let n = 0; n < 20; n++) input = { child: input };
  const sign = () => signRequest({ ...future.document, payload: input }, scene.keys.editor.key);
  assert.throws(sign, { code: 'payload-complexity' });
  scene.set(EPOCH + 400_000);
  const end = scene.envelope('editor', MAIN, 'draft', caption(), 'at-end');
  assert.throws(() => scene.api.request(end, 'draft'), { code: 'forbidden' });
  const stale = scene.envelope('editor', MAIN, 'draft', caption(), 'old-approval', EPOCH + 399_999);
  assert.throws(() => scene.api.request(stale, 'draft'), { code: 'forbidden' });
});

test('canonical wire route rejects wrong host, browser origin, methods and explicitly invalid bodies', async t => {
  const scene = createFixture(t);
  const url = await scene.open();
  const body = stable(scene.envelope('editor', MAIN, 'draft', caption(), 'http-draft'));
  const host = await raw(url, '/v1/draft', body, { headers: { host: 'untrusted.test' } });
  assert.equal(host.code, 421);
  assert.equal(host.headers['cache-control'], 'no-store');
  const browser = await raw(url, '/v1/draft', body, { headers: { origin: 'https://screen.test' } });
  assert.equal(browser.code, 403);
  const get = await raw(url, '/v1/draft', body, { method: 'GET' });
  assert.equal(get.code, 405);
  const query = await raw(url, '/v1/draft?room=main-stage', body);
  assert.equal(query.code, 404);
  const encoded = await raw(url, '/v1/%64raft', body);
  assert.equal(encoded.code, 404);
  const media = await raw(url, '/v1/draft', body, { headers: { 'content-type': 'text/plain' } });
  assert.equal(media.code, 415);
  const compressed = await raw(url, '/v1/draft', body, { headers: { 'content-encoding': 'gzip' } });
  assert.equal(compressed.code, 415);
  const invalid = await raw(url, '/v1/draft', Buffer.from([0xff]));
  assert.equal(invalid.value.code, 'encoding');
  const oversize = await raw(url, '/v1/draft', ' '.repeat(25_000));
  assert.equal(oversize.code, 413);
  assert.equal(scene.audit().operations, 0);
  const success = await raw(url, '/v1/draft', body);
  assert.equal(success.code, 200);
  assert.equal(success.value.result.revision, 1);
  assert.equal(scene.audit().operations, 1);
});

test('network transport uses the signed action and is confined to literal loopback', async t => {
  const scene = createFixture(t);
  const url = await scene.open();
  const packet = scene.envelope('editor', MAIN, 'draft', caption(), 'bound-action');
  assert.throws(() => sendEnvelope('http://localhost:8800', 'draft', packet), { code: 'gateway-endpoint' });
  await assert.rejects(sendEnvelope(url, 'withdraw', packet), { code: 'binding' });
  const first = await sendEnvelope(url, 'draft', packet);
  const replay = await sendEnvelope(url, 'draft', packet);
  assert.equal(first.replay, false);
  assert.equal(replay.replay, true);
  assert.deepEqual(first.result, replay.result);
  assert.equal(scene.audit().editions, 1);
});

test('caption input remains plain and rejects untrusted formatting, inaccessible text and silent payload fields', t => {
  const scene = createFixture(t);
  assert.throws(() => scene.draft(caption('html', 0, 0, 1000, '<b>synthetic</b>')), { code: 'caption-text' });
  assert.throws(() => scene.draft(caption('bidi', 0, 0, 1000, 'test\u202e')), { code: 'caption-text' });
  assert.throws(() => scene.draft(caption('length', 0, 0, 1000, '法'.repeat(401))), { code: 'caption-text' });
  assert.throws(() => scene.draft({ ...caption(), unsuspected: 'extra' }), { code: 'shape' });
  assert.equal(scene.audit().operations, 0);
  assert.equal(scene.draft(caption('multi', 0, 0, 1000, '请继续办理这场合成演示。')).result.revision, 1);
});
