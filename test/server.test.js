import assert from 'node:assert/strict';
import test from 'node:test';
import { checkConnection, failureMessage, redact } from '../src/server.js';

test('unexpected errors expose only a safe code to the MCP client', () => {
  assert.match(failureMessage(Object.assign(new Error('550 /home/acct/site: denied'), { code: 550 })), /failed \(550\)\./);
  assert.match(failureMessage(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' })), /failed \(ECONNREFUSED\)\./);
  for (const code of [undefined, 'user secret text', 'lower', `E${'X'.repeat(40)}`]) {
    const message = failureMessage(Object.assign(new Error('detail'), { code }));
    assert.equal(message, 'Remote operation failed. Check connectivity and server settings.');
  }
});

test('--check reports the connection and what the tools can see', async () => {
  const config = { protocol: 'sftp', host: 'example.com', port: 22, remoteRoot: '/site', localRoot: '/work/site' };
  const lines = async listing => checkConnection({ config, async list(path) { assert.equal(path, ''); return listing; } });
  assert.deepEqual(await lines({ entries: [{}, {}], truncated: false }), [
    'Connected to example.com:22 over sftp.',
    'Remote root /site: 2 entries visible to the tools.',
    'Local root /work/site.'
  ]);
  assert.match((await lines({ entries: [{}], truncated: false }))[1], /: 1 entry visible/);
  assert.match((await lines({ entries: Array(200).fill({}), truncated: true }))[1], /: 200 or more entries visible/);
});

test('stderr log redacts configured secrets', () => {
  assert.equal(redact('530 login p4ss failed for p4ss', ['p4ss', undefined, '']), '530 login [redacted] failed for [redacted]');
});

test('server.json matches package.json and lists every documented variable', async () => {
  const fs = await import('node:fs/promises');
  const read = async file => fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  const server = JSON.parse(await read('server.json'));
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version, 'bump server.json with package.json');
  const [npm] = server.packages;
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version, 'bump server.json packages[0].version with package.json');
  assert.ok(server.description.length <= 100, 'the registry limits descriptions to 100 characters');
  const documented = JSON.parse((await read('README.md')).match(/^env_vars = (\[.*\])$/mu)[1]);
  assert.deepEqual(npm.environmentVariables.map(variable => variable.name).sort(), documented.sort());
});
