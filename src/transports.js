import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Client as FtpClient, FileType } from 'basic-ftp';
import SftpClient from 'ssh2-sftp-client';
import { DEFAULT_SFTP_TIMEOUT_MS } from './config.js';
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
  async ping() {
    if (this.client.closed) throw new Error('FTP connection is closed.');
    await this.client.send('NOOP');
  }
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
      let targetPresent;
      try {
        const destination = path.posix.basename(to).toLowerCase();
        const entries = await this.client.list(parent);
        // The rename reply may have been lost, or another writer may have
        // created the target. Preserve both files if the target is present.
        targetPresent = entries.some(entry => entry.name.toLowerCase() === destination);
        if (!targetPresent) await this.client.rename(backup, to);
      } catch {
        throw new UserError(`Upload replacement failed; inspect ${to} and ${backup} before retrying.`, { cause: error });
      }
      if (targetPresent) {
        throw new UserError(`Upload replacement could not be confirmed; inspect ${to} and ${backup} before retrying.`, { cause: error });
      }
      throw error;
    }
    return backup;
  }
  async remove(relative) { await this.client.remove(relative); }
  async close() { this.client.close(); }
}

const TRANSFER_CHUNK = 64 * 1024;

export class SftpTransport {
  #timeoutError = null;

  constructor(config, client = new SftpClient('ftp-workspace-mcp', { error() {}, end() {}, close() {} })) {
    this.config = config;
    this.client = client;
    this.root = null;
  }

  // The timeout measures inactivity. A transfer passes `progress` a callback
  // to call for each chunk, so a large file that keeps moving is not cut off
  // while a stalled request still is.
  async #run(operation, action) {
    if (this.#timeoutError) throw this.#timeoutError;
    const timeoutMs = this.config.sftpTimeoutMs ?? DEFAULT_SFTP_TIMEOUT_MS;
    let timer;
    let settled = false;
    let expire;
    const deadline = new Promise((_, reject) => { expire = reject; });
    const progress = () => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.#timeoutError = new UserError(`SFTP ${operation} timed out after ${timeoutMs} ms without progress. The connection was closed.`);
        expire(this.#timeoutError);
        // ssh2-sftp-client.end() waits for the close event. Destroy the
        // underlying SSH connection so a stalled request cannot keep it open.
        this.client.client.destroy();
      }, timeoutMs);
    };
    progress();
    try { return await Promise.race([deadline, action(progress)]); }
    finally {
      settled = true;
      clearTimeout(timer);
    }
  }

  async access() {
    const config = {
      host: this.config.host, port: this.config.port, username: this.config.user,
      readyTimeout: this.config.sftpTimeoutMs ?? DEFAULT_SFTP_TIMEOUT_MS,
      hostVerifier: key => createHash('sha256').update(key).digest('base64').replace(/=+$/u, '') === this.config.sftpHostKeySha256
    };
    if (this.config.password) config.password = this.config.password;
    if (this.config.sftpPrivateKeyFile) {
      config.privateKey = await fs.readFile(this.config.sftpPrivateKeyFile);
      if (this.config.sftpPassphrase) config.passphrase = this.config.sftpPassphrase;
    }
    await this.#run('connection', () => this.client.connect(config));
  }
  async cd(root) {
    if (await this.#run('root check', () => this.client.exists(root)) !== 'd') throw new UserError('Remote root is not a directory.');
    this.root = root;
  }
  async ping() { await this.#run('keepalive check', () => this.client.cwd()); }
  remote(relative) {
    if (!this.root) throw new Error('SFTP root is not set.');
    return path.posix.join(this.root, relative);
  }
  async list(relative) {
    const entries = await this.#run('listing', () => this.client.list(this.remote(relative)));
    return entries.map(item => ({
      name: item.name,
      type: item.type === 'd' ? FileType.Directory : item.type === '-' ? FileType.File : FileType.SymbolicLink,
      size: item.size,
      modifiedAt: item.modifyTime ? new Date(item.modifyTime) : undefined
    }));
  }
  async downloadTo(local, relative) {
    await this.#run('download', async progress => {
      const counted = new Transform({ transform(chunk, _encoding, callback) { progress(); callback(null, chunk); } });
      const delivered = pipeline(counted, local);
      let failure;
      try { await this.client.get(this.remote(relative), counted); }
      catch (error) {
        failure = error;
        counted.destroy(error);
      }
      // A sink error, such as the byte limit, is the cause; prefer it to the
      // client's report of the aborted read.
      await delivered;
      if (failure) throw failure;
    });
  }
  async uploadFrom(data, relative) {
    await this.#run('upload', progress => {
      // Feed the buffer in chunks so each one the server accepts counts as progress.
      const source = Readable.from((function* () {
        for (let offset = 0; offset < data.length; offset += TRANSFER_CHUNK) {
          progress();
          yield data.subarray(offset, offset + TRANSFER_CHUNK);
        }
      })(), { objectMode: false });
      return this.client.put(source, this.remote(relative));
    });
  }
  async rename(from, to, replace) {
    const source = this.remote(from);
    const target = this.remote(to);
    try {
      await this.#run('rename', () => replace ? this.client.posixRename(source, target) : this.client.rename(source, target));
    } catch (error) {
      if (error === this.#timeoutError) {
        throw new UserError(`${error.message} Inspect ${to} before retrying because the rename may have completed.`, { cause: error });
      }
      if (replace && (error?.code === 8 || error?.message === 'Server does not support this extended request')) {
        throw new UserError('SFTP server lacks posix-rename@openssh.com support required to replace an existing file.');
      }
      throw error;
    }
    return null;
  }
  async remove(relative) { await this.#run('cleanup', () => this.client.delete(this.remote(relative), true)); }
  async close() {
    if (!this.#timeoutError) await this.#run('disconnect', () => this.client.end());
  }
}

export function createTransport(config) {
  return config.protocol === 'sftp' ? new SftpTransport(config) : new FtpTransport(config);
}
