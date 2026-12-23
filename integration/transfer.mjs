import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const [protocol, port, localRoot, key = '', fingerprint = '', ca = '', cli = ''] = process.argv.slice(2);
const serverFile = fileURLToPath(new URL('../src/server.js', import.meta.url));

async function withClient(overrides, action) {
  const client = new Client({ name: 'transfer-integration', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: cli || process.execPath,
    args: cli ? [] : [serverFile],
    env: {
      REMOTE_PROTOCOL: protocol,
      REMOTE_HOST: '127.0.0.1',
      REMOTE_PORT: port,
      REMOTE_USER: 'fixture',
      REMOTE_PASSWORD: protocol === 'sftp' ? '' : 'fixture-password',
      REMOTE_ROOT: '/',
      LOCAL_ROOT: localRoot,
      SFTP_PRIVATE_KEY_FILE: key,
      SFTP_HOST_KEY_SHA256: fingerprint,
      ...overrides
    }
  });
  try {
    await client.connect(transport);
    await action(async (name, args) => client.callTool({ name, arguments: args }));
  } finally {
    await client.close();
  }
}

if (protocol !== 'ftp') {
  const invalidTrust = protocol === 'sftp' ? { SFTP_HOST_KEY_SHA256: 'A'.repeat(43) } : {};
  await withClient(invalidTrust, async call => {
    const result = await call('remote_list', {});
    assert.equal(result.isError, true, 'invalid server identity must be rejected');
    assert.match(result.content[0].text, protocol === 'sftp' ? /host key does not match SFTP_HOST_KEY_SHA256/ : /certificate could not be verified \(DEPTH_ZERO_SELF_SIGNED_CERT\)/);
  });
}

// The settings test a user runs in a terminal connects and lists the root.
{
  const [command, args] = cli ? [cli, ['--check']] : [process.execPath, [serverFile, '--check']];
  const env = { ...process.env, REMOTE_PROTOCOL: protocol, REMOTE_HOST: '127.0.0.1', REMOTE_PORT: port, REMOTE_USER: 'fixture', REMOTE_PASSWORD: protocol === 'sftp' ? '' : 'fixture-password', REMOTE_ROOT: '/', LOCAL_ROOT: localRoot, SFTP_PRIVATE_KEY_FILE: key, SFTP_HOST_KEY_SHA256: fingerprint, ...(ca ? { NODE_EXTRA_CA_CERTS: ca } : {}) };
  // npm's .cmd shim on Windows needs a shell.
  const output = await new Promise((resolve, reject) => {
    execFile(command, args, { env, timeout: 30_000, shell: process.platform === 'win32' && Boolean(cli) }, (error, stdout, stderr) => error ? reject(new Error(`--check failed: ${stderr}`)) : resolve(stdout));
  });
  assert.match(output, new RegExp(`^Connected to 127[.]0[.]0[.]1:${port} over ${protocol}[.]`));
  assert.match(output, /Remote root [/]: 3 entries visible to the tools[.]/);
}

// A wrong password names the settings to check, not just an error code.
await withClient(protocol === 'sftp' ? { SFTP_PRIVATE_KEY_FILE: '', REMOTE_PASSWORD: 'wrong' } : { REMOTE_PASSWORD: 'wrong', ...(ca ? { NODE_EXTRA_CA_CERTS: ca } : {}) }, async call => {
  const result = await call('remote_list', {});
  assert.equal(result.isError, true, 'a wrong password must be rejected');
  assert.match(result.content[0].text, protocol === 'sftp' ? /^SFTP login failed\. Check REMOTE_USER/ : /^FTP login failed \(530\)\. Check REMOTE_USER and REMOTE_PASSWORD\.$/);
  assert.doesNotMatch(result.content[0].text, /wrong/);
});

if (protocol === 'sftp') {
  await withClient({ SFTP_TIMEOUT_MS: '2000' }, async call => {
    const inventory = path.join(localRoot, 'inventory');
    await fs.mkdir(inventory);
    const existing = path.join(inventory, 'item-0.txt');
    await fs.writeFile(existing, 'keep local');
    const expectedLocalSha256 = createHash('sha256').update('keep local').digest('hex');
    const stalled = await call('remote_download', { path: 'inventory/item-0.txt', expectedLocalSha256 });
    assert.equal(stalled.isError, true);
    assert.match(stalled.content[0].text, /SFTP download timed out after 2000 ms/);
    assert.equal(await fs.readFile(existing, 'utf8'), 'keep local');
    assert.deepEqual(await fs.readdir(inventory), ['item-0.txt']);
    const next = await call('remote_download', { path: 'inventory/item-1.txt' });
    assert.ok(!next.isError, next.content[0]?.text);
    assert.equal(JSON.parse(next.content[0].text).status, 'downloaded');
  });
}

await withClient({ REMOTE_ALLOW_DELETE: 'true', ...(ca ? { NODE_EXTRA_CA_CERTS: ca } : {}) }, async call => {
  async function invoke(name, args) {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0]?.text);
    // The client validated structuredContent against the tool's output
    // schema; the text carries the same result.
    const value = JSON.parse(result.content[0].text);
    assert.deepEqual(result.structuredContent, value);
    return value;
  }
  const name = 'target.txt';
  const list = await invoke('remote_list', {});
  assert.equal(list.truncated, false);
  assert.deepEqual(list.entries.map(entry => entry.name).sort(), ['inventory', 'obsolete.txt', name]);
  const inventory = await invoke('remote_list', { path: 'inventory' });
  assert.equal(inventory.truncated, true);
  assert.equal(inventory.entries.length, 200);
  const lastPage = await invoke('remote_list', { path: 'inventory', cursor: inventory.nextCursor });
  assert.deepEqual(lastPage.entries.map(entry => entry.name), ['item-99.txt']);
  assert.equal(lastPage.truncated, false);
  assert.equal(lastPage.nextCursor, null);
  const ascending = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  const descending = Buffer.from(ascending).reverse();
  const original = Buffer.alloc(256 * 1024, ascending);
  const replacement = Buffer.alloc(original.length, descending);
  original.copy(replacement, 0, 0, 64 * 1024);
  const hash = data => createHash('sha256').update(data).digest('hex');
  // Only the SFTP timeout check above created a local directory, inventory.
  const before = await invoke('remote_compare', { path: '' });
  assert.deepEqual(before.entries.map(entry => [entry.name, entry.status]).sort(), [['inventory', protocol === 'sftp' ? 'both' : 'remoteOnly'], ['obsolete.txt', 'remoteOnly'], [name, 'remoteOnly']]);
  const download = await invoke('remote_download', { path: name });
  assert.equal(download.status, 'downloaded');
  assert.equal(download.bytes, original.length);
  assert.equal(download.sha256, hash(original));
  const localFile = path.join(localRoot, name);
  assert.equal(hash(await fs.readFile(localFile)), hash(original));
  const unchanged = await invoke('remote_compare', { path: '', hash: true });
  assert.equal(unchanged.entries.find(entry => entry.name === name).status, 'same');
  await fs.writeFile(localFile, replacement);
  // The edit keeps the size, so only the hash tells the files apart.
  const edited = await invoke('remote_compare', { path: '', hash: true });
  assert.deepEqual(edited.entries.find(entry => entry.name === name), { name, type: 'file', status: 'differs', localBytes: replacement.length, remoteBytes: original.length });
  const preview = await invoke('remote_preview_upload', { path: name });
  assert.equal(preview.changed, true);
  const upload = await invoke('remote_upload', { path: name, uploadToken: preview.uploadToken });
  assert.equal(upload.status, 'uploaded');
  assert.equal(upload.sha256, preview.localSha256);
  assert.equal(upload.sha256, hash(replacement));
  assert.equal(upload.bytes, replacement.length);
  assert.equal(upload.warning, undefined);
  assert.equal(upload.createdDirectories, undefined);

  // A file in directories that do not exist remotely yet.
  const fresh = 'new/deep/fresh.txt';
  await fs.mkdir(path.join(localRoot, 'new', 'deep'), { recursive: true });
  await fs.writeFile(path.join(localRoot, fresh), 'in a new directory');
  const freshPreview = await invoke('remote_preview_upload', { path: fresh });
  assert.deepEqual(freshPreview.createDirectories, ['new', 'new/deep']);
  assert.equal(freshPreview.remoteSha256, null);
  assert.deepEqual((await invoke('remote_list', {})).entries.map(entry => entry.name).sort(), ['inventory', 'obsolete.txt', name]);
  const freshUpload = await invoke('remote_upload', { path: fresh, uploadToken: freshPreview.uploadToken });
  assert.equal(freshUpload.status, 'uploaded');
  assert.deepEqual(freshUpload.createdDirectories, ['new', 'new/deep']);
  assert.deepEqual((await invoke('remote_list', { path: 'new/deep' })).entries.map(entry => entry.name), ['fresh.txt']);

  // The uploaded tree now matches, and a local-only file two levels down shows up.
  assert.deepEqual((await invoke('remote_compare', { path: 'new', recursive: true })).entries, []);
  await fs.writeFile(path.join(localRoot, 'new', 'deep', 'draft.txt'), 'not uploaded');
  const tree = await invoke('remote_compare', { path: 'new', recursive: true });
  assert.deepEqual(tree.entries, [{ name: 'deep/draft.txt', type: 'file', status: 'localOnly', localBytes: 12, remoteBytes: null }]);
  assert.equal(tree.truncated, false);
  await fs.rm(path.join(localRoot, 'new', 'deep', 'draft.txt'));

  // Several files with one preview and one upload. Two share a directory
  // that does not exist yet, and one is already up to date.
  await fs.mkdir(path.join(localRoot, 'batch'));
  await fs.writeFile(path.join(localRoot, 'batch', 'one.txt'), 'one');
  await fs.writeFile(path.join(localRoot, 'batch', 'two.txt'), 'two');
  const batchPreview = await invoke('remote_preview_upload_batch', { paths: ['batch/one.txt', 'batch/two.txt', name] });
  assert.deepEqual(batchPreview.files.map(file => [file.path, file.changed, file.createDirectories]), [['batch/one.txt', true, ['batch']], ['batch/two.txt', true, ['batch']], [name, false, []]]);
  const batchUpload = await invoke('remote_upload_batch', { uploadToken: batchPreview.uploadToken });
  assert.deepEqual(batchUpload.files.map(file => [file.path, file.status, file.createdDirectories, file.warning]), [['batch/one.txt', 'uploaded', ['batch'], undefined], ['batch/two.txt', 'uploaded', undefined, undefined]]);
  assert.deepEqual((await invoke('remote_list', { path: 'batch' })).entries.map(entry => entry.name), ['one.txt', 'two.txt']);
  const reused = await call('remote_upload_batch', { uploadToken: batchPreview.uploadToken });
  assert.equal(reused.isError, true);
  assert.match(reused.content[0].text, /^Run remote_preview_upload_batch again/);

  // Several files with one call. One was edited since its upload, and is kept.
  await fs.rm(path.join(localRoot, 'batch', 'one.txt'));
  await fs.writeFile(path.join(localRoot, 'batch', 'two.txt'), 'TWO');
  const fetched = await invoke('remote_download_batch', { paths: ['batch/one.txt', 'batch/two.txt'] });
  assert.deepEqual(fetched.files, [
    { path: 'batch/one.txt', status: 'downloaded', sha256: hash('one'), bytes: 3 },
    { path: 'batch/two.txt', status: 'localDiffers', localSha256: hash('TWO') }
  ]);
  assert.equal(await fs.readFile(path.join(localRoot, 'batch', 'one.txt'), 'utf8'), 'one');
  const shown = await call('remote_preview_upload', { path: 'batch/two.txt', diff: true });
  assert.ok(!shown.isError, shown.content[0]?.text);
  assert.equal(shown.structuredContent.remoteChangedSinceSync, false);
  assert.match(shown.content[1].text, /^--- remote\/batch\/two\.txt\n[^]*-two\n[^]*\+TWO\n/);

  // Delete one remote file after previewing exactly that version.
  const deletion = await invoke('remote_preview_delete', { path: 'obsolete.txt' });
  assert.equal(deletion.sha256, hash(Buffer.from('remove me')));
  const deleted = await invoke('remote_delete', { path: 'obsolete.txt', deleteToken: deletion.deleteToken });
  assert.equal(deleted.status, 'deleted');
  assert.deepEqual((await invoke('remote_list', {})).entries.map(entry => entry.name).sort(), ['batch', 'inventory', 'new', name]);
});
