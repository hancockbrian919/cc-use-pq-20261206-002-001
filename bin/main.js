import { parseArgs } from 'node:util';
import { localDocument } from '../console/files.js';
import { credentials, provision } from '../console/provision.js';
import { submit } from '../console/client.js';
import { frame, parsePosition } from '../console/frame.js';
import { syncPlayer } from '../console/player.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';
import { insist, integer, Rejection, stable } from '../protocol/value.js';

function argumentsFor(args, required, optional = []) {
  const result = parseArgs({
    args, strict: true, options: Object.fromEntries([...required, ...optional].map(name => [name, { type: 'string' }])),
  });
  for (const name of required) insist(result.values[name], 'arguments', '--' + name + ' is required');
  return result.values;
}

function display(value) {
  process.stdout.write(stable(value) + '\n');
}

function numeric(raw, maximum, label) {
  insist(typeof raw === 'string' && /^(0|[1-9][0-9]{0,4})$/u.test(raw), 'arguments', label + ' must be an integer');
  return integer(Number(raw), 0, maximum, label);
}

function operatorInputs(args) {
  const trust = directory(localDocument(args.directory));
  const signer = credentials(localDocument(args.credentials, { private: true, limit: 1024 }), trust);
  return { trust, signer };
}

async function serve(options) {
  const api = service(options.db);
  let server;
  try {
    server = await listen(api, numeric(options.port ?? '0', 65535, 'local port'));
    display({ url: server.url, ...api.info });
    await new Promise(resolve => {
      const shutdown = () => {
        process.removeListener('SIGTERM', shutdown);
        process.removeListener('SIGINT', shutdown);
        resolve();
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    });
  } finally {
    if (server) await server.close();
    api.close();
  }
}

const common = ['url', 'directory', 'credentials', 'room', 'operation'];
const commands = {
  provision: { args: ['input', 'output'], run: value => provision(localDocument(value.input), value.output) },
  init: { args: ['db', 'directory'], run: value => createService(value.db, localDocument(value.directory)) },
  serve: { args: ['db'], optional: ['port'], run: serve },
  submit: { args: [...common, 'action', 'input'], run(value) {
    const { signer } = operatorInputs(value);
    const payload = localDocument(value.input, { limit: 24 * 1024 });
    return submit(value.url, signer, value.room, value.action, value.operation, payload);
  } },
  playback: { args: [...common, 'state'], optional: ['at'], async run(value) {
    const { trust, signer } = operatorInputs(value);
    const room = trust.rooms.get(value.room);
    insist(room, 'room', 'Programme room does not exist');
    const position = value.at === undefined ? null : parsePosition(value.at, room);
    const output = await syncPlayer(value.state, value.url, signer, room, value.operation);
    return position === null ? output : frame(output, room, position);
  } },
};

function help() {
  const lines = ['Usage: node bin/main.js <command> [options]'];
  for (const [name, operation] of Object.entries(commands)) {
    lines.push('  ' + name + ' ' + operation.args.map(key => '--' + key + ' VALUE').join(' ') +
      (operation.optional ?? []).map(key => ' [--' + key + ' VALUE]').join(''));
  }
  return lines.join('\n') + '\n';
}

async function start([name, ...args]) {
  if (!name || name === '--help') {
    process.stdout.write(help());
    return;
  }
  insist(Object.hasOwn(commands, name), 'command', 'Use --help for available commands');
  const command = commands[name];
  const options = argumentsFor(args, command.args, command.optional);
  const result = await command.run(options);
  if (result !== undefined) display(result);
}

try {
  await start(process.argv.slice(2));
} catch (error) {
  process.stderr.write(stable({ code: typeof error.code === 'string' ? error.code : 'failure',
    message: error instanceof Rejection ? error.message : 'Local operation failed' }) + '\n');
  process.exitCode = 1;
}
