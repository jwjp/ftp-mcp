// Checks the workspace against a real server running in this container.
// The remote root is a local directory here, so the checks read permission
// bits and leftover files from disk instead of trusting the server's listing.
//
// Usage: node verify.mjs <ftp|sftp> <port> <overwrite|refuse> [new file mode]
//   overwrite: the server renames over an existing file.
//   refuse:    the server rejects that rename (FTP only), so a replacement
//              moves the original aside first.
//   new file mode: what the server's umask gives a new file, in octal
//              (default 644).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { loadConfig } from '../../src/config.js';
import { createTransport } from '../../src/transports.js';
import { FtpWorkspace } from '../../src/workspace.js';

const [protocol, port, scenario, newFileMode = '644'] = process.argv.slice(2);
const modeOf = async file => (await fs.stat(file)).mode & 0o777;
const read = file => fs.readFile(file, 'utf8');

async function open() {
  const base = `/home/fixture/${protocol}-${scenario}`;
  const remote = `${base}/site`;
  const local = `/tmp/local/${protocol}-${scenario}`;
  for (const directory of [base, local]) await fs.rm(directory, { recursive: true, force: true });
  await fs.mkdir(remote, { recursive: true });
  await fs.mkdir(local, { recursive: true });
  const config = loadConfig({
    REMOTE_PROTOCOL: protocol, REMOTE_HOST: '127.0.0.1', REMOTE_PORT: port,
    REMOTE_USER: 'fixture', REMOTE_PASSWORD: 'fixture-password',
    REMOTE_ROOT: remote, LOCAL_ROOT: local,
    REMOTE_ALLOW_DELETE: 'true',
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

async function verify() {
  const { workspace, remote, local, config, own, put, leftovers } = await open();
  const directories = ['sp ace', '한글', '-dash'];
  await fs.writeFile(`${remote}/target.txt`, 'old');
  await fs.chmod(`${remote}/target.txt`, 0o600);
  await fs.writeFile(`${remote}/obsolete.txt`, 'remove me');
  for (const directory of directories) await fs.mkdir(`${remote}/${directory}`);
  await fs.symlink('/etc/hostname', `${remote}/link.txt`);
  await fs.symlink('/etc', `${remote}/linkdir`);
  own();

  const transport = createTransport(config);
  await transport.access();
  await transport.cd(remote);
  await transport.uploadFrom(Readable.from([Buffer.from('staged')]), 'staged.tmp');
  if (protocol === 'sftp') {
    // Over SFTP a staged file is private while it is uploaded and verified.
    assert.equal(await modeOf(`${remote}/staged.tmp`), 0o600);
  } else {
    // The server is set up for this scenario: it answers a plain rename over
    // an existing file as the scenario says.
    await transport.uploadFrom(Readable.from([Buffer.from('existing')]), 'existing.tmp');
    const rename = transport.client.rename('staged.tmp', 'existing.tmp');
    if (scenario === 'refuse') {
      await assert.rejects(rename, { code: 550 });
      await transport.remove('existing.tmp');
    } else {
      await rename;
      await fs.rename(`${remote}/existing.tmp`, `${remote}/staged.tmp`);
    }
  }
  await transport.remove('staged.tmp');
  await transport.close();

  // A replacement keeps the private file's permission bits.
  await fs.writeFile(`${local}/target.txt`, 'new content');
  const replaced = await put('target.txt');
  assert.equal(replaced.status, 'uploaded');
  assert.equal(replaced.warning, undefined);
  assert.equal(await read(`${remote}/target.txt`), 'new content');
  assert.equal(await modeOf(`${remote}/target.txt`), 0o600);

  // Another writer changes the target after the preview without changing its
  // size. The upload must detect the new content before replacing the target.
  await fs.writeFile(`${local}/target.txt`, 'local edit?');
  const stale = await workspace.previewUpload('target.txt');
  await fs.writeFile(`${remote}/target.txt`, 'other data!');
  await assert.rejects(
    workspace.upload('target.txt', stale.uploadToken),
    /Remote file changed during upload/
  );
  assert.equal(await read(`${remote}/target.txt`), 'other data!');
  assert.deepEqual(await leftovers(), []);
  assert.equal((await put('target.txt')).status, 'uploaded');
  assert.equal(await read(`${remote}/target.txt`), 'local edit?');
  assert.equal(await modeOf(`${remote}/target.txt`), 0o600);

  // A new file gets the mode the server's umask allows, as it would from
  // any other client, and not the private mode it was staged with.
  await fs.mkdir(`${local}/new/deep`, { recursive: true });
  await fs.writeFile(`${local}/new/deep/fresh.txt`, 'fresh');
  const created = await put('new/deep/fresh.txt');
  assert.deepEqual(created.createdDirectories, ['new', 'new/deep']);
  assert.equal((await modeOf(`${remote}/new/deep/fresh.txt`)).toString(8), newFileMode);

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
    // remote_read gives the remote text and leaves the local copy as it is.
    await fs.writeFile(`${local}/${relative}`, 'local only');
    assert.equal((await workspace.read(relative)).text, 'two!', relative);
    assert.equal(await read(`${local}/${relative}`), 'local only', relative);
  }

  // Symlinks are neither listed nor followed.
  const listed = (await workspace.list('')).entries.map(entry => entry.name);
  assert.deepEqual(listed.filter(name => name.startsWith('link')), []);
  await fs.writeFile(`${local}/link.txt`, 'overwrite attempt');
  for (const attempt of [
    () => workspace.download('link.txt'),
    () => workspace.list('linkdir'),
    () => workspace.download('linkdir/hostname'),
    () => workspace.read('link.txt'),
    () => workspace.read('linkdir/hostname'),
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

await verify();
console.log(`${protocol} (${scenario}, new files ${newFileMode}): verified permissions, replacements, new files, unusual names, symlinks, and deletion`);
