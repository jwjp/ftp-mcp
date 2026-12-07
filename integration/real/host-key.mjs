// Checks how an SFTP connection decides to trust OpenSSH's host key when no
// fingerprint is pinned.
//
// Usage: node host-key.mjs <port> <fingerprint> <known_hosts file>...
//   fingerprint: the server's, as ssh-keygen -l prints it (SHA256:...).
//   known_hosts files: what ssh-keyscan wrote for this server, plain and hashed.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { FtpWorkspace } from '../../src/workspace.js';

const [port, fingerprint, ...knownHostsFiles] = process.argv.slice(2);
const local = await fs.mkdtemp(path.join(os.tmpdir(), 'host-key-local-'));
const env = {
  REMOTE_PROTOCOL: 'sftp', REMOTE_HOST: '127.0.0.1', REMOTE_PORT: port,
  REMOTE_USER: 'fixture', REMOTE_PASSWORD: 'fixture-password',
  REMOTE_ROOT: '/home/fixture', LOCAL_ROOT: local
};

async function list(home) {
  const workspace = new FtpWorkspace(loadConfig(env, { home }));
  try { return await workspace.list(''); }
  finally { await workspace.close(); }
}

async function homeWith(knownHosts) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'host-key-home-'));
  if (knownHosts !== null) {
    await fs.mkdir(path.join(home, '.ssh'));
    await fs.writeFile(path.join(home, '.ssh', 'known_hosts'), knownHosts);
  }
  return home;
}

// Nothing is trusted: the connection is refused, and the error shows the
// fingerprint the server presented so the user can check and pin it.
await assert.rejects(list(await homeWith(null)), error => {
  assert.match(error.message, /^No trusted host key for 127\.0\.0\.1:/);
  assert.ok(error.message.includes(`The server presented ${fingerprint}.`), error.message);
  return true;
});

// The keys ssh would record are trusted, under a plain or a hashed name.
for (const file of knownHostsFiles) {
  const knownHosts = await fs.readFile(file, 'utf8');
  assert.ok(knownHosts.trim(), `${file} is empty`);
  assert.ok(Array.isArray((await list(await homeWith(knownHosts))).entries), file);
}

// A different key on file for this server is a mismatch, not a first contact.
const other = `[127.0.0.1]:${port} ssh-ed25519 ${Buffer.from('some other host key').toString('base64')}\n`;
await assert.rejects(list(await homeWith(other)), /does not match the one recorded for 127\.0\.0\.1 in ~\/\.ssh\/known_hosts/);

console.log('sftp: verified host key trust from known_hosts, and the refusals without a matching key');
