import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileType } from 'basic-ftp';
import { COMPARE_HASH_LIMIT, COMPARE_TREE_DIRECTORIES } from '../src/compare.js';
import { loadConfig } from '../src/config.js';
import { LIST_LIMIT } from '../src/listing.js';
import { localPath, safePath, UserError } from '../src/paths.js';
import { FtpTransport } from '../src/transports.js';
import { FtpWorkspace } from '../src/workspace.js';

const hash = data => createHash('sha256').update(data).digest('hex');

// files maps paths to contents; dirs holds directories with no files yet.
// modes holds permission bits; a file without an entry has none to report.
// A replacement sends RNFR and RNTO itself; route them to a fake's rename().
function renameCommands(client) {
  let source;
  client.protectWhitespace = async name => name;
  client.send = async command => {
    if (command.startsWith('RNFR ')) source = command.slice(5);
    else await client.rename(source, command.slice(5));
  };
  return client;
}

function fakeClient(files, dirs = new Set(), modes = new Map()) {
  return {
    async access() {}, async cd() {}, async ping() {}, close() {},
    async list(dir) {
      const prefix = dir === '.' ? '' : `${dir}/`;
      const entries = new Map();
      for (const name of dirs) {
        if (!name.startsWith(prefix)) continue;
        const first = name.slice(prefix.length).split('/')[0];
        if (first) entries.set(first, { name: first, type: FileType.Directory, size: 0 });
      }
      for (const [name, bytes] of files) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const first = rest.split('/')[0];
        if (!first) continue;
        entries.set(first, { name: first, type: rest.includes('/') ? FileType.Directory : FileType.File, size: rest.includes('/') ? 0 : bytes.length });
      }
      return [...entries.values()];
    },
    async downloadTo(target, name) { target.end(files.get(name)); await once(target, 'finish'); },
    async uploadFrom(source, name) { files.set(name, Buffer.concat(await source.toArray())); },
    async rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
      if (modes.has(from)) modes.set(to, modes.get(from));
      else modes.delete(to);
      modes.delete(from);
    },
    async remove(name) { files.delete(name); },
    async mode(name) { return modes.get(name) ?? null; },
    async chmod(name, mode) { modes.set(name, mode); },
    async mkdir(name) {
      if (dirs.has(name) || [...files.keys()].some(file => file === name || file.startsWith(`${name}/`))) throw new Error(`${name} exists`);
      dirs.add(name);
    },
    async rmdir(name) {
      if ([...files.keys(), ...dirs].some(item => item.startsWith(`${name}/`))) throw new Error(`${name} is not empty`);
      dirs.delete(name);
    }
  };
}

test('rejects traversal, control characters, and excluded paths', () => {
  for (const bad of ['../secret', 'a/../b', '/absolute', 'a\\b', 'a\r\nDELE x', 'a//b', '.env', '.env.production', '.mcp.json', 'vendor/a.php', 'a/node_modules/x']) {
    assert.throws(() => safePath(bad));
  }
  assert.equal(safePath('src/Controller.php'), 'src/Controller.php');
});

test('rejects Windows aliases of excluded paths', () => {
  for (const bad of ['.env::$DATA', '.mcp.json::$DATA', 'src/a.php:stream', '.mcp.json.', 'node_modules./x', 'src/a.php.']) {
    assert.throws(() => safePath(bad), /colon|trailing dot/);
  }
  for (const bad of ['NUL', 'con.php', 'src/COM1.txt', 'lpt9', 'AUX.tar.gz']) {
    assert.throws(() => safePath(bad, [], { platform: 'win32' }), /device/);
    assert.equal(safePath(bad, [], { platform: 'linux' }), bad);
  }
  assert.equal(safePath('src/console.php', [], { platform: 'win32' }), 'src/console.php');
});

test('rejects a short name that resolves to an excluded local directory', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules', 'x.js'), 'secret');
  const { execFileSync } = await import('node:child_process');
  const dir = path.join(root, 'node_modules');
  // Pass the command line verbatim: Node would escape the quotes as \", which
  // cmd does not understand.
  const shortName = () => execFileSync('cmd', ['/d', '/s', '/c', `"for %I in ("${dir}") do @echo %~snxI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
  let short = shortName();
  let assignment = 'not attempted';
  if (!short.includes('~')) {
    // Volumes often create no short names. An administrator can assign one.
    try { assignment = execFileSync('fsutil', ['file', 'setshortname', dir, 'NODEMO~1'], { encoding: 'utf8', stdio: 'pipe' }).trim() || 'succeeded'; }
    catch (error) { assignment = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() || error.message; }
    short = shortName();
  }
  if (!short.includes('~')) {
    // CI runs elevated, so a skip there would hide lost coverage.
    assert.notEqual(process.env.FTP_MCP_REQUIRE_SHORT_NAMES, '1', `No 8.3 short name could be created for ${dir} (lookup: ${short}; fsutil: ${assignment}).`);
    return t.skip('8.3 short names are unavailable on this volume');
  }
  assert.equal(safePath(`${short}/x.js`), `${short}/x.js`);
  await assert.rejects(localPath(root, `${short}/x.js`), /excluded/);
  await assert.rejects(localPath(root, `${short}/new.js`), /excluded/);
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
  assert.deepEqual((await workspace.list()).entries.map(item => item.name), ['src']);
  assert.equal((await workspace.download('src/a.php')).status, 'downloaded');
  if (process.platform !== 'win32') {
    const file = path.join(root, 'src', 'a.php');
    assert.equal((await fs.stat(file)).mode & 0o077, 0);
    await fs.chmod(file, 0o640);
  }
  await fs.writeFile(path.join(root, 'src', 'a.php'), 'local edit');
  await assert.rejects(workspace.download('src/a.php'), /Local file differs/);
  assert.equal((await workspace.download('src/a.php', hash('local edit'))).status, 'downloaded');
  assert.equal(await fs.readFile(path.join(root, 'src', 'a.php'), 'utf8'), 'remote');
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(root, 'src', 'a.php'))).mode & 0o777, 0o640);
  }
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

test('a batch previews several files and uploads those that differ with one token', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'new', 'deep'), { recursive: true });
  for (const [name, text] of [['a.php', 'new a'], ['same.php', 'same'], ['new/b.php', 'b'], ['new/deep/c.php', 'c']]) await fs.writeFile(path.join(root, name), text);
  const files = new Map([['a.php', Buffer.from('old a')], ['same.php', Buffer.from('same')]]);
  const dirs = new Set();
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files, dirs));
  const preview = await workspace.previewUploadBatch(['a.php', 'same.php', 'new/b.php', 'new/deep/c.php']);
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.files.map(file => [file.path, file.changed, file.createDirectories]), [
    ['a.php', true, []], ['same.php', false, []], ['new/b.php', true, ['new']], ['new/deep/c.php', true, ['new', 'new/deep']]
  ]);
  assert.equal(preview.files[0].uploadToken, undefined);
  // The token belongs to the batch tool, and works once.
  await assert.rejects(workspace.upload('a.php', preview.uploadToken), /pass it to remote_upload_batch/);
  const result = await workspace.uploadBatch(preview.uploadToken);
  assert.equal(result.status, 'uploaded');
  // Two files shared a missing directory; the first created it.
  assert.deepEqual(result.files.map(file => [file.path, file.status, file.createdDirectories]), [
    ['a.php', 'uploaded', undefined], ['new/b.php', 'uploaded', ['new']], ['new/deep/c.php', 'uploaded', ['new/deep']]
  ]);
  assert.deepEqual([...files].map(([name, data]) => [name, data.toString()]).sort(), [['a.php', 'new a'], ['new/b.php', 'b'], ['new/deep/c.php', 'c'], ['same.php', 'same']]);
  await assert.rejects(workspace.uploadBatch(preview.uploadToken), /Run remote_preview_upload_batch again/);
  // Nothing differs any more, so there is nothing to approve.
  assert.deepEqual(await workspace.previewUploadBatch(['a.php', 'same.php']).then(again => [again.changed, again.uploadToken]), [false, null]);
  const single = await fs.writeFile(path.join(root, 'a.php'), 'newer a').then(() => workspace.previewUpload('a.php'));
  await assert.rejects(workspace.uploadBatch(single.uploadToken), /pass it to remote_upload with its path/);
});

test('a batch stops at the first file that fails and says where it stopped', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['a.php', 'b.php', 'c.php', 'd.php']) await fs.writeFile(path.join(root, name), `new ${name}`);
  const files = new Map(['a.php', 'b.php', 'c.php', 'd.php'].map(name => [name, Buffer.from(`old ${name}`)]));
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  const preview = await workspace.previewUploadBatch(['a.php', 'b.php', 'c.php', 'd.php']);
  // Another writer changes one file between the preview and the upload.
  files.set('c.php', Buffer.from('someone else'));
  await assert.rejects(workspace.uploadBatch(preview.uploadToken), error => {
    assert.equal(error.message, 'Uploaded a.php, b.php. c.php failed: Remote file changed since the preview. Not attempted: d.php. Preview the files that were not uploaded again.');
    // The same as fields, in the shape of a batch result.
    assert.deepEqual({ ...error.details, files: error.details.files.map(file => [file.path, file.status]) }, {
      status: 'stopped',
      files: [['a.php', 'uploaded'], ['b.php', 'uploaded']],
      failed: { path: 'c.php', reason: 'Remote file changed since the preview.' },
      notAttempted: ['d.php']
    });
    return true;
  });
  assert.deepEqual([...files].map(([name, data]) => [name, data.toString()]), [['a.php', 'new a.php'], ['b.php', 'new b.php'], ['c.php', 'someone else'], ['d.php', 'old d.php']]);
  // An unexpected error is reported by its code only, as for one file.
  const again = await workspace.previewUploadBatch(['d.php']);
  const failing = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => ({ async access() { throw Object.assign(new Error('secret detail'), { code: 'ECONNREFUSED' }); }, close() {} }));
  failing.previews = workspace.previews;
  await assert.rejects(failing.uploadBatch(again.uploadToken), { message: 'd.php failed: Remote operation failed (ECONNREFUSED). Check connectivity and server settings. Preview the files that were not uploaded again.' });
});

test('a batch preview rejects bad lists and names the file an error is about', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'a');
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(new Map([['dir/x', Buffer.from('x')]])));
  await assert.rejects(workspace.previewUploadBatch([]), /between 1 and 20 files/);
  await assert.rejects(workspace.previewUploadBatch(Array.from({ length: 21 }, (_, i) => `f${i}`)), /between 1 and 20 files/);
  await assert.rejects(workspace.previewUploadBatch(['a.php', 'a.php']), /Name each file once/);
  await assert.rejects(workspace.previewUploadBatch(['a.php', '.env']), /excluded/);
  await assert.rejects(workspace.previewUploadBatch(['a.php', 'missing.php']), { message: 'missing.php: Local file does not exist.' });
  assert.equal(workspace.previews.size, 0);
});

test('download enforces the byte cap even when the remote listing understates size', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['too-big.txt', Buffer.alloc(2048)]]);
  const fake = fakeClient(files);
  const listed = fake.list;
  fake.list = async dir => (await listed(dir)).map(item => ({ ...item, size: 1 }));
  fake.downloadTo = async (target, name) => {
    const data = files.get(name);
    const done = once(target, 'finish');
    target.write(data.subarray(0, 512));
    target.end(data.subarray(512));
    await done;
  };
  await fs.writeFile(path.join(root, 'too-big.txt'), 'local');
  const workspace = new FtpWorkspace({ host: 'example', port: 21, user: 'u', password: 'p', secure: false, remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  await assert.rejects(workspace.download('too-big.txt', hash('local')), /REMOTE_MAX_FILE_BYTES/);
  assert.equal(await fs.readFile(path.join(root, 'too-big.txt'), 'utf8'), 'local');
  assert.deepEqual(await fs.readdir(root), ['too-big.txt']);
});

test('read returns a remote file exactly and leaves the local copy alone', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const text = '﻿<?php\r\n// 한글 주석\r\n$a = "x";\n';
  const files = new Map([
    ['site/a.php', Buffer.from(text)], ['site/empty.txt', Buffer.alloc(0)],
    ['site/zero.bin', Buffer.from('ab\0cd')], ['site/latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9])],
    ['.env', Buffer.from('SECRET=1')]
  ]);
  await fs.mkdir(path.join(root, 'site'));
  await fs.writeFile(path.join(root, 'site', 'a.php'), 'local edit');
  const fake = fakeClient(files);
  let downloads = 0;
  const download = fake.downloadTo;
  fake.downloadTo = (...args) => { downloads++; return download(...args); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const read = await workspace.read('site/a.php');
  assert.deepEqual(read, { path: 'site/a.php', sha256: hash(text), bytes: Buffer.byteLength(text), text });
  assert.equal(await fs.readFile(path.join(root, 'site', 'a.php'), 'utf8'), 'local edit');
  assert.deepEqual(await fs.readdir(path.join(root, 'site')), ['a.php']);
  assert.deepEqual(await workspace.read('site/empty.txt'), { path: 'site/empty.txt', sha256: hash(''), bytes: 0, text: '' });
  downloads = 0;
  await assert.rejects(workspace.read('site/zero.bin'), /not UTF-8 text; use remote_download/);
  await assert.rejects(workspace.read('site/latin1.txt'), /not UTF-8 text/);
  await assert.rejects(workspace.read('site/missing.txt'), /does not exist/);
  await assert.rejects(workspace.read('site'), /not a regular file/);
  await assert.rejects(workspace.read('.env'), /excluded/);
  await assert.rejects(workspace.read('../a.php'), /parent/);
  assert.equal(downloads, 2, 'only the two files that were there to read');
});

test('read refuses a file over its limit, from the listing or while reading', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { READ_LIMIT_BYTES } = await import('../src/text.js');
  const files = new Map([['big.txt', Buffer.alloc(READ_LIMIT_BYTES + 1, 'a')], ['fits.txt', Buffer.alloc(READ_LIMIT_BYTES, 'a')]]);
  const fake = fakeClient(files);
  let downloads = 0;
  const download = fake.downloadTo;
  fake.downloadTo = (...args) => { downloads++; return download(...args); };
  const config = { remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 * 1024 };
  const workspace = new FtpWorkspace(config, () => fake);
  assert.equal((await workspace.read('fits.txt')).bytes, READ_LIMIT_BYTES);
  // A listed size over the limit refuses without a transfer.
  downloads = 0;
  await assert.rejects(workspace.read('big.txt'), new RegExp(`larger than ${READ_LIMIT_BYTES} bytes.*remote_download`));
  assert.equal(downloads, 0);
  // A listing without sizes, or one that understates, is caught while reading.
  const listed = fake.list;
  fake.list = async dir => (await listed(dir)).map(item => ({ ...item, size: NaN }));
  await assert.rejects(workspace.read('big.txt'), /larger than/);
  // A smaller REMOTE_MAX_FILE_BYTES is the limit then.
  fake.list = listed;
  await assert.rejects(new FtpWorkspace({ ...config, maxBytes: 100 }, () => fake).read('fits.txt'), /REMOTE_MAX_FILE_BYTES/);
  fake.list = async dir => (await listed(dir)).map(item => ({ ...item, size: 1 }));
  await assert.rejects(new FtpWorkspace({ ...config, maxBytes: 100 }, () => fake).read('fits.txt'), /larger than 100 bytes/);
});

test('streamed upload rejects a local file that grows past the limit after its initial check', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'target.txt');
  await fs.writeFile(file, 'replacement');
  const files = new Map([['target.txt', Buffer.from('original')]]);
  const fake = fakeClient(files);
  fake.uploadFrom = async (source, name) => {
    files.set(name, Buffer.alloc(0));
    await fs.appendFile(file, Buffer.alloc(1024));
    for await (const chunk of source) files.set(name, chunk);
  };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const preview = await workspace.previewUpload('target.txt');
  await assert.rejects(workspace.upload('target.txt', preview.uploadToken), /REMOTE_MAX_FILE_BYTES/);
  assert.deepEqual([...files], [['target.txt', Buffer.from('original')]]);
});

test('a short remote transfer preserves the original and removes the partial download', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'target.txt');
  await fs.writeFile(file, 'local');
  const files = new Map([['target.txt', Buffer.from('complete remote file')]]);
  const client = fakeClient(files);
  client.downloadTo = async target => {
    const done = once(target, 'finish');
    target.end('short');
    await done;
  };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => client);
  await assert.rejects(workspace.download('target.txt', hash('local')), /Remote transfer ended before the listed file size/);
  assert.equal(await fs.readFile(file, 'utf8'), 'local');
  assert.deepEqual(await fs.readdir(root), ['target.txt']);
});

test('failed staged replacement leaves original remote bytes intact and cleans the stage', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new');
  const files = new Map([['a.php', Buffer.from('old')]]);
  const fake = fakeClient(files);
  fake.rename = async () => { throw new Error('rename refused'); };
  const workspace = new FtpWorkspace({ host: 'example', port: 21, user: 'u', password: 'p', secure: false, remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const preview = await workspace.previewUpload('a.php');
  await assert.rejects(workspace.upload('a.php', preview.uploadToken), /rename refused/);
  assert.equal(files.get('a.php').toString(), 'old');
  assert.deepEqual([...files.keys()], ['a.php']);
});

test('concurrent uploads cannot commit two previews of the same remote version', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new');
  const files = new Map([['a.php', Buffer.from('old')]]);
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  const first = await workspace.previewUpload('a.php');
  const second = await workspace.previewUpload('a.php');
  const [uploaded, rejected] = await Promise.allSettled([
    workspace.upload('a.php', first.uploadToken),
    workspace.upload('a.php', second.uploadToken)
  ]);
  assert.equal(uploaded.value?.status, 'uploaded');
  assert.match(rejected.reason?.message, /Remote file changed/);
});

test('FTP backup is kept until final verification and excluded from transfers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new');
  for (const outcome of ['verification failure', 'cleanup failure', 'success']) {
    const files = new Map([['a.php', Buffer.from('old')]]);
    const fake = fakeClient(files);
    const rename = fake.rename;
    const transport = new FtpTransport({}, renameCommands({
      async rename(from, to) {
        if (files.has(to)) throw Object.assign(new Error('550 destination exists'), { code: 550 });
        await rename(from, to);
        if (to === 'a.php' && outcome === 'verification failure') files.set(to, Buffer.from('unexpected'));
      }
    }));
    fake.rename = transport.rename.bind(transport);
    if (outcome === 'cleanup failure') fake.remove = async () => { throw new Error('cleanup failed'); };
    const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
    const preview = await workspace.previewUpload('a.php');
    const upload = workspace.upload('a.php', preview.uploadToken);
    if (outcome === 'verification failure') await assert.rejects(upload, /previous version remains at \.mcp-backup-/);
    else if (outcome === 'cleanup failure') assert.match((await upload).warning, /previous version remains at \.mcp-backup-/);
    else assert.equal((await upload).warning, undefined);

    const backup = [...files.keys()].find(name => name.startsWith('.mcp-backup-'));
    if (outcome === 'success') {
      assert.equal(backup, undefined);
    } else {
      assert.equal(files.get(backup)?.toString(), 'old');
      assert.deepEqual((await workspace.list()).entries.map(entry => entry.name), ['a.php']);
      await assert.rejects(workspace.download(backup), /excluded/);
    }
  }
});

test('failed FTP replacement reports recovery paths even if rollback and cleanup both fail', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new');
  for (const loseBackupMoveReply of [true, false]) {
    const files = new Map([['a.php', Buffer.from('old')]]);
    const fake = fakeClient(files);
    const rename = fake.rename;
    const transport = new FtpTransport({}, renameCommands({
      list: fake.list,
      async rename(from, to) {
        if (to === 'a.php') throw Object.assign(new Error('550 rename refused'), { code: 550 });
        await rename(from, to);
        if (loseBackupMoveReply) throw new Error('backup move reply lost');
      }
    }));
    fake.rename = transport.rename.bind(transport);
    fake.remove = async () => { throw new Error('cleanup refused'); };
    const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
    const preview = await workspace.previewUpload('a.php');
    await assert.rejects(workspace.upload('a.php', preview.uploadToken), error => {
      const backup = [...files.keys()].find(name => name.startsWith('.mcp-backup-'));
      const stage = [...files.keys()].find(name => name.startsWith('.mcp-upload-'));
      assert.match(error.message, loseBackupMoveReply ? /Could not confirm the FTP backup move/ : /Upload replacement failed/);
      assert.ok(backup && error.message.includes(backup));
      assert.ok(stage && error.message.includes(stage));
      assert.equal(files.get(backup).toString(), 'old');
      assert.equal(files.get(stage).toString(), 'new');
      return true;
    });
  }
});

test('configuration requires an existing local root and validates FTP mode', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { REMOTE_PROTOCOL: 'ftps', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/project', LOCAL_ROOT: root };
  assert.equal(loadConfig(env).secure, true);
  assert.equal(loadConfig(env).port, 21);
  assert.deepEqual(loadConfig(env).warnings, []);
  assert.deepEqual(loadConfig({ ...env, REMOTE_PROTOCOL: 'ftp' }).warnings.map(w => /plain FTP/.test(w)), [true]);
  assert.equal(loadConfig({ ...env, REMOTE_PROTOCOL: 'ftp' }).secure, false);
  assert.equal(loadConfig({ ...env, REMOTE_PROTOCOL: 'ftps-implicit' }).port, 990);
  assert.equal(loadConfig({ ...env, REMOTE_PROTOCOL: 'ftps-implicit', REMOTE_PORT: '2121' }).port, 2121);
  assert.throws(() => loadConfig({ ...env, REMOTE_PROTOCOL: 'scp' }), /REMOTE_PROTOCOL must be/);
  for (const name of ['REMOTE_PROTOCOL', 'REMOTE_HOST', 'REMOTE_USER', 'REMOTE_PASSWORD', 'REMOTE_ROOT', 'LOCAL_ROOT']) {
    assert.throws(() => loadConfig({ ...env, [name]: undefined }), { message: `Missing ${name}.` });
  }
  assert.throws(() => loadConfig({ ...env, REMOTE_ROOT: '/../secret' }));
  assert.throws(() => loadConfig({ ...env, REMOTE_PASSWORD: 'line\nbreak' }), /unsupported by FTP/);
  for (const host of ['ftp://example.com', 'user@example.com', 'example.com/site', 'example .com']) {
    assert.throws(() => loadConfig({ ...env, REMOTE_HOST: host }), /REMOTE_HOST/);
  }
  assert.equal(loadConfig({ ...env, REMOTE_HOST: '::1' }).host, '::1');
});

test('configuration refuses the variable names of versions before 0.12', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { REMOTE_PROTOCOL: 'ftps', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/project', LOCAL_ROOT: root };
  // An exclusion that is no longer read must not be dropped in silence.
  assert.throws(() => loadConfig({ ...env, FTP_EXCLUDE: 'uploads' }), { message: 'FTP_EXCLUDE is no longer read. Use the REMOTE_* names from the README.' });
  assert.throws(() => loadConfig({ FTP_HOST: 'example.com', FTP_PASS: 'p', FTP_SECURE: 'false' }), { message: 'FTP_HOST, FTP_PASS, FTP_SECURE are no longer read. Use the REMOTE_* names from the README.' });
  // A blank one is unset, and other tools' variables are not this server's.
  assert.equal(loadConfig({ ...env, FTP_HOST: '', FTP_PROXY: 'http://proxy.example.com', SFTP_TIMEOUT_MS: '1000' }).host, 'example.com');
});

test('configuration treats empty and blank values as unset', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // An MCP client leaves "" behind for an unset ${VAR} reference.
  const env = { REMOTE_PROTOCOL: 'ftp', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/project', LOCAL_ROOT: root };
  for (const blank of ['', '  ', '\t']) {
    const config = loadConfig({ ...env, REMOTE_PORT: blank, REMOTE_EXCLUDE: blank, REMOTE_MAX_FILE_BYTES: blank, REMOTE_ALLOW_DELETE: blank });
    assert.equal(config.port, 21);
    assert.deepEqual(config.extra, []);
    assert.equal(config.maxBytes, 10 * 1024 * 1024);
    assert.equal(config.allowDelete, false);
    assert.throws(() => loadConfig({ ...env, REMOTE_HOST: blank }), /Missing REMOTE_HOST/);
    assert.throws(() => loadConfig({ ...env, REMOTE_PROTOCOL: blank }), /Missing REMOTE_PROTOCOL/);
    assert.throws(() => loadConfig({ ...env, REMOTE_PASSWORD: blank }), /Missing REMOTE_PASSWORD/);
  }
  // Only blank values are dropped; a password keeps its own spaces.
  assert.equal(loadConfig({ ...env, REMOTE_PASSWORD: ' secret ' }).password, ' secret ');
});

test('excludes credential stores and agent configuration', () => {
  for (const bad of [
    '.ssh/id_ed25519', 'home/.netrc', '.git-credentials', 'admin/.htpasswd', '.npmrc', 'app/.pypirc', '.pgpass',
    '.claude/settings.json', 'sub/.codex/config.toml', '.CLAUDE/settings.local.json',
    '.vscode/mcp.json', '.vscode/tasks.json', '.cursor/mcp.json', '.gemini/settings.json', '.hg/hgrc',
    '.amazonq/mcp.json', '.continue/mcpServers/db.yaml', '.idea/workspace.xml', '.kiro/hooks/lint.json', '.kiro/settings/mcp.json',
    '.opencode/plugins/run.js', 'opencode.json', 'sub/opencode.jsonc', '.roo/mcp.json', '.windsurf/hooks.json', '.zed/tasks.json',
    '.github/hooks/session.json', 'app/.GitHub/Hooks/x.json',
    '.aider.conf.yml', '.clinerules/hooks/PreToolUse', '.junie/mcp/mcp.json', '.qwen/settings.json', '.trae/mcp.json',
    '.yarnrc', '.yarnrc.yml', 'app/.YARNRC.yml', '.envrc', 'sub/.envrc',
    '.pnpmfile.cjs', 'app/.pnpmfile.mjs', '.aws/credentials', 'id_rsa', 'keys/id_dsa', 'id_ecdsa', 'id_ecdsa_sk', 'keys/ID_ED25519', 'id_ed25519_sk'
  ]) {
    assert.throws(() => safePath(bad), /excluded/);
  }
  for (const good of ['docs/claude.md', 'src/vscode.js', 'cursor.php', 'npmrc.example', '.github/workflows/test.yml', 'hooks/.github', 'src/hooks/useZed.js', 'idea.txt', 'yarnrc.example', '.envrc.sample', 'envrc', 'pnpmfile.js', 'pnpm-lock.yaml', 'aws/client.php', 'id_rsa.pub', 'src/id_rsa.php', 'certs/ca.pem']) {
    assert.equal(safePath(good), good);
  }
});

test('list pages through allowed entries in name order', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 };
  const make = count => new Map(Array.from({ length: count }, (_, i) => [`f${i}.txt`, Buffer.from('x')]));
  const full = await new FtpWorkspace(config, () => fakeClient(make(200))).list();
  assert.equal(full.entries.length, 200);
  assert.equal(full.truncated, false);
  const over = await new FtpWorkspace(config, () => fakeClient(new Map([...make(200), ['.env', Buffer.from('x')]]))).list();
  assert.equal(over.truncated, false, 'excluded entries do not count toward the limit');
  const files = make(201);
  const workspace = new FtpWorkspace(config, () => fakeClient(files));
  const more = await workspace.list();
  assert.equal(more.entries.length, 200);
  assert.equal(more.truncated, true);
  assert.equal(more.nextCursor, more.entries.at(-1).name);
  const expected = [...files.keys()].sort();
  assert.deepEqual(more.entries.map(entry => entry.name), expected.slice(0, 200));
  files.delete(more.nextCursor);
  files.set('before-cursor.txt', Buffer.from('new'));
  const last = await workspace.list('', more.nextCursor);
  assert.deepEqual(last.entries.map(entry => entry.name), expected.slice(200));
  assert.equal(last.truncated, false);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(await workspace.list('', expected.at(-1)), { entries: [], truncated: false, nextCursor: null });
});

test('list names the files an interrupted upload left behind', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const backup = '.mcp-backup-11111111-2222-3333-4444-555555555555.tmp';
  const stage = '.mcp-upload-11111111-2222-3333-4444-555555555555.tmp';
  const files = new Map([
    ['a.php', Buffer.from('x')],
    [`src/${stage}`, Buffer.from('partial')],
    [`src/${backup}`, Buffer.from('previous')],
    // A local download's temporary name is not something an upload leaves.
    ['src/.mcp-download-11111111-2222-3333-4444-555555555555.tmp', Buffer.from('x')],
    ['src/b.php', Buffer.from('x')]
  ]);
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  // A directory without leftovers answers as before.
  assert.deepEqual(Object.keys(await workspace.list()), ['entries', 'truncated', 'nextCursor']);
  const listed = await workspace.list('src');
  assert.deepEqual(listed.entries.map(entry => entry.name), ['b.php']);
  assert.deepEqual(listed.leftovers, [backup, stage]);
  // They are named on every page, and stay out of reach of the tools.
  assert.deepEqual((await workspace.list('src', 'b.php')).leftovers, [backup, stage]);
  await assert.rejects(workspace.download(`src/${backup}`), /excluded/);
});

test('list and compare count the entries they do not show', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const x = Buffer.from('x');
  const files = new Map([
    ['a.php', x], ['b.php', x], ['a:b.txt', x], ['end.', x], ['.env', x], ['vendor/lib.php', x],
    ['.mcp-backup-11111111-2222-3333-4444-555555555555.tmp', x],
    ['one/.env', x], ['one/a.php', x], ['two/.env', x], ['two/a:b', x], ['two/a.php', x]
  ]);
  const client = fakeClient(files);
  const list = client.list;
  client.list = async dir => [...await list(dir), ...(dir === '.' ? [{ name: 'link', type: FileType.SymbolicLink, size: 1 }] : [])];
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => client);
  // A symlink, two names, an excluded file and directory. The backup file is
  // named as a leftover instead. Every page gives the number.
  const listed = await workspace.list();
  assert.deepEqual(listed.entries.map(entry => entry.name), ['a.php', 'b.php', 'one', 'two']);
  assert.equal(listed.leftovers.length, 1);
  assert.equal(listed.hidden, 5);
  assert.equal((await workspace.list('', 'a.php')).hidden, 5);

  for (const name of ['one', 'two']) {
    await fs.mkdir(path.join(root, name));
    await fs.writeFile(path.join(root, name, 'a.php'), 'x');
  }
  await fs.writeFile(path.join(root, 'one', '.env'), 'x');
  await fs.writeFile(path.join(root, 'a.php'), 'x');
  const flat = await workspace.compare();
  assert.equal(flat.remoteHidden, 6);
  assert.ok(!('localHidden' in flat), 'absent when nothing is hidden');
  assert.equal((await workspace.compare('', 'one')).remoteHidden, 6);

  // A recursive compare adds up the directories on both sides.
  const tree = await workspace.compare('', '', false, true);
  assert.deepEqual([tree.localHidden, tree.remoteHidden], [1, 9]);
  // A resumed call leaves out those on its way that an earlier call counted.
  const rest = await workspace.compare('', 'one/a.php', false, true);
  assert.deepEqual([rest.localHidden, rest.remoteHidden], [undefined, 2]);
  assert.equal((await workspace.compare('', 'one', false, true)).remoteHidden, 3);
});

test('an acknowledged download of identical content reports unchanged and leaves no temporary file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = Buffer.alloc(200 * 1024, 3);
  await fs.writeFile(path.join(root, 'same.bin'), data);
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 * 1024 }, () => fakeClient(new Map([['same.bin', data]])));
  const result = await workspace.download('same.bin', hash(data));
  assert.deepEqual(result, { path: 'same.bin', status: 'unchanged', sha256: hash(data), bytes: data.length });
  assert.deepEqual(await fs.readdir(root), ['same.bin']);
});

test('a download refused for a differing local file reads the remote file only when the sizes match', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['a.txt', Buffer.from('remote text')]]);
  const sizes = new Map();
  let reads = 0;
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => {
    const client = fakeClient(files);
    return {
      ...client,
      async list(dir) { return (await client.list(dir)).map(item => sizes.has(item.name) ? { ...item, size: sizes.get(item.name) } : item); },
      async downloadTo(target, name) { reads++; return client.downloadTo(target, name); }
    };
  });
  const local = path.join(root, 'a.txt');
  const refusal = text => ({ message: `Local file differs. Its SHA-256 is ${hash(text)}; replacing it discards the local changes. Tell the user, and pass this hash as expectedLocalSha256 only once they agree.` });
  // Another size: the listing is enough.
  await fs.writeFile(local, 'local');
  await assert.rejects(workspace.download('a.txt'), refusal('local'));
  await assert.rejects(workspace.download('a.txt', hash('something else')), refusal('local'));
  assert.equal(reads, 0);
  // The same size: only the contents can tell.
  await fs.writeFile(local, 'local  text');
  await assert.rejects(workspace.download('a.txt'), refusal('local  text'));
  assert.equal(reads, 1);
  await fs.writeFile(local, 'remote text');
  assert.equal((await workspace.download('a.txt')).status, 'unchanged');
  assert.equal(reads, 2);
  // A listing without a usable size is not taken for a difference.
  sizes.set('a.txt', NaN);
  assert.equal((await workspace.download('a.txt')).status, 'unchanged');
  assert.equal(reads, 3);
  // A listing that is wrong costs one more call: with the hash, the file is
  // read and found to be the same.
  sizes.set('a.txt', 5);
  await assert.rejects(workspace.download('a.txt'), refusal('remote text'));
  assert.equal(reads, 3);
  assert.deepEqual(await workspace.download('a.txt', hash('remote text')), { path: 'a.txt', status: 'unchanged', sha256: hash('remote text'), bytes: 11 });
  assert.equal(await fs.readFile(local, 'utf8'), 'remote text');
  assert.deepEqual(await fs.readdir(root), ['a.txt']);
});

test('upload reads the remote file only to verify the stage and to recheck before the rename', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new content');
  await fs.writeFile(path.join(root, 'b.php'), 'brand new');
  const files = new Map([['a.php', Buffer.from('old')]]);
  const fake = fakeClient(files);
  const reads = [];
  const download = fake.downloadTo;
  fake.downloadTo = (target, name) => { reads.push(name.startsWith('.mcp-upload-') ? 'stage' : name); return download(target, name); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  for (const [name, expected] of [['a.php', ['stage', 'a.php']], ['b.php', ['stage']]]) {
    const preview = await workspace.previewUpload(name);
    reads.length = 0;
    const result = await workspace.upload(name, preview.uploadToken);
    assert.deepEqual(reads, expected);
    assert.deepEqual(result, { path: name, status: 'uploaded', sha256: preview.localSha256, bytes: preview.localBytes });
    assert.equal(files.get(name).toString(), (await fs.readFile(path.join(root, name))).toString());
  }
});

test('upload stops before sending bytes when the remote size changed, and rechecks same-size changes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new');
  const files = new Map([['a.php', Buffer.from('old')]]);
  const fake = fakeClient(files);
  let sent = 0;
  const uploadFrom = fake.uploadFrom;
  fake.uploadFrom = (source, name) => { sent++; return uploadFrom(source, name); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);

  for (const change of [() => files.set('a.php', Buffer.from('longer')), () => files.delete('a.php')]) {
    files.set('a.php', Buffer.from('old'));
    const preview = await workspace.previewUpload('a.php');
    change();
    await assert.rejects(workspace.upload('a.php', preview.uploadToken), /Remote file changed since the preview/);
    assert.equal(sent, 0);
  }

  files.set('a.php', Buffer.from('old'));
  const preview = await workspace.previewUpload('a.php');
  files.set('a.php', Buffer.from('OLD'));
  await assert.rejects(workspace.upload('a.php', preview.uploadToken), /Remote file changed during upload/);
  assert.equal(sent, 1);
  assert.deepEqual([...files.keys()], ['a.php']);
  assert.equal(files.get('a.php').toString(), 'OLD');
});

test('upload verification rejects a renamed file of the wrong size', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.php'), 'new');
  const files = new Map();
  const fake = fakeClient(files);
  const rename = fake.rename;
  fake.rename = async (from, to) => { await rename(from, to); files.set(to, Buffer.from('truncated?')); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const preview = await workspace.previewUpload('a.php');
  await assert.rejects(workspace.upload('a.php', preview.uploadToken), /Upload verification failed/);
});

test('upload creates the missing remote directories its preview listed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src', 'new', 'deep'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'new', 'deep', 'a.php'), 'fresh');
  await fs.writeFile(path.join(root, 'src', 'b.php'), 'beside');
  const files = new Map([['src/old.php', Buffer.from('old')]]);
  const dirs = new Set();
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files, dirs));
  const preview = await workspace.previewUpload('src/new/deep/a.php');
  assert.deepEqual(preview.createDirectories, ['src/new', 'src/new/deep']);
  assert.equal(preview.remoteSha256, null);
  // The preview itself changes nothing.
  assert.deepEqual([...dirs], []);
  const result = await workspace.upload('src/new/deep/a.php', preview.uploadToken);
  assert.equal(result.status, 'uploaded');
  assert.deepEqual(result.createdDirectories, ['src/new', 'src/new/deep']);
  assert.equal(files.get('src/new/deep/a.php').toString(), 'fresh');
  // A file in an existing directory needs no new directory.
  const beside = await workspace.previewUpload('src/b.php');
  assert.deepEqual(beside.createDirectories, []);
  assert.equal('createdDirectories' in await workspace.upload('src/b.php', beside.uploadToken), false);
});

test('a failed upload removes the directories it created', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'a', 'b'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'b', 'c.txt'), 'data');
  const files = new Map();
  const dirs = new Set();
  const fake = fakeClient(files, dirs);
  fake.uploadFrom = async () => { throw new UserError('Upload interrupted.'); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const preview = await workspace.previewUpload('a/b/c.txt');
  await assert.rejects(workspace.upload('a/b/c.txt', preview.uploadToken), { message: 'Upload interrupted.' });
  assert.deepEqual([...dirs], []);
  assert.deepEqual([...files.keys()], []);

  // When a created directory cannot be removed, the error names it.
  const again = await workspace.previewUpload('a/b/c.txt');
  fake.rmdir = async () => { throw new Error('denied'); };
  await assert.rejects(workspace.upload('a/b/c.txt', again.uploadToken), /Upload interrupted\. Created remote directory a\/b may remain\./);
});

test('upload rejects a directory created by another writer after the preview', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'a', 'b'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'b', 'c.txt'), 'data');
  const files = new Map();
  const dirs = new Set();
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files, dirs));
  const preview = await workspace.previewUpload('a/b/c.txt');
  dirs.add('a');
  await assert.rejects(workspace.upload('a/b/c.txt', preview.uploadToken), /Remote directories changed since the preview/);
  assert.deepEqual([...dirs], ['a']);
  assert.deepEqual([...files.keys()], []);
});

test('preview rejects a remote parent that is a file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'a'));
  await fs.writeFile(path.join(root, 'a', 'c.txt'), 'data');
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(new Map([['a', Buffer.from('file')]])));
  await assert.rejects(workspace.previewUpload('a/c.txt'), /Remote parent is not a directory/);
});

test('a replacement keeps the permissions of the file it replaces', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'config.php'), 'new secret');
  await fs.writeFile(path.join(root, 'fresh.php'), 'new file');
  const files = new Map([['config.php', Buffer.from('old secret')]]);
  const modes = new Map([['config.php', 0o600]]);
  const fake = fakeClient(files, new Set(), modes);
  const uploadFrom = fake.uploadFrom;
  // The server gives every new file its default permissions.
  fake.uploadFrom = async (source, name) => { await uploadFrom(source, name); modes.set(name, 0o644); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const preview = await workspace.previewUpload('config.php');
  const result = await workspace.upload('config.php', preview.uploadToken);
  assert.equal(result.warning, undefined);
  assert.equal(files.get('config.php').toString(), 'new secret');
  assert.equal(modes.get('config.php'), 0o600);

  // A new file keeps the server's default.
  const fresh = await workspace.previewUpload('fresh.php');
  await workspace.upload('fresh.php', fresh.uploadToken);
  assert.equal(modes.get('fresh.php'), 0o644);

  // A server that refuses the change still gets the upload, with a warning.
  await fs.writeFile(path.join(root, 'config.php'), 'newer secret');
  fake.chmod = async () => { throw new Error('SITE CHMOD not understood'); };
  const again = await workspace.previewUpload('config.php');
  const refused = await workspace.upload('config.php', again.uploadToken);
  assert.equal(refused.status, 'uploaded');
  assert.equal(files.get('config.php').toString(), 'newer secret');
  assert.match(refused.warning, /refused to keep the previous permissions \(600\); check config\.php/);
});

test('REMOTE_ALLOW_DELETE is off unless set to true', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { REMOTE_PROTOCOL: 'ftps', REMOTE_HOST: 'example.com', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/', LOCAL_ROOT: root };
  assert.equal(loadConfig(env).allowDelete, false);
  assert.equal(loadConfig({ ...env, REMOTE_ALLOW_DELETE: '' }).allowDelete, false);
  assert.equal(loadConfig({ ...env, REMOTE_ALLOW_DELETE: 'false' }).allowDelete, false);
  assert.equal(loadConfig({ ...env, REMOTE_ALLOW_DELETE: 'TRUE' }).allowDelete, true);
  for (const value of ['1', 'yes', 'on']) {
    assert.throws(() => loadConfig({ ...env, REMOTE_ALLOW_DELETE: value }), /REMOTE_ALLOW_DELETE must be true or false/);
  }
});

test('delete removes only the previewed version of one remote file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['src/old.php', Buffer.from('obsolete')], ['src/keep.php', Buffer.from('keep')], ['src/sub/x.php', Buffer.from('x')]]);
  const fake = fakeClient(files);
  const config = { remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 };
  await assert.rejects(new FtpWorkspace(config, () => fake).previewDelete('src/old.php'), /deletion is disabled/);
  const workspace = new FtpWorkspace({ ...config, allowDelete: true }, () => fake);

  await assert.rejects(workspace.previewDelete('src/missing.php'), /does not exist/);
  await assert.rejects(workspace.previewDelete('src/sub'), /not a regular file/);
  await assert.rejects(workspace.previewDelete('.env'), /excluded/);
  await assert.rejects(workspace.delete('src/old.php', '00000000-0000-4000-8000-000000000000'), /remote_preview_delete again/);

  // A change after the preview stops the deletion.
  const stale = await workspace.previewDelete('src/old.php');
  assert.deepEqual(stale, { path: 'src/old.php', sha256: hash('obsolete'), bytes: 8, deleteToken: stale.deleteToken });
  files.set('src/old.php', Buffer.from('edited!!'));
  await assert.rejects(workspace.delete('src/old.php', stale.deleteToken), /Remote file changed since the preview/);
  assert.ok(files.has('src/old.php'));

  // A token is single-use and bound to its path.
  const preview = await workspace.previewDelete('src/old.php');
  await assert.rejects(workspace.delete('src/keep.php', preview.deleteToken), /remote_preview_delete again/);
  const again = await workspace.previewDelete('src/old.php');
  assert.deepEqual(await workspace.delete('src/old.php', again.deleteToken), { path: 'src/old.php', status: 'deleted', sha256: hash('edited!!'), bytes: 8 });
  assert.deepEqual([...files.keys()].sort(), ['src/keep.php', 'src/sub/x.php']);
  await assert.rejects(workspace.delete('src/old.php', again.deleteToken), /remote_preview_delete again/);
});

test('delete reports a file that is still present afterwards', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map([['a.txt', Buffer.from('a')]]);
  const fake = fakeClient(files);
  fake.remove = async () => {};
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024, allowDelete: true }, () => fake);
  const preview = await workspace.previewDelete('a.txt');
  await assert.rejects(workspace.delete('a.txt', preview.deleteToken), /still present after the delete/);
});

test('each operation lists a parent directory at most once, except to recheck the target', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'a', 'b', 'c', 'd'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'b', 'c', 'd', 'page.php'), 'new');
  const files = new Map([['a/b/c/d/page.php', Buffer.from('old')]]);
  const fake = fakeClient(files);
  const lists = [];
  const list = fake.list;
  fake.list = dir => { lists.push(dir); return list(dir); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const preview = await workspace.previewUpload('a/b/c/d/page.php');
  assert.deepEqual(lists, ['.', 'a', 'a/b', 'a/b/c', 'a/b/c/d']);
  lists.length = 0;
  await workspace.upload('a/b/c/d/page.php', preview.uploadToken);
  // Ancestors once; the target's directory for each check of the target and
  // the staged file (before sending, staged hash, pre-rename hash, after rename).
  assert.deepEqual(lists, ['.', 'a', 'a/b', 'a/b/c', 'a/b/c/d', 'a/b/c/d', 'a/b/c/d', 'a/b/c/d']);
  // The next operation checks the parents again.
  lists.length = 0;
  await workspace.list('a/b');
  assert.deepEqual(lists, ['.', 'a', 'a/b']);
});

test('compare reports how a local directory differs from its remote counterpart', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src', 'lib'), { recursive: true });
  await fs.mkdir(path.join(root, 'src', 'node_modules'));
  await fs.mkdir(path.join(root, 'src', 'thing'));
  for (const [name, content] of [['same.php', 'abc'], ['edited.php', 'xyz'], ['longer.php', 'longer'], ['local.php', 'new'], ['.env', 'SECRET=1']]) {
    await fs.writeFile(path.join(root, 'src', name), content);
  }
  const files = new Map([
    ['src/same.php', Buffer.from('abc')], ['src/edited.php', Buffer.from('xyQ')], ['src/longer.php', Buffer.from('short')],
    ['src/remote.php', Buffer.from('r')], ['src/lib/a.php', Buffer.from('a')], ['src/thing', Buffer.from('file here')],
    ['src/vendor/x.php', Buffer.from('x')]
  ]);
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  const plain = await workspace.compare('src');
  assert.deepEqual(plain, {
    path: 'src', localExists: true, remoteExists: true, truncated: false, nextCursor: null,
    entries: [
      { name: 'edited.php', type: 'file', status: 'sameSize', localBytes: 3, remoteBytes: 3 },
      { name: 'lib', type: 'directory', status: 'both', localBytes: null, remoteBytes: null },
      { name: 'local.php', type: 'file', status: 'localOnly', localBytes: 3, remoteBytes: null },
      { name: 'longer.php', type: 'file', status: 'sizeDiffers', localBytes: 6, remoteBytes: 5 },
      { name: 'remote.php', type: 'file', status: 'remoteOnly', localBytes: null, remoteBytes: 1 },
      { name: 'same.php', type: 'file', status: 'sameSize', localBytes: 3, remoteBytes: 3 },
      { name: 'thing', type: 'mixed', status: 'typeDiffers', localBytes: null, remoteBytes: 9 }
    ],
    // Excluded entries (.env, node_modules, vendor) never appear by name.
    localHidden: 2, remoteHidden: 1
  });
  const hashed = await workspace.compare('src', '', true);
  assert.equal(hashed.hashLimited, false);
  assert.deepEqual(hashed.entries.filter(entry => entry.name.endsWith('.php') && entry.localBytes === entry.remoteBytes).map(entry => [entry.name, entry.status]),
    [['edited.php', 'differs'], ['same.php', 'same']]);
  assert.deepEqual((await workspace.compare('src', 'longer.php')).entries.map(entry => entry.name), ['remote.php', 'same.php', 'thing']);
  // A directory that exists on only one side.
  const only = await workspace.compare('src/lib');
  assert.equal(only.localExists, true);
  assert.deepEqual(only.entries, [{ name: 'a.php', type: 'file', status: 'remoteOnly', localBytes: null, remoteBytes: 1 }]);
  const missing = await workspace.compare('docs');
  assert.deepEqual([missing.localExists, missing.remoteExists, missing.entries], [false, false, []]);
  await assert.rejects(workspace.compare('src/thing'), /Remote path is not a directory/);
  await assert.rejects(workspace.compare('src/same.php'), /Local path is not a directory/);
  await assert.rejects(workspace.compare('src/node_modules'), /excluded/);
});

test('a recursive compare reports only what differs, through directories on both sides', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const local = {
    'index.php': 'same', 'src/a.php': 'abc', 'src/edited.php': 'xyz', 'src/lib/deep/new.php': 'new', 'src/lib/deep/longer.php': 'longer',
    'src/lib/keep.php': 'k', 'localdir/inside.php': 'i', 'src/node_modules/x.js': 'x', 'src/.env': 'SECRET=1'
  };
  for (const [name, content] of Object.entries(local)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  const files = new Map(Object.entries({
    'index.php': 'same', 'src/a.php': 'abc', 'src/edited.php': 'xyQ', 'src/lib/deep/longer.php': 'short', 'src/lib/deep/gone.php': 'g',
    'src/lib/keep.php': 'k', 'remotedir/inside.php': 'i', 'src/vendor/x.php': 'x'
  }).map(([name, content]) => [name, Buffer.from(content)]));
  const fake = fakeClient(files);
  const listed = [];
  const list = fake.list;
  fake.list = async dir => { listed.push(dir); return list(dir); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const tree = await workspace.compare('', '', false, true);
  // Same-size files are taken as unchanged, and a directory on one side only
  // is reported itself, without its contents.
  assert.deepEqual(tree, {
    path: '', localExists: true, remoteExists: true, truncated: false, nextCursor: null, sameSizeSkipped: 4, localHidden: 2, remoteHidden: 1,
    entries: [
      { name: 'localdir', type: 'directory', status: 'localOnly', localBytes: null, remoteBytes: null },
      { name: 'remotedir', type: 'directory', status: 'remoteOnly', localBytes: null, remoteBytes: null },
      { name: 'src/lib/deep/gone.php', type: 'file', status: 'remoteOnly', localBytes: null, remoteBytes: 1 },
      { name: 'src/lib/deep/longer.php', type: 'file', status: 'sizeDiffers', localBytes: 6, remoteBytes: 5 },
      { name: 'src/lib/deep/new.php', type: 'file', status: 'localOnly', localBytes: 3, remoteBytes: null }
    ]
  });
  // One listing per directory on both sides; excluded ones are not entered.
  assert.deepEqual(listed, ['.', 'src', 'src/lib', 'src/lib/deep']);
  // With hash, a same-size edit shows up, and names are relative to the start.
  const hashed = await workspace.compare('src', '', true, true);
  assert.equal(hashed.hashLimited, false);
  assert.deepEqual(hashed.entries.map(entry => [entry.name, entry.status]), [
    ['edited.php', 'differs'], ['lib/deep/gone.php', 'remoteOnly'], ['lib/deep/longer.php', 'sizeDiffers'], ['lib/deep/new.php', 'localOnly']
  ]);
  // A cursor is the path to examine first. One that is gone by now resumes
  // at the next name, and directories on the way to it are entered again.
  for (const cursor of ['lib/deep/longer.php', 'lib/deep/h']) {
    const resumed = await workspace.compare('src', cursor, false, true);
    assert.deepEqual(resumed.entries.map(entry => entry.name), ['lib/deep/longer.php', 'lib/deep/new.php']);
    assert.equal(resumed.truncated, false);
  }
  assert.deepEqual((await workspace.compare('src', 'lib/zzz', false, true)).entries, []);
});

test('a recursive compare resumes where it stopped, also when it found nothing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // More identical directories than two calls list, below one directory,
  // and a single difference after all of them.
  const files = new Map();
  const count = COMPARE_TREE_DIRECTORIES * 2 + 10;
  for (let i = 0; i < count; i++) {
    const name = `tree/d${String(i).padStart(3, '0')}`;
    await fs.mkdir(path.join(root, name), { recursive: true });
    await fs.writeFile(path.join(root, name, 'same.php'), 's');
    files.set(`${name}/same.php`, Buffer.from('s'));
  }
  await fs.writeFile(path.join(root, 'tree', 'last.php'), 'local');
  const fake = fakeClient(files);
  const listed = [];
  const list = fake.list;
  fake.list = async dir => { listed.push(dir); return list(dir); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const cursors = [];
  let result = await workspace.compare('', '', false, true);
  const readsPerCall = [listed.length];
  let previousReads = listed.length;
  while (result.truncated) {
    assert.deepEqual(result.entries, []);
    cursors.push(result.nextCursor);
    result = await workspace.compare('', result.nextCursor, false, true);
    readsPerCall.push(listed.length - previousReads);
    previousReads = listed.length;
  }
  // Every call lists the start, tree, and 48 more: the way back to a cursor
  // counts toward the limit like any other directory.
  assert.deepEqual(cursors, ['tree/d048', 'tree/d096']);
  assert.deepEqual(readsPerCall, [COMPARE_TREE_DIRECTORIES, COMPARE_TREE_DIRECTORIES, 16]);
  assert.deepEqual(result.entries.map(entry => [entry.name, entry.status]), [['tree/last.php', 'localOnly']]);
  assert.equal(result.nextCursor, null);
  const visited = listed.filter(dir => dir.startsWith('tree/'));
  assert.equal(visited.length, count);
  assert.equal(new Set(visited).size, count, 'no directory below the cursor is listed twice');
});

test('a recursive compare counts the listings that find its start', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map();
  for (let i = 0; i < COMPARE_TREE_DIRECTORIES + 10; i++) {
    const name = `a/b/c/d${String(i).padStart(2, '0')}`;
    await fs.mkdir(path.join(root, name), { recursive: true });
    files.set(`${name}/remote.php`, Buffer.from('r'));
  }
  const fake = fakeClient(files);
  let lists = 0;
  const list = fake.list;
  fake.list = async dir => { lists++; return list(dir); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  // Three listings find a/b/c, one reads it, and 46 are left for what is below.
  const first = await workspace.compare('a/b/c', '', false, true);
  assert.equal(lists, COMPARE_TREE_DIRECTORIES);
  assert.equal(first.nextCursor, 'd46');
  assert.equal(first.entries.length, 46);
  lists = 0;
  const second = await workspace.compare('a/b/c', first.nextCursor, false, true);
  assert.equal(lists, 4 + 14);
  assert.equal(second.truncated, false);
  assert.equal(second.entries.length, 14);
});

test('a recursive compare moves forward from a cursor deeper than its directory limit', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // One chain of directories, with a single difference at its end.
  const depth = COMPARE_TREE_DIRECTORIES + 5;
  const chain = Array(depth).fill('n').join('/');
  await fs.mkdir(path.join(root, chain), { recursive: true });
  await fs.writeFile(path.join(root, chain, 'same.php'), 's');
  await fs.writeFile(path.join(root, chain, 'new.php'), 'local');
  const fake = fakeClient(new Map([[`${chain}/same.php`, Buffer.from('s')]]));
  let lists = 0;
  const list = fake.list;
  fake.list = async dir => { lists++; return list(dir); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  let result = await workspace.compare('', '', false, true);
  assert.equal(lists, COMPARE_TREE_DIRECTORIES);
  const depths = [];
  while (result.truncated) {
    const cursorDepth = result.nextCursor.split('/').length;
    depths.push(cursorDepth);
    lists = 0;
    result = await workspace.compare('', result.nextCursor, false, true);
    // The start, the way to the cursor, and the cursor's own directory.
    assert.ok(lists <= Math.max(COMPARE_TREE_DIRECTORIES, cursorDepth + 1), `${lists} listings from a cursor ${cursorDepth} deep`);
  }
  // Within the limit a call gets as far as the limit allows; beyond it, one
  // directory further each time.
  assert.deepEqual(depths, [50, 51, 52, 53, 54, 55]);
  assert.deepEqual(result.entries.map(entry => [entry.name, entry.status]), [[`${chain}/new.php`, 'localOnly']]);
});

test('a recursive compare stops at its limits and says so', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // More directories on both sides than one call lists.
  const files = new Map();
  for (let i = 0; i < COMPARE_TREE_DIRECTORIES + 5; i++) {
    const name = `d${String(i).padStart(2, '0')}`;
    await fs.mkdir(path.join(root, name));
    files.set(`${name}/remote.php`, Buffer.from('r'));
  }
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  const wide = await workspace.compare('', '', false, true);
  assert.equal(wide.truncated, true);
  // The start directory counts as one of the directories listed.
  assert.equal(wide.entries.length, COMPARE_TREE_DIRECTORIES - 1);
  assert.equal(wide.entries.at(-1).name, `d${COMPARE_TREE_DIRECTORIES - 2}/remote.php`);
  // The cursor is the directory it did not enter, and the next call starts there.
  assert.equal(wide.nextCursor, `d${COMPARE_TREE_DIRECTORIES - 1}`);
  const rest = await workspace.compare('', wide.nextCursor, false, true);
  assert.equal(rest.truncated, false);
  assert.deepEqual(rest.entries.map(entry => entry.name), Array.from({ length: 6 }, (_, i) => `d${COMPARE_TREE_DIRECTORIES - 1 + i}/remote.php`));
  // More differences than one result holds.
  const many = new Map(Array.from({ length: LIST_LIMIT + 1 }, (_, i) => [`only/f${i}.php`, Buffer.from('r')]));
  await fs.mkdir(path.join(root, 'only'));
  const full = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(many));
  const long = await full.compare('only', '', false, true);
  assert.equal(long.truncated, true);
  assert.equal(long.entries.length, LIST_LIMIT);
  const lastName = [...many.keys()].map(name => name.slice('only/'.length)).sort().at(-1);
  assert.equal(long.nextCursor, lastName);
  assert.deepEqual((await full.compare('only', long.nextCursor, false, true)).entries.map(entry => entry.name), [lastName]);
  // More same-size files than the hash budget.
  const same = new Map();
  await fs.mkdir(path.join(root, 'same'));
  for (let i = 0; i < COMPARE_HASH_LIMIT + 2; i++) {
    await fs.writeFile(path.join(root, 'same', `f${i}.php`), 'x');
    same.set(`same/f${i}.php`, Buffer.from('y'));
  }
  // A file left unread is not taken as unchanged: the call stops in front of it.
  const hashing = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(same));
  const limited = await hashing.compare('same', '', true, true);
  assert.equal(limited.hashLimited, true);
  assert.equal(limited.truncated, true);
  assert.equal(limited.entries.length, COMPARE_HASH_LIMIT);
  assert.ok(limited.entries.every(entry => entry.status === 'differs'));
  const unread = await hashing.compare('same', limited.nextCursor, true, true);
  assert.equal(unread.hashLimited, false);
  assert.equal(unread.truncated, false);
  assert.deepEqual(unread.entries.map(entry => entry.status), ['differs', 'differs']);
  assert.equal(unread.entries[0].name, limited.nextCursor);
});

test('compare reads the sizes of a large local directory correctly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // More files than are asked for at once, each of its own size, with a
  // directory and an excluded name among them.
  const names = Array.from({ length: 150 }, (_, index) => `f${String(index).padStart(3, '0')}.txt`);
  await Promise.all(names.map((name, index) => fs.writeFile(path.join(root, name), 'x'.repeat(index))));
  await fs.mkdir(path.join(root, 'f070'));
  await fs.writeFile(path.join(root, '.env'), 'secret');
  const files = new Map(names.map((name, index) => [name, Buffer.alloc(index === 149 ? 7 : index)]));
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  const { entries, truncated } = await workspace.compare('');
  assert.equal(truncated, false);
  assert.deepEqual(entries.map(entry => entry.name), ['f000.txt', ...names.slice(1, 71), 'f070', ...names.slice(71)].sort());
  assert.deepEqual(entries.filter(entry => entry.type === 'file').map(entry => entry.localBytes), names.map((_, index) => index));
  assert.deepEqual(entries.filter(entry => entry.status !== 'sameSize').map(entry => [entry.name, entry.status, entry.localBytes, entry.remoteBytes]), [
    ['f070', 'localOnly', null, null], ['f149.txt', 'sizeDiffers', 149, 7]
  ]);
});

test('a compare page asks only for the sizes of the local files it shows', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const names = Array.from({ length: 450 }, (_, index) => `f${String(index).padStart(3, '0')}.txt`);
  await Promise.all(names.map((name, index) => fs.writeFile(path.join(root, name), 'x'.repeat(index % 50))));
  await fs.mkdir(path.join(root, 'f100'));
  // The remote side has a name the local side lacks, on the first page.
  const files = new Map([...names.map((name, index) => [name, Buffer.alloc(index === 449 ? 99 : index % 50)]), ['f000-remote.txt', Buffer.alloc(3)]]);
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fakeClient(files));
  const asked = t.mock.method(fs, 'lstat');
  const sizesAsked = () => { const count = asked.mock.callCount(); asked.mock.resetCalls(); return count; };
  const first = await workspace.compare('');
  // 200 names: 198 local files, the local directory, and the remote-only file.
  assert.deepEqual([first.entries.length, first.nextCursor, sizesAsked()], [200, 'f197.txt', 198]);
  assert.deepEqual(first.entries.slice(0, 3).map(entry => [entry.name, entry.status, entry.localBytes]), [['f000-remote.txt', 'remoteOnly', null], ['f000.txt', 'sameSize', 0], ['f001.txt', 'sameSize', 1]]);
  assert.deepEqual(first.entries.find(entry => entry.name === 'f100'), { name: 'f100', type: 'directory', status: 'localOnly', localBytes: null, remoteBytes: null });
  const second = await workspace.compare('', first.nextCursor);
  assert.deepEqual([second.entries.length, second.nextCursor, sizesAsked()], [200, 'f397.txt', 200]);
  const third = await workspace.compare('', second.nextCursor);
  assert.deepEqual([third.entries.length, third.truncated, sizesAsked()], [52, false, 52]);
  assert.deepEqual(third.entries.at(-1), { name: 'f449.txt', type: 'file', status: 'sizeDiffers', localBytes: 49, remoteBytes: 99 });
  assert.deepEqual([...first.entries, ...second.entries, ...third.entries].filter(entry => entry.type === 'file' && entry.status !== 'remoteOnly').map(entry => entry.localBytes), names.map((_, index) => index % 50));
  // A recursive compare examines every file, so it needs every size.
  const tree = await workspace.compare('', '', false, true);
  assert.deepEqual(tree.entries.map(entry => entry.name), ['f000-remote.txt', 'f100', 'f449.txt']);
  assert.equal(sizesAsked(), 450);
});

test('compare hashes at most COMPARE_HASH_LIMIT same-size pairs per page', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map();
  for (let i = 0; i < 25; i++) {
    const name = `f${String(i).padStart(2, '0')}.txt`;
    await fs.writeFile(path.join(root, name), 'same');
    files.set(name, Buffer.from('same'));
  }
  const fake = fakeClient(files);
  let reads = 0;
  const download = fake.downloadTo;
  fake.downloadTo = (target, name) => { reads++; return download(target, name); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024 }, () => fake);
  const result = await workspace.compare('', '', true);
  assert.equal(reads, 20);
  assert.equal(result.hashLimited, true);
  // The page ends in front of the first unread file, and the cursor leads there.
  assert.deepEqual(result.entries.map(entry => entry.status), Array(20).fill('same'));
  assert.equal(result.truncated, true);
  assert.equal(result.nextCursor, 'f19.txt');
  const rest = await workspace.compare('', result.nextCursor, true);
  assert.equal(reads, 25);
  assert.equal(rest.hashLimited, false);
  assert.equal(rest.truncated, false);
  assert.deepEqual(rest.entries.map(entry => [entry.name, entry.status]), Array.from({ length: 5 }, (_, i) => [`f${20 + i}.txt`, 'same']));
});

test('compare reports same-size files it could not hash, and counts those a recursive call left out', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // big.bin is over the limit and differs in content; small.txt differs and
  // can be read; equal.txt is the same on both sides.
  const local = { 'dir/big.bin': 'aaaa', 'dir/small.txt': 'ab', 'dir/equal.txt': 'eq' };
  for (const [name, content] of Object.entries(local)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  const files = new Map([['dir/big.bin', Buffer.from('bbbb')], ['dir/small.txt', Buffer.from('xy')], ['dir/equal.txt', Buffer.from('eq')]]);
  const fake = fakeClient(files);
  const read = [];
  const download = fake.downloadTo;
  fake.downloadTo = (target, name) => { read.push(name); return download(target, name); };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 3 }, () => fake);

  // Recursive with hash: the file too large to read stays in the result as
  // overLimit, and the call is complete; asking again would not read it.
  const tree = await workspace.compare('', '', true, true);
  assert.deepEqual(tree.entries.map(entry => [entry.name, entry.status]), [['dir/big.bin', 'overLimit'], ['dir/small.txt', 'differs']]);
  assert.equal(tree.truncated, false);
  assert.equal(tree.hashLimited, false);
  assert.equal('sameSizeSkipped' in tree, false);
  assert.equal(read.includes('dir/big.bin'), false);

  // One level deep, the same file is overLimit too.
  const page = await workspace.compare('dir', '', true);
  assert.deepEqual(page.entries.map(entry => [entry.name, entry.status]), [['big.bin', 'overLimit'], ['equal.txt', 'same'], ['small.txt', 'differs']]);
  assert.equal(page.hashLimited, false);
  assert.equal(page.truncated, false);

  // Recursive without hash: nothing differs in size, so the result is empty,
  // and the count says three files, the large one too, were compared by size
  // alone.
  const sizes = await workspace.compare('', '', false, true);
  assert.deepEqual(sizes.entries, []);
  assert.equal(sizes.sameSizeSkipped, 3);

  // One level deep without hash reports every entry as sameSize.
  const plain = await workspace.compare('dir');
  assert.equal('sameSizeSkipped' in plain, false);
  assert.deepEqual(plain.entries.map(entry => entry.status), ['sameSize', 'sameSize', 'sameSize']);
});

// unix: whether the server's listing carries permission bits.
// mlst: whether the server answers MLST, with the Unix mode among its facts.
// change: adjusts the stand-in server before the upload.
async function ftpReplacement(t, unix, mlst = false, change = () => {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'site'));
  await fs.writeFile(path.join(root, 'site', 'config.php'), 'new secret');
  const files = new Map([['site/config.php', { data: Buffer.from('old secret'), mode: 0o600 }]]);
  const bits = mode => ({ user: (mode >> 6) & 7, group: (mode >> 3) & 7, world: mode & 7 });
  const commands = [];
  // A basic-ftp Client stand-in with a Unix-style listing; new files get 0644.
  const ftp = {
    closed: false,
    async access() {}, async cd() {}, close() {},
    async protectWhitespace(name) { return name; },
    async send(command) {
      commands.push(command);
      if (command.startsWith('MLST ')) {
        if (!mlst) throw Object.assign(new Error('500 Unknown command.'), { code: 500 });
        const name = command.slice(5);
        const file = files.get(name);
        const directory = !file && [...files.keys()].some(key => key.startsWith(`${name}/`));
        if (!file && !directory) throw Object.assign(new Error(`550 '${name}' cannot be listed`), { code: 550 });
        const facts = file ? `type=file;size=${file.data.length};UNIX.mode=0${file.mode.toString(8)};` : 'type=dir;UNIX.mode=0755;';
        return { code: 250, message: `250- Listing ${name}\r\n modify=20261209034759;${facts} /${name}\r\n250 End` };
      }
      if (command.startsWith('RNFR ')) this.source = command.slice(5);
      if (command.startsWith('RNTO ')) { files.set(command.slice(5), files.get(this.source)); files.delete(this.source); }
      const [, mode, name] = command.match(/^SITE CHMOD ([0-7]+) (.+)$/u) ?? [];
      if (name) files.get(name).mode = parseInt(mode, 8);
    },
    async list(dir) {
      commands.push(`LIST ${dir}`);
      const prefix = dir === '.' ? '' : `${dir}/`;
      const entries = new Map();
      for (const [name, file] of files) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const first = rest.split('/')[0];
        entries.set(first, rest.includes('/')
          ? { name: first, type: FileType.Directory, size: 0, ...(unix ? { permissions: bits(0o755) } : {}) }
          : { name: first, type: FileType.File, size: file.data.length, ...(unix ? { permissions: bits(file.mode) } : {}) });
      }
      return [...entries.values()];
    },
    async downloadTo(target, name) { target.end(files.get(name).data); await once(target, 'finish'); },
    async uploadFrom(source, name) { files.set(name, { data: Buffer.concat(await source.toArray()), mode: 0o644 }); },
    async remove(name) { files.delete(name); }
  };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024, idleTimeoutMs: 0 }, () => new FtpTransport({}, ftp));
  const preview = await workspace.previewUpload('site/config.php');
  commands.length = 0;
  change(ftp, files);
  let error;
  const result = await workspace.upload('site/config.php', preview.uploadToken).catch(reason => { error = reason; });
  if (!error) assert.equal(result.warning, undefined);
  return {
    error,
    names: [...files.keys()],
    file: files.get('site/config.php'),
    lists: commands.filter(command => command.startsWith('LIST')).length,
    sent: commands.filter(command => !command.startsWith('LIST')).map(command => command.replace(/\.mcp-upload-[^ ]+$/u, 'stage'))
  };
}

test('an FTP replacement takes permission bits from listings it already read', async t => {
  const { error, file, lists, sent } = await ftpReplacement(t, true);
  assert.equal(error, undefined);
  assert.deepEqual(file, { data: Buffer.from('new secret'), mode: 0o600 });
  // One LIST beyond the upload's own checks, to see that the staged file was
  // made private. The modes came from those listings.
  // The server does not know MLST, which is asked once per connection.
  assert.equal(lists, 6);
  assert.deepEqual(sent, ['MLST site', 'SITE CHMOD 600 site/stage', 'RNFR site/stage', 'RNTO site/config.php']);
});

test('an FTP replacement limits the staged file before reading it back', async t => {
  let staged;
  const { error } = await ftpReplacement(t, true, true, (ftp, files) => {
    const read = ftp.downloadTo;
    ftp.downloadTo = (target, name) => {
      if (name.includes('.mcp-upload-')) staged = files.get(name).mode;
      return read(target, name);
    };
  });
  assert.equal(error, undefined);
  assert.equal(staged, 0o600);
});

test('an FTP replacement that would expose a private file is stopped', async t => {
  const refusal = Object.assign(new Error('550 Permission denied.'), { code: 550 });
  for (const answer of [() => { throw refusal; }, () => {}]) {
    const { error, file, names, sent } = await ftpReplacement(t, true, true, ftp => {
      const send = ftp.send;
      ftp.send = async function (command) {
        if (command.startsWith('SITE CHMOD')) return answer();
        return send.call(this, command);
      };
    });
    assert.ok(error instanceof UserError);
    assert.match(error.message, /before replacing site\/config\.php.*\(600\).*not changed/);
    assert.deepEqual(file, { data: Buffer.from('old secret'), mode: 0o600 });
    assert.deepEqual(names, ['site/config.php']);
    assert.ok(!sent.some(command => command.startsWith('RNFR')));
  }
  // Staged permissions that cannot be read, from the start or only after the
  // change, are not taken for private ones.
  for (const readable of [0, 1]) {
    const { error, file, names, sent } = await ftpReplacement(t, true, true, ftp => {
      const { send, list } = ftp;
      let asked = 0;
      ftp.send = async function (command) {
        const reply = await send.call(this, command);
        if (!/^MLST .*\.mcp-upload-/u.test(command) || asked++ < readable) return reply;
        return { ...reply, message: reply.message.replace(/UNIX\.mode=\d+;/u, '') };
      };
      ftp.list = async dir => (await list.call(ftp, dir)).map(item => item.name.startsWith('.mcp-upload-') ? { ...item, permissions: undefined } : item);
    });
    assert.ok(error instanceof UserError, `readable ${readable} times`);
    assert.match(error.message, /before replacing site\/config\.php/);
    assert.deepEqual(file, { data: Buffer.from('old secret'), mode: 0o600 });
    assert.deepEqual(names, ['site/config.php']);
    assert.ok(sent.includes('SITE CHMOD 600 site/stage'));
    assert.ok(!sent.some(command => command.startsWith('RNFR')));
  }
  // A file that is as open as the server's default is replaced as before.
  const open = await ftpReplacement(t, true, true, (ftp, files) => {
    files.get('site/config.php').mode = 0o644;
    ftp.chmod = () => assert.fail('nothing to change');
  });
  assert.equal(open.error, undefined);
  assert.deepEqual(open.file, { data: Buffer.from('new secret'), mode: 0o644 });
  assert.ok(!open.sent.some(command => command.startsWith('SITE CHMOD')));
});

test('an FTP replacement asks nothing more of a server that lists no permissions', async t => {
  const { file, lists, sent } = await ftpReplacement(t, false);
  assert.equal(file.data.toString(), 'new secret');
  // The listing is the only source of FTP permissions, so another LIST
  // would not have them either.
  assert.equal(lists, 5);
  assert.deepEqual(sent, ['MLST site', 'RNFR site/stage', 'RNTO site/config.php']);
});

test('an FTP replacement asks about each path with MLST and keeps the permission bits', async t => {
  const { file, lists, sent } = await ftpReplacement(t, true, true);
  assert.deepEqual(file, { data: Buffer.from('new secret'), mode: 0o600 });
  // Every check went over the control connection; no directory was listed.
  assert.equal(lists, 0);
  assert.deepEqual(sent, [
    'MLST site', 'MLST site/config.php',
    'MLST site/stage', 'SITE CHMOD 600 site/stage', 'MLST site/stage', 'MLST site/config.php',
    'RNFR site/stage', 'RNTO site/config.php',
    'MLST site/config.php'
  ]);
});

test('an upload preview asks for the spelling the local file has', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Src'));
  await fs.writeFile(path.join(root, 'Src', 'index.php'), 'new');
  if (!await fs.stat(path.join(root, 'SRC')).catch(() => null)) return t.skip('this file system tells upper from lower case');
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024, idleTimeoutMs: 0 }, () => fakeClient(new Map()));
  for (const wrong of ['Src/INDEX.php', 'src/index.php']) {
    await assert.rejects(workspace.previewUpload(wrong), /named Src\/index\.php; use that spelling/);
    await assert.rejects(workspace.previewUploadBatch([wrong]), /named Src\/index\.php; use that spelling/);
  }
  assert.equal((await workspace.previewUpload('Src/index.php')).changed, true);
});
