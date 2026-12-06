import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { insist, json, utf8 } from '../protocol/value.js';

export function localDocument(path, options = {}) {
  const limit = options.limit ?? 2_000_000;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    insist(stat.isFile() && stat.size <= limit, 'file', 'Use a regular input file within the size limit');
    insist(!options.private || process.platform === 'win32' || (stat.mode & 0o077) === 0,
      'file-access', 'Credential and state files must be private');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const size = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!size) break;
      offset += size;
    }
    insist(offset === stat.size, 'file-race', 'Input length changed while reading it');
    return json(utf8(bytes.subarray(0, offset)), 'local document', limit);
  } finally {
    closeSync(fd);
  }
}
