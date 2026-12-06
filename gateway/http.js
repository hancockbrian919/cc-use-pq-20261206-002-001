import { createServer } from 'node:http';
import { insist, json, Rejection, stable, utf8 } from '../protocol/value.js';

const MAX_BODY = 24 * 1024;

function write(response, status, body) {
  const bytes = Buffer.from(stable(body) + '\n');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': bytes.length,
  });
  response.end(bytes);
}

function single(request, name) {
  const values = request.headersDistinct[name] ?? [];
  insist(values.length <= 1, 'header', 'Repeated HTTP header');
  return values[0];
}

async function read(request) {
  const type = single(request, 'content-type');
  insist(type === 'application/json' || type === 'application/json; charset=utf-8',
    'media-type', 'Use an application/json request', 415);
  insist(single(request, 'content-encoding') === undefined, 'encoding', 'Content compression is not supported', 415);
  insist(single(request, 'transfer-encoding') === undefined, 'body-framing', 'Use a fixed content length');
  const length = single(request, 'content-length');
  insist(typeof length === 'string' && /^(0|[1-9][0-9]{0,7})$/u.test(length),
    'body-framing', 'A canonical content length is required', 411);
  insist(Number(length) > 0 && Number(length) <= MAX_BODY, 'size', 'Request body is outside the size limit', 413);
  const chunks = [];
  let received = 0;
  for await (const part of request) {
    received += part.length;
    insist(received <= Number(length), 'body-framing', 'Body exceeds declared size');
    chunks.push(part);
  }
  insist(received === Number(length), 'body-framing', 'Body does not match declared size');
  return json(utf8(Buffer.concat(chunks)), 'HTTP body', MAX_BODY);
}

function front(request, address) {
  insist(request.socket.remoteAddress === '127.0.0.1' && single(request, 'host') === address,
    'host', 'Use the configured loopback authority', 421);
  insist(single(request, 'origin') === undefined, 'origin', 'Browser-originated requests are not accepted', 403);
  const match = /^\/v1\/([a-z][a-z0-9-]{0,47})$/u.exec(request.url);
  insist(match, 'path', 'Unknown HTTP route', 404);
  insist(request.method === 'POST', 'method', 'Use POST for signed actions', 405);
  return match[1];
}

export async function listen(api, port = 0) {
  let authority;
  const server = createServer({
    requestTimeout: 5000, headersTimeout: 3000, keepAliveTimeout: 1000, maxHeaderSize: 8192,
  }, async (request, response) => {
    try {
      const action = front(request, authority);
      const input = await read(request);
      write(response, 200, api.request(input, action));
    } catch (error) {
      if (response.destroyed) return;
      if (!request.complete) request.resume();
      response.setHeader('connection', 'close');
      const message = error instanceof Rejection ? error.message : 'Service failed to process the request';
      write(response, error instanceof Rejection ? error.status : 500,
        { code: error instanceof Rejection ? error.code : 'service-failure', message });
    }
  });
  server.maxHeadersCount = 32;
  server.maxRequestsPerSocket = 24;
  server.on('checkContinue', (_request, response) => {
    response.setHeader('connection', 'close');
    write(response, 417, { code: 'expectation', message: 'Submit a complete signed request' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      authority = '127.0.0.1:' + server.address().port;
      resolve();
    });
  });
  return {
    authority, url: 'http://' + authority,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
