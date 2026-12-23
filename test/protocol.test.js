import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const serverFile = fileURLToPath(new URL('../src/server.js', import.meta.url));

for (const mode of ['legacy', 'auto']) {
  test(`stdio MCP ${mode} handshake exposes guarded tools`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-protocol-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let entry = serverFile;
    if (mode === 'auto') {
      const link = path.join(root, 'bin');
      if (process.platform === 'win32') {
        await fs.symlink(path.dirname(serverFile), link, 'junction');
        entry = path.join(link, path.basename(serverFile));
      } else {
        await fs.symlink(serverFile, link, 'file');
        entry = link;
      }
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { REMOTE_PROTOCOL: 'ftps', REMOTE_HOST: '127.0.0.1', REMOTE_USER: 'test', REMOTE_PASSWORD: 'test', REMOTE_ROOT: '/', LOCAL_ROOT: root }
    });
    const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' }, { versionNegotiation: { mode } });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['remote_compare', 'remote_download', 'remote_download_batch', 'remote_list', 'remote_preview_recovery', 'remote_preview_upload', 'remote_preview_upload_batch', 'remote_read', 'remote_recover', 'remote_upload', 'remote_upload_batch']);
      const list = tools.tools.find(tool => tool.name === 'remote_list');
      assert.deepEqual(Object.keys(list.inputSchema.properties).sort(), ['cursor', 'path']);
      assert.ok(!list.inputSchema.required?.includes('cursor'), 'cursor must be optional');
      for (const tool of tools.tools) assert.equal(tool.outputSchema?.type, 'object', `${tool.name} declares its output`);
      const upload = tools.tools.find(tool => tool.name === 'remote_upload');
      assert.deepEqual(upload.outputSchema.required.sort(), ['bytes', 'path', 'sha256', 'status']);
      const batch = tools.tools.find(tool => tool.name === 'remote_upload_batch');
      assert.deepEqual(batch.outputSchema.required.sort(), ['files', 'status']);
      // A batch that stopped answers in this shape too, as an error result.
      assert.deepEqual(batch.outputSchema.properties.status.enum, ['uploaded', 'stopped']);
      assert.deepEqual(Object.keys(batch.outputSchema.properties).sort(), ['failed', 'files', 'notAttempted', 'status']);
      assert.deepEqual(batch.outputSchema.properties.files.items.required.sort(), ['bytes', 'path', 'sha256', 'status']);
      assert.equal(batch.annotations.destructiveHint, true);
      const blocked = await client.callTool({ name: 'remote_download', arguments: { path: '../secret' } });
      assert.equal(blocked.isError, true);
      assert.match(blocked.content[0].text, /relative POSIX|parent/i);
      const unreachable = await client.callTool({ name: 'remote_list', arguments: { path: '' } });
      assert.equal(unreachable.isError, true);
      assert.match(unreachable.content[0].text, /^Remote operation failed( \([A-Z0-9_]+\))?\./);
      assert.doesNotMatch(unreachable.content[0].text, /test/);
    } finally {
      await client.close();
    }
  });
}

test('--check exits with an error and no secrets when the server cannot be reached', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-protocol-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const run = env => new Promise(resolve => {
    execFile(process.execPath, [serverFile, '--check'], { env: { ...process.env, ...env }, timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  // Port 9 on loopback refuses the connection at once.
  const unreachable = await run({ REMOTE_PROTOCOL: 'ftp', REMOTE_HOST: '127.0.0.1', REMOTE_PORT: '9', REMOTE_USER: 'test', REMOTE_PASSWORD: 'check-secret', REMOTE_ROOT: '/', LOCAL_ROOT: root });
  assert.equal(unreachable.code, 1);
  assert.equal(unreachable.stdout, '');
  assert.match(unreachable.stderr, /Remote operation failed \(E[A-Z]+\)\. Check connectivity and server settings\./);
  assert.doesNotMatch(unreachable.stderr, /check-secret/);
  const misconfigured = await run({ REMOTE_PROTOCOL: 'ftp', REMOTE_HOST: '', REMOTE_USER: 'test', REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/', LOCAL_ROOT: root });
  assert.equal(misconfigured.code, 1);
  assert.match(misconfigured.stderr, /Missing REMOTE_HOST\./);
});

test('delete tools are registered only when REMOTE_ALLOW_DELETE is true', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-protocol-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverFile],
    env: { REMOTE_PROTOCOL: 'ftps', REMOTE_HOST: '127.0.0.1', REMOTE_USER: 'test', REMOTE_PASSWORD: 'test', REMOTE_ROOT: '/', LOCAL_ROOT: root, REMOTE_ALLOW_DELETE: 'true' }
  });
  const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['remote_compare', 'remote_delete', 'remote_download', 'remote_download_batch', 'remote_list', 'remote_preview_delete', 'remote_preview_recovery', 'remote_preview_upload', 'remote_preview_upload_batch', 'remote_read', 'remote_recover', 'remote_upload', 'remote_upload_batch']);
    const remove = tools.tools.find(tool => tool.name === 'remote_delete');
    assert.equal(remove.annotations.destructiveHint, true);
    assert.match(client.getInstructions(), /remote_preview_delete/);
  } finally {
    await client.close();
  }
});
