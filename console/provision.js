import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { directory } from '../protocol/directory.js';
import { decode, different, insist, list, shape, slug, stable } from '../protocol/value.js';

function member(raw) {
  shape(raw, ['id', 'name', 'grants'], 'principal plan');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = slug(raw.id, 'principal');
  return {
    publicRecord: {
      ...raw, id, key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    },
    privateRecord: {
      principal: id, key: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    },
  };
}

function writeNew(path, value) {
  writeFileSync(path, stable(value) + '\n', { flag: 'wx', mode: 0o600 });
}

export function provision(raw, destination) {
  shape(raw, ['version', 'service', 'rooms', 'principals'], 'provisioning plan');
  const members = different(list(raw.principals, 2, 128, 'principals').map(member),
    item => item.publicRecord.id, 'principal names');
  const trust = directory({ ...raw, principals: members.map(item => item.publicRecord) });
  mkdirSync(destination, { mode: 0o700 });
  const issued = [];
  for (const item of members) {
    const record = item.privateRecord;
    const filename = record.principal + '.credentials.json';
    writeNew(join(destination, filename), { ...record, directory: trust.digest });
    issued.push({ principal: record.principal, filename });
  }
  // The public directory is the completion marker and is written only after all keys.
  writeNew(join(destination, 'directory.json'), trust.document);
  return { directory: trust.digest, publicFile: 'directory.json', issued };
}

export function credentials(raw, trust) {
  shape(raw, ['principal', 'directory', 'key'], 'principal credentials');
  insist(raw.directory === trust.digest, 'credential-binding', 'Credentials identify another directory');
  const principal = slug(raw.principal, 'credential principal');
  const registered = trust.principals.get(principal);
  insist(registered, 'credential-principal', 'Credentials name an unregistered principal');
  const bytes = decode(raw.key, 48, 'private key');
  let key;
  try {
    key = createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' });
  } catch {
    insist(false, 'key', 'Stored credentials are invalid');
  }
  insist(key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'pkcs8' }).equals(bytes),
    'key', 'Expected canonical Ed25519 private key');
  const actual = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url');
  insist(actual === registered.record.key, 'key-binding', 'Private key does not match the registered principal');
  return { principal, key, directory: trust.digest };
}
