import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { cmp, different, digest, hex, insist, integer, list, shape, slug, stable } from '../protocol/value.js';
import { localDocument } from './files.js';
import { submit } from './client.js';

function cursor(raw, directory, room) {
  shape(raw, ['after', 'token'], 'returned cursor');
  const after = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'cursor sequence');
  const token = hex(raw.token, 'cursor token');
  insist(token === digest(['tour-captions.playback.v1', directory, room, after]),
    'player-cursor', 'Returned cursor does not bind this room and position');
  return { after, token };
}

function caption(raw, room) {
  shape(raw, ['cue', 'revision', 'digest', 'startMs', 'endMs', 'text'], 'public caption');
  const cue = slug(raw.cue, 'cue');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'caption revision');
  const fingerprint = hex(raw.digest, 'caption digest');
  const startMs = integer(raw.startMs, 0, room.durationMs - 1, 'caption start');
  const endMs = integer(raw.endMs, startMs + 1, room.durationMs, 'caption end');
  insist(typeof raw.text === 'string' && raw.text.length > 0 && Buffer.byteLength(raw.text) <= 1200 &&
    !/[\p{Cc}\p{Cf}<>]/u.test(raw.text), 'player-text', 'Unexpected text in playback response');
  return { cue, revision, digest: fingerprint, startMs, endMs, text: raw.text };
}

function ordered(items) {
  const sorted = different(items, item => item.cue, 'player cues')
    .sort((a, b) => a.startMs - b.startMs || cmp(a.cue, b.cue));
  let end = 0;
  for (const item of sorted) {
    insist(item.startMs >= end, 'player-interval', 'Current playback captions overlap');
    end = item.endMs;
  }
  return sorted;
}

function apply(previous, raw, room, directory) {
  insist(raw?.room === room.id, 'player-room', 'Gateway returned a different room');
  if (raw.mode === 'replace') {
    shape(raw, ['room', 'mode', 'reason', 'cursor', 'captions'], 'playback replacement');
    insist(raw.reason === (previous ? 'behind-window' : 'initial'), 'player-mode', 'Unexpected playback replacement');
    const head = cursor(raw.cursor, directory, room.id);
    insist(!previous || head.after > previous.cursor.after, 'player-regression', 'Replacement is older than local playback');
    return { directory, room: room.id, cursor: head, captions: ordered(list(raw.captions, 0, 512, 'playback captions')
      .map(item => caption(item, room))) };
  }
  insist(previous && raw.mode === 'apply', 'player-mode', 'Playback changes require a local snapshot');
  shape(raw, ['room', 'mode', 'cursor', 'changes'], 'playback update');
  const head = cursor(raw.cursor, directory, room.id);
  insist(head.after >= previous.cursor.after, 'player-regression', 'Gateway position moved backwards');
  const byCue = new Map(previous.captions.map(item => [item.cue, item]));
  let sequence = previous.cursor.after;
  const updates = list(raw.changes, 0, 128, 'playback changes');
  const applyCaption = (cue, value) => {
    const target = slug(cue, 'updated cue');
    if (value === null) {
      byCue.delete(target);
      return;
    }
    const edited = caption(value, room);
    insist(edited.cue === target, 'player-cue', 'Change points to another cue');
    byCue.set(target, edited);
  };
  for (const item of updates) {
    insist(item && typeof item === 'object', 'player-change', 'Playback change must be an object');
    if (Object.hasOwn(item, 'movement')) {
      // One grouped relocation at one sequence: every item is folded into the
      // local snapshot before the overlap/order check and the atomic file rename.
      shape(item, ['sequence', 'movement', 'items'], 'playback group change');
      sequence = integer(item.sequence, sequence + 1, head.after, 'changed sequence');
      const movement = slug(item.movement, 'movement');
      const groupItems = list(item.items, 1, 16, 'group changes');
      const seen = new Set();
      for (const groupItem of groupItems) {
        shape(groupItem, ['cue', 'caption'], 'playback group item');
        const cue = slug(groupItem.cue, 'updated cue');
        insist(!seen.has(cue), 'player-group', 'A movement updates the same cue twice');
        seen.add(cue);
        applyCaption(cue, groupItem.caption);
      }
      insist(movement.length > 0, 'player-group', 'Movement identifier is empty');
    } else {
      shape(item, ['cue', 'sequence', 'caption'], 'playback change');
      const cue = slug(item.cue, 'updated cue');
      sequence = integer(item.sequence, sequence + 1, head.after, 'changed sequence');
      applyCaption(cue, item.caption);
    }
  }
  insist(sequence === head.after, 'player-incomplete', 'Gateway omitted changes through the supplied position');
  return { directory, room: room.id, cursor: head, captions: ordered([...byCue.values()]) };
}

function previousSnapshot(file, room, directory) {
  let raw;
  try {
    raw = localDocument(file, { private: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  shape(raw, ['directory', 'room', 'cursor', 'captions'], 'player state');
  insist(raw.directory === directory && raw.room === room.id,
    'player-binding', 'State belongs to a different directory or room');
  return {
    directory, room: raw.room, cursor: cursor(raw.cursor, directory, room.id),
    captions: ordered(list(raw.captions, 0, 512, 'saved playback captions').map(item => caption(item, room))),
  };
}

function save(file, state) {
  const parent = dirname(file);
  const partial = join(parent, '.' + basename(file) + '.' + randomBytes(8).toString('hex'));
  const fd = openSync(partial, 'wx', 0o600);
  let committed = false;
  try {
    try {
      writeFileSync(fd, stable(state) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(partial, file);
    committed = true;
    const folder = openSync(parent, 'r');
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  } finally {
    if (!committed) unlinkSync(partial);
  }
}

export async function syncPlayer(file, url, signer, room, operation) {
  insist(statSync(dirname(file)).isDirectory(), 'player-file', 'Player state needs an existing directory');
  const lock = file + '.lock';
  closeSync(openSync(lock, 'wx', 0o600));
  try {
    const former = previousSnapshot(file, room, signer.directory);
    const current = await submit(url, signer, room.id, 'playback', operation,
      former?.cursor ?? { after: null, token: null });
    const state = apply(former, current.result, room, signer.directory);
    save(file, state);
    return { room: room.id, cursor: state.cursor, mode: current.result.mode, captions: state.captions };
  } finally {
    unlinkSync(lock);
  }
}
