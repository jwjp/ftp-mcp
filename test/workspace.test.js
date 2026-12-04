import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileType } from 'basic-ftp';
import { loadConfig } from '../src/config.js';
import { localPath, safePath } from '../src/paths.js';
import { FtpWorkspace } from '../src/workspace.js';

const hash = data => createHash('sha256').update(data).digest('hex');

function fakeClient(files) {
  return {
    async access() {}, async cd() {}, close() {},
    async list(dir) {
      const prefix = dir === '.' ? '' : `${dir}/`;
      const entries = new Map();
      for (const [name, bytes] of files) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const first = rest.split('/')[0];
        if (!first) continue;
        entries.set(first, { name: first, type: rest.includes('/') ? FileType.Directory : FileType.File, size: rest.includes('/') ? 0 : bytes.length });
      }
      return [...entries.values()];
    },
    async downloadTo(target, name) { await fs.writeFile(target, files.get(name)); },
    async uploadFrom(source, name) { files.set(name, await fs.readFile(source)); }
  };
}

test('rejects traversal, control characters, and excluded paths', () => {
  for (const bad of ['../secret', 'a/../b', '/absolute', 'a\\b', 'a\r\nDELE x', 'a//b', '.env', '.env.production', '.mcp.json', 'vendor/a.php', 'a/node_modules/x']) {
    assert.throws(() => safePath(bad));
  }
  assert.equal(safePath('src/Controller.php'), 'src/Controller.php');
});

test('rejects local symlink escape', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(localPath(root, 'link/file.php'), /symlink/i);
});

test('downloads selectively and rejects overwriting an unacknowledged local change', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['src/a.php', Buffer.from('remote')], ['vendor/skip.php', Buffer.from('skip')]]);
  const workspace = new FtpWorkspace({ host: 'example', port: 21, user: 'u', password: 'p', secure: true, remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  assert.deepEqual((await workspace.list()).map(item => item.name), ['src']);
  assert.equal((await workspace.download('src/a.php')).status, 'downloaded');
  await fs.writeFile(path.join(root, 'src', 'a.php'), 'local edit');
  await assert.rejects(workspace.download('src/a.php'), /Local file differs/);
  assert.equal((await workspace.download('src/a.php', hash('local edit'))).status, 'downloaded');
  assert.equal(await fs.readFile(path.join(root, 'src', 'a.php'), 'utf8'), 'remote');
});

test('upload requires preview and detects local or remote changes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['src/a.php', Buffer.from('old')]]);
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'a.php'), 'new');
  const workspace = new FtpWorkspace({ host: 'example', port: 21, user: 'u', password: 'p', secure: true, remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  await assert.rejects(workspace.upload('src/a.php', 'bad'), /preview/i);
  const first = await workspace.previewUpload('src/a.php');
  files.set('src/a.php', Buffer.from('other edit'));
  await assert.rejects(workspace.upload('src/a.php', first.uploadToken), /Remote file changed/);
  const second = await workspace.previewUpload('src/a.php');
  await fs.writeFile(path.join(root, 'src', 'a.php'), 'newer');
  await assert.rejects(workspace.upload('src/a.php', second.uploadToken), /Local file changed/);
  const third = await workspace.previewUpload('src/a.php');
  assert.equal((await workspace.upload('src/a.php', third.uploadToken)).status, 'uploaded');
  assert.equal(files.get('src/a.php').toString(), 'newer');
});

test('configuration requires an existing local root and validates FTP mode', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { FTP_HOST: 'example.com', FTP_USER: 'u', FTP_PASS: 'p', FTP_REMOTE_ROOT: '/project', FTP_LOCAL_ROOT: root };
  assert.equal(loadConfig(env).secure, true);
  assert.equal(loadConfig(env).port, 21);
  assert.equal(loadConfig({ ...env, FTP_SECURE: 'false' }).secure, false);
  assert.equal(loadConfig({ ...env, FTP_SECURE: 'implicit' }).port, 990);
  assert.equal(loadConfig({ ...env, FTP_SECURE: 'implicit', FTP_PORT: '2121' }).port, 2121);
  assert.throws(() => loadConfig({ ...env, FTP_REMOTE_ROOT: '/../secret' }));
});
