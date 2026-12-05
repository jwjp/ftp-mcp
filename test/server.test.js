import assert from 'node:assert/strict';
import test from 'node:test';
import { failureMessage, redact } from '../src/server.js';

test('unexpected errors expose only a safe code to the MCP client', () => {
  assert.match(failureMessage(Object.assign(new Error('550 /home/acct/site: denied'), { code: 550 })), /failed \(550\)\./);
  assert.match(failureMessage(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' })), /failed \(ECONNREFUSED\)\./);
  for (const code of [undefined, 'user secret text', 'lower', `E${'X'.repeat(40)}`]) {
    const message = failureMessage(Object.assign(new Error('detail'), { code }));
    assert.equal(message, 'Remote operation failed. Check connectivity and server settings.');
  }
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
