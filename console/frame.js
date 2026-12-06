import { insist, integer } from '../protocol/value.js';

export function frame(playback, room, position) {
  integer(position, 0, room.durationMs, 'programme position');
  insist(playback.room === room.id, 'frame-room', 'Playback data must belong to the selected room');
  let left = 0;
  let right = playback.captions.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (playback.captions[middle].endMs <= position) left = middle + 1;
    else right = middle;
  }
  const upcoming = playback.captions[left];
  const line = upcoming && upcoming.startMs <= position ? upcoming : null;
  return {
    room: room.id, at: position, position: playback.cursor.after,
    caption: line,
    nextChangeAt: line ? line.endMs : upcoming?.startMs ?? null,
  };
}

export function parsePosition(value, room) {
  insist(typeof value === 'string' && /^(0|[1-9][0-9]{0,7})$/u.test(value),
    'programme-position', 'Expected an elapsed programme duration in milliseconds');
  return integer(Number(value), 0, room.durationMs, 'programme position');
}
