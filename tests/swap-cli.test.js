import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { stable } from '../protocol/value.js';
import { MAIN, topology } from './harness.js';

const executable = fileURLToPath(new URL('../bin/main.js', import.meta.url));
const execute = promisify(execFile);

async function command(...args) {
  const { stdout } = await execute(process.execPath, [executable, ...args], { timeout: 10_000 });
  return JSON.parse(stdout);
}

async function boot(db, t) {
  const child = spawn(process.execPath, [executable, 'serve', '--db', db], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await closed;
    }
  });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out starting local gateway')), 5000);
    lines.once('line', line => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line).url);
      } catch (error) {
        reject(error);
      }
    });
    child.once('error', reject);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error('Gateway exited with status ' + code));
    });
  });
}

test('the shipped CLI submits, inspects and approves a grouped swap and frames two player states', async t => {
  const base = mkdtempSync(join(tmpdir(), 'tour-swap-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const secrets = join(base, 'materials');
  const db = join(base, 'cli-swap.db');
  const planPath = join(base, 'plan.json');
  writeFileSync(planPath, stable(topology(Date.now(), 16)), { mode: 0o600 });

  const provisioned = await command('provision', '--input', planPath, '--output', secrets);
  const directory = join(secrets, provisioned.publicFile);
  await command('init', '--db', db, '--directory', directory);
  const url = await boot(db, t);

  const writeJson = (name, value) => {
    const path = join(base, name);
    writeFileSync(path, stable(value) + '\n', { mode: 0o600 });
    return path;
  };
  const common = (actor, operation) => ['--url', url, '--directory', directory, '--room', MAIN,
    '--credentials', join(secrets, actor + '.credentials.json'), '--operation', operation];
  const submit = (actor, operation, action, file) =>
    command('submit', ...common(actor, operation), '--action', action, '--input', file);

  const opening = { cue: 'opening', base: 0, startMs: 2000, endMs: 6000, text: 'CLI synthetic opening line' };
  const closing = { cue: 'closing', base: 0, startMs: 9000, endMs: 13000, text: 'CLI synthetic closing line' };
  const openingResult = (await submit('editor', 'cli-a-draft', 'draft', writeJson('a.json', opening))).result;
  const closingResult = (await submit('editor', 'cli-b-draft', 'draft', writeJson('b.json', closing))).result;
  await submit('independent', 'cli-a-review', 'decide',
    writeJson('a-decide.json', { ...openingResult, decision: 'publish' }));
  await submit('independent', 'cli-b-review', 'decide',
    writeJson('b-decide.json', { ...closingResult, decision: 'publish' }));

  // Player state A exists before the swap and frames the original programme.
  const stateA = join(base, 'screen-a.json');
  const before = await command('playback', ...common('screen', 'cli-pa-before'),
    '--state', stateA, '--at', '4000');
  assert.equal(before.caption.cue, 'opening');
  assert.equal(before.caption.text, 'CLI synthetic opening line');
  assert.equal(before.position, 2);

  const movePayload = {
    movement: 'cli-swap',
    items: [
      { cue: 'opening', revision: openingResult.revision, digest: openingResult.digest, startMs: 9000, endMs: 13000 },
      { cue: 'closing', revision: closingResult.revision, digest: closingResult.digest, startMs: 2000, endMs: 6000 },
    ],
  };
  const move = (await submit('editor', 'cli-move', 'move', writeJson('move.json', movePayload))).result;
  assert.match(move.digest, /^[0-9a-f]{64}$/u);

  const view = (await submit('independent', 'cli-view', 'movement',
    writeJson('view.json', { movement: 'cli-swap' }))).result;
  assert.equal(view.effectiveStatus, 'prepared');
  assert.equal(view.items.length, 2);
  assert.equal(view.items.find(item => item.cue === 'opening').bound.text, 'CLI synthetic opening line');
  assert.equal(view.combination.valid, true);

  const decision = (await submit('independent', 'cli-move-decide', 'move-decide',
    writeJson('move-decide.json', { movement: 'cli-swap', digest: move.digest, decision: 'publish' }))).result;
  assert.equal(decision.sequence, 3);
  assert.deepEqual(decision.items.map(item => [item.cue, item.revision]), [['opening', 2], ['closing', 2]]);

  // The settled player state catches up through the atomic group delta and frames
  // the swapped programme at the same two programme positions.
  const atEarly = await command('playback', ...common('screen', 'cli-pa-after-early'),
    '--state', stateA, '--at', '4000');
  assert.equal(atEarly.caption.cue, 'closing');
  assert.equal(atEarly.caption.text, 'CLI synthetic closing line');
  assert.equal(atEarly.position, 3);
  const atLate = await command('playback', ...common('screen', 'cli-pa-after-late'),
    '--state', stateA, '--at', '11000');
  assert.equal(atLate.caption.cue, 'opening');
  assert.equal(atLate.caption.text, 'CLI synthetic opening line');

  // A second, freshly connected player state takes the final snapshot.
  const stateB = join(base, 'screen-b.json');
  const fresh = await command('playback', ...common('screen', 'cli-pb-fresh'),
    '--state', stateB, '--at', '4000');
  assert.equal(fresh.caption.cue, 'closing');
  assert.equal(fresh.position, 3);

  const verify = (await submit('manager', 'cli-verify', 'verify',
    writeJson('verify.json', { head: null }))).result;
  assert.equal(verify.sequence, 3);
  assert.equal(verify.movements, 1);
  assert.equal(verify.editions, 4);
});
