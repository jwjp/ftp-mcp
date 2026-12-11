import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { FileType } from 'basic-ftp';
import { loadConfig } from '../src/config.js';
import { UserError } from '../src/paths.js';
import { SftpTransport } from '../src/transports.js';
import { FtpWorkspace } from '../src/workspace.js';

const hostKey = Buffer.from('test SSH host key');
const fingerprint = createHash('sha256').update(hostKey).digest('base64').replace(/=+$/u, '');

test('SFTP configuration selects port 22 and validates a pinned host key', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-sftp-'));
  t.after(() => fs.rm(local, { recursive: true, force: true }));
  const env = {
    REMOTE_PROTOCOL: 'sftp', REMOTE_HOST: 'example.com', REMOTE_USER: 'u',
    REMOTE_PASSWORD: 'p', REMOTE_ROOT: '/project', LOCAL_ROOT: local,
    SFTP_HOST_KEY_SHA256: `SHA256:${fingerprint}`
  };
  const config = loadConfig(env);
  assert.equal(config.port, 22);
  assert.equal(config.protocol, 'sftp');
  assert.equal(config.sftpHostKeySha256, fingerprint);
  assert.equal(config.sftpTimeoutMs, 30_000);
  assert.equal(loadConfig({ ...env, SFTP_TIMEOUT_MS: '1500' }).sftpTimeoutMs, 1500);
  for (const timeout of ['0', '-1', '1.5', '2147483648', 'invalid']) {
    assert.throws(() => loadConfig({ ...env, SFTP_TIMEOUT_MS: timeout }), /SFTP_TIMEOUT_MS/);
  }
  assert.throws(() => loadConfig({ ...env, SFTP_HOST_KEY_SHA256: 'SHA256:short' }), /SFTP_HOST_KEY_SHA256 must be/);
  // Unset or blank falls back to the user's known_hosts; see known-hosts.test.js.
  assert.equal(loadConfig({ ...env, SFTP_HOST_KEY_SHA256: '' }, { home: local }).sftpHostKeySha256, null);
  assert.throws(() => loadConfig({ ...env, REMOTE_PASSWORD: '' }), /REMOTE_PASSWORD|PRIVATE_KEY/i);
  const keyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-key-'));
  t.after(() => fs.rm(keyDir, { recursive: true, force: true }));
  const key = path.join(keyDir, 'id_ed25519');
  await fs.writeFile(key, 'private key fixture');
  assert.equal(loadConfig({ ...env, REMOTE_PASSWORD: '', SFTP_PRIVATE_KEY_FILE: key }).sftpPrivateKeyFile, await fs.realpath(key));
  await fs.copyFile(key, path.join(local, 'id_ed25519'));
  assert.throws(() => loadConfig({ ...env, SFTP_PRIVATE_KEY_FILE: path.join(local, 'id_ed25519') }), /outside LOCAL_ROOT/);
});

test('SFTP rename timeout closes the connection and reports the uncertain result', async () => {
  let destroyed = 0;
  const transport = new SftpTransport({ sftpTimeoutMs: 25 }, {
    client: { destroy() { destroyed++; } },
    async exists() { return 'd'; },
    posixRename() { return new Promise(() => {}); },
    list() { assert.fail('a timed-out connection must not be reused'); },
    end() { assert.fail('a timed-out connection has already been destroyed'); }
  });
  await transport.cd('/project');
  await assert.rejects(transport.rename('stage', 'target', true), /SFTP rename timed out.*Inspect target.*may have completed/);
  await assert.rejects(transport.list('.'), /SFTP rename timed out/);
  await transport.close();
  assert.equal(destroyed, 1);
});

test('SFTP connection loss during rename reports the uncertain target', async () => {
  const lost = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
  let failure = lost;
  const transport = new SftpTransport({}, {
    async exists() { return 'd'; },
    async posixRename() { throw failure; }
  });
  await transport.cd('/project');
  await assert.rejects(transport.rename('stage', 'target', true), error => {
    assert.match(error.message, /SFTP rename could not be confirmed; inspect target before retrying/);
    assert.equal(error.cause, lost);
    return true;
  });
  failure = Object.assign(new Error('server refused the rename'), { code: 4 });
  await assert.rejects(transport.rename('stage', 'target', true), error => error === failure);
});

// Writes chunks to a get() target with a pause before each, as a slow server would.
function trickle(target, chunks, pauseMs) {
  return new Promise((resolve, reject) => {
    target.once('error', reject);
    (async () => {
      for (const chunk of chunks) {
        await sleep(pauseMs);
        if (target.destroyed) return;
        target.write(chunk);
      }
      target.end();
      resolve();
    })();
  });
}

function collector() {
  const chunks = [];
  const sink = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
  return { sink, data: () => Buffer.concat(chunks) };
}

test('SFTP transfers time out on inactivity, not on total duration', async t => {
  const clock = t.mock.timers;
  clock.enable({ apis: ['setTimeout'] });
  let destroyed = 0;
  const stored = new Map();
  const chunks = Array.from({ length: 6 }, (_, i) => Buffer.alloc(10, i));
  function* pacedChunks() {
    for (const chunk of chunks) {
      clock.tick(25);
      yield chunk;
    }
  }
  const transport = new SftpTransport({ sftpTimeoutMs: 60 }, {
    client: { destroy() { destroyed++; } },
    async exists() { return 'd'; },
    async get(_remote, target) {
      for (const chunk of pacedChunks()) target.write(chunk);
      target.end();
    },
    sftp: rawFiles(),
    async put(source, remote, options) {
      // The file is already open, so ssh2 does not set a mode of its own.
      assert.deepEqual(Object.keys(options.writeStreamOptions), ['handle']);
      stored.set(remote, Buffer.concat(await source.toArray()));
    }
  });
  await transport.cd('/project');
  // Each transfer advances 150 ms with progress every 25 ms.
  const { sink, data } = collector();
  await transport.downloadTo(sink, 'slow.bin');
  assert.deepEqual(data(), Buffer.concat(chunks));
  await transport.uploadFrom(Readable.from(pacedChunks()), 'up.bin');
  assert.deepEqual(stored.get('/project/up.bin'), Buffer.concat(chunks));
  assert.equal(destroyed, 0);

  for (const stalled of [
    { get() { return new Promise(() => {}); } },
    { sftp: rawFiles(), put() { return new Promise(() => {}); } }
  ]) {
    let closed = 0;
    const stuck = new SftpTransport({ sftpTimeoutMs: 60 }, {
      client: { destroy() { closed++; } },
      async exists() { return 'd'; },
      ...stalled
    });
    await stuck.cd('/project');
    const transfer = stalled.get ? stuck.downloadTo(collector().sink, 'x') : stuck.uploadFrom(Readable.from([Buffer.from('x')]), 'x');
    const rejection = assert.rejects(transfer, /SFTP (download|upload) timed out after 60 ms without progress/);
    clock.tick(60);
    await rejection;
    assert.equal(closed, 1);
  }
});

test('SFTP download reports the sink error, such as the byte limit', async () => {
  const transport = new SftpTransport({}, {
    async exists() { return 'd'; },
    get(remote, target) { return trickle(target, [Buffer.alloc(8), Buffer.alloc(8)], 1); }
  });
  await transport.cd('/project');
  let bytes = 0;
  const limited = new Writable({
    write(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > 10 ? new UserError('Remote file exceeds REMOTE_MAX_FILE_BYTES.') : null);
    }
  });
  await assert.rejects(transport.downloadTo(limited, 'big.bin'), error => error instanceof UserError && /REMOTE_MAX_FILE_BYTES/.test(error.message));
});

// The raw SFTP requests an upload makes before it hands the open file to
// put(). A new file gets what it asked for, less the server's umask.
function rawFiles(modes = new Map(), umask = 0o022) {
  const paths = new Map();
  return {
    opened: [],
    closed: [],
    path: handle => paths.get(handle),
    open(remote, flags, mode, callback) {
      const handle = Buffer.from(remote);
      paths.set(handle, remote);
      this.opened.push([flags, mode]);
      modes.set(remote, mode & ~umask);
      callback(null, handle);
    },
    close(handle, callback) { this.closed.push(paths.get(handle)); callback(); },
    fstat(handle, callback) { callback(null, { mode: 0o100000 | modes.get(paths.get(handle)) }); },
    fchmod(handle, mode, callback) { modes.set(paths.get(handle), mode); callback(); },
    stat(remote, callback) { callback(null, { mode: 0o100000 | modes.get(remote) }); },
    chmod(remote, mode, callback) { modes.set(remote, mode); callback(); }
  };
}

test('SFTP transport verifies host key and supports single-file workflow', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-sftp-'));
  t.after(() => fs.rm(local, { recursive: true, force: true }));
  const files = new Map([['/project/src/a.php', Buffer.from('old')]]);
  const noDelay = [];
  let connects = 0;
  const fake = {
    client: { setNoDelay(value) { noDelay.push(value); } },
    async connect(options) {
      // The socket exists only once the connection does.
      assert.equal(noDelay.length, connects++);
      assert.equal(options.hostVerifier(hostKey), true);
      assert.equal(options.hostVerifier(Buffer.from('wrong key')), false);
      assert.equal(options.password, 'p');
    },
    async exists(remote) { return remote === '/project' ? 'd' : false; },
    async cwd() { return '/project'; },
    async list(dir) {
      listings.push(dir);
      return this.entries(dir);
    },
    async entries(dir) {
      const prefix =`${dir.replace(/\/$/u, '')}/`;
      const names = new Map();
      for (const [name, data] of files) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const first = rest.split('/')[0];
        names.set(first, { name: first, type: rest.includes('/') ? 'd' : '-', size: rest.includes('/') ? 0 : data.length, modifyTime: Date.now() });
      }
      return dir === '/project' ? [...names.values(), { name: 'link', type: 'l', size: 0 }] : [...names.values()];
    },
    async get(remote, target) { target.end(files.get(remote)); await once(target, 'finish'); },
    get sftp() { return raw; },
    async put(source, remote, options) {
      assert.equal(raw.path(options.writeStreamOptions.handle), remote);
      files.set(remote, Buffer.concat(await source.toArray()));
    },
    async posixRename(from, to) { files.set(to, files.get(from)); files.delete(from); modes.set(to, modes.get(from)); },
    async rename(from, to) { files.set(to, files.get(from)); files.delete(from); modes.set(to, modes.get(from)); },
    async delete(remote) { files.delete(remote); },
    async stat(remote) { return { mode: 0o100000 | (modes.get(remote) ?? 0o644) }; },
    async chmod(remote, mode) { chmods.push([remote.replace(/\.mcp-upload-[^/]+$/u, 'stage'), mode]); modes.set(remote, mode); },
    async end() {}
  };
  const modes = new Map([['/project/src/a.php', 0o600]]);
  const chmods = [];
  // The server's umask is 002, so it creates files group-writable.
  const raw = rawFiles(modes, 0o002);
  // One path, as a listing of its directory would show it.
  raw.lstat = (remote, callback) => {
    fake.entries(path.posix.dirname(remote)).then(items => {
      const item = items.find(entry => entry.name === path.posix.basename(remote));
      if (!item) return callback(Object.assign(new Error('No such file'), { code: 2 }));
      callback(null, { size: item.size, mtime: 1_700_000_000, isDirectory: () => item.type === 'd', isFile: () => item.type === '-' });
    });
  };
  const listings = [];
  const config = { protocol: 'sftp', host: 'example.com', port: 22, user: 'u', password: 'p', remoteRoot: '/project', localRoot: local, extra: [], maxBytes: 1024, sftpHostKeySha256: fingerprint };
  const workspace = new FtpWorkspace(config, () => new SftpTransport(config, fake));
  assert.deepEqual((await workspace.list()).entries.map(item => item.name), ['src']);
  // Small writes are sent at once instead of waiting for an acknowledgment.
  assert.deepEqual(noDelay, [true]);
  await assert.rejects(workspace.download('link'), /symlink/i);
  assert.equal((await workspace.download('src/a.php')).status, 'downloaded');
  // A file is asked about by its own path. Only remote_list listed a directory.
  assert.deepEqual(listings, ['/project']);
  await fs.writeFile(path.join(local, 'src', 'a.php'), 'new');
  const rename = fake.posixRename;
  fake.posixRename = async () => { throw new Error('Server does not support this extended request'); };
  const unsupported = await workspace.previewUpload('src/a.php');
  await assert.rejects(workspace.upload('src/a.php', unsupported.uploadToken), /posix-rename@openssh\.com/);
  assert.deepEqual([...files.keys()], ['/project/src/a.php']);
  assert.equal(files.get('/project/src/a.php').toString(), 'old');
  fake.posixRename = rename;
  const preview = await workspace.previewUpload('src/a.php');
  assert.ok(preview.uploadToken);
  assert.equal((await workspace.upload('src/a.php', preview.uploadToken)).status, 'uploaded');
  assert.equal(files.get('/project/src/a.php').toString(), 'new');
  // The staged file is created private, so the private target's permissions
  // need no change, and no other account could read the staged content.
  assert.deepEqual(chmods, []);
  assert.equal(modes.get('/project/src/a.php'), 0o600);
  // A new file gets the mode the server's umask first gave it.
  await fs.writeFile(path.join(local, 'src', 'b.php'), 'fresh');
  const fresh = await workspace.previewUpload('src/b.php');
  const created = await workspace.upload('src/b.php', fresh.uploadToken);
  assert.equal(created.warning, undefined);
  assert.deepEqual(chmods, [['/project/src/stage', 0o664]]);
  assert.equal(modes.get('/project/src/b.php'), 0o664);
  assert.deepEqual(raw.opened.at(-1), ['wx', 0o666]);
  // A replacement of a public file gets that file's permissions back.
  await fs.writeFile(path.join(local, 'src', 'b.php'), 'fresh again');
  const again = await workspace.previewUpload('src/b.php');
  await workspace.upload('src/b.php', again.uploadToken);
  assert.deepEqual(chmods.at(-1), ['/project/src/stage', 0o664]);
  assert.equal(modes.get('/project/src/b.php'), 0o664);
  // A server that refuses the change leaves the new file private and says so.
  fake.chmod = async () => { throw new Error('permission denied'); };
  await fs.writeFile(path.join(local, 'src', 'c.php'), 'private by refusal');
  const refused = await workspace.previewUpload('src/c.php');
  const kept = await workspace.upload('src/c.php', refused.uploadToken);
  assert.equal(kept.status, 'uploaded');
  assert.match(kept.warning, /refused to set the new file's permissions \(664\); check src\/c\.php/);
  assert.equal(modes.get('/project/src/c.php'), 0o600);
  // A server that cannot make the open file private keeps its own mode for
  // it, which is also where a new file should end up.
  raw.fchmod = raw.chmod = (_file, _mode, callback) => callback(new Error('unsupported'));
  await fs.writeFile(path.join(local, 'src', 'd.php'), 'never private');
  const open = await workspace.previewUpload('src/d.php');
  assert.equal((await workspace.upload('src/d.php', open.uploadToken)).warning, undefined);
  assert.equal(modes.get('/project/src/d.php'), 0o664);
  // Replacing a file that is as open already exposes nothing new.
  await fs.writeFile(path.join(local, 'src', 'd.php'), 'as open as before');
  const same = await workspace.previewUpload('src/d.php');
  assert.equal((await workspace.upload('src/d.php', same.uploadToken)).warning, undefined);
  assert.equal(files.get('/project/src/d.php').toString(), 'as open as before');
  // A private file is not replaced through a staged file others can read,
  // whether the server refuses the change, ignores it, or hides the result.
  // Nothing is sent, the file is closed, and no staged file stays behind.
  const { fstat, stat } = raw;
  const put = fake.put;
  fake.put = async () => assert.fail('content was sent');
  const hidden = (remote, callback) => /mcp-upload/u.test(remote) ? callback(new Error('unsupported')) : stat(remote, callback);
  await fs.writeFile(path.join(local, 'src', 'a.php'), 'private content');
  for (const [mode, replies] of [
    [0o600, {}],
    [0o640, {}],
    [0o600, { fchmod: (_file, _mode, callback) => callback() }],
    [0o600, { fstat: (_handle, callback) => callback(new Error('unsupported')), stat: hidden }]
  ]) {
    Object.assign(raw, { fstat, stat }, replies);
    modes.set('/project/src/a.php', mode);
    const closed = raw.closed.length;
    const exposed = await workspace.previewUpload('src/a.php');
    await assert.rejects(workspace.upload('src/a.php', exposed.uploadToken), error => error instanceof UserError
      && error.message.includes(`(${mode.toString(8)})`) && /before sending any content.*src\/a\.php/u.test(error.message));
    assert.equal(raw.closed.length, closed + 1);
    assert.equal(files.get('/project/src/a.php').toString(), 'new');
    assert.deepEqual([...files.keys()].filter(name => name.includes('.mcp-')), []);
  }
  // A server that reports no permissions at all has none to protect.
  fake.put = put;
  raw.fstat = raw.stat = (_file, callback) => callback(null, {});
  fake.stat = async () => ({});
  const unreported = await workspace.previewUpload('src/a.php');
  assert.equal((await workspace.upload('src/a.php', unreported.uploadToken)).status, 'uploaded');
  assert.equal(files.get('/project/src/a.php').toString(), 'private content');
});

test('SFTP transport reads a private key file without exposing it in results', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-mcp-key-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'id_ed25519');
  await fs.writeFile(key, 'test private key');
  const transport = new SftpTransport({
    host: 'example.com', port: 22, user: 'u', password: null,
    sftpPrivateKeyFile: key, sftpPassphrase: 'passphrase', sftpHostKeySha256: fingerprint
  }, {
    client: { setNoDelay() {} },
    async connect(options) {
      assert.equal(options.privateKey.toString(), 'test private key');
      assert.equal(options.passphrase, 'passphrase');
      assert.equal(options.password, undefined);
    },
    async end() {}
  });
  await transport.access();
  await transport.close();
});

test('SFTP looks one path up without listing its directory', async () => {
  const answers = new Map([
    ['/project/a.php', { size: 12, mtime: 1_700_000_000, isDirectory: () => false, isFile: () => true }],
    ['/project/src', { size: 4096, mtime: 1_700_000_000, isDirectory: () => true, isFile: () => false }],
    ['/project/link', { size: 9, mtime: 1_700_000_000, isDirectory: () => false, isFile: () => false }]
  ]);
  const transport = new SftpTransport({}, {
    async exists() { return 'd'; },
    async list(target) {
      listed.push(target);
      if (target === '/project/locked') throw Object.assign(new Error('Permission denied'), { code: 3 });
      return [{ name: 'b.php', type: '-', size: 7 }];
    },
    sftp: {
      lstat(target, callback) {
        if (target === '/project/locked/a.php') return callback(Object.assign(new Error('Permission denied'), { code: 3 }));
        if (target.startsWith('/project/vague/')) return callback(Object.assign(new Error('Failure'), { code: 4 }));
        if (!answers.has(target)) return callback(Object.assign(new Error('No such file'), { code: 2 }));
        callback(null, answers.get(target));
      }
    }
  });
  const listed = [];
  await transport.cd('/project');
  assert.deepEqual(await transport.lookup('a.php'), { name: 'a.php', type: FileType.File, size: 12, modifiedAt: new Date(1_700_000_000_000) });
  assert.equal((await transport.lookup('src')).type, FileType.Directory);
  // The link itself, so the workspace can refuse it as it does in a listing.
  assert.equal((await transport.lookup('link')).type, FileType.SymbolicLink);
  assert.equal(await transport.lookup('missing.php'), null);
  assert.deepEqual(listed, []);
  // A server that answers a missing name with a general failure: the
  // listing says whether the name is there.
  assert.equal(await transport.lookup('vague/missing.php'), null);
  assert.equal((await transport.lookup('vague/b.php')).size, 7);
  // A real refusal is not "nothing has that name"; the listing repeats it.
  await assert.rejects(transport.lookup('locked/a.php'), /Permission denied/);
  assert.deepEqual(listed, ['/project/vague', '/project/vague', '/project/locked']);
});

test('SFTP directory creation fails on an existing directory and removal is not recursive', async () => {
  const dirs = new Set(['/project']);
  const calls = [];
  const transport = new SftpTransport({}, {
    async exists(target) { return dirs.has(target) ? 'd' : false; },
    sftp: {
      mkdir(target, callback) {
        calls.push(['mkdir', target]);
        if (dirs.has(target)) return callback(new Error('Failure'));
        dirs.add(target);
        callback();
      }
    },
    async rmdir(target, recursive) { calls.push(['rmdir', target, recursive]); dirs.delete(target); }
  });
  await transport.cd('/project');
  await transport.mkdir('a');
  await assert.rejects(transport.mkdir('a'), /Failure/);
  await transport.rmdir('a');
  assert.deepEqual(calls, [['mkdir', '/project/a'], ['mkdir', '/project/a'], ['rmdir', '/project/a', false]]);
});

test('SFTP host key and login failures say what to check', async () => {
  const failing = error => new SftpTransport({ host: 'example.com', sftpHostKeySha256: fingerprint }, { async connect() { throw error; } });
  await assert.rejects(failing(new Error('getConnection: Host denied (verification failed)')).access(), {
    message: /host key does not match SFTP_HOST_KEY_SHA256/
  });
  await assert.rejects(failing(Object.assign(new Error('getConnection: All configured authentication methods failed'), { level: 'client-authentication' })).access(), {
    message: /^SFTP login failed\. Check REMOTE_USER/
  });
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  await assert.rejects(failing(refused).access(), error => error === refused);
});
