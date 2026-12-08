import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { FileType } from 'basic-ftp';
import { loadConfig } from '../src/config.js';
import { UserError } from '../src/paths.js';
import { FtpTransport, PING_TIMEOUT_MS, SftpTransport } from '../src/transports.js';
import { FtpWorkspace } from '../src/workspace.js';

// A fake transport that counts connections and records overlapping use.
function tracked(files, stats) {
  stats.connects ??= 0;
  stats.closes ??= 0;
  stats.pings ??= 0;
  stats.active ??= 0;
  stats.overlap ??= false;
  const busy = async work => {
    stats.active++;
    if (stats.active > 1) stats.overlap = true;
    try { await sleep(1); return await work(); }
    finally { stats.active--; }
  };
  return {
    async access() { stats.connects++; },
    async cd() {},
    async ping() {
      stats.pings++;
      if (stats.failPing) throw new Error('connection reset');
    },
    async close() { stats.closes++; },
    list: dir => busy(() => {
      if (stats.failList) throw new Error('listing failed');
      return [...files.keys()]
        .filter(name => dir === '.' ? !name.includes('/') : name.startsWith(`${dir}/`))
        .map(name => ({ name: path.posix.basename(name), type: FileType.File, size: files.get(name).length }));
    }),
    downloadTo: (target, name) => busy(() => new Promise(resolve => target.end(files.get(name), resolve)))
  };
}

async function workspaceFor(t, stats, config = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-conn-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['a.txt', Buffer.from('a')], ['b.txt', Buffer.from('b')]]);
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024, ...config }, () => tracked(files, stats));
  t.after(() => workspace.close());
  return workspace;
}

test('consecutive operations reuse one checked connection', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats);
  await workspace.list();
  await workspace.list();
  await workspace.download('a.txt');
  assert.equal(stats.connects, 1);
  assert.equal(stats.pings, 2, 'each reuse checks the idle connection first');
  assert.equal(stats.closes, 0);
  await workspace.close();
  assert.equal(stats.closes, 1);
});

test('concurrent operations take turns on the shared connection', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats);
  await Promise.all([workspace.list(), workspace.previewUpload('a.txt').catch(() => {}), workspace.download('b.txt'), workspace.list()]);
  assert.equal(stats.overlap, false);
  assert.equal(stats.connects, 1);
});

test('a failed operation discards its connection', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats);
  await workspace.list();
  stats.failList = true;
  await assert.rejects(workspace.list(), /listing failed/);
  assert.equal(stats.closes, 1);
  stats.failList = false;
  await workspace.list();
  assert.equal(stats.connects, 2);
});

test('an operation refused between requests keeps its connection', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats);
  await assert.rejects(workspace.download('missing.txt'), /Remote file does not exist/);
  await assert.rejects(workspace.list('nowhere'), /Remote directory does not exist/);
  // The documented way to replace a local copy: the first call is refused
  // with the local hash, and the second call supplies it.
  await fs.writeFile(path.join(workspace.config.localRoot, 'a.txt'), 'edited');
  const refused = await workspace.download('a.txt').catch(error => error);
  assert.match(refused.message, /Local file differs/);
  const expected = refused.message.match(/[a-f0-9]{64}/u)[0];
  assert.equal((await workspace.download('a.txt', expected)).status, 'downloaded');
  assert.equal(stats.connects, 1);
  assert.equal(stats.closes, 0);
  assert.equal(stats.pings, 3, 'the kept connection is still checked before each reuse');
});

test('a request that fails part-way discards its connection, also with a message for the user', async t => {
  const stats = {};
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-conn-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 16 }, () => {
    const client = tracked(new Map(), stats);
    // The listing understates the size, so the limit is met during the transfer.
    client.list = async () => [{ name: 'big.txt', type: FileType.File, size: 1 }];
    client.downloadTo = async target => { target.end(Buffer.alloc(64)); await once(target, 'finish'); };
    return client;
  });
  t.after(() => workspace.close());
  await assert.rejects(workspace.download('big.txt'), error => error instanceof UserError && /exceeds REMOTE_MAX_FILE_BYTES/.test(error.message));
  assert.equal(stats.closes, 1);
  await assert.rejects(workspace.download('missing.txt'), /Remote file does not exist/);
  assert.equal(stats.connects, 2);
});

test('a stale idle connection is replaced before the operation runs', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats);
  await workspace.list();
  stats.failPing = true;
  assert.deepEqual((await workspace.list()).entries.map(entry => entry.name), ['a.txt', 'b.txt']);
  assert.equal(stats.connects, 2);
  assert.equal(stats.closes, 1);
});

test('an idle connection closes after REMOTE_IDLE_TIMEOUT_MS', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats, { idleTimeoutMs: 20 });
  await workspace.list();
  assert.equal(stats.closes, 0);
  await sleep(60);
  assert.equal(stats.closes, 1);
  await workspace.list();
  assert.equal(stats.connects, 2);
  assert.equal(stats.pings, 0, 'a closed idle connection is not checked or reused');
});

test('REMOTE_IDLE_TIMEOUT_MS=0 connects for every operation', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats, { idleTimeoutMs: 0 });
  await workspace.list();
  await workspace.list();
  assert.equal(stats.connects, 2);
  assert.equal(stats.closes, 2);
});

test('a closed workspace keeps no connection open', async t => {
  const stats = {};
  const workspace = await workspaceFor(t, stats);
  await workspace.close();
  await workspace.list();
  assert.equal(stats.closes, 1);
});

test('REMOTE_IDLE_TIMEOUT_MS is validated', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-conn-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { REMOTE_PROTOCOL: 'ftps', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/', LOCAL_ROOT: root };
  assert.equal(loadConfig(env).idleTimeoutMs, 30_000);
  assert.equal(loadConfig({ ...env, REMOTE_IDLE_TIMEOUT_MS: '0' }).idleTimeoutMs, 0);
  for (const value of ['-1', '1.5', '2147483648', 'soon']) {
    assert.throws(() => loadConfig({ ...env, REMOTE_IDLE_TIMEOUT_MS: value }), /REMOTE_IDLE_TIMEOUT_MS/);
  }
});

test('FTP ping rejects a closed client and sends NOOP otherwise', async () => {
  const sent = [];
  const client = { closed: false, async send(command) { sent.push(command); } };
  const transport = new FtpTransport({}, client);
  await transport.ping();
  assert.deepEqual(sent, ['NOOP']);
  client.closed = true;
  await assert.rejects(transport.ping(), /closed/);
  assert.deepEqual(sent, ['NOOP']);
});

test('a keepalive check that gets no answer gives up after PING_TIMEOUT_MS', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ftpClosed = 0;
  const ftp = new FtpTransport({}, { closed: false, send() { return new Promise(() => {}); }, close() { ftpClosed++; } });
  const ftpPing = ftp.ping();
  t.mock.timers.tick(PING_TIMEOUT_MS - 1);
  assert.equal(ftpClosed, 0);
  t.mock.timers.tick(1);
  await assert.rejects(ftpPing, /keepalive check timed out/);
  assert.equal(ftpClosed, 1, 'the silent connection is closed');

  let sftpDestroyed = 0;
  const sftp = new SftpTransport({ sftpTimeoutMs: 30_000 }, {
    client: { destroy() { sftpDestroyed++; } },
    async exists() { return 'd'; },
    cwd() { return new Promise(() => {}); }
  });
  await sftp.cd('/project');
  const sftpPing = sftp.ping();
  t.mock.timers.tick(PING_TIMEOUT_MS);
  await assert.rejects(sftpPing, new RegExp(`keepalive check timed out after ${PING_TIMEOUT_MS} ms`));
  assert.equal(sftpDestroyed, 1);

  // A shorter SFTP_TIMEOUT_MS still wins.
  const quick = new SftpTransport({ sftpTimeoutMs: 1_000 }, {
    client: { destroy() {} },
    async exists() { return 'd'; },
    cwd() { return new Promise(() => {}); }
  });
  await quick.cd('/project');
  const quickPing = quick.ping();
  t.mock.timers.tick(1_000);
  await assert.rejects(quickPing, /timed out after 1000 ms/);
});
