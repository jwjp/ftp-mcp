// Ends the session of the installed MCP server while an upload is being sent
// over a slow connection, and checks that it leaves the remote directory as
// it was: once as a client closes the server, and once with a signal.
//
// Usage: node session-end.mjs <sftp port>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const port = Number(process.argv[2]);
const remote = '/home/fixture/session-end';
const local = '/tmp/local/session-end';
const name = 'big.bin';
const leftovers = async () => (await fs.readdir(remote)).filter(file => file.startsWith('.mcp-'));

// A connection that carries about 2 MiB/s towards the server.
const slow = net.createServer(near => {
  const far = net.connect(port, '127.0.0.1');
  const paced = new Transform({
    transform(chunk, _encoding, callback) { setTimeout(() => callback(null, chunk), chunk.length / 2048); }
  });
  pipeline(near, paced, far).catch(() => {});
  pipeline(far, near).catch(() => {});
}).listen(0, '127.0.0.1');
await once(slow, 'listening');

for (const end of ['close', 'SIGTERM']) {
  for (const directory of [remote, local]) {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.mkdir(directory, { recursive: true });
  }
  await fs.writeFile(`${remote}/${name}`, 'old');
  await fs.writeFile(`${local}/${name}`, Buffer.alloc(10 * 1024 * 1024, 65));
  execFileSync('chown', ['-R', 'fixture:fixture', remote]);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../../src/server.js', import.meta.url))],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      REMOTE_PROTOCOL: 'sftp', REMOTE_HOST: '127.0.0.1', REMOTE_PORT: String(slow.address().port),
      REMOTE_USER: 'fixture', REMOTE_PASSWORD: 'fixture-password',
      REMOTE_ROOT: remote, LOCAL_ROOT: local,
      SFTP_HOST_KEY_SHA256: process.env.SFTP_HOST_KEY_SHA256
    }
  });
  const client = new Client({ name: 'ftp-workspace-real-test', version: '1.0.0' });
  await client.connect(transport);
  const preview = await client.callTool({ name: 'remote_preview_upload', arguments: { path: name } });
  client.callTool({ name: 'remote_upload', arguments: { path: name, uploadToken: preview.structuredContent.uploadToken } }).catch(() => {});
  let partial = 0;
  for (let attempt = 0; attempt < 500 && !partial; attempt++) {
    await sleep(10);
    const [staged] = await leftovers();
    if (staged) partial = (await fs.stat(`${remote}/${staged}`)).size;
  }
  assert.ok(partial > 0 && partial < 10 * 1024 * 1024, `the upload should be under way (${partial} bytes)`);
  const { pid } = transport;
  if (end === 'close') await client.close();
  else process.kill(pid, end);
  // The process has to end by itself, with nothing left behind.
  for (let attempt = 0; ; attempt++) {
    try { process.kill(pid, 0); }
    catch { break; }
    assert.ok(attempt < 100, `the server should have ended after ${end}`);
    await sleep(50);
  }
  assert.deepEqual(await leftovers(), [], end);
  assert.equal(await fs.readFile(`${remote}/${name}`, 'utf8'), 'old', end);
  await client.close();
}
slow.close();
console.log('sftp: verified that a session ending during an upload leaves nothing behind');
