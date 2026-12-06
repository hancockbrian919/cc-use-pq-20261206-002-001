import { request } from 'node:http';
import { signRequest } from '../protocol/request.js';
import { insist, integer, json, Rejection, shape, slug, stable, utf8 } from '../protocol/value.js';

const RESPONSE_LIMIT = 2_000_000;

function destination(raw) {
  insist(typeof raw === 'string' && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(raw),
    'gateway-endpoint', 'Use the local server authority printed by serve');
  const port = integer(Number(raw.slice(raw.lastIndexOf(':') + 1)), 1, 65535, 'gateway port');
  return { hostname: '127.0.0.1', port };
}

function responseBody(response, resolve, reject) {
  let length = 0;
  const blocks = [];
  response.on('data', chunk => {
    length += chunk.length;
    if (length > RESPONSE_LIMIT) {
      response.destroy(new Rejection('response-size', 'Service response exceeds client limit'));
    } else blocks.push(chunk);
  });
  response.on('error', reject);
  response.on('end', () => {
    try {
      insist(response.headers['content-type'] === 'application/json; charset=utf-8' &&
        response.headers['cache-control'] === 'no-store', 'response-format', 'Unexpected gateway response');
      const value = json(utf8(Buffer.concat(blocks)), 'gateway response', RESPONSE_LIMIT);
      if (response.statusCode !== 200) {
        shape(value, ['code', 'message'], 'error response');
        insist(typeof value.code === 'string' && typeof value.message === 'string', 'response-format', 'Expected service error');
        throw new Rejection(value.code, value.message, response.statusCode);
      }
      const keys = Object.hasOwn(value, 'replay') ? ['result', 'replay'] : ['result'];
      shape(value, keys, 'action response');
      insist(keys.length === 1 || typeof value.replay === 'boolean', 'response-format', 'Invalid replay marker');
      resolve(value);
    } catch (error) {
      reject(error);
    }
  });
}

export function sendEnvelope(url, action, packet) {
  const target = destination(url);
  const path = '/v1/' + slug(action, 'action');
  const wire = Buffer.from(stable(packet));
  return new Promise((resolve, reject) => {
    const pending = request({
      ...target, path, method: 'POST', timeout: 3500,
      headers: { 'content-type': 'application/json', 'content-length': wire.length },
    }, response => responseBody(response, resolve, reject));
    const timer = setTimeout(() => pending.destroy(new Rejection('gateway-timeout', 'Local gateway did not finish the request', 503)), 5000);
    pending.on('close', () => clearTimeout(timer));
    pending.on('timeout', () => pending.destroy(new Rejection('gateway-timeout', 'Local gateway did not answer', 503)));
    pending.on('error', reject);
    pending.end(wire);
  });
}

export function submit(url, signer, room, actionName, operation, payload, now = Date.now()) {
  const packet = signRequest({
    version: 1, directory: signer.directory, principal: signer.principal,
    room, action: actionName, operation, issuedAt: now, payload,
  }, signer.key);
  return sendEnvelope(url, actionName, packet);
}
