import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileType } from 'basic-ftp';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../src/server.js';
import { FtpWorkspace } from '../src/workspace.js';

const backup = '.mcp-backup-11111111-2222-3333-4444-555555555555.tmp';
const upload = '.mcp-upload-11111111-2222-3333-4444-555555555555.tmp';

async function fixture(t, initial, allowDelete = true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-recovery-'));
  const files = new Map(Object.entries(initial).map(([name, text]) => [name, Buffer.from(text)]));
  const requests = [];
  const client = {
    async access() {}, async cd() {}, async ping() {}, async close() {},
    async lookup(name) {
      const data = files.get(name);
      return data ? { name: path.posix.basename(name), type: FileType.File, size: data.length } : null;
    },
    async downloadTo(sink, name) {
      requests.push(`read ${name}`);
      sink.end(files.get(name));
      await once(sink, 'finish');
    },
    async rename(from, to) {
      requests.push(`rename ${from} ${to}`);
      files.set(to, files.get(from));
      files.delete(from);
    },
    async remove(name) { requests.push(`remove ${name}`); files.delete(name); }
  };
  const workspace = new FtpWorkspace({ remoteRoot: '/', localRoot: root, extra: [], maxBytes: 1024, allowDelete }, () => client);
  t.after(async () => { await workspace.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { workspace, client, files, requests };
}

test('restore previews and verifies a backup only into its missing sibling', async t => {
  const { workspace, files, requests } = await fixture(t, { [backup]: 'old version' });
  const preview = await workspace.previewRecovery('restore', backup, 'site.php');
  assert.equal(preview.action, 'restore');
  assert.equal(preview.bytes, 11);
  assert.equal(preview.targetPath, 'site.php');
  assert.equal(files.has('site.php'), false);
  const done = await workspace.recover('restore', backup, 'site.php', preview.recoveryToken);
  assert.equal(done.status, 'restored');
  assert.equal(files.get('site.php').toString(), 'old version');
  assert.equal(files.has(backup), false);
  assert.ok(requests.includes(`rename ${backup} site.php`));
  await assert.rejects(workspace.recover('restore', backup, 'site.php', preview.recoveryToken), /preview_recovery/);
});

test('restore refuses existing targets, other directories, changed backups, and new targets', async t => {
  const { workspace, files, requests } = await fixture(t, { [backup]: 'old', 'site.php': 'current' });
  await assert.rejects(workspace.previewRecovery('restore', backup, 'site.php'), /already exists/);
  await assert.rejects(workspace.previewRecovery('restore', backup, 'nested/site.php'), /own directory/);
  await assert.rejects(workspace.previewRecovery('restore', upload, 'site.php'), /Only a backup/);
  files.delete('site.php');
  const changed = await workspace.previewRecovery('restore', backup, 'site.php');
  files.set(backup, Buffer.from('new'));
  await assert.rejects(workspace.recover('restore', backup, 'site.php', changed.recoveryToken), /changed since the preview/);
  const appeared = await workspace.previewRecovery('restore', backup, 'site.php');
  files.set('site.php', Buffer.from('another writer'));
  await assert.rejects(workspace.recover('restore', backup, 'site.php', appeared.recoveryToken), /appeared since the preview/);
  assert.equal(requests.some(request => request.startsWith('rename')), false);
});

test('remove requires deletion enabled and never removes a backup', async t => {
  const { workspace, files } = await fixture(t, { [upload]: 'partial', [backup]: 'old' });
  await assert.rejects(workspace.previewRecovery('remove', backup), /only copy/);
  await assert.rejects(workspace.previewRecovery('remove', 'ordinary.txt'), /Name one/);
  await assert.rejects(workspace.previewRecovery('remove', '.mcp-upload-not-a-uuid.tmp'), /Name one/);
  await assert.rejects(workspace.previewRecovery('remove', '../' + upload), /parent/);
  await assert.rejects(workspace.previewRecovery('remove', '.env/' + upload), /excluded/);
  const preview = await workspace.previewRecovery('remove', upload);
  assert.equal(preview.bytes, 7);
  await assert.rejects(workspace.recover('restore', upload, 'site.php', preview.recoveryToken), /Only a backup/);
  const done = await workspace.recover('remove', upload, undefined, preview.recoveryToken);
  assert.equal(done.status, 'removed');
  assert.equal(files.has(upload), false);
  assert.equal(files.get(backup).toString(), 'old');
  const disabled = await fixture(t, { [upload]: 'partial' }, false);
  await assert.rejects(disabled.workspace.previewRecovery('remove', upload), /REMOTE_ALLOW_DELETE/);
});

test('recovery refuses oversized files and a leftover that became a symlink', async t => {
  const { workspace, files, client, requests } = await fixture(t, { [backup]: 'x'.repeat(1025), [upload]: 'partial' });
  await assert.rejects(workspace.previewRecovery('restore', backup, 'site.php'), /REMOTE_MAX_FILE_BYTES/);
  assert.equal(requests.length, 0, 'a listed over-limit file is not read');
  const preview = await workspace.previewRecovery('remove', upload);
  const lookup = client.lookup;
  client.lookup = name => name === upload
    ? { name, type: FileType.SymbolicLink, size: 7 }
    : lookup(name);
  await assert.rejects(workspace.recover('remove', upload, undefined, preview.recoveryToken), /symlink/);
  assert.equal(files.get(upload).toString(), 'partial');
  assert.equal(requests.some(request => request.startsWith('remove')), false);
});

test('cleanup refuses a changed upload and reports an uncertain restore', async t => {
  const { workspace, files, client } = await fixture(t, { [upload]: 'partial', [backup]: 'old' });
  const cleanup = await workspace.previewRecovery('remove', upload);
  files.set(upload, Buffer.from('more bytes'));
  await assert.rejects(workspace.recover('remove', upload, undefined, cleanup.recoveryToken), /changed since the preview/);
  const restore = await workspace.previewRecovery('restore', backup, 'site.php');
  const rename = client.rename;
  client.rename = async (...args) => { await rename(...args); throw new Error('reply lost'); };
  await assert.rejects(workspace.recover('restore', backup, 'site.php', restore.recoveryToken), /could not be confirmed.*site\.php/);
  assert.equal(files.get('site.php').toString(), 'old');
});

test('a restore token works only for the target that was previewed', async t => {
  const { workspace, files, requests } = await fixture(t, { [backup]: 'old' });
  const preview = await workspace.previewRecovery('restore', backup, 'a.php');
  await assert.rejects(workspace.recover('restore', backup, 'b.php', preview.recoveryToken), /different action or target/);
  assert.equal(files.get(backup).toString(), 'old');
  assert.equal(files.has('a.php') || files.has('b.php'), false);
  assert.equal(requests.some(request => request.startsWith('rename')), false);
});

test('a refusal by the server is reported as one, not as an unknown result', async t => {
  const { workspace, files, client } = await fixture(t, { [upload]: 'partial', [backup]: 'old' });
  const refuse = async () => { throw Object.assign(new Error('550 /home/account: Permission denied'), { code: 550 }); };
  client.rename = refuse;
  client.remove = refuse;
  const restore = await workspace.previewRecovery('restore', backup, 'site.php');
  await assert.rejects(workspace.recover('restore', backup, 'site.php', restore.recoveryToken), error => {
    assert.equal(error.message, `The server refused the restore (550); ${backup} was not renamed to site.php.`);
    assert.equal(error.cause.code, 550);
    return true;
  });
  const cleanup = await workspace.previewRecovery('remove', upload);
  await assert.rejects(workspace.recover('remove', upload, undefined, cleanup.recoveryToken), {
    message: `The server refused the removal (550); ${upload} was not removed.`
  });
  assert.deepEqual([...files.keys()].sort(), [backup, upload]);
});

test('a lost cleanup reply is reported as uncertain even if the file is gone', async t => {
  const { workspace, files, client } = await fixture(t, { [upload]: 'partial' });
  const preview = await workspace.previewRecovery('remove', upload);
  client.remove = async name => { files.delete(name); throw new Error('reply lost'); };
  await assert.rejects(workspace.recover('remove', upload, undefined, preview.recoveryToken), /could not be confirmed.*mcp-upload/);
  assert.equal(files.has(upload), false);
  await assert.rejects(workspace.previewRecovery('remove', upload), /does not exist/);
});

test('an acknowledged restore is not reported as success without the old bytes at the target', async t => {
  const { workspace, files, client } = await fixture(t, { [backup]: 'old' });
  const noMove = await workspace.previewRecovery('restore', backup, 'site.php');
  client.rename = async () => {};
  await assert.rejects(workspace.recover('restore', backup, 'site.php', noMove.recoveryToken), /verified state/);
  assert.equal(files.get(backup).toString(), 'old');
  assert.equal(files.has('site.php'), false);
  const corrupted = await workspace.previewRecovery('restore', backup, 'site.php');
  client.rename = async (from, to) => { files.delete(from); files.set(to, Buffer.from('bad')); };
  await assert.rejects(workspace.recover('restore', backup, 'site.php', corrupted.recoveryToken), /verified state/);
  assert.equal(files.get('site.php').toString(), 'bad');
});

test('a cancelled recovery leaves the leftover and target as they were', async t => {
  const { workspace, files, client, requests } = await fixture(t, { [backup]: 'old' });
  const preview = await workspace.previewRecovery('restore', backup, 'site.php');
  const controller = new AbortController();
  const read = client.downloadTo;
  client.downloadTo = async (...args) => { await read(...args); controller.abort(); };
  await assert.rejects(workspace.recover('restore', backup, 'site.php', preview.recoveryToken, controller.signal), /Cancelled/);
  assert.equal(files.get(backup).toString(), 'old');
  assert.equal(files.has('site.php'), false);
  assert.equal(requests.some(request => request.startsWith('rename')), false);
});

test('a recovery cancelled before it starts does not consume its token', async t => {
  const { workspace, files, requests } = await fixture(t, { [backup]: 'old' });
  const preview = await workspace.previewRecovery('restore', backup, 'site.php');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(workspace.recover('restore', backup, 'site.php', preview.recoveryToken, controller.signal), /Cancelled/);
  assert.equal(requests.some(request => request.startsWith('rename')), false);
  assert.equal(files.has(backup), true);
  assert.equal((await workspace.recover('restore', backup, 'site.php', preview.recoveryToken)).status, 'restored');
});

test('the MCP recovery pair returns a structured preview and verified result', async t => {
  const { workspace, files } = await fixture(t, { [backup]: 'previous' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ftp-mcp-recovery-test', version: '1.0.0' });
  await Promise.all([createServer(workspace).connect(far), client.connect(near)]);
  t.after(() => client.close());
  const preview = await client.callTool({
    name: 'remote_preview_recovery', arguments: { action: 'restore', leftoverPath: backup, targetPath: 'site.php' }
  });
  assert.equal(preview.isError, undefined);
  assert.equal(preview.structuredContent.action, 'restore');
  assert.equal(preview.structuredContent.bytes, 8);
  const result = await client.callTool({
    name: 'remote_recover', arguments: {
      action: 'restore', leftoverPath: backup, targetPath: 'site.php', recoveryToken: preview.structuredContent.recoveryToken
    }
  });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.status, 'restored');
  assert.equal(files.get('site.php').toString(), 'previous');
});
