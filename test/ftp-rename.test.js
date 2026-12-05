import assert from 'node:assert/strict';
import test from 'node:test';
import { FtpTransport } from '../src/transports.js';

function rejectingOverwrite(files, { failStage = false } = {}) {
  return {
    async rename(from, to) {
      if (!files.has(from)) throw new Error('missing source');
      if (files.has(to)) throw new Error('destination exists');
      if (failStage && from === 'stage') throw new Error('stage rename failed');
      files.set(to, files.get(from));
      files.delete(from);
    }
  };
}

test('FTP replacement works when RNTO refuses an existing target', async () => {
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
