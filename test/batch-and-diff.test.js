import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { FileType } from 'basic-ftp';
import { loadConfig } from '../src/config.js';
import { excluded, UserError } from '../src/paths.js';
import { createServer } from '../src/server.js';
import { DIFF_INPUT_BYTES } from '../src/text.js';
import { FtpTransport } from '../src/transports.js';
import { BATCH_LIMIT, FtpWorkspace } from '../src/workspace.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const lost = () => new Error('Connection lost.');
const refusal = code => Object.assign(new Error('refused'), { code });

// A remote directory tree of files, which `extra` may give other behavior.
async function setup(t, contents = {}, extra = {}, config = {}) {
  const localRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-batch-'));
  t.after(() => fs.rm(localRoot, { recursive: true, force: true }));
  const files = new Map(Object.entries(contents).map(([name, data]) => [name, Buffer.from(data)]));
  const dirs = new Set();
  const parent = name => path.posix.dirname(name);
  const fake = {
    async access() {}, async cd() {}, async ping() {}, async close() {},
    async list(directory) {
      return [
        ...[...dirs].filter(name => parent(name) === directory).map(name => ({ name: path.posix.basename(name), type: FileType.Directory, size: 0 })),
        ...[...files].filter(([name]) => parent(name) === directory).map(([name, data]) => ({ name: path.posix.basename(name), type: FileType.File, size: data.length }))
      ];
    },
    async downloadTo(target, name) { target.end(files.get(name)); await once(target, 'finish'); },
    async uploadFrom(source, name) { files.set(name, Buffer.concat(await source.toArray())); },
    async rename(from, to) { files.set(to, files.get(from)); files.delete(from); return null; },
    async remove(name) { files.delete(name); },
    async mkdir(name) { dirs.add(name); },
    async rmdir(name) { dirs.delete(name); },
    async mode() { return null; },
    ...extra
  };
  const workspace = new FtpWorkspace({ localRoot, remoteRoot: '/', extra: [], maxBytes: 4 * 1024 * 1024, allowDelete: true, ...config }, () => fake);
  return {
    workspace, files, dirs, fake,
    put: (name, data) => files.set(name, Buffer.from(data)),
    edit: (name, data) => fs.writeFile(path.join(localRoot, name), data),
    local: name => fs.readFile(path.join(localRoot, name), 'utf8')
  };
}

test('a preview says when the server changed since the two copies were in sync', async t => {
  const { workspace, put, edit, files } = await setup(t, { 'a.php': 'v1', 'b.php': 'b1' });
  const changed = async name => (await workspace.previewUpload(name)).remoteChangedSinceSync;

  // Never seen in sync: unknown. New on the server: nothing there to lose.
  await edit('b.php', 'mine');
  assert.equal(await changed('b.php'), null);
  await edit('new.php', 'new');
  assert.equal(await changed('new.php'), false);

  await workspace.download('a.php');
  await edit('a.php', 'v1 mine');
  assert.equal(await changed('a.php'), false);
  put('a.php', 'v2 theirs');
  assert.equal(await changed('a.php'), true);
  // Looking at the remote version does not merge it. The hashes tell whether
  // the server still has the version that was looked at.
  const seen = await workspace.read('a.php');
  const merged = await workspace.previewUpload('a.php');
  assert.deepEqual([merged.remoteChangedSinceSync, merged.remoteSha256], [true, seen.sha256]);
  put('a.php', 'v3 theirs');
  const later = await workspace.previewUpload('a.php');
  assert.equal(later.remoteChangedSinceSync, true);
  assert.notEqual(later.remoteSha256, seen.sha256);
  const batch = await workspace.previewUploadBatch(['a.php', 'b.php']);
  assert.deepEqual(batch.files.map(file => file.remoteChangedSinceSync), [true, null]);

  // An upload puts the copies in sync again, and so does finding them equal.
  const preview = await workspace.previewUpload('a.php');
  await workspace.upload('a.php', preview.uploadToken);
  assert.equal(await changed('a.php'), false);
  await edit('a.php', 'v3 mine');
  assert.equal(await changed('a.php'), false);
  put('b.php', 'mine');
  assert.equal(await changed('b.php'), false);
  put('b.php', 'theirs');
  assert.equal(await changed('b.php'), true);

  // Someone deleted it on the server.
  files.delete('a.php');
  assert.equal(await changed('a.php'), true);
});

test('a compare by content and a refused download count as in sync only when equal', async t => {
  const { workspace, put, edit } = await setup(t, { 'a.php': 'one', 'b.php': 'two' });
  await edit('a.php', 'one');
  await edit('b.php', 'TWO');
  await workspace.compare('', '', true);
  await assert.rejects(workspace.download('b.php'), /Local file differs/);
  put('a.php', 'new');
  assert.equal((await workspace.previewUpload('a.php')).remoteChangedSinceSync, true);
  assert.equal((await workspace.previewUpload('b.php')).remoteChangedSinceSync, null);
});

test('a preview shows the diff of a text file only when asked', async t => {
  const { workspace, put, edit } = await setup(t, { 'a.php': 'one\ntwo\nthree\n' });
  const preview = async (name, data) => {
    if (data !== undefined) await edit(name, data);
    const { diff, diffOmitted, uploadToken } = await workspace.previewUpload(name, undefined, { diff: true });
    return { diff, diffOmitted, token: uploadToken !== null };
  };
  await edit('a.php', 'one\n2\nthree\n');
  assert.ok(!('diff' in await workspace.previewUpload('a.php')));
  // From the remote version to the local one: what the upload changes.
  assert.deepEqual(await preview('a.php'), {
    diff: '--- remote/a.php\n+++ local/a.php\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n', diffOmitted: undefined, token: true
  });
  const omitted = async (...args) => {
    const { diff, diffOmitted, token } = await preview(...args);
    assert.equal(diff, null);
    return [diffOmitted, token];
  };
  assert.deepEqual(await omitted('a.php', 'one\ntwo\nthree\n'), ['unchanged', false]);
  assert.deepEqual(await omitted('a.php', 'one\r\ntwo\r\nthree\r\n'), ['lineEndingsOnly', true]);
  assert.deepEqual(await omitted('a.php', Buffer.from([0xff, 0xfe, 0x00])), ['notText', true]);
  assert.deepEqual(await omitted('new.php', 'new'), ['newFile', true]);
  // Too large: either file, the number of changes, or the diff itself.
  assert.deepEqual(await omitted('a.php', 'x'.repeat(DIFF_INPUT_BYTES + 1)), ['tooLarge', true]);
  put('big.php', 'x'.repeat(DIFF_INPUT_BYTES + 1));
  assert.deepEqual(await omitted('big.php', 'x'), ['tooLarge', true]);
  put('many.php', Array.from({ length: 3000 }, (_, i) => `a${i}\n`).join(''));
  assert.deepEqual(await omitted('many.php', Array.from({ length: 3000 }, (_, i) => `b${i}\n`).join('')), ['tooLarge', true]);
  put('line.php', 'a'.repeat(40_000));
  assert.deepEqual(await omitted('line.php', 'b'.repeat(40_000)), ['tooLarge', true]);
  // A small change in a file over the limit of remote_read still shows.
  const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`);
  put('long.php', lines.join(''));
  lines[10_000] = 'changed\n';
  const long = await preview('long.php', lines.join(''));
  assert.match(long.diff, /-line 10000\n\+changed\n/);
  assert.ok(long.diff.length < 300);
});

test('a batch download keeps local files that differ and goes on', async t => {
  let connections = 0;
  const { workspace, local, edit } = await setup(t, { 'a.php': 'a', 'b.php': 'b', 'c.php': 'c', 'same.php': 's' }, { async access() { connections++; } }, { idleTimeoutMs: 0 });
  await edit('b.php', 'mine');
  await edit('same.php', 's');
  assert.deepEqual(await workspace.downloadBatch(['a.php', 'b.php', 'same.php', 'c.php']), {
    status: 'completed',
    files: [
      { path: 'a.php', status: 'downloaded', sha256: hash('a'), bytes: 1 },
      { path: 'b.php', status: 'localDiffers', localSha256: hash('mine') },
      { path: 'same.php', status: 'unchanged', sha256: hash('s'), bytes: 1 },
      { path: 'c.php', status: 'downloaded', sha256: hash('c'), bytes: 1 }
    ]
  });
  assert.equal(connections, 1);
  assert.deepEqual([await local('a.php'), await local('b.php'), await local('c.php')], ['a', 'mine', 'c']);
});

test('a batch download checks its list and stops at any other failure', async t => {
  const { workspace, local, edit } = await setup(t, { 'a.php': 'a', 'b.php': 'b', 'z.php': 'z' });
  await assert.rejects(workspace.downloadBatch([]), /between 1 and/);
  await assert.rejects(workspace.downloadBatch(Array.from({ length: BATCH_LIMIT + 1 }, (_, i) => `f${i}`)), /between 1 and/);
  await assert.rejects(workspace.downloadBatch(['a.php', 'a.php']), /each file once/);
  await assert.rejects(workspace.downloadBatch(['a.php', '.env']), /excluded/);
  await assert.rejects(local('a.php'), { code: 'ENOENT' });

  await edit('b.php', 'mine');
  await assert.rejects(workspace.downloadBatch(['a.php', 'b.php', 'missing.php', 'z.php']), error => {
    assert.equal(error.message, 'Downloaded a.php. Kept local files that differ: b.php. missing.php failed: Remote file does not exist. Not attempted: z.php.');
    assert.deepEqual(error.details.failed, { path: 'missing.php', reason: 'Remote file does not exist.' });
    assert.deepEqual(error.details.files.map(file => file.status), ['downloaded', 'localDiffers']);
    assert.deepEqual(error.details.notAttempted, ['z.php']);
    return true;
  });
  await assert.rejects(local('z.php'), { code: 'ENOENT' });

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(workspace.downloadBatch(['z.php'], controller.signal), /Cancelled/);
});

test('a delete without a reply is reported as uncertain, and a refusal as one', async t => {
  const { workspace, files, fake } = await setup(t, { 'a.php': 'a' });
  const remove = async () => workspace.delete('a.php', (await workspace.previewDelete('a.php')).deleteToken);
  fake.remove = async () => { throw refusal(550); };
  await assert.rejects(remove(), /refused the deletion \(550\); a\.php was not deleted/);
  fake.remove = async name => { files.delete(name); throw lost(); };
  await assert.rejects(remove(), { message: /^Delete could not be confirmed;.*a\.php.*may be gone/ });
  // A timeout is still named as the reason.
  files.set('a.php', Buffer.from('a'));
  fake.remove = async () => { throw new UserError('SFTP cleanup timed out.'); };
  await assert.rejects(remove(), { message: /^SFTP cleanup timed out\. Delete could not be confirmed;/ });
});

test('a directory whose creation got no reply is named, and a refused one is not', async t => {
  const { workspace, dirs, fake, edit } = await setup(t);
  await fs.mkdir(path.join(workspace.config.localRoot, 'n', 'm'), { recursive: true });
  await edit('n/m/x.php', 'x');
  const upload = async () => workspace.upload('n/m/x.php', (await workspace.previewUpload('n/m/x.php')).uploadToken);
  fake.mkdir = async name => { if (name === 'n/m') throw refusal(550); dirs.add(name); };
  await assert.rejects(upload(), { code: 550 });
  assert.equal(dirs.size, 0);
  fake.mkdir = async name => { dirs.add(name); throw lost(); };
  await assert.rejects(upload(), /Creating remote directory n could not be confirmed; it may exist now\./);
  dirs.clear();
  fake.mkdir = async () => { throw new UserError('SFTP directory creation timed out.'); };
  await assert.rejects(upload(), { message: /^SFTP directory creation timed out\. Creating remote directory n could not be confirmed;/ });
});

test('REMOTE_EXCLUDE takes wildcards within a name and refuses what could never match', async t => {
  const { workspace } = await setup(t);
  const env = { REMOTE_PROTOCOL: 'ftp', REMOTE_HOST: 'h', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/', LOCAL_ROOT: workspace.config.localRoot };
  const rules = REMOTE_EXCLUDE => loadConfig({ ...env, REMOTE_EXCLUDE }).extra;
  const extra = rules('*.PEM, uploads/ ,var/cache-?/, app/[id].php, lo+g*');
  assert.deepEqual(extra, ['*.PEM', 'uploads', 'var/cache-?', 'app/[id].php', 'lo+g*']);
  for (const name of ['server.pem', 'certs/Server.Pem', '.pem', 'dir.pem/x', 'a/uploads/b', 'var/cache-1', 'var/cache-1/x/y', 'app/[id].php', 'x/lo+gs']) {
    assert.equal(excluded(name, extra), true, name);
  }
  for (const name of ['server.pem.txt', 'serverpem', 'uploads2', 'var/cache-12', 'var/cache-/x', 'x/var/cache-1', 'app/i.php', 'loggs']) {
    assert.equal(excluded(name, extra), false, name);
  }
  for (const bad of ['/uploads', './uploads', 'a/**/b', '**', '/', 'a\\b', '../x']) {
    assert.throws(() => rules(`ok,${bad}`), error => error.message.includes(`REMOTE_EXCLUDE entry "${bad}" is not valid`), bad);
  }
  assert.equal(excluded('.husky/pre-commit'), true);
});

test('an exclusion matches a name however its characters are composed', () => {
  for (const rule of ['비밀.txt', '비밀.*', '비?.txt', 'CAFÉ/비밀.txt']) {
    for (const [from, to] of [['NFC', 'NFD'], ['NFD', 'NFC'], ['NFC', 'NFC']]) {
      assert.equal(excluded('café/비밀.txt'.normalize(to), [rule.normalize(from)]), true, `${rule} ${from} ${to}`);
    }
  }
  assert.equal(excluded('비밀번호.txt'.normalize('NFD'), ['비밀.txt', '비?.txt']), false);
});

test('a wildcard rule backtracks correctly and stays fast on any name', () => {
  for (const [rule, name, expected] of [
    ['*ab*abc', 'xabyababc', true], ['*ab*abc', 'xabyabab', false], ['a*', 'a', true], ['*', 'x', true], ['a**b', 'ab', true],
    ['?', '😀', true], ['??', 'a', false], ['a?c*', 'abc', true], ['a?c', 'ac', false], ['*.log', '.log', true]
  ]) assert.equal(excluded(name, [rule]), expected, `${rule} ${name}`);
  const start = performance.now();
  assert.equal(excluded('a'.repeat(4000), [`${'*a'.repeat(50)}*b`]), false);
  assert.ok(performance.now() - start < 2000);
});

test('FTP_TIMEOUT_MS sets the timeout of FTP connections', async t => {
  const { workspace } = await setup(t);
  const env = { REMOTE_PROTOCOL: 'ftp', REMOTE_HOST: 'h', REMOTE_USER: 'u', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/', LOCAL_ROOT: workspace.config.localRoot };
  const timeout = value => new FtpTransport(loadConfig({ ...env, FTP_TIMEOUT_MS: value })).client.ftp.timeout;
  assert.equal(timeout(undefined), 30_000);
  assert.equal(timeout('90000'), 90_000);
  for (const bad of ['0', '-1', '1.5', 'x', '2147483648']) assert.throws(() => timeout(bad), /FTP_TIMEOUT_MS must be an integer between 1/);
});

test('the MCP tools return a diff as a block of its own and a batch as a result', async t => {
  const { workspace, edit } = await setup(t, { 'a.php': 'say "one"\n', 'b.php': 'b' });
  await edit('a.php', 'say "two"\n');
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' });
  await Promise.all([createServer(workspace).connect(far), client.connect(near)]);
  try {
    const call = (name, args) => client.callTool({ name, arguments: args });
    const shown = await call('remote_preview_upload', { path: 'a.php', diff: true });
    assert.equal(shown.content.length, 2);
    assert.match(shown.content[1].text, /^--- remote\/a\.php\n[^]*\+say "two"\n$/);
    assert.equal(shown.structuredContent.diff, shown.content[1].text);
    assert.equal(JSON.parse(shown.content[0].text).uploadToken, shown.structuredContent.uploadToken);
    const plain = await call('remote_preview_upload', { path: 'a.php' });
    assert.equal(plain.content.length, 1);
    assert.equal(plain.structuredContent.remoteChangedSinceSync, null);
    const batch = await call('remote_download_batch', { paths: ['a.php', 'b.php'] });
    assert.equal(batch.isError, undefined);
    assert.deepEqual(batch.structuredContent.files.map(file => file.status), ['localDiffers', 'downloaded']);
    const stopped = await call('remote_download_batch', { paths: ['b.php', 'missing.php'] });
    assert.equal(stopped.isError, true);
    assert.equal(stopped.structuredContent.status, 'stopped');
    const tool = (await client.listTools()).tools.find(item => item.name === 'remote_download_batch');
    assert.equal(tool.annotations.destructiveHint, false);
  } finally {
    await client.close();
  }
});
