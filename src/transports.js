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

// How long a reused idle connection may take to answer a keepalive check
// before it is closed and replaced.
export const PING_TIMEOUT_MS = 5_000;

// ssh2 sets a new file's mode explicitly after opening it, 0666 by default,
// which bypasses the server's umask and leaves the file world-writable.
// The staged file is private, so other accounts on the server cannot read a
// replacement for a private file while it is uploaded and verified. Before
// the rename it gets the previous file's mode, or this one if it is new.
export const SFTP_STAGE_MODE = 0o600;
export const SFTP_NEW_FILE_MODE = 0o644;

// Node.js TLS verification failures, such as DEPTH_ZERO_SELF_SIGNED_CERT,
// CERT_HAS_EXPIRED, or ERR_TLS_CERT_ALTNAME_INVALID.
const TLS_TRUST_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/u;

// Connection failures the user can fix get a message that says how. Other
// errors keep their generic handling, which shows only a code.
function ftpAccessError(error) {
  if (error?.code === 530) return new UserError('FTP login failed (530). Check REMOTE_USER and REMOTE_PASSWORD.', { cause: error });
  if (typeof error?.code === 'string' && TLS_TRUST_ERROR.test(error.code)) {
    return new UserError(`The FTPS server's certificate could not be verified (${error.code}). If it is signed by a private CA, point NODE_EXTRA_CA_CERTS at that CA, or run Node.js with --use-system-ca. Certificate checks cannot be turned off.`, { cause: error });
  }
  return error;
}

function sftpAccessError(error) {
  const message = String(error?.message ?? '');
  if (message.includes('Host denied')) {
    return new UserError("The SFTP server's host key does not match SFTP_HOST_KEY_SHA256. Confirm the fingerprint through your hosting provider before changing it; a mismatch can mean the connection is being intercepted.", { cause: error });
  }
  if (error?.level === 'client-authentication' || message.includes('authentication methods failed')) {
    return new UserError('SFTP login failed. Check REMOTE_USER and REMOTE_PASSWORD, or SFTP_PRIVATE_KEY_FILE and SFTP_PASSPHRASE.', { cause: error });
  }
  return error;
}

export class FtpTransport {
  constructor(config, client = new FtpClient(30_000)) {
    this.config = config;
    this.client = client;
  }
  async access() {
    const { host, port, user, password, secure } = this.config;
    try {
      await this.client.access({
        host, port, user, password, secure,
        secureOptions: secure ? { rejectUnauthorized: true, ...(isIP(host) ? {} : { servername: host }) } : undefined
      });
    } catch (error) {
      throw ftpAccessError(error);
    }
  }
  async cd(root) { await this.client.cd(root); }
  async ping() {
    if (this.client.closed) throw new Error('FTP connection is closed.');
    // A connection dropped silently by a firewall or NAT would otherwise wait
    // for basic-ftp's 30 s timeout before the caller gets a new connection.
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        this.client.close();
        reject(new Error('FTP keepalive check timed out.'));
      }, PING_TIMEOUT_MS);
    });
    try { await Promise.race([this.client.send('NOOP'), expired]); }
    finally { clearTimeout(timer); }
  }
  async list(relative) { return this.client.list(relative); }
  async downloadTo(local, relative) { await this.client.downloadTo(local, relative); }
  async uploadFrom(source, relative) { await this.client.uploadFrom(source, relative); }
  async rename(from, to, replace) {
    if (!replace) {
      await this.client.rename(from, to);
      return null;
    }
    // A direct RNTO preserves the target name on servers that atomically
    // overwrite an existing file. Never move the old target out of the way
    // unless the operator explicitly selected the gap-prone backup mode.
    if (this.config.ftpReplaceMode !== 'backup') {
      try { await this.client.rename(from, to); }
      catch (error) {
        // A numeric code is the server's own reply to RNFR or RNTO, so the
        // rename did not happen. Refusing to overwrite is the usual reason but
        // not the only one. Anything else, such as a timeout, leaves the
        // result unknown.
        if (typeof error?.code === 'number') {
          throw new UserError(`The FTP server rejected the rename (${error.code}); ${to} was not replaced. If the server does not allow renaming over an existing file, set REMOTE_FTP_REPLACE_MODE=backup, which leaves a brief interval when the target name is absent.`, { cause: error });
        }
        throw new UserError(`Direct FTP replacement could not be confirmed; inspect ${to} before retrying.`, { cause: error });
      }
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
  // MKD and RMD act on one directory: no parents are created, and only an
  // empty directory is removed.
  async mkdir(relative) { await this.client.send(`MKD ${relative}`); }
  async rmdir(relative) { await this.client.removeEmptyDir(relative); }
  // Permission bits from a Unix-style listing, or null when the server does
  // not report them (as Windows FTP servers do not).
  async mode(relative) {
    const parent = path.posix.dirname(relative);
    const name = path.posix.basename(relative);
    return this.modeFromListing((await this.client.list(parent)).find(entry => entry.name === name));
  }
  // The listing is the only source of FTP permissions, so an entry without
  // them means there are none to keep.
  modeFromListing(entry) {
    const permissions = entry?.permissions;
    if (!permissions) return null;
    return (permissions.user << 6) | (permissions.group << 3) | permissions.world;
  }
  // SITE CHMOD is a common extension, not part of the FTP standard.
  async chmod(relative, mode) { await this.client.send(`SITE CHMOD ${mode.toString(8).padStart(3, '0')} ${relative}`); }
  async close() { this.client.close(); }
}

export class SftpTransport {
  #timeoutError = null;
  // FTP has no such setting: its server decides the mode of a new file.
  newFileMode = SFTP_NEW_FILE_MODE;

  constructor(config, client = new SftpClient('ftp-workspace-mcp', { error() {}, end() {}, close() {} })) {
    this.config = config;
    this.client = client;
    this.root = null;
  }

  // The timeout measures inactivity. A transfer passes `progress` a callback
  // to call for each chunk, so a large file that keeps moving is not cut off
  // while a stalled request still is.
  async #run(operation, action, limitMs = Infinity) {
    if (this.#timeoutError) throw this.#timeoutError;
    const timeoutMs = Math.min(this.config.sftpTimeoutMs ?? DEFAULT_SFTP_TIMEOUT_MS, limitMs);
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
    try { await this.#run('connection', () => this.client.connect(config)); }
    catch (error) { throw sftpAccessError(error); }
  }
  async cd(root) {
    if (await this.#run('root check', () => this.client.exists(root)) !== 'd') throw new UserError('Remote root is not a directory.');
    this.root = root;
  }
  // A short limit lets a silently dropped connection be replaced quickly.
  async ping() { await this.#run('keepalive check', () => this.client.cwd(), PING_TIMEOUT_MS); }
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
    let counted;
    try {
      await this.#run('download', async progress => {
        counted = new Transform({ transform(chunk, _encoding, callback) { progress(); callback(null, chunk); } });
        const delivered = pipeline(counted, local);
        const received = Promise.resolve().then(() => this.client.get(this.remote(relative), counted)).catch(error => {
          counted.destroy(error);
          throw local.errored ?? error;
        });
        await Promise.all([delivered, received]);
      });
    } finally {
      counted?.destroy();
    }
  }
  async uploadFrom(source, relative) {
    let counted;
    try {
      await this.#run('upload', progress => {
        counted = Readable.from((async function* () {
          for await (const chunk of source) {
            progress();
            yield chunk;
          }
        })(), { objectMode: false });
        return this.client.put(counted, this.remote(relative), { writeStreamOptions: { mode: SFTP_STAGE_MODE } });
      });
    } catch (error) {
      throw source.errored ?? error;
    } finally {
      counted?.destroy();
    }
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
  // ssh2-sftp-client's mkdir() succeeds when the directory already exists.
  // Call the SFTP request directly so a directory another writer created is
  // reported, not adopted and later removed as this upload's own.
  async mkdir(relative) {
    const target = this.remote(relative);
    await this.#run('directory creation', () => new Promise((resolve, reject) => {
      this.client.sftp.mkdir(target, error => error ? reject(error) : resolve());
    }));
  }
  async rmdir(relative) { await this.#run('directory cleanup', () => this.client.rmdir(this.remote(relative), false)); }
  async mode(relative) {
    const { mode } = await this.#run('permission check', () => this.client.stat(this.remote(relative)));
    return Number.isInteger(mode) ? mode & 0o777 : null;
  }
  async chmod(relative, mode) { await this.#run('permission change', () => this.client.chmod(this.remote(relative), mode)); }
  async close() {
    if (!this.#timeoutError) await this.#run('disconnect', () => this.client.end());
  }
}

export function createTransport(config) {
  return config.protocol === 'sftp' ? new SftpTransport(config) : new FtpTransport(config);
}
