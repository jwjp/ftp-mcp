import assert from 'node:assert/strict';
import test from 'node:test';
import { FtpTransport } from '../src/transports.js';

function rejectingOverwrite(files, { failStage = false, failCleanup = false } = {}) {
  return {
    async rename(from, to) {
      if (!files.has(from)) throw new Error('missing source');
      if (files.has(to)) throw new Error('destination exists');
      if (failStage && from === 'stage') throw new Error('stage rename failed');
      files.set(to, files.get(from));
      files.delete(from);
    },
    async remove(file) {
      if (failCleanup) throw new Error('cleanup failed');
      files.delete(file);
    }
  };
}

test('FTP replacement works when RNTO refuses an existing target', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, rejectingOverwrite(files));
  assert.equal(await transport.rename('stage', 'target', true), null);
  assert.deepEqual([...files], [['target', 'new']]);
});

test('FTP replacement restores the original after a failed stage rename', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, rejectingOverwrite(files, { failStage: true }));
  await assert.rejects(transport.rename('stage', 'target', true), /stage rename failed/);
  assert.equal(files.get('target'), 'old');
  assert.equal(files.get('stage'), 'new');
  assert.equal([...files.keys()].filter(key => key.startsWith('.mcp-backup-')).length, 0);
});

test('FTP replacement reports a backup left by cleanup failure', async () => {
  const files = new Map([['target', 'old'], ['stage', 'new']]);
  const transport = new FtpTransport({}, rejectingOverwrite(files, { failCleanup: true }));
  const warning = await transport.rename('stage', 'target', true);
  assert.match(warning, /previous version remains/);
  assert.equal(files.get('target'), 'new');
  assert.equal([...files.keys()].filter(key => key.startsWith('.mcp-backup-')).length, 1);
});
