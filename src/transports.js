import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Client as FtpClient, FileType } from 'basic-ftp';
import SftpClient from 'ssh2-sftp-client';
import { UserError } from './paths.js';

export class FtpTransport {
  constructor(config, client = new FtpClient(30_000)) {
    this.config = config;
    this.client = client;
  }
  async access() {
    const { host, port, user, password, secure } = this.config;
    await this.client.access({
      host, port, user, password, secure,
      secureOptions: secure ? { rejectUnauthorized: true, ...(isIP(host) ? {} : { servername: host }) } : undefined
    });
  }
  async cd(root) { await this.client.cd(root); }
  async list(relative) { return this.client.list(relative); }
  async downloadTo(local, relative) { await this.client.downloadTo(local, relative); }
  async uploadFrom(data, relative) { await this.client.uploadFrom(Readable.from([data]), relative); }
  async rename(from, to, replace) {
    if (!replace) {
      await this.client.rename(from, to);
      return null;
    }
    // FTP RNTO often refuses an existing destination. Keep the original under
    // a backup name until the staged file takes its place.
    const parent = path.posix.dirname(to);
    const backup = path.posix.join(parent === '.' ? '' : parent, `.mcp-backup-${randomUUID()}.tmp`);
    try { await this.client.rename(to, backup); }
    catch (error) {
      // A lost reply can leave the original under its backup name.
      throw new UserError(`Could not confirm the FTP backup move; check ${to} and ${backup} before retrying.`, { cause: error });
    }
    try {
      await this.client.rename(from, to);
    } catch (error) {
      try { await this.client.rename(backup, to); }
      catch { throw new UserError(`Upload replacement failed; original may remain at ${backup}.`); }
      throw error;
    }
    return backup;
  }
  async remove(relative) { await this.client.remove(relative); }
  async close() { this.client.close(); }
}

export class SftpTransport {
  constructor(config, client = new SftpClient()) {
    this.config = config;
    this.client = client;
    this.root = null;
  }
  async access() {
    const config = {
      host: this.config.host, port: this.config.port, username: this.config.user,
      readyTimeout: 30_000,
      hostVerifier: key => createHash('sha256').update(key).digest('base64').replace(/=+$/u, '') === this.config.sftpHostKeySha256
    };
    if (this.config.password) config.password = this.config.password;
    if (this.config.sftpPrivateKeyFile) {
      config.privateKey = await fs.readFile(this.config.sftpPrivateKeyFile);
      if (this.config.sftpPassphrase) config.passphrase = this.config.sftpPassphrase;
    }
    await this.client.connect(config);
  }
  async cd(root) {
    if (await this.client.exists(root) !== 'd') throw new UserError('Remote root is not a directory.');
    this.root = root;
  }
  remote(relative) {
    if (!this.root) throw new Error('SFTP root is not set.');
    return path.posix.join(this.root, relative);
  }
  async list(relative) {
    return (await this.client.list(this.remote(relative))).map(item => ({
      name: item.name,
      type: item.type === 'd' ? FileType.Directory : item.type === '-' ? FileType.File : FileType.SymbolicLink,
      size: item.size,
      modifiedAt: item.modifyTime ? new Date(item.modifyTime) : undefined
    }));
  }
  async downloadTo(local, relative) { await this.client.get(this.remote(relative), local); }
  async uploadFrom(data, relative) { await this.client.put(data, this.remote(relative)); }
  async rename(from, to, replace) {
    const source = this.remote(from);
    const target = this.remote(to);
    if (replace) {
      try { await this.client.posixRename(source, target); }
      catch (error) {
        if (error?.code === 8 || error?.message === 'Server does not support this extended request') {
          throw new UserError('SFTP server lacks posix-rename@openssh.com support required to replace an existing file.');
        }
        throw error;
      }
    } else {
      await this.client.rename(source, target);
    }
    return null;
  }
  async remove(relative) { await this.client.delete(this.remote(relative), true); }
  async close() { await this.client.end(); }
}

export function createTransport(config) {
  return config.protocol === 'sftp' ? new SftpTransport(config) : new FtpTransport(config);
}
