import assert from 'node:assert/strict';
import test from 'node:test';
import { FtpTransport } from '../src/transports.js';

// basic-ftp sends a rename as RNFR and RNTO. The transport sends the two
// itself when it replaces a file, so give a fake both: RNFR finds the source
// with has(), if the fake has one, and RNTO goes through its rename().
function commands(client) {
  let source;
  client.protectWhitespace = async name => name;
  client.send = async command => {
    const [verb, name] = [command.slice(0, 4), command.slice(5)];
    if (verb === 'RNFR') {
      if (client.has && !client.has(name)) throw Object.assign(new Error('550 no such file'), { code: 550 });
      source = name;
    } else if (verb === 'RNTO') await client.rename(source, name);
    else throw new Error(`unexpected command ${command}`);
  };
  return client;
}

function rejectingOverwrite(files, { failStage = false } = {}) {
  return commands({
    async list() { return [...files.keys()].map(name => ({ name })); },
    async rename(from, to) {
      if (!files.has(from)) throw new Error('missing source');
      if (files.has(to)) throw Object.assign(new Error('550 destination exists'), { code: 550 });
      if (failStage && from === 'stage') throw new Error('stage rename failed');
      files.set(to, files.get(from));
      files.delete(from);
    }
  });
}

test('FTP replacement moves the original aside when the server refuses to rename over it', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, rejectingOverwrite(files));
  const backup = await transport.rename('stage', 'target', true);
  assert.match(backup, /^\.mcp-backup-/);
  assert.deepEqual([...files], [[backup, 'old'], ['target', 'new']]);
});

test('FTP replacement restores the original after a failed stage rename', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, rejectingOverwrite(files, { failStage: true }));
  await assert.rejects(transport.rename('stage', 'target', true), /stage rename failed/);
  assert.equal(files.get('target'), 'old');
  assert.equal(files.get('stage'), 'new');
  assert.equal([...files.keys()].filter(key => key.startsWith('.mcp-backup-')).length, 0);
});

test('FTP replacement preserves the target and backup when the final rename reply is lost', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const client = rejectingOverwrite(files);
  const rename = client.rename;
  client.rename = async (from, to) => {
    // This server permits overwriting an existing target during rename.
    if (from.startsWith('.mcp-backup-')) files.delete(to);
    await rename(from, to);
    if (from === 'stage') throw new Error('reply lost');
  };
  const transport = new FtpTransport({}, client);
  const upload = transport.rename('stage', 'target', true);
  await assert.rejects(upload, error => {
    const backup = [...files.keys()].find(name => name.startsWith('.mcp-backup-'));
    assert.match(error.message, /could not be confirmed/);
    assert.ok(backup && error.message.includes(backup));
    assert.equal(files.get('target'), 'new');
    assert.equal(files.get(backup), 'old');
    return true;
  });
});

test('FTP replacement keeps the target name present when the server renames over it', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const client = commands({
    async rename(from, to) {
      assert.equal(files.get(to), 'old');
      files.set(to, files.get(from));
      files.delete(from);
    }
  });
  const transport = new FtpTransport({}, client);
  assert.equal(await transport.rename('stage', 'target', true), null);
  assert.deepEqual([...files], [['target', 'new']]);
});

test('FTP replacement leaves the target alone after a temporary refusal', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, commands({
    async rename() { throw Object.assign(new Error('450 file busy'), { code: 450 }); }
  }));
  await assert.rejects(transport.rename('stage', 'target', true), /The FTP server rejected the rename \(450\); target was not replaced\.$/);
  assert.deepEqual([...files], [['target', 'old'], ['stage', 'new']]);
});

test('FTP replacement leaves the target alone when the staged file is refused', async () => {
  // The refusal is not about the target, so moving it aside would only
  // leave its name absent for a moment.
  const files = new Map([['target', 'old']]);
  const client = rejectingOverwrite(files);
  client.has = name => files.has(name);
  const names = [];
  const rename = client.rename;
  client.rename = async (from, to) => { names.push([from, to]); await rename(from, to); };
  await assert.rejects(new FtpTransport({}, client).rename('stage', 'target', true), /The FTP server rejected the rename \(550\); target was not replaced\.$/);
  assert.deepEqual(names, []);
  assert.deepEqual([...files], [['target', 'old']]);
});

test('FTP replacement reports an uncertain result when the reply to the rename is lost', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, commands({
    async rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
      throw new Error('reply lost');
    }
  }));
  await assert.rejects(transport.rename('stage', 'target', true), /FTP replacement could not be confirmed; inspect target before retrying\.$/);
  assert.deepEqual([...files], [['target', 'new']]);
});

test('FTPS requires a trusted certificate and sends the DNS hostname as SNI', async () => {
  for (const secure of [true, 'implicit']) {
    for (const host of ['ftp.example.com', '127.0.0.1']) {
      const transport = new FtpTransport({ secure, host }, {
        async access(options) {
          assert.equal(options.secure, secure);
          assert.equal(options.secureOptions.rejectUnauthorized, true);
          assert.equal(options.secureOptions.servername, host === '127.0.0.1' ? undefined : host);
        }
      });
      await transport.access();
    }
  }
});

test('FTP directory creation and removal act on one directory', async () => {
  const commands = [];
  const transport = new FtpTransport({}, {
    async send(command) { commands.push(command); },
    async removeEmptyDir(target) { commands.push(`RMD ${target}`); }
  });
  await transport.mkdir('a/b');
  await transport.rmdir('a/b');
  assert.deepEqual(commands, ['MKD a/b', 'RMD a/b']);
});

test('FTP permissions come from a Unix listing and change with SITE CHMOD', async () => {
  const commands = [];
  const transport = new FtpTransport({}, {
    async list(dir) {
      commands.push(`LIST ${dir}`);
      return [{ name: 'a.php', permissions: { user: 6, group: 4, world: 0 } }, { name: 'b.php' }];
    },
    async send(command) { commands.push(command); }
  });
  assert.equal(await transport.mode('src/a.php'), 0o640);
  assert.equal(await transport.mode('src/b.php'), null);
  await transport.chmod('src/.stage', 0o600);
  assert.deepEqual(commands, ['LIST src', 'LIST src', 'SITE CHMOD 600 src/.stage']);
});

test('FTP login and certificate failures say what to check', async () => {
  const failing = error => new FtpTransport({ host: 'example.com', secure: true }, { async access() { throw error; } });
  await assert.rejects(failing(Object.assign(new Error('530 Login incorrect.'), { code: 530 })).access(), {
    name: 'Error', message: 'FTP login failed (530). Check REMOTE_USER and REMOTE_PASSWORD.'
  });
  for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
    await assert.rejects(failing(Object.assign(new Error('tls'), { code })).access(), { message: `The FTPS server's certificate could not be verified (${code}). If it is signed by a private CA, point NODE_EXTRA_CA_CERTS at that CA, or run Node.js with --use-system-ca. Certificate checks cannot be turned off.` });
  }
  // Anything else keeps its generic handling.
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  await assert.rejects(failing(refused).access(), error => error === refused);
});
