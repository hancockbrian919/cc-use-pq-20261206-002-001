import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { stable } from '../protocol/value.js';
import { caption, createFixture, MAIN, topology } from './harness.js';

const executable = fileURLToPath(new URL('../bin/main.js', import.meta.url));
const execute = promisify(execFile);

async function command(...args) {
  const { stdout } = await execute(process.execPath, [executable, ...args], { timeout: 5000 });
  return JSON.parse(stdout);
}

async function boot(db, context) {
  const child = spawn(process.execPath, [executable, 'serve', '--db', db], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise(resolve => child.once('exit', resolve));
  context.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await closed;
    }
  });
  const outcome = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out starting local gateway')), 4000);
    lines.once('line', line => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(error);
      }
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error('Gateway exited with status ' + code));
    });
  });
  return outcome.url;
}

test('documented local commands provision, approve and render a specific programme time', async t => {
  const scene = createFixture(t);
  const write = (label, data) => {
    const path = join(scene.base, label + '.json');
    writeFileSync(path, stable(data), { mode: 0o600 });
    return path;
  };
  const secrets = join(scene.base, 'fresh-materials');
  const db = join(scene.base, 'fresh.db');
  const plan = write('new-plan', topology(Date.now()));
  const provisioned = await command('provision', '--input', plan, '--output', secrets);
  const directory = join(secrets, provisioned.publicFile);
  const identity = await command('init', '--db', db, '--directory', directory);
  assert.equal(identity.directory, provisioned.directory);
  const url = await boot(db, t);
  const common = (actor, op) => ['--url', url, '--directory', directory, '--room', MAIN,
    '--credentials', join(secrets, actor + '.credentials.json'), '--operation', op];
  const draft = await command('submit', ...common('editor', 'cli-draft'), '--action', 'draft',
    '--input', write('draft', caption('intro', 0, 1000, 2000, 'Actual local CLI request')));
  const result = await command('submit', ...common('independent', 'cli-approve'), '--action', 'decide',
    '--input', write('decision', { ...draft.result, decision: 'publish' }));
  assert.equal(result.result.sequence, 1);
  const state = join(scene.base, 'cli-state.json');
  const after = await command('playback', ...common('screen', 'poll-open'), '--state', state, '--at', '1500');
  assert.equal(after.caption.text, 'Actual local CLI request');
  assert.equal(after.nextChangeAt, 2000);
  const end = await command('playback', ...common('screen', 'poll-ended'), '--state', state, '--at', '2000');
  assert.equal(end.caption, null);
  assert.equal(end.position, 1);
});

test('receipt lookup recovers a prior committed result without refreshing or redoing the operation', t => {
  const scene = createFixture(t);
  const first = scene.draft(caption(), 'original-draft');
  const receipt = (actor, room) => scene.act(actor, room, 'receipt', { original: 'original-draft' }).result;
  const result = receipt('editor', MAIN);
  assert.equal(result.action, 'draft');
  assert.deepEqual(result.result, first.result);
  assert.equal(result.operation, 'original-draft');
  assert.equal(scene.audit().operations, 1);
  assert.throws(() => receipt('independent', MAIN), { code: 'receipt-missing' });
  assert.throws(() => receipt('editor', 'workshop'), { code: 'receipt-missing' });
  assert.throws(() => receipt('screen', MAIN), { code: 'forbidden' });
  scene.act('manager', MAIN, 'block', { principal: 'editor', reason: 'end-of-duty' });
  assert.throws(() => receipt('editor', MAIN), { code: 'principal-blocked' });
  assert.equal(scene.audit().operations, 2);
});
