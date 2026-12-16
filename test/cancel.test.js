import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { FileType } from 'basic-ftp';
import { createServer } from '../src/server.js';
import { FtpWorkspace } from '../src/workspace.js';

// A workspace behind an MCP client, on a remote directory held in memory.
// `at` maps a request to what happens while the server answers it.
async function connected(t, local, remote = {}) {
  const localRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-cancel-')));
  for (const [name, text] of Object.entries(local)) await fs.writeFile(path.join(localRoot, name), text);
  const files = new Map(Object.entries(remote).map(([name, text]) => [name, Buffer.from(text)]));
  const at = {};
  const requests = [];
  let connections = 0;
  const seen = async (request, name) => {
    requests.push(`${request} ${name.startsWith('.mcp-') ? 'stage' : name}`);
    await at[request]?.(name);
  };
  const workspace = new FtpWorkspace({ localRoot, remoteRoot: '/', extra: [], maxBytes: 1024 * 1024, allowDelete: true }, () => {
    connections++;
    return {
      async access() {}, async cd() {}, async ping() {}, async close() {},
      async list() { return [...files].map(([name, data]) => ({ name, type: FileType.File, size: data.length })); },
      async uploadFrom(source, name) {
        await seen('upload', name);
        const chunks = [];
        for await (const chunk of source) {
          chunks.push(chunk);
          await at.chunk?.(name);
        }
        files.set(name, Buffer.concat(chunks));
      },
      async downloadTo(target, name) {
        await seen('read', name);
        target.end(files.get(name));
        await once(target, 'finish');
      },
      async rename(from, to) {
        await seen('rename', to);
        files.set(to, files.get(from));
        files.delete(from);
        return null;
      },
      async remove(name) { await seen('remove', name); files.delete(name); },
      async mode() { return null; }
    };
  });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' });
  await Promise.all([createServer(workspace).connect(far), client.connect(near)]);
  t.after(async () => {
    await client.close();
    await workspace.close();
    await fs.rm(localRoot, { recursive: true, force: true });
  });
  return {
    workspace, client, localRoot, files, requests, at,
    connections: () => connections,
    call: (name, args, options) => client.callTool({ name, arguments: args }, options),
    // The client gets no answer to a cancelled call. Wait for its turn to
    // end, and for a later call to use the connection.
    settled: async () => {
      await workspace.pendingWrite;
      await client.callTool({ name: 'remote_list', arguments: {} });
    }
  };
}

test('a cancelled batch finishes no further file', async t => {
  const { workspace, files, requests, at, call, settled, connections } = await connected(t, { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
  const logged = t.mock.method(console, 'error', () => {});
  const { uploadToken } = await workspace.previewUploadBatch(['a.txt', 'b.txt', 'c.txt']);
  const controller = new AbortController();
  // a.txt is already being renamed, so it is completed.
  at.rename = () => controller.abort();
  await assert.rejects(call('remote_upload_batch', { uploadToken }, { signal: controller.signal }));
  await settled();
  assert.deepEqual([...files.keys()], ['a.txt']);
  assert.equal(requests.filter(request => request === 'upload stage').length, 1);
  // The client dropped the answer, so the log says how far the batch came.
  assert.match(logged.mock.calls[0].arguments[0], /remote_upload_batch: Uploaded a\.txt\. b\.txt failed: Cancelled by the client\. Not attempted: c\.txt\./);
  assert.equal(connections(), 1);
});

test('an upload cancelled before its rename leaves the remote file as it was', async t => {
  const { workspace, files, at, call, settled, connections } = await connected(t, { 'a.txt': 'new' }, { 'a.txt': 'old' });
  t.mock.method(console, 'error', () => {});
  const { uploadToken } = await workspace.previewUpload('a.txt');
  const controller = new AbortController();
  at.upload = () => controller.abort();
  await assert.rejects(call('remote_upload', { path: 'a.txt', uploadToken }, { signal: controller.signal }));
  await settled();
  assert.deepEqual([...files].map(([name, data]) => [name, data.toString()]), [['a.txt', 'old']]);
  assert.equal(connections(), 1);
});

test('a call cancelled while it waits for another never starts', async t => {
  const { workspace, files, requests, at, call, settled } = await connected(t, { 'a.txt': 'a', 'b.txt': 'b' });
  t.mock.method(console, 'error', () => {});
  const first = await workspace.previewUpload('a.txt');
  const second = await workspace.previewUpload('b.txt');
  const controller = new AbortController();
  let waiting;
  at.upload = async () => {
    at.upload = null;
    waiting = call('remote_upload', { path: 'b.txt', uploadToken: second.uploadToken }, { signal: controller.signal });
    waiting.catch(() => {});
    // The request reaches the server before its cancellation does.
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  const done = await call('remote_upload', { path: 'a.txt', uploadToken: first.uploadToken });
  assert.equal(done.structuredContent.status, 'uploaded');
  await assert.rejects(waiting);
  await settled();
  assert.deepEqual([...files.keys()], ['a.txt']);
  assert.equal(requests.filter(request => request === 'upload stage').length, 1);
  // It did not use up its token.
  assert.equal((await call('remote_upload', { path: 'b.txt', uploadToken: second.uploadToken })).structuredContent.status, 'uploaded');
});

test('a cancelled download or delete changes nothing, and a compare reads no further file', async t => {
  const { workspace, localRoot, files, requests, at, call, settled } = await connected(t, { 'a.txt': 'abc', 'b.txt': 'abc' }, { 'a.txt': 'xyz', 'b.txt': 'xyz' });
  t.mock.method(console, 'error', () => {});
  const { deleteToken } = await workspace.previewDelete('a.txt');
  const local = await workspace.localFile('a.txt');
  for (const [name, args] of [
    ['remote_download', { path: 'a.txt', expectedLocalSha256: local.sha256 }],
    ['remote_delete', { path: 'a.txt', deleteToken }],
    ['remote_compare', { hash: true }],
    ['remote_compare', { hash: true, recursive: true }],
    ['remote_preview_upload_batch', { paths: ['a.txt', 'b.txt'] }]
  ]) {
    const controller = new AbortController();
    requests.length = 0;
    at.read = () => controller.abort();
    await assert.rejects(call(name, args, { signal: controller.signal }), undefined, name);
    await settled();
    assert.deepEqual(requests, ['read a.txt'], name);
    assert.equal(files.get('a.txt').toString(), 'xyz', name);
    assert.deepEqual((await fs.readdir(localRoot)).sort(), ['a.txt', 'b.txt'], name);
    assert.equal(await fs.readFile(path.join(localRoot, 'a.txt'), 'utf8'), 'abc', name);
  }
});

test('an upload stopped during its transfer sends no more and removes the partial file', async t => {
  const { workspace, files, requests, at, call, settled, connections } = await connected(t, { 'big.txt': 'x'.repeat(1024 * 1024) }, { 'big.txt': 'old' });
  t.mock.method(console, 'error', () => {});
  const { uploadToken } = await workspace.previewUpload('big.txt');
  const controller = new AbortController();
  let chunks = 0;
  at.chunk = async () => {
    if (++chunks > 1) return;
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  requests.length = 0;
  await assert.rejects(call('remote_upload', { path: 'big.txt', uploadToken }, { signal: controller.signal }));
  await settled();
  assert.ok(chunks < 8, `${chunks} of 16 chunks were sent`);
  // The partial file is not even read back, and the connection is kept.
  assert.deepEqual(requests, ['upload stage', 'remove stage']);
  assert.equal(files.get('big.txt').toString(), 'old');
  assert.deepEqual([...files.keys()], ['big.txt']);
  assert.equal(connections(), 1);
});

test('a shutdown waits for a rename already sent and starts nothing else', async t => {
  const { workspace, files, at, call } = await connected(t, { 'a.txt': 'a', 'b.txt': 'b' });
  t.mock.method(console, 'error', () => {});
  const { uploadToken } = await workspace.previewUploadBatch(['a.txt', 'b.txt']);
  let renamed = false;
  let ended;
  at.rename = async () => {
    ended = workspace.shutdown();
    await new Promise(resolve => setTimeout(resolve, 20));
    renamed = true;
  };
  const answer = await call('remote_upload_batch', { uploadToken });
  await ended;
  assert.equal(renamed, true);
  assert.deepEqual(answer.structuredContent.files.map(file => file.path), ['a.txt']);
  assert.deepEqual([...files.keys()], ['a.txt']);
  assert.equal((await call('remote_list', {})).isError, true);
});
