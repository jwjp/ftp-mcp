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
