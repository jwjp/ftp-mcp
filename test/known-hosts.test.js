import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { hostKeyAlgorithms, knownHostKeys } from '../src/known-hosts.js';
import { SftpTransport } from '../src/transports.js';

// A known_hosts line holds a key as base64; any bytes stand in for one here.
const blob = name => Buffer.from(`host key ${name}`).toString('base64');
const fingerprint = name => createHash('sha256').update(Buffer.from(`host key ${name}`)).digest('base64').replace(/=+$/u, '');
function hashed(name) {
  const salt = Buffer.from('twenty bytes of salt!');
  return `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(name).digest('base64')}`;
}

test('known_hosts keys are found by name, port, pattern, and hashed name', () => {
  const text = [
    '# a comment',
    '',
    `example.com,192.0.2.7 ssh-ed25519 ${blob('plain')} user@laptop`,
    `example.com ssh-rsa ${blob('rsa')}`,
    `other.example.com ssh-ed25519 ${blob('other')}`,
    `[example.com]:2222 ssh-ed25519 ${blob('port')}`,
    `${hashed('hidden.example.com')} ecdsa-sha2-nistp256 ${blob('hashed')}`,
    `${hashed('[hidden.example.com]:2222')} ssh-ed25519 ${blob('hashed port')}`,
    `*.internal.example,!secret.internal.example ssh-ed25519 ${blob('wildcard')}`,
    'broken line'
  ].join('\r\n');
  const keys = (host, port) => knownHostKeys(text, host, port);
  assert.deepEqual(keys('example.com'), [{ type: 'ssh-ed25519', sha256: fingerprint('plain') }, { type: 'ssh-rsa', sha256: fingerprint('rsa') }]);
  assert.deepEqual(keys('192.0.2.7'), [{ type: 'ssh-ed25519', sha256: fingerprint('plain') }]);
  assert.deepEqual(keys('EXAMPLE.com'), keys('example.com'));
  // Another port is another entry, and a name is not a prefix match.
  assert.deepEqual(keys('example.com', 2222), [{ type: 'ssh-ed25519', sha256: fingerprint('port') }]);
  assert.deepEqual(keys('example.com', 2200), []);
  assert.deepEqual(keys('ample.com'), []);
  assert.deepEqual(keys('hidden.example.com'), [{ type: 'ecdsa-sha2-nistp256', sha256: fingerprint('hashed') }]);
  assert.deepEqual(keys('Hidden.Example.com'), keys('hidden.example.com'));
  assert.deepEqual(keys('hidden.example.com', 2222), [{ type: 'ssh-ed25519', sha256: fingerprint('hashed port') }]);
  assert.deepEqual(keys('db.internal.example'), [{ type: 'ssh-ed25519', sha256: fingerprint('wildcard') }]);
  assert.deepEqual(keys('secret.internal.example'), []);
});

test('known_hosts markers revoke a key and never add one', () => {
  const text = [
    `example.com ssh-ed25519 ${blob('good')}`,
    `example.com ssh-rsa ${blob('stolen')}`,
    `@revoked * ssh-rsa ${blob('stolen')}`,
    // A certificate authority's key is not the server's own key.
    `@cert-authority *.example.com ssh-ed25519 ${blob('authority')}`
  ].join('\n');
  assert.deepEqual(knownHostKeys(text, 'example.com'), [{ type: 'ssh-ed25519', sha256: fingerprint('good') }]);
  assert.deepEqual(knownHostKeys(text, 'www.example.com'), []);
});

test('host key algorithms follow the key types on file', () => {
  assert.deepEqual(hostKeyAlgorithms([{ type: 'ssh-ed25519' }, { type: 'ssh-rsa' }, { type: 'ssh-ed25519' }]), ['ssh-ed25519', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']);
  assert.equal(hostKeyAlgorithms([{ type: 'sk-ssh-ed25519@openssh.com' }]), undefined);
  assert.equal(hostKeyAlgorithms([]), undefined);
});

test('SFTP trusts the keys in known_hosts when no fingerprint is pinned', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-home-'));
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-sftp-'));
  t.after(() => Promise.all([home, local].map(directory => fs.rm(directory, { recursive: true, force: true }))));
  const env = { REMOTE_PROTOCOL: 'sftp', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/project', LOCAL_ROOT: local };
  // No file, and a file without this server: nothing is trusted.
  assert.deepEqual(loadConfig(env, { home }).sftpKnownHostKeys, []);
  await fs.mkdir(path.join(home, '.ssh'));
  await fs.writeFile(path.join(home, '.ssh', 'known_hosts'), `example.com ssh-ed25519 ${blob('good')}\n[example.com]:2222 ssh-rsa ${blob('port')}\n`);
  assert.deepEqual(loadConfig({ ...env, REMOTE_HOST: 'unknown.example.com' }, { home }).sftpKnownHostKeys, []);
  const config = loadConfig(env, { home });
  assert.equal(config.sftpHostKeySha256, null);
  assert.deepEqual(config.sftpKnownHostKeys, [{ type: 'ssh-ed25519', sha256: fingerprint('good') }]);
  assert.deepEqual(loadConfig({ ...env, REMOTE_PORT: '2222' }, { home }).sftpKnownHostKeys, [{ type: 'ssh-rsa', sha256: fingerprint('port') }]);
  // A pinned fingerprint is the only key trusted; the file is not read.
  const pinned = loadConfig({ ...env, SFTP_HOST_KEY_SHA256: `SHA256:${fingerprint('pinned')}` }, { home });
  assert.equal(pinned.sftpHostKeySha256, fingerprint('pinned'));
  assert.deepEqual(pinned.sftpKnownHostKeys, []);

  let options;
  const transport = new SftpTransport(config, { client: { setNoDelay() {} }, async connect(value) { options = value; } });
  await transport.access();
  assert.equal(options.hostVerifier(Buffer.from('host key good')), true);
  assert.equal(options.hostVerifier(Buffer.from('host key other')), false);
  assert.deepEqual(options.algorithms, { serverHostKey: ['ssh-ed25519'] });
  await new SftpTransport(pinned, { client: { setNoDelay() {} }, async connect(value) { options = value; } }).access();
  assert.equal(options.hostVerifier(Buffer.from('host key pinned')), true);
  assert.equal(options.hostVerifier(Buffer.from('host key good')), false);
  assert.equal(options.algorithms, undefined);
});

test('a refused SFTP host key says where the trusted key came from', async () => {
  const denied = new Error('getConnection: Host denied (verification failed)');
  // The fake server presents a key before the connection is refused.
  const refusing = config => new SftpTransport({ host: 'example.com', ...config }, {
    async connect(options) {
      options.hostVerifier(Buffer.from('host key presented'));
      throw denied;
    }
  });
  await assert.rejects(refusing({ sftpHostKeySha256: fingerprint('pinned') }).access(), {
    message: /^The SFTP server's host key does not match SFTP_HOST_KEY_SHA256\./
  });
  await assert.rejects(refusing({ sftpKnownHostKeys: [{ type: 'ssh-ed25519', sha256: fingerprint('good') }] }).access(), {
    message: /^The SFTP server's host key does not match the one recorded for example\.com in ~\/\.ssh\/known_hosts\..*intercepted\.$/
  });
  // Nothing to compare with: show the fingerprint so it can be checked.
  await assert.rejects(refusing({}).access(), {
    message: `No trusted host key for example.com: SFTP_HOST_KEY_SHA256 is not set, and ~/.ssh/known_hosts has no key for this server. The server presented SHA256:${fingerprint('presented')}. Confirm the fingerprint through your hosting provider, then set SFTP_HOST_KEY_SHA256 to it, or connect once with ssh to record it.`
  });
});
