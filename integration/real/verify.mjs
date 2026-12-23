// Checks the workspace against a real server running in this container.
// The remote root is a local directory here, so the checks read permission
// bits and leftover files from disk instead of trusting the server's listing.
//
// Usage: node verify.mjs <ftp|sftp> <port> <overwrite|refuse|fixed> [new file mode]
//   overwrite: the server renames over an existing file.
//   refuse:    the server rejects that rename (FTP only), so a replacement
//              moves the original aside first.
//   fixed:     the server refuses every permission change.
//   new file mode: what the server's umask gives a new file, in octal
//              (default 644).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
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

async function verifyInterruptedUpload({ workspace, remote, local, config, own, put, leftovers }) {
  const name = 'interrupted.txt';
  const original = 'keep original';
  const replacement = Buffer.alloc(1024 * 1024, 65);
  await fs.writeFile(`${remote}/${name}`, original);
  await fs.writeFile(`${local}/${name}`, replacement);
  own();

  let interrupted = false;
  const faulted = new FtpWorkspace(config, () => {
    const client = createTransport(config);
    const upload = client.uploadFrom.bind(client);
    client.uploadFrom = async (source, staged) => {
      // Keep the transfer in progress long enough to close its real network
      // connection after the server has written the first chunk.
      const paced = new Transform({
        transform(chunk, _encoding, callback) {
          setTimeout(() => callback(null, chunk), 25);
        }
      });
      const transfer = upload(source.pipe(paced), staged).then(
        () => ({ error: null }), error => ({ error })
      );
      try {
        let written = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          const stat = await fs.stat(`${remote}/${staged}`).catch(error => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (stat?.size > 0) { written = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(written, true, 'the server must receive a partial staged upload');
        interrupted = true;
        if (config.protocol === 'sftp') client.client.client.destroy();
        else client.client.close();
        const { error } = await transfer;
        if (error) throw error;
        assert.fail('an interrupted transfer must not succeed');
      } finally {
        paced.destroy();
      }
    };
    return client;
  });

  try {
    const preview = await faulted.previewUpload(name);
    await assert.rejects(faulted.upload(name, preview.uploadToken), /Temporary remote file may remain/);
  } finally {
    await faulted.close();
  }
  assert.equal(interrupted, true);
  assert.equal(await read(`${remote}/${name}`), original);
  const remains = await leftovers();
  assert.equal(remains.length, 1, 'an interrupted upload should leave one staged file');
  assert.deepEqual((await workspace.list('')).leftovers ?? [], remains);
  const cleanup = await workspace.previewRecovery('remove', remains[0]);
  assert.equal((await workspace.recover('remove', remains[0], undefined, cleanup.recoveryToken)).status, 'removed');
  assert.deepEqual(await leftovers(), []);

  assert.equal((await put(name)).status, 'uploaded');
  assert.deepEqual(await fs.readFile(`${remote}/${name}`), replacement);
  await fs.rm(`${remote}/${name}`);
  await fs.rm(`${local}/${name}`);
}

async function verifyInterruptedDownload({ workspace, remote, local, config, own }) {
  const name = 'download-interrupted.bin';
  const original = 'keep local';
  const replacement = Buffer.alloc(8 * 1024 * 1024, 66);
  const expectedLocalSha256 = createHash('sha256').update(original).digest('hex');
  await fs.writeFile(`${remote}/${name}`, replacement);
  await fs.writeFile(`${local}/${name}`, original);
  own();

  let interrupted = false;
  const faulted = new FtpWorkspace(config, () => {
    const client = createTransport(config);
    const download = client.downloadTo.bind(client);
    client.downloadTo = (target, relative) => {
      // The workspace's sink calls back only after it writes a chunk to the
      // local temporary file. Close the real connection at that point.
      const write = target._write.bind(target);
      target._write = (chunk, encoding, callback) => write(chunk, encoding, error => {
        if (!error && !interrupted) {
          interrupted = true;
          if (config.protocol === 'sftp') client.client.client.destroy();
          else client.client.close();
        }
        callback(error);
      });
      return download(target, relative);
    };
    return client;
  });

  try {
    await assert.rejects(faulted.download(name, expectedLocalSha256));
  } finally {
    await faulted.close();
  }
  assert.equal(interrupted, true, 'the connection must close after a downloaded chunk');
  assert.equal(await read(`${local}/${name}`), original);
  assert.deepEqual((await fs.readdir(local)).filter(file => file.startsWith('.mcp-download-')), []);

  assert.equal((await workspace.download(name, expectedLocalSha256)).status, 'downloaded');
  assert.deepEqual(await fs.readFile(`${local}/${name}`), replacement);
  await fs.rm(`${remote}/${name}`);
  await fs.rm(`${local}/${name}`);
}

async function verifyUncertainRename({ workspace, remote, local, config, own, leftovers }) {
  const name = 'uncertain.txt';
  await fs.writeFile(`${remote}/${name}`, 'old version');
  await fs.writeFile(`${local}/${name}`, 'new version');
  own();

  const faulted = new FtpWorkspace(config, () => {
    const client = createTransport(config);
    // Let the real server commit the rename, then simulate its success reply
    // being lost at the client boundary and close the connection.
    const lostReply = () => Object.assign(new Error('rename reply lost'), { code: 'ECONNRESET' });
    if (config.protocol === 'sftp') {
      const rename = client.client.posixRename.bind(client.client);
      client.client.posixRename = async (from, to) => {
        await rename(from, to);
        client.client.client.destroy();
        throw lostReply();
      };
    } else {
      const send = client.client.send.bind(client.client);
      client.client.send = async command => {
        const reply = await send(command);
        if (command === `RNTO ${name}`) {
          client.client.close();
          throw lostReply();
        }
        return reply;
      };
      // A server that refuses RNTO over an existing target uses a backup,
      // then this second rename. Lose the reply after that rename instead.
      const rename = client.client.rename.bind(client.client);
      client.client.rename = async (from, to) => {
        const reply = await rename(from, to);
        if (to === name && path.posix.basename(from).startsWith('.mcp-upload-')) {
          client.client.close();
          throw lostReply();
        }
        return reply;
      };
    }
    return client;
  });

  try {
    const preview = await faulted.previewUpload(name);
    await assert.rejects(faulted.upload(name, preview.uploadToken), /inspect uncertain\.txt.*before retrying/i);
  } finally {
    await faulted.close();
  }
  // The server did complete the rename. The error must tell the caller to
  // inspect the target, rather than send the old token again.
  assert.equal(await read(`${remote}/${name}`), 'new version');
  assert.equal((await workspace.previewUpload(name)).changed, false);
  const remains = await leftovers();
  assert.deepEqual((await workspace.list('')).leftovers ?? [], remains);
  for (const file of remains.filter(file => file.startsWith('.mcp-backup-'))) {
    await assert.rejects(workspace.previewRecovery('restore', file, name), /already exists/);
    assert.equal(await read(`${remote}/${file}`), 'old version');
  }
  for (const file of remains) await fs.rm(`${remote}/${file}`);
  await fs.rm(`${remote}/${name}`);
  await fs.rm(`${local}/${name}`);
}

// Someone else edits a file between the download and the upload preview.
async function verifyRemoteChange({ workspace, remote, local, own }) {
  await fs.writeFile(`${remote}/shared.txt`, 'one\ntwo\n');
  await fs.writeFile(`${remote}/other.txt`, 'other');
  await fs.writeFile(`${local}/other.txt`, 'mine');
  own();
  const batch = await workspace.downloadBatch(['shared.txt', 'other.txt']);
  assert.deepEqual(batch.files.map(file => file.status), ['downloaded', 'localDiffers']);
  assert.equal(await read(`${local}/other.txt`), 'mine');
  await fs.writeFile(`${local}/shared.txt`, 'one\n2\n');
  const preview = () => workspace.previewUpload('shared.txt', undefined, { diff: true });
  const mine = await preview();
  assert.equal(mine.remoteChangedSinceSync, false);
  assert.match(mine.diff, /\n one\n-two\n\+2\n$/);
  await fs.writeFile(`${remote}/shared.txt`, 'ONE\ntwo\n');
  own();
  const theirs = await preview();
  assert.equal(theirs.remoteChangedSinceSync, true);
  assert.match(theirs.diff, /\n-ONE\n/);
  await workspace.upload('shared.txt', theirs.uploadToken);
  await fs.writeFile(`${local}/shared.txt`, 'three\n');
  assert.equal((await preview()).remoteChangedSinceSync, false);
}

// The connection ends after the server deleted a file but before the reply.
async function verifyUncertainDelete({ remote, config, own }) {
  await fs.writeFile(`${remote}/gone.txt`, 'gone');
  own();
  const faulted = new FtpWorkspace(config, () => {
    const client = createTransport(config);
    const remove = client.remove.bind(client);
    client.remove = async name => {
      await remove(name);
      if (config.protocol === 'sftp') client.client.client.destroy();
      else client.client.close();
      throw Object.assign(new Error('Connection lost.'), { code: 'ECONNRESET' });
    };
    return client;
  });
  try {
    const { deleteToken } = await faulted.previewDelete('gone.txt');
    await assert.rejects(faulted.delete('gone.txt', deleteToken), /could not be confirmed.*gone\.txt/);
  } finally {
    await faulted.close();
  }
  await assert.rejects(fs.stat(`${remote}/gone.txt`), { code: 'ENOENT' });
}

async function verifyRecovery({ workspace, remote, own, leftovers }) {
  const backup = '.mcp-backup-11111111-2222-3333-4444-555555555555.tmp';
  const stage = '.mcp-upload-11111111-2222-3333-4444-555555555555.tmp';
  await fs.writeFile(`${remote}/${backup}`, 'previous version');
  await fs.writeFile(`${remote}/${stage}`, 'partial version');
  own();
  assert.deepEqual((await workspace.list('')).leftovers, [backup, stage]);
  const restore = await workspace.previewRecovery('restore', backup, 'recovered.txt');
  assert.equal((await workspace.recover('restore', backup, 'recovered.txt', restore.recoveryToken)).status, 'restored');
  assert.equal(await read(`${remote}/recovered.txt`), 'previous version');
  const cleanup = await workspace.previewRecovery('remove', stage);
  assert.equal((await workspace.recover('remove', stage, undefined, cleanup.recoveryToken)).status, 'removed');
  assert.deepEqual(await leftovers(), []);

  // The server may not change a directory without write permission. It says
  // so, and that is not an unknown result.
  const locked = `${remote}/locked`;
  await fs.mkdir(locked);
  for (const file of [backup, stage]) await fs.writeFile(`${locked}/${file}`, file);
  own();
  await fs.chmod(locked, 0o555);
  const refusedRestore = await workspace.previewRecovery('restore', `locked/${backup}`, 'locked/recovered.txt');
  await assert.rejects(workspace.recover('restore', `locked/${backup}`, 'locked/recovered.txt', refusedRestore.recoveryToken), /refused the restore \(\d+\)/);
  const refusedRemoval = await workspace.previewRecovery('remove', `locked/${stage}`);
  await assert.rejects(workspace.recover('remove', `locked/${stage}`, undefined, refusedRemoval.recoveryToken), /refused the removal \(\d+\)/);
  assert.deepEqual((await fs.readdir(locked)).sort(), [backup, stage]);
  await fs.rm(locked, { recursive: true });
}

// ProFTPD with overwriting disabled moves the target to a backup. Lose the
// reply to that completed move, then restore the actual backup with the MCP
// recovery operation rather than touching it directly on disk.
async function verifyLostBackupMove({ workspace, remote, local, config, own, leftovers }) {
  const name = 'lost-backup-move.txt';
  await fs.writeFile(`${remote}/${name}`, 'old version');
  await fs.writeFile(`${local}/${name}`, 'new version');
  own();
  const faulted = new FtpWorkspace(config, () => {
    const client = createTransport(config);
    const rename = client.client.rename.bind(client.client);
    client.client.rename = async (from, to) => {
      const answer = await rename(from, to);
      if (path.posix.basename(to).startsWith('.mcp-backup-')) {
        client.client.close();
        throw new Error('backup move reply lost');
      }
      return answer;
    };
    return client;
  });
  try {
    const preview = await faulted.previewUpload(name);
    await assert.rejects(faulted.upload(name, preview.uploadToken), /Could not confirm the FTP backup move/);
  } finally {
    await faulted.close();
  }
  await assert.rejects(fs.stat(`${remote}/${name}`), { code: 'ENOENT' });
  const remains = await leftovers();
  const backup = remains.find(file => file.startsWith('.mcp-backup-'));
  const stage = remains.find(file => file.startsWith('.mcp-upload-'));
  assert.ok(backup && stage, 'both the old backup and new staged file should remain');
  const restore = await workspace.previewRecovery('restore', backup, name);
  assert.equal((await workspace.recover('restore', backup, name, restore.recoveryToken)).status, 'restored');
  assert.equal(await read(`${remote}/${name}`), 'old version');
  const cleanup = await workspace.previewRecovery('remove', stage);
  assert.equal((await workspace.recover('remove', stage, undefined, cleanup.recoveryToken)).status, 'removed');
  assert.deepEqual(await leftovers(), []);
  await fs.rm(`${remote}/${name}`);
  await fs.rm(`${local}/${name}`);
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

  // The staged file is as private as its target while it is verified.
  const modes = [];
  const observed = new FtpWorkspace(config, () => {
    const client = createTransport(config);
    const download = client.downloadTo.bind(client);
    client.downloadTo = async (sink, name) => {
      if (name.startsWith('.mcp-upload-')) modes.push(await modeOf(`${remote}/${name}`));
      return download(sink, name);
    };
    return client;
  });
  await fs.writeFile(`${local}/target.txt`, 'watched it!');
  const watched = await observed.previewUpload('target.txt');
  assert.equal((await observed.upload('target.txt', watched.uploadToken)).warning, undefined);
  await observed.close();
  assert.deepEqual(modes, [0o600]);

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
  // They are counted, and a server that lists "." and ".." adds nothing.
  const { entries, hidden } = await workspace.list('');
  assert.equal(hidden, 2);
  assert.equal((await workspace.compare('')).remoteHidden, 2);
  const listed = entries.map(entry => entry.name);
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

  await verifyRemoteChange({ workspace, remote, local, own });
  await verifyUncertainDelete({ remote, config, own });
  await verifyInterruptedUpload({ workspace, remote, local, config, own, put, leftovers });
  await verifyInterruptedDownload({ workspace, remote, local, config, own });
  await verifyUncertainRename({ workspace, remote, local, config, own, leftovers });
  if (scenario === 'refuse' && protocol !== 'sftp') {
    await verifyLostBackupMove({ workspace, remote, local, config, own, leftovers });
  }
  await verifyRecovery({ workspace, remote, own, leftovers });
  assert.deepEqual(await leftovers(), []);
  await workspace.close();
}

// A server that refuses permission changes leaves a staged file readable by
// others, so it must not receive the new content of a private file.
async function verifyFixedModes() {
  const { workspace, remote, local, own, put, leftovers } = await open();
  await fs.writeFile(`${remote}/private.txt`, 'old secret');
  await fs.chmod(`${remote}/private.txt`, 0o600);
  await fs.writeFile(`${remote}/public.txt`, 'old');
  await fs.chmod(`${remote}/public.txt`, 0o644);
  own();
  for (const name of ['private.txt', 'public.txt', 'fresh.txt']) await fs.writeFile(`${local}/${name}`, `new ${name}`);

  await assert.rejects(put('private.txt'), /Upload stopped before .*private\.txt.*\(600\)/);
  assert.equal(await read(`${remote}/private.txt`), 'old secret');
  assert.equal(await modeOf(`${remote}/private.txt`), 0o600);
  assert.deepEqual(await leftovers(), []);

  for (const name of ['public.txt', 'fresh.txt']) {
    const result = await put(name);
    assert.equal(result.status, 'uploaded');
    assert.equal(result.warning, undefined);
    assert.equal(await read(`${remote}/${name}`), `new ${name}`);
    assert.equal(await modeOf(`${remote}/${name}`), 0o644);
  }
  await verifyRecovery({ workspace, remote, own, leftovers });
  assert.deepEqual(await leftovers(), []);
  await workspace.close();
}

if (scenario === 'fixed') {
  await verifyFixedModes();
  console.log(`${protocol} (${scenario}): verified private replacement refusal and explicit recovery`);
} else {
  await verify();
  console.log(`${protocol} (${scenario}, new files ${newFileMode}): verified permissions, replacements, interrupted transfers, uncertain renames, unusual names, symlinks, deletion, and recovery`);
}
