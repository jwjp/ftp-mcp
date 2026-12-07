// Checks the workspace against a real server running in this container.
// The remote root is a local directory here, so the checks read permission
// bits and leftover files from disk instead of trusting the server's listing.
//
// Usage: node verify.mjs <ftp|sftp> <port> <overwrite|refuse>
//   overwrite: the server renames over an existing file.
//   refuse:    the server rejects that rename (FTP only).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { loadConfig } from '../../src/config.js';
import { createTransport } from '../../src/transports.js';
import { FtpWorkspace } from '../../src/workspace.js';

const [protocol, port, scenario] = process.argv.slice(2);
const modeOf = async file => (await fs.stat(file)).mode & 0o777;
const read = file => fs.readFile(file, 'utf8');

async function open(replaceMode) {
  const base = `/home/fixture/${protocol}-${scenario}-${replaceMode}`;
  const remote = `${base}/site`;
  const local = `/tmp/local/${protocol}-${scenario}-${replaceMode}`;
  for (const directory of [base, local]) await fs.rm(directory, { recursive: true, force: true });
  await fs.mkdir(remote, { recursive: true });
  await fs.mkdir(local, { recursive: true });
  const config = loadConfig({
    REMOTE_PROTOCOL: protocol, REMOTE_HOST: '127.0.0.1', REMOTE_PORT: port,
    REMOTE_USER: 'fixture', REMOTE_PASSWORD: 'fixture-password',
    REMOTE_ROOT: remote, LOCAL_ROOT: local,
    REMOTE_FTP_REPLACE_MODE: replaceMode, REMOTE_ALLOW_DELETE: 'true',
    SFTP_HOST_KEY_SHA256: process.env.SFTP_HOST_KEY_SHA256
  });
  const workspace = new FtpWorkspace(config);
  return {
    workspace, remote, local, config,
    // The server acts as the fixture user, which must own what it changes.
    own: () => execFileSync('chown', ['-R', '-h', 'fixture:fixture', base]),
    async put(relative) {
      const preview = await workspace.previewUpload(relative);
      assert.ok(preview.uploadToken, `${relative} should differ from the remote file`);
      return workspace.upload(relative, preview.uploadToken);
    },
    async leftovers() {
      return (await fs.readdir(remote, { recursive: true })).filter(name => path.basename(name).startsWith('.mcp-'));
    }
  };
}

async function overwrite(replaceMode) {
  const { workspace, remote, local, config, own, put, leftovers } = await open(replaceMode);
  const directories = ['sp ace', '한글', '-dash'];
  await fs.writeFile(`${remote}/target.txt`, 'old');
  await fs.chmod(`${remote}/target.txt`, 0o600);
  await fs.writeFile(`${remote}/obsolete.txt`, 'remove me');
  for (const directory of directories) await fs.mkdir(`${remote}/${directory}`);
  await fs.symlink('/etc/hostname', `${remote}/link.txt`);
  await fs.symlink('/etc', `${remote}/linkdir`);
  own();

  // Over SFTP a staged file is private while it is uploaded and verified.
  if (protocol === 'sftp') {
    const transport = createTransport(config);
    await transport.access();
    await transport.cd(remote);
    await transport.uploadFrom(Readable.from([Buffer.from('staged')]), 'staged.tmp');
    assert.equal(await modeOf(`${remote}/staged.tmp`), 0o600);
    await transport.remove('staged.tmp');
    await transport.close();
  }

  // A replacement keeps the private file's permission bits.
  await fs.writeFile(`${local}/target.txt`, 'new content');
  const replaced = await put('target.txt');
  assert.equal(replaced.status, 'uploaded');
  assert.equal(replaced.warning, undefined);
  assert.equal(await read(`${remote}/target.txt`), 'new content');
  assert.equal(await modeOf(`${remote}/target.txt`), 0o600);

  // A new file is not left writable by other accounts on the server.
  await fs.mkdir(`${local}/new/deep`, { recursive: true });
  await fs.writeFile(`${local}/new/deep/fresh.txt`, 'fresh');
  const created = await put('new/deep/fresh.txt');
  assert.deepEqual(created.createdDirectories, ['new', 'new/deep']);
  assert.equal(await modeOf(`${remote}/new/deep/fresh.txt`), 0o644);

  // Names a server could misread as options, separators, or another encoding.
  for (const directory of directories) {
    const relative = `${directory}/fi le.txt`;
    await fs.mkdir(`${local}/${directory}`);
    for (const content of ['one', 'two!']) {
      await fs.writeFile(`${local}/${relative}`, content);
      assert.equal((await put(relative)).status, 'uploaded', relative);
      assert.equal(await read(`${remote}/${relative}`), content, relative);
    }
    assert.deepEqual((await workspace.list(directory)).entries.map(entry => entry.name), ['fi le.txt']);
  }

  // Symlinks are neither listed nor followed.
  const listed = (await workspace.list('')).entries.map(entry => entry.name);
  assert.deepEqual(listed.filter(name => name.startsWith('link')), []);
  await fs.writeFile(`${local}/link.txt`, 'overwrite attempt');
  for (const attempt of [
    () => workspace.download('link.txt'),
    () => workspace.list('linkdir'),
    () => workspace.download('linkdir/hostname'),
    () => workspace.previewUpload('link.txt')
  ]) {
    await assert.rejects(attempt(), /Remote symlink paths are not allowed/);
  }
  assert.equal(await fs.readlink(`${remote}/link.txt`), '/etc/hostname');

  const deletion = await workspace.previewDelete('obsolete.txt');
  assert.equal((await workspace.delete('obsolete.txt', deletion.deleteToken)).status, 'deleted');
  await assert.rejects(fs.stat(`${remote}/obsolete.txt`), { code: 'ENOENT' });

  assert.deepEqual(await leftovers(), []);
  await workspace.close();
}

async function refuse() {
  // The default mode reports the refusal and leaves the original in place.
  const direct = await open('direct');
  await fs.writeFile(`${direct.remote}/target.txt`, 'old');
  await fs.chmod(`${direct.remote}/target.txt`, 0o600);
  direct.own();
  await fs.writeFile(`${direct.local}/target.txt`, 'new content');
  await assert.rejects(direct.put('target.txt'), /The FTP server rejected the rename \(550\); target\.txt was not replaced\./);
  assert.equal(await read(`${direct.remote}/target.txt`), 'old');
  assert.equal(await modeOf(`${direct.remote}/target.txt`), 0o600);
  assert.deepEqual(await fs.readdir(direct.remote), ['target.txt']);
  await direct.workspace.close();

  // The backup mode is the way to replace a file on such a server.
  const backup = await open('backup');
  await fs.writeFile(`${backup.remote}/target.txt`, 'old');
  await fs.chmod(`${backup.remote}/target.txt`, 0o600);
  backup.own();
  await fs.writeFile(`${backup.local}/target.txt`, 'new content');
  const replaced = await backup.put('target.txt');
  assert.equal(replaced.status, 'uploaded');
  assert.equal(replaced.warning, undefined);
  assert.equal(await read(`${backup.remote}/target.txt`), 'new content');
  assert.equal(await modeOf(`${backup.remote}/target.txt`), 0o600);
  assert.deepEqual(await fs.readdir(backup.remote), ['target.txt']);
  await backup.workspace.close();
}

if (scenario === 'refuse') {
  await refuse();
  console.log(`${protocol}: a refused overwrite kept the original, and backup mode replaced it`);
} else {
  const modes = protocol === 'sftp' ? ['direct'] : ['direct', 'backup'];
  for (const replaceMode of modes) await overwrite(replaceMode);
  console.log(`${protocol} (${modes.join(', ')}): verified permissions, new files, unusual names, symlinks, and deletion`);
}
