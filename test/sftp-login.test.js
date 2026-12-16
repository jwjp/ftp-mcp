import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { UserError } from '../src/paths.js';
import { authMethods, passwordPrompt, SftpTransport } from '../src/transports.js';

// The methods tried against a server that refuses each one.
function tried(config, accepted) {
  const next = authMethods(config);
  const methods = [];
  for (let method = next(null); method; method = next(accepted)) methods.push(method);
  return methods;
}

test('a password answers a prompt only where the server has no plain password login', () => {
  const config = { password: 'p' };
  assert.deepEqual(tried(config, ['publickey', 'keyboard-interactive']), ['none', 'password', 'keyboard-interactive']);
  // The server has refused this password already.
  assert.deepEqual(tried(config, ['password', 'keyboard-interactive']), ['none', 'password']);
  assert.deepEqual(tried(config, ['publickey']), ['none', 'password']);
  assert.deepEqual(tried({ password: 'p', sftpPrivateKeyFile: 'k', sftpAgent: 'a' }, ['publickey', 'password']), ['none', 'password', 'publickey', 'agent']);
  assert.deepEqual(tried({ sftpAgent: 'a' }, ['publickey', 'keyboard-interactive']), ['none', 'agent']);
});

test('the password goes to one hidden prompt, once', () => {
  const ask = (answer, prompts) => {
    let given;
    answer('', '', '', prompts, value => { given = value; });
    return given;
  };
  const hidden = { prompt: 'Password: ', echo: false };
  const answer = passwordPrompt('p');
  assert.deepEqual(ask(answer, []), []);
  assert.deepEqual(ask(answer, [{ prompt: 'Name: ', echo: true }]), ['']);
  assert.deepEqual(ask(answer, [hidden, { prompt: 'Code: ', echo: false }]), ['', '']);
  assert.deepEqual(ask(answer, [hidden]), ['p']);
  assert.deepEqual(ask(answer, [hidden]), ['']);
});

test('SFTP_AGENT names the agent and is enough to log in', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-agent-'));
  t.after(() => fs.rm(local, { recursive: true, force: true }));
  const env = { REMOTE_PROTOCOL: 'sftp', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_ROOT: '/', LOCAL_ROOT: local };
  const load = extra => loadConfig({ ...env, ...extra }, { home: local }).sftpAgent;
  assert.throws(() => load({}), /SFTP_AGENT/);
  assert.equal(load({ REMOTE_PASSWORD: 'p', SSH_AUTH_SOCK: '/run/agent' }), null, 'an agent is used only when asked for');
  assert.equal(load({ SFTP_AGENT: '/run/my agent' }), '/run/my agent');
  assert.equal(load({ SFTP_AGENT: 'auto', SSH_AUTH_SOCK: '/run/agent' }), '/run/agent');
  if (process.platform === 'win32') assert.equal(load({ SFTP_AGENT: 'Auto' }), '\\\\.\\pipe\\openssh-ssh-agent');
  else assert.throws(() => load({ SFTP_AGENT: 'auto' }), /SSH_AUTH_SOCK is not set/);
});

test('SFTP says when the agent does not answer', async () => {
  const agentError = Object.assign(new Error('connect ENOENT'), { level: 'agent' });
  let listener;
  const transport = new SftpTransport({ host: 'example.com', sftpAgent: '/run/agent' }, {
    on(event, callback) { if (event === 'error') listener = callback; },
    async connect(options) {
      assert.equal(options.agent, '/run/agent');
      assert.equal(options.agentForward, undefined);
      assert.equal(options.tryKeyboard, undefined);
      listener(agentError);
      throw new Error('getConnection: connect ENOENT');
    }
  });
  await assert.rejects(transport.access(), error => error instanceof UserError && /SSH agent named by SFTP_AGENT did not answer/.test(error.message) && error.cause === agentError);
});
