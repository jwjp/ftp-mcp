// Checks the SFTP logins that depend on the server's settings.
//
// Usage: node login.mjs <port> prompt   the server takes a password only as
//                                       the answer to a prompt
//        node login.mjs <port> agent    the agent at SSH_AUTH_SOCK holds a key
//                                       the server accepts for the user
//        node login.mjs <port> refused  it holds none
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { loadConfig } from '../../src/config.js';
import { FtpWorkspace } from '../../src/workspace.js';

const [port, scenario] = process.argv.slice(2);
const local = '/tmp/local/login';
await fs.mkdir(local, { recursive: true });

async function login(extra) {
  const workspace = new FtpWorkspace(loadConfig({
    REMOTE_PROTOCOL: 'sftp', REMOTE_HOST: '127.0.0.1', REMOTE_PORT: port,
    REMOTE_USER: 'fixture', REMOTE_ROOT: '/home/fixture', LOCAL_ROOT: local,
    SFTP_HOST_KEY_SHA256: process.env.SFTP_HOST_KEY_SHA256, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, ...extra
  }));
  try { return await workspace.list(''); }
  finally { await workspace.close(); }
}

if (scenario === 'prompt') {
  await login({ REMOTE_PASSWORD: 'fixture-password' });
  await assert.rejects(login({ REMOTE_PASSWORD: 'wrong' }), /SFTP login failed/);
} else if (scenario === 'agent') {
  await login({ SFTP_AGENT: 'auto' });
  await login({ SFTP_AGENT: process.env.SSH_AUTH_SOCK });
  await assert.rejects(login({ SFTP_AGENT: '/tmp/no-agent' }), /SSH agent named by SFTP_AGENT did not answer/);
} else {
  await assert.rejects(login({ SFTP_AGENT: 'auto' }), /SFTP login failed.*ssh-add -l/);
}
console.log(`sftp: verified login (${scenario})`);
