import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Client as FtpClient, FileType } from 'basic-ftp';
import SftpClient from 'ssh2-sftp-client';
import { UserError } from './paths.js';

export class FtpTransport {
  constructor(config, client = new FtpClient(30_000)) {
    this.config = config;
    this.client = client;
  }
  async access() {
    await this.client.access({
      host: this.config.host, port: this.config.port, user: this.config.user,
      password: this.config.password, secure: this.config.secure
    });
  }
  async cd(root) { await this.client.cd(root); }
  async list(relative) { return this.client.list(relative); }
  async downloadTo(local, relative) { await this.client.downloadTo(local, relative); }
  async uploadFrom(local, relative) { await this.client.uploadFrom(local, relative); }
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
  async uploadFrom(local, relative) { await this.client.put(local, this.remote(relative)); }
  async close() { await this.client.end(); }
}

export function createTransport(config) {
  return config.protocol === 'sftp' ? new SftpTransport(config) : new FtpTransport(config);
}
