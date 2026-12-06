import { createHash } from 'node:crypto';

export class Rejection extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function insist(ok, code, message, status = 400) {
  if (!ok) throw new Rejection(code, message, status);
}

export function shape(raw, names, label) {
  insist(raw && typeof raw === 'object' && !Array.isArray(raw), 'shape', `${label} should be an object`);
  insist(Object.keys(raw).length === names.length && names.every(name => Object.hasOwn(raw, name)),
    'shape', `${label} contains missing or extra attributes`);
  return raw;
}

export function slug(value, label) {
  insist(typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(value), 'identifier', `${label} must be an identifier`);
  return value;
}

export function integer(value, min, max, label) {
  insist(Number.isSafeInteger(value) && value >= min && value <= max, 'integer', `${label} is out of range`);
  return value;
}

export function when(value, label) {
  return integer(value, 0, 8_640_000_000_000_000, label);
}

export function hex(value, label) {
  insist(typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value), 'digest', `${label} must be SHA-256`);
  return value;
}

export function enumOf(value, choices, label) {
  insist(choices.includes(value), 'choice', `${label} is unsupported`);
  return value;
}

export function list(value, min, max, label) {
  insist(Array.isArray(value) && value.length >= min && value.length <= max, 'array', `${label} has invalid length`);
  return value;
}

export function different(values, key, label) {
  insist(new Set(values.map(key)).size === values.length, 'duplicate', `${label} must be unique`);
  return values;
}

export function cmp(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const pairs = Object.keys(value).sort(cmp).map(key => `${JSON.stringify(key)}:${stable(value[key])}`);
    return `{${pairs.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function digest(value) {
  return createHash('sha256').update(stable(value)).digest('hex');
}

export function decode(value, length, label) {
  insist(typeof value === 'string' && value.length === Math.ceil(length * 4 / 3) &&
    /^[A-Za-z0-9_-]+$/u.test(value), 'encoding', `${label} must use canonical base64url`);
  const data = Buffer.from(value, 'base64url');
  insist(data.length === length && data.toString('base64url') === value, 'encoding', `${label} is malformed`);
  return data;
}

export function json(text, label, maximum = 2_000_000) {
  insist(typeof text === 'string' && Buffer.byteLength(text) <= maximum, 'size', `${label} is too large`, 413);
  try {
    return JSON.parse(text);
  } catch {
    throw new Rejection('json', `${label} must be valid JSON`);
  }
}

export function utf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Rejection('encoding', 'Input must use UTF-8');
  }
}
