import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const [protocol, port, localRoot, key = '', fingerprint = '', ca = ''] = process.argv.slice(2);
const serverFile = fileURLToPath(new URL('../src/server.js', import.meta.url));

async function withClient(overrides, action) {
  const client = new Client({ name: 'transfer-integration', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverFile],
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
  });
}

if (protocol === 'sftp') {
  await withClient({ SFTP_TIMEOUT_MS: '2000' }, async call => {
    const stalled = await call('remote_download', { path: 'inventory/item-0.txt' });
    assert.equal(stalled.isError, true);
    assert.match(stalled.content[0].text, /SFTP download timed out after 2000 ms/);
    const next = await call('remote_download', { path: 'inventory/item-1.txt' });
    assert.ok(!next.isError, next.content[0]?.text);
    assert.equal(JSON.parse(next.content[0].text).status, 'downloaded');
  });
}

await withClient(ca ? { NODE_EXTRA_CA_CERTS: ca } : {}, async call => {
  async function invoke(name, args) {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0]?.text);
    return JSON.parse(result.content[0].text);
  }
  const name = 'target.txt';
  const list = await invoke('remote_list', {});
  assert.equal(list.truncated, false);
  assert.deepEqual(list.entries.map(entry => entry.name).sort(), ['inventory', name]);
  const inventory = await invoke('remote_list', { path: 'inventory' });
  assert.equal(inventory.truncated, true);
  assert.equal(inventory.entries.length, 200);
  const lastPage = await invoke('remote_list', { path: 'inventory', cursor: inventory.nextCursor });
  assert.deepEqual(lastPage.entries.map(entry => entry.name), ['item-99.txt']);
  assert.equal(lastPage.truncated, false);
  assert.equal(lastPage.nextCursor, null);
  assert.equal((await invoke('remote_download', { path: name })).status, 'downloaded');
  const localFile = path.join(localRoot, name);
  assert.equal(await fs.readFile(localFile, 'utf8'), 'original');
  await fs.writeFile(localFile, 'replacement');
  const preview = await invoke('remote_preview_upload', { path: name });
  assert.equal(preview.changed, true);
  const upload = await invoke('remote_upload', { path: name, uploadToken: preview.uploadToken });
  assert.equal(upload.status, 'uploaded');
  assert.equal(upload.sha256, preview.localSha256);
  assert.equal(upload.warning, undefined);
});
