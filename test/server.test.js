import assert from 'node:assert/strict';
import test from 'node:test';
import { checkConnection, failureMessage, redact } from '../src/server.js';

test('unexpected errors expose only a safe code to the MCP client', () => {
  assert.match(failureMessage(Object.assign(new Error('550 /home/acct/site: denied'), { code: 550 })), /failed \(550\)\./);
  assert.match(failureMessage(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' })), /failed \(ECONNREFUSED\)\./);
  for (const code of [undefined, 'user secret text', 'lower', `E${'X'.repeat(40)}`]) {
    const message = failureMessage(Object.assign(new Error('detail'), { code }));
    assert.equal(message, 'Remote operation failed. Check connectivity and server settings.');
  }
});

test('a local file error is not blamed on the server', async () => {
  const fs = await import('node:fs/promises');
  const missing = await fs.readFile(new URL('./no-such-file', import.meta.url)).catch(error => error);
  assert.match(failureMessage(missing), /^Local file operation failed \(ENOENT\)/);
  assert.match(failureMessage(Object.assign(new Error('write'), { code: 'ENOSPC', syscall: 'write' })), /^Local file operation failed \(ENOSPC\)/);
  // A connection reports the same syscall and some of the same codes.
  assert.match(failureMessage(Object.assign(new Error('write'), { code: 'EPIPE', syscall: 'write' })), /^Remote operation failed \(EPIPE\)/);
  assert.match(failureMessage(Object.assign(new Error('connect'), { code: 'EACCES', syscall: 'connect', address: '192.0.2.1' })), /^Remote operation failed \(EACCES\)/);
});

test('--check reports the connection and what the tools can see', async () => {
  const config = { protocol: 'sftp', host: 'example.com', port: 22, remoteRoot: '/site', localRoot: '/work/site' };
  const lines = async listing => checkConnection({ config, async list(path) { assert.equal(path, ''); return listing; } });
  assert.deepEqual(await lines({ entries: [{}, {}], truncated: false }), [
    'Connected to example.com:22 over sftp.',
    'Remote root /site: 2 entries visible to the tools.',
    'Local root /work/site.'
  ]);
  assert.match((await lines({ entries: [{}], truncated: false }))[1], /: 1 entry visible/);
  assert.match((await lines({ entries: Array(200).fill({}), truncated: true }))[1], /: 200 or more entries visible/);
});

test('stderr log redacts configured secrets', () => {
  assert.equal(redact('530 login p4ss failed for p4ss', ['p4ss', undefined, '']), '530 login [redacted] failed for [redacted]');
});

test('server.json matches package.json and lists every documented variable', async () => {
  const fs = await import('node:fs/promises');
  const read = async file => fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  const server = JSON.parse(await read('server.json'));
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version, 'bump server.json with package.json');
  const [npm] = server.packages;
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version, 'bump server.json packages[0].version with package.json');
  assert.ok(server.description.length <= 100, 'the registry limits descriptions to 100 characters');
  const documented = JSON.parse((await read('README.md')).match(/^env_vars = (\[.*\])$/mu)[1]);
  assert.deepEqual(npm.environmentVariables.map(variable => variable.name).sort(), documented.sort());
});

test('remote_read puts the text in a block of its own, unescaped', async () => {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { createServer } = await import('../src/server.js');
  const text = 'line "one"\r\nline two\n';
  const read = { path: 'a.php', sha256: 'a'.repeat(64), bytes: 22, text };
  const server = createServer({ config: {}, async read(path) { assert.equal(path, 'a.php'); return read; } });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' });
  await Promise.all([server.connect(far), client.connect(near)]);
  try {
    const answer = await client.callTool({ name: 'remote_read', arguments: { path: 'a.php' } });
    assert.equal(answer.isError, undefined);
    assert.deepEqual(answer.content, [
      { type: 'text', text: JSON.stringify({ path: 'a.php', sha256: 'a'.repeat(64), bytes: 22 }) },
      { type: 'text', text }
    ]);
    assert.deepEqual(answer.structuredContent, read);
    const tool = (await client.listTools()).tools.find(item => item.name === 'remote_read');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool.outputSchema.required.sort(), ['bytes', 'path', 'sha256', 'text']);
    assert.match(client.getInstructions(), /remote_read/);
  } finally {
    await client.close();
  }
});

test('a batch that stopped is an error result that also carries its fields', async () => {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { createServer } = await import('../src/server.js');
  const { UserError } = await import('../src/paths.js');
  const details = {
    status: 'stopped',
    files: [{ path: 'a.php', status: 'uploaded', sha256: 'a'.repeat(64), bytes: 1 }],
    failed: { path: 'b, c.php', reason: 'Remote file changed since the preview.' },
    notAttempted: ['d.php']
  };
  const server = createServer({
    config: {},
    async uploadBatch() { throw Object.assign(new UserError('Uploaded a.php. b, c.php failed.'), { details }); },
    async previewUploadBatch() { throw new UserError('Name each file once.'); }
  });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' });
  await Promise.all([server.connect(far), client.connect(near)]);
  try {
    const stopped = await client.callTool({ name: 'remote_upload_batch', arguments: { uploadToken: '00000000-0000-4000-8000-000000000000' } });
    assert.equal(stopped.isError, true);
    assert.equal(stopped.content[0].text, 'Uploaded a.php. b, c.php failed.');
    assert.deepEqual(stopped.structuredContent, details);
    // Other refusals have nothing more to say than their message.
    const refused = await client.callTool({ name: 'remote_preview_upload_batch', arguments: { paths: ['a.php'] } });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent, undefined);
  } finally {
    await client.close();
  }
});

test('a batch logs the error behind the file that stopped it, as a single upload does', async t => {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { FileType } = await import('basic-ftp');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { UserError } = await import('../src/paths.js');
  const { createServer } = await import('../src/server.js');
  const { FtpWorkspace } = await import('../src/workspace.js');
  const localRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-log-'));
  t.after(() => fs.rm(localRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(localRoot, 'a.php'), 'new');
  let failure;
  let cleanupFails;
  const workspace = new FtpWorkspace({ localRoot, remoteRoot: '/', extra: [], maxBytes: 1024, idleTimeoutMs: 0, password: 'p4ss' }, () => {
    let staged;
    return {
      async access() {}, async cd() {}, async close() {},
      async list() { return staged ? [{ name: staged, type: FileType.File, size: 0 }] : []; },
      async uploadFrom(_source, name) { staged = name; throw failure; },
      async remove() { if (cleanupFails) throw new Error('cleanup failed'); staged = null; }
    };
  });
  const logged = t.mock.method(console, 'error', () => {});
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ftp-workspace-test', version: '1.0.0' });
  await Promise.all([createServer(workspace).connect(far), client.connect(near)]);
  try {
    const raw = new Error('server said p4ss');
    for (const [error, stuck, lines] of [
      [raw, false, 1],
      [new UserError('Rename unconfirmed.', { cause: raw }), false, 1],
      // The staged file could not be removed either, as after a lost connection.
      [raw, true, 1],
      // A refusal with nothing behind it is told to the user and not logged.
      [new UserError('Refused.'), false, 0]
    ]) {
      failure = error;
      cleanupFails = stuck;
      for (const batch of [false, true]) {
        const preview = batch ? await workspace.previewUploadBatch(['a.php']) : await workspace.previewUpload('a.php');
        const name = batch ? 'remote_upload_batch' : 'remote_upload';
        const { uploadToken } = preview;
        logged.mock.resetCalls();
        const answer = await client.callTool({ name, arguments: batch ? { uploadToken } : { path: 'a.php', uploadToken } });
        assert.equal(answer.isError, true);
        assert.doesNotMatch(JSON.stringify(answer), /server said/);
        assert.deepEqual(logged.mock.calls.map(call => call.arguments), Array(lines).fill([`[ftp-workspace-mcp] ${name}: server said [redacted]`]));
      }
    }
  } finally {
    await client.close();
  }
});
