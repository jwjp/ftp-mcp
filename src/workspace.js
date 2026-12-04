import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, FileType } from 'basic-ftp';
import { localPath, safePath, UserError } from './paths.js';

const sha256 = data => createHash('sha256').update(data).digest('hex');

export class FtpWorkspace {
  constructor(config, clientFactory = () => new Client(30_000)) {
    this.config = config;
    this.clientFactory = clientFactory;
    this.previews = new Map();
  }

  async withClient(action) {
    const client = this.clientFactory();
    try {
      await client.access({ host: this.config.host, port: this.config.port, user: this.config.user, password: this.config.password, secure: this.config.secure });
      await client.cd(this.config.remoteRoot);
      return await action(client);
    } finally {
      client.close();
    }
  }

  async entry(client, relative) {
    const parts = relative.split('/');
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/') || '.';
      const entries = await client.list(parent);
      const found = entries.find(item => item.name === parts[i]);
      if (!found) {
        if (i === parts.length - 1) return null;
        throw new UserError('Remote parent directory does not exist.');
      }
      if (found.type === FileType.SymbolicLink) throw new UserError('Remote symlink paths are not allowed.');
      if (i < parts.length - 1 && found.type !== FileType.Directory) throw new UserError('Remote parent is not a directory.');
      if (i === parts.length - 1) return found;
    }
  }

  async list(relative = '') {
    relative = safePath(relative, this.config.extra, { allowRoot: true });
    return this.withClient(async client => {
      if (relative) {
        const entry = await this.entry(client, relative);
        if (!entry || entry.type !== FileType.Directory) throw new UserError('Remote directory does not exist.');
      }
      const entries = await client.list(relative || '.');
      return entries.filter(item => !item.name.includes('/') && !safeExcluded(relative, item.name, this.config.extra) && item.type !== FileType.SymbolicLink)
        .slice(0, 200).map(item => ({ name: item.name, type: item.type === FileType.Directory ? 'directory' : 'file', size: item.size, modifiedAt: item.modifiedAt?.toISOString() ?? null }));
    });
  }

  async readRemote(client, relative) {
    const entry = await this.entry(client, relative);
    if (!entry) return null;
    if (entry.type !== FileType.File) throw new UserError('Remote path is not a regular file.');
    if (entry.size > this.config.maxBytes) throw new UserError('Remote file exceeds FTP_MAX_FILE_BYTES.');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-workspace-'));
    const temp = path.join(dir, 'file');
    try {
      await client.downloadTo(temp, relative);
      const stat = await fs.stat(temp);
      if (stat.size > this.config.maxBytes) throw new UserError('Remote file exceeds FTP_MAX_FILE_BYTES.');
      return await fs.readFile(temp);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async localFile(relative) {
    const file = await localPath(this.config.localRoot, relative);
    const stat = await fs.stat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return { file, data: null };
    if (!stat.isFile()) throw new UserError('Local path is not a regular file.');
    if (stat.size > this.config.maxBytes) throw new UserError('Local file exceeds FTP_MAX_FILE_BYTES.');
    return { file, data: await fs.readFile(file) };
  }

  async download(relative, expectedLocalSha256) {
    relative = safePath(relative, this.config.extra);
    return this.withClient(async client => {
      const remote = await this.readRemote(client, relative);
      if (!remote) throw new UserError('Remote file does not exist.');
      const local = await this.localFile(relative);
      const remoteSha256 = sha256(remote);
      const localSha256 = local.data === null ? null : sha256(local.data);
      if (localSha256 === remoteSha256) return { path: relative, status: 'unchanged', sha256: remoteSha256, bytes: remote.length };
      if (localSha256 !== null && expectedLocalSha256 !== localSha256) {
        throw new UserError(`Local file differs. Its SHA-256 is ${localSha256}; supply expectedLocalSha256 to replace it.`);
      }
      await fs.mkdir(path.dirname(local.file), { recursive: true });
      await localPath(this.config.localRoot, relative);
      const temp = `${local.file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, remote, { flag: 'wx' });
        await fs.rename(temp, local.file);
      } finally {
        await fs.rm(temp, { force: true });
      }
      return { path: relative, status: 'downloaded', sha256: remoteSha256, bytes: remote.length };
    });
  }

  async previewUpload(relative) {
    relative = safePath(relative, this.config.extra);
    const local = await this.localFile(relative);
    if (!local.data) throw new UserError('Local file does not exist.');
    return this.withClient(async client => {
      const remote = await this.readRemote(client, relative);
      const localSha256 = sha256(local.data);
      const remoteSha256 = remote === null ? null : sha256(remote);
      const changed = localSha256 !== remoteSha256;
      const token = changed ? randomUUID() : null;
      if (token) {
        if (this.previews.size >= 100) this.previews.delete(this.previews.keys().next().value);
        this.previews.set(token, { relative, localSha256, remoteSha256, expires: Date.now() + 10 * 60_000 });
      }
      return { path: relative, changed, localSha256, remoteSha256, localBytes: local.data.length, remoteBytes: remote?.length ?? null, uploadToken: token };
    });
  }

  async upload(relative, token) {
    relative = safePath(relative, this.config.extra);
    const preview = this.previews.get(token);
    if (!preview || preview.relative !== relative || preview.expires < Date.now()) throw new UserError('Run ftp_preview_upload again; its token is missing or expired.');
    this.previews.delete(token);
    const local = await this.localFile(relative);
    if (!local.data || sha256(local.data) !== preview.localSha256) throw new UserError('Local file changed since the preview.');
    return this.withClient(async client => {
      const remote = await this.readRemote(client, relative);
      if ((remote === null ? null : sha256(remote)) !== preview.remoteSha256) throw new UserError('Remote file changed since the preview.');
      // FTP cannot promise atomic replacement on every server. Verify the final bytes.
      await client.uploadFrom(local.file, relative);
      const uploaded = await this.readRemote(client, relative);
      if (!uploaded || sha256(uploaded) !== preview.localSha256) throw new UserError('Upload verification failed; inspect the remote file before retrying.');
      return { path: relative, status: 'uploaded', sha256: preview.localSha256, bytes: local.data.length };
    });
  }
}

function safeExcluded(parent, name, extra) {
  try {
    safePath(parent ? `${parent}/${name}` : name, extra);
    return false;
  } catch {
    return true;
  }
}
